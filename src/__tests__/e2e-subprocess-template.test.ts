/**
 * Tier 2: Subprocess integration tests — template resolution.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { defineSubprocessTest, parseOutput, STUB_MODE } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest("brl-e2e-template", "unknown template is reported explicitly", async (h) => {
	const result = await h.runDelegateTask({
		template: "test-template",
		params: { name: "World" },
	});

	expect(result.exitCode).toBe(0);

	const output = parseOutput(result);
	expect(output).toHaveProperty("result");
	expect(output.result).toHaveProperty("content");
	expect(output.result.content.length).toBeGreaterThan(0);

	const text = output.result.content?.[0]?.text || "";
	expect(text).not.toContain("PARAMS_PARSE_FAILED");
	// The unknown template is reported explicitly (previously hidden behind
	// an either/or assertion that any non-crash satisfied).
	expect(output.result.isError).toBe(true);
	expect(text).toContain("Template 'test-template' not found");
	if (STUB_MODE) {
		expect(await h.readStubLog()).toHaveLength(0);
	}

	console.log("Template resolution result:", text.slice(0, 200));
});
