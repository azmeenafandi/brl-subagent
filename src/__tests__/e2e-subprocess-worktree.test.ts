/**
 * Tier 2: Subprocess integration tests — managed git worktree mode (`gitMode: "worktree"`, Issue #684).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { rm } from "node:fs/promises";
import { expect } from "vitest";
import { defineSubprocessTest, parseOutput, PROJECT_ROOT, STUB_MODE } from "./fixtures/e2e-subprocess-harness";
import { createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";

defineSubprocessTest("brl-e2e-worktree", "foreground gitMode worktree isolates edits, outputFile, and dirty host", async (h) => {
	const projectHeadBefore = gitRun(PROJECT_ROOT, ["rev-parse", "HEAD"]);
	const projectBranchesBefore = gitRun(PROJECT_ROOT, ["branch", "--list", "brl-subagent-*"]);

	const tempRepo = await createTempGitRepo("brl-e2e-wt-");
	const nonGitDir = path.join(path.dirname(tempRepo), `brl-e2e-nongit-${Date.now()}`);
	fs.mkdirSync(nonGitDir, { recursive: true });
	try {
		// Dirty the host checkout before spawning.
		const hostDirtyPath = path.join(tempRepo, "host-dirty.txt");
		fs.writeFileSync(hostDirtyPath, "conductor dirty edit\n", "utf8");

		const result = await h.runDelegateTask({
			task: "dispatch: probe\nInspect worktree isolation",
			gitMode: "worktree",
			worktreePolicy: "keep-branch",
			outputFile: "reports/findings.md",
			cwd: tempRepo,
		});

		expect(gitRun(PROJECT_ROOT, ["rev-parse", "HEAD"])).toBe(projectHeadBefore);
		expect(gitRun(PROJECT_ROOT, ["branch", "--list", "brl-subagent-*"])).toBe(projectBranchesBefore);
		expect(result.exitCode).toBe(0);

		const output = parseOutput(result);
		expect(output.result.isError).not.toBe(true);
		const text = output.result.content?.[0]?.text as string;

		// Dirty host checkout stays byte-identical and receives neither stub-pi's log nor outputFile.
		expect(fs.readFileSync(hostDirtyPath, "utf8")).toBe("conductor dirty edit\n");
		expect(fs.existsSync(path.join(tempRepo, "stub-pi-invocations.jsonl"))).toBe(false);
		expect(fs.existsSync(path.join(tempRepo, "reports", "findings.md"))).toBe(false);

		if (STUB_MODE) {
			const branch = output.result.details?.gitBranch as string;
			expect(branch).toMatch(/^brl-subagent-/);
			expect(output.result.details?.worktreeOutcome).toBe("kept-branch");
			expect(text).toContain(branch);
			expect(text).toContain("kept-branch");
			// Worktree dir was removed; branch survives with the child's file isolated on it.
			expect(gitRun(tempRepo, ["branch", "--list", branch])).toContain(branch);
			expect(gitRun(tempRepo, ["show", `${branch}:stub-pi-invocations.jsonl`])).toContain('"event":"start"');
			const wtList = gitRun(tempRepo, ["worktree", "list", "--porcelain"]);
			expect(wtList.match(/^worktree /gm)).toHaveLength(1);
		}

		// Explicit gitMode: "worktree" on a non-git directory fails closed pre-registration.
		const nonGitResult = await h.runDelegateTask({
			task: "dispatch: probe\nShould reject on non-git",
			gitMode: "worktree",
			cwd: nonGitDir,
		});
		expect(nonGitResult.exitCode).toBe(0);
		const nonGitOut = parseOutput(nonGitResult);
		expect(nonGitOut.result.isError).toBe(true);
		expect(String(nonGitOut.result.content?.[0]?.text)).toContain("git repository");
	} finally {
		await rm(tempRepo, { recursive: true, force: true });
		await rm(nonGitDir, { recursive: true, force: true });
	}
});
