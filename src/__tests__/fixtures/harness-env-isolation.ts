/**
 * Issue #631: a test decides its own depth; it never inherits the conductor's.
 *
 * A delegation runs its child's commands inside a harness process that exports
 * `BRL_SUBAGENT_DEPTH` and the child marker. Those describe the process that
 * STARTED the suite, not the code under test: inherited, `getCurrentDepth()`
 * answers 1 and the frozen effect-log goldens (recorded at 0+1) diverge — the
 * environment changed and the suite blamed the diff (12 rows on `ab7337c`).
 *
 * Stripped per test FILE, beside the scratch-root redirect and for the same
 * reason. Suites that exercise depth set it themselves and restore it.
 */
export const HARNESS_ENV_KEYS = ["BRL_SUBAGENT_DEPTH", "BRL_SUBAGENT_CHILD_MARKER"] as const;

/** Remove the harness control channel from `env`; return the keys it removed. */
export function stripHarnessEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const removed: string[] = [];
	for (const key of HARNESS_ENV_KEYS) {
		if (env[key] !== undefined) {
			delete env[key];
			removed.push(key);
		}
	}
	return removed;
}
