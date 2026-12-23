/**
 * GATE A — real-tool integration tests (sprint-end agreement 2026-08-05).
 *
 * The git unit tests (git.test.ts) mock node:child_process and can therefore
 * only verify the SHAPE of the calls — they cannot see the truth of the
 * filesystem. The review of PR #50 caught two criticals (C1: `git diff
 * base...HEAD` is empty for uncommitted work; C2: concurrent branch-mode
 * spawns corrupt each other) that mocked tests encoded as the expectation.
 *
 * These tests run REAL git against scratch repos in the OS temp dir and pin
 * the behaviors the background gitMode=branch lifecycle depends on. They are
 * skipped when git/subprocess tests are unavailable (canRunSubprocessTests),
 * and run in CI (ubuntu has git) and the worktree smoke test.
 *
 * The conventions:
 *   - File: *-real.test.ts
 *   - Guard: canRunSubprocessTests() → describe.skip
 *   - Scratch state lives in mkdtemp dirs, cleaned in afterAll
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { createTempGitRepo, gitRun as run } from "./fixtures/temp-git-repo";

import {
	getCurrentBranch,
	getHeadState,
	restoreHead,
	hasUncommittedChanges,
	createWorkBranch,
	captureDiff,
	switchToBranch,
	deleteBranch,
	commitAll,
	mergeWorkBranch,
	captureWorkingDiff,
} from "../git";

/** Gate A guard: skip when real git is unavailable (CI has it; minimal envs may not). */
function gitAvailable(): boolean {
	try {
		execFileSync("git", ["--version"], { encoding: "utf-8" });
		return true;
	} catch {
		return false;
	}
}

const GIT_OK = gitAvailable();

describe("git.ts real-git behavior (Gate A)", () => {
	const scratchDirs: string[] = [];
	let repo: string;

	beforeAll(async () => {
		if (!GIT_OK) return;
		repo = await createTempGitRepo("brl-gate-a-");
		scratchDirs.push(repo);
	});

	afterAll(async () => {
		for (const dir of scratchDirs) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	describe.skipIf(!GIT_OK)("C1 regression — uncommitted work", () => {
		it("captureDiff(base...HEAD) is EMPTY for uncommitted changes (the C1 trap)", async () => {
			// The reviewer's empirical finding: agents never commit, so
			// base...HEAD sees nothing. This is the behavior the background
			// lifecycle must compensate for (commitAll before capture).
			const branch = createWorkBranch(repo, "main");
			expect(branch.ok).toBe(true);
			const workBranch = branch.ok ? branch.branch : "";
			await writeFile(join(repo, "agent.txt"), "agent work\n");
			run(repo, ["add", "agent.txt"]);

			const diff = captureDiff(repo, "main");
			expect(diff.ok).toBe(true);
			expect(diff.ok ? diff.diff : "").toBe("");

			// Cleanup: back to main, delete branch, and remove the staged
			// agent.txt residue (it was added to the index) so later tests
			// start from a clean tree.
			switchToBranch(repo, "main");
			deleteBranch(repo, workBranch);
			await rm(join(repo, "agent.txt"), { force: true });
			run(repo, ["reset", "-q"]);
		});

		it("checkout carries uncommitted edits into the base working tree (C1 leak)", async () => {
			const branch = createWorkBranch(repo, "main");
			expect(branch.ok).toBe(true);
			const workBranch = branch.ok ? branch.branch : "";
			await writeFile(join(repo, "agent.txt"), "agent edit\n");

			// The naive switch: dirty edits ride along onto main.
			switchToBranch(repo, "main");
			// Assert the switch actually landed — otherwise this test would
			// pass for the wrong reason (a no-op switch regression).
			expect(getCurrentBranch(repo)).toBe("main");
			const leaked = await import("node:fs/promises").then(fs =>
				fs.readFile(join(repo, "agent.txt"), "utf-8").catch(() => "MISSING")
			);
			expect(leaked).toBe("agent edit\n"); // the leak C1 warned about
			await rm(join(repo, "agent.txt"), { force: true });
			deleteBranch(repo, workBranch);
		});

		it("commitAll makes the diff real and the switch clean (the C1 fix)", async () => {
			const branch = createWorkBranch(repo, "main");
			expect(branch.ok).toBe(true);
			const workBranch = branch.ok ? branch.branch : "";
			await writeFile(join(repo, "agent.txt"), "agent work\n");

			const commit = commitAll(repo, "brl-subagent work");
			expect(commit.ok).toBe(true);

			const diff = captureDiff(repo, "main");
			expect(diff.ok).toBe(true);
			expect(diff.ok ? diff.diff : "").toContain("agent.txt");

			// After commit, the tree is clean — switch is safe, no leak.
			switchToBranch(repo, "main");
			const after = await import("node:fs/promises").then(fs =>
				fs.readFile(join(repo, "agent.txt"), "utf-8").catch(() => "MISSING")
			);
			expect(after).toBe("MISSING"); // work stayed on the branch
			deleteBranch(repo, workBranch);
		});

		it("captureWorkingDiff sees unstaged + staged changes", async () => {
			await writeFile(join(repo, "u.txt"), "unstaged\n");
			await writeFile(join(repo, "s.txt"), "staged\n");
			run(repo, ["add", "s.txt"]);

			const diff = captureWorkingDiff(repo);
			expect(diff).toBeDefined();
			expect(diff).toContain("u.txt");
			expect(diff).toContain("s.txt");

			await rm(join(repo, "u.txt"), { force: true });
			await rm(join(repo, "s.txt"), { force: true });
			// With the index preserved, `git checkout -- .` would RESURRECT
			// s.txt from the index (it was staged) — reset, not checkout, is
			// the correct restore: it unstages the now-removed s.txt entry.
			run(repo, ["reset", "-q"]);
		});

		it("hasUncommittedChanges: false on a clean tree, true after a write", async () => {
			expect(hasUncommittedChanges(repo)).toBe(false);

			await writeFile(join(repo, "dirty.txt"), "dirty\n");
			expect(hasUncommittedChanges(repo)).toBe(true);

			await rm(join(repo, "dirty.txt"), { force: true });
			expect(hasUncommittedChanges(repo)).toBe(false);
		});

		it("mergeWorkBranch merges a committed work branch into main", async () => {
			const b1 = createWorkBranch(repo, "main");
			expect(b1.ok).toBe(true);
			const branch = b1.ok ? b1.branch : "";

			await writeFile(join(repo, "merged.txt"), "from work branch\n");
			run(repo, ["add", "merged.txt"]);
			run(repo, ["commit", "-q", "-m", "work on branch"]);

			switchToBranch(repo, "main");
			const merge = mergeWorkBranch(repo, branch);
			expect(merge.ok).toBe(true);

			// The committed file now exists on main (merged in).
			const merged = await import("node:fs/promises").then(fs =>
				fs.readFile(join(repo, "merged.txt"), "utf-8").catch(() => "MISSING")
			);
			expect(merged).toBe("from work branch\n");

			deleteBranch(repo, branch);
			// merged.txt is now part of main's history — tree is clean.
			expect(hasUncommittedChanges(repo)).toBe(false);
		});
	});

	describe.skipIf(!GIT_OK)("C2 regression — branch lifecycle", () => {
		it("deleteBranch fails when the branch is checked out (the stranding mechanism)", async () => {
			const branch = createWorkBranch(repo, "main");
			expect(branch.ok).toBe(true);
			const workBranch = branch.ok ? branch.branch : "";

			// Still checked out → delete must fail (the reviewer's C2 end state).
			const del = deleteBranch(repo, workBranch);
			expect(del.ok).toBe(false);
			// stderr is CAPTURED (not inherited), so the git diagnostic must
			// survive in the returned error — a real failure stays diagnosable
			// from the value instead of leaking to the test runner's stderr.
			expect(del.ok ? "" : del.error).toContain("cannot delete branch");

			switchToBranch(repo, "main");
			const del2 = deleteBranch(repo, workBranch);
			expect(del2.ok).toBe(true);
		});

		it("a second branch created while the first is live inherits it (C2 setup)", async () => {
			const b1 = createWorkBranch(repo, "main");
			expect(b1.ok).toBe(true);
			const branch1 = b1.ok ? b1.branch : "";
			await writeFile(join(repo, "live.txt"), "from branch1\n");
			// COMMIT live.txt on branch1 — an untracked file would ride along
			// ANY checkout (even from a buggy base), so only a committed file
			// can prove branch2 was created from branch1's history, not main.
			run(repo, ["add", "live.txt"]);
			run(repo, ["commit", "-q", "-m", "live file on branch1"]);

			// Concurrent spawn B: getCurrentBranch reads branch1, not main.
			const current = getCurrentBranch(repo);
			expect(current).toBe(branch1);

			// B branches FROM A — inheriting A's committed work (C2 bug).
			const b2 = createWorkBranch(repo, current);
			expect(b2.ok).toBe(true);
			const branch2 = b2.ok ? b2.branch : "";
			const inherited = await import("node:fs/promises").then(fs =>
				fs.readFile(join(repo, "live.txt"), "utf-8").catch(() => "MISSING")
			);
			expect(inherited).toBe("from branch1\n");

			// Cleanup: switch to branch1, delete branch2, then main, delete branch1.
			// The committed live.txt disappears from the tree when switching to
			// main — that is expected, no rm needed.
			switchToBranch(repo, branch1);
			deleteBranch(repo, branch2);
			switchToBranch(repo, "main");
			deleteBranch(repo, branch1);
			// DO verify the repo is back on main and clean.
			expect(getCurrentBranch(repo)).toBe("main");
			expect(hasUncommittedChanges(repo)).toBe(false);
		});

		it("sequential lifecycle is clean: branch → commit → switch → delete", async () => {
			const b1 = createWorkBranch(repo, "main");
			expect(b1.ok).toBe(true);
			const branch1 = b1.ok ? b1.branch : "";
			await writeFile(join(repo, "seq.txt"), "seq\n");
			commitAll(repo, "seq work");
			switchToBranch(repo, "main");
			expect(deleteBranch(repo, branch1).ok).toBe(true);

			// Second sequential spawn reads main fresh.
			const b2 = createWorkBranch(repo, "main");
			expect(b2.ok).toBe(true);
			const branch2 = b2.ok ? b2.branch : "";
			expect(getCurrentBranch(repo)).toBe(branch2);
			switchToBranch(repo, "main");
			deleteBranch(repo, branch2);
			await rm(join(repo, "seq.txt"), { force: true });
		});
	});

	// #302: a spawn from a DETACHED HEAD used to capture "HEAD" as the original
	// branch, so teardown ran `git checkout HEAD` (a no-op that stays on the
	// work branch) and `git branch -D` then failed — leaking the branch and
	// leaving the tree moved. HeadState captures the sha + attached-ness so
	// teardown can re-detach instead.
	describe.skipIf(!GIT_OK)("#302 detached-HEAD teardown", () => {
		it("getHeadState reports the branch + sha when attached", () => {
			switchToBranch(repo, "main");
			const state = getHeadState(repo);
			expect(state.detached).toBe(false);
			expect(state.branch).toBe("main");
			expect(state.sha).toBe(run(repo, ["rev-parse", "HEAD"]));
		});

		it("getHeadState reports the sha + detached on a detached HEAD", () => {
			const head = run(repo, ["rev-parse", "HEAD"]);
			run(repo, ["checkout", "-q", "--detach", head]);

			const state = getHeadState(repo);
			expect(state.detached).toBe(true);
			expect(state.sha).toBe(head);
			// The label getCurrentBranch WOULD have captured — the pre-fix bug.
			expect(state.branch).toBe("HEAD");
			expect(getCurrentBranch(repo)).toBe("HEAD");

			switchToBranch(repo, "main");
		});

		it("restoreHead re-detaches at the captured sha and the work branch then deletes", () => {
			const start = run(repo, ["rev-parse", "HEAD"]);
			run(repo, ["checkout", "-q", "--detach", start]);
			const state = getHeadState(repo);

			// The work branch is created from the detached start.
			const created = createWorkBranch(repo, state.sha);
			expect(created.ok).toBe(true);
			const workBranch = created.ok ? created.branch : "";
			expect(getCurrentBranch(repo)).toBe(workBranch);

			// PRE-FIX teardown: `checkout HEAD` is a no-op that stays on the work
			// branch, so the delete fails — the stranding mechanism.
			expect(switchToBranch(repo, "HEAD").ok).toBe(true);
			expect(getCurrentBranch(repo)).toBe(workBranch);
			expect(deleteBranch(repo, workBranch).ok).toBe(false);

			// FIXED teardown: re-detach at the captured sha, then delete succeeds.
			expect(restoreHead(repo, state).ok).toBe(true);
			const restored = getHeadState(repo);
			expect(restored.detached).toBe(true);
			expect(restored.sha).toBe(start);
			expect(deleteBranch(repo, workBranch).ok).toBe(true);
			expect(run(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");

			switchToBranch(repo, "main");
		});

		// #308: the detached auto-approve path must not silently lose the merged
		// commit. Teardown re-detaches at the captured sha, the auto-approve merge
		// fast-forwards that DETACHED HEAD, and deleting the work branch would then
		// leave the commit reachable only from the detached HEAD. The fix keeps the
		// branch as the durable ref, so a later checkout still finds the work.
		it("#308 detached auto-approve preserves the merged commit via the work branch", async () => {
			const start = run(repo, ["rev-parse", "HEAD"]);
			run(repo, ["checkout", "-q", "--detach", start]);
			const state = getHeadState(repo);

			const created = createWorkBranch(repo, state.sha);
			expect(created.ok).toBe(true);
			const workBranch = created.ok ? created.branch : "";

			// The agent commits its work onto the work branch.
			await writeFile(join(repo, "detached-approve.txt"), "from detached auto-approve\n");
			run(repo, ["add", "detached-approve.txt"]);
			run(repo, ["commit", "-q", "-m", "agent work"]);
			const workTip = run(repo, ["rev-parse", "HEAD"]);

			// Teardown: re-detach at the captured sha, then auto-approve merges.
			expect(restoreHead(repo, state).ok).toBe(true);
			expect(mergeWorkBranch(repo, workBranch).ok).toBe(true);
			const merged = run(repo, ["rev-parse", "HEAD"]);
			expect(merged).toBe(workTip);

			// FIXED: the branch survives teardown, so the merge result stays
			// reachable after switching away from the detached HEAD.
			switchToBranch(repo, "main");
			expect(run(repo, ["rev-parse", workBranch])).toBe(workTip);
			expect(run(repo, ["branch", "--contains", merged])).toContain(workBranch);
			// The pre-fix delete left this commit unreachable; fsck would list it.
			expect(run(repo, ["fsck", "--no-reflogs", "--unreachable"])).not.toContain(merged);

			// Clean up the preserved branch so later tests see a clean base.
			expect(deleteBranch(repo, workBranch).ok).toBe(true);
		});
	});

	describe.skipIf(!GIT_OK)("#691 runtime artifact filter (real git)", () => {
		it("omits untracked runtime logs/state while preserving tracked .pi/, user .pi/, and sibling prefixes", async () => {
			const r = await createTempGitRepo("brl-691-filter-");
			scratchDirs.push(r);

			await mkdir(join(r, ".pi", "subagent-logs"), { recursive: true });
			await writeFile(join(r, ".pi", "subagent-logs", "keep.txt"), "tracked v1\n");
			run(r, ["add", ".pi/subagent-logs/keep.txt"]);
			run(r, ["commit", "-q", "-m", "track keep.txt"]);

			// Only untracked runtime artifacts -> clean for all three primitives.
			await mkdir(join(r, ".pi", "worktree-state"), { recursive: true });
			await writeFile(join(r, ".pi", "subagent-logs", "brl-subagent.log"), "runtime log\n");
			await writeFile(join(r, ".pi", "worktree-state", "x.json"), "{}\n");
			expect(hasUncommittedChanges(r)).toBe(false);
			expect(captureWorkingDiff(r)).toBeUndefined();
			expect(commitAll(r, "nothing to commit").ok).toBe(false);

			// Modify tracked .pi/subagent-logs/keep.txt + add user/sibling untracked files.
			await writeFile(join(r, ".pi", "subagent-logs", "keep.txt"), "tracked v2\n");
			await writeFile(join(r, ".pi", "notes.txt"), "user note\n");
			await mkdir(join(r, ".pi", "subagent-logs2"), { recursive: true });
			await writeFile(join(r, ".pi", "subagent-logs2", "foo"), "sibling 1\n");
			await mkdir(join(r, ".pi", "subagents-extra"), { recursive: true });
			await writeFile(join(r, ".pi", "subagents-extra", "bar"), "sibling 2\n");

			expect(hasUncommittedChanges(r)).toBe(true);
			const diff = captureWorkingDiff(r) ?? "";
			for (const expected of [".pi/subagent-logs/keep.txt", ".pi/notes.txt", ".pi/subagent-logs2/foo", ".pi/subagents-extra/bar"]) {
				expect(diff).toContain(expected);
			}
			expect(diff).not.toContain("brl-subagent.log");
			expect(diff).not.toContain("worktree-state/x.json");

			const committed = commitAll(r, "preserve user pi files");
			expect(committed.ok).toBe(true);
			const files = run(r, ["show", "--name-only", "--format=", "HEAD"]).split("\n").sort();
			expect(files).toEqual([
				".pi/notes.txt",
				".pi/subagent-logs/keep.txt",
				".pi/subagent-logs2/foo",
				".pi/subagents-extra/bar",
			]);
			expect(hasUncommittedChanges(r)).toBe(false);
		});

		it("handles literal special filenames and whole-tree semantics from a subdirectory cwd", async () => {
			const r = await createTempGitRepo("brl-691-subdir-");
			scratchDirs.push(r);
			const sub = join(r, "packages", "nested");
			await mkdir(sub, { recursive: true });
			await mkdir(join(r, ".pi", "subagent-logs"), { recursive: true });

			await writeFile(join(r, "base.txt"), "root edited\n");
			await writeFile(join(r, ":weird"), "colon\n");
			await writeFile(join(r, "star*file.txt"), "star\n");
			await writeFile(join(r, "[bracket].txt"), "bracket\n");
			await writeFile(join(r, ".pi", "subagent-logs", "brl-subagent.log"), "ignore me\n");

			const diff = captureWorkingDiff(sub) ?? "";
			for (const name of ["base.txt", ":weird", "star*file.txt", "[bracket].txt"]) {
				expect(diff).toContain(name);
			}
			expect(diff).not.toContain("brl-subagent.log");
			expect(run(r, ["diff", "--cached"])).toBe("");

			const committed = commitAll(sub, "commit from subdir");
			expect(committed.ok).toBe(true);
			const files = run(r, ["show", "--name-only", "--format=", "HEAD"]).split("\n").sort();
			expect(files).toEqual([":weird", "[bracket].txt", "base.txt", "star*file.txt"]);
		});
	});
});
