/**
 * Tier 2: Subprocess integration tests — graph mode.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { defineSubprocessTest, interval, parseOutput, STUB_MODE } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest("brl-e2e-graph", "graph mode schedules with dependencies", async (h) => {
	const result = await h.runDelegateTask({
		graph: [
			{ id: "a", task: "dispatch: probe\nSay hello", dependsOn: [] },
			{ id: "b", task: "dispatch: probe\nSay goodbye", dependsOn: ["a"] },
		],
	});

	expect(result.exitCode).toBe(0);

	const output = parseOutput(result);
	expect(output).toHaveProperty("result");
	expect(output.result).toHaveProperty("content");
	expect(Array.isArray(output.result.content)).toBe(true);
	expect(output.result.content.length).toBeGreaterThan(0);
	expect(output.result.content[0]).toHaveProperty("text");

	const text = output.result.content[0].text as string;
	expect(text).not.toContain("PARAMS_PARSE_FAILED");

	if (STUB_MODE) {
		// The dependency edge was honoured: "a" finished before "b" started.
		const log = await h.readStubLog();
		expect(log.filter((r) => r.event === "start")).toHaveLength(2);
		const a = interval(log, "Say hello");
		const b = interval(log, "Say goodbye");
		expect(a.end).toBeLessThanOrEqual(b.start);
	}

	console.log("Graph mode result:", text.slice(0, 200));
});
