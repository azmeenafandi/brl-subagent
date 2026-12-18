/**
 * Tier 2: Subprocess integration tests — isolated temp store.
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { existsSync } from "fs";
import { join } from "path";
import { defineSubprocessTest } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest(
	"brl-e2e-store",
	"operates on the isolated temp store, not the checkout's .pi",
	async (h) => {
		// Issue #606: every real dispatch here opens with the header block. The temp
		// cwds carry no manifest, so no check runs — but a dispatch written without
		// one is the shape that would break the day the tree opts in, and these are
		// the suite's only REAL subprocess dispatches.
		const result = await h.runDelegateTask({ task: "dispatch: probe\nregistry isolation" });
		expect(result.exitCode).toBe(0);
		// The foreground run registers (creating the dir) and clears at settle —
		// the directory under the HARNESS cwd proves the temp store was used.
		expect(existsSync(join(h.testCwd, ".pi", "run-registry"))).toBe(true);
	},
);
