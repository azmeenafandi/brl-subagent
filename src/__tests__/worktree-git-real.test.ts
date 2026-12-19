/**
 * Unit 1 (#684): real-git tests for managed worktree primitives,
 * mergeBranchIntoRepo (fast-forward, 3-way, conflict auto-abort), and F3
 * symlink leak prevention with trailing-slash `.gitignore`.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	addWorktree,
	commitAll,
	getHeadState,
	hasUncommittedChanges,
	listWorktrees,
	mergeBranchIntoRepo,
	pruneWorktrees,
	removeWorktree,
} from "../git";
import { provisionWorktreeShares, unlinkWorktreeShares } from "../worktree-provision";
import { commitFile, createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";

let GIT_OK = false;
try {
	execFileSync("git", ["--version"], { stdio: "ignore" });
	GIT_OK = true;
} catch {
	GIT_OK = false;
}

describe.skipIf(!GIT_OK)("real-git worktree primitives & F3 symlink safety (#684)", () => {
	let repoDir: string;
	let wtRoot: string;

	beforeEach(async () => {
		repoDir = await createTempGitRepo("brl-wt-real-");
		wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brl-wt-leaf-"));
	});

	afterEach(() => {
		fs.rmSync(wtRoot, { recursive: true, force: true });
		fs.rmSync(repoDir, { recursive: true, force: true });
	});

	it("adds, lists, removes, and prunes a linked worktree without touching a dirty host checkout", () => {
		// Dirty host checkout: modified tracked file + untracked file.
		fs.writeFileSync(path.join(repoDir, "base.txt"), "host dirty edit\n");
		fs.writeFileSync(path.join(repoDir, "host-untracked.txt"), "stay untouched\n");
		const baseHead = getHeadState(repoDir);

		const wtPath = path.join(wtRoot, "run-1");
		const added = addWorktree(repoDir, wtPath, "brl-subagent-aabbccdd", baseHead.sha);
		expect(added).toEqual({ ok: true, path: wtPath, branch: "brl-subagent-aabbccdd" });

		// Linked worktree sees clean committed base, not host dirty edits.
		expect(fs.readFileSync(path.join(wtPath, "base.txt"), "utf8")).toBe("base\n");
		expect(fs.existsSync(path.join(wtPath, "host-untracked.txt"))).toBe(false);

		const entries = listWorktrees(repoDir);
		const realWtPath = fs.realpathSync(wtPath);
		expect(entries.some((e) => fs.realpathSync(e.path) === realWtPath && e.branch === "brl-subagent-aabbccdd")).toBe(
			true,
		);

		// Commit inside the worktree, then remove & prune: branch survives, host dirty state is untouched.
		fs.writeFileSync(path.join(wtPath, "wt-file.txt"), "from worktree\n");
		expect(commitAll(wtPath, "worktree edit").ok).toBe(true);
		expect(removeWorktree(repoDir, wtPath)).toEqual({ ok: true });
		expect(pruneWorktrees(repoDir)).toEqual({ ok: true });
		expect(fs.existsSync(wtPath)).toBe(false);
		expect(listWorktrees(repoDir)).toHaveLength(1);
		expect(gitRun(repoDir, ["branch", "--list", "brl-subagent-aabbccdd"])).toContain("brl-subagent-aabbccdd");
		expect(fs.readFileSync(path.join(repoDir, "base.txt"), "utf8")).toBe("host dirty edit\n");
		expect(fs.readFileSync(path.join(repoDir, "host-untracked.txt"), "utf8")).toBe("stay untouched\n");
	});

	it("mergeBranchIntoRepo handles fast-forward, 3-way merge onto advanced branch, and conflict auto-abort", async () => {
		const baseSha = getHeadState(repoDir).sha;

		// 1. Clean fast-forward merge.
		const wt1 = path.join(wtRoot, "wt-ff");
		expect(addWorktree(repoDir, wt1, "brl-subagent-ff000001", baseSha).ok).toBe(true);
		fs.writeFileSync(path.join(wt1, "ff.txt"), "ff\n");
		expect(commitAll(wt1, "ff commit").ok).toBe(true);
		expect(removeWorktree(repoDir, wt1).ok).toBe(true);

		expect(mergeBranchIntoRepo(repoDir, "brl-subagent-ff000001")).toEqual({ ok: true });
		expect(fs.readFileSync(path.join(repoDir, "ff.txt"), "utf8")).toBe("ff\n");

		// 2. Clean 3-way merge onto advanced main (sibling branched from earlier baseSha).
		const wt2 = path.join(wtRoot, "wt-3way");
		expect(addWorktree(repoDir, wt2, "brl-subagent-3w000002", baseSha).ok).toBe(true);
		fs.writeFileSync(path.join(wt2, "disjoint.txt"), "disjoint\n");
		expect(commitAll(wt2, "disjoint commit").ok).toBe(true);
		expect(removeWorktree(repoDir, wt2).ok).toBe(true);

		expect(mergeBranchIntoRepo(repoDir, "brl-subagent-3w000002")).toEqual({ ok: true });
		expect(fs.readFileSync(path.join(repoDir, "disjoint.txt"), "utf8")).toBe("disjoint\n");
		expect(fs.readFileSync(path.join(repoDir, "ff.txt"), "utf8")).toBe("ff\n");

		// 3. Conflicting merge auto-aborts and leaves host checkout clean.
		await commitFile(repoDir, "base.txt", "host version\n", "host edits base");
		const wt3 = path.join(wtRoot, "wt-conflict");
		expect(addWorktree(repoDir, wt3, "brl-subagent-cf000003", baseSha).ok).toBe(true);
		fs.writeFileSync(path.join(wt3, "base.txt"), "worktree conflicting version\n");
		expect(commitAll(wt3, "conflicting commit").ok).toBe(true);
		expect(removeWorktree(repoDir, wt3).ok).toBe(true);

		const merged = mergeBranchIntoRepo(repoDir, "brl-subagent-cf000003");
		expect(merged.ok).toBe(false);
		if (!merged.ok) expect(merged.conflicted).toBe(true);
		expect(hasUncommittedChanges(repoDir)).toBe(false);
		expect(fs.readFileSync(path.join(repoDir, "base.txt"), "utf8")).toBe("host version\n");
	});

	it("F3: trailing-slash node_modules/ in .gitignore never commits a 120000 symlink after unlinkWorktreeShares", async () => {
		// Trailing slash in .gitignore matches directories, NOT symlinks — unlinking before commitAll is load-bearing.
		await commitFile(repoDir, ".gitignore", "node_modules/\n", "ignore node_modules/");
		fs.mkdirSync(path.join(repoDir, "node_modules", "dep"), { recursive: true });
		fs.writeFileSync(path.join(repoDir, "node_modules", "dep", "index.js"), "export const x = 1;\n");

		const wtPath = path.join(wtRoot, "wt-f3");
		const baseSha = getHeadState(repoDir).sha;
		expect(addWorktree(repoDir, wtPath, "brl-subagent-f3000001", baseSha).ok).toBe(true);

		const prov = provisionWorktreeShares(repoDir, wtPath, ["node_modules"]);
		expect(prov.sharedLinks).toEqual(["node_modules"]);
		expect(fs.readFileSync(path.join(wtPath, "node_modules", "dep", "index.js"), "utf8")).toBe("export const x = 1;\n");

		fs.writeFileSync(path.join(wtPath, "base.txt"), "edited with shared deps\n");
		unlinkWorktreeShares(wtPath, prov.sharedLinks);
		expect(commitAll(wtPath, "save worktree edits").ok).toBe(true);

		const tree = gitRun(wtPath, ["ls-tree", "-r", "HEAD"]);
		expect(tree).not.toMatch(/^120000\s/m);
		expect(tree).not.toContain("node_modules");
		expect(fs.existsSync(path.join(repoDir, "node_modules", "dep", "index.js"))).toBe(true);

		expect(removeWorktree(repoDir, wtPath).ok).toBe(true);
	});

	it("preserves trailing spaces in worktree paths when parsing git worktree list --porcelain", () => {
		const wtPath = path.join(wtRoot, "run-trailing-space ");
		const baseSha = getHeadState(repoDir).sha;
		expect(addWorktree(repoDir, wtPath, "brl-subagent-sp000001", baseSha).ok).toBe(true);

		const entries = listWorktrees(repoDir);
		const realWtPath = fs.realpathSync(wtPath);
		expect(entries.some((e) => e.branch === "brl-subagent-sp000001" && fs.realpathSync(e.path) === realWtPath)).toBe(
			true,
		);
		expect(removeWorktree(repoDir, wtPath).ok).toBe(true);
	});
});
