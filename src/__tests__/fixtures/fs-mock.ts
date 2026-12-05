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
 * TEST RULE — a test that decides a KILL-PATH outcome from a LIVE `/proc` scan
 * must not depend on a single sample (issue #644). A host under foreign churn
 * answers a reaped pid's read with `ESRCH` as well as `ENOENT`, so "the scan
 * found the group empty" is a claim about the whole machine, not about the
 * fixture. Two honest shapes: STUB the reader (`deps.groupHasMembers`) so the
 * test's subject is deterministic, or BOUND A RETRY until the scan completes
 * (`expectEmptyGroup` in `recovery.test.ts`).
 *
 * The rule is scoped deliberately: a single live sample is ambiguous only on an
 * AMBIGUOUS read (`EACCES` / `EIO` / a parse anomaly) or a `/proc` LISTING
 * failure (`groupHasMembers` catches that and answers `undefined`). #644 removed
 * the vanished reads (`ENOENT` / `ESRCH`) from that set, so a plain READER PROBE
 * — one that asserts a read's VALUE, never a kill-path outcome — may keep one
 * sample.
 *
 * REGISTERED EXEMPTION (pre-existing, and not a licence for new code): three
 * tests keep a single live sample AND assert a kill-path outcome — "a same-group
 * member completes its SIGTERM cleanup inside the grace window", "group-empty
 * fast path exits early when the group is truly empty" and "returns as soon as
 * instant-dying targets are dead, well under the grace window". They are exempt
 * by the #644 decision Q4 ("no sweep"), not by principle: their ambiguity window
 * is the rare one above. A NEW test gets no such exemption — stub or bound.
 *
 * Forcing the state THROUGH this mock (`dirEntries` / `statErrors` /
 * `statContents`) is the intended alternative — that is why the mock exists.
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
 * A `/proc` read failure with an errno, for this mock's `statErrors`. Shared by
 * the suites that drive the mock (`proc.test.ts`, `recovery.test.ts`) so the
 * same fault shape is not re-typed in each.
 */
export function errno(code: string): NodeJS.ErrnoException {
	const err = new Error(code) as NodeJS.ErrnoException;
	err.code = code;
	return err;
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
