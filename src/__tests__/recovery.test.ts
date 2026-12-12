/**
 * Option B U1 — recovery (identity, liveness, detection engine, child reap).
 *
 * The decision engine is pure over injected dependencies, so the four-branch
 * matrix is tested without processes. The integration tests then exercise the
 * REAL Linux/POSIX /proc reads (start token + marker scan) with spawned
 * fixtures. The platform boundary is honoured in-test: `/proc`-dependent cases
 * skip (with a clear message) when `isProcAvailable()` is false.
 *
 * MUTATION SELF-CHECKS (performed by hand; recorded here so the next reader
 * knows these tests are the tripwire):
 *   - Invert the owner-alive branch in `decideRecovery` (alive → mark):
 *     "two conductors: a live owner's record is untouched" FAILS.
 *   - Reap by a recorded pid / drop the `findByMarker` verification:
 *     "never reaps a foreign process that does not carry the marker" FAILS.
 *   Both mutations were applied, observed to fail, and reverted.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { spawn, ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
	decideRecovery,
	recoverRecord,
	reapPids,
	runBootScan,
	recoverProduction,
	recoverInflightRuns,
	classifyOwner,
	defaultRecoveryDeps,
	currentProcessOwner,
	newDispatchIdentity,
	dedupeRunEntriesById,
	pidAlive,
	pidGone,
	pidHasMarker,
	readStartToken,
	findByMarker,
	groupHasMembers,
	isProcAvailable,
	type RecoveryDeps,
	type RecoveryRecord,
} from "../recovery";
import {
	__setProcessGroupKillSupportedForTest,
	supportsProcessGroupKill,
} from "../kill-escalation";
import { registerInflightRun, registryDir, __setRegistryDir, listInflightRuns, markInterrupted, markRecordFlipPending, clearInflightRun, persistRunRecord } from "../run-registry";
import { isInterruptedRun, isSubagentRunShape, type ProcessOwner, type SubagentRun } from "../types";
import { resolveTerminalRunEntry } from "../state";
import { CHILD_MARKER_ENV_KEY } from "../sanitize";
import {
	activeChildCount,
	reapActiveChildren,
	runSubagent,
	__setEscalationTimingForTest,
	__registerActiveChildForTest,
	__awaitEscalationsForTest,
} from "../runner";
import { listPersistedAgents, markAgentInterrupted, getAgent, updateAgentStatus, flipAgentRecord, readAgentRecordFromDisk } from "../session-manager";
import { on, off } from "../event-bus";
import { createBootRecovery } from "../boot-recovery";
import { createRuntime } from "../runtime";
import { setLogCwd } from "../logging";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import { fsMockControl, resetFsMock, errno, declareLiveScan, createLiveScanGuard } from "./fixtures/fs-mock";

// ---------------------------------------------------------------------------
// #299 fix A.2 — deterministic `/proc` inspection failure for the tri-state
// integration test (T-new). The mock is a TRANSPARENT wrapper (shared with
// proc.test.ts via `./fixtures/fs-mock`): with no control flag set it delegates
// every call to the real `node:fs`, so every other test in this file is
// unaffected.
// ---------------------------------------------------------------------------

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const { buildFsMock } = await import("./fixtures/fs-mock");
	return buildFsMock(actual);
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ALIVE_PID = 4242;
const DEAD_PID = 999_999_999;
const ALIVE_OWNER = { pid: ALIVE_PID, start: "100" };
const DEAD_OWNER = { pid: DEAD_PID, start: "100" };

/** Build injected deps: only ALIVE_PID is alive, with a matching start token. */
function makeDeps(overrides: Partial<RecoveryDeps> = {}): RecoveryDeps {
	return {
		pidAlive: (pid) => pid === ALIVE_PID,
		startTokenOf: (pid) => (pid === ALIVE_PID ? "100" : undefined),
		findByMarker: () => [],
		kill: vi.fn(),
		sleep: async () => {},
		graceMs: 0,
		...overrides,
	};
}

function record(overrides: Partial<RecoveryRecord> = {}): RecoveryRecord {
	return { id: "rec-1", kind: "run", status: "running", ...overrides };
}

function spawnSleeper(env: NodeJS.ProcessEnv = process.env): ChildProcess {
	return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		stdio: "ignore",
		env,
	});
}

async function waitForSpawn(child: ChildProcess): Promise<number> {
	// `pid` is assigned by the time spawn() returns; only wait for the event when
	// it is not (so a listener attached after the event cannot hang).
	if (child.pid === undefined) await once(child, "spawn");
	if (child.pid === undefined) throw new Error("spawned child has no pid");
	return child.pid;
}

async function waitUntil(
	predicate: () => boolean,
	timeoutMs = 5000,
	throwOnTimeout = true,
): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			if (throwOnTimeout) throw new Error("waitUntil timed out");
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const spawned: ChildProcess[] = [];
function track(child: ChildProcess): ChildProcess {
	spawned.push(child);
	return child;
}

/**
 * Pids launched as a GRANDCHILD of a wrapper (not a direct ChildProcess of this
 * test process), so they need their own cleanup. A test adds the pid it reads
 * from the readiness file; afterEach force-kills any survivor.
 */
const strayPids = new Set<number>();

afterEach(async () => {
	// #244 — ORDER: drain FIRST, before the live-scan guard and before
	// `resetFsMock()`. The drain itself is DEFENSIVE, not load-bearing for the
	// guard: measured, removing ONLY this `await` leaves the file green — 4/4 runs
	// in this worktree (`226 executed / 226 passed` each), 8/8 in the reviewer's,
	// 4/4 by the conductor. The leak is masked by fixture coverage, not prevented
	// by this ordering: `timeout path` and `abort path` set an empty forced
	// `dirEntries` listing BEFORE their spawn, and `cooperative timeout path` drains
	// its own escalation in-test, so a leaked escalation reads only the mock.
	// What it still buys: an abort/timeout escalation is started with
	// `void`-semantics (`trackEscalation` in runner.ts) and `launchForeground`
	// settles on the child's `close`, NOT on the escalation, so a test can return
	// while its escalation is still polling. Draining here bounds that crash window
	// and guarantees the escalation settles against the state its own test installed
	// — before `resetFsMock()` below erases those controls — instead of racing
	// whichever test runs next. `resetFsMock` is what clears the controls, and
	// `vi.restoreAllMocks` (the inner afterEach in the #303 describe) does not touch
	// `vi.mock("node:fs")`, so they are intact here.
	await __awaitEscalationsForTest();
	for (const child of spawned.splice(0)) {
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	}
	for (const pid of strayPids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	strayPids.clear();
	// The TEST RULE, enforced (fixtures/fs-mock): a test that read a REAL
	// `/proc/<pid>/stat` must have declared it. The guard CAPTURES the violation
	// here (the reset below clears the log) and throws only when called last, after
	// every other reset has run — a throw in the middle would leak a shortened
	// escalation timing into the next test.
	const liveScanGuard = createLiveScanGuard("recovery.test.ts");
	// #299 fix A.2: never leak a forced `/proc` inspection failure into the next
	// test (the node:fs mock is transparent when these are clear).
	resetFsMock();
	// Any test that shortened the escalation timing must not leak it into the
	// next file-scoped test (idempotent reset to production timing).
	__setEscalationTimingForTest();
	// Likewise restore real process-group capability detection after T5.
	__setProcessGroupKillSupportedForTest(undefined);
	// Last, so a live-scan failure cannot skip the resets above.
	liveScanGuard.throwIfViolation();
});

// ---------------------------------------------------------------------------
// 1. Pure decision matrix
// ---------------------------------------------------------------------------

describe("recovery decision matrix (pure)", () => {
	it("idempotent-skip: a marked record with no leftover child is skipped", () => {
		const plan = decideRecovery(
			record({ interruptedAt: "2026-10-09T00:00:00.000Z", owner: DEAD_OWNER, childMarker: "m" }),
			makeDeps({ findByMarker: () => [] }),
		);
		expect(plan).toEqual({ decision: "skip", reason: "already-interrupted" });
	});

	it("B2: a marked record with a live marker child is revisited (reap-only, never re-marked)", async () => {
		const deps = makeDeps({ findByMarker: () => [555] });
		const marked = record({
			interruptedAt: "2026-10-09T00:00:00.000Z",
			owner: DEAD_OWNER,
			childMarker: "m",
		});
		expect(decideRecovery(marked, deps)).toEqual({
			decision: "reap",
			reason: "revisit-interrupted",
			reap: [555],
		});
		const outcome = await recoverRecord(marked, deps);
		expect(outcome).toMatchObject({ decision: "reap", reason: "revisit-interrupted", reaped: [555] });
	});

	it("owner-alive: a live owner's record is skipped and nothing is killed", () => {
		const kill = vi.fn();
		const plan = decideRecovery(
			record({ owner: ALIVE_OWNER, childMarker: "m" }),
			makeDeps({ kill, findByMarker: () => [DEAD_PID] }),
		);
		expect(plan).toEqual({ decision: "skip", reason: "owner-alive" });
		expect(kill).not.toHaveBeenCalled();
	});

	it("owner-dead-mark: a dead owner with no marker match is marked", () => {
		const plan = decideRecovery(
			record({ owner: DEAD_OWNER, childMarker: "m" }),
			makeDeps({ findByMarker: () => [] }),
		);
		expect(plan).toEqual({ decision: "mark", reason: "owner-dead", reap: [] });
	});

	it("marker-found-reap: a dead owner plus a verified marker match reaps and marks", () => {
		const plan = decideRecovery(
			record({ owner: DEAD_OWNER, childMarker: "m" }),
			makeDeps({ findByMarker: () => [555, 556] }),
		);
		expect(plan).toEqual({ decision: "mark", reason: "child-orphaned", reap: [555, 556] });
	});

	it("ownership-unverifiable: alive but no start token → leave untouched", () => {
		const plan = decideRecovery(
			record({ owner: ALIVE_OWNER, childMarker: "m" }),
			makeDeps({ startTokenOf: () => undefined }),
		);
		expect(plan).toEqual({ decision: "skip", reason: "ownership-unverifiable" });
		expect(classifyOwner(ALIVE_OWNER, makeDeps({ startTokenOf: () => undefined }))).toBe("unknown");
	});

	it("ownership-unverifiable: an empty recorded start token is never acted on", () => {
		const plan = decideRecovery(
			record({ owner: { pid: ALIVE_PID, start: "" }, childMarker: "m" }),
			makeDeps({ findByMarker: () => [555] }),
		);
		expect(plan).toEqual({ decision: "skip", reason: "ownership-unverifiable" });
	});

	it("no-owner: a record with no recorded owner is left untouched", () => {
		const plan = decideRecovery(record({ childMarker: "m" }), makeDeps({ findByMarker: () => [1] }));
		expect(plan).toEqual({ decision: "skip", reason: "no-owner" });
	});

	it("B3: absent owner skips and the kill path is never touched", async () => {
		const kill = vi.fn();
		const deps = makeDeps({ kill, findByMarker: () => [555] });
		const outcome = await recoverRecord(record({ childMarker: "m" }), deps);
		expect(outcome).toMatchObject({ decision: "skip", reason: "no-owner", reaped: [] });
		expect(kill).not.toHaveBeenCalled();
	});

	it("B3: present-but-unparsable owner is mark-only (owner-unverifiable), never killed", async () => {
		// The deliberate U1 split: a corrupt owner object still proves the run
		// was interrupted, but ownership is unverifiable → mark, never reap.
		const badOwners = [{}, { pid: "not-a-pid" }, { pid: 0 }, { pid: -5 }, { pid: NaN }, { pid: 1.5 }] as unknown as ProcessOwner[];
		for (const owner of badOwners) {
			const kill = vi.fn();
			const deps = makeDeps({ kill, findByMarker: () => [555] });
			expect(decideRecovery(record({ owner, childMarker: "m" }), deps)).toEqual({
				decision: "mark",
				reason: "owner-unverifiable",
				reap: [],
			});
			const outcome = await recoverRecord(record({ owner, childMarker: "m" }), deps);
			expect(outcome).toMatchObject({ decision: "mark", reason: "owner-unverifiable", reaped: [] });
			expect(kill).not.toHaveBeenCalled();
		}
	});

	it("recoverRecord escalates SIGTERM → SIGKILL for a survivor", async () => {
		const kill = vi.fn();
		const deps = makeDeps({
			findByMarker: () => [555],
			kill,
			// survive SIGTERM (pidAlive stays true), then die on SIGKILL
			pidAlive: (pid) => pid === 555 || pid === ALIVE_PID,
		});
		const outcome = await recoverRecord(record({ owner: DEAD_OWNER, childMarker: "m" }), deps);
		expect(kill.mock.calls).toEqual([
			[555, "SIGTERM"],
			[555, "SIGKILL"],
		]);
		expect(outcome.reaped).toEqual([555]);
	});

	it("a marker-absent record never triggers a kill (foreign-process guard)", async () => {
		const kill = vi.fn();
		const deps = makeDeps({ findByMarker: () => [], kill });
		const outcome = await recoverRecord(record({ owner: DEAD_OWNER, childMarker: "absent" }), deps);
		expect(outcome.decision).toBe("mark");
		expect(kill).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Dispatch identity (fresh vs retry)
// ---------------------------------------------------------------------------

describe("newDispatchIdentity (D4 record identity)", () => {
	it("a fresh dispatch mints a dispatchId with attempt 1 and no resumeOf", () => {
		const identity = newDispatchIdentity(undefined);
		expect(identity.attempt).toBe(1);
		expect(identity.resumeOf).toBeUndefined();
		expect(identity.dispatchId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("a retry inherits dispatchId and increments attempt", () => {
		const original = { id: "orig", dispatchId: "disp-1" } as SubagentRun;
		expect(newDispatchIdentity(original)).toEqual({ dispatchId: "disp-1", resumeOf: "orig", attempt: 2 });
		const second = { id: "orig-2", dispatchId: "disp-1", attempt: 2 } as SubagentRun;
		expect(newDispatchIdentity(second)).toEqual({ dispatchId: "disp-1", resumeOf: "orig-2", attempt: 3 });
	});

	it("a retry of a pre-U1 record (no dispatchId) mints one", () => {
		const identity = newDispatchIdentity({ id: "old" } as SubagentRun);
		expect(identity.resumeOf).toBe("old");
		expect(identity.attempt).toBe(2);
		expect(identity.dispatchId).toMatch(/^[0-9a-f-]{36}$/);
	});
});

// ---------------------------------------------------------------------------
// Candidate projection (dedupe)
// ---------------------------------------------------------------------------

describe("run-entry dedupe before the scan", () => {
	const base = { task: "t", startedAt: "2026-10-09T00:00:00.000Z" };
	const spawnEntry: SubagentRun = { ...base, id: "r", status: "running" };
	const terminalEntry: SubagentRun = { ...base, id: "r", status: "done", finishedAt: base.startedAt };
	const markedEntry: SubagentRun = { ...base, id: "r", status: "running", interruptedAt: "2026-10-09T01:00:00.000Z" };

	it("prefers a terminal entry over a stale running spawn entry (either order)", () => {
		expect(dedupeRunEntriesById([spawnEntry, terminalEntry])).toEqual([terminalEntry]);
		expect(dedupeRunEntriesById([terminalEntry, spawnEntry])).toEqual([terminalEntry]);
	});

	it("prefers an interrupted mark over the unmarked spawn entry", () => {
		expect(dedupeRunEntriesById([spawnEntry, markedEntry])).toEqual([markedEntry]);
	});

	it("B1: dedupe and resolveTerminalRunEntry agree on the marked-vs-spawn pair", () => {
		// The historical duplicate rule picked the marked clone while the shared
		// resolver picked the unmarked spawn. The rule is now ONE: among
		// non-terminal entries the `interruptedAt` clone wins, so U3's shared
		// lookup reads the recovered state.
		const resolved = resolveTerminalRunEntry([spawnEntry, markedEntry], "r");
		const deduped = dedupeRunEntriesById([spawnEntry, markedEntry]);
		expect(resolved).toBe(markedEntry);
		expect(resolved?.interruptedAt).toBe("2026-10-09T01:00:00.000Z");
		expect(deduped).toEqual([resolved]);
	});

	it("a terminal entry still beats both the spawn and the interrupted clone", () => {
		expect(dedupeRunEntriesById([spawnEntry, markedEntry, terminalEntry])).toEqual([terminalEntry]);
		expect(resolveTerminalRunEntry([spawnEntry, markedEntry, terminalEntry], "r")).toBe(terminalEntry);
	});

	it("a completed run is never marked (terminal entry wins over the stale spawn)", async () => {
		const owner = DEAD_OWNER;
		const records: RecoveryRecord[] = dedupeRunEntriesById([spawnEntry, terminalEntry]).map((r) => ({
			id: r.id,
			kind: "run",
			status: r.status,
			interruptedAt: r.interruptedAt,
			owner,
		}));
		const marked: string[] = [];
		const summary = await runBootScan({ records, deps: makeDeps(), mark: (r) => marked.push(r.id) });
		expect(summary.marked).toBe(0);
		expect(marked).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 5. Idempotency
// ---------------------------------------------------------------------------

describe("boot scan idempotency", () => {
	it("scanning twice marks once (the second pass is a no-op)", async () => {
		const records = [record({ owner: DEAD_OWNER, childMarker: "m" })];
		const deps = makeDeps({ findByMarker: () => [555] });
		const marked: string[] = [];
		const first = await runBootScan({ records, deps, mark: (r) => marked.push(r.id) });
		const second = await runBootScan({ records, deps, mark: (r) => marked.push(r.id) });
		expect(first.marked).toBe(1);
		expect(second.marked).toBe(0);
		expect(marked).toEqual(["rec-1"]);
	});
});

// ---------------------------------------------------------------------------
// 7. Record shape tolerance
// ---------------------------------------------------------------------------

describe("isSubagentRunShape tolerance", () => {
	it("parses a run record carrying every new durability field", () => {
		const run: Partial<SubagentRun> = {
			id: "r1",
			task: "t",
			status: "running",
			dispatchId: "d1",
			resumeOf: "r0",
			attempt: 2,
			interruptedAt: "2026-10-09T00:00:00.000Z",
			owner: { pid: 1, start: "2" },
			childMarker: "m1",
		};
		expect(isSubagentRunShape(run)).toBe(true);
	});

	it("still rejects a malformed record", () => {
		expect(isSubagentRunShape({ id: "r", task: "t", status: "bogus" })).toBe(false);
	});

	it("isInterruptedRun keys on running + interruptedAt, never a status value", () => {
		expect(isInterruptedRun({ id: "r", task: "t", status: "running", interruptedAt: "iso" } as SubagentRun)).toBe(true);
		expect(isInterruptedRun({ id: "r", task: "t", status: "running" } as SubagentRun)).toBe(false);
		expect(isInterruptedRun({ id: "r", task: "t", status: "done", interruptedAt: "iso" } as SubagentRun)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Real /proc reading sanity
// ---------------------------------------------------------------------------

describe("real /proc reads (Linux)", () => {
	it("reads a numeric start token for the current process", () => {
		if (!isProcAvailable()) return;
		// READER PROBE: the live read's VALUE is the whole assertion.
		declareLiveScan("reader-probe", "asserts this process's start token value; no kill-path outcome rides on it");
		expect(readStartToken(process.pid)).toMatch(/^\d+$/);
		expect(currentProcessOwner()).toEqual({ pid: process.pid, start: readStartToken(process.pid) });
	});

	it("findByMarker ignores a process that does not carry the marker", async () => {
		if (!isProcAvailable()) return;
		const foreign = track(spawnSleeper());
		await waitForSpawn(foreign);
		expect(findByMarker(`marker-nobody-has-${crypto.randomUUID()}`)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 3. Two conductors: a live owner's records stay untouched
// ---------------------------------------------------------------------------

describe("two conductors in one cwd", () => {
	it("a live owner's record is untouched (this test process's own identity)", async () => {
		if (!isProcAvailable()) return;
		// READER PROBE: the live sample builds this process's owner identity; the
		// boot-scan verdict itself comes from injected deps.
		declareLiveScan("reader-probe", "samples this process's own start token to build the record's owner");
		const owner = currentProcessOwner();
		const records = [
			record({ id: "live-1", owner, childMarker: `foreign-${crypto.randomUUID()}` }),
		];
		const deps = defaultRecoveryDeps();
		const marked: string[] = [];
		const summary = await runBootScan({ records, deps, mark: (r) => marked.push(r.id) });
		expect(summary.marked).toBe(0);
		expect(summary.skipped).toBe(1);
		expect(marked).toEqual([]);
		expect(decideRecovery(records[0], deps)).toEqual({ decision: "skip", reason: "owner-alive" });
	});
});

// ---------------------------------------------------------------------------
// 2. Real /proc integration: dead conductor, orphaned child
// ---------------------------------------------------------------------------

describe("real /proc integration", () => {
	const env = createTempEnv("brl-recovery", { withCwd: false });

	beforeAll(() => {
		env.setUp();
		fs.mkdirSync(env.storageDir, { recursive: true });
	});
	afterAll(async () => {
		await env.tearDown();
	});

	it("B2: a marked record with a live marker child is revisited and reaped on boot (never re-marked)", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the boot scan reaps a LIVE marker child through the real deps, and
		// an early group exit is what lets the escalation finish.
		declareLiveScan("kill-path", "runBootScan reaps a live marker child; the group-empty poll reads the real scan");

		const marker = `revisit-${crypto.randomUUID()}`;
		const orphan = track(spawnSleeper({ ...process.env, [CHILD_MARKER_ENV_KEY]: marker }));
		const orphanPid = await waitForSpawn(orphan);
		await waitUntil(() => findByMarker(marker).includes(orphanPid));

		const rec = record({
			id: crypto.randomUUID(),
			interruptedAt: "2026-10-09T00:00:00.000Z",
			owner: { pid: DEAD_PID, start: "100" },
			childMarker: marker,
		});
		let marks = 0;
		const deps = { ...defaultRecoveryDeps(), sleep: async () => {}, graceMs: 0 };
		const summary = await runBootScan({ records: [rec], deps, mark: () => { marks++; } });

		await waitUntil(() => !pidAlive(orphanPid));
		expect(pidAlive(orphanPid)).toBe(false);
		expect(marks).toBe(0); // already-interrupted is never re-marked
		expect(summary.marked).toBe(0);
		expect(summary.revisited).toBe(1);
		expect(summary.reaped).toBe(1);
	});

	it("reaps a marker-verified orphan and marks both records", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the owner identity comes from a live start-token sample and the
		// orphan is then reaped for real.
		declareLiveScan("kill-path", "readStartToken for the owner identity, then a real reap of the live orphan");

		// The "conductor" fixture — recorded as owner, then killed.
		const parent = track(spawnSleeper());
		const parentPid = await waitForSpawn(parent);
		const start = readStartToken(parentPid);
		expect(start).toBeDefined();
		parent.kill("SIGKILL");
		await once(parent, "exit");
		const owner = { pid: parentPid, start: start! };

		// The orphan child — carries the run's marker.
		const marker = `marker-${crypto.randomUUID()}`;
		const orphan = track(spawnSleeper({ ...process.env, [CHILD_MARKER_ENV_KEY]: marker }));
		const orphanPid = await waitForSpawn(orphan);
		await waitUntil(() => findByMarker(marker).includes(orphanPid));

		// Two persisted records for the dead run: an agent record on disk and a
		// session run entry. Both carry the same owner + marker.
		const agentId = crypto.randomUUID();
		fs.writeFileSync(
			path.join(env.storageDir, `${agentId}.json`),
			JSON.stringify({
				id: agentId,
				sessionId: agentId,
				type: "general-purpose",
				description: "orphan test",
				status: "running",
				startedAt: Date.now(),
				task: "t",
				model: "m",
				thinkingLevel: "medium",
				dispatchId: "d",
				owner,
				childMarker: marker,
			}),
		);

		const runId = crypto.randomUUID();
		const runEntry: RecoveryRecord = {
			id: runId,
			kind: "run",
			status: "running",
			owner,
			childMarker: marker,
			source: {},
		};

		const agentRecords = listPersistedAgents().filter((a) => a.id === agentId);
		expect(agentRecords).toHaveLength(1);
		const records: RecoveryRecord[] = [
			runEntry,
			{
				id: agentRecords[0].id,
				kind: "agent",
				status: agentRecords[0].status,
				interruptedAt: agentRecords[0].interruptedAt,
				owner: agentRecords[0].owner,
				childMarker: agentRecords[0].childMarker,
				source: agentRecords[0],
			},
		];

		const marked: string[] = [];
		const deps = { ...defaultRecoveryDeps(), sleep: async () => {}, graceMs: 0 };
		const summary = await runBootScan({
			records,
			deps,
			mark: (rec, iso) => {
				marked.push(`${rec.kind}:${rec.id}`);
				if (rec.kind === "agent") markAgentInterrupted(rec.id, iso);
			},
		});

		expect(summary.marked).toBe(2);
		expect(marked).toContain(`agent:${agentId}`);
		expect(marked).toContain(`run:${runId}`);

		// Both records are marked: the agent JSON on disk, the run entry object.
		const persisted = JSON.parse(fs.readFileSync(path.join(env.storageDir, `${agentId}.json`), "utf-8"));
		expect(typeof persisted.interruptedAt).toBe("string");
		expect(runEntry.interruptedAt).toBeTruthy();

		// The orphan is gone.
		await waitUntil(() => !pidAlive(orphanPid));
		expect(pidAlive(orphanPid)).toBe(false);
	});

	it("never reaps a foreign process that does not carry the marker", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH (negative): the foreign owner's liveness is sampled live, and the
		// assertion is that no kill path ever reaches it.
		declareLiveScan("kill-path", "samples the live foreign owner's liveness; the assertion is that no signal reaches it");
		const foreign = track(spawnSleeper());
		const foreignPid = await waitForSpawn(foreign);

		// The record's OWNER PID is the live foreign process, but the recorded
		// start token is deliberately wrong → the engine classifies the owner as
		// dead (pid reuse) and would, WITHOUT marker verification, reap foreignPid.
		// The marker matches nobody, so a correct engine only marks.
		const records = [
			record({
				id: "foreign-guard",
				owner: { pid: foreignPid, start: "0" },
				childMarker: `marker-absent-${crypto.randomUUID()}`,
			}),
		];
		const deps = { ...defaultRecoveryDeps(), sleep: async () => {}, graceMs: 0 };
		const summary = await runBootScan({ records, deps, mark: () => {} });

		expect(summary.marked).toBe(1);
		expect(summary.reaped).toBe(0);
		expect(pidAlive(foreignPid)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// 4. Shutdown reap
// ---------------------------------------------------------------------------

/**
 * Create a temp dir, write one executable wrapper script into it, point
 * BRL_PI_BIN at it for the duration of `fn`, then restore the environment and
 * remove the dir (issue #306 nit 4 — the setup/cleanup formerly duplicated by
 * withSleepWrapper and withIgnoreTermWrapper). `writeScript` returns the script
 * path; `fn` receives the temp dir so it can place sibling files (e.g. a
 * readiness marker).
 */
async function withTempPiBin<T>(
	prefix: string,
	writeScript: (dir: string) => string,
	fn: (dir: string) => Promise<T>,
): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const script = writeScript(dir);
	const previous = process.env.BRL_PI_BIN;
	process.env.BRL_PI_BIN = script;
	try {
		return await fn(dir);
	} finally {
		if (previous === undefined) delete process.env.BRL_PI_BIN;
		else process.env.BRL_PI_BIN = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * A wrapper that ignores pi's args and sleeps — lets runSubagent spawn a
 * long-lived child we can reap without touching a real model. Runs `fn` with
 * BRL_PI_BIN pointed at it and always restores the environment.
 */
async function withSleepWrapper<T>(fn: () => Promise<T>): Promise<T> {
	return withTempPiBin(
		"brl-reap-",
		(dir) => {
			const script = path.join(dir, "sleep.sh");
			fs.writeFileSync(script, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
			return script;
		},
		fn,
	);
}

/**
 * A wrapper that spawns a long-lived `bash` GRANDCHILD (which inherits the
 * per-run marker env from the wrapper) and then waits. Models the realistic
 * child→grandchild tree the marker scan must cover (#299). By default the
 * grandchild inherits the marker; with `stripMarker` it is launched via
 * `env -u BRL_SUBAGENT_CHILD_MARKER`, modelling an env-scrubbing/setsid subtree
 * the marker scan CANNOT see (the Option B boundary).
 *
 * The grandchild ignores SIGHUP and `exec`s, so killing the wrapper cannot kill
 * it indirectly — a survival assertion then honestly measures the MARKER
 * boundary, not shell job-control side effects. Writes the grandchild pid to
 * `<dir>/grandchild.pid`; `fn` receives that path plus the wrapper script path
 * (so a caller can spawn the wrapper directly without `runSubagent`).
 */
async function withGrandchildWrapper<T>(
	fn: (pidFile: string, script: string) => Promise<T>,
	stripMarker = false,
): Promise<T> {
	return withTempPiBin(
		"brl-grandchild-",
		(dir) => {
			const script = path.join(dir, "grandchild.sh");
			const pidFile = path.join(dir, "grandchild.pid");
			// The inner bash writes its OWN pid (`$$`): `$!` in the outer shell can name
			// a subshell rather than the process carrying the (possibly stripped)
			// environment. `exec sleep` keeps that pid. `trap "" HUP` keeps the
			// grandchild alive when the wrapper dies, so a survival assertion measures
			// the MARKER boundary, not shell job-control. stdio goes to /dev/null as a
			// daemonized process would, so it does not hold the conductor's pipes open.
			const launcher =
				`${stripMarker ? `env -u ${CHILD_MARKER_ENV_KEY} ` : ""}` +
				`bash -c 'echo $$ > ${JSON.stringify(pidFile)}; trap "" HUP; exec sleep 300' >/dev/null 2>&1 &`;
			fs.writeFileSync(script, `#!/bin/sh\n${launcher}\nwait\n`, { mode: 0o755 });
			return script;
		},
		(dir) => fn(path.join(dir, "grandchild.pid"), path.join(dir, "grandchild.sh")),
	);
}

/** Wait until the grandchild readiness file contains a positive integer pid. */
async function waitForValidPid(pidFile: string, timeoutMs = 5000): Promise<number> {
	const start = Date.now();
	let observed = "absent";

	while (true) {
		try {
			const content = fs.readFileSync(pidFile, "utf-8").trim();
			observed = content === "" ? "empty" : content;
			const pid = Number(content);
			if (Number.isInteger(pid) && pid > 0) return pid;
		} catch (error: unknown) {
			if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			observed = "absent";
		}

		if (Date.now() - start > timeoutMs) {
			throw new Error(
				`grandchild never wrote a valid pid to ${pidFile} within ${timeoutMs}ms (observed: ${observed})`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Wait for the wrapper's readiness (grandchild pid) file and return its pid. */
async function readGrandchildPid(pidFile: string, timeoutMs = 5000): Promise<number> {
	const pid = await waitForValidPid(pidFile, timeoutMs);
	strayPids.add(pid);
	return pid;
}

describe("grandchild pid readiness", () => {
	it("returns the pid when the file exists but is still empty", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-grandchild-pid-"));
		const pidFile = path.join(dir, "grandchild.pid");
		const pid = 42_424;
		fs.writeFileSync(pidFile, "");
		const writeComplete = new Promise<void>((resolve) => {
			setTimeout(() => {
				fs.writeFileSync(pidFile, String(pid));
				resolve();
			}, 40);
		});
		try {
			await expect(waitForValidPid(pidFile, 2000)).resolves.toBe(pid);
		} finally {
			await writeComplete;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects when the file never holds a valid pid", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-grandchild-pid-"));
		const pidFile = path.join(dir, "grandchild.pid");
		fs.writeFileSync(pidFile, "");
		try {
			await expect(waitForValidPid(pidFile, 100)).rejects.toThrow(/never wrote a valid pid/);
			await expect(waitForValidPid(pidFile, 100)).rejects.toThrow(pidFile);
			await expect(waitForValidPid(pidFile, 100)).rejects.toThrow(/observed: empty/);
			await expect(waitForValidPid(pidFile, 100)).rejects.not.toThrow(/bad grandchild pid/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

/**
 * Field 5 of `/proc/<pid>/stat` — the process group id. Parsed after the LAST
 * `)` so a `(comm)` containing spaces or parens cannot shift the fields.
 */
function readProcessGroup(pid: number): number {
	const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
	const rest = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
	return Number(rest[2]);
}

/**
 * Spy on `process.kill`, recording every PROCESS-GROUP dispatch (negative pid).
 * `groupTarget`/`killProcessGroup` reach groups via `kill(-pgid)`, so this is
 * the exact observation of group signaling; direct pid signals stay positive.
 * The mock calls through, so direct signals and `kill -0` liveness still work.
 */
function spyOnProcessKillGroups(): { groupPids: number[]; restore: () => void } {
	const groupPids: number[] = [];
	const original = process.kill;
	const spy = vi.spyOn(process, "kill").mockImplementation(((
		pid: number,
		signal?: NodeJS.Signals | number,
	) => {
		if (typeof pid === "number" && pid < 0) groupPids.push(pid);
		return original(pid, signal as NodeJS.Signals);
	}) as typeof process.kill);
	return { groupPids, restore: () => spy.mockRestore() };
}

/**
 * A DETACHED leader that spawns a member IGNORING SIGTERM and then EXITS, while
 * the member stays alive in the leader's group. The member writes `readyFile`
 * AFTER installing its SIGTERM handler (the #303 handshake), so a group SIGTERM
 * cannot kill it by Node's default disposition before it is actually stubborn.
 *
 * Leader already dead + TERM-stubborn member still alive is exactly the D5
 * case: `verifyDeath()` is true from the start, so the survivor `forceKill` can
 * never run — only the UNCONDITIONAL final group SIGKILL can end the member.
 */
function spawnStubbornGroup(memberPidFile: string, readyFile: string): ChildProcess {
	const memberCode =
		`const fs=require('node:fs');` +
		`process.on('SIGTERM',()=>{});` +
		`fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');` +
		`setInterval(()=>{},1000)`;
	const leaderCode =
		`const {spawn}=require('node:child_process');const fs=require('node:fs');` +
		`const m=spawn(process.execPath,['-e',${JSON.stringify(memberCode)}],{stdio:'ignore'});` +
		`fs.writeFileSync(${JSON.stringify(memberPidFile)}, String(m.pid));` +
		// The member refs the leader's event loop; exit explicitly so the leader is
		// gone while the member keeps the group alive.
		`process.exit(0);`;
	return spawn(process.execPath, ["-e", leaderCode], { stdio: "ignore", detached: true });
}

/**
 * A DETACHED leader that spawns a member which handles SIGTERM with a
 * `cleanupMs` delay, writes `doneFile` when finished, then exits. The leader
 * dies on SIGTERM (default disposition). Models the #299 review Major 2 case:
 * the leader exits fast while a same-group member is still cleaning up — a
 * leader-only death check would SIGKILL the member mid-cleanup. `env` carries
 * the run marker so the production signal-time verifier accepts the leader.
 */
function spawnGracefulGroup(
	memberPidFile: string,
	readyFile: string,
	doneFile: string,
	cleanupMs: number,
	env: NodeJS.ProcessEnv,
): ChildProcess {
	const memberCode =
		`const fs=require('node:fs');` +
		`process.on('SIGTERM',()=>{` +
		`setTimeout(()=>{fs.writeFileSync(${JSON.stringify(doneFile)}, String(Date.now()));process.exit(0);}, ${cleanupMs});` +
		`});` +
		`fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');` +
		`setInterval(()=>{},1000)`;
	const leaderCode =
		`const {spawn}=require('node:child_process');const fs=require('node:fs');` +
		`const m=spawn(process.execPath,['-e',${JSON.stringify(memberCode)}],{stdio:'ignore'});` +
		`fs.writeFileSync(${JSON.stringify(memberPidFile)}, String(m.pid));` +
		`setInterval(()=>{},1000)`;
	return spawn(process.execPath, ["-e", leaderCode], { stdio: "ignore", detached: true, env });
}

/**
 * The production recovery deps with the `kill`/`killGroup` primitives wrapped by
 * recorders that call through — the exact observation of signal dispatch for the
 * #299 review A1/A2 tests.
 */
function recordingDeps(overrides: Partial<RecoveryDeps> = {}) {
	const base = defaultRecoveryDeps();
	const killCalls: Array<[number, NodeJS.Signals]> = [];
	const groupCalls: Array<[number, NodeJS.Signals]> = [];
	const deps: RecoveryDeps = {
		...base,
		kill: (pid, signal) => {
			killCalls.push([pid, signal]);
			base.kill(pid, signal);
		},
		killGroup: base.killGroup
			? (pgid, signal) => {
					groupCalls.push([pgid, signal]);
					base.killGroup!(pgid, signal);
				}
			: undefined,
		...overrides,
	};
	return { deps, killCalls, groupCalls };
}

/**
 * #644: a single sample of a LIVE `/proc` scan is not proof that the scan
 * COMPLETED. Since #644 the vanished reads (`ENOENT`/`ESRCH`) no longer make a
 * scan partial, so the residual ambiguity is an AMBIGUOUS read (`EACCES`/`EIO`/
 * a parse anomaly) or a `/proc` LISTING failure — rare, but not provably absent,
 * and exactly the state a kill-path claim must not be built on. Retry until the
 * scan observes a COMPLETE inspection (`false`), fail loudly on a live member
 * (`true` — a real observation), and fail after the bound so a broken fixture
 * cannot hang.
 */
async function expectEmptyGroup(pgid: number, timeoutMs = 5000): Promise<void> {
	// THE SANCTIONED BOUNDED RETRY (#244): this helper is the one place a live scan may
	// be sampled, and it DECLARES the live read for its caller. The claim is honest
	// because it retries until a COMPLETE inspection (`false`) and throws on a live
	// member (`true`), so no single sample decides anything.
	declareLiveScan("kill-path", "bounded retry: polls groupHasMembers until a COMPLETE inspection; no single sample decides");
	const start = Date.now();
	let last: boolean | undefined;
	while (Date.now() - start <= timeoutMs) {
		last = groupHasMembers(pgid);
		if (last === false) return;
		if (last === true) throw new Error(`group ${pgid} still has a live member`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`group ${pgid} never observed empty within ${timeoutMs}ms (last=${String(last)})`);
}

/** Launch one wrapper child with a per-run marker (and optional abort signal). */
function launchForeground(marker: string, timeout?: number, signal?: AbortSignal) {
	return runSubagent(
		process.cwd(),
		"",
		{ provider: "test", id: "test/model" },
		"off",
		"noop",
		signal,
		undefined,
		undefined,
		timeout,
		() => "",
		undefined,
		0,
		undefined,
		undefined,
		marker,
	);
}

/**
 * A single-process wrapper that IGNORES SIGTERM and stays alive (issue #303).
 * A Node shebang script, not a shell script wrapping `sleep`: the SIGKILL the
 * escalation sends lands on the one process, so the test leaves no orphan.
 *
 * The script writes `readyFile` AFTER installing its SIGTERM handler, so the
 * test can wait for the handler to be live before triggering the escalation —
 * otherwise SIGTERM could land during Node startup and kill the child by the
 * default disposition, faking a pass/fail for the wrong reason.
 */
async function withIgnoreTermWrapper<T>(fn: (readyFile: string) => Promise<T>): Promise<T> {
	return withTempPiBin(
		"brl-ignore-term-",
		(dir) => {
			const script = path.join(dir, "ignore-term.js");
			fs.writeFileSync(
				script,
				`#!/usr/bin/env node\n` +
					`const fs = require("node:fs");\n` +
					`process.on("SIGTERM", () => {});\n` +
					`fs.writeFileSync(${JSON.stringify(path.join(dir, "ready"))}, "ready");\n` +
					`setInterval(() => {}, 1000);\n`,
				{ mode: 0o755 },
			);
			return script;
		},
		(dir) => fn(path.join(dir, "ready")),
	);
}

/**
 * Record every signal `ChildProcess.prototype.kill` receives (with the target
 * pid), then call through. The runner's kill paths go through `proc.kill(...)`,
 * so this is an exact observation of SIGTERM/SIGKILL delivery — issue #303's
 * "force-kill spy".
 */
/** One recorded `kill()` call: the signal, the target pid, and when it landed. */
interface KillCall {
	signal: string;
	pid: number | undefined;
	at: number;
}

function spyOnChildKill(): { calls: KillCall[] } {
	const calls: KillCall[] = [];
	const original = ChildProcess.prototype.kill;
	vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
		this: ChildProcess,
		signal?: NodeJS.Signals | number,
	) {
		calls.push({ signal: String(signal), pid: this.pid, at: Date.now() });
		return original.call(this, signal as NodeJS.Signals);
	});
	return { calls };
}

/** The pid carried by the first recorded SIGKILL, or undefined. */
function sigkillPid(calls: KillCall[]): number | undefined {
	return calls.find((c) => c.signal === "SIGKILL")?.pid;
}

/**
 * Elapsed ms from the first SIGTERM to the first SIGKILL in a kill-spy trace.
 * The stubborn-child tests run with a 100 ms grace; a regression back to the
 * full 5 s `SIGKILL_GRACE_MS` would blow the upper bound asserted on this (the
 * probe measured ~101 ms SIGTERM→SIGKILL).
 */
function escalationElapsedMs(calls: KillCall[]): number {
	const sigterm = calls.find((c) => c.signal === "SIGTERM");
	const sigkill = calls.find((c) => c.signal === "SIGKILL");
	if (!sigterm || !sigkill) {
		throw new Error("kill trace is missing its SIGTERM or SIGKILL");
	}
	return sigkill.at - sigterm.at;
}

describe("shutdown reap", () => {
	it("kills a registered in-flight child", async () => {
		// KILL PATH: the escalation's early exit is a live group observation.
		declareLiveScan("kill-path", "escalateKill polls the real groupHasMembers; the early exit is a live observation");
		await withSleepWrapper(async () => {
			const marker = `reap-${crypto.randomUUID()}`;
			const promise = launchForeground(marker);
			await waitUntil(() => activeChildCount() === 1, 5000);
			const pids = await reapActiveChildren();
			await promise;
			expect(pids).toHaveLength(1);
			expect(pidAlive(pids[0])).toBe(false);
			expect(activeChildCount()).toBe(0);
		});
	}, 20000);

	it("B4: reaps a 300ms-timeout child without the old fixed 5s wait", async () => {
		await withSleepWrapper(async () => {
			const started = Date.now();
			const marker = `reap-b4-${crypto.randomUUID()}`;
			// #244: the group-empty observation is FORCED through the mock instead of
			// waiting for a live `/proc` scan to complete, and it is installed BEFORE the
			// spawn. `groupHasMembers` answers `false` from an empty listing without reading
			// any pid's stat, for ANY pgid — so the forcing needs no pid, and the 300 ms
			// timeout escalation (started inside `launchForeground`, settled on the child's
			// `close`) can never read the kernel: a pid-dependent install is inherently
			// ordered AFTER the spawn, so any fixture set-up delay inside that window would
			// re-open the race — the margin was narrow, but a margin is not an ordering.
			// (This used to pin the tracked pid into the listing so the marker sweep stayed a
			// real `environ` read, and that is exactly what made it pid-dependent.)
			// TRADE-OFF, stated: with an empty listing this test no longer observes a real
			// `environ` in the marker sweep — the sweep's live coverage is the shutdown-reap
			// test above and B5. What B4 proves is unchanged: the reap returns as soon as the
			// child is dead instead of waiting the full 5 s `SIGKILL_GRACE_MS`.
			fsMockControl.dirEntries = [];
			const promise = launchForeground(marker, 300);
			await waitUntil(() => activeChildCount() === 1, 5000);
			const pids = await reapActiveChildren();
			await promise;
			const elapsed = Date.now() - started;
			expect(pids).toHaveLength(1);
			expect(pidAlive(pids[0])).toBe(false);
			// Early exit: SIGTERM kills the wrapper promptly. The old implementation
			// always awaited the full 5s SIGKILL_GRACE_MS here.
			expect(elapsed).toBeLessThan(3000);
		});
	}, 20000);

	it("B5: two concurrent children sharing a marker stay independently tracked", async () => {
		// KILL PATH: same live group poll as B4, on two tracked children.
		declareLiveScan("kill-path", "escalateKill polls the real groupHasMembers for both tracked children");
		await withSleepWrapper(async () => {
			const marker = `collide-${crypto.randomUUID()}`;
			const first = launchForeground(marker);
			await waitUntil(() => activeChildCount() === 1, 5000);
			const second = launchForeground(marker);
			await waitUntil(() => activeChildCount() === 2, 5000);
			await waitUntil(() => findByMarker(marker).length === 2, 5000);

			// Kill ONE child directly: only its registry entry may be removed. Before
			// B5 the marker-keyed map collapsed both, so this close untracked the
			// still-live second child and the reap below missed it.
			process.kill(findByMarker(marker)[0], "SIGKILL");
			await waitUntil(() => activeChildCount() === 1, 5000);

			const reaped = await reapActiveChildren();
			await Promise.allSettled([first, second]);
			expect(reaped).toHaveLength(1);
			expect(pidAlive(reaped[0])).toBe(false);
			expect(activeChildCount()).toBe(0);
		});
	}, 20000);

	it("#299 Option A: reaps a marker-carrying GRANDCHILD alongside the tracked child", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the tracked child and its marker grandchild are reaped through the
		// real escalation, whose early exit polls the live group scan.
		declareLiveScan("kill-path", "reapActiveChildren reaps two live pids; the group-empty poll reads the real scan");
		await withGrandchildWrapper(async (pidFile) => {
			const marker = `grandchild-reap-${crypto.randomUUID()}`;
			const promise = launchForeground(marker);
			await waitUntil(() => activeChildCount() === 1, 5000);
			const grandchildPid = await readGrandchildPid(pidFile);
			// One marker now spans TWO pids: the tracked direct child and the grandchild.
			await waitUntil(() => findByMarker(marker).includes(grandchildPid), 5000);
			expect(findByMarker(marker).length).toBeGreaterThanOrEqual(2);
			const before = findByMarker(marker).sort((a, b) => a - b);

			const reaped = await reapActiveChildren();

			// #322: this is an END-TO-END ACCOUNTING case, NOT shutdown isolation.
			// The tracked wrapper is a real `runSubagent` child, so killing it fires
			// the run's own exit sweep (runner.ts:955), which targets the SAME marker
			// tree and can kill the grandchild before these pre-settle checks run. A
			// grandchild death here is therefore NOT attributable to the shutdown
			// reap. The attribution test is the isolated #322 case below (no
			// `runSubagent`). These checks only pin that the shutdown result
			// enumerates the pid and that the tree is gone by run settle.
			expect(reaped).toContain(grandchildPid);
			await waitUntil(() => !pidAlive(grandchildPid), 5000);
			expect(pidAlive(grandchildPid)).toBe(false);
			await waitUntil(() => findByMarker(marker).length === 0, 5000);
			expect(findByMarker(marker)).toEqual([]);

			await promise;

			// One escalation window ended the whole inherited tree (probe 1b).
			expect(reaped).toContain(grandchildPid);
			await waitUntil(() => findByMarker(marker).length === 0, 5000);
			expect(findByMarker(marker)).toEqual([]);
			expect(pidAlive(grandchildPid)).toBe(false);
			expect(activeChildCount()).toBe(0);
			// Evidence: record the pids observed before/after for the PR body.
			console.log(`#299-A reapActiveChildren pids BEFORE=${JSON.stringify(before)} REAPED=${JSON.stringify(reaped)} grandchildAliveAfter=${pidAlive(grandchildPid)}`);
		});
	}, 20000);

	it("#322 isolation: reapActiveChildren ALONE reaps the child AND its marker grandchild", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the seam-isolated reap's early exit is a live group observation.
		declareLiveScan("kill-path", "the isolated reap's group-empty poll reads the real scan");
		await withGrandchildWrapper(async (pidFile, script) => {
			const marker = `isolated-reap-${crypto.randomUUID()}`;
			// Launch the wrapper DIRECTLY — no `runSubagent`, so the run's exit sweep
			// (runner.ts:955) is never in the picture. The only kill path in play is
			// `reapActiveChildren`'s own tracked-child + marker union, which makes the
			// grandchild death assertion attributable to the shutdown reap.
			const wrapper = track(
				spawn(script, [], {
					stdio: "ignore",
					env: { ...process.env, [CHILD_MARKER_ENV_KEY]: marker },
				}),
			);
			const wrapperPid = await waitForSpawn(wrapper);
			const deregister = __registerActiveChildForTest(wrapper, marker);
			try {
				const grandchildPid = await readGrandchildPid(pidFile);
				await waitUntil(() => findByMarker(marker).includes(grandchildPid), 5000);
				const before = findByMarker(marker).sort((a, b) => a - b);

				const reaped = await reapActiveChildren();

				// The reaped set enumerates BOTH pids: the tracked wrapper (ChildProcess
				// target) and the marker-only grandchild (marker sweep).
				expect(reaped).toContain(wrapperPid);
				expect(reaped).toContain(grandchildPid);
				// No run is awaited here, so nothing else can have killed the grandchild.
				// The settle window below only grants /proc a tick to drop the entry; the
				// ASSERTION is the tripwire (a no-op marker target must fail here).
				await waitUntil(
					() => !pidAlive(wrapperPid) && !pidAlive(grandchildPid),
					5000,
					false,
				);
				expect(pidAlive(wrapperPid)).toBe(false);
				expect(pidAlive(grandchildPid)).toBe(false);
				console.log(
					`#322 isolation BEFORE=${JSON.stringify(before)} REAPED=${JSON.stringify(reaped)} wrapperPid=${wrapperPid} grandchildPid=${grandchildPid}`,
				);
			} finally {
				deregister();
			}
		});
	}, 20000);

	it("#299 Option B: reapActiveChildren group-kills a marker-STRIPPED grandchild", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the group SIGKILL only reaches the scrubbed grandchild because the
		// live scan still reports a member in the leader's group.
		declareLiveScan("kill-path", "the group stays non-empty only per a real scan of the scrubbed grandchild");
		await withGrandchildWrapper(async (pidFile) => {
			const marker = `boundary-${crypto.randomUUID()}`;
			const promise = launchForeground(marker);
			await waitUntil(() => activeChildCount() === 1, 5000);
			const grandchildPid = await readGrandchildPid(pidFile);
			// The tracked child carries the marker; the scrubbed grandchild does not.
			await waitUntil(() => findByMarker(marker).length >= 1, 5000);
			expect(findByMarker(marker)).not.toContain(grandchildPid);

			const reaped = await reapActiveChildren();
			await promise;

			// Option A could not see a grandchild that scrubbed the marker. Under
			// Option B the tracked child is its own group leader (detached, D1), so the
			// group signal reaches that scrubbed descendant anyway — the residual is
			// closed. This is an END-TO-END case (the run's own exit sweep may share
			// the kill); T2 is the seam-isolated, attributable version.
			expect(reaped).not.toContain(grandchildPid); // accounting is still pid/marker-based
			await waitUntil(() => !pidAlive(grandchildPid), 5000);
			expect(pidAlive(grandchildPid)).toBe(false);
			console.log(`#299-B boundary grandchild=${grandchildPid} aliveAfterShutdownReap=${pidAlive(grandchildPid)} markerVisible=${findByMarker(marker).includes(grandchildPid)}`);
		}, true);
	}, 20000);

	it("#299 T1: a runSubagent child is its own process-group leader (detached)", async () => {
		if (!isProcAvailable()) return;
		// The child's live pgrp IS the assertion, and the run's settle kills it through
		// the real group path (whose emptiness the escalation polls live).
		declareLiveScan("kill-path", "the subject is the child's live pgrp value; the run settle then kills it via the real group path");
		await withSleepWrapper(async () => {
			const marker = `pgrp-${crypto.randomUUID()}`;
			const promise = launchForeground(marker);
			// Capture the pid INSIDE the predicate so a transient second `/proc` read
			// cannot observe an empty scan between readiness and the read below.
			let childPid = 0;
			await waitUntil(() => {
				const found = findByMarker(marker);
				if (found.length === 0) return false;
				childPid = found[0];
				return true;
			}, 5000);
			// Safety net: if an assertion below fails before the reap, afterEach still
			// SIGKILLs this runSubagent child (it is not a `spawned` ChildProcess here).
			strayPids.add(childPid);
			// `detached: true` made the child a session/group leader — the invariant
			// every group kill path (`kill(-pid)`) depends on.
			expect(readProcessGroup(childPid)).toBe(childPid);
			await reapActiveChildren();
			await promise;
			expect(pidAlive(childPid)).toBe(false);
		});
	}, 20000);

	it("#299 T1-false: the spawn gate leaves the child in the parent's group when the capability is off", async () => {
		if (!isProcAvailable()) return;
		// READER PROBE: two live pgrp VALUES are compared; nothing here decides a kill
		// path from them.
		declareLiveScan("reader-probe", "compares the child's live pgrp value with this process's; no kill decision rides on it");
		// The capability gate is consulted at the SPAWN SITE, not only at the kill
		// sites. Forcing it FALSE must make `runSubagent` spawn a NON-detached child,
		// so the child inherits the conductor's process group instead of leading its
		// own. T1 covers the TRUE branch (`pgrp === pid`); this covers the false one.
		// M-g tripwire: forcing `detached: true` unconditionally at the spawn site
		// fails HERE — the child would then be its own group leader.
		__setProcessGroupKillSupportedForTest(false);
		await withSleepWrapper(async () => {
			const marker = `pgrp-gate-off-${crypto.randomUUID()}`;
			const promise = launchForeground(marker);
			// Capture the pid INSIDE the predicate so a transient second `/proc` read
			// cannot observe an empty scan between readiness and the read below.
			let childPid = 0;
			await waitUntil(() => {
				const found = findByMarker(marker);
				if (found.length === 0) return false;
				childPid = found[0];
				return true;
			}, 5000);
			// Safety net: if an assertion below fails before the reap, afterEach still
			// SIGKILLs this runSubagent child (it is not a `spawned` ChildProcess here).
			strayPids.add(childPid);
			const childGroup = readProcessGroup(childPid);
			// NOT its own group leader...
			expect(childGroup).not.toBe(childPid);
			// ...it inherits the conductor's process group (the vitest worker).
			expect(childGroup).toBe(readProcessGroup(process.pid));
			// The run still works and terminates through the direct-only fallback reap.
			await reapActiveChildren();
			await promise;
			expect(pidAlive(childPid)).toBe(false);
		});
	}, 20000);

	it("#299 T2: reapActiveChildren group-kills an env-SCRUBBED grandchild (seam-isolated)", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the scrubbed grandchild dies only through the real group SIGKILL,
		// and the escalation polls the live scan until its grace expires.
		declareLiveScan("kill-path", "the scrubbed grandchild dies only via the real group kill; the escalation polls the live scan");
		await withGrandchildWrapper(async (pidFile, script) => {
			const marker = `scrub-reap-${crypto.randomUUID()}`;
			// Spawn the wrapper DETACHED — models a real runSubagent child (D1) so its
			// group id is its own pid — then register it via the #322 seam. No
			// `runSubagent` is awaited, so only `reapActiveChildren` can have killed the
			// scrubbed grandchild: the death assertion is attributable.
			const wrapper = track(
				spawn(script, [], {
					stdio: "ignore",
					env: { ...process.env, [CHILD_MARKER_ENV_KEY]: marker },
					detached: true,
				}),
			);
			const wrapperPid = await waitForSpawn(wrapper);
			const deregister = __registerActiveChildForTest(wrapper, marker);
			try {
				const grandchildPid = await readGrandchildPid(pidFile);
				// Same group as the wrapper, but NO marker: invisible to the scan.
				expect(readProcessGroup(grandchildPid)).toBe(wrapperPid);
				expect(findByMarker(marker)).not.toContain(grandchildPid);

				const reaped = await reapActiveChildren();
				expect(reaped).toContain(wrapperPid);
				await waitUntil(() => !pidAlive(wrapperPid) && !pidAlive(grandchildPid), 5000);
				expect(pidAlive(wrapperPid)).toBe(false);
				expect(pidAlive(grandchildPid)).toBe(false);
				console.log(`#299-B T2 wrapper=${wrapperPid} scrubbedGrandchild=${grandchildPid} aliveAfter=${pidAlive(grandchildPid)}`);
			} finally {
				deregister();
			}
		}, true);
	}, 20000);

	it("#299 T4: a TERM-stubborn group member is SIGKILLed after its leader exits (D5)", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: only the unconditional final group SIGKILL can end the stubborn
		// member, and whether the group still has a member is a live scan answer.
		declareLiveScan("kill-path", "the surviving member is only reachable through a live group scan; the final group SIGKILL ends it");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-stubborn-"));
		try {
			const memberPidFile = path.join(dir, "member.pid");
			const readyFile = path.join(dir, "ready");
			const leader = track(spawnStubbornGroup(memberPidFile, readyFile));
			const leaderPid = await waitForSpawn(leader);
			await once(leader, "exit"); // leader gone; the group persists via the member
			await waitUntil(() => !pidAlive(leaderPid), 2000);
			await waitUntil(() => fs.existsSync(memberPidFile) && fs.existsSync(readyFile), 5000);
			const memberPid = Number(fs.readFileSync(memberPidFile, "utf-8").trim());
			strayPids.add(memberPid);
			await waitUntil(() => pidAlive(memberPid), 5000);
			expect(pidAlive(leaderPid)).toBe(false); // verifyDeath is already true

			// The leader is already dead (so the leader-based survivor `forceKill` is
			// skipped) and the member ignores SIGTERM. Only the UNCONDITIONAL final
			// group SIGKILL (D5) can end it.
			const deps = { ...defaultRecoveryDeps(), graceMs: 1000, pollMs: 20 };
			const survivors = await reapPids([leaderPid], deps);
			await waitUntil(() => !pidAlive(memberPid), 5000);
			expect(pidAlive(memberPid)).toBe(false);
			expect(survivors).toEqual([]);
			console.log(`#299-B T4 leader=${leaderPid} stubbornMember=${memberPid} aliveAfter=${pidAlive(memberPid)}`);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 20000);

	it("#299 T5: the platform gate disables group dispatch (Windows fallback)", async () => {
		if (!isProcAvailable()) return;
		const spy = spyOnProcessKillGroups();
		try {
			__setProcessGroupKillSupportedForTest(false);
			expect(supportsProcessGroupKill()).toBe(false);
			const deps = defaultRecoveryDeps();
			// The capability gate is the presence of the group primitive: on win32 it
			// is simply not wired, so `reapPids` selects direct-only pid targets.
			expect(deps.killGroup).toBeUndefined();
			const sleeper = track(spawnSleeper());
			const pid = await waitForSpawn(sleeper);
			await reapPids([pid], { ...deps, graceMs: 100, pollMs: 10 });
			await waitUntil(() => !pidAlive(pid), 2000);
			expect(pidAlive(pid)).toBe(false);
			expect(spy.groupPids).toEqual([]);
			console.log(`#299-B T5 platformGate=false directReap=true groupPids=${JSON.stringify(spy.groupPids)}`);
		} finally {
			spy.restore();
			__setProcessGroupKillSupportedForTest(undefined);
		}
	}, 20000);

	it("#299 T6: a pid with no marker is never group-signaled", async () => {
		if (!isProcAvailable()) return;
		// A detached process that carries NO run marker: it belongs to no run tree.
		const foreign = track(
			spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
				stdio: "ignore",
				detached: true,
			}),
		);
		const foreignPid = await waitForSpawn(foreign);
		const spy = spyOnProcessKillGroups();
		try {
			const marker = `absent-${crypto.randomUUID()}`;
			const deps = { ...defaultRecoveryDeps(), graceMs: 100, pollMs: 10 };
			const summary = await runBootScan({
				records: [
					record({
						id: "t6-no-marker",
						owner: { pid: DEAD_PID, start: "100" },
						childMarker: marker,
					}),
				],
				deps,
				mark: () => true,
			});
			expect(summary.reaped).toBe(0);
			// Identity is enforced by the marker: no match → no target → no signal,
			// group or direct, for the foreign leader.
			expect(spy.groupPids).toEqual([]);
			await waitUntil(() => pidAlive(foreignPid), 500);
			expect(pidAlive(foreignPid)).toBe(true);
			console.log(`#299-B T6 foreign=${foreignPid} groupPids=${JSON.stringify(spy.groupPids)}`);
		} finally {
			spy.restore();
		}
	}, 20000);
});

// ---------------------------------------------------------------------------
// #299 review fix — A1 signal-time marker verification, A2 group-empty grace
// ---------------------------------------------------------------------------

describe("#299 review A1: signal-time marker verification", () => {
	it("does NOT signal an alive pid that no longer carries the marker (reused pid)", async () => {
		if (!isProcAvailable()) return;
		// A detached, marker-free foreign process is exactly the state a reused pid
		// is in. The scan-time match is stubbed via `markerOfPid`; the PRODUCTION
		// `pidHasMarker` verifier then reads no marker at signal time. Removing the
		// signal-time gate lets the stale SIGTERM/SIGKILL reach this process.
		const foreign = track(
			spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
				stdio: "ignore",
				detached: true,
			}),
		);
		const foreignPid = await waitForSpawn(foreign);
		const marker = `reused-${crypto.randomUUID()}`;
		// The fixture claim, stated honestly: the foreign leader's group IS empty. It is
		// asserted with a bounded retry (#644) because a live scan of a busy host can be
		// PARTIAL (`undefined`) for a moment — never asserted from a single sample.
		await expectEmptyGroup(foreignPid);
		const { deps, killCalls, groupCalls } = recordingDeps({
			graceMs: 200,
			pollMs: 20,
			// The GUARD is this test's subject, so its input is pinned: the group is
			// genuinely empty (just observed) and the reader is stubbed to say so. Without
			// the stub a transiently partial scan would report the refused final group
			// SIGKILL as a survivor and the fixture would flake (#644).
			groupHasMembers: () => false,
		});

		const survivors = await reapPids([foreignPid], deps, () => marker);

		// No signal, group or direct, reaches the foreign process/group.
		expect(killCalls).toEqual([]);
		expect(groupCalls).toEqual([]);
		expect(survivors).toEqual([]);
		expect(pidAlive(foreignPid)).toBe(true);
		console.log(
			`#299-A1 reused foreign=${foreignPid} killCalls=${JSON.stringify(killCalls)} groupCalls=${JSON.stringify(groupCalls)} aliveAfter=${pidAlive(foreignPid)}`,
		);
	}, 20000);

	it("still signals a live marker pid — group AND direct (positive path)", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the guard must ALLOW the signals to a live marker pid, and the
		// group refusals are classified from the live scan.
		declareLiveScan("kill-path", "the guard must allow group+direct signals to a live marker pid; the group refusals come from the live scan");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-guard-"));
		try {
			const marker = `guarded-${crypto.randomUUID()}`;
			const readyFile = path.join(dir, "ready");
			// A SIGTERM-IGNORING process, spawned WITHOUT `detached` so it is NOT a
			// group leader: `kill(-pid)` names no group (ESRCH, swallowed) and the
			// DIRECT TERM/KILL are the effective signals. That makes the positive path
			// deterministic — a real group leader would die on the group SIGKILL and
			// the (redundant) direct SIGKILL would be correctly skipped by the guard.
			const code =
				`const fs=require('node:fs');` +
				`process.on('SIGTERM',()=>{});` +
				`fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');` +
				`setInterval(()=>{},1000)`;
			const child = track(
				spawn(process.execPath, ["-e", code], {
					stdio: "ignore",
					env: { ...process.env, [CHILD_MARKER_ENV_KEY]: marker },
				}),
			);
			const childPid = await waitForSpawn(child);
			await waitUntil(() => fs.existsSync(readyFile) && findByMarker(marker).includes(childPid), 5000);
			const { deps, killCalls, groupCalls } = recordingDeps({ graceMs: 300, pollMs: 20 });

			const survivors = await reapPids([childPid], deps, () => marker);

			// The guard ALLOWED the signals while the marker was present: the direct TERM
			// was dispatched (the process survived it), and the after-grace direct KILL
			// ended it. The group signals were dispatched too (ESRCH here).
			expect(killCalls).toContainEqual([childPid, "SIGTERM"]);
			expect(killCalls).toContainEqual([childPid, "SIGKILL"]);
			expect(groupCalls).toContainEqual([childPid, "SIGTERM"]);
			expect(groupCalls).toContainEqual([childPid, "SIGKILL"]);
			expect(survivors).toEqual([]);
			await waitUntil(() => !pidAlive(childPid), 2000);
			expect(pidAlive(childPid)).toBe(false);
			console.log(
				`#299-A1 positive child=${childPid} killCalls=${JSON.stringify(killCalls)} groupCalls=${JSON.stringify(groupCalls)} aliveAfter=${pidAlive(childPid)}`,
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 20000);
});

// ---------------------------------------------------------------------------
// #299 re-review A.1 — the pidGone two-read race and honest survivor reporting
// ---------------------------------------------------------------------------

describe("#299 re-review A.1: reaped-pid classification + honest reporting", () => {
	// #644: the same fixture, parametrised over BOTH vanished codes. `ENOENT` is the
	// REAL reaping answer (the leader is fully gone); `ESRCH` is what a reaped pid's
	// read answers when the record was opened and the task released before the read,
	// so that arm installs the fault on the reaped leader's stat path.
	it.each(["ENOENT", "ESRCH"] as const)(
		"T1 (%s): positive liveness then a vanished stat read is GONE; the live group member is still killed",
		async (vanishedCode) => {
			if (!isProcAvailable()) return;
			// KILL PATH: the reaped leader's group SIGKILL is a kill-path outcome read off
			// the live scan (the reaped pid's stat is forced; the rest is real).
			declareLiveScan("kill-path", "the reaped-leader group SIGKILL is decided from the live scan; only the vanished code is forced");
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-reap-race-"));
			try {
				const memberPidFile = path.join(dir, "member.pid");
				const readyFile = path.join(dir, "ready");
				const marker = `race-${crypto.randomUUID()}`;
				// A DETACHED leader that exits, leaving a TERM-stubborn member alive in its
				// group — the reaped-leader + live-member fixture (the D5 shape).
				const leader = track(spawnStubbornGroup(memberPidFile, readyFile));
				const leaderPid = await waitForSpawn(leader);
				await once(leader, "exit");
				await waitUntil(() => !pidAlive(leaderPid), 2000);
				await waitUntil(() => fs.existsSync(memberPidFile) && fs.existsSync(readyFile), 5000);
				const memberPid = Number(fs.readFileSync(memberPidFile, "utf-8").trim());
				strayPids.add(memberPid);
				await waitUntil(() => pidAlive(memberPid), 5000);
				expect(pidAlive(leaderPid)).toBe(false);
				expect(readProcessGroup(memberPid)).toBe(leaderPid);

				// Deterministic interleaving: the liveness sample reports the leader alive
				// while its `/proc/<leaderPid>/stat` is gone — a leader REAPED between the
				// two `pidGone` reads. In the `ENOENT` arm only the sample is forced and the
				// stat read, the marker read and every signal are REAL; the `ESRCH` arm also
				// forces the vanilla code on that one path (#644), because a reaped pid's
				// REAL read answers `ENOENT` and the other vanished code has no honest way
				// to be provoked. Cleared in `finally` so the fault cannot leak.
				const originalKill = process.kill;
				const killSpy = vi.spyOn(process, "kill").mockImplementation(((
					pid: number,
					signal?: NodeJS.Signals | number,
				) => {
					if (pid === leaderPid && signal === 0) return true;
					return originalKill(pid, signal as NodeJS.Signals);
				}) as typeof process.kill);
				const clearVanishedFault =
					vanishedCode === "ESRCH"
						? (() => {
								fsMockControl.statErrors.set(`/proc/${leaderPid}/stat`, errno("ESRCH"));
								return () => {
									fsMockControl.statErrors.delete(`/proc/${leaderPid}/stat`);
								};
							})()
						: () => {};
				try {
					// The classification fix (M-a tripwire: reverting it fails here).
					expect(pidGone(leaderPid)).toBe(true);

					const { deps, killCalls, groupCalls } = recordingDeps({ graceMs: 300, pollMs: 20 });
					const survivors = await reapPids([leaderPid], deps, () => marker);

					// The guard ALLOWED the group dispatch: a reaped leader does not make its
					// group foreign, so both the group SIGTERM and the final group SIGKILL were
					// sent. The DIRECT signals are correctly skipped (the leader itself is gone).
					expect(groupCalls).toContainEqual([leaderPid, "SIGTERM"]);
					expect(groupCalls).toContainEqual([leaderPid, "SIGKILL"]);
					expect(killCalls).toEqual([]);
					// Only the unconditional final group SIGKILL can end the TERM-stubborn
					// member; it must actually die.
					await waitUntil(() => !pidAlive(memberPid), 5000);
					expect(pidAlive(memberPid)).toBe(false);
					// Empty because it was KILLED, not because it was skipped.
					expect(survivors).toEqual([]);
					console.log(
						`#299-A1 T1 leader=${leaderPid} member=${memberPid} groupCalls=${JSON.stringify(groupCalls)} survivors=${JSON.stringify(survivors)}`,
					);
				} finally {
					clearVanishedFault();
					killSpy.mockRestore();
				}
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
		20000,
	);

	// #644 — the CI failure of PR #643, deterministically. A REAPED listed sibling answers
	// `ESRCH`; reading that as a PARTIAL inspection made `groupHasMembers` answer UNKNOWN
	// (`undefined`), and the refused final group SIGKILL was then reported as an
	// unsignalled survivor for the foreign leader. Before the fix: `survivors` is
	// `[leaderPid]` and the escalation stalls the whole grace window.
	it("an ESRCH member read does not turn a foreign leader into a survivor", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: NOT the scan — the listing and the ghost's errno are both forced, so
		// `groupHasMembers` never reads a stat. Measured by dumping this fixture's live-read
		// log: EVERY live `/proc/<pid>/stat` path this test records belongs to the foreign
		// LEADER, repeated — never the ghost's, never a scanned member — so the only live
		// reader is `pidGone(leaderPid)` in the signal guard. Those samples ARE the
		// kill-path claim: the leader reading as ALIVE-but-not-ours is what refuses every
		// signal, and the ghost's `ESRCH` is what decides the group is provably empty under
		// it.
		declareLiveScan("kill-path", "the scan is mock-forced (listing + the ghost's errno); the live read is pidGone(leaderPid) in the signal guard — a live marker-less leader is what refuses the signals, and that refusal is the subject");
		const marker = `esrch-sibling-${crypto.randomUUID()}`;
		// A genuinely REAPED pid to list: it is started, allowed to exit, and its pid is
		// then only a stale listing entry — exactly the pid whose read the kernel answers
		// with a vanished code.
		const ghost = track(spawn(process.execPath, ["-e", ""], { stdio: "ignore" }));
		const ghostPid = await waitForSpawn(ghost);
		await once(ghost, "exit");
		// A DETACHED, marker-free leader: ALIVE, so the signal guard treats it as a
		// possible REUSED pid and refuses every signal. Its group is genuinely empty.
		const leader = track(
			spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
				stdio: "ignore",
				detached: true,
			}),
		);
		const leaderPid = await waitForSpawn(leader);
		try {
			// The listing and the vanished errno are both forced, so the scan shape is
			// deterministic: the leader (skipped — it is the pgid), the reaped GHOST with
			// `ESRCH`, and one non-numeric entry. Every signal and liveness read stays real.
			fsMockControl.dirEntries = [String(leaderPid), String(ghostPid), "self"];
			fsMockControl.statErrors.set(`/proc/${ghostPid}/stat`, errno("ESRCH"));
			// The fix's claim in one line: the ESRCH read is absence-of-process evidence, so
			// the scan is COMPLETE and the group is positively empty — never `undefined`.
			expect(groupHasMembers(leaderPid)).toBe(false);

			const { deps, killCalls, groupCalls } = recordingDeps({ graceMs: 60, pollMs: 20 });
			// F7 (#645 review): `survivors === []` also holds when the final group SIGKILL is
			// never ATTEMPTED, so record every refusal and assert the `forceKillGroup` phase
			// was reached and refused. That is the distinguishing signal for this fix: the
			// scan said positively-empty, so the refusal must be recorded as clean.
			const skips: Array<[number, NodeJS.Signals, string]> = [];
			const survivors = await reapPids(
				[leaderPid],
				deps,
				() => marker,
				(pid, signal, phase) => skips.push([pid, signal, phase]),
			);

			// Every guard check refused (the leader is not ours), so nothing was signalled —
			// and a refused group SIGKILL over a PROVABLY empty group is not a survivor.
			expect(skips.filter(([, , phase]) => phase === "forceKillGroup")).toEqual([
				[leaderPid, "SIGKILL", "forceKillGroup"],
			]);
			expect(groupCalls).toEqual([]);
			expect(killCalls).toEqual([]);
			expect(survivors).toEqual([]);
			expect(pidAlive(leaderPid)).toBe(true);
			console.log(
				`#644 esrch-sibling leader=${leaderPid} ghost=${ghostPid} survivors=${JSON.stringify(survivors)}`,
			);
		} finally {
			fsMockControl.statErrors.delete(`/proc/${ghostPid}/stat`);
			fsMockControl.dirEntries = undefined;
		}
	}, 20000);

	it("T2: a refused final group SIGKILL over a live group is reported as a survivor", async () => {
		const pid = 4242;
		const marker = `refused-${crypto.randomUUID()}`;
		const killGroup = vi.fn();
		const deps: RecoveryDeps = {
			pidAlive: (p) => p !== DEAD_PID,
			startTokenOf: () => "100",
			findByMarker: () => [pid],
			kill: vi.fn(),
			killGroup,
			// Alive but no longer ours (the reuse case): the guard refuses every signal.
			verifyMarker: () => false,
			pidGone: () => false,
			// ...but the targeted group still has live members.
			groupHasMembers: () => true,
			sleep: async () => {},
			graceMs: 0,
		};
		const warns: Array<{ message: string; data: Record<string, unknown> }> = [];
		const log = {
			warn: (message: string, data?: Record<string, unknown>) => warns.push({ message, data: data ?? {} }),
		};

		const outcome = await recoverRecord(
			record({ id: "t2-refused", owner: { pid: DEAD_PID, start: "100" }, childMarker: marker }),
			deps,
			log,
		);
		expect(outcome.decision).toBe("mark");
		expect(outcome.reaped).toEqual([pid]);
		// M-b tripwire: making the report unconditionally clean fails HERE.
		expect(outcome.survived).toEqual([pid]);
		// The refusal is still logged, and no unverified signal was sent.
		expect(warns.some((w) => w.data.pid === pid)).toBe(true);
		expect(killGroup).not.toHaveBeenCalled();
		console.log(`#299-A1 T2 refused pid=${pid} survived=${JSON.stringify(outcome.survived)}`);
	});
});

/**
 * #299 fix A.2/A.3/A.4/A.5 — the SHARED fixture behind the four three-state
 * cases: a live DETACHED leader (its own pgid) with a live same-group member and
 * a readiness handshake, reaped through the real production deps with a `/proc`
 * fault injected AFTER readiness. The helper owns the temp dir, the process
 * cleanup and the fault teardown; `assert` receives the observation so each case
 * keeps its DISTINGUISHING assertions (the two halves) at the same strictness.
 */
interface MembershipObservation {
	leaderPid: number;
	memberPid: number;
	survivors: number[];
	elapsed: number;
	killCalls: Array<[number, NodeJS.Signals]>;
	groupCalls: Array<[number, NodeJS.Signals]>;
}

async function withMembershipCase(
	tag: string,
	installFault: (memberPid: number) => () => void,
	assert: (observation: MembershipObservation) => void | Promise<void>,
): Promise<void> {
	if (!isProcAvailable()) return;
	// KILL PATH (the principled exemption, #244 decision Q2): the live same-pgid member
	// IS the fixture — forcing the scan would make PARTIAL-vs-EMPTY a tautology.
	declareLiveScan("kill-path", "the live same-pgid member IS the fixture: a forced scan would make the PARTIAL-vs-EMPTY distinction a tautology");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `brl-${tag}-`));
	try {
		const memberPidFile = path.join(dir, "member.pid");
		const readyFile = path.join(dir, "ready");
		// A live, DETACHED leader (its own pgid) with a live same-group member. The
		// leader carries NO run marker, so the signal guard — which refuses a signal
		// to a LIVE pid that is not ours — refuses every group signal, leaving a live
		// group we targeted.
		const leaderCode =
			`const {spawn}=require('node:child_process');const fs=require('node:fs');` +
			`const m=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});` +
			`fs.writeFileSync(${JSON.stringify(memberPidFile)}, String(m.pid));` +
			`fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');` +
			`setInterval(()=>{},1000)`;
		const leader = track(spawn(process.execPath, ["-e", leaderCode], { stdio: "ignore", detached: true }));
		const leaderPid = await waitForSpawn(leader);
		strayPids.add(leaderPid);
		await waitUntil(() => fs.existsSync(readyFile) && fs.existsSync(memberPidFile), 5000);
		const memberPid = Number(fs.readFileSync(memberPidFile, "utf-8").trim());
		strayPids.add(memberPid);
		await waitUntil(() => pidAlive(memberPid), 5000);
		// The fixture really has a live same-PGID member the real scan observes.
		expect(readProcessGroup(memberPid)).toBe(leaderPid);
		expect(groupHasMembers(leaderPid)).toBe(true);

		const marker = `${tag}-${crypto.randomUUID()}`;
		const { deps, killCalls, groupCalls } = recordingDeps({ graceMs: 200, pollMs: 20 });
		const clearFault = installFault(memberPid);
		const started = Date.now();
		const survivors = await reapPids([leaderPid], deps, () => marker).finally(clearFault);
		const elapsed = Date.now() - started;
		await assert({ leaderPid, memberPid, survivors, elapsed, killCalls, groupCalls });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("#299 fix A.2: three-state group membership (unknown is never empty)", () => {
	it("T-new: a failed membership inspection is never read as empty (no early-exit; refused group is a survivor)", async () => {
		await withMembershipCase(
			"unknown-members",
			() => {
				// Force the REAL `/proc` listing to fail for the duration of the reap: the
				// production `groupHasMembers` must then answer UNKNOWN (`undefined`), never
				// "positively empty". Every signal and every liveness read below stays real.
				// M-c tripwire: reverting `groupHasMembers` to false-on-unknown fails HERE
				// (both the graceful wait and the survivor report).
				const scanError = new Error("EACCES") as NodeJS.ErrnoException;
				scanError.code = "EACCES";
				fsMockControl.readdirError = scanError;
				return () => {
					fsMockControl.readdirError = undefined;
				};
			},
			({ leaderPid, memberPid, survivors, elapsed, killCalls, groupCalls }) => {
				// Half 1 — UNKNOWN is NOT dead: the escalation ran to at least the grace
				// boundary instead of early-exiting. A false-on-unknown reading would have
				// exited almost immediately. (soft: so M-c reports BOTH halves, not just the
				// first.)
				expect.soft(elapsed).toBeGreaterThanOrEqual(180);
				// Half 2 — the refused final group SIGKILL over a still-unknown group is a
				// survivor; never a clean `[]`.
				expect.soft(survivors).toEqual([leaderPid]);
				// Every guard check refused, so nothing was signaled and the member is alive.
				expect(groupCalls).toEqual([]);
				expect(killCalls).toEqual([]);
				expect(pidAlive(memberPid)).toBe(true);
				console.log(
					`#299-A2 unknown leader=${leaderPid} member=${memberPid} elapsedMs=${elapsed} survivors=${JSON.stringify(survivors)}`,
				);
			},
		);
	}, 20000);

	it("T-new-truncated: a truncated member record is PARTIAL, never empty (no early-exit; refused group is a survivor)", async () => {
		await withMembershipCase(
			"truncated-members",
			(memberPid) => {
				// Force ONLY the live member's `/proc/<pid>/stat` to a truncated record:
				// a valid `)` but too few fields. The production `groupHasMembers` must
				// answer UNKNOWN (`undefined`), never a positively-empty `false`. Every
				// signal and every liveness read below stays real.
				// M-d tripwire: reverting the A.3 numericity/truncation guard fails HERE
				// (both the graceful wait and the survivor report).
				fsMockControl.statContents.set(`/proc/${memberPid}/stat`, `${memberPid} (node) S 1`);
				return () => {
					fsMockControl.statContents.clear();
				};
			},
			({ leaderPid, memberPid, survivors, elapsed, killCalls, groupCalls }) => {
				// Half 1 — UNKNOWN is NOT dead: the escalation honours the full grace
				// window instead of early-exiting on a false-on-truncation reading.
				expect.soft(elapsed).toBeGreaterThanOrEqual(180);
				// Half 2 — the refused final group SIGKILL over the still-unknown group is
				// a survivor; never a clean `[]`.
				expect.soft(survivors).toEqual([leaderPid]);
				// Every guard check refused, so nothing was signaled and the member is alive.
				expect(groupCalls).toEqual([]);
				expect(killCalls).toEqual([]);
				expect(pidAlive(memberPid)).toBe(true);
				console.log(
					`#299-A3 truncated leader=${leaderPid} member=${memberPid} elapsedMs=${elapsed} survivors=${JSON.stringify(survivors)}`,
				);
			},
		);
	}, 20000);

	it("T-new-shifted: a shifted member record (real integer in the pgrp slot) is PARTIAL, never empty", async () => {
		await withMembershipCase(
			"shifted-members",
			(memberPid) => {
				// Force ONLY the live member's `/proc/<pid>/stat` to a SHIFTED record: the
				// state token is gone, so `9999` lands in the pgrp slot. It IS an integer,
				// so the A.3 numeric guard alone read a positively-empty non-member; the A.4
				// state-shape check must answer UNKNOWN (`undefined`). Every signal and every
				// liveness read below stays real.
				// M-e tripwire: reverting the state-shape check fails HERE (both halves).
				fsMockControl.statContents.set(`/proc/${memberPid}/stat`, `${memberPid} (node) 1 1 9999 0 0`);
				return () => {
					fsMockControl.statContents.clear();
				};
			},
			({ leaderPid, memberPid, survivors, elapsed, killCalls, groupCalls }) => {
				// Half 1 — UNKNOWN is NOT dead: no early-exit; the escalation honours the
				// full grace window instead of reading the shifted record as empty.
				expect.soft(elapsed).toBeGreaterThanOrEqual(180);
				// Half 2 — the refused final group SIGKILL over the still-unknown group is
				// a survivor; never a clean `[]`.
				expect.soft(survivors).toEqual([leaderPid]);
				// Every guard check refused, so nothing was signaled and the member is alive.
				expect(groupCalls).toEqual([]);
				expect(killCalls).toEqual([]);
				expect(pidAlive(memberPid)).toBe(true);
				console.log(
					`#299-A4 shifted leader=${leaderPid} member=${memberPid} elapsedMs=${elapsed} survivors=${JSON.stringify(survivors)}`,
				);
			},
		);
	}, 20000);

	it("T-new-aligned: a valid-state-but-misaligned member record is PARTIAL, never empty", async () => {
		await withMembershipCase(
			"aligned-members",
			(memberPid) => {
				// Force ONLY the live member's `/proc/<pid>/stat` to a MISALIGNED record: the
				// state token `R` is valid and `1` lands in the pgrp slot, but the ppid slot
				// holds a non-numeric `S`. The A.4 shape check alone accepted the state; the
				// A.5 prefix contract must reject the alignment and answer UNKNOWN. Every
				// signal and every liveness read below stays real.
				// M-f tripwire: removing the ppid-alignment check fails HERE (both halves).
				fsMockControl.statContents.set(`/proc/${memberPid}/stat`, `${memberPid} (node) R S 1 9999`);
				return () => {
					fsMockControl.statContents.clear();
				};
			},
			({ leaderPid, memberPid, survivors, elapsed, killCalls, groupCalls }) => {
				// Half 1 — UNKNOWN is NOT dead: no early-exit; the escalation honours the
				// full grace window instead of reading the misaligned record as empty.
				expect.soft(elapsed).toBeGreaterThanOrEqual(180);
				// Half 2 — the refused final group SIGKILL over the still-unknown group is
				// a survivor; never a clean `[]`.
				expect.soft(survivors).toEqual([leaderPid]);
				// Every guard check refused, so nothing was signaled and the member is alive.
				expect(groupCalls).toEqual([]);
				expect(killCalls).toEqual([]);
				expect(pidAlive(memberPid)).toBe(true);
				console.log(
					`#299-A5 aligned leader=${leaderPid} member=${memberPid} elapsedMs=${elapsed} survivors=${JSON.stringify(survivors)}`,
				);
			},
		);
	}, 20000);
});

describe("#299 review A2: group-empty grace window", () => {
	it("a same-group member completes its SIGTERM cleanup inside the grace window", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH (the principled exemption, #244 decision Q2): the subject IS a real
		// group emptying — a forced scan would decide the assertion instead of observing it.
		declareLiveScan("kill-path", "the subject is a REAL group emptying as the member cleans up; forcing the scan would decide the assertion");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-grace-"));
		try {
			const memberPidFile = path.join(dir, "member.pid");
			const readyFile = path.join(dir, "ready");
			const doneFile = path.join(dir, "done");
			const marker = `grace-${crypto.randomUUID()}`;
			const leader = track(
				spawnGracefulGroup(memberPidFile, readyFile, doneFile, 350, {
					...process.env,
					[CHILD_MARKER_ENV_KEY]: marker,
				}),
			);
			const leaderPid = await waitForSpawn(leader);
			strayPids.add(leaderPid);
			await waitUntil(() => fs.existsSync(readyFile) && fs.existsSync(memberPidFile), 5000);
			const memberPid = Number(fs.readFileSync(memberPidFile, "utf-8").trim());
			strayPids.add(memberPid);
			expect(readProcessGroup(memberPid)).toBe(leaderPid);

			const { deps } = recordingDeps({ graceMs: 1000, pollMs: 20 });
			const started = Date.now();
			const survivors = await reapPids([leaderPid], deps, () => marker);
			const elapsed = Date.now() - started;

			// The member was NOT SIGKILLed mid-cleanup: it wrote its completion marker.
			await waitUntil(() => fs.existsSync(doneFile), 1000, false);
			expect(fs.existsSync(doneFile)).toBe(true);
			await waitUntil(() => !pidAlive(memberPid), 2000);
			expect(pidAlive(memberPid)).toBe(false);
			expect(survivors).toEqual([]);
			// Group emptied → early exit, well before the 1000 ms grace.
			expect(elapsed).toBeLessThan(1000);
			console.log(
				`#299-A2 cleanup leader=${leaderPid} member=${memberPid} elapsedMs=${elapsed} done=${fs.existsSync(doneFile)}`,
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 20000);

	it("group-empty fast path exits early when the group is truly empty", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH (the principled exemption, #244 decision Q2): the fast path exists
		// only because a live scan positively says the group is empty.
		declareLiveScan("kill-path", "the fast path exits on a live positively-empty group; forcing it would test the mock, not the path");
		const marker = `empty-${crypto.randomUUID()}`;
		const leader = track(
			spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
				stdio: "ignore",
				detached: true,
				env: { ...process.env, [CHILD_MARKER_ENV_KEY]: marker },
			}),
		);
		const leaderPid = await waitForSpawn(leader);
		// #665: spawn() returns child.pid when execve closes libuv's O_CLOEXEC pipe,
		// before create_elf_tables() sets mm->env_start..env_end. Wait for the marker
		// to be readable in /proc/<pid>/environ so SignalGuard does not refuse both
		// SIGTERMs on a transient 0-byte read and force a full-grace SIGKILL fallback.
		await waitUntil(() => pidHasMarker(leaderPid, marker), 5000);
		const groupObservations: Array<boolean | undefined> = [];
		const { deps, killCalls, groupCalls } = recordingDeps({
			graceMs: 1000,
			pollMs: 20,
			groupHasMembers: (pgid) => {
				const hasMembers = groupHasMembers(pgid);
				groupObservations.push(hasMembers);
				return hasMembers;
			},
		});
		const started = Date.now();
		const survivors = await reapPids([leaderPid], deps, () => marker);
		const elapsed = Date.now() - started;
		expect(survivors).toEqual([]);
		// Path assertions (#665): SIGTERM was allowed by the guard, the live scan
		// positively observed the group empty, and Phase A direct SIGKILL never ran.
		expect(groupCalls).toContainEqual([leaderPid, "SIGTERM"]);
		expect(groupObservations).toContain(false);
		expect(killCalls).not.toContainEqual([leaderPid, "SIGKILL"]);
		// Generous liveness bound (< graceMs), matching the sibling test above.
		expect(elapsed).toBeLessThan(1000);
		console.log(
			`#299-A2 fastpath leader=${leaderPid} elapsedMs=${elapsed} polls=${groupObservations.length} groupCalls=${JSON.stringify(groupCalls)} killCalls=${JSON.stringify(killCalls)}`,
		);
	}, 20000);
});

// ---------------------------------------------------------------------------
// #299 Option B T3: boot scan group reap via the real production entry
// ---------------------------------------------------------------------------

describe("#299 Option B boot group reap (recoverProduction)", () => {
	it("T3: boot scan group-kills an env-scrubbed grandchild", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the boot reap's group target reaches the scrubbed grandchild only
		// because the live scan reports the group non-empty.
		declareLiveScan("kill-path", "the boot reap's group target needs a live non-empty group scan to reach the scrubbed grandchild");
		await withGrandchildWrapper(async (pidFile, script) => {
			const marker = `boot-scrub-${crypto.randomUUID()}`;
			// A live, DETACHED wrapper (group leader) + a marker-STRIPPED grandchild in
			// its group: exactly the probe's non-inheriting tree. The marker scan finds
			// the wrapper; the boot reap's group target reaches the grandchild.
			const wrapper = track(
				spawn(script, [], {
					stdio: "ignore",
					env: { ...process.env, [CHILD_MARKER_ENV_KEY]: marker },
					detached: true,
				}),
			);
			const wrapperPid = await waitForSpawn(wrapper);
			const grandchildPid = await readGrandchildPid(pidFile);
			expect(readProcessGroup(grandchildPid)).toBe(wrapperPid);
			expect(findByMarker(marker)).not.toContain(grandchildPid);

			const registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brl-bootreg-"));
			const previousRegistry = registryDir();
			__setRegistryDir(registryRoot);
			try {
				// Fabricated registry entry: dead owner, live marker child — the fresh
				// conductor's crash-recovery candidate.
				registerInflightRun({
					id: crypto.randomUUID(),
					kind: "foreground",
					owner: { pid: DEAD_PID, start: "100" },
					childMarker: marker,
					startedAt: new Date().toISOString(),
				});
				const deps = { ...defaultRecoveryDeps(), graceMs: 1000, pollMs: 20 };
				const summary = await recoverProduction({ deps, mark: () => true });
				expect(summary.reaped).toBeGreaterThanOrEqual(1);
				await waitUntil(() => !pidAlive(wrapperPid) && !pidAlive(grandchildPid), 5000);
				expect(pidAlive(wrapperPid)).toBe(false);
				expect(pidAlive(grandchildPid)).toBe(false);
				console.log(`#299-B T3 summary=${JSON.stringify(summary)} wrapper=${wrapperPid} scrubbedGrandchild=${grandchildPid} aliveAfter=${pidAlive(grandchildPid)}`);
			} finally {
				__setRegistryDir(previousRegistry);
				fs.rmSync(registryRoot, { recursive: true, force: true });
			}
		}, true);
	}, 20000);
});

// ---------------------------------------------------------------------------
// #299 Option A item 4: boot-scan reap early exit
// ---------------------------------------------------------------------------

describe("#299 Option A item 4: reapPids early exit (no full-grace stall)", () => {
	it("returns as soon as instant-dying targets are dead, well under the grace window", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the early exit IS the subject — poison the poll and this elapsed
		// bound reddens (measured as M2/M3 in the #244 dispatch).
		declareLiveScan("kill-path", "the early exit is the subject: the elapsed bound reddens if the live group poll cannot exit early");
		const a = track(spawnSleeper());
		const b = track(spawnSleeper());
		const pidA = await waitForSpawn(a);
		const pidB = await waitForSpawn(b);
		const graceMs = 5000;
		const deps = { ...defaultRecoveryDeps(), graceMs };

		const started = Date.now();
		const survivors = await reapPids([pidA, pidB], deps);
		const elapsed = Date.now() - started;

		expect(survivors).toEqual([]);
		await waitUntil(() => !pidAlive(pidA) && !pidAlive(pidB), 2000);
		expect(pidAlive(pidA)).toBe(false);
		expect(pidAlive(pidB)).toBe(false);
		// Item 4: the old wait-once shape blocked the full SIGKILL_GRACE_MS even when
		// both targets die on SIGTERM in ms (the observed ~5 s session_start during a
		// boot reap). The poll exits after one interval; assert well under half grace.
		expect(elapsed).toBeLessThan(graceMs / 2);
		console.log(`#299-A item4 reapPids elapsedMs=${elapsed} (grace=${graceMs}) survivors=${JSON.stringify(survivors)}`);
	}, 20000);
});

// ---------------------------------------------------------------------------
// 5. Abort/timeout escalation must force-kill a SIGTERM-ignoring child (#303)
// ---------------------------------------------------------------------------

describe("escalation timing seam is test-only (issue #306 nit 2)", () => {
	it("throws instead of mutating production timing outside the test environment", () => {
		// Simulate a production process: neither vitest marker is set. The setter
		// must refuse rather than move the process-wide SIGTERM→SIGKILL timing.
		const nodeEnv = process.env.NODE_ENV;
		const vitestEnv = process.env.VITEST;
		delete process.env.NODE_ENV;
		delete process.env.VITEST;
		try {
			expect(() => __setEscalationTimingForTest({ graceMs: 1, pollMs: 1 })).toThrow(/test-only/);
		} finally {
			if (nodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = nodeEnv;
			if (vitestEnv === undefined) delete process.env.VITEST;
			else process.env.VITEST = vitestEnv;
		}
	});
});

describe("active-child registration seam is test-only (#322)", () => {
	it("throws instead of exposing the registry outside the test environment", () => {
		// Mirror the escalation-timing guard: simulate production by clearing both
		// vitest markers, then the seam must refuse before touching the registry.
		const nodeEnv = process.env.NODE_ENV;
		const vitestEnv = process.env.VITEST;
		delete process.env.NODE_ENV;
		delete process.env.VITEST;
		try {
			expect(() => __registerActiveChildForTest(track(spawnSleeper()))).toThrow(/test-only/);
		} finally {
			if (nodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = nodeEnv;
			if (vitestEnv === undefined) delete process.env.VITEST;
			else process.env.VITEST = vitestEnv;
		}
	});
});

describe("escalation drain seam is test-only (#244)", () => {
	it("throws instead of joining the escalation queue outside the test environment", async () => {
		// Mirror the two seams above: simulate production by clearing both vitest
		// markers, then the drain must refuse. Without this gate a production import
		// could await a queue nothing ever completes — a kill turned into a join. The
		// seam is async, so the refusal arrives as a rejection.
		const nodeEnv = process.env.NODE_ENV;
		const vitestEnv = process.env.VITEST;
		delete process.env.NODE_ENV;
		delete process.env.VITEST;
		try {
			await expect(__awaitEscalationsForTest()).rejects.toThrow(/test-only/);
		} finally {
			if (nodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = nodeEnv;
			if (vitestEnv === undefined) delete process.env.VITEST;
			else process.env.VITEST = vitestEnv;
		}
	});
});

describe("abort/timeout escalation force-kill (issue #303)", () => {
	afterEach(() => {
		__setEscalationTimingForTest(); // restore production timing
		vi.restoreAllMocks();
	});

	it("timeout path: SIGKILLs a child that ignores SIGTERM", async () => {
		// Timeout is long enough that the child's SIGTERM handler is installed
		// (readiness-gated below) before the timer fires; grace/poll are short.
		__setEscalationTimingForTest({ graceMs: 100, pollMs: 10 });
		const spy = spyOnChildKill();
		// #244: FORCE the escalation's group-empty observation through the mock instead
		// of letting it poll the real `/proc`. `withIgnoreTermWrapper` is ONE process
		// with no grandchild, so this test asserts nothing about a real group — the
		// group read only gates `verifyDeath` (`childExited && groupHasMembers`), and an
		// EMPTY listing makes it answer `false` for ANY pgid without reading a stat.
		// Installed BEFORE the spawn (the pid is not known until `launchForeground` has
		// spawned) so there is no window in which the un-awaited escalation can read the
		// kernel: an empty array is pid-agnostic, so nothing has to be pinned.
		fsMockControl.dirEntries = [];
		await withIgnoreTermWrapper(async (readyFile) => {
			const marker = `timeout-ignore-${crypto.randomUUID()}`;
			const promise = launchForeground(marker, 2500);
			await waitUntil(() => fs.existsSync(readyFile), 5000);
			const result = await promise;

			// The child ignored SIGTERM, so only a real SIGKILL can have ended it.
			const pid = sigkillPid(spy.calls);
			expect(pid).toBeDefined();
			// Issue #306 nit 1: bound the SIGTERM→SIGKILL wait. Grace is 100 ms; 1.5 s
			// is well under the 5 s production grace but ~15x the measured escalation,
			// so a regression to the old full grace would fail this.
			expect(escalationElapsedMs(spy.calls)).toBeLessThan(1500);
			expect(result.exitCode).toBe(-1);
			await waitUntil(() => !pidAlive(pid!), 2000);
			expect(pidAlive(pid!)).toBe(false);
			expect(activeChildCount()).toBe(0);
		});
	}, 20000);

	it("abort path: SIGKILLs a child that ignores SIGTERM", async () => {
		// #244: FORCED, same as the timeout path above and for the same reason —
		// `withIgnoreTermWrapper` spawns no grandchild, so there is no marker tree for the
		// settle sweep to find and no real group to assert anything about. The live reads
		// this test used to declare were the escalation's own Phase B drain + Phase C
		// `verifyDeath` samples after its SIGKILL, which is an incidental dependency, not
		// the subject (the subject is "was a SIGKILL sent at the short grace?").
		// Installed before the spawn, so the un-awaited escalation can never read live.
		fsMockControl.dirEntries = [];
		__setEscalationTimingForTest({ graceMs: 100, pollMs: 10 });
		const spy = spyOnChildKill();
		await withIgnoreTermWrapper(async (readyFile) => {
			const marker = `abort-ignore-${crypto.randomUUID()}`;
			const controller = new AbortController();
			const promise = launchForeground(marker, undefined, controller.signal);
			await waitUntil(() => fs.existsSync(readyFile), 5000);
			controller.abort();
			const result = await promise;

			const pid = sigkillPid(spy.calls);
			expect(pid).toBeDefined();
			// Issue #306 nit 1: same elapsed bound as the timeout path — the abort
			// path must also force-kill at the short grace, not the full 5 s.
			expect(escalationElapsedMs(spy.calls)).toBeLessThan(1500);
			expect(result.errorCategory).toBe("aborted");
			await waitUntil(() => !pidAlive(pid!), 2000);
			expect(pidAlive(pid!)).toBe(false);
			expect(activeChildCount()).toBe(0);
		});
	}, 20000);

	it("#299 Option A timeout: sweeps a marker-carrying grandchild before the run settles", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: the marker sweep and the escalation poll the real group scan.
		declareLiveScan("kill-path", "the timeout sweep polls the real group scan for the marker grandchild");
		__setEscalationTimingForTest({ graceMs: 1000, pollMs: 10 });
		await withGrandchildWrapper(async (pidFile) => {
			const marker = `timeout-grandchild-${crypto.randomUUID()}`;
			const promise = launchForeground(marker, 2500);
			const grandchildPid = await readGrandchildPid(pidFile);
			await waitUntil(() => findByMarker(marker).includes(grandchildPid), 5000);
			const before = findByMarker(marker).sort((a, b) => a - b);

			const result = await promise;

			// Result semantics untouched; the grandchild is gone by the time the run settles.
			expect(result.errorCategory).toBe("timeout");
			expect(result.exitCode).toBe(-1);
			expect(findByMarker(marker)).toEqual([]);
			expect(pidAlive(grandchildPid)).toBe(false);
			console.log(`#299-A timeout pids BEFORE=${JSON.stringify(before)} aliveAfterRun=${pidAlive(grandchildPid)}`);
		});
	}, 20000);

	it("#299 Option A abort: sweeps a marker-carrying grandchild before the run settles", async () => {
		if (!isProcAvailable()) return;
		// KILL PATH: same live group poll on the abort path.
		declareLiveScan("kill-path", "the abort sweep polls the real group scan for the marker grandchild");
		__setEscalationTimingForTest({ graceMs: 1000, pollMs: 10 });
		await withGrandchildWrapper(async (pidFile) => {
			const marker = `abort-grandchild-${crypto.randomUUID()}`;
			const controller = new AbortController();
			const promise = launchForeground(marker, undefined, controller.signal);
			const grandchildPid = await readGrandchildPid(pidFile);
			await waitUntil(() => findByMarker(marker).includes(grandchildPid), 5000);
			const before = findByMarker(marker).sort((a, b) => a - b);

			controller.abort();
			const result = await promise;

			expect(result.errorCategory).toBe("aborted");
			expect(findByMarker(marker)).toEqual([]);
			expect(pidAlive(grandchildPid)).toBe(false);
			console.log(`#299-A abort pids BEFORE=${JSON.stringify(before)} aliveAfterRun=${pidAlive(grandchildPid)}`);
		});
	}, 20000);

	it("cooperative timeout path: completes early with NO SIGKILL sent", async () => {
		// Grace far larger than the child needs: a SIGKILL here would prove the
		// early-exit poll is broken, not that the child was slow.
		__setEscalationTimingForTest({ graceMs: 3000, pollMs: 10 });
		const spy = spyOnChildKill();
		await withSleepWrapper(async () => {
			const started = Date.now();
			const marker = `timeout-coop-${crypto.randomUUID()}`;
			// #244: force the group-empty observation through the mock instead of waiting
			// for a live `/proc` scan to complete. An EMPTY listing is the right route for
			// THIS test: its child is spawned inside `launchForeground` (the pid is not
			// known before the escalation starts, so it cannot be pinned), and the test
			// asserts nothing about the marker sweep — only that the poll exits early and
			// sends no SIGKILL. `groupHasMembers` answers `false` from the empty listing
			// without reading any pid's stat, so a live scan can no longer stall the poll
			// to the 3s grace and redden the bound below.
			fsMockControl.dirEntries = [];
			const promise = launchForeground(marker, 50);
			const result = await promise;
			// #244: the run settling does NOT settle its 50 ms timeout escalation. Wait for
			// it here — still under the forced empty listing — so the elapsed sample below
			// covers the whole escalation (poll exit + Phase A/B/C), not just the run, and so
			// the NO-SIGKILL assertion is made against a SETTLED escalation rather than a
			// snapshot that a later SIGKILL could contradict.
			await __awaitEscalationsForTest();
			const elapsed = Date.now() - started;
			console.log(`#244 cooperative-timeout elapsedMs=${elapsed} (with the settled escalation)`);
			const pid = spy.calls.find((c) => c.signal === "SIGTERM")?.pid;

			expect(spy.calls.some((c) => c.signal === "SIGKILL")).toBe(false);
			expect(result.exitCode).toBe(-1);
			if (pid !== undefined) {
				await waitUntil(() => !pidAlive(pid), 2000);
				expect(pidAlive(pid)).toBe(false);
			}
			// Early exit: `sleep` dies on SIGTERM well inside the 3s grace.
			expect(elapsed).toBeLessThan(2000);
		});
	}, 20000);
});

// =========================================================================
// Issue #546 — the record-flip marker, ported from the 24-case probe
// (C1–C6, S2/P1, H2a–H2c, H3, H4a–H4e, H2e; H2d/H5 live in the session-manager
// suite and R1–R3/C5/H4f in the run-registry suite).
//
// The protocol: a terminal run-entry write is ATTEMPTED, the agent-record flip
// is not seen through, and the registry entry is the only durable signal a
// fresh process can read. The scan settles that marker — a write only for a
// provably dead owner, a retirement without a write when the flip already
// landed, and a HOLD (marker kept) whenever the store cannot prove either.
// =========================================================================
describe("issue #546 — the record-flip marker verdict", () => {
	const env = createTempEnv("brl-recovery-546");
	const FLIP = { status: "failed" as const, error: "spawn preflight failure", at: "2026-11-21T00:00:02.000Z" };

	let id = "";

	beforeEach(() => {
		env.setUp();
		setLogCwd(env.testCwd);
		id = crypto.randomUUID();
	});
	afterEach(async () => {
		await env.tearDown();
	});

	function plantRecord(status: string, owner: unknown = DEAD_OWNER, error?: string): void {
		fs.mkdirSync(env.storageDir, { recursive: true });
		fs.writeFileSync(
			path.join(env.storageDir, `${id}.json`),
			JSON.stringify({ id, sessionId: id, type: "general-purpose", description: "d", status, startedAt: 1, task: "t", owner, ...(error ? { error } : {}) }, null, 2),
			{ mode: 0o600 },
		);
	}
	function plantEntry(extra: Record<string, unknown> = {}): void {
		fs.mkdirSync(registryDir(), { recursive: true });
		fs.writeFileSync(
			path.join(registryDir(), `${id}.json`),
			JSON.stringify({
				id, kind: "background", startedAt: "2026-11-21T00:00:00.000Z", cwd: env.testCwd,
				acceptedAt: "2026-11-21T00:00:01.000Z", owner: DEAD_OWNER, ...extra,
			}, null, 2),
			{ mode: 0o600 },
		);
	}
	const disk = (): Record<string, unknown> =>
		JSON.parse(fs.readFileSync(path.join(env.storageDir, `${id}.json`), "utf8"));
	const entryFiles = (): string[] => fs.readdirSync(registryDir()).filter((f) => f.endsWith(".json"));

	/** boot-recovery.ts's wiring, minus git/state. */
	function bootOnce(applier?: (v: { id: string; status: "failed" | "completed"; error?: string }) => "repaired" | "retired" | false) {
		return recoverProduction({
			deps: { ...makeDeps(), sleep: async () => {}, graceMs: 0 },
			readAgentRecord: (rid) => getAgent(rid) as never,
			mark: (record, interruptedAt) => {
				const durable = markInterrupted(record.id, interruptedAt);
				if (record.kind === "agent") markAgentInterrupted(record.id, interruptedAt);
				return durable;
			},
			readFreshAgentRecord: (rid) => readAgentRecordFromDisk(rid),
			applyRecordFlip:
				applier ??
				((v) => {
					const outcome = flipAgentRecord(v.id, v.status, v.error);
					if (outcome === false) return false;
					return clearInflightRun(v.id) ? outcome : false;
				}),
		});
	}

	it("C1: a residue (marker + running record + dead owner) is flipped and retired by the next boot", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(disk().status).toBe("failed");
		expect(disk().error).toBe("spawn preflight failure");
		expect(getAgent(id)?.error).toBe("spawn preflight failure");
		expect(entryFiles()).toEqual([]);
		expect(s.flipRepaired).toBe(1);
	});

	it("C2: the second boot is inert — no re-stamp, no counter", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		await bootOnce();
		const stamped = disk().completedAt;
		expect(typeof stamped).toBe("number");

		const s2 = await bootOnce();

		expect(disk().completedAt).toBe(stamped);
		expect(s2.flipRepaired).toBe(0);
		expect(s2.flipFailures).toBe(0);
	});

	it("C3: a LIVE owner holds the marker — nothing is written", async () => {
		plantRecord("running", ALIVE_OWNER);
		plantEntry({ owner: ALIVE_OWNER, recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(disk().status).toBe("running");
		expect(entryFiles()).toEqual([`${id}.json`]);
		expect(s.flipRepaired).toBe(0);
		expect(s.marked).toBe(0);
	});

	it("C3b: an UNPARSABLE owner is held, never marked as interrupted", async () => {
		const weird = { pid: "nope", start: "" };
		plantRecord("running", weird);
		plantEntry({ owner: weird, recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(disk().status).toBe("running");
		expect(disk().interruptedAt ?? null).toBe(null);
		expect(entryFiles()).toEqual([`${id}.json`]);
		expect(s.marked).toBe(0);
		expect(s.flipRepaired).toBe(0);
	});

	it("C4: an applier whose durable write failed keeps the entry and counts a failure", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce(() => false);

		expect(entryFiles()).toEqual([`${id}.json`]);
		expect(disk().status).toBe("running");
		expect(s.flipFailures).toBe(1);
	});

	it("C6: a marker whose record ALREADY landed is retired without a re-write", async () => {
		plantRecord("failed", DEAD_OWNER, "e");
		const before = disk();
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(entryFiles()).toEqual([]);
		expect(disk().completedAt ?? null).toBe(before.completedAt ?? null);
		expect(s.flipRetired).toBe(1);
		expect(s.flipRepaired).toBe(0);
	});

	it("S2/P1: STEP 0 + STEP A of the real writers, then the real boot — repaired, then inert", async () => {
		plantRecord("running");
		plantEntry();
		const pi = { appendEntry: () => {}, sendMessage: () => {} };
		expect(markRecordFlipPending(id, FLIP)).toBe(true);
		persistRunRecord(pi as never, {
			id, status: "failed", task: "t", startedAt: 1, errorMessage: "spawn preflight failure",
		} as never, undefined, { deferRetire: true });
		expect(entryFiles()).toEqual([`${id}.json`]);

		const first = await bootOnce();
		expect(first.flipRepaired).toBe(1);
		expect(disk().status).toBe("failed");
		expect(entryFiles()).toEqual([]);

		const stamped = disk().completedAt;
		const second = await bootOnce();
		expect(second.flipRepaired + second.flipRetired + second.flipFailures).toBe(0);
		expect(disk().completedAt).toBe(stamped);
	});

	it.skipIf(process.platform === "win32")("H2a: a PRESENT-BUT-UNREADABLE record keeps the marker, then a later boot repairs", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		const recordPath = path.join(env.storageDir, `${id}.json`);
		fs.chmodSync(recordPath, 0o000);
		try {
			const s = await bootOnce();
			expect(s.flipFailures).toBe(1);
			expect(s.flipRepaired).toBe(0);
			expect(s.flipRetired).toBe(0);
			expect(entryFiles()).toEqual([`${id}.json`]);
		} finally {
			fs.chmodSync(recordPath, 0o600);
		}

		// restore and let a LATER boot finish it
		const s2 = await bootOnce();
		expect(s2.flipRepaired).toBe(1);
		expect(disk().status).toBe("failed");
		expect(entryFiles()).toEqual([]);
	});

	it("H2b: a CONFIRMED-ABSENT record retires the marker (nothing durable can go stale)", async () => {
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(s.flipRetired).toBe(1);
		expect(s.flipFailures).toBe(0);
		expect(entryFiles()).toEqual([]);
		expect(fs.existsSync(path.join(env.storageDir, `${id}.json`))).toBe(false);
	});

	it("H2c: a CORRUPT record is unreadable — the marker is kept, not retired, and #554 names it by count", async () => {
		fs.mkdirSync(env.storageDir, { recursive: true });
		const recordPath = path.join(env.storageDir, `${id}.json`);
		fs.writeFileSync(recordPath, "{not json", { mode: 0o600 });
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		// Issue #554: `flipCorrupt` is an ADDITIONAL subset count. H2c's original
		// assertion (`flipFailures === 1`) is the invariant that must not change.
		expect(s.flipFailures).toBe(1);
		expect(s.flipCorrupt).toBe(1);
		expect(s.flipRepaired + s.flipRetired).toBe(0);
		expect(entryFiles()).toEqual([`${id}.json`]);
		// The bytes are never repaired, rewritten or deleted by the boot.
		expect(fs.readFileSync(recordPath, "utf8")).toBe("{not json");
	});

	it("H2c0: a ZERO-BYTE record is corrupt too (parse failure, not a read failure)", async () => {
		fs.mkdirSync(env.storageDir, { recursive: true });
		fs.writeFileSync(path.join(env.storageDir, `${id}.json`), "", { mode: 0o600 });
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(s.flipFailures).toBe(1);
		expect(s.flipCorrupt).toBe(1);
		expect(entryFiles()).toEqual([`${id}.json`]);
	});

	it("H2c-dir: a DIRECTORY where the record is expected is UNREADABLE, not corrupt", async () => {
		fs.mkdirSync(path.join(env.storageDir, `${id}.json`), { recursive: true });
		plantEntry({ recordFlipPending: FLIP });

		const s = await bootOnce();

		expect(s.flipFailures).toBe(1);
		expect(s.flipCorrupt).toBe(0); // the bytes could not be READ — not a parse failure
		expect(s.flipRepaired + s.flipRetired).toBe(0);
		expect(entryFiles()).toEqual([`${id}.json`]);
	});

	it.skipIf(process.platform === "win32")("H2c-prod: the PRODUCTION ledger line carries corrupt: 1, and the bytes survive", async () => {
		fs.mkdirSync(env.storageDir, { recursive: true });
		const recordPath = path.join(env.storageDir, `${id}.json`);
		fs.writeFileSync(recordPath, "{not json", { mode: 0o600 });
		plantEntry({ recordFlipPending: FLIP });

		const boot = createBootRecovery(createRuntime({ sendMessage: () => {}, appendEntry: () => {} } as never));
		await boot.performBootRecovery();

		expect(fs.readFileSync(recordPath, "utf8")).toBe("{not json");
		expect(entryFiles()).toEqual([`${id}.json`]);
		const log = fs.readFileSync(path.join(env.testCwd, ".pi", "subagent-logs", "brl-subagent.log"), "utf8");
		const settle = log
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((line) => /settled pending record flips/.test(line.message ?? ""));
		expect(settle?.data).toMatchObject({ repaired: 0, retired: 0, failures: 1, corrupt: 1 });
	});

	it("H3: the pre-flip DISK read beats a stale scanner snapshot — no second write, no second event", async () => {
		// A live-looking in-memory record from an earlier operation in THIS process...
		plantRecord("running");
		updateAgentStatus(id, "running");
		// ...while another process has already flipped the store terminal.
		const settled = { ...JSON.parse(fs.readFileSync(path.join(env.storageDir, `${id}.json`), "utf8")), status: "failed", completedAt: 111, error: "e" };
		fs.writeFileSync(path.join(env.storageDir, `${id}.json`), JSON.stringify(settled), { mode: 0o600 });
		expect(getAgent(id)?.status).toBe("running"); // the stale snapshot the scan reads
		plantEntry({ recordFlipPending: FLIP });
		let events = 0;
		const listener = (): void => { events += 1; };
		on("subagent:failed", listener);
		try {
			const s = await bootOnce();
			expect(s.flipRetired).toBe(1);
			expect(s.flipRepaired).toBe(0);
			expect(disk().completedAt).toBe(111);
			expect(events).toBe(0);
		} finally {
			off("subagent:failed", listener);
		}
	});

	it.skipIf(process.platform === "win32")("H4a: a FAILED unlink is counted as a failure and the marker is kept; the next boot retires", async () => {
		plantRecord("failed", DEAD_OWNER, "e");
		const stamped = disk().completedAt;
		plantEntry({ recordFlipPending: FLIP });
		fs.chmodSync(registryDir(), 0o500);
		try {
			const s = await bootOnce();
			expect(s.flipFailures).toBe(1);
			expect(s.flipRetired).toBe(0);
			expect(entryFiles()).toEqual([`${id}.json`]);
		} finally {
			fs.chmodSync(registryDir(), 0o700);
		}

		const s2 = await bootOnce();
		expect(s2.flipRetired).toBe(1);
		expect(entryFiles()).toEqual([]);
		expect(disk().completedAt).toBe(stamped);
	});

	it.skipIf(process.platform === "win32")("H4b: a landed flip with a FAILED unlink reports a failure and keeps the marker", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		fs.chmodSync(registryDir(), 0o500);
		try {
			const s = await bootOnce();
			expect(disk().status).toBe("failed"); // the record flip itself landed
			expect(s.flipFailures).toBe(1);       // ...but the settlement did not
			expect(s.flipRepaired).toBe(0);
			expect(entryFiles()).toEqual([`${id}.json`]);
		} finally {
			fs.chmodSync(registryDir(), 0o700);
		}

		const s2 = await bootOnce();
		expect(s2.flipRetired).toBe(1);
		expect(entryFiles()).toEqual([]);
	});

	it.skipIf(process.platform === "win32")("H4c: a FAILED flip never retires the entry — the marker outlives a failed write", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		// Issue #554: a read-only RECORD no longer blocks the write (temp+rename
		// only needs a writable directory), so the fault moves to the DIRECTORY.
		fs.chmodSync(env.storageDir, 0o500);
		try {
			const s = await bootOnce();
			expect(s.flipFailures).toBe(1);
			expect(s.flipRepaired + s.flipRetired).toBe(0);
			expect(entryFiles()).toEqual([`${id}.json`]);
			expect(JSON.parse(fs.readFileSync(path.join(env.storageDir, `${id}.json`), "utf8")).status).toBe("running");
		} finally {
			fs.chmodSync(env.storageDir, 0o700);
		}

		const s2 = await bootOnce();
		expect(s2.flipRepaired).toBe(1);
		expect(entryFiles()).toEqual([]);
	});

	it.skipIf(process.platform === "win32")("H4d: the PRODUCTION wiring counts a failed unlink as a failure", async () => {
		plantRecord("failed", DEAD_OWNER, "e");
		plantEntry({ recordFlipPending: FLIP });
		fs.chmodSync(registryDir(), 0o500);
		const appended: unknown[] = [];
		try {
			const boot = createBootRecovery(
				createRuntime({
					sendMessage: (m: unknown) => appended.push(m),
					appendEntry: (t: unknown, d: unknown) => appended.push({ t, d }),
				} as never),
			);
			await boot.performBootRecovery();
		} finally {
			fs.chmodSync(registryDir(), 0o700);
		}

		// Read the ledger from the log the production path writes (the summary is
		// not returned): the wiring returns `false` when the unlink failed.
		const log = fs.readFileSync(path.join(env.testCwd, ".pi", "subagent-logs", "brl-subagent.log"), "utf8");
		expect(log).toContain('"repaired":0,"retired":0,"failures":1');
		// Issue #554: with NO corrupt record the ledger object is byte-identical to
		// before — `corrupt` is absent, not `corrupt: 0`.
		const settle = log
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
			.find((line) => /settled pending record flips/.test(line.message ?? ""));
		expect(settle?.data).toEqual({ repaired: 0, retired: 0, failures: 1 });
		expect(entryFiles()).toEqual([`${id}.json`]);
		expect(disk().status).toBe("failed");
	});

	it.skipIf(process.platform === "win32")("H4e: the PRODUCTION wiring never retires an entry whose flip did not land", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		// Issue #554: the write fault is directory-level now (a read-only record is
		// replaced by a temp+rename).
		fs.chmodSync(env.storageDir, 0o500);
		try {
			const boot2 = createBootRecovery(createRuntime({ sendMessage: () => {}, appendEntry: () => {} } as never));
			await boot2.performBootRecovery();
		} finally {
			fs.chmodSync(env.storageDir, 0o700);
		}

		expect(entryFiles()).toEqual([`${id}.json`]);
		expect(JSON.parse(fs.readFileSync(path.join(env.storageDir, `${id}.json`), "utf8")).status).toBe("running");
		expect(listInflightRuns()[0]?.recordFlipPending).toMatchObject({ status: "failed" });
	});

	it.skipIf(process.platform === "win32")("H2e: an UNTRAVERSABLE agent directory is UNCERTAIN, not absent — kept, then repaired", async () => {
		plantRecord("running");
		plantEntry({ recordFlipPending: FLIP });
		fs.chmodSync(env.storageDir, 0o000); // existsSync(file) === false here; statSync throws EACCES
		try {
			const s = await bootOnce();
			expect(s.flipFailures).toBe(1);
			expect(s.flipRepaired + s.flipRetired).toBe(0);
			expect(entryFiles()).toEqual([`${id}.json`]);
		} finally {
			fs.chmodSync(env.storageDir, 0o700);
		}

		expect(JSON.parse(fs.readFileSync(path.join(env.storageDir, `${id}.json`), "utf8")).status).toBe("running");
		const s2 = await bootOnce();
		expect(s2.flipRepaired).toBe(1);
		expect(disk().status).toBe("failed");
		expect(entryFiles()).toEqual([]);
	});
});
