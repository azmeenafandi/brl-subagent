import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCommitSha, listWorktrees } from "../git";
import { __setScratchRoot } from "../scratch-spawn";
import {
	mergeParentsIntoWorktree,
	prepareWorktreeRun,
	pruneIntermediateBranches,
	settleWorktreeRunSync,
} from "../worktree-lifecycle";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "brl-wt-chain-"));
	git(dir, ["init", "-b", "main"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "base.txt"), "base\n");
	git(dir, ["add", "base.txt"]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

describe("worktree chaining & multi-parent joins (#705 M2 Falsifier #4)", () => {
	let repo: string;
	let scratch: string;
	const owner = { pid: process.pid, startToken: "1" };

	beforeEach(() => {
		repo = initRepo();
		scratch = mkdtempSync(join(tmpdir(), "brl-wt-scratch-"));
		__setScratchRoot(scratch);
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		rmSync(repo, { recursive: true, force: true });
		rmSync(scratch, { recursive: true, force: true });
	});

	it("chains sequential worktree commits downstream via baseRef and prunes intermediate branch", () => {
		const wt1 = prepareWorktreeRun({
			runId: "step-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			worktreePolicy: "keep-branch",
			owner,
		});
		writeFileSync(join(wt1.effectiveCwd, "step1.txt"), "from step 1\n");
		const s1 = settleWorktreeRunSync(wt1, { policy: "keep-branch", commitMessage: "step 1" });
		expect(s1.commitSha).toBeTruthy();

		const wt2 = prepareWorktreeRun({
			runId: "step-2",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			worktreePolicy: "keep-branch",
			baseRef: s1.commitSha,
			owner,
		});
		expect(readFileSync(join(wt2.effectiveCwd, "step1.txt"), "utf8")).toBe("from step 1\n");
		writeFileSync(join(wt2.effectiveCwd, "step2.txt"), "from step 2\n");
		const s2 = settleWorktreeRunSync(wt2, { policy: "keep-branch", commitMessage: "step 2" });
		expect(s2.commitSha).toBeTruthy();

		const pruned = pruneIntermediateBranches(repo, [s1.gitBranch!]);
		expect(pruned.deleted).toEqual([s1.gitBranch]);
		expect(git(repo, ["branch", "--list", s2.gitBranch!])).toContain(s2.gitBranch!);
		expect(git(repo, ["show", `${s2.gitBranch!}:step1.txt`])).toBe("from step 1");
	});

	it("merges disjoint multi-parent DAG branches in deterministic order", () => {
		const b = prepareWorktreeRun({ runId: "node-b", repoRoot: repo, hostCwd: repo, kind: "foreground", owner });
		writeFileSync(join(b.effectiveCwd, "b.txt"), "b\n");
		const sb = settleWorktreeRunSync(b, { policy: "keep-branch", commitMessage: "b" });

		const c = prepareWorktreeRun({ runId: "node-c", repoRoot: repo, hostCwd: repo, kind: "foreground", owner });
		writeFileSync(join(c.effectiveCwd, "c.txt"), "c\n");
		const sc = settleWorktreeRunSync(c, { policy: "keep-branch", commitMessage: "c" });

		const d = prepareWorktreeRun({
			runId: "node-d",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			baseRef: sb.commitSha,
			owner,
		});
		const merged = mergeParentsIntoWorktree(d, [{ id: "c", ref: sc.commitSha! }]);
		expect(merged.ok).toBe(true);
		expect(readFileSync(join(d.effectiveCwd, "b.txt"), "utf8")).toBe("b\n");
		expect(readFileSync(join(d.effectiveCwd, "c.txt"), "utf8")).toBe("c\n");
		settleWorktreeRunSync(d, { policy: "diff-and-discard" });
		pruneIntermediateBranches(repo, [sb.gitBranch!, sc.gitBranch!]);
	});

	it("fails closed on conflicting multi-parent join, removing join worktree/branch while preserving parents", () => {
		const b = prepareWorktreeRun({ runId: "conf-b", repoRoot: repo, hostCwd: repo, kind: "foreground", owner });
		writeFileSync(join(b.effectiveCwd, "base.txt"), "version B\n");
		const sb = settleWorktreeRunSync(b, { policy: "keep-branch", commitMessage: "b" });

		const c = prepareWorktreeRun({ runId: "conf-c", repoRoot: repo, hostCwd: repo, kind: "foreground", owner });
		writeFileSync(join(c.effectiveCwd, "base.txt"), "version C\n");
		const sc = settleWorktreeRunSync(c, { policy: "keep-branch", commitMessage: "c" });

		const d = prepareWorktreeRun({
			runId: "conf-d",
			repoRoot: repo,
			hostCwd: repo,
			kind: "foreground",
			baseRef: sb.commitSha,
			owner,
		});
		const joinBranch = d.workBranch;
		const joinPath = d.worktreePath;
		const res = mergeParentsIntoWorktree(d, [{ id: "c", ref: sc.commitSha! }]);

		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.conflicted).toBe(true);
			expect(res.conflictedParentId).toBe("c");
		}
		expect(existsSync(joinPath)).toBe(false);
		expect(git(repo, ["branch", "--list", joinBranch])).toBe("");
		expect(listWorktrees(repo)).toHaveLength(1);
		expect(getCommitSha(repo, sb.gitBranch!)).toBe(sb.commitSha);
		expect(getCommitSha(repo, sc.gitBranch!)).toBe(sc.commitSha);
	});
});
