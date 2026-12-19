/**
 * Unit 1 (#684): durable worktree state store, 6-verdict boot reconciliation,
 * 30-day sweep, shared abandon cleanup, and scratch-root worktree parent seam.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { abandonInterruptedRun, type AbandonDeps } from "../recovery-surface";
import { ensureWorktreeParent, WORKTREES_DIR, worktreeDirPath } from "../scratch-root";
import { __setScratchRoot, prepareWorktreeParent } from "../scratch-spawn";
import type { SubagentRun } from "../types";
import {
	__setWorktreeStateDir,
	buildWorktreeStateNotice,
	cleanupRecordedWorktree,
	clearWorktreeState,
	listWorktreeStates,
	readWorktreeState,
	reconcileWorktreeStates,
	sweepWorktreeStates,
	WORKTREE_STATE_NOTICE_CUSTOM_TYPE,
	WORKTREE_STATE_SWEEP_AGE_MS,
	WORKTREE_STATE_VERSION,
	worktreeStateDir,
	worktreeStatePath,
	writeWorktreeState,
	type WorktreeCleanupDeps,
	type WorktreeRecord,
	type WorktreeStateDeps,
} from "../worktree-state";

const DEAD_OWNER = { pid: 999_999, start: "100" };
const LIVE_OWNER = { pid: 12_345, start: "200" };

function makeRecord(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
	return {
		version: WORKTREE_STATE_VERSION,
		runId: "run-0001",
		repoRoot: "/repo/host",
		worktreePath: "/cache/brl-subagent/worktrees/run-0001",
		relativeCwd: "",
		workBranch: "brl-subagent-11223344",
		base: { sha: "abc1234", branch: "main", detached: false },
		kind: "background",
		worktreePolicy: "keep-branch",
		sharedLinks: ["node_modules"],
		owner: DEAD_OWNER,
		createdAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function makeDeps(overrides: Partial<WorktreeStateDeps> = {}) {
	const calls: string[] = [];
	const deps: WorktreeStateDeps = {
		getRepoRoot: vi.fn((dir: string) => dir),
		classifyOwner: vi.fn((owner) => (owner.pid === LIVE_OWNER.pid ? "alive" : "dead")),
		isRunInterrupted: vi.fn(() => false),
		pathExists: vi.fn(() => true),
		unlinkSharedLinks: vi.fn((wt, links) => {
			calls.push(`unlink:${wt}:${links.join(",")}`);
		}),
		hasUncommittedChanges: vi.fn(() => false),
		commitAll: vi.fn((cwd) => {
			calls.push(`commit:${cwd}`);
			return { ok: true as const, sha: "deadbeef" };
		}),
		removeWorktree: vi.fn((repo, wt) => {
			calls.push(`remove:${repo}:${wt}`);
			return { ok: true as const };
		}),
		pruneWorktrees: vi.fn((repo) => {
			calls.push(`prune:${repo}`);
			return { ok: true as const };
		}),
		...overrides,
	};
	return { deps, calls };
}

describe("worktree-state store, boot reconciliation & cleanup (#684)", () => {
	let tmpDir: string;
	let stateDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-wt-state-"));
		stateDir = path.join(tmpDir, "worktree-state");
		__setWorktreeStateDir(stateDir);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("writes, reads, lists, clears atomically and isolates corrupt/invalid records", () => {
		const rec = makeRecord();
		expect(worktreeStateDir()).toBe(stateDir);
		expect(readWorktreeState(rec.runId)).toEqual({ state: "absent" });
		expect(writeWorktreeState(rec)).toBe(true);
		expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
		expect(fs.statSync(worktreeStatePath(rec.runId)).mode & 0o777).toBe(0o600);
		expect(readWorktreeState(rec.runId)).toEqual({ state: "ok", record: rec });
		expect(listWorktreeStates()).toEqual([rec]);

		// Corrupt & wrong-version JSON report corrupt without throwing.
		fs.writeFileSync(path.join(stateDir, "bad-json.json"), "{broken");
		fs.writeFileSync(path.join(stateDir, "old-ver.json"), JSON.stringify({ ...rec, runId: "old-ver", version: 99 }));
		expect(readWorktreeState("bad-json")).toEqual({ state: "corrupt" });
		expect(readWorktreeState("old-ver")).toEqual({ state: "corrupt" });
		expect(readWorktreeState("../escape")).toEqual({ state: "absent" });
		expect(() => worktreeStatePath("../escape")).toThrow(/Invalid worktree state runId/);

		clearWorktreeState(rec.runId);
		expect(readWorktreeState(rec.runId)).toEqual({ state: "absent" });
	});

	it("covers all 6 boot reconciliation verdicts in policy order", () => {
		fs.mkdirSync(stateDir, { recursive: true });
		// 1. skip-record
		fs.writeFileSync(path.join(stateDir, "01-corrupt.json"), "not-json");
		// 2. skip-owner (live)
		writeWorktreeState(makeRecord({ runId: "02-live", owner: LIVE_OWNER }));
		// 3. skip-missing (repo gone)
		writeWorktreeState(makeRecord({ runId: "03-missing", repoRoot: "/gone/repo" }));
		// 4. already-gone (owner dead, worktreePath absent)
		writeWorktreeState(makeRecord({ runId: "04-gone", worktreePath: "/missing/wt" }));
		// 5. retained-interrupted (owner dead, run marked Interrupted in registry)
		writeWorktreeState(makeRecord({ runId: "05-interrupted" }));
		// 6. cleaned-terminal (owner dead, terminal run, dirty worktree)
		writeWorktreeState(makeRecord({ runId: "06-terminal", worktreePath: "/wt/06", sharedLinks: ["node_modules"] }));

		const { deps, calls } = makeDeps({
			getRepoRoot: vi.fn((dir) => (dir === "/gone/repo" ? undefined : dir)),
			pathExists: vi.fn((p) => p !== "/missing/wt"),
			isRunInterrupted: vi.fn((id) => id === "05-interrupted"),
			hasUncommittedChanges: vi.fn((cwd) => cwd === "/wt/06"),
		});

		const outcomes = reconcileWorktreeStates(deps);
		expect(outcomes.map((o) => o.verdict)).toEqual([
			"skip-record",
			"skip-owner",
			"skip-missing",
			"already-gone",
			"retained-interrupted",
			"cleaned-terminal",
		]);

		// Row 6 strictly unlinks shares -> commits dirty edits -> removes worktree -> prunes -> clears record.
		expect(calls).toContain("unlink:/wt/06:node_modules");
		expect(calls.indexOf("unlink:/wt/06:node_modules")).toBeLessThan(calls.indexOf("commit:/wt/06"));
		expect(calls.indexOf("commit:/wt/06")).toBeLessThan(calls.indexOf("remove:/repo/host:/wt/06"));
		expect(calls.indexOf("remove:/repo/host:/wt/06")).toBeLessThan(calls.lastIndexOf("prune:/repo/host"));
		expect(outcomes[5].committed).toBe(true);

		// Records kept for skip-record, skip-owner, skip-missing, retained-interrupted; cleared for already-gone & cleaned-terminal.
		expect(readWorktreeState("01-corrupt").state).toBe("corrupt");
		expect(readWorktreeState("02-live").state).toBe("ok");
		expect(readWorktreeState("03-missing").state).toBe("ok");
		expect(readWorktreeState("04-gone").state).toBe("absent");
		expect(readWorktreeState("05-interrupted").state).toBe("ok");
		expect(readWorktreeState("06-terminal").state).toBe("absent");

		const notice = buildWorktreeStateNotice(outcomes);
		expect(notice?.customType).toBe(WORKTREE_STATE_NOTICE_CUSTOM_TYPE);
		// skip-owner and already-gone are non-reportable; the other 4 are reported.
		expect(notice?.details).toMatchObject({ count: 4 });
		expect(buildWorktreeStateNotice([outcomes[1], outcomes[3]])).toBeUndefined();
	});

	it("preserves dirty worktree and record when commitAll fails during cleanup", () => {
		writeWorktreeState(makeRecord({ runId: "dirty-fail", worktreePath: "/wt/dirty" }));
		const { deps } = makeDeps({
			hasUncommittedChanges: vi.fn(() => true),
			commitAll: vi.fn(() => ({ ok: false as const, error: "no git identity" })),
		});

		const res = cleanupRecordedWorktree("dirty-fail", deps);
		expect(res).toEqual({ status: "failed", workBranch: "brl-subagent-11223344", error: "no git identity" });
		expect(deps.removeWorktree).not.toHaveBeenCalled();
		expect(readWorktreeState("dirty-fail").state).toBe("ok");
	});

	it("fails closed without calling commitAll when unlinkSharedLinks throws and reports cleanup-failed", () => {
		writeWorktreeState(makeRecord({ runId: "unlink-fail", worktreePath: "/wt/uf", sharedLinks: ["node_modules"] }));
		const { deps } = makeDeps({
			hasUncommittedChanges: vi.fn(() => true),
			unlinkSharedLinks: vi.fn(() => {
				throw new Error("EACCES: unlink denied");
			}),
		});

		const res = cleanupRecordedWorktree("unlink-fail", deps);
		expect(res).toEqual({ status: "failed", workBranch: "brl-subagent-11223344", error: "EACCES: unlink denied" });
		expect(deps.commitAll).not.toHaveBeenCalled();
		expect(deps.removeWorktree).not.toHaveBeenCalled();
		expect(readWorktreeState("unlink-fail").state).toBe("ok");

		const outcomes = reconcileWorktreeStates(deps);
		expect(outcomes).toEqual([
			expect.objectContaining({
				verdict: "cleanup-failed",
				runId: "unlink-fail",
				repoRoot: "/repo/host",
				workBranch: "brl-subagent-11223344",
				detail: "EACCES: unlink denied",
			}),
		]);
		expect(buildWorktreeStateNotice(outcomes)?.content).toContain("CLEANUP FAILED");
	});

	it("catches throws from removeWorktree and pathExists and reports cleanup-failed with record identity", () => {
		writeWorktreeState(makeRecord({ runId: "rm-throw", worktreePath: "/wt/rm" }));
		const rmDeps = makeDeps({
			removeWorktree: vi.fn(() => {
				throw new Error("git crashed");
			}),
		}).deps;
		expect(cleanupRecordedWorktree("rm-throw", rmDeps)).toEqual({
			status: "failed",
			workBranch: "brl-subagent-11223344",
			error: "git crashed",
		});
		expect(reconcileWorktreeStates(rmDeps)).toEqual([
			expect.objectContaining({
				verdict: "cleanup-failed",
				runId: "rm-throw",
				repoRoot: "/repo/host",
				workBranch: "brl-subagent-11223344",
				detail: "git crashed",
			}),
		]);

		const existsDeps = makeDeps({
			pathExists: vi.fn(() => {
				throw new Error("stat EIO");
			}),
		}).deps;
		expect(cleanupRecordedWorktree("rm-throw", existsDeps)).toEqual({
			status: "failed",
			workBranch: "brl-subagent-11223344",
			error: "stat EIO",
		});
		expect(reconcileWorktreeStates(existsDeps)).toEqual([
			expect.objectContaining({
				verdict: "cleanup-failed",
				runId: "rm-throw",
				detail: "stat EIO",
			}),
		]);
	});

	it("treats filename vs record.runId mismatch as corrupt so it cannot clear another run", () => {
		const real = makeRecord({ runId: "real-run" });
		writeWorktreeState(real);
		fs.writeFileSync(path.join(stateDir, "spoofed.json"), JSON.stringify(real));

		expect(readWorktreeState("spoofed")).toEqual({ state: "corrupt" });
		const { deps } = makeDeps({ pathExists: vi.fn(() => false), isRunInterrupted: vi.fn(() => true) });
		// real-run is retained; spoofed.json must be skip-record and never clear real-run.
		const outcomes = reconcileWorktreeStates({ ...deps, pathExists: vi.fn(() => true) });
		expect(outcomes.find((o) => o.verdict === "skip-record")?.detail).toContain("spoofed.json");
		expect(readWorktreeState("real-run").state).toBe("ok");
	});

	it("sweeps only >30-day records for gone repos (and old corrupt files), never live repos", () => {
		const now = Date.parse("2026-06-01T00:00:00.000Z");
		const oldIso = new Date(now - WORKTREE_STATE_SWEEP_AGE_MS - 10_000).toISOString();
		const freshIso = new Date(now - 60_000).toISOString();
		writeWorktreeState(makeRecord({ runId: "old-gone", repoRoot: "/gone", createdAt: oldIso }));
		writeWorktreeState(makeRecord({ runId: "old-live", repoRoot: "/live", createdAt: oldIso }));
		writeWorktreeState(makeRecord({ runId: "fresh-gone", repoRoot: "/gone", createdAt: freshIso }));
		const corruptFile = path.join(stateDir, "old-corrupt.json");
		fs.writeFileSync(corruptFile, "{bad");
		const oldDate = new Date(now - WORKTREE_STATE_SWEEP_AGE_MS - 10_000);
		fs.utimesSync(corruptFile, oldDate, oldDate);

		const removed = sweepWorktreeStates({ repoGone: (r) => r.repoRoot === "/gone" }, now);
		expect(removed).toBe(2);
		expect(readWorktreeState("old-gone").state).toBe("absent");
		expect(readWorktreeState("old-corrupt").state).toBe("absent");
		expect(readWorktreeState("old-live").state).toBe("ok");
		expect(readWorktreeState("fresh-gone").state).toBe("ok");
	});

	it("invokes AbandonDeps.cleanupWorktree only on successful abandon and contains errors", () => {
		const run: SubagentRun = {
			id: "run-aband",
			task: "work",
			status: "running",
			model: "m",
			thinkingLevel: "low",
			startedAt: "2026-01-01T00:00:00.000Z",
			interruptedAt: "2026-01-01T00:05:00.000Z",
		};
		writeWorktreeState(makeRecord({ runId: run.id, worktreePath: "/wt/aband", sharedLinks: [".venv"] }));
		const { deps: cleanupDeps, calls } = makeDeps({ hasUncommittedChanges: vi.fn(() => true) });
		const cleanupSpy = vi.fn((id: string) => {
			cleanupRecordedWorktree(id, cleanupDeps as WorktreeCleanupDeps);
		});

		const baseAbandon: AbandonDeps = {
			getRun: (id) => (id === run.id ? run : undefined),
			writeRun: vi.fn(),
			markAgentStopped: vi.fn(),
			retireRegistry: vi.fn(),
			pruneSession: vi.fn(),
			cleanupWorktree: cleanupSpy,
		};

		// Non-interrupted / absent run does NOT trigger cleanupWorktree.
		expect(abandonInterruptedRun("absent-id", baseAbandon)).toBe(false);
		expect(cleanupSpy).not.toHaveBeenCalled();

		// Interrupted run triggers cleanup: unlink -> commit -> remove -> prune -> clear record.
		expect(abandonInterruptedRun(run.id, baseAbandon)).toBe(true);
		expect(cleanupSpy).toHaveBeenCalledWith(run.id);
		expect(calls).toEqual([
			"unlink:/wt/aband:.venv",
			"commit:/wt/aband",
			"remove:/repo/host:/wt/aband",
			"prune:/repo/host",
		]);
		expect(readWorktreeState(run.id).state).toBe("absent");

		// A throwing cleanupWorktree never breaks abandon.
		expect(
			abandonInterruptedRun(run.id, {
				...baseAbandon,
				cleanupWorktree: () => {
					throw new Error("boom");
				},
			}),
		).toBe(true);
	});
});

describe("scratch-root & scratch-spawn worktree parent helpers (#684)", () => {
	let scratchRoot: string;

	beforeEach(() => {
		const repoTmp = path.join(process.cwd(), ".tmp");
		fs.mkdirSync(repoTmp, { recursive: true, mode: 0o700 });
		scratchRoot = path.join(repoTmp, `wt-parent-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		__setScratchRoot(scratchRoot);
	});

	afterEach(() => {
		fs.rmSync(scratchRoot, { recursive: true, force: true });
	});

	it("creates <root>/worktrees at 0700 without pre-creating <runId> and honors __setScratchRoot", () => {
		const bad = worktreeDirPath(scratchRoot, "../escape");
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.code).toBe("bad-run-id");

		const badSpawn = prepareWorktreeParent("a/b");
		expect(badSpawn.ok).toBe(false);
		expect(fs.existsSync(scratchRoot)).toBe(false);

		const prepared = prepareWorktreeParent("run-42");
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.worktreesDir).toBe(path.join(scratchRoot, WORKTREES_DIR));
		expect(prepared.worktreePath).toBe(path.join(scratchRoot, WORKTREES_DIR, "run-42"));
		expect(fs.statSync(prepared.worktreesDir).mode & 0o777).toBe(0o700);
		// Leaf <runId> MUST NOT be pre-created so `git worktree add` owns it.
		expect(fs.existsSync(prepared.worktreePath)).toBe(false);

		// Direct ensureWorktreeParent is idempotent on the already-created parent.
		expect(ensureWorktreeParent(scratchRoot).ok).toBe(true);
	});
});
