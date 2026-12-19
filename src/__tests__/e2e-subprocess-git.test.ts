/**
 * Tier 2: Subprocess integration tests — git branch mode.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { rm } from "fs/promises";
import { defineSubprocessTest, parseOutput, PROJECT_ROOT, STUB_MODE } from "./fixtures/e2e-subprocess-harness";
import { createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";

defineSubprocessTest("brl-e2e-git", "git mode handles branch workflow", async (h) => {
	// #302: the branch workflow must run against a THROWAWAY repo, never the
	// process cwd. Without an explicit `cwd`, the spawn runs createWorkBranch
	// against this checkout — moving HEAD onto a random work branch and (from
	// a detached HEAD, as in CI PR builds) leaking it past teardown.
	const projectHeadBefore = gitRun(PROJECT_ROOT, ["rev-parse", "HEAD"]);
	const projectBranchesBefore = gitRun(PROJECT_ROOT, ["branch", "--list", "brl-subagent-*"]);

	const tempRepo = await createTempGitRepo("brl-e2e-git-");
	try {
		const result = await h.runDelegateTask({
			task: "dispatch: probe\nSay hello",
			gitMode: "branch",
			cwd: tempRepo,
		});

		// #302 invariant guard: the branch run must not move the checkout's HEAD
		// nor leave any work branch behind. Capture-then-compare (not a hardcoded
		// expectation) so it works equally on a branch and in CI's detached PR
		// builds. Asserted FIRST after the call so a regression is reported here
		// rather than masked by a downstream assertion.
		expect(gitRun(PROJECT_ROOT, ["rev-parse", "HEAD"])).toBe(projectHeadBefore);
		expect(gitRun(PROJECT_ROOT, ["branch", "--list", "brl-subagent-*"])).toBe(projectBranchesBefore);

		expect(result.exitCode).toBe(0);

		const output = parseOutput(result);
		expect(output).toHaveProperty("result");
		expect(output.result).toHaveProperty("content");

		const text = output.result.content?.[0]?.text as string;
		expect(text).not.toContain("PARAMS_PARSE_FAILED");
		// The delegation actually ran (not merely "execute didn't crash").
		expect(output.result.isError).not.toBe(true);

		if (STUB_MODE) {
			const log = await h.readStubLog(tempRepo);
			expect(log.filter((r) => r.event === "start")).toHaveLength(1);
			// The work branch was created and recorded on the result.
			expect(output.result.details?.gitBranch).toMatch(/^brl-subagent-/);
		}

		// #302 invariant: the throwaway repo is left restored — no work branch
		// survives the call.
		expect(gitRun(tempRepo, ["branch", "--list", "brl-subagent-*"])).toBe("");

		console.log("Git mode result:", text?.slice(0, 200));
	} finally {
		await rm(tempRepo, { recursive: true, force: true });
	}
});
