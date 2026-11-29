/**
 * Issue #631: the suite never inherits the harness control channel.
 *
 * `BRL_SUBAGENT_DEPTH` / `BRL_SUBAGENT_CHILD_MARKER` describe the process that
 * started the suite, not the code under test. Inherited, `getCurrentDepth()`
 * answered 1 and 12 rows diverged (`ab7337c`).
 *
 * The runtime row is the CI-visible half only because CI runs the suite with
 * both keys set (`.github/workflows/ci.yml`) — the same conditions a delegation
 * creates. The unit rows pin the stripper itself, so a silent deletion of the
 * setup entry still has one row that speaks.
 */
import { describe, expect, it } from "vitest";
import { getCurrentDepth, CHILD_MARKER_ENV_KEY, DEPTH_ENV_KEY } from "../sanitize";
import { HARNESS_ENV_KEYS, stripHarnessEnv } from "./fixtures/harness-env-isolation";

describe("stripHarnessEnv — the control channel is not ambient configuration", () => {
	it("removes exactly the harness keys and reports them", () => {
		const env: NodeJS.ProcessEnv = {
			BRL_SUBAGENT_DEPTH: "1",
			BRL_SUBAGENT_CHILD_MARKER: "child-abc",
			PATH: "/usr/bin",
			BRL_LOG_LEVEL: "debug",
		};

		expect(stripHarnessEnv(env)).toEqual([...HARNESS_ENV_KEYS]);

		expect(env.BRL_SUBAGENT_DEPTH).toBeUndefined();
		expect(env.BRL_SUBAGENT_CHILD_MARKER).toBeUndefined();
		// Not a child claim: an operator's logging choice and the OS path stay.
		expect(env.BRL_LOG_LEVEL).toBe("debug");
		expect(env.PATH).toBe("/usr/bin");
	});

	it("is idempotent: a clean env removes nothing and reports nothing", () => {
		const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
		expect(stripHarnessEnv(env)).toEqual([]);
		expect(stripHarnessEnv(env)).toEqual([]);
	});

	it("leaves an explicitly set depth to the test that set it", () => {
		process.env[DEPTH_ENV_KEY] = "2";
		try {
			expect(getCurrentDepth()).toBe(2);
		} finally {
			delete process.env[DEPTH_ENV_KEY];
		}
		expect(getCurrentDepth()).toBe(0);
	});
});

describe("the suite this file runs in", () => {
	it("sees no ambient depth or marker, so a nested run measures 0 like a clean one", () => {
		expect(process.env[DEPTH_ENV_KEY]).toBeUndefined();
		expect(process.env[CHILD_MARKER_ENV_KEY]).toBeUndefined();
		expect(getCurrentDepth()).toBe(0);
	});
});
