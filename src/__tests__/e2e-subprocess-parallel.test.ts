/**
 * Tier 2: Subprocess integration tests — parallel mode.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { defineSubprocessTest, interval, parseOutput, STUB_MODE } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest("brl-e2e-parallel", "parallel mode executes concurrently", async (h) => {
	// Explicit delays make the overlap deterministic: the "goodbye" task
	// finishes well before the (still sleeping) "hello" task. The binding
	// margin is goodbye's [delay=120] against the near-simultaneous starts,
	// ~120ms; hello's [delay=700] keeps it overlapping long after. Low flake
	// risk — a scheduler stall would have to exceed ~120ms.
	const result = await h.runDelegateTask({
		tasks: [
			{ task: "dispatch: probe\nSay hello [delay=700]" },
			{ task: "dispatch: probe\nSay goodbye [delay=120]" },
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
		// Both delegations ran, and their lifetimes overlapped.
		const log = await h.readStubLog();
		expect(log.filter((r) => r.event === "start")).toHaveLength(2);
		const hello = interval(log, "Say hello");
		const goodbye = interval(log, "Say goodbye");
		expect(hello.start).toBeLessThan(goodbye.end);
		expect(goodbye.start).toBeLessThan(hello.end);
	}

	console.log("Parallel mode result:", text.slice(0, 200));
});
