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
 *   - `liveReadPaths` — the subset of that log that reached the REAL module (no
 *                      `statErrors` / `statContents` entry for the path), i.e.
 *                      what was answered by the kernel rather than by this mock.
 *                      The live-scan guard reads THIS log.
 *
 * With none of the controls set the mock is fully transparent, so a suite that
 * never populates it is unaffected. Vitest isolates the module registry per test
 * file, so `fsMockControl` is a per-file singleton: each suite imports it to
 * drive and reset the mock it installed with `buildFsMock`.
 *
 * TEST RULE — a test whose outcome depends on a LIVE `/proc` inspection must
 * DECLARE that sample (issues #644, #244). A host under foreign churn answers a
 * reaped pid's read with `ESRCH` as well as `ENOENT`, so "the scan found the
 * group empty" is a claim about the whole machine, not about the fixture. Two
 * honest shapes: STUB the reader (`deps.groupHasMembers`) so the test's subject
 * is deterministic, or BOUND A RETRY until the scan completes (`expectEmptyGroup`
 * in `recovery.test.ts`). Forcing the state THROUGH this mock (`dirEntries` /
 * `statErrors` / `statContents`) is the intended alternative — that is why the
 * mock exists.
 *
 * The rule is scoped deliberately: a live sample is ambiguous only on an
 * AMBIGUOUS read (`EACCES` / `EIO` / a parse anomaly) or a `/proc` LISTING
 * failure (`groupHasMembers` catches that and answers `undefined`). #644 removed
 * the vanished reads (`ENOENT` / `ESRCH`) from that set, so a plain READER PROBE
 * — one that asserts a read's VALUE, never a kill-path outcome — may keep one
 * sample.
 *
 * ENFORCED, not a registry in prose: a test that reads a real `/proc/<pid>/stat`
 * (a read this mock did not answer — `liveReadPaths`) calls
 * `declareLiveScan(kind, reason)`, and the suite's EXISTING `afterEach` fails the
 * test via `liveScanViolation` when it did not. The declarations ARE the
 * registry: a new live-scan test trips the teardown instead of aging a list
 * nobody re-reads, and a rename cannot shrink it. `kind` is `reader-probe` (the
 * read's value is the assertion) or `kill-path` (a kill outcome is decided from
 * it, so the reason must say why forcing would destroy what the test proves).
 * The exemptions are therefore read WHERE THEY BIND, not counted here:
 *
 *   - `reader-probe` sites keep one live sample for a VALUE assertion;
 *   - `kill-path` sites are the tests whose subject IS a real group emptying (a
 *     forced scan there would make the assertion a tautology) plus the
 *     escalation's own group poll, which is a BOUNDED retry over the grace;
 *   - `expectEmptyGroup` and `withMembershipCase` declare on their caller's
 *     behalf, so the sanctioned live readers have exactly one entry each;
 *   - a test that declares nothing and reads nothing live needs no entry — and a
 *     test that FORCES every read it makes (as `proc.test.ts` does) trips
 *     nothing at all.
 */

import type * as fs from "node:fs";

export interface FsMockControl {
	readdirError?: NodeJS.ErrnoException;
	dirEntries?: string[];
	statErrors: Map<string, NodeJS.ErrnoException>;
	statContents: Map<string, string>;
	/** Every `readFileSync` path, in call order. Append-only until reset. */
	readPaths: string[];
	/**
	 * The subset of `readPaths` that reached the REAL module — no `statErrors`
	 * entry, no `statContents` entry. A path here was answered by the kernel (or
	 * the real filesystem), not by this mock; the live-scan guard below reads this
	 * log, never `readPaths`, so a mock-forced read is never mistaken for a live
	 * one.
	 */
	liveReadPaths: string[];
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
	liveReadPaths: [],
};

/** Reset every control so the mock delegates to the real `node:fs` again. */
export function resetFsMock(): void {
	fsMockControl.readdirError = undefined;
	fsMockControl.dirEntries = undefined;
	fsMockControl.statErrors.clear();
	fsMockControl.statContents.clear();
	fsMockControl.readPaths.length = 0;
	fsMockControl.liveReadPaths.length = 0;
	// The declaration belongs to the test that made it, so it resets with the mock.
	liveScanDeclaration = undefined;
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
			fsMockControl.liveReadPaths.push(file);
			return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
		}) as typeof actual.readFileSync,
	};
}

// ---------------------------------------------------------------------------
// The live-scan guard — the TEST RULE above, ENFORCED.
//
// The mock logs which `readFileSync` paths reached the REAL module; a suite's
// `afterEach` hands that log to `liveScanViolation`. Any real
// `/proc/<pid>/stat` read in a test that declared nothing is a failure, so a new
// live-scan test trips the teardown instead of aging a list nobody re-reads.
// The declaration is the registry: it sits at the site the rule binds, and a
// renamed test cannot silently shrink it (which a title list would allow).
//
// A declaration that is never used is not an error — a site may be guarded by
// `if (!isProcAvailable()) return;`.
// ---------------------------------------------------------------------------

/** How a test's live `/proc` sample is read: for its VALUE, or for a KILL outcome. */
export type LiveScanKind = "reader-probe" | "kill-path";

let liveScanDeclaration: { kind: LiveScanKind; reason: string } | undefined;

/**
 * Declare that the CURRENT test reads a real (un-mocked) `/proc/<pid>/stat`.
 * `reason` says why the sample must stay live; for a `kill-path` declaration it
 * must also say why forcing the state through this mock would destroy what the
 * test proves (a forced kill path is a tautology, so the reason is the review).
 */
export function declareLiveScan(kind: LiveScanKind, reason: string): void {
	if (liveScanDeclaration) {
		throw new Error(
			`declareLiveScan called twice in one test: "${liveScanDeclaration.reason}" then "${reason}"`,
		);
	}
	liveScanDeclaration = { kind, reason };
}

/**
 * The live-scan violation of the test that just ran, or `undefined` when it
 * declared its live sample (or read none). Call from the suite's `afterEach`
 * BEFORE `resetFsMock` (which clears the log), then THROW the returned message
 * only after the rest of the teardown has run: a throw here would skip the
 * remaining resets and leak a shortened escalation timing / a disabled group
 * capability into the next test.
 */
export function liveScanViolation(scope: string): string | undefined {
	const declared = liveScanDeclaration;
	liveScanDeclaration = undefined;
	const liveStatReads = fsMockControl.liveReadPaths.filter((p) => /^\/proc\/\d+\/stat$/.test(p));
	// Consume the log so it cannot be re-reported: the caller throws this message,
	// and a stale log (a hook that never reaches `resetFsMock`) would name the same
	// paths against every later test in the file.
	fsMockControl.liveReadPaths.length = 0;
	if (liveStatReads.length === 0 || declared) return undefined;
	return (
		`live /proc/<pid>/stat read without declareLiveScan(...) in ${scope}: ` +
		`${liveStatReads.join(", ")}\n` +
		`rule: the TEST RULE at the top of src/__tests__/fixtures/fs-mock.ts — stub the reader, ` +
		`bound the retry, force the state through the mock, or declare why this sample must stay live`
	);
}
