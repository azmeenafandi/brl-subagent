// Purpose: Test-only redirect state for live host and repository policy discovery.
/**
 * Keep tests off the developer's live policy files without importing the
 * policy loader from test setup.
 *
 * `policy-loader.ts` pulls in `git.ts` -> `node:child_process`, and suites mock
 * both; if a setup file imported the loader before those mocks registered, the
 * cached module would bypass them. This leaf holds only redirect state, so
 * setup installs it before any test-file mock, and the loader reads it at
 * resolution time. Production never sets either redirect.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export interface RepoPolicyIsolation {
	/** Repository roots (normally the live checkout + its realpath) to guard. */
	roots: readonly string[];
	/** Root substituted for a guarded discovery (an empty per-process directory). */
	fallbackRoot: string;
}

export interface HostPolicyIsolation {
	/** Host policy file paths to guard, e.g. the developer's default agent dir. */
	paths: readonly string[];
	/** Path substituted for a guarded lookup (an absent per-process file). */
	fallbackPath: string;
}

let repoIsolation: { roots: ReadonlySet<string>; fallbackRoot: string } | undefined;
let hostIsolation: { paths: ReadonlySet<string>; fallbackPath: string } | undefined;

function canonicalRoot(input: string): string {
	const absolute = resolve(input);
	try {
		return realpathSync(absolute);
	} catch {
		return absolute;
	}
}

export function __setRepoPolicyIsolation(next: RepoPolicyIsolation | undefined): void {
	repoIsolation = next
		? {
				roots: new Set(next.roots.map(canonicalRoot)),
				fallbackRoot: canonicalRoot(next.fallbackRoot),
			}
		: undefined;
}

export function __setHostPolicyIsolation(next: HostPolicyIsolation | undefined): void {
	hostIsolation = next
		? {
				paths: new Set(next.paths.map((path) => resolve(path))),
				fallbackPath: resolve(next.fallbackPath),
			}
		: undefined;
}

/** Substitute the isolated fallback when `discovered` is a guarded live root. */
export function resolveIsolatedRepoRoot(discovered: string): string {
	if (repoIsolation === undefined) return discovered;
	return repoIsolation.roots.has(canonicalRoot(discovered)) ? repoIsolation.fallbackRoot : discovered;
}

/** Substitute the isolated fallback when `path` is the developer's live host policy. */
export function resolveIsolatedHostPolicyPath(path: string): string {
	if (hostIsolation === undefined) return path;
	return hostIsolation.paths.has(resolve(path)) ? hostIsolation.fallbackPath : path;
}
