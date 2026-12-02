// Purpose: Resolve, contain and verify the conductor-named background guard (#620).
/**
 * A background delegation builds its own resource loader with extension
 * discovery OFF, because background sessions have no trust prompt and would
 * otherwise import model-chosen code into the conductor's process (F1). The
 * side effect was that the repository's own policy guard never loaded either,
 * so rule #5 had no mechanical enforcement for the DEFAULT dispatch shape
 * (#620; a live probe wrote the cockpit's `src/` by absolute path).
 *
 * The fix keeps `noExtensions: true` and adds exactly ONE absolute entry to
 * `additionalExtensionPaths` — a path the loader imports (one mechanism, one
 * module instance) that our shipped `src/` never imports itself. That makes
 * three properties load-bearing, and this module owns all three so they cannot
 * drift apart:
 *
 *  1. THE NAME IS NOT A PATH. `brl-subagent.backgroundGuard` is a single path
 *     component, validated against `GUARD_NAME_RE`, resolved to
 *     `<projectRoot>/.pi/extensions/<name>/index.ts`. A relative name, a
 *     separator, `.`/`..` and an absolute name have no spelling that passes.
 *  2. THE RESOLVED FILE MUST BE INSIDE THE PROJECT. A relative
 *     `additionalExtensionPath` resolves against the loader's cwd — the
 *     CHILD's, which the model chooses (F5) — so the entry must be absolute, and
 *     an absolute entry is only safe if it is contained. Both the root and the
 *     file are realpathed and compared with a `sep`-anchored prefix, so a
 *     symlink resolving out of the project is a named refusal, never a silent
 *     load. A bare `startsWith` would accept `<root>-evil/…`.
 *  3. LOADING IS NOT REGISTRATION. `reload()` never throws; a load failure or a
 *     factory that registers nothing lands in `getExtensions()` (F9). So
 *     "required" is only real if the handlers are read back, which
 *     `verifyGuardLoaded` does for the two handlers the guard exists to
 *     provide.
 *
 * Every refusal is a thrown `Error` whose message starts `background guard:`
 * and names the setting plus the concrete cause, and it is thrown BEFORE
 * `createAgentSession` — so a refused spawn leaves no agent record and no run
 * entry, and the pipeline's existing `catch` renders it as an ordinary
 * "Failed to spawn background agent: …" result.
 *
 * The manifest read itself stays in `project-flags.ts` (re-exported here): that
 * module is the ONE reader of the `brl-subagent` section, and its ratchet test
 * fails a second one.
 */

import { realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { readBackgroundGuard, readProcessChecks } from "./project-flags";

export { readBackgroundGuard };

/**
 * The value that turns the setting OFF while keeping the key — what a project writes
 * after opting out of a guard it once required.
 */
export const GUARD_DISABLED = "none";

/**
 * A guard name is ONE path component: it starts alphanumeric (so `.`, `..` and a
 * leading dot are all impossible) and contains no separator, so no name can
 * escape the extension directory it is resolved under. Deliberately narrower
 * than a filename: a guard directory is a package-shaped unit.
 */
const GUARD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The two handlers a required guard must register. `tool_call` is the
 * enforcement; `before_agent_start` is the reminder that covers the `bash`
 * blind spot — a guard without the second is a guard whose silence looks like
 * compliance.
 */
export const REQUIRED_GUARD_HANDLERS = ["tool_call", "before_agent_start"] as const;

/** The project-wide symbol key a loaded guard registers itself under (see `.pi/extensions/worktree-guard`). */
export const LOADED_GUARDS_SYMBOL_KEY = "brl-subagent.loaded-guards";

/** The setting's name as it is written in `package.json` — every message names it. */
const SETTING = "brl-subagent.backgroundGuard";

function refusal(cause: string): Error {
	return new Error(`background guard: ${SETTING} ${cause}`);
}

/**
 * The guard this project REQUIRES, or `null` for "off". The `"none"` sentinel is
 * folded here — the one place — so the spawn seam and the conductor-start
 * warning cannot disagree about what "off" means.
 */
export function readRequiredGuard(cwd: string | undefined): string | null {
	const named = readBackgroundGuard(cwd);
	return named === null || named === GUARD_DISABLED ? null : named;
}

/** `realpath` of `path`, or `null` when it does not exist (the caller names the cause). */
function resolveExisting(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

/**
 * Resolve `name` to the absolute, realpathed path of the guard's entry module
 * under `projectRoot`, or throw a named refusal.
 *
 * The returned path is used VERBATIM as the loader entry: it is already
 * canonical and absolute, which is the only shape that cannot be re-resolved
 * against the child's cwd (F5).
 */
export function resolveGuardPath(projectRoot: string, name: string): string {
	if (!GUARD_NAME_RE.test(name)) {
		throw refusal(
			`names "${name}", which is not a single path component (letters, digits, dot, dash and underscore; no separator, no leading dot) — refusing to resolve it`,
		);
	}
	const realRoot = resolveExisting(projectRoot);
	if (realRoot === null) {
		throw refusal(
			`names "${name}", but the project root ${projectRoot} does not exist — cannot resolve it`,
		);
	}
	const candidate = join(realRoot, ".pi", "extensions", name, "index.ts");
	const realGuard = resolveExisting(candidate);
	if (realGuard === null) {
		throw refusal(
			`names "${name}", but ${candidate} does not exist — the named guard was not found (a missing, renamed or mis-spelled guard is a refusal, not a silent spawn)`,
		);
	}
	let isFile: boolean;
	try {
		isFile = statSync(realGuard).isFile();
	} catch (error) {
		throw refusal(`names "${name}", but ${candidate} cannot be read — ${(error as Error).message}`);
	}
	if (!isFile) throw refusal(`names "${name}", but ${candidate} is not a file — the guard entry point must be a module`);
	// `sep`-anchored containment: a bare `startsWith(realRoot)` also accepts a
	// sibling named `<root>-something`, which is the escape this check exists for.
	if (realGuard !== realRoot && !realGuard.startsWith(realRoot + sep)) {
		throw refusal(
			`names "${name}", but ${candidate} resolves to ${realGuard}, which is OUTSIDE the project root ${realRoot} — a symlink may not carry the guard out of the project`,
		);
	}
	return realGuard;
}

/** The minimal shape `verifyGuardLoaded` reads — one small interface, so the caller is not coupled to the SDK class. */
export interface GuardLoaderView {
	getExtensions(): {
		readonly extensions?: readonly GuardExtensionView[];
		readonly errors?: readonly { readonly path: string; readonly error: string }[];
	};
}

/** An extension as the loader reports it: its advertised paths and its registered handlers. */
export interface GuardExtensionView {
	readonly path?: string;
	readonly resolvedPath?: string;
	readonly sourceInfo?: { readonly path?: string };
	readonly handlers?: ReadonlyMap<string, readonly unknown[]>;
}

/** Every path an extension advertises, canonicalized; used only for identity comparison. */
function extensionPaths(extension: GuardExtensionView): string[] {
	const advertised = [extension.sourceInfo?.path, extension.resolvedPath, extension.path];
	return advertised.filter((p): p is string => typeof p === "string" && p !== "");
}

/** Two spellings of one file: canonical when it exists, absolute-lexical otherwise. */
function samePath(left: string, right: string): boolean {
	const a = resolveExisting(left) ?? resolve(left);
	const b = resolveExisting(right) ?? resolve(right);
	return a === b;
}

/**
 * Prove the named guard is loaded AND registered both handlers, or throw.
 *
 * Three failure shapes, each named, because they are three different fixes:
 *  - a loader `errors` entry for the guard file (syntax error, bad export, a
 *    throwing factory) — the module never became an extension (F9);
 *  - no extension advertises that path at all — the loader silently skipped it;
 *  - the extension is there but a handler is missing — `{ block }` will never be
 *    produced, which is the silent-success shape of F9/#620.
 */
export function verifyGuardLoaded(loader: GuardLoaderView, guardPath: string): void {
	let reported: ReturnType<GuardLoaderView["getExtensions"]>;
	try {
		reported = loader.getExtensions();
	} catch (error) {
		throw refusal(`resolved ${guardPath}, but the resource loader could not report its extensions: ${(error as Error).message}`);
	}
	const errors = reported.errors ?? [];
	const failed = errors.find((entry) => samePath(entry.path, guardPath));
	if (failed !== undefined) {
		throw refusal(`resolved ${guardPath}, but it FAILED TO LOAD: ${failed.error}`);
	}
	const loaded = (reported.extensions ?? []).find((extension) =>
		extensionPaths(extension).some((advertised) => samePath(advertised, guardPath)),
	);
	if (loaded === undefined) {
		throw refusal(
			`resolved ${guardPath}, but the resource loader did not load it as an extension — no registered guard means no enforcement`,
		);
	}
	const missing = REQUIRED_GUARD_HANDLERS.filter((handler) => {
		const registered = loaded.handlers?.get(handler);
		return registered === undefined || registered.length === 0;
	});
	if (missing.length > 0) {
		throw refusal(
			`resolved ${guardPath} and loaded it, but it registered no ${missing.join(" and no ")} handler — a required guard must register both: the block enforces, the reminder covers the shell blind spot`,
		);
	}
}

/**
 * The loaded-guard marker's shape: guard directory basename → how many LIVE
 * registrations this process holds. It is the ONLY channel from a loaded
 * extension back to the conductor's start-up warning, and nothing else in this
 * repository uses a global (ADR 0029).
 *
 * A COUNT, not a set, because more than one loader can import the same guard in
 * one process (the conductor's own runtime, plus every background delegation). A
 * plain set would be erased by whichever instance shut down first — a background
 * child's shutdown would blank the conductor's marker, and `/reload` would blank
 * it for the instant between the old runner's shutdown and the new load. The guard
 * factory increments AFTER its handlers are armed; its `session_shutdown` handler
 * decrements and deletes at zero (`/reload` emits shutdown to the OLD runner, so
 * the pair nets to unchanged).
 *
 * A guard that never arms cannot write it, which is exactly what makes its
 * absence meaningful. Missing or foreign marker ⇒ empty counts (never a throw):
 * the warning is a sensor, not a new fault.
 */
export function readLoadedGuardCounts(): ReadonlyMap<string, number> {
	const marker = (globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)];
	if (!(marker instanceof Map)) return new Map<string, number>();
	const counts = new Map<string, number>();
	for (const [name, count] of marker as Map<unknown, unknown>) {
		// A foreign writer may leave anything under the key; only a positive count names a guard.
		if (typeof name === "string" && typeof count === "number" && count > 0) counts.set(name, count);
	}
	return counts;
}

/**
 * The names whose count is positive — "present" for every caller that only asks
 * whether a guard is armed. Derived from {@link readLoadedGuardCounts} so the two
 * can never disagree about what presence means.
 */
export function readLoadedGuards(): ReadonlySet<string> {
	return new Set(readLoadedGuardCounts().keys());
}

/**
 * The conductor-start warning text, or `null` when there is nothing to say.
 *
 * SILENT unless all three hold: process checks are on for this project, a guard
 * is named (not absent, not `"none"`), and that name is missing from the
 * loaded-guard marker. The silence for `"none"`/absent is the contract — a
 * project that did not opt in must never see our process machinery.
 */
export function missingGuardWarning(cwd: string | undefined): string | null {
	const named = readRequiredGuard(cwd);
	if (named === null) return null;
	if (!readProcessChecks(cwd)) return null;
	if ((readLoadedGuardCounts().get(named) ?? 0) > 0) return null;
	// The consequence must be the TRUE one (review of PR #627, F1): a background
	// delegation loads this guard EXPLICITLY from its absolute path, so it is
	// guarded whether or not this conductor's own session is. What is missing is
	// the conductor's own enforcement, and that is what the text must say.
	return (
		`${SETTING} names "${named}", but no extension named "${named}" registered its handlers in this process, ` +
		`so THIS conductor session is not guarded — its own write/edit calls are not checked. ` +
		`Background delegations are still guarded: each one loads .pi/extensions/${named}/index.ts explicitly. ` +
		`To guard this session too, enable project extensions and trust this project (or remove the setting).`
	);
}

/**
 * `missingGuardWarning`, latched: the returned closure answers on the first
 * `session_start` that has something to say and `null` forever after. The latch
 * is per closure, and the composition root builds one per extension invocation —
 * so it is once per process for the surface that matters, and never twice for one.
 * One flag, no repeats — the warning exists to end a silence, not to fill the log
 * on every session switch.
 */
export function createGuardStartNotice(): (cwd: string | undefined) => string | null {
	let emitted = false;
	return (cwd) => {
		if (emitted) return null;
		const warning = missingGuardWarning(cwd);
		if (warning !== null) emitted = true;
		return warning;
	};
}
