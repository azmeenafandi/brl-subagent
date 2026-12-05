/**
 * A transparent `node:fs` test double shared by the `/proc` scan suites.
 *
 * The recovery/proc tests need deterministic `/proc` failure paths, but a
 * module-wide `node:fs` mock must not perturb any other call. This wrapper
 * therefore intercepts ONLY `readdirSync` / `readFileSync` and delegates every
 * other call — and every un-stubbed path — to the real module:
 *
 *   - `readdirError` — throw it instead of listing (a `/proc` listing failure);
 *   - `dirEntries`   — return these entries instead of the real listing;
 *   - `statErrors`   — throw the errno mapped to a path string (a `stat` read
 *                      failure for one pid);
 *   - `statContents` — return the contents mapped to a path string;
 *   - `readPaths`    — a LOG of every path `readFileSync` was asked for, so a
 *                      suite can pin "this file was never read" (issue #421's
 *                      disabled-flag direction). Recording is side-effect free.
 *
 * With none of the controls set the mock is fully transparent, so a suite that
 * never populates it is unaffected. Vitest isolates the module registry per test
 * file, so `fsMockControl` is a per-file singleton: each suite imports it to
 * drive and reset the mock it installed with `buildFsMock`.
 *
 * TEST RULE — a test may NOT assert that a LIVE `/proc` inspection COMPLETED
 * (issue #644). A host under foreign churn answers a reaped pid's read with
 * `ESRCH` as well as `ENOENT` (measured: 48 `ESRCH` in 10,291 scans), so "the
 * scan found the group empty" is a claim about the whole machine, not about the
 * fixture. Two honest shapes: STUB the reader (`deps.groupHasMembers`) so the
 * test's subject is deterministic, or BOUND A RETRY until the scan completes
 * (`expectEmptyGroup` in `recovery.test.ts`). Forcing the state THROUGH this
 * mock (`dirEntries` / `statErrors` / `statContents`) is the intended
 * alternative — that is why the mock exists.
 */

import type * as fs from "node:fs";

export interface FsMockControl {
	readdirError?: NodeJS.ErrnoException;
	dirEntries?: string[];
	statErrors: Map<string, NodeJS.ErrnoException>;
	statContents: Map<string, string>;
	/** Every `readFileSync` path, in call order. Append-only until reset. */
	readPaths: string[];
}

/**
 * The per-file mock control. Reset to full transparency with `resetFsMock` in
 * `beforeEach`/`afterEach` so a forced failure cannot leak between tests.
 */
export const fsMockControl: FsMockControl = {
	readdirError: undefined,
	dirEntries: undefined,
	statErrors: new Map(),
	statContents: new Map(),
	readPaths: [],
};

/** Reset every control so the mock delegates to the real `node:fs` again. */
export function resetFsMock(): void {
	fsMockControl.readdirError = undefined;
	fsMockControl.dirEntries = undefined;
	fsMockControl.statErrors.clear();
	fsMockControl.statContents.clear();
	fsMockControl.readPaths.length = 0;
}

/**
 * Build the mocked `node:fs` module namespace from the real module and the
 * shared control. Intended use:
 *
 *   vi.mock("node:fs", async (importOriginal) => {
 *     const actual = await importOriginal<typeof import("node:fs")>();
 *     const { buildFsMock } = await import("./fixtures/fs-mock");
 *     return buildFsMock(actual);
 *   });
 */
export function buildFsMock(actual: typeof fs): typeof fs {
	return {
		...actual,
		readdirSync: ((...args: unknown[]) => {
			if (fsMockControl.readdirError) throw fsMockControl.readdirError;
			if (fsMockControl.dirEntries) return fsMockControl.dirEntries;
			return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
		}) as typeof actual.readdirSync,
		readFileSync: ((...args: unknown[]) => {
			const file = String(args[0]);
			fsMockControl.readPaths.push(file);
			const err = fsMockControl.statErrors.get(file);
			if (err) throw err;
			const contents = fsMockControl.statContents.get(file);
			if (contents !== undefined) return contents;
			return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
		}) as typeof actual.readFileSync,
	};
}
