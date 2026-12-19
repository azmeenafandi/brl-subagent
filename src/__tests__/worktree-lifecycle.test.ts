/**
 * Unit 2 tests for managed git worktree lifecycle (`gitMode: "worktree"`, Issue #684).
 *
 * Covers the full policy matrix against real temporary git repos, settle-only
 * `worktreeMergeLocks` serialization, `reanchorOutputFile` containment,
 * `attachExistingWorktree` atomic handoff, `retireSupersededWorktree`,
 * preflight non-git/unborn-HEAD handling, unsupported mode rejections,
 * `state.ts` session restore, and retry param restoration.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listWorktrees } from "../git";
import { resolveRetryParams } from "../history";
import { createLogger } from "../logging";
import { resolveSubagentParams, snapshotOriginalParams } from "../params";
import {
	invalidWorktreePolicyRejection,
	rejectWorktreeInUnsupportedMode,
	validateWorktreePreflight,
} from "../prelude";
import { currentProcessOwner } from "../recovery";
import { createSessionState } from "../state";
import { CUSTOM_ENTRY_TYPES, isSubagentStateShape, type SubagentRun } from "../types";
import {
	__testResetWorktreeMergeLocks,
	attachExistingWorktree,
	formatWorktreeTeardownSummary,
	prepareWorktreeRun,
	reanchorOutputFile,
	retireSupersededWorktree,
	settleWorktreeRun,
	settleWorktreeRunSync,
} from "../worktree-lifecycle";
import { readWorktreeState, type WorktreeRecord } from "../worktree-state";
import { createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const env = createTempEnv("brl-wt-lifecycle");
const log = createLogger("test-wt");
const tempRepos: string[] = [];

async function makeRepo(prefix = "brl-wt-repo-"): Promise<string> {
	const repo = await createTempGitRepo(prefix);
	tempRepos.push(repo);
	return repo;
}

beforeEach(() => {
	env.setUp();
});

afterEach(() => {
	__testResetWorktreeMergeLocks();
	while (tempRepos.length > 0) {
		const dir = tempRepos.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
	env.tearDown();
});

describe("worktree-lifecycle: policy matrix & real-git isolation", () => {
	it("keep-branch commits edits, removes worktree dir, keeps branch, and leaves dirty host untouched", async () => {
		const repo = await makeRepo();
		fs.writeFileSync(path.join(repo, "host-dirty.txt"), "host uncommitted\n");

		const handle = prepareWorktreeRun({
			runId: "run-keep-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			worktreePolicy: "keep-branch",
			owner: currentProcessOwner(),
			log,
		});

		expect(fs.existsSync(handle.worktreePath)).toBe(true);
		expect(readWorktreeState("run-keep-1").state).toBe("ok");
		fs.writeFileSync(path.join(handle.effectiveCwd, "feature.txt"), "from worktree\n");

		const res = await settleWorktreeRun(handle, { policy: "keep-branch", log });
		expect(res.worktreeOutcome).toBe("kept-branch");
		expect(res.gitBranch).toBe(handle.workBranch);
		expect(res.gitDiff).toContain("from worktree");
		expect(fs.existsSync(handle.worktreePath)).toBe(false);
		expect(readWorktreeState("run-keep-1").state).toBe("absent");
		expect(gitRun(repo, ["branch", "--list", handle.workBranch])).toContain(handle.workBranch);
		expect(fs.readFileSync(path.join(repo, "host-dirty.txt"), "utf8")).toBe("host uncommitted\n");
		expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);
		expect(listWorktrees(repo)).toHaveLength(1);

		// Idempotency: second settle is a no-op returning cached result.
		const again = await settleWorktreeRun(handle, { policy: "diff-and-discard", log });
		expect(again).toEqual(res);
	});

	it("diff-and-discard captures diff, removes worktree dir, and deletes branch", async () => {
		const repo = await makeRepo();
		const handle = prepareWorktreeRun({
			runId: "run-discard-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "diff-and-discard",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(handle.effectiveCwd, "scratch.txt"), "discard me\n");

		const res = await settleWorktreeRun(handle, { policy: "diff-and-discard", log });
		expect(res.worktreeOutcome).toBe("discarded");
		expect(res.discarded).toBe(true);
		expect(res.gitDiff).toContain("discard me");
		expect(fs.existsSync(handle.worktreePath)).toBe(false);
		expect(gitRun(repo, ["branch", "--list", handle.workBranch])).toBe("");
		expect(readWorktreeState("run-discard-1").state).toBe("absent");
	});

	it("empty diff deletes empty branch even under keep-branch or auto-merge", async () => {
		const repo = await makeRepo();
		const handle = prepareWorktreeRun({
			runId: "run-empty-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "keep-branch",
			owner: currentProcessOwner(),
			log,
		});

		const res = await settleWorktreeRun(handle, { policy: "keep-branch", log });
		expect(res.worktreeOutcome).toBe("discarded (no changes)");
		expect(res.discarded).toBe(true);
		expect(fs.existsSync(handle.worktreePath)).toBe(false);
		expect(gitRun(repo, ["branch", "--list", handle.workBranch])).toBe("");
	});

	it("auto-merge merges cleanly onto base branch and 3-way merges onto an advanced base branch", async () => {
		const repo = await makeRepo();
		const h1 = prepareWorktreeRun({
			runId: "run-merge-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		const h2 = prepareWorktreeRun({
			runId: "run-merge-2",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});

		fs.writeFileSync(path.join(h1.effectiveCwd, "a.txt"), "from task A\n");
		fs.writeFileSync(path.join(h2.effectiveCwd, "b.txt"), "from task B\n");

		// Settle both concurrently — worktreeMergeLocks serializes the two merges,
		// so h2 performs a 3-way merge onto the base branch advanced by h1.
		const [r1, r2] = await Promise.all([
			settleWorktreeRun(h1, { policy: "auto-merge", log }),
			settleWorktreeRun(h2, { policy: "auto-merge", log }),
		]);

		expect(r1.worktreeOutcome).toBe("merged");
		expect(r2.worktreeOutcome).toBe("merged");
		expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("from task A\n");
		expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("from task B\n");
		expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
		expect(listWorktrees(repo)).toHaveLength(1);
	});

	it("auto-merge falls back cleanly to kept-branch on dirty host, detached HEAD, moved branch, and conflict", async () => {
		// 1. Dirty host
		const dirtyRepo = await makeRepo("brl-wt-dirty-");
		const hDirty = prepareWorktreeRun({
			runId: "run-dirty-host",
			repoRoot: dirtyRepo,
			hostCwd: dirtyRepo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(hDirty.effectiveCwd, "w.txt"), "work\n");
		fs.writeFileSync(path.join(dirtyRepo, "dirty.txt"), "uncommitted\n");
		const rDirty = await settleWorktreeRun(hDirty, { policy: "auto-merge", log });
		expect(rDirty.worktreeOutcome).toContain("kept-branch (dirty host tree)");
		expect(gitRun(dirtyRepo, ["branch", "--list", hDirty.workBranch])).toContain(hDirty.workBranch);

		// 2. Detached HEAD at settle
		const detachedRepo = await makeRepo("brl-wt-detached-");
		const hDetached = prepareWorktreeRun({
			runId: "run-detached",
			repoRoot: detachedRepo,
			hostCwd: detachedRepo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(hDetached.effectiveCwd, "d.txt"), "detached work\n");
		gitRun(detachedRepo, ["checkout", "--detach", "HEAD"]);
		const rDetached = await settleWorktreeRun(hDetached, { policy: "auto-merge", log });
		expect(rDetached.worktreeOutcome).toContain("kept-branch (host HEAD is detached)");

		// 3. Host moved to different branch
		const movedRepo = await makeRepo("brl-wt-moved-");
		const hMoved = prepareWorktreeRun({
			runId: "run-moved",
			repoRoot: movedRepo,
			hostCwd: movedRepo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(hMoved.effectiveCwd, "m.txt"), "moved work\n");
		gitRun(movedRepo, ["checkout", "-b", "other-branch"]);
		const rMoved = await settleWorktreeRun(hMoved, { policy: "auto-merge", log });
		expect(rMoved.worktreeOutcome).toContain("kept-branch (host branch moved to other-branch)");

		// 4. Merge conflict -> git merge --abort leaves host clean, keeps branch
		const conflictRepo = await makeRepo("brl-wt-conflict-");
		const hConflict = prepareWorktreeRun({
			runId: "run-conflict",
			repoRoot: conflictRepo,
			hostCwd: conflictRepo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(hConflict.effectiveCwd, "README.md"), "worktree version\n");
		fs.writeFileSync(path.join(conflictRepo, "README.md"), "host conflicting version\n");
		gitRun(conflictRepo, ["add", "README.md"]);
		gitRun(conflictRepo, ["commit", "-m", "host edit"]);
		const rConflict = await settleWorktreeRun(hConflict, { policy: "auto-merge", log });
		expect(rConflict.worktreeOutcome).toBe("kept-branch (merge conflict)");
		expect(gitRun(conflictRepo, ["status", "--porcelain"])).toBe("");
		expect(fs.readFileSync(path.join(conflictRepo, "README.md"), "utf8")).toBe("host conflicting version\n");
		expect(gitRun(conflictRepo, ["branch", "--list", hConflict.workBranch])).toContain(hConflict.workBranch);
	});

	it("failed or aborted runs NEVER auto-merge", async () => {
		const repo = await makeRepo();
		const h = prepareWorktreeRun({
			runId: "run-fail-nomerge",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(h.effectiveCwd, "partial.txt"), "partial\n");

		const res = await settleWorktreeRun(h, { policy: "auto-merge", failed: true, log });
		expect(res.worktreeOutcome).toBe("kept-branch");
		expect(fs.existsSync(path.join(repo, "partial.txt"))).toBe(false);
		expect(gitRun(repo, ["branch", "--list", h.workBranch])).toContain(h.workBranch);
	});

	it("fails closed if unlinkSharedLinks throws (never calls commitAll or removeWorktree)", async () => {
		const commitAll = vi.fn();
		const removeWorktree = vi.fn();
		const clearWorktreeState = vi.fn();
		const handle = {
			runId: "run-unlink-fail",
			repoRoot: "/repo",
			worktreePath: "/wt/run-unlink-fail",
			effectiveCwd: "/wt/run-unlink-fail",
			relativeCwd: "",
			workBranch: "brl-subagent-11111111",
			base: { sha: "abc", branch: "main", detached: false },
			sharedLinks: ["node_modules"],
			settled: false,
		};

		const res = await settleWorktreeRun(
			handle,
			{ policy: "keep-branch", log },
			{
				pathExists: () => true,
				unlinkSharedLinks: () => {
					throw new Error("EACCES: cannot unlink");
				},
				commitAll,
				removeWorktree,
				clearWorktreeState,
			},
		);

		expect(res.worktreeOutcome).toContain("cleanup-failed");
		expect(commitAll).not.toHaveBeenCalled();
		expect(removeWorktree).not.toHaveBeenCalled();
		expect(clearWorktreeState).not.toHaveBeenCalled();
	});

	it("serializes concurrent auto-merge calls on the same repoRoot behind worktreeMergeLocks", async () => {
		let inCritical = 0;
		let maxConcurrent = 0;
		const order: string[] = [];

		const makeHandle = (runId: string) => ({
			runId,
			repoRoot: "/same-repo",
			worktreePath: `/wt/${runId}`,
			effectiveCwd: `/wt/${runId}`,
			relativeCwd: "",
			workBranch: `brl-subagent-${runId}`,
			base: { sha: "base", branch: "main", detached: false },
			sharedLinks: [],
			settled: false,
		});

		const makeDeps = (label: string) => ({
			pathExists: () => true,
			unlinkSharedLinks: () => {},
			hasUncommittedChanges: () => false,
			commitAll: () => ({ ok: true as const, sha: "new" }),
			captureDiff: () => ({ ok: true as const, diff: `diff ${label}` }),
			captureWorkingDiff: () => undefined,
			removeWorktree: () => {
				inCritical++;
				maxConcurrent = Math.max(maxConcurrent, inCritical);
				order.push(`enter:${label}`);
				return { ok: true as const };
			},
			pruneWorktrees: () => ({ ok: true as const }),
			getHeadState: () => ({ sha: "base", branch: "main", detached: false }),
			mergeBranchIntoRepo: () => ({ ok: true as const }),
			deleteBranch: () => {
				order.push(`exit:${label}`);
				inCritical--;
				return { ok: true as const };
			},
			clearWorktreeState: () => {},
		});

		const [r1, r2] = await Promise.all([
			settleWorktreeRun(makeHandle("1"), { policy: "auto-merge" }, makeDeps("1")),
			settleWorktreeRun(makeHandle("2"), { policy: "auto-merge" }, makeDeps("2")),
		]);
		expect(r1.worktreeOutcome).toBe("merged");
		expect(r2.worktreeOutcome).toBe("merged");
		expect(maxConcurrent).toBe(1);
		expect(order).toEqual(["enter:1", "exit:1", "enter:2", "exit:2"]);
	});
});

describe("worktree-lifecycle: reanchorOutputFile, attachExistingWorktree, retireSupersededWorktree", () => {
	it("reanchorOutputFile maps host outputFile inside worktree and rejects escaping paths", () => {
		expect(reanchorOutputFile("/host/repo", undefined, "/wt/run1")).toBeUndefined();
		expect(reanchorOutputFile("/host/repo", "/host/repo/reports/out.md", "/wt/run1")).toBe(
			path.resolve("/wt/run1", "reports/out.md"),
		);
		expect(() => reanchorOutputFile("/host/repo", "/outside/evil.md", "/wt/run1")).toThrow();
	});

	it("attachExistingWorktree hands off record atomically preserving worktreePath and policy", async () => {
		const repo = await makeRepo();
		const h1 = prepareWorktreeRun({
			runId: "attempt-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(h1.effectiveCwd, "retry-work.txt"), "from attempt 1\n");

		// Attempt 1 transport drop retains dir and record.
		const retained = await settleWorktreeRun(h1, {
			policy: "auto-merge",
			failed: true,
			retainForTransportRetry: true,
			log,
		});
		expect(retained.reusedForRetry).toBe(true);
		expect(retained.worktreeOutcome).toBe("retained-for-retry");
		expect(fs.existsSync(h1.worktreePath)).toBe(true);

		const oldRead = readWorktreeState("attempt-1");
		expect(oldRead.state).toBe("ok");
		const oldRecord = (oldRead as { state: "ok"; record: WorktreeRecord }).record;

		const h2 = attachExistingWorktree(oldRecord, "attempt-2", currentProcessOwner());
		expect(h2.worktreePath).toBe(h1.worktreePath);
		expect(h2.workBranch).toBe(h1.workBranch);
		expect(h2.worktreePolicy).toBe("auto-merge");
		expect(readWorktreeState("attempt-1").state).toBe("absent");
		expect(readWorktreeState("attempt-2").state).toBe("ok");

		// Attempt 2 settles and cleans up.
		const settled = await settleWorktreeRun(h2, { policy: "auto-merge", log });
		expect(settled.worktreeOutcome).toBe("merged");
		expect(fs.existsSync(h1.worktreePath)).toBe(false);
		expect(fs.readFileSync(path.join(repo, "retry-work.txt"), "utf8")).toBe("from attempt 1\n");
	});

	it("retireSupersededWorktree commits dirty edits and removes worktree while preserving branch", async () => {
		const repo = await makeRepo();
		const h = prepareWorktreeRun({
			runId: "interrupted-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			worktreePolicy: "keep-branch",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(h.effectiveCwd, "wip.txt"), "uncommitted wip\n");

		const res = retireSupersededWorktree("interrupted-1", undefined, log);
		expect(res.status).toBe("cleaned");
		if (res.status === "cleaned") {
			expect(res.committed).toBe(true);
			expect(res.removed).toBe(true);
		}
		expect(fs.existsSync(h.worktreePath)).toBe(false);
		expect(readWorktreeState("interrupted-1").state).toBe("absent");
		expect(gitRun(repo, ["branch", "--list", h.workBranch])).toContain(h.workBranch);
	});

	it("settleWorktreeRunSync degrades auto-merge to keep-branch and formats teardown summary", async () => {
		const repo = await makeRepo();
		const h = prepareWorktreeRun({
			runId: "sync-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "auto-merge",
			owner: currentProcessOwner(),
			log,
		});
		fs.writeFileSync(path.join(h.effectiveCwd, "sync.txt"), "sync edit\n");

		const res = settleWorktreeRunSync(h, { policy: "auto-merge", aborted: true, log });
		expect(res.worktreeOutcome).toBe("kept-branch");
		expect(formatWorktreeTeardownSummary(res)).toContain("outcome: kept-branch");
		expect(formatWorktreeTeardownSummary(res)).toContain(h.workBranch);
	});
});

describe("prelude, params, state restore & retry snapshot for gitMode: 'worktree'", () => {
	it("validateWorktreePreflight fails closed for explicit non-git/unborn-HEAD and falls back for global default", () => {
		const nonGitDeps = {
			getRepoRoot: () => undefined,
			getHeadBranch: () => ({ branch: undefined, unborn: true }),
		};
		const explicitNonGit = validateWorktreePreflight("/non-git", true, log, nonGitDeps);
		expect(explicitNonGit.ok).toBe(false);
		const globalNonGit = validateWorktreePreflight("/non-git", false, log, nonGitDeps);
		expect(globalNonGit).toEqual({ ok: true, effectiveGitMode: "none" });

		const unbornDeps = {
			getRepoRoot: () => "/empty-repo",
			getHeadBranch: () => ({ branch: "main", unborn: true }),
		};
		const explicitUnborn = validateWorktreePreflight("/empty-repo", true, log, unbornDeps);
		expect(explicitUnborn.ok).toBe(false);
		const globalUnborn = validateWorktreePreflight("/empty-repo", false, log, unbornDeps);
		expect(globalUnborn).toEqual({ ok: true, effectiveGitMode: "none" });

		const validDeps = {
			getRepoRoot: () => "/valid-repo",
			getHeadBranch: () => ({ branch: "main", unborn: false }),
		};
		expect(validateWorktreePreflight("/valid-repo", true, log, validDeps)).toEqual({
			ok: true,
			effectiveGitMode: "worktree",
			repoRoot: "/valid-repo",
		});
	});

	it("rejects worktree mode in chain/graph/parallel/background-fan-out and validates worktreePolicy", () => {
		for (const mode of ["chain", "graph", "parallel", "background-fan-out"] as const) {
			expect(rejectWorktreeInUnsupportedMode(mode, "worktree")?.isError).toBe(true);
			expect(rejectWorktreeInUnsupportedMode(mode, "none")).toBeUndefined();
		}
		expect(invalidWorktreePolicyRejection(undefined)).toBeUndefined();
		expect(invalidWorktreePolicyRejection("keep-branch")).toBeUndefined();
		expect(invalidWorktreePolicyRejection("diff-and-discard")).toBeUndefined();
		expect(invalidWorktreePolicyRejection("auto-merge")).toBeUndefined();
		expect(invalidWorktreePolicyRejection("")?.isError).toBe(true);
		expect(invalidWorktreePolicyRejection("bogus", 'Task 1 ("a")')?.isError).toBe(true);
	});

	it("state.ts preserves persisted gitMode: 'worktree' across session restore", () => {
		expect(isSubagentStateShape({ gitMode: "worktree" })).toBe(true);
		expect(isSubagentStateShape({ gitMode: "invalid" })).toBe(false);

		const state = createSessionState(log);
		const restored = state.restoreFromSession({
			sessionManager: {
				getEntries: () => [{ type: "custom", customType: CUSTOM_ENTRY_TYPES.state, data: { gitMode: "worktree" } }],
			},
		} as never);
		expect(restored).toBe(true);
		expect(state.config.gitMode).toBe("worktree");
	});

	it("resolveSubagentParams confines preset?.name quirk to branch/none and retry restores worktreePolicy", () => {
		const state = createSessionState(log);
		state.builtinPresets = [{ name: "worktree" }];
		const ctx = { cwd: env.testCwd } as never;

		const viaPreset = resolveSubagentParams({ task: "t", preset: "worktree" }, state, ctx, log);
		expect(viaPreset.resolvedGitMode).toBe("none");
		expect(viaPreset.gitModeExplicit).toBe(false);

		const explicit = resolveSubagentParams(
			{ task: "t", gitMode: "worktree", worktreePolicy: "diff-and-discard" },
			state,
			ctx,
			log,
		);
		expect(explicit.resolvedGitMode).toBe("worktree");
		expect(explicit.gitModeExplicit).toBe(true);
		expect(explicit.resolvedWorktreePolicy).toBe("diff-and-discard");

		state.config.gitMode = "worktree";
		const fromConfig = resolveSubagentParams({ task: "t" }, state, ctx, log);
		expect(fromConfig.resolvedGitMode).toBe("worktree");
		expect(fromConfig.gitModeExplicit).toBe(false);

		const snap = snapshotOriginalParams({ gitMode: "worktree", worktreePolicy: "auto-merge" });
		const retried = resolveRetryParams(
			{},
			{
				id: "r1",
				task: "t",
				status: "failed",
				model: "m",
				thinkingLevel: "low",
				startedAt: new Date().toISOString(),
				originalParams: snap,
			} as SubagentRun,
		);
		expect(retried.gitMode).toBe("worktree");
		expect(retried.worktreePolicy).toBe("auto-merge");
	});
});
