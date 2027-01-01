// Purpose: The spawn seam for the shipped scratch root — resolves, creates, prunes and settles one run's directory.
/**
 * brl-subagent — the scratch root at the spawn seam (issue #511, U2)
 *
 * WHY THIS MODULE EXISTS. `scratch-root.ts` (U1) decides WHERE a scratch path is
 * allowed to live and how one is created safely; it creates nothing on its own.
 * This module is the one caller that turns that verdict into a run's directory
 * on the way to a spawn, so the two execution surfaces cannot disagree about
 * the shape of a run's scratch:
 *
 *   - FOREGROUND — `runner.ts` (`runSubagent`), the chokepoint every blocking
 *     dispatch passes through: single, chain, parallel, graph, and the timeout
 *     retry. The child is a real `pi` subprocess, so the directory rides its
 *     environment as `BRL_SCRATCH` (an `envOverrides` entry, which `getSafeEnv`
 *     applies LAST — so a value inherited from the parent process is replaced,
 *     never trusted).
 *   - BACKGROUND — `session-manager.ts` (`spawnBackgroundSession`), the single
 *     place a background agent record and run entry are created: single,
 *     fan-out and the transport retry all funnel through it. A background agent
 *     is an IN-PROCESS SDK session, not a subprocess — there is no per-run child
 *     environment to set (the SDK builds the shell env from `process.env` at
 *     command time, so a per-run value there would be process-global and racy).
 *     The directory and the run record's `scratchDir` are therefore the whole
 *     carrier on that surface.
 *
 * WHY THE SEAM IS NOT IN THE PREFLIGHT OR A BACKGROUND-ONLY TAIL. The
 * foreground path deliberately skips the preflight, so a decision made there
 * would miss every blocking dispatch; and resolving inside the background tail
 * would miss the foreground one. Both surfaces call THIS module at their own
 * spawn point instead.
 *
 * THE INVARIANT, stated once: by the time a child starts, `<root>/runs/<runId>`
 * exists at 0700 and the child's environment carries that absolute path as
 * `BRL_SCRATCH`. A refusal is named and PRE-SPAWN: the caller gets the code and
 * message and no child starts (`runner.ts` returns the refusal as a failed
 * result; `session-manager.ts` throws before the agent record exists, and its
 * callers translate that into their ordinary spawn-failure shape).
 *
 * THE RESOLVER NEVER READS `BRL_SCRATCH`. `resolveRoot` reads `HOME` /
 * `LOCALAPPDATA` only, so a child cannot steer its own root — and because
 * `BRL_SCRATCH` is deliberately NOT in `getSafeEnv`'s allowlist, a nested child
 * resolves its OWN root instead of inheriting its parent's (the parent's value
 * is a path the parent chose; the grandchild's run is a different directory).
 *
 * BEST-EFFORT, NAMED AS SUCH. Two operations here can fail without failing the
 * spawn: the retention prune (`pruneRuns` reports, never throws) and the settle
 * marker (`markRunDone`); both log and continue. Resolution and creation are the
 * opposite — they are named refusals that stop the spawn.
 */

import { createLogger, type Logger } from "./logging";
import {
	auditLogPath,
	contractManifestPath,
	contractResultPath,
	ensureAuditDir,
	ensureContractParent,
	ensurePolicyParent,
	ensureRunDir,
	ensureSandboxManifestParent,
	ensureWorkflowsDir,
	ensureWorktreeParent,
	markRunDone,
	pruneAuditLogs,
	pruneContracts,
	prunePolicyManifests,
	pruneRuns,
	resolveRoot,
	sandboxManifestPath,
	policyEventsPath,
	policyManifestPath,
	workflowRecordPath,
	worktreeDirPath,
	type RootOptions,
	type RootWarningKind,
	type ScratchRootCode,
} from "./scratch-root";

/**
 * The child environment key carrying the run's scratch directory. Set through
 * `envOverrides` (applied last by `getSafeEnv`), never allowlisted: an
 * inherited value must be REPLACED, and a grandchild must resolve its own.
 */
export const SCRATCH_ENV_KEY = "BRL_SCRATCH";

/**
 * Foreground environment key carrying the `0o600` runtime policy manifest path
 * to `policy-runtime-extension.ts`. Stripped from child `bash` environments.
 */
export const POLICY_RUNTIME_ENV_KEY = "BRL_POLICY_RUNTIME";

/**
 * The logger for a seam whose caller has none to pass (`createUnitRun` writes a
 * run record before any mode's logger is threaded through). Mirrors
 * `runner.ts`'s `fallbackLog`: a diagnostic the caller could not instrument
 * still has somewhere to land, and it is never dropped silently.
 */
const fallbackLog = createLogger("scratch");

/**
 * `prepareRunScratch`'s verdict: the run's directory, or the resolver's named
 * refusal. The `ok: false` arm carries the U1 code verbatim — one taxonomy, so
 * the caller, the message and the tests cannot drift.
 */
export type RunScratch =
	| { ok: true; root: string; runDir: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `prepareWorktreeParent`'s verdict: `<root>/worktrees` ensured at 0700, plus the uncreated `<runId>` target path. */
export type WorktreeParent =
	| { ok: true; root: string; worktreesDir: string; worktreePath: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `prepareSandboxManifestParent`'s verdict: `<root>/sandbox` ensured at 0700, plus the `<runId>.json` manifest path. */
export type SandboxManifestParent =
	| { ok: true; root: string; sandboxDir: string; manifestPath: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `prepareContractParent`'s verdict: `<root>/contracts` ensured at 0700, plus manifest and result paths. */
export type ContractParent =
	| { ok: true; root: string; contractsDir: string; manifestPath: string; resultPath: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `preparePolicyRuntimeParent`'s verdict: `<root>/policy` at 0700 plus manifest and event sidecar paths. */
export type PolicyRuntimeParent =
	| {
			ok: true;
			root: string;
			policyDir: string;
			manifestPath: string;
			eventsPath: string;
			created: string[];
		}
	| { ok: false; code: ScratchRootCode; message: string };

/** `prepareAuditLogTarget`'s verdict: `<root>/audit` ensured at 0700, plus this run's log path. */
export type AuditLogTarget =
	| { ok: true; root: string; auditDir: string; path: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `resolveAuditLogPath`'s verdict: validated `<root>/audit/<runId>.jsonl` path, no creation. */
export type ResolvedAuditLogPath =
	| { ok: true; root: string; path: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `prepareWorkflowsDir`'s verdict: `<root>/workflows` ensured at 0700. */
export type WorkflowsDir =
	| { ok: true; root: string; workflowsDir: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** `resolveWorkflowRecordPath`'s verdict: validated `<root>/workflows/<workflowId>.json` path. */
export type WorkflowRecordTarget =
	| { ok: true; root: string; path: string }
	| { ok: false; code: ScratchRootCode; message: string };

/** What a caller may inject. Production passes nothing but the logger. */
export interface PrepareScratchOptions {
	/** The seam's own sink. Absent falls back to the module logger. */
	log?: Logger;
	/**
	 * Root-resolution inputs, injected by tests only (`home` is the one that
	 * moves the layout). Production lets `resolveRoot` read the real environment.
	 */
	root?: RootOptions;
	/**
	 * The retention sweep, injected by tests only. Production uses `pruneRuns`;
	 * the injection exists so the containment below (a throwing sweep must not
	 * fail a spawn) is asserted against a sweep that really throws, rather than
	 * claimed from `pruneRuns`'s own best-effort contract.
	 */
	prune?: typeof pruneRuns;
	/** Stale output-contract cleanup sweep, injected by tests only (production uses `pruneContracts`). */
	pruneContracts?: typeof pruneContracts;
	/** Stale audit-log cleanup sweep, injected by tests only (production uses `pruneAuditLogs`). */
	pruneAuditLogs?: typeof pruneAuditLogs;
	/** Stale policy manifest/event cleanup sweep, injected by tests only. */
	prunePolicyManifests?: typeof prunePolicyManifests;
}

// ---------------------------------------------------------------------------
// Test-only redirects (mirroring __setStorageDir / __setRegistryDir)
// ---------------------------------------------------------------------------

/**
 * A test-only root redirect. The suites that exercise a spawn cannot thread
 * `RootOptions` through `runSubagent`/`spawnBackgroundSession`, and they must
 * not write into the developer's real cache root. When set, the root is used
 * AS GIVEN — `ensureRunDir` still validates the chain and creates at 0700, so
 * the seam's guarantees are unchanged; only the platform map is bypassed.
 *
 * `createTempEnv` points this at a throwaway directory per test, so no suite
 * creates anything under the real `$HOME`.
 */
let rootRedirect: string | undefined;

/** TEST-ONLY: resolve every run's scratch under `root` instead of the platform cache. */
export function __setScratchRoot(root: string | undefined): void {
	rootRedirect = root;
}

/** TEST-ONLY: forget the once-per-process root advisory. */
export function __resetScratchWarning(): void {
	warnedRoot.clear();
}

// ---------------------------------------------------------------------------
// The root advisory — once per process, never once per run
// ---------------------------------------------------------------------------

/**
 * The advisory KINDS already emitted, not one boolean. The resolver can carry two different warnings
 * (a `tmpfs` mount and a group/other-writable ancestor, or both joined into one string), and a single
 * flag would let the first kind swallow the second: the process would learn about the writable parent
 * only if it happened to be resolved first. Keyed by kind rather than by text, because the mount
 * sentence legitimately changes wording once the root exists (see `ROOT_WARNING_KINDS`).
 */
const warnedRoot = new Set<RootWarningKind>();

/**
 * One line per advisory KIND per process: a fan-out of twenty units prints one line, never twenty. A
 * report can carry both kinds at once, and then that ONE line carries both sentences; a kind already
 * reported never re-logs on its own, which is the whole point of keying on kinds rather than on one
 * boolean — a single flag would let the first kind swallow the second.
 */
function warnRootOnce(warning: string, kinds: readonly RootWarningKind[], log: Logger): void {
	const fresh = kinds.filter((kind) => !warnedRoot.has(kind));
	if (fresh.length === 0) return;
	for (const kind of fresh) warnedRoot.add(kind);
	log.warn(`scratch root: ${warning}`);
}

// ---------------------------------------------------------------------------
// The seam
// ---------------------------------------------------------------------------

/**
 * Resolve the root, create `<root>/runs/<runId>` at 0700, and prune settled
 * runs — the one call both spawn surfaces make.
 *
 * Order matters. Resolution comes first (a refusal there means nothing is
 * created), then creation (`ensureRunDir` validates the chain before and after),
 * then the sweep (which must never see the current run as prunable, hence
 * `exclude`). Pruning AFTER creation is what makes `exclude` meaningful: the
 * directory it protects is the one that was just made.
 *
 * A prune failure is contained here, not by the caller: a retention sweep that
 * cannot delete a directory is a cache that grows, never a spawn that fails.
 */
function resolveScratchRoot(
	options: PrepareScratchOptions,
	log: Logger,
): { ok: true; root: string } | { ok: false; code: ScratchRootCode; message: string } {
	// Precedence, stated once: an EXPLICIT injection wins (the module's own
	// tests), then the suite-level redirect (`createTempEnv`, the global test
	// setup), then the resolver's real defaults — the production path.
	const resolved =
		options.root !== undefined
			? resolveRoot(options.root)
			: rootRedirect !== undefined
				? { ok: true as const, root: rootRedirect }
				: resolveRoot();
	if (!resolved.ok) {
		log.warn(`scratch root: refusing the spawn (${resolved.code}) — ${resolved.message}`);
		return { ok: false, code: resolved.code, message: resolved.message };
	}
	if (resolved.warning !== undefined) warnRootOnce(resolved.warning, resolved.warningKinds ?? [], log);
	return { ok: true, root: resolved.root };
}

export function prepareRunScratch(runId: string, options: PrepareScratchOptions = {}): RunScratch {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const run = ensureRunDir(resolved.root, runId, options.root?.platform ? { platform: options.root.platform } : {});
	if (!run.ok) {
		log.warn(`scratch run dir: refusing the spawn (${run.code}) — ${run.message}`);
		return { ok: false, code: run.code, message: run.message };
	}

	pruneSettled(run.root, run.runDir, log, options.prune ?? pruneRuns);
	const audit = auditLogPath(run.root, runId);
	bestEffortPrune(run.root, log, () =>
		(options.pruneAuditLogs ?? pruneAuditLogs)(run.root, { exclude: audit.ok ? [audit.path] : [] }),
	);
	return { ok: true, root: run.root, runDir: run.runDir };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`), validate `runId`, and
 * create `<root>/worktrees` at `0700` WITHOUT pre-creating `<runId>` so
 * `git worktree add` owns creating the leaf directory.
 */
export function prepareWorktreeParent(runId: string, options: PrepareScratchOptions = {}): WorktreeParent {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const target = worktreeDirPath(resolved.root, runId);
	if (!target.ok) {
		log.warn(`scratch worktree dir: refusing the spawn (${target.code}) — ${target.message}`);
		return { ok: false, code: target.code, message: target.message };
	}

	const parent = ensureWorktreeParent(resolved.root, options.root?.platform ? { platform: options.root.platform } : {});
	if (!parent.ok) {
		log.warn(`scratch worktree parent: refusing the spawn (${parent.code}) — ${parent.message}`);
		return { ok: false, code: parent.code, message: parent.message };
	}

	return { ok: true, root: parent.root, worktreesDir: parent.worktreesDir, worktreePath: target.path };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`), validate `runId`, and
 * create `<root>/sandbox` at `0700` so per-run `0600` sandbox policy manifests
 * live outside `<root>/runs/<runId>`.
 */
export function prepareSandboxManifestParent(
	runId: string,
	options: PrepareScratchOptions = {},
): SandboxManifestParent {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const target = sandboxManifestPath(resolved.root, runId);
	if (!target.ok) {
		log.warn(`scratch sandbox manifest: refusing the spawn (${target.code}) — ${target.message}`);
		return { ok: false, code: target.code, message: target.message };
	}

	const parent = ensureSandboxManifestParent(
		resolved.root,
		options.root?.platform ? { platform: options.root.platform } : {},
	);
	if (!parent.ok) {
		log.warn(`scratch sandbox parent: refusing the spawn (${parent.code}) — ${parent.message}`);
		return { ok: false, code: parent.code, message: parent.message };
	}

	return { ok: true, root: parent.root, sandboxDir: parent.sandboxDir, manifestPath: target.path };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`), validate `runId`, and create
 * `<root>/contracts` at `0700` so per-run `0600` output-contract manifests and result sidecars
 * live outside `<runScratchDir>` (sandboxed tools cannot tamper with them).
 */
export function prepareContractParent(
	runId: string,
	options: PrepareScratchOptions = {},
): ContractParent {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const manifest = contractManifestPath(resolved.root, runId);
	if (!manifest.ok) {
		log.warn(`scratch contract manifest: refusing the spawn (${manifest.code}) — ${manifest.message}`);
		return { ok: false, code: manifest.code, message: manifest.message };
	}
	const result = contractResultPath(resolved.root, runId);
	if (!result.ok) {
		log.warn(`scratch contract result: refusing the spawn (${result.code}) — ${result.message}`);
		return { ok: false, code: result.code, message: result.message };
	}
	const parent = ensureContractParent(
		resolved.root,
		options.root?.platform ? { platform: options.root.platform } : {},
	);
	if (!parent.ok) {
		log.warn(`scratch contract parent: refusing the spawn (${parent.code}) — ${parent.message}`);
		return { ok: false, code: parent.code, message: parent.message };
	}

	const sweepContracts = options.pruneContracts ?? pruneContracts;
	bestEffortPrune(parent.root, log, () =>
		sweepContracts(parent.root, { exclude: [manifest.path, result.path] }),
	);

	return {
		ok: true,
		root: parent.root,
		contractsDir: parent.contractsDir,
		manifestPath: manifest.path,
		resultPath: result.path,
	};
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`), validate `runId`, and create
 * `<root>/policy` at `0700` so per-run `0600` runtime policy manifests and event sidecars
 * live outside `<runScratchDir>`.
 */
export function preparePolicyRuntimeParent(
	runId: string,
	options: PrepareScratchOptions = {},
): PolicyRuntimeParent {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;
	const manifest = policyManifestPath(resolved.root, runId);
	if (!manifest.ok) {
		log.warn(`scratch policy manifest: refusing the spawn (${manifest.code}) — ${manifest.message}`);
		return { ok: false, code: manifest.code, message: manifest.message };
	}
	const events = policyEventsPath(resolved.root, runId);
	if (!events.ok) {
		log.warn(`scratch policy events: refusing the spawn (${events.code}) — ${events.message}`);
		return { ok: false, code: events.code, message: events.message };
	}
	const parent = ensurePolicyParent(
		resolved.root,
		options.root?.platform ? { platform: options.root.platform } : {},
	);
	if (!parent.ok) {
		log.warn(`scratch policy parent: refusing the spawn (${parent.code}) — ${parent.message}`);
		return { ok: false, code: parent.code, message: parent.message };
	}
	bestEffortPrune(parent.root, log, () =>
		(options.prunePolicyManifests ?? prunePolicyManifests)(parent.root, {
			exclude: [manifest.path, events.path],
		}),
	);
	return {
		ok: true,
		root: parent.root,
		policyDir: parent.policyDir,
		manifestPath: manifest.path,
		eventsPath: events.path,
		created: parent.created,
	};
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`) and validate `<root>/audit/<runId>.jsonl`
 * WITHOUT creating directories on disk. Read-side seam for compliance reports.
 */
export function resolveAuditLogPath(
	runId: string,
	options: PrepareScratchOptions = {},
): ResolvedAuditLogPath {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;
	const target = auditLogPath(resolved.root, runId);
	if (!target.ok) return { ok: false, code: target.code, message: target.message };
	return { ok: true, root: resolved.root, path: target.path };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`), validate `runId`, create `<root>/audit`
 * at `0700`, and prune stale audit logs — never the current run's file. Audit logs live outside
 * `<root>/runs/<runId>` so sandboxed tools cannot tamper with or delete their own trail.
 */
export function prepareAuditLogTarget(
	runId: string,
	options: PrepareScratchOptions = {},
): AuditLogTarget {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;
	const target = auditLogPath(resolved.root, runId);
	if (!target.ok) {
		log.warn(`scratch audit log: refusing the target (${target.code}) — ${target.message}`);
		return { ok: false, code: target.code, message: target.message };
	}
	const parent = ensureAuditDir(
		resolved.root,
		options.root?.platform ? { platform: options.root.platform } : {},
	);
	if (!parent.ok) {
		log.warn(`scratch audit dir: unavailable (${parent.code}) — ${parent.message}`);
		return { ok: false, code: parent.code, message: parent.message };
	}
	bestEffortPrune(parent.root, log, () =>
		(options.pruneAuditLogs ?? pruneAuditLogs)(parent.root, { exclude: [target.path] }),
	);
	return { ok: true, root: parent.root, auditDir: parent.auditDir, path: target.path };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`) and create `<root>/workflows` at `0700`
 * so durable workflow checkpoint records live inside the owner-only scratch root.
 */
export function prepareWorkflowsDir(options: PrepareScratchOptions = {}): WorkflowsDir {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const dir = ensureWorkflowsDir(
		resolved.root,
		options.root?.platform ? { platform: options.root.platform } : {},
	);
	if (!dir.ok) {
		log.warn(`scratch workflows dir: unavailable (${dir.code}) — ${dir.message}`);
		return { ok: false, code: dir.code, message: dir.message };
	}

	return { ok: true, root: dir.root, workflowsDir: dir.workflowsDir };
}

/**
 * Resolve the scratch root (honoring `__setScratchRoot`) and validate `<root>/workflows/<workflowId>.json`
 * without creating directories on disk.
 */
export function resolveWorkflowRecordPath(
	workflowId: string,
	options: PrepareScratchOptions = {},
): WorkflowRecordTarget {
	const log = options.log ?? fallbackLog;
	const resolved = resolveScratchRoot(options, log);
	if (!resolved.ok) return resolved;

	const target = workflowRecordPath(resolved.root, workflowId);
	if (!target.ok) return target;

	return { ok: true, root: resolved.root, path: target.path };
}

/** The retention sweep: report what it removed, never throw, never fail the spawn. */
function pruneSettled(root: string, runDir: string, log: Logger, sweep: typeof pruneRuns): void {
	bestEffortPrune(root, log, () => sweep(root, { exclude: runDir }));
}

function bestEffortPrune(root: string, log: Logger, sweep: () => { removed: string[]; kept: string[] }): void {
	try {
		const pruned = sweep();
		if (pruned.removed.length > 0) {
			log.debug("scratch root: pruned settled scratch artifacts", {
				root,
				removed: pruned.removed.length,
				kept: pruned.kept.length,
			});
		}
	} catch (error) {
		// The sweeps report rather than throw by construction; this belt covers
		// a future edit of that contract, because a sweep is never worth a run.
		log.warn("scratch root: prune failed — the spawn continues", {
			root,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

// ---------------------------------------------------------------------------
// The settle marker
// ---------------------------------------------------------------------------

/**
 * Write the run's settle marker (`.done`) on a terminal path: done, failed or
 * killed. Best-effort by contract — a marker that cannot be written is logged
 * and the run's outcome is untouched, because retention is an optimization and
 * boundedness is not this function's business.
 *
 * A run without a `scratchDir` (a pre-U2 record, or one whose preparation was
 * refused before anything was created) is a no-op: there is no directory to
 * mark, and a `.done` written beside a directory that does not exist would be a
 * marker for nothing.
 */
export function markSettled(run: { id?: string; scratchDir?: string }, log?: Logger): void {
	if (run.scratchDir === undefined) return;
	const sink = log ?? fallbackLog;
	try {
		const marked = markRunDone(run.scratchDir);
		if (!marked.ok) {
			sink.warn("scratch root: settle marker not written — the run's outcome is unchanged", {
				runId: run.id,
				runDir: run.scratchDir,
				code: marked.code,
				error: marked.message,
			});
		}
	} catch (error) {
		sink.warn("scratch root: settle marker threw — the run's outcome is unchanged", {
			runId: run.id,
			runDir: run.scratchDir,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
