/**
 * Tier 2: Subprocess integration tests — depth control channel (#631).
 * Split out of e2e-subprocess.test.ts (issue #676); shared harness in fixtures/e2e-subprocess-harness.ts.
 */
import { expect } from "vitest";
import { defineSubprocessTest } from "./fixtures/e2e-subprocess-harness";

defineSubprocessTest(
	"brl-e2e-depth",
	"exports depth + 1 to the really-spawned child — the control channel is deliberate, not ambient (#631)",
	async (h) => {
		// The harness process is a conductor at depth 1, which is exactly what a
		// delegation makes it. The extension computes childDepth = currentDepth + 1 = 2
		// and must EXPORT that to the child it really spawns. Nothing else pins the
		// override: the S6 seam pins the computed value, and the ambient-depth leak this
		// issue removes was the only accident that noticed it (delete the runner's
		// `envOverrides[DEPTH_ENV_KEY]` line and this row must fail).
		const result = await h.runDelegateTask(
			{ task: "dispatch: probe\ncontrol-channel depth" },
			{ BRL_SUBAGENT_DEPTH: "1" },
		);
		expect(result.exitCode).toBe(0);

		const records = await h.readStubLog();
		const started = records.find((record) => record.event === "start");
		expect(started, `no stub invocation; log: ${JSON.stringify(records)}`).toBeDefined();
		expect(started?.depth).toBe("2");
	},
);
