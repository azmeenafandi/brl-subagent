/**
 * Tier 2: Subprocess integration tests — pre-spawn validation.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { unlink } from "fs/promises";
import { defineSubprocessTest, parseOutput, STUB_MODE } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest(
	"brl-e2e-validation",
	"pre-spawn validation rejects outputFile when the write tool is excluded",
	async (h) => {
		// A write-restricted configuration: the write tool is excluded via the
		// supported toolOptions, and an outputFile (which REQUIRES write) is
		// requested. This is a hard, pre-spawn validation conflict.
		const result = await h.runDelegateTask({
			task: "dispatch: probe\nWrite 'hello' to /tmp/test-e2e.txt",
			outputFile: "e2e-write-restricted-report.md",
			excludeTools: ["write", "edit"],
		});

		expect(result.exitCode).toBe(0);

		const output = parseOutput(result);
		expect(output).toHaveProperty("result");
		expect(output.result).toHaveProperty("content");

		const text = output.result.content?.[0]?.text || "";
		expect(text).not.toContain("PARAMS_PARSE_FAILED");
		// The SPECIFIC validation error — not merely "some error".
		expect(output.result.isError).toBe(true);
		expect(text).toContain("outputFile is set but the 'write' tool is not available");
		expect(text).toContain("cannot write the report");

		// Rejected before dispatch — the subagent was never spawned.
		if (STUB_MODE) {
			expect(await h.readStubLog()).toHaveLength(0);
		}

		console.log("Pre-spawn validation result:", text.slice(0, 200));
	},
	{
		afterAll: async () => {
			try {
				await unlink("/tmp/test-e2e.txt");
			} catch {}
		},
	},
);
