/**
 * Tier 2: Subprocess integration tests — chain mode.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { defineSubprocessTest, interval, parseOutput, STUB_MODE } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest("brl-e2e-chain", "chain mode executes sequentially", async (h) => {
	const result = await h.runDelegateTask({
		chain: [{ task: "dispatch: probe\nSay hello" }, { task: "dispatch: probe\nSay goodbye" }],
	});

	// The subprocess should exit cleanly (exit 0 from our script)
	// even if the internal execution fails (we capture errors in JSON)
	expect(result.exitCode).toBe(0);

	const output = parseOutput(result);

	// The result should have a result field (from tool.execute)
	expect(output).toHaveProperty("result");
	expect(output.result).toHaveProperty("content");
	expect(Array.isArray(output.result.content)).toBe(true);

	// The content should be non-empty
	expect(output.result.content.length).toBeGreaterThan(0);
	expect(output.result.content[0]).toHaveProperty("text");

	const text = output.result.content[0].text as string;
	// Issue #271: a re-run harness would surface this parse error on the
	// FIRST argv ("--mode"). Its presence is the vacuous-pass signature.
	expect(text).not.toContain("PARAMS_PARSE_FAILED");

	if (STUB_MODE) {
		// Two delegations actually happened, and the second did not start
		// until the first finished (sequential chain).
		const log = await h.readStubLog();
		expect(log.filter((r) => r.event === "start")).toHaveLength(2);
		const hello = interval(log, "Say hello");
		const goodbye = interval(log, "Say goodbye");
		expect(hello.end).toBeLessThanOrEqual(goodbye.start);
		expect(text).toContain("stub-pi:");
	}

	console.log("Chain mode result:", text.slice(0, 200));
});
