/**
 * Issue #616 — `stop_subagent`'s DISPATCH contract.
 *
 * The observed failure: a background dispatch died on a transport error and was
 * auto-retried once under the same label but a DIFFERENT agent id. Stopping the
 * id the conductor had been given stopped the corpse, printed
 * `Stopped agent <id> (<description>).` — and the live retry kept writing (it
 * produced a merge-gating review record nine seconds before it was killed by
 * hand).
 *
 * The contract these tests pin (see `briefs/stop-lineage-contract.md`):
 *
 *   - resolve with `resolveAgentId` (full id or a unique 8-hex prefix; an
 *     ambiguous prefix stops nothing);
 *   - expand to the dispatch family, keep the named attempt plus every family
 *     member whose recorded `retryCause` is `transport`, and leave a `manual`
 *     retry alone (naming it stops it);
 *   - never stop an attempt whose cause is ABSENT — absent is unknown;
 *   - honour the armed-retry marker at the spawn's pre-prompt gate;
 *   - verify TERMINAL from the re-read record before the word "Stopped" is used;
 *   - never print a universal claim over an armed retry, an unknown cause, a
 *     live out-of-scope attempt, or a truncated scan — each gets its own line.
 *
 * Mutation targets (each test names the one it kills):
 *
 *   - live set = `[found]` (today's behaviour)            → "stops the retry"
 *   - drop the `retryCause` filter                        → "manual retry untouched"
 *   - treat absent cause as transport                     → "cause unknown"
 *   - ignore the armed marker                             → "spawn window"
 *   - skip the post-stop re-read                          → "verify from records"
 *   - resolve with `getAgent` instead of `resolveAgentId` → "prefix"
 *   - drop the disclosure lines                           → "truncated"
 *
 * IDS ARE FRESH PER TEST. `session-manager`'s in-memory agent map is module state
 * that survives a test (only the stores are re-pointed), so reusing one id for
 * "live" in one case and "stopped" in the next makes `getAgent` — memory-first —
 * answer from the wrong test. `freshId()` keeps every case self-contained.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";

// The pi SDK is stubbed for BOTH surfaces this suite drives: `initExtension`
// (which only needs the two renderer symbols) and a REAL
// `spawnBackgroundSession` (which needs a session factory) — two cases below must
// observe an actual `_sessionRef` and an actual prompt call.
const piMock = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	session: {
		sessionId: "sess-616",
		setSessionName: vi.fn(),
		prompt: vi.fn(),
		abort: vi.fn().mockResolvedValue(undefined),
		steer: vi.fn().mockResolvedValue(undefined),
		getSessionStats: vi.fn(() => ({ tokens: { input: 0, output: 0 } })),
		messages: [] as unknown[],
	},
	reload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		options: Record<string, unknown>;
		reload = piMock.reload;
		constructor(options: Record<string, unknown>) {
			this.options = options;
		}
	}
	class DynamicBorder {}
	const getMarkdownTheme = () => ({});
	return {
		DynamicBorder,
		getMarkdownTheme,
		getAgentDir: () => "/tmp/brl-616-agentdir",
		createAgentSession: piMock.createAgentSession,
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
	};
});

vi.mock("@earendil-works/pi-tui", () => {
	class Container {}
	class SelectList {}
	class Spacer {}
	class Text {}
	class Markdown {}
	return { Container, SelectList, Spacer, Text, Markdown };
});

/**
 * The later-arm SEAM (F5, review 624). `runDispatchStop` reads the armed markers
 * once at plan time and — after the fix — once more immediately before it prints
 * the report. That second read is the only way to see a marker an `armRetry`
 * wrote in between, and no production hook exists for "between the plan and the
 * report". This wrapper therefore arms a marker on the (n+1)th `readArmedRetry`
 * call, where `n` is the number of reads the plan pass makes. Pass-through in
 * every other respect, and inert unless a test sets `armAfterReads`.
 */
const lateArmSeam = vi.hoisted(() => ({
	armAfterReads: null as number | null,
	reads: 0,
	parentId: "",
	attempt: 2,
}));

vi.mock("../retry-armed", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../retry-armed")>();
	return {
		...actual,
		readArmedRetry: (parentId: string) => {
			if (lateArmSeam.armAfterReads !== null && lateArmSeam.reads === lateArmSeam.armAfterReads) {
				actual.armRetry({
					parentId: lateArmSeam.parentId,
					attempt: lateArmSeam.attempt,
					armedAt: new Date().toISOString(),
				});
			}
			lateArmSeam.reads += 1;
			return actual.readArmedRetry(parentId);
		},
	};
});

/**
 * Git, stubbed for the ONE test that needs the per-repo branch lock (B1's belt):
 * the `await prev` on `gitBranchLocks` is the only post-record wait in the spawn
 * path, so it is the only place a stop can interleave between the record write
 * and the pre-prompt gate. Partial mock — every other export stays real, and a
 * non-branch spawn never reaches any of these.
 */
vi.mock("../git", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../git")>();
	return {
		...actual,
		getRepoRoot: () => undefined,
		getCurrentBranch: () => "brl-subagent-testbr0001",
		getHeadState: () => ({ sha: "base-sha", detached: false, branch: "main" }),
		newWorkBranchName: () => "brl-subagent-testbr0001",
		createWorkBranch: () => ({ ok: true, branch: "brl-subagent-testbr0001" }),
		captureDiff: () => ({ ok: true, diff: "" }),
		captureWorkingDiff: () => "",
		restoreHead: () => ({ ok: true }),
		deleteBranch: () => ({ ok: true }),
		hasUncommittedChanges: () => false,
		commitAll: () => ({ ok: true }),
	};
});

vi.mock("../runner", () => ({
	usageGroupsFrom: vi.fn(() => []),
	usageGroupsFromSession: vi.fn(() => []),
	sumUsageGroups: vi.fn(() => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })),
	runSubagent: vi.fn(),
	cleanupTempDirs: vi.fn().mockResolvedValue(0),
	getPiInvocation: vi.fn(),
	accumulateUsage: vi.fn(),
	parseSubagentLine: vi.fn(),
	reapActiveChildren: vi.fn().mockResolvedValue(0),
}));

import initExtension from "../index";
import { getAgent, spawnBackgroundSession, stopAgent } from "../session-manager";
import { listInflightRuns, registerInflightRun } from "../run-registry";
import { newDispatchIdentity } from "../recovery-engine";
import {
	ARMED_RETRY_SPAWN_BOUND_MS,
	ARMED_RETRY_STALE_MS,
	armRetry,
	cancelArmedRetry,
	clearArmedRetry,
	readArmedRetry,
	sweepStaleArmedRetries,
} from "../retry-armed";
import { isSubagentRunShape, CANCELLED_RETRY_MESSAGE, type SubagentRun } from "../types";
import { createTempEnv } from "./fixtures/temp-lifecycle";

interface ToolResult {
	content: Array<{ type: string; text: string }>;
	details?: unknown;
	isError?: boolean;
}

interface ToolEntry {
	name: string;
	description: string;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<ToolResult>;
}

const env = createTempEnv("brl-616-stop");

/** Every run record the extension appended — the run history's only source. */
const appendedEntries: Array<{ type: string; data: unknown }> = [];

let stopTool: ToolEntry;

beforeAll(() => {
	const registered = new Map<string, ToolEntry>();
	const mockPi = {
		registerTool: (tool: ToolEntry) => registered.set(tool.name, tool),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: () => {},
		appendEntry: (entry: { type: string; data: unknown }) => {
			appendedEntries.push(entry);
		},
		sendMessage: () => {},
		ctx: { getState: () => undefined, setState: () => {} },
	};
	initExtension(mockPi as never);
	const tool = registered.get("stop_subagent");
	if (!tool) throw new Error("stop_subagent tool not registered");
	stopTool = tool;
	// The real spawn path needs a session; `prompt` never settles unless a test
	// says otherwise, so a spawned run stays `running` exactly like the probe.
	piMock.createAgentSession.mockResolvedValue({ session: piMock.session });
});

/** Permission tests must not leak a read-only directory into the next setUp. */
function restoreWritable(): void {
	for (const dir of [
		env.storageDir,
		path.join(env.baseDir, "run-registry"),
		path.join(env.baseDir, "run-registry", "armed"),
	]) {
		try {
			fs.chmodSync(dir, 0o700);
		} catch {
			// absent — nothing to restore
		}
	}
}

beforeEach(() => {
	env.setUp();
	appendedEntries.length = 0;
	lateArmSeam.armAfterReads = null;
	lateArmSeam.reads = 0;
	lateArmSeam.parentId = "";
	lateArmSeam.attempt = 2;
	piMock.session.prompt.mockReset();
	piMock.session.prompt.mockReturnValue(new Promise(() => {}));
	piMock.session.abort.mockClear();
	piMock.session.messages = [];
});
afterAll(async () => await env.tearDown());
afterEach(() => {
	restoreWritable();
	vi.restoreAllMocks();
});

/**
 * A RECENT start, never a frozen date: the stop tool skips retry lineage older
 * than `RETRY_SCAN_WINDOW_MS` (7 days), so a hard-coded date makes this file's
 * default fixtures expire silently once the clock crosses the window (observed
 * 2026-12-05: the 2026-11-28 fixture turned 7 days old and seven tests went red).
 * Tests that NEED an old record pass their own `startedAt`.
 */
const STARTED = Date.now() - 60_000;

/** A fresh uuid — see the file header for why no test may share one. */
function freshId(): string {
	return randomUUID();
}

const AMBIGUOUS_PREFIX = "abcdef12";
const AMBIGUOUS_A = `${AMBIGUOUS_PREFIX}-1111-4111-8111-111111111111`;
const AMBIGUOUS_B = `${AMBIGUOUS_PREFIX}-2222-4222-8222-222222222222`;

/** Write one agent record; `startedAt` is epoch ms, as the store writes it. */
function writeAgent(
	id: string,
	overrides: Record<string, unknown> = {},
	mtime?: Date,
): void {
	fs.mkdirSync(env.storageDir, { recursive: true });
	const file = path.join(env.storageDir, `${id}.json`);
	fs.writeFileSync(
		file,
		JSON.stringify({
			id,
			sessionId: `sess-${id.slice(0, 8)}`,
			type: "general-purpose",
			description: `agent ${id.slice(0, 8)}`,
			status: "completed",
			startedAt: STARTED,
			task: "do the thing",
			model: "test/model",
			thinkingLevel: "medium",
			...overrides,
		}),
	);
	if (mtime) fs.utimesSync(file, mtime, mtime);
}

interface DeadSource {
	sourceId: string;
	dispatchId: string;
}

/** Attempt 1 of a dispatch that died on a transport error. */
function deadTransportSource(overrides: Record<string, unknown> = {}): DeadSource {
	const sourceId = freshId();
	const dispatchId = freshId();
	writeAgent(sourceId, {
		status: "failed",
		error: "Connection error.",
		attempt: 1,
		dispatchId,
		startedAt: STARTED,
		...overrides,
	});
	return { sourceId, dispatchId };
}

/** A live attempt of `source`'s dispatch; `cause` omitted writes NO field. */
function writeRetry(
	source: DeadSource,
	attempt: number,
	cause: "transport" | "manual" | undefined,
	status = "running",
): string {
	const id = freshId();
	writeAgent(id, {
		status,
		attempt,
		dispatchId: source.dispatchId,
		resumeOf: source.sourceId,
		...(cause === undefined ? {} : { retryCause: cause }),
	});
	return id;
}

async function invoke(agentId: string): Promise<ToolResult> {
	return stopTool.execute("call-616", { agent_id: agentId }, undefined, undefined, {});
}

/** The marker file's own path — reclaim is proved on the filesystem, not in memory. */
function armedFile(id: string): string {
	return path.join(env.baseDir, "run-registry", "armed", `${id}.json`);
}

/** An `armedAt` stamp `ageMs` in the past. */
function stampAged(ageMs: number): string {
	return new Date(Date.now() - ageMs).toISOString();
}

/** Poll with the event loop (a blocked spawn owns the microtask queue). */
async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** The id of the record that appeared in the agent store besides `known`. */
async function waitForNewRecord(known: Set<string>, what: string): Promise<string> {
	let found: string | undefined;
	await waitUntil(() => {
		let files: string[] = [];
		try {
			files = fs.readdirSync(env.storageDir);
		} catch {
			return false;
		}
		found = files
			.filter((file) => file.endsWith(".json"))
			.map((file) => file.slice(0, -".json".length))
			.find((candidate) => !known.has(candidate));
		return found !== undefined;
	}, what);
	return found as string;
}

/**
 * Age an ARMED marker without sleeping. The age rule reads `armedAt`, not the
 * file's mtime, so a direct rewrite is the only way to test "time passed after
 * the CANCELLED write" — arming with a stale stamp would be reclaimed by the
 * very read that arms it (that is the unclaimed-intent path, tested separately).
 */
function ageArmedMarker(id: string, ageMs: number): void {
	const file = armedFile(id);
	const marker = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
	fs.writeFileSync(file, JSON.stringify({ ...marker, armedAt: stampAged(ageMs) }, null, 2));
}

/** Spawn a REAL background run and return its agent id (the live attempt). */
async function spawnLive(overrides: Record<string, unknown> = {}): Promise<string> {
	const agent = await spawnBackgroundSession(
		{ appendEntry: (entry: { type: string; data: unknown }) => appendedEntries.push(entry) } as never,
		{
			cwd: env.testCwd,
			modelRegistry: { find: () => ({ provider: "test", id: "model" }) },
			getSystemPrompt: () => "SYSTEM",
		} as never,
		{
			task: "review the diff",
			description: "review",
			model: "test/model",
			thinkingLevel: "medium",
			cwd: env.testCwd,
			...overrides,
		} as never,
	);
	return agent.id;
}

// ---------------------------------------------------------------------------
// The discriminator — one mint site states the cause (issue #616, Q2)
// ---------------------------------------------------------------------------

describe("retryCause is stated at the mint site, never inferred", () => {
	it("stamps the cause the mint site names and omits it for a fresh dispatch", () => {
		const source = { id: "orig", dispatchId: "disp-1", attempt: 1 } as SubagentRun;

		expect(newDispatchIdentity(source, "transport")).toEqual({
			dispatchId: "disp-1",
			resumeOf: "orig",
			attempt: 2,
			retryCause: "transport",
		});
		expect(newDispatchIdentity(source, "manual").retryCause).toBe("manual");

		// A cause without a source would describe a retry with no origin, and a
		// retry with no stated cause stays UNKNOWN — never `transport`.
		expect(newDispatchIdentity(undefined, "transport").retryCause).toBeUndefined();
		expect(newDispatchIdentity(source).retryCause).toBeUndefined();
	});

	it("round-trips the cause through the in-flight registry", () => {
		const retryId = freshId();
		expect(
			registerInflightRun({
				id: retryId,
				kind: "background",
				attempt: 2,
				retryCause: "transport",
				startedAt: new Date(STARTED).toISOString(),
			}),
		).toBe(true);
		expect(listInflightRuns().find((run) => run.id === retryId)?.retryCause).toBe("transport");

		// A mistyped cause is DROPPED on read (absent ⇒ unknown), never coerced to
		// the stop-scoped value.
		const mistyped = freshId();
		fs.mkdirSync(path.join(env.baseDir, "run-registry"), { recursive: true });
		fs.writeFileSync(
			path.join(env.baseDir, "run-registry", `${mistyped}.json`),
			JSON.stringify({
				id: mistyped,
				kind: "background",
				startedAt: new Date(STARTED).toISOString(),
				retryCause: "automatic",
			}),
		);
		expect(listInflightRuns().find((run) => run.id === mistyped)?.retryCause).toBeUndefined();
	});

	it("rejects a mistyped cause on a run record and accepts an absent one", () => {
		const base = { id: "r", task: "t", status: "running" as const };
		expect(isSubagentRunShape({ ...base, retryCause: "transport" })).toBe(true);
		expect(isSubagentRunShape(base)).toBe(true);
		expect(isSubagentRunShape({ ...base, retryCause: "automatic" })).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// The dispatch-scoped stop
// ---------------------------------------------------------------------------

describe("stop_subagent stops the dispatch, not the id (issue #616, F1)", () => {
	it("stops a live transport retry when the caller names the dead attempt 1", async () => {
		const source = deadTransportSource();
		const liveId = await spawnLive({
			dispatchId: source.dispatchId,
			resumeOf: source.sourceId,
			attempt: 2,
			retryCause: "transport",
		});
		expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
		expect(getAgent(liveId)?.status).toBe("running");

		// The caller holds the 8-hex id of the DEAD attempt — all a notice renders.
		const result = await invoke(source.sourceId.slice(0, 8));

		// Mutation killed: live set = `[found]` (today's behaviour) — attempt 2
		// would keep running and the text would name attempt 1.
		expect(piMock.session.abort).toHaveBeenCalledTimes(1);
		expect(getAgent(liveId)?.status).toBe("stopped");
		expect(result.content[0].text).toContain(
			`Stopped agent ${liveId} (attempt 2, cause transport, review).`,
		);
		expect(result.content[0].text).not.toContain(`Stopped agent ${source.sourceId}`);
		expect(result.content[0].text).toContain(
			`Nothing of this dispatch (${source.dispatchId}) is running.`,
		);
		expect(result.content[0].text).not.toContain("Lineage not fully checked");
		expect(result.isError).toBeFalsy();
	});
});

describe("an all-terminal dispatch is a no-op success (F2, F9)", () => {
	it("names the terminal status and never says Stopped", async () => {
		const source = deadTransportSource({ retryCause: "transport" });
		writeRetry(source, 2, "transport", "completed");

		const result = await invoke(source.sourceId);

		expect(result.content[0].text).toBe(
			`Agent ${source.sourceId} is already failed (attempt 1, cause transport) — nothing stopped.\n` +
				`Nothing of this dispatch (${source.dispatchId}) is running.`,
		);
		expect(result.content[0].text).not.toContain("Stopped");
		expect(result.isError).toBeFalsy();
	});

	it("aborts nothing and stays a success on the second stop", async () => {
		const lone = freshId();
		writeAgent(lone, { status: "running", attempt: 1 });

		const first = await invoke(lone);
		expect(getAgent(lone)?.status).toBe("stopped");
		expect(first.content[0].text).toContain(`Stopped agent ${lone} (attempt 1, cause unknown,`);

		const second = await invoke(lone);
		// Mutation killed: skipping the post-stop re-read would report "Stopped"
		// twice — and the second call must not error (idempotence).
		expect(second.content[0].text).toBe(
			`Agent ${lone} is already stopped (attempt 1, cause unknown) — nothing stopped.\n` +
				`Nothing of this dispatch (${lone}) is running.`,
		);
		expect(second.content[0].text).not.toContain("Stopped agent");
		expect(second.isError).toBeFalsy();
	});
});

describe("a manual retry is a scope filter, not an immunity (F3, F4)", () => {
	it("leaves a live manual retry running and names it as residue", async () => {
		const source = deadTransportSource();
		const manualId = writeRetry(source, 2, "manual");

		const result = await invoke(source.sourceId);

		// Mutation killed: dropping the `retryCause` filter would stop it.
		expect(getAgent(manualId)?.status).toBe("running");
		expect(result.content[0].text).toContain(
			`Left running: ${manualId} (attempt 2, cause manual) — a manual retry is not stopped by a stop aimed at another attempt; name it to stop it.`,
		);
		// A live attempt of the same dispatch exists, so the universal claim is
		// suppressed even though it is out of scope.
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(result.content[0].text).not.toContain("Stopped agent");
		expect(result.isError).toBeFalsy();
	});

	it("stops the manual retry when its own id is named", async () => {
		const source = deadTransportSource();
		const manualId = writeRetry(source, 2, "manual");

		const result = await invoke(manualId);

		expect(getAgent(manualId)?.status).toBe("stopped");
		expect(result.content[0].text).toContain(
			`Stopped agent ${manualId} (attempt 2, cause manual,`,
		);
		expect(result.isError).toBeFalsy();
	});
});

describe("an unknown retry cause is disclosed, never stopped (F6)", () => {
	it("leaves the attempt alone and says the cause could not be established", async () => {
		const source = deadTransportSource();
		const unknownId = writeRetry(source, 2, undefined);

		const result = await invoke(source.sourceId);

		// Mutation killed: treating an absent cause as `transport` would stop it.
		expect(getAgent(unknownId)?.status).toBe("running");
		expect(result.content[0].text).toContain(
			`Left running: ${unknownId} (attempt 2, cause unknown) — the retry cause could not be established, so this dispatch-scoped stop leaves it alone.`,
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(result.isError).toBeFalsy();
	});
});

describe("the armed-retry marker closes the spawn window (F5, Q3)", () => {
	it("cancels the retry, and the spawn honours it instead of prompting", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);

		const result = await invoke(source.sourceId);

		// Mutation killed: ignoring the armed marker would report the dispatch as
		// quiet (or as a plain no-op) while the retry was about to prompt.
		expect(result.content[0].text).toBe(
			`Cancelled transport retry for ${source.sourceId} (attempt 2, cause transport) before it prompted — the dispatch is not claimed quiescent until it settles.`,
		);
		expect(result.isError).toBeFalsy();
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);

		// The retry now starts. The pre-prompt gate must see the cancel.
		piMock.session.prompt.mockClear();
		const retryId = await spawnLive({
			dispatchId: source.dispatchId,
			resumeOf: source.sourceId,
			attempt: 2,
			retryCause: "transport",
		});

		expect(piMock.session.prompt).not.toHaveBeenCalled();
		expect(getAgent(retryId)?.status).toBe("stopped");
		expect(getAgent(retryId)?.error).toBe(CANCELLED_RETRY_MESSAGE);
		expect(getAgent(retryId)?.completedAt).toBeTypeOf("number");
		// The marker's job is done: it must not outlive the spawn it described.
		expect(readArmedRetry(source.sourceId)).toBeNull();
	});

	it("belongs to the AUTOMATIC retry only: a manual retry neither consumes nor clears it", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);
		// A caller-driven retry of the same source lands on the SAME
		// `resumeOf`/`attempt` pair. It must not be cancelled by the automatic
		// retry's intent, and it must not erase it either.
		const manualId = await spawnLive({
			dispatchId: source.dispatchId,
			resumeOf: source.sourceId,
			attempt: 2,
			retryCause: "manual",
		});

		expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
		expect(getAgent(manualId)?.status).toBe("running");
		expect(readArmedRetry(source.sourceId)).not.toBeNull();
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBeFalsy();
	});

	it("is an INTENT, not a run: no registry entry, no run record, no agent record", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);

		// `listInflightRuns` is the registry read the boot scan and every
		// run-shaped surface enumerate; the marker must be invisible to it.
		expect(listInflightRuns()).toEqual([]);
		expect(appendedEntries.filter((entry) => JSON.stringify(entry).includes("armed"))).toEqual([]);
		expect(fs.readdirSync(env.storageDir)).toEqual([`${source.sourceId}.json`]);

		// It lives in its own file kind, outside every `*.json` run enumeration.
		expect(
			fs.existsSync(path.join(env.baseDir, "run-registry", "armed", `${source.sourceId}.json`)),
		).toBe(true);
	});

	it("reports a marker it could not cancel as an error", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);
		// The retry may still prompt: the intent exists and cannot be written.
		fs.chmodSync(path.join(env.baseDir, "run-registry", "armed"), 0o500);
		let result: ToolResult;
		try {
			result = await invoke(source.sourceId);
		} finally {
			restoreWritable();
		}

		expect(result.content[0].text).toContain(
			`An armed transport retry for ${source.sourceId} (attempt 2, cause transport) could not be cancelled`,
		);
		expect(result.isError).toBe(true);
	});

	it("clears the marker once the retry is durable, so no later stop sees a phantom", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);

		const retryId = await spawnLive({
			dispatchId: source.dispatchId,
			resumeOf: source.sourceId,
			attempt: 2,
			retryCause: "transport",
		});

		expect(piMock.session.prompt).toHaveBeenCalledTimes(1);
		expect(readArmedRetry(source.sourceId)).toBeNull();

		const result = await invoke(source.sourceId);
		expect(result.content[0].text).toContain(
			`Stopped agent ${retryId} (attempt 2, cause transport, review).`,
		);
		expect(getAgent(retryId)?.status).toBe("stopped");
	});
});

describe("a stale armed marker is a phantom, never a cancel (B1, review 624)", () => {
	it("prints no cancel line for a marker past the stale bound, and allows the universal claim", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({
				parentId: source.sourceId,
				attempt: 2,
				armedAt: stampAged(ARMED_RETRY_STALE_MS + 60_000),
			}),
		).toBe(true);

		const result = await invoke(source.sourceId);

		// Mutation killed: treating every marker as live (no staleness at all) would
		// cancel a retry that cannot exist and suppress the claim FOREVER.
		expect(result.content[0].text).not.toContain("Cancelled transport retry");
		expect(result.content[0].text).toContain(
			`Nothing of this dispatch (${source.dispatchId}) is running.`,
		);
		expect(result.isError).toBeFalsy();
		// Reclaimed on read, not left to mislead the next stop.
		expect(fs.existsSync(armedFile(source.sourceId))).toBe(false);
	});

	it("still honours a marker one second old", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: stampAged(1_000) }),
		).toBe(true);

		const result = await invoke(source.sourceId);

		expect(result.content[0].text).toContain(
			`Cancelled transport retry for ${source.sourceId} (attempt 2, cause transport) before it prompted`,
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);
	});

	it("does not reclaim a marker still inside the spawn prefix, even with a terminal parent", async () => {
		const source = deadTransportSource();
		// The parent (the failed attempt 1) is terminal, but the marker is younger
		// than the spawn bound: it may describe a spawn that is genuinely in flight.
		expect(
			armRetry({
				parentId: source.sourceId,
				attempt: 2,
				armedAt: stampAged(Math.floor(ARMED_RETRY_SPAWN_BOUND_MS / 2)),
			}),
		).toBe(true);

		const result = await invoke(source.sourceId);

		expect(result.content[0].text).toContain("Cancelled transport retry");
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);
	});

	it("keeps an UNCLAIMED marker past the spawn bound whose parent record is already terminal", async () => {
		const source = deadTransportSource();
		// The parent (the failed attempt 1) is terminal. That used to justify an
		// EARLY reclaim (the review's "terminal-parent accelerator"); it is gone,
		// because the parent's terminality proves nothing about whether this
		// dispatch's spawn is still on its way (the spawn queue and the per-repo git
		// lock can hold it for minutes). Age alone decides, and only at the stale
		// bound.
		expect(
			armRetry({
				parentId: source.sourceId,
				attempt: 2,
				armedAt: stampAged(ARMED_RETRY_SPAWN_BOUND_MS + 30_000),
			}),
		).toBe(true);

		const result = await invoke(source.sourceId);

		// Mutation killed: reinstating a terminal-parent reclaim drops a cancel the
		// gate may still be waiting for.
		expect(result.content[0].text).toContain("Cancelled transport retry");
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(fs.existsSync(armedFile(source.sourceId))).toBe(true);
	});

	it("keeps a marker past the spawn bound whose parent record is still live", () => {
		const lone = freshId();
		writeAgent(lone, { status: "running", attempt: 1 });
		expect(
			armRetry({
				parentId: lone,
				attempt: 2,
				armedAt: stampAged(ARMED_RETRY_SPAWN_BOUND_MS + 30_000),
			}),
		).toBe(true);

		// No terminal-parent accelerator exists any more (review 624 r2): age alone
		// reclaims, and only past the stale bound. Mutation killed: reclaiming this
		// on age keeps a phantom that suppresses the dispatch's claim for good.
		expect(readArmedRetry(lone)).not.toBeNull();
		expect(cancelArmedRetry(lone, 2)).toBe("cancelled");
	});

	it("a marker too old to be this spawn's never cancels the next one", () => {
		const parent = freshId();
		expect(
			armRetry({
				parentId: parent,
				attempt: 2,
				armedAt: stampAged(ARMED_RETRY_SPAWN_BOUND_MS + 30_000),
			}),
		).toBe(true);
		expect(cancelArmedRetry(parent, 2)).toBe("cancelled");

		// A fresh arm means a fresh spawn: a cancel requested for a spawn that
		// never reached the gate (the process died) must not kill THIS one.
		expect(armRetry({ parentId: parent, attempt: 2, armedAt: new Date().toISOString() })).toBe(
			true,
		);
		expect(readArmedRetry(parent)?.cancelRequested).toBeFalsy();
	});
});

describe("age reclaims an INTENT, never a CANCEL (B1, review 624 r2)", () => {
	it("honours, keeps and reports a cancel far past the stale bound", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({
				parentId: source.sourceId,
				attempt: 2,
				armedAt: new Date().toISOString(),
			}),
		).toBe(true);
		expect(cancelArmedRetry(source.sourceId, 2)).toBe("cancelled");
		// The stop landed, then the retry's spawn sat in the queue / on another
		// run's repository lock for 11 minutes — far past the stale bound.
		ageArmedMarker(source.sourceId, ARMED_RETRY_STALE_MS + 60_000);

		const result = await invoke(source.sourceId);

		// Mutation killed: an age-only reclaim (isStaleArmedRetry ignoring
		// `cancelRequested`) unlinks this marker, prints no cancel line and lets the
		// universal claim cover a dispatch whose gate may still be waiting behind
		// the spawn queue or another run's repository lock.
		expect(result.content[0].text).toContain(
			`Cancelled transport retry for ${source.sourceId} (attempt 2, cause transport)`,
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(fs.existsSync(armedFile(source.sourceId))).toBe(true);
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);
	});

	it("honours a cancel whose age cannot be judged at all", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: "not-a-timestamp" }),
		).toBe(true);
		expect(cancelArmedRetry(source.sourceId, 2)).toBe("cancelled");

		const result = await invoke(source.sourceId);

		// An unjudgeable age is IN-WINDOW everywhere (N-r2-4): honour, never discard.
		expect(result.content[0].text).toContain("Cancelled transport retry");
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(fs.existsSync(armedFile(source.sourceId))).toBe(true);
	});

	it("never sweeps a cancel, however old", () => {
		const parent = freshId();
		expect(
			armRetry({ parentId: parent, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);
		expect(cancelArmedRetry(parent, 2)).toBe("cancelled");
		ageArmedMarker(parent, ARMED_RETRY_STALE_MS + 60_000);

		// The boot sweep obeys rule (1) too: it may reclaim an unclaimed intent on
		// age, never a cancel.
		expect(sweepStaleArmedRetries()).toEqual({ scanned: 1, reclaimed: 0 });
		expect(fs.existsSync(armedFile(parent))).toBe(true);
	});
});

describe("the gate refuses a run its own record already calls terminal (B1 belt, review 624 r2)", () => {
	it("never prompts the retry a stop caught between its record write and the gate", async () => {
		const source = deadTransportSource();
		// A branch-mode run that HOLDS the repository's git lock. That `await prev`
		// (and the process-wide spawn queue) is the one post-record wait in the spawn
		// path, so it is where a stop can interleave between the retry's record and
		// its gate.
		let releaseLockHolder!: () => void;
		const heldPrompt = new Promise<void>((resolve) => {
			releaseLockHolder = resolve;
		});
		piMock.session.prompt.mockImplementationOnce(() => heldPrompt);
		const holderId = await spawnLive({ gitMode: "branch", dispatchId: freshId(), attempt: 1 });

		// The retry queues behind the holder — AFTER its own record is durable.
		const retrySpawn = spawnBackgroundSession(
			{
				appendEntry: (entry: { type: string; data: unknown }) => appendedEntries.push(entry),
			} as never,
			{
				cwd: env.testCwd,
				modelRegistry: { find: () => ({ provider: "test", id: "model" }) },
				getSystemPrompt: () => "SYSTEM",
			} as never,
			{
				task: "retry the review",
				description: "retry",
				model: "test/model",
				thinkingLevel: "medium",
				cwd: env.testCwd,
				gitMode: "branch",
				dispatchId: source.dispatchId,
				resumeOf: source.sourceId,
				attempt: 2,
				retryCause: "transport",
			} as never,
		);

		const retryId = await waitForNewRecord(
			new Set([source.sourceId, holderId]),
			"the retry's agent record",
		);
		// The stop lands in the pre-gate stretch. `session.abort()` is a NO-OP on a
		// session with no active run (the SDK aborts `activeRun` only), so the record
		// flip is the ONLY evidence a stop leaves here.
		await stopAgent(retryId);
		expect(getAgent(retryId)?.status).toBe("stopped");

		releaseLockHolder();
		await retrySpawn;
		await waitUntil(
			() => {
				const status = getAgent(holderId)?.status;
				return status === "completed" || status === "failed" || status === "stopped";
			},
			"the lock holder to settle",
		);

		// Mutation killed: dropping the record-status check at the gate prompts the
		// retry — the run the stop already reported as stopped starts anyway.
		expect(piMock.session.prompt).toHaveBeenCalledTimes(1); // the holder only
		expect(getAgent(retryId)?.status).toBe("stopped");
		expect(getAgent(retryId)?.error).toBe(CANCELLED_RETRY_MESSAGE);
		expect(getAgent(retryId)?.completedAt).toBeTypeOf("number");
	});
});

describe("the pre-report re-read keys on the marker, not the parent (N-r2-3, review 624)", () => {
	it("cancels a marker re-armed for the same parent at a new attempt", async () => {
		const source = deadTransportSource();
		expect(
			armRetry({ parentId: source.sourceId, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);
		// The plan pass reads the source once (read #0) and cancels attempt 2. The
		// seam then re-arms the SAME parent at attempt 3 exactly when the pre-report
		// read (#1) happens — the shape a second `scheduleTransportRetry` produces.
		lateArmSeam.parentId = source.sourceId;
		lateArmSeam.attempt = 3;
		lateArmSeam.armAfterReads = 1;

		const result = await invoke(source.sourceId);

		// Mutation killed: deduplicating the re-read on `parentId` alone skips this
		// marker and the report prints the universal claim over a retry about to
		// prompt.
		expect(result.content[0].text).toContain(
			`Cancelled transport retry for ${source.sourceId} (attempt 3, cause transport)`,
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(readArmedRetry(source.sourceId)?.attempt).toBe(3);
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);
	});
});

describe("an unjudgeable age is in-window, never discarded (N-r2-4, review 624)", () => {
	it("honours and preserves a cancel on a marker with an unparseable armedAt", () => {
		const parent = freshId();
		expect(armRetry({ parentId: parent, attempt: 2, armedAt: "not-a-timestamp" })).toBe(true);
		expect(cancelArmedRetry(parent, 2)).toBe("cancelled");

		// A re-arm must not un-cancel a stop that already reached it (the window is
		// the age; an age that cannot be judged stays in-window).
		expect(armRetry({ parentId: parent, attempt: 2, armedAt: "not-a-timestamp" })).toBe(true);
		// Mutation killed: `age !== null && age <= SPAWN_BOUND` discards the cancel
		// here while every other reader would still honour it.
		expect(readArmedRetry(parent)?.cancelRequested).toBe(true);
	});
});

describe("the boot sweep reclaims rubbish no reader can consume (N-r2-2, review 624)", () => {
	it("unlinks a marker whose parentId does not match its filename, and keeps a cancel", () => {
		const dir = path.join(env.baseDir, "run-registry", "armed");
		fs.mkdirSync(dir, { recursive: true });
		const filenameId = freshId();
		fs.writeFileSync(
			path.join(dir, `${filenameId}.json`),
			JSON.stringify({
				parentId: freshId(),
				attempt: 2,
				cause: "transport",
				armedAt: new Date().toISOString(),
			}),
		);
		const cancelled = freshId();
		expect(
			armRetry({ parentId: cancelled, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);
		expect(cancelArmedRetry(cancelled, 2)).toBe("cancelled");
		ageArmedMarker(cancelled, ARMED_RETRY_STALE_MS + 60_000);

		// The mismatched file is unreachable by the `parentId`-keyed read, so no stop
		// can ever consume it — and unlinking it drops no cancel this dispatch could
		// still honour. The cancelled marker is rule (1): never reclaimed on age.
		expect(sweepStaleArmedRetries()).toEqual({ scanned: 2, reclaimed: 1 });
		expect(fs.existsSync(path.join(dir, `${filenameId}.json`))).toBe(false);
		expect(fs.existsSync(armedFile(cancelled))).toBe(true);
	});

	it("leaves an unreadable file alone and never counts it as reclaimed", () => {
		if (process.getuid?.() === 0) return; // root ignores the mode bits
		const dir = path.join(env.baseDir, "run-registry", "armed");
		fs.mkdirSync(dir, { recursive: true });
		const unreadable = freshId();
		const file = path.join(dir, `${unreadable}.json`);
		fs.writeFileSync(file, "{}");
		fs.chmodSync(file, 0o000);

		expect(sweepStaleArmedRetries()).toEqual({ scanned: 1, reclaimed: 0 });
		expect(fs.existsSync(file)).toBe(true);
		fs.chmodSync(file, 0o600);
	});
});

describe("addressing: a unique prefix resolves, an ambiguous one stops nothing (F7)", () => {
	it("resolves the 8-hex prefix the notices render", async () => {
		const lone = freshId();
		writeAgent(lone, { status: "running", attempt: 1 });

		const result = await invoke(lone.slice(0, 8));

		expect(result.content[0].text).toContain(`Stopped agent ${lone} (attempt 1,`);
		expect(getAgent(lone)?.status).toBe("stopped");
		expect(result.isError).toBeFalsy();
	});

	it("refuses an ambiguous prefix and stops nothing", async () => {
		writeAgent(AMBIGUOUS_A, { status: "running", attempt: 1 });
		writeAgent(AMBIGUOUS_B, { status: "running", attempt: 1 });

		const result = await invoke(AMBIGUOUS_PREFIX);

		// Mutation killed: `getAgent` instead of `resolveAgentId` would answer
		// "not found" for the prefix — or stop a guessed member.
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain(`Agent id prefix "${AMBIGUOUS_PREFIX}" is ambiguous`);
		expect(result.content[0].text).toContain(AMBIGUOUS_A);
		expect(result.content[0].text).toContain(AMBIGUOUS_B);
		expect(result.content[0].text).toContain("Nothing was stopped.");
		expect(getAgent(AMBIGUOUS_A)?.status).toBe("running");
		expect(getAgent(AMBIGUOUS_B)?.status).toBe("running");
	});

	it("keeps the not-found answer for an id no store knows", async () => {
		const unknown = freshId();
		const result = await invoke(unknown);
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe(`Agent ${unknown} not found`);
	});
});

describe("a truncated lineage scan is disclosed, never claimed quiet (F8, Q7)", () => {
	it("discloses a requested record older than the scan window", async () => {
		const source = deadTransportSource({
			startedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
		});
		const retryId = writeRetry(source, 2, "transport");

		const result = await invoke(source.sourceId);

		// Mutation killed: dropping the disclosure lines would let the universal
		// claim ride on a scan that provably could not see the whole dispatch.
		expect(result.content[0].text).toContain(
			`Lineage not fully checked: ${source.sourceId} started more than 7 days ago, outside the retry scan window.`,
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		// The retry was still stopped — disclosure is not a failure.
		expect(getAgent(retryId)?.status).toBe("stopped");
		expect(result.isError).toBeFalsy();
	});

	it("discloses a scan that hit its record cap", async () => {
		const older = new Date(Date.now() - 60_000);
		for (let i = 0; i < 205; i += 1) {
			writeAgent(
				`10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				{ dispatchId: `10000000-0000-4000-9000-${String(i).padStart(12, "0")}` },
				older,
			);
		}
		const source = deadTransportSource({ startedAt: Date.now() - 5_000 });
		writeRetry(source, 2, "transport");

		const result = await invoke(source.sourceId);

		expect(result.content[0].text).toContain(
			"Lineage not fully checked: the agent-store scan hit its record cap (only the newest records were read).",
		);
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(result.isError).toBeFalsy();
	});
});

describe("a persisted terminal record outranks the registry's running view (F4, review 624)", () => {
	it("reports the terminal no-op, never Stopped agent, for residue outside the scan window", async () => {
		const source = deadTransportSource();
		const retryId = freshId();
		// The retry's record is TERMINAL, and its mtime is outside the 7-day scan
		// window — the crash-residue shape where a registry entry outlives it.
		writeAgent(
			retryId,
			{
				status: "completed",
				attempt: 2,
				dispatchId: source.dispatchId,
				resumeOf: source.sourceId,
				retryCause: "transport",
			},
			new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
		);
		expect(
			registerInflightRun({
				id: retryId,
				kind: "background",
				attempt: 2,
				dispatchId: source.dispatchId,
				retryCause: "transport",
				startedAt: new Date(STARTED).toISOString(),
			}),
		).toBe(true);

		const result = await invoke(source.sourceId);

		// Mutation killed: folding the registry in as `running` without consulting
		// the persisted record stops an already-dead attempt and prints "Stopped".
		expect(result.content[0].text).not.toContain("Stopped agent");
		expect(piMock.session.abort).not.toHaveBeenCalled();
		expect(result.content[0].text).toContain(
			`Agent ${source.sourceId} is already failed (attempt 1, cause unknown) — nothing stopped.`,
		);
		expect(result.content[0].text).toContain(
			`Nothing of this dispatch (${source.dispatchId}) is running.`,
		);
		expect(result.isError).toBeFalsy();
	});
});

describe("the report re-reads the markers before it claims anything (F5, review 624)", () => {
	it("never claims quiescence over a marker armed between the plan and the report", async () => {
		const source = deadTransportSource();
		// The plan pass reads ONE id (the requested source; the family is empty), so
		// the seam fires on the second read — the pre-report one the fix adds.
		lateArmSeam.parentId = source.sourceId;
		lateArmSeam.attempt = 2;
		lateArmSeam.armAfterReads = 1;

		const result = await invoke(source.sourceId);

		// Mutation killed: reporting from the plan-time read alone prints
		// "Nothing of this dispatch … is running" while a retry is about to prompt.
		expect(result.content[0].text).not.toContain("Nothing of this dispatch");
		expect(result.content[0].text).toContain(
			`Cancelled transport retry for ${source.sourceId} (attempt 2, cause transport)`,
		);
		// The cancel reached the marker the seam wrote, not a phantom of our own.
		expect(fs.existsSync(armedFile(source.sourceId))).toBe(true);
		expect(readArmedRetry(source.sourceId)?.cancelRequested).toBe(true);
		expect(result.isError).toBeFalsy();
	});
});

describe("the verdict is the store's, not the primitive's return value (F2)", () => {
	it("refuses the word Stopped when the record never reaches a terminal status", async () => {
		const lone = freshId();
		writeAgent(lone, { status: "running", attempt: 1 });
		// `stopAgent` flips memory, then persists. A store it cannot write leaves
		// the DISK record running — the only evidence that matters here.
		fs.chmodSync(env.storageDir, 0o500);
		let result: ToolResult;
		try {
			result = await invoke(lone);
		} finally {
			restoreWritable();
		}

		// Mutation killed: skipping the post-stop re-read would print
		// "Stopped agent …" for a record that is still `running` on disk.
		expect(result.content[0].text).toContain(
			`Attempt ${lone} (attempt 1, cause unknown) did not reach a terminal status (store says: status running) — it may still be running.`,
		);
		expect(result.content[0].text).not.toContain("Stopped agent");
		expect(result.isError).toBe(true);
	});
});

describe("a single live agent keeps the documented stop shape (F10)", () => {
	it("prints one Stopped line with the description, and the quiescence line", async () => {
		const lone = freshId();
		writeAgent(lone, { status: "running", attempt: 1, description: "audit" });

		const result = await invoke(lone);

		expect(result.content[0].text).toBe(
			`Stopped agent ${lone} (attempt 1, cause unknown, audit).\n` +
				`Nothing of this dispatch (${lone}) is running.`,
		);
		expect(result.isError).toBeFalsy();
	});
});

// ---------------------------------------------------------------------------
// The marker's own contract
// ---------------------------------------------------------------------------

describe("armed-marker primitives", () => {
	it("reclaims only the stale markers at the boot sweep, and keeps fresh ones", () => {
		const stale = freshId();
		const fresh = freshId();
		expect(
			armRetry({
				parentId: stale,
				attempt: 2,
				armedAt: stampAged(ARMED_RETRY_STALE_MS + 60_000),
			}),
		).toBe(true);
		expect(
			armRetry({ parentId: fresh, attempt: 2, armedAt: new Date().toISOString() }),
		).toBe(true);

		// Mutation killed: no sweep at all leaves the phantom on disk until the
		// dispatch is next stopped (and every read of it is paid for then).
		expect(sweepStaleArmedRetries()).toEqual({ scanned: 2, reclaimed: 1 });
		expect(fs.existsSync(armedFile(stale))).toBe(false);
		expect(fs.existsSync(armedFile(fresh))).toBe(true);
	});

	it("reports three cancel outcomes and never throws", () => {
		const parent = freshId();
		expect(cancelArmedRetry(parent, 2)).toBe("gone");
		expect(armRetry({ parentId: parent, attempt: 2, armedAt: new Date().toISOString() })).toBe(true);
		// A marker for a DIFFERENT attempt is not this retry's intent.
		expect(cancelArmedRetry(parent, 3)).toBe("gone");
		expect(cancelArmedRetry(parent, 2)).toBe("cancelled");
		expect(readArmedRetry(parent)?.cancelRequested).toBe(true);
		// Re-arming keeps the cancel: a second arming must not un-cancel a stop.
		expect(armRetry({ parentId: parent, attempt: 2, armedAt: new Date().toISOString() })).toBe(true);
		expect(readArmedRetry(parent)?.cancelRequested).toBe(true);
		expect(clearArmedRetry(parent, 2)).toBe(true);
		expect(readArmedRetry(parent)).toBeNull();
	});
});

describe("stop_subagent description (issue #616)", () => {
	it("documents the dispatch scope and the residue disclosure", () => {
		expect(stopTool.description).toContain("DISPATCH-scoped");
		expect(stopTool.description).toContain("automatic transport retry");
		expect(stopTool.description).toContain("manual retry");
		expect(stopTool.description).toContain("attempt, cause");
		expect(stopTool.description).toContain("already-terminal dispatch is a no-op success");
	});
});

describe("the README does not promise an abort where no session exists (N1, review 624)", () => {
	it("qualifies the abort and keeps the section's shape", () => {
		const readme = fs.readFileSync(path.join(__dirname, "..", "..", "README.md"), "utf8");
		const lines = readme.split(/\r?\n/);
		const start = lines.findIndex((line) => line.trim() === "### Companion Background Tools");
		expect(start, "README must keep a `### Companion Background Tools` section").toBeGreaterThanOrEqual(0);
		const section: string[] = [];
		for (let i = start + 1; i < lines.length; i += 1) {
			if (/^##\s/.test(lines[i])) break;
			section.push(lines[i]);
		}
		const prose = section.join("\n");

		// A record on disk with no live session gets a status flip and no abort
		// (`stopAgent`'s `if (session)` guard), so "every stop is a real
		// session.abort()" overpromises.
		expect(prose).toContain("aborts the live session where one exists");
		expect(prose).toContain("records on disk with no live session behind them are settled by status alone");
		expect(prose).not.toContain("Each abort is a real `session.abort()`");
		// Key stop_subagent contract details survive in the restructured section.
		expect(prose).toContain("`agent_id`");
		expect(prose).toContain("Scope is automatic `transport` retries only");
	});
});
