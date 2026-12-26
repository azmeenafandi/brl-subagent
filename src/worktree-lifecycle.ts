// Purpose: Shared managed worktree lifecycle — outputFile re-anchoring, setup, retry handoff, policy settlement (with merge mutex), and superseded retirement.
/**
 * Managed git worktree lifecycle coordinator (Issue #684).
 *
 * Single orchestrator shared by foreground runs, background runs, transport
 * auto-retries, and (Unit 3) parallel/fan-out runs. Imports ZERO
 * `node:child_process`: every git operation goes through `src/git.ts` (or
 * injected `WorktreeLifecycleDeps` in tests), and dependency sharing goes
 * through pure-`fs` `src/worktree-provision.ts`.
 */

import type { Logger } from "./logging";
import type { ProcessOwner, WorktreePolicy } from "./types";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
	addWorktree,
	captureDiff,
	captureWorkingDiff,
	commitAll,
	deleteBranch,
	getCommitSha,
	getHeadState,
	hasUncommittedChanges,
	mergeBranchIntoRepo,
	mergeRefIntoWorktree,
	newWorkBranchName,
	pruneWorktrees,
	removeWorktree,
	type HeadState,
} from "./git";
import { readWorktreeShare } from "./project-flags";
import { prepareWorktreeParent, type PrepareScratchOptions, type WorktreeParent } from "./scratch-spawn";
import {
	inspectWorktreeAncestors,
	provisionWorktreeShares,
	unlinkWorktreeShares,
	type ProvisionWorktreeSharesResult,
} from "./worktree-provision";
import {
	cleanupRecordedWorktree,
	clearWorktreeState,
	WORKTREE_STATE_VERSION,
	writeWorktreeState,
	type WorktreeCleanupDeps,
	type WorktreeCleanupResult,
	type WorktreeRecord,
} from "./worktree-state";

/** Live handle for one managed worktree run. */
export interface WorktreeHandle {
	runId: string;
	repoRoot: string;
	worktreePath: string;
	effectiveCwd: string;
	relativeCwd: string;
	workBranch: string;
	base: HeadState;
	/** Optional upstream commit SHA/branch this worktree branched from (chain/graph worktree chaining). */
	baseRef?: string;
	sharedLinks: string[];
	worktreePolicy?: WorktreePolicy;
	dryRun?: boolean;
	settled: boolean;
}

/** Injected fs/git/state/provision dependencies for full unit testability. */
export interface WorktreeLifecycleDeps extends WorktreeCleanupDeps {
	prepareWorktreeParent(runId: string, options?: PrepareScratchOptions): WorktreeParent;
	newWorkBranchName(): string;
	getHeadState(cwd: string): HeadState;
	getCommitSha(cwd: string, ref?: string): string | undefined;
	addWorktree(
		repoRoot: string,
		worktreePath: string,
		branch: string,
		baseSha: string,
	): { ok: true; path: string; branch: string } | { ok: false; error: string };
	captureDiff(cwd: string, baseSha: string): { ok: true; diff: string } | { ok: false; error: string };
	captureWorkingDiff(cwd: string): string | undefined;
	deleteBranch(cwd: string, branch: string): { ok: true } | { ok: false; error: string };
	mergeBranchIntoRepo(
		repoRoot: string,
		branch: string,
	): { ok: true } | { ok: false; error: string; conflicted?: boolean };
	mergeRefIntoWorktree(
		worktreePath: string,
		ref: string,
	): { ok: true; sha?: string } | { ok: false; error: string; conflicted?: boolean };
	readWorktreeShare(cwd: string | undefined): string[];
	provisionWorktreeShares(
		repoRoot: string,
		worktreePath: string,
		entries: readonly string[],
	): ProvisionWorktreeSharesResult;
	writeWorktreeState(record: WorktreeRecord): boolean;
	clearWorktreeState(runId: string): void;
}

/** Default production cleanup deps for `cleanupRecordedWorktree` / `retireSupersededWorktree`. */
export function defaultWorktreeCleanupDeps(): WorktreeCleanupDeps {
	return {
		pathExists: existsSync,
		unlinkSharedLinks: unlinkWorktreeShares,
		hasUncommittedChanges,
		commitAll,
		removeWorktree,
		pruneWorktrees,
		deleteBranch,
	};
}

function resolveLifecycleDeps(overrides?: Partial<WorktreeLifecycleDeps>): WorktreeLifecycleDeps {
	return {
		...defaultWorktreeCleanupDeps(),
		prepareWorktreeParent,
		newWorkBranchName,
		getHeadState,
		getCommitSha,
		addWorktree,
		captureDiff,
		captureWorkingDiff,
		deleteBranch,
		mergeBranchIntoRepo,
		mergeRefIntoWorktree,
		readWorktreeShare,
		provisionWorktreeShares,
		writeWorktreeState,
		clearWorktreeState,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Settle-only per-repoRoot merge mutex (`worktreeMergeLocks`)
// ---------------------------------------------------------------------------

/**
 * Short settle-only per-`repoRoot` mutex serializing ONLY the `auto-merge`
 * critical section (removeWorktree -> host check -> mergeBranchIntoRepo ->
 * deleteBranch). Never held during subagent execution.
 */
const worktreeMergeLocks = new Map<string, Promise<void>>();

/** TEST-ONLY: clear any held merge locks between test cases. */
export function __testResetWorktreeMergeLocks(): void {
	worktreeMergeLocks.clear();
}

async function withWorktreeMergeLock<T>(repoRoot: string, fn: () => Promise<T> | T): Promise<T> {
	const lockKey = canonicalOrResolve(repoRoot);
	const prev = worktreeMergeLocks.get(lockKey) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const tail = prev.then(() => gate);
	worktreeMergeLocks.set(lockKey, tail);
	await prev;
	try {
		return await fn();
	} finally {
		if (worktreeMergeLocks.get(lockKey) === tail) {
			worktreeMergeLocks.delete(lockKey);
		}
		release();
	}
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function canonicalOrResolve(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

function isEscapingRelative(rel: string): boolean {
	return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

function fsErrorCode(err: unknown): string {
	return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
		? (err as { code: string }).code
		: "";
}

/**
 * Map a host `outputFile` (absolute or relative to `hostCwd`) to its matching
 * relative path inside `worktreeEffectiveCwd`, walking existing ancestors and
 * leaf via `inspectWorktreeAncestors` + `lstatSync` so writes cannot escape
 * through a `worktreeShare` or tracked symlink into the host checkout.
 */
export function reanchorOutputFile(
	hostCwd: string,
	resolvedOutputFile: string | undefined,
	worktreeEffectiveCwd: string,
): string | undefined {
	if (resolvedOutputFile === undefined) return undefined;
	if (resolvedOutputFile.includes("\0")) {
		throw new Error("outputFile contains a NUL byte and cannot be re-anchored into the worktree.");
	}

	const resolvedHost = resolve(hostCwd);
	const absOutput = resolve(resolvedHost, resolvedOutputFile);
	let rel = relative(resolvedHost, absOutput);
	if (rel === "" || isEscapingRelative(rel)) {
		const canonHost = canonicalOrResolve(resolvedHost);
		const canonOutput = resolve(canonHost, resolvedOutputFile);
		rel = relative(canonHost, canonOutput);
	}
	if (rel === "" || isEscapingRelative(rel)) {
		throw new Error("outputFile resolves outside the host working directory and cannot be re-anchored into the worktree.");
	}

	const segments = rel.split(/[\\/]+/).filter(Boolean);
	if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
		throw new Error("Re-anchored outputFile escapes the worktree directory.");
	}

	let realWorktree: string | undefined;
	try {
		realWorktree = realpathSync(worktreeEffectiveCwd);
	} catch (err) {
		if (fsErrorCode(err) !== "ENOENT") {
			throw new Error(
				`Cannot resolve worktree directory for outputFile: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (realWorktree !== undefined) {
		const ancestors = inspectWorktreeAncestors(realWorktree, segments);
		if (ancestors.kind === "escaped") {
			throw new Error(`Re-anchored outputFile escapes the worktree directory (${ancestors.reason}).`);
		}
		if (ancestors.kind === "not-dir") {
			throw new Error(`Re-anchored outputFile has a non-directory parent inside the worktree (${ancestors.reason}).`);
		}
		if (ancestors.kind === "io-error") {
			throw new Error(
				`Cannot inspect outputFile path inside worktree: ${
					ancestors.error instanceof Error ? ancestors.error.message : String(ancestors.error)
				}`,
			);
		}

		if (ancestors.allParentsExist) {
			let leafStat: ReturnType<typeof lstatSync> | undefined;
			try {
				leafStat = lstatSync(ancestors.destPath);
			} catch (err) {
				if (fsErrorCode(err) !== "ENOENT") {
					throw new Error(
						`Cannot inspect outputFile target inside worktree: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
			if (leafStat?.isSymbolicLink()) {
				throw new Error("Re-anchored outputFile targets a symlink inside the worktree.");
			}
		}

		return ancestors.destPath;
	}

	const anchored = resolve(worktreeEffectiveCwd, ...segments);
	const verifyRel = relative(resolve(worktreeEffectiveCwd), anchored);
	if (verifyRel === "" || isEscapingRelative(verifyRel)) {
		throw new Error("Re-anchored outputFile escapes the worktree directory.");
	}
	return anchored;
}

// ---------------------------------------------------------------------------
// Prepare & retry handoff
// ---------------------------------------------------------------------------

export interface PrepareWorktreeInput {
	runId: string;
	repoRoot: string;
	hostCwd: string;
	kind: "background" | "foreground";
	worktreePolicy?: WorktreePolicy;
	/** #684 M3: preview mode — record carries dryRun so crash cleanup deletes the branch too. */
	dryRun?: boolean;
	/** #705 M2: optional upstream commit SHA/branch to branch from instead of host HEAD. */
	baseRef?: string;
	owner: ProcessOwner;
	log?: Logger;
}

/**
 * Prepare a new linked worktree for a run:
 *   1. compute `relativeCwd` from `repoRoot` -> `hostCwd`;
 *   2. resolve `<scratch-root>/worktrees/<runId>` via `prepareWorktreeParent`;
 *   3. mint `workBranch`, capture `base = getHeadState(repoRoot)`;
 *   4. write write-ahead `WorktreeRecord` BEFORE `addWorktree`;
 *   5. run `addWorktree` (rolling back cleanly on failure);
 *   6. provision opt-in `brl-subagent.worktreeShare` symlinks and persist `sharedLinks`.
 */
export function prepareWorktreeRun(
	input: PrepareWorktreeInput,
	deps?: Partial<WorktreeLifecycleDeps>,
): WorktreeHandle {
	const d = resolveLifecycleDeps(deps);
	const { runId, repoRoot, hostCwd, kind, worktreePolicy, dryRun, baseRef, owner, log } = input;

	const rawRel = relative(canonicalOrResolve(repoRoot), canonicalOrResolve(hostCwd));
	const relativeCwd = rawRel === "." ? "" : rawRel;
	if (isEscapingRelative(relativeCwd)) {
		throw new Error("Working directory is outside the resolved repository root.");
	}

	const parent = d.prepareWorktreeParent(runId, { log });
	if (!parent.ok) {
		throw new Error(`worktree scratch root unavailable (${parent.code}): ${parent.message}`);
	}

	const workBranch = d.newWorkBranchName();
	const base = d.getHeadState(repoRoot);
	const startRef = baseRef ?? base.sha;
	const record: WorktreeRecord = {
		version: WORKTREE_STATE_VERSION,
		runId,
		repoRoot,
		worktreePath: parent.worktreePath,
		relativeCwd,
		workBranch,
		base,
		kind,
		...(worktreePolicy ? { worktreePolicy } : {}),
		...(dryRun ? { dryRun: true } : {}),
		sharedLinks: [],
		owner,
		createdAt: new Date().toISOString(),
	};

	if (!d.writeWorktreeState(record)) {
		log?.warn("worktree-state record could not be written — crash recovery degraded", {
			runId,
			workBranch,
		});
	}

	const rollback = (sharedLinks: readonly string[] = []): void => {
		try {
			if (sharedLinks.length > 0) d.unlinkSharedLinks(parent.worktreePath, sharedLinks);
		} catch {
			// Best-effort rollback.
		}
		try {
			if (d.pathExists(parent.worktreePath)) d.removeWorktree(repoRoot, parent.worktreePath);
		} catch {
			// Best-effort rollback.
		}
		try {
			d.pruneWorktrees(repoRoot);
		} catch {
			// Best-effort rollback.
		}
		try {
			d.deleteBranch(repoRoot, workBranch);
		} catch {
			// Best-effort rollback.
		}
		d.clearWorktreeState(runId);
	};

	let added: { ok: true; path: string; branch: string } | { ok: false; error: string };
	try {
		added = d.addWorktree(repoRoot, parent.worktreePath, workBranch, startRef);
	} catch (err) {
		rollback();
		throw err;
	}
	if (!added.ok) {
		rollback();
		throw new Error(`Failed to create worktree: ${added.error}`);
	}

	let sharedLinks: string[] = [];
	try {
		const shareEntries = d.readWorktreeShare(repoRoot);
		if (shareEntries.length > 0) {
			const provisioned = d.provisionWorktreeShares(repoRoot, parent.worktreePath, shareEntries);
			sharedLinks = provisioned.sharedLinks;
			for (const warning of provisioned.warnings) {
				log?.warn(warning, { runId, repoRoot });
			}
			if (sharedLinks.length > 0) {
				d.writeWorktreeState({ ...record, sharedLinks });
			}
		}
	} catch (err) {
		rollback(sharedLinks);
		throw err;
	}

	const effectiveCwd = relativeCwd ? join(parent.worktreePath, relativeCwd) : parent.worktreePath;
	if (relativeCwd !== "" && !d.pathExists(effectiveCwd)) {
		rollback(sharedLinks);
		throw new Error(
			`Working directory subdirectory "${relativeCwd}" does not exist in the worktree (it may be untracked in git).`,
		);
	}
	return {
		runId,
		repoRoot,
		worktreePath: parent.worktreePath,
		effectiveCwd,
		relativeCwd,
		workBranch,
		base,
		...(baseRef ? { baseRef } : {}),
		sharedLinks,
		worktreePolicy,
		...(dryRun ? { dryRun: true } : {}),
		settled: false,
	};
}

/**
 * Atomically hand off an existing attempt-1 worktree record to attempt 2:
 * verify the worktree directory still exists on disk, write `<newRunId>.json`
 * preserving `worktreePath`, `workBranch`, `base`, `relativeCwd`, `sharedLinks`,
 * and `worktreePolicy`, then unlink `<oldRecord.runId>.json`.
 */
export function attachExistingWorktree(
	oldRecord: WorktreeRecord,
	newRunId: string,
	owner: ProcessOwner,
	deps?: Partial<WorktreeLifecycleDeps>,
): WorktreeHandle {
	const d = resolveLifecycleDeps(deps);
	if (!d.pathExists(oldRecord.worktreePath)) {
		throw new Error(`Retained worktree path no longer exists for retry reuse (${oldRecord.runId}).`);
	}

	const handedOff: WorktreeRecord = {
		version: WORKTREE_STATE_VERSION,
		runId: newRunId,
		repoRoot: oldRecord.repoRoot,
		worktreePath: oldRecord.worktreePath,
		relativeCwd: oldRecord.relativeCwd,
		workBranch: oldRecord.workBranch,
		base: oldRecord.base,
		kind: oldRecord.kind,
		...(oldRecord.worktreePolicy ? { worktreePolicy: oldRecord.worktreePolicy } : {}),
		...(oldRecord.dryRun ? { dryRun: true } : {}),
		sharedLinks: [...oldRecord.sharedLinks],
		owner,
		createdAt: new Date().toISOString(),
	};

	if (!d.writeWorktreeState(handedOff)) {
		throw new Error(`Failed to persist worktree retry record for ${newRunId}.`);
	}
	d.clearWorktreeState(oldRecord.runId);

	const effectiveCwd = oldRecord.relativeCwd
		? join(oldRecord.worktreePath, oldRecord.relativeCwd)
		: oldRecord.worktreePath;

	return {
		runId: newRunId,
		repoRoot: oldRecord.repoRoot,
		worktreePath: oldRecord.worktreePath,
		effectiveCwd,
		relativeCwd: oldRecord.relativeCwd,
		workBranch: oldRecord.workBranch,
		base: oldRecord.base,
		sharedLinks: [...oldRecord.sharedLinks],
		worktreePolicy: oldRecord.worktreePolicy,
		...(oldRecord.dryRun ? { dryRun: true } : {}),
		settled: false,
	};
}

// ---------------------------------------------------------------------------
// Settlement (idempotent, shared sync + async merge core)
// ---------------------------------------------------------------------------

export interface SettleWorktreeOptions {
	policy: WorktreePolicy;
	failed?: boolean;
	aborted?: boolean;
	retainForTransportRetry?: boolean;
	commitMessage?: string;
	log?: Logger;
	/**
	 * Optional async policy resolver invoked AFTER unlinking shares and capturing
	 * the diff when the run succeeded (used by single foreground to prompt via
	 * `showApprovalDialog` before deciding `auto-merge` vs `diff-and-discard`).
	 */
	resolvePolicy?: (preview: {
		gitDiff: string;
		hasChanges: boolean;
		workBranch: string;
	}) => Promise<WorktreePolicy> | WorktreePolicy;
}

export interface SettleWorktreeResult {
	gitBranch?: string;
	gitDiff?: string;
	/** Commit SHA of the work branch HEAD at settlement (used by chain/graph worktree chaining). */
	commitSha?: string;
	worktreeOutcome: string;
	reusedForRetry?: boolean;
	merged?: boolean;
	discarded?: boolean;
}

const settledResults = new WeakMap<WorktreeHandle, SettleWorktreeResult>();
const inFlightSettlements = new WeakMap<WorktreeHandle, Promise<SettleWorktreeResult>>();

function recordResult(handle: WorktreeHandle, result: SettleWorktreeResult): SettleWorktreeResult {
	settledResults.set(handle, result);
	return result;
}

type PreparedSettle =
	| { done: true; result: SettleWorktreeResult }
	| {
			done: false;
			worktreeExists: boolean;
			commitFailed: boolean;
			gitDiff: string | undefined;
			hasChanges: boolean;
			commitSha: string | undefined;
	  };

/** Steps 1–4 shared by both sync and async settlement. */
function prepareSettle(
	handle: WorktreeHandle,
	opts: SettleWorktreeOptions,
	d: WorktreeLifecycleDeps,
): PreparedSettle {
	if (handle.settled) {
		return {
			done: true,
			result: settledResults.get(handle) ?? {
				gitBranch: handle.workBranch,
				worktreeOutcome: "already-settled",
			},
		};
	}

	// Step 1: Attempt-1 transport drop — retain dir, shares, branch, and record.
	if (opts.retainForTransportRetry && !handle.dryRun) {
		handle.settled = true;
		return {
			done: true,
			result: recordResult(handle, {
				reusedForRetry: true,
				gitBranch: handle.workBranch,
				worktreeOutcome: "retained-for-retry",
			}),
		};
	}

	handle.settled = true;
	const worktreeExists = d.pathExists(handle.worktreePath);

	// Step 2: Unlink sharedLinks fail-closed before any commit/diff/remove.
	if (worktreeExists && handle.sharedLinks.length > 0) {
		try {
			d.unlinkSharedLinks(handle.worktreePath, handle.sharedLinks);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			opts.log?.error("Worktree settle aborted: failed to unlink shared links", {
				runId: handle.runId,
				workBranch: handle.workBranch,
				error: detail,
			});
			return {
				done: true,
				result: recordResult(handle, {
					gitBranch: handle.workBranch,
					worktreeOutcome: `cleanup-failed (${detail})`,
				}),
			};
		}
	}

	// Step 3: Commit dirty edits, falling back to captureWorkingDiff on failure.
	let workingDiff: string | undefined;
	let commitFailed = false;
	let commitSha: string | undefined;
	if (worktreeExists) {
		try {
			if (d.hasUncommittedChanges(handle.worktreePath)) {
				const commitResult = d.commitAll(
					handle.worktreePath,
					opts.commitMessage ?? `brl-subagent ${handle.runId}: worktree work`,
				);
				if (commitResult.ok) {
					commitSha = commitResult.sha;
				} else {
					commitFailed = true;
					opts.log?.warn("Worktree commitAll failed — falling back to captureWorkingDiff", {
						runId: handle.runId,
						error: commitResult.error,
					});
					workingDiff = d.captureWorkingDiff(handle.worktreePath);
				}
			}
		} catch (err) {
			commitFailed = true;
			opts.log?.warn("Worktree dirty-state commit threw — falling back to captureWorkingDiff", {
				runId: handle.runId,
				error: err instanceof Error ? err.message : String(err),
			});
			try {
				workingDiff = d.captureWorkingDiff(handle.worktreePath);
			} catch {
				// Best-effort working diff.
			}
		}
		if (!commitSha && !commitFailed) {
			try {
				commitSha = d.getCommitSha(handle.worktreePath, "HEAD");
			} catch {
				commitSha = undefined;
			}
		}
	}

	// Step 4: Capture committed diff against base.sha and merge with workingDiff.
	let committedDiff: string | undefined;
	if (worktreeExists) {
		try {
			const diffResult = d.captureDiff(handle.worktreePath, handle.base.sha);
			if (diffResult.ok && diffResult.diff.trim().length > 0) {
				committedDiff = diffResult.diff;
			}
		} catch (err) {
			opts.log?.warn("Worktree captureDiff failed", {
				runId: handle.runId,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	const gitDiff =
		workingDiff && committedDiff
			? `${workingDiff}\n${committedDiff}`
			: (workingDiff ?? committedDiff);
	const hasChanges = Boolean(gitDiff && gitDiff.trim().length > 0);

	return { done: false, worktreeExists, commitFailed, gitDiff, hasChanges, commitSha };
}

function removeWorktreeAndPrune(
	handle: WorktreeHandle,
	worktreeExists: boolean,
	d: WorktreeLifecycleDeps,
	log?: Logger,
): { ok: true } | { ok: false; error: string } {
	if (worktreeExists) {
		let removed: { ok: true } | { ok: false; error: string };
		try {
			removed = d.removeWorktree(handle.repoRoot, handle.worktreePath);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
		if (!removed.ok && d.pathExists(handle.worktreePath)) {
			log?.warn("Worktree removeWorktree failed", {
				runId: handle.runId,
				error: removed.error,
			});
			return { ok: false, error: removed.error };
		}
	}
	try {
		d.pruneWorktrees(handle.repoRoot);
	} catch {
		// Best-effort metadata prune.
	}
	return { ok: true };
}

function failClosedOnCommitFailure(
	handle: WorktreeHandle,
	prep: Extract<PreparedSettle, { done: false }>,
	opts: SettleWorktreeOptions,
): SettleWorktreeResult {
	opts.log?.error(
		"Worktree settle failed closed: commitAll failed — keeping dirty worktree and state record for recovery",
		{
			runId: handle.runId,
			workBranch: handle.workBranch,
			worktreePath: handle.worktreePath,
		},
	);
	return recordResult(handle, {
		gitBranch: handle.workBranch,
		gitDiff: prep.gitDiff,
		worktreeOutcome: "cleanup-failed (commit failed)",
	});
}

function finishNonMergeTeardown(
	handle: WorktreeHandle,
	prep: Extract<PreparedSettle, { done: false }>,
	effectivePolicy: WorktreePolicy,
	opts: SettleWorktreeOptions,
	d: WorktreeLifecycleDeps,
	keepBranchReason?: string,
): SettleWorktreeResult {
	// Never force-remove a dirty worktree or clear its recovery record when
	// commitAll failed unless the caller explicitly requested diff-and-discard.
	if (prep.commitFailed && effectivePolicy !== "diff-and-discard") {
		return failClosedOnCommitFailure(handle, prep, opts);
	}

	const removed = removeWorktreeAndPrune(handle, prep.worktreeExists, d, opts.log);
	if (!removed.ok) {
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			gitDiff: prep.gitDiff,
			worktreeOutcome: `cleanup-failed (${removed.error})`,
		});
	}

	// Empty diff -> always remove worktree and delete empty branch.
	if (!prep.hasChanges) {
		try {
			d.deleteBranch(handle.repoRoot, handle.workBranch);
		} catch {
			// Best-effort empty-branch delete.
		}
		d.clearWorktreeState(handle.runId);
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
			worktreeOutcome: "discarded (no changes)",
			discarded: true,
		});
	}

	// Explicit diff-and-discard -> delete branch, return diff.
	if (effectivePolicy === "diff-and-discard") {
		try {
			d.deleteBranch(handle.repoRoot, handle.workBranch);
		} catch {
			// Best-effort branch delete.
		}
		d.clearWorktreeState(handle.runId);
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			gitDiff: prep.gitDiff,
			...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
			worktreeOutcome: "discarded",
			discarded: true,
		});
	}

	// keep-branch (or failed/aborted) -> keep non-empty workBranch.
	d.clearWorktreeState(handle.runId);
	return recordResult(handle, {
		gitBranch: handle.workBranch,
		gitDiff: prep.gitDiff,
		...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
		worktreeOutcome: keepBranchReason ? `kept-branch (${keepBranchReason})` : "kept-branch",
	});
}

function finishAutoMergeCriticalSection(
	handle: WorktreeHandle,
	prep: Extract<PreparedSettle, { done: false }>,
	opts: SettleWorktreeOptions,
	d: WorktreeLifecycleDeps,
): SettleWorktreeResult {
	// Never force-remove a dirty worktree whose edits could not be committed.
	if (prep.commitFailed) {
		return failClosedOnCommitFailure(handle, prep, opts);
	}

	const removed = removeWorktreeAndPrune(handle, prep.worktreeExists, d, opts.log);
	if (!removed.ok) {
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			gitDiff: prep.gitDiff,
			...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
			worktreeOutcome: `cleanup-failed (${removed.error})`,
		});
	}

	const fallback = (reason: string): SettleWorktreeResult => {
		d.clearWorktreeState(handle.runId);
		opts.log?.info("Worktree auto-merge fell back to keep-branch", {
			runId: handle.runId,
			workBranch: handle.workBranch,
			reason,
		});
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			gitDiff: prep.gitDiff,
			...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
			worktreeOutcome: `kept-branch (${reason})`,
		});
	};

	if (handle.base.detached) return fallback("host HEAD was detached at spawn");

	let hostDirty: boolean;
	try {
		hostDirty = d.hasUncommittedChanges(handle.repoRoot);
	} catch (err) {
		return fallback(`host status check failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (hostDirty) return fallback("dirty host tree");

	let currentHead: HeadState;
	try {
		currentHead = d.getHeadState(handle.repoRoot);
	} catch (err) {
		return fallback(`host HEAD check failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (currentHead.detached) return fallback("host HEAD is detached");
	if (currentHead.branch !== handle.base.branch) {
		return fallback(`host branch moved to ${currentHead.branch}`);
	}

	let merged: { ok: true } | { ok: false; error: string; conflicted?: boolean };
	try {
		merged = d.mergeBranchIntoRepo(handle.repoRoot, handle.workBranch);
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return fallback(`merge failed: ${detail}`);
	}
	if (merged.ok) {
		try {
			d.deleteBranch(handle.repoRoot, handle.workBranch);
		} catch {
			// Best-effort branch delete after merge.
		}
		d.clearWorktreeState(handle.runId);
		return recordResult(handle, {
			gitBranch: handle.workBranch,
			gitDiff: prep.gitDiff,
			...(prep.commitSha ? { commitSha: prep.commitSha } : {}),
			worktreeOutcome: "merged",
			merged: true,
		});
	}

	return fallback(merged.conflicted ? "merge conflict" : `merge failed: ${merged.error}`);
}

/**
 * Synchronous settlement for non-merge paths (`failPreStart`, `settleCancelledRetry`,
 * `markTerminalBestEffort`, and crash catch handlers). Never runs `auto-merge`:
 * any `auto-merge` policy degrades to `keep-branch` here.
 */
export function settleWorktreeRunSync(
	handle: WorktreeHandle,
	opts: Omit<SettleWorktreeOptions, "resolvePolicy">,
	deps?: Partial<WorktreeLifecycleDeps>,
): SettleWorktreeResult {
	const d = resolveLifecycleDeps(deps);
	const prep = prepareSettle(handle, opts, d);
	if (prep.done) return prep.result;
	const effectivePolicy: WorktreePolicy = handle.dryRun
		? "diff-and-discard"
		: opts.policy === "auto-merge"
			? "keep-branch"
			: opts.policy;
	return finishNonMergeTeardown(handle, prep, effectivePolicy, opts, d);
}

/**
 * Full async settlement for a managed worktree run (idempotent — concurrent
 * callers share the same in-flight promise and observe the real final result).
 * Serializes ONLY the `auto-merge` critical section behind the short
 * settle-only per-`repoRoot` mutex (`worktreeMergeLocks`).
 */
export function settleWorktreeRun(
	handle: WorktreeHandle,
	opts: SettleWorktreeOptions,
	deps?: Partial<WorktreeLifecycleDeps>,
): Promise<SettleWorktreeResult> {
	const existing = inFlightSettlements.get(handle);
	if (existing) return existing;

	const d = resolveLifecycleDeps(deps);
	const prep = prepareSettle(handle, opts, d);
	if (prep.done) return Promise.resolve(prep.result);

	const promise = (async (): Promise<SettleWorktreeResult> => {
		// Yield one microtask so `inFlightSettlements.set` completes synchronously
		// before `opts.resolvePolicy` executes (guards even reentrant callers).
		await Promise.resolve();
		try {
			let effectivePolicy: WorktreePolicy = handle.dryRun ? "diff-and-discard" : opts.policy;
			if (!opts.failed && !opts.aborted && opts.resolvePolicy && !handle.dryRun) {
				try {
					effectivePolicy = await opts.resolvePolicy({
						gitDiff: prep.gitDiff ?? "",
						hasChanges: prep.hasChanges,
						workBranch: handle.workBranch,
					});
				} catch (err) {
					const detail = err instanceof Error ? err.message : String(err);
					opts.log?.warn("Worktree resolvePolicy threw — falling back to keep-branch", {
						runId: handle.runId,
						workBranch: handle.workBranch,
						error: detail,
					});
					return finishNonMergeTeardown(
						handle,
						prep,
						"keep-branch",
						opts,
						d,
						`policy resolution failed: ${detail}`,
					);
				}
			}

			if (
				!prep.hasChanges ||
				effectivePolicy === "diff-and-discard" ||
				effectivePolicy === "keep-branch" ||
				opts.failed ||
				opts.aborted
			) {
				return finishNonMergeTeardown(handle, prep, effectivePolicy, opts, d);
			}

			// Only `auto-merge` on a succeeded non-empty run enters the short per-repoRoot mutex.
			return withWorktreeMergeLock(handle.repoRoot, () =>
				finishAutoMergeCriticalSection(handle, prep, opts, d),
			);
		} finally {
			inFlightSettlements.delete(handle);
		}
	})();

	inFlightSettlements.set(handle, promise);
	return promise;
}

// ---------------------------------------------------------------------------
// Superseded worktree retirement + failure-report summary formatter
// ---------------------------------------------------------------------------

/**
 * Retire a superseded or abandoned recorded worktree (`retryRunId` replacing an
 * `Interrupted` run, or `scheduleTransportRetry` cleaning up a held attempt-1
 * worktree after attempt 2 failed to spawn). Delegates to `cleanupRecordedWorktree`
 * so `sharedLinks` are unlinked and dirty edits committed before forced removal,
 * never deleting `workBranch`.
 */
export function retireSupersededWorktree(
	oldRunId: string,
	deps?: Partial<WorktreeCleanupDeps>,
	log?: Logger,
): WorktreeCleanupResult {
	const resolvedDeps: WorktreeCleanupDeps = {
		...defaultWorktreeCleanupDeps(),
		...deps,
	};
	const result = cleanupRecordedWorktree(oldRunId, resolvedDeps);
	if (result.status === "cleaned") {
		log?.info("Retired superseded worktree", {
			runId: oldRunId,
			workBranch: result.workBranch,
			committed: result.committed,
			removed: result.removed,
		});
	} else if (result.status === "failed") {
		log?.warn("Failed to retire superseded worktree — leaving record for boot recovery", {
			runId: oldRunId,
			workBranch: result.workBranch,
			error: result.error,
		});
	}
	return result;
}

/**
 * Render the worktree teardown block used on failed/stopped worktree runs in
 * place of the live-cwd `#474` `describeWorktreeState` probe (which would probe
 * either a deleted worktree or an unrelated host checkout).
 */
export function formatWorktreeTeardownSummary(info: {
	gitBranch?: string;
	worktreeOutcome?: string;
}): string {
	const outcome = info.worktreeOutcome ?? "unknown";
	const branchLine = info.gitBranch ? `\n  branch: ${info.gitBranch}` : "";
	return `Worktree teardown:\n  outcome: ${outcome}${branchLine}`;
}

// ---------------------------------------------------------------------------
// Multi-parent DAG join & intermediate branch pruning (#705 M2)
// ---------------------------------------------------------------------------

/** Parent commit/branch reference merged into a multi-parent DAG join worktree. */
export interface WorktreeParentRef {
	id: string;
	ref: string;
}

export type MergeParentsResult =
	| { ok: true; mergedSha: string }
	| { ok: false; error: string; conflictedParentId?: string; conflicted?: boolean };

/**
 * Merge additional upstream parent refs into a freshly prepared join worktree in
 * deterministic parent-ID order (D3). Fails closed on any conflict or error:
 * `git merge --abort` is run inside `mergeRefIntoWorktree`, shared symlinks are
 * unlinked, the join worktree and branch are removed, and its worktree-state
 * record is cleared while leaving every parent branch intact.
 */
export function mergeParentsIntoWorktree(
	handle: WorktreeHandle,
	additionalParents: readonly WorktreeParentRef[],
	deps?: Partial<WorktreeLifecycleDeps>,
	log?: Logger,
): MergeParentsResult {
	const d = resolveLifecycleDeps(deps);
	const ordered = [...additionalParents].sort((a, b) => a.id.localeCompare(b.id));
	let mergedSha = d.getCommitSha(handle.worktreePath, "HEAD") ?? handle.baseRef ?? handle.base.sha;

	for (const parent of ordered) {
		const res = d.mergeRefIntoWorktree(handle.worktreePath, parent.ref);
		if (!res.ok) {
			log?.warn("Multi-parent worktree merge failed — rolling back join worktree", {
				runId: handle.runId,
				parentId: parent.id,
				ref: parent.ref,
				conflicted: res.conflicted,
				error: res.error,
			});
			// Fail closed: remove the empty join worktree & branch, leaving all parent branches intact.
			handle.settled = true;
			try {
				if (handle.sharedLinks.length > 0 && d.pathExists(handle.worktreePath)) {
					d.unlinkSharedLinks(handle.worktreePath, handle.sharedLinks);
				}
			} catch {
				// Best-effort rollback.
			}
			try {
				if (d.pathExists(handle.worktreePath)) {
					d.removeWorktree(handle.repoRoot, handle.worktreePath);
				}
			} catch {
				// Best-effort rollback.
			}
			try {
				d.pruneWorktrees(handle.repoRoot);
			} catch {
				// Best-effort rollback.
			}
			try {
				d.deleteBranch(handle.repoRoot, handle.workBranch);
			} catch {
				// Best-effort rollback.
			}
			d.clearWorktreeState(handle.runId);
			return {
				ok: false,
				error: `Failed to merge parent "${parent.id}" (${parent.ref}): ${res.error}`,
				conflictedParentId: parent.id,
				...(res.conflicted ? { conflicted: true } : {}),
			};
		}
		mergedSha = res.sha ?? d.getCommitSha(handle.worktreePath, "HEAD") ?? mergedSha;
	}

	return { ok: true, mergedSha };
}

/**
 * Clean up intermediate (non-leaf) workflow branches once terminal leaf(s) settle cleanly (D4).
 * Deduplicates branch names and deletes each best-effort, reporting deleted and failed entries.
 */
export function pruneIntermediateBranches(
	repoRoot: string,
	branches: readonly string[],
	deps?: Partial<Pick<WorktreeLifecycleDeps, "deleteBranch">>,
	log?: Logger,
): { deleted: string[]; failed: Array<{ branch: string; error: string }> } {
	const del = deps?.deleteBranch ?? deleteBranch;
	const unique = [...new Set(branches.filter((b) => b.length > 0))];
	const deleted: string[] = [];
	const failed: Array<{ branch: string; error: string }> = [];
	for (const branch of unique) {
		try {
			const res = del(repoRoot, branch);
			if (res.ok) {
				deleted.push(branch);
			} else {
				failed.push({ branch, error: res.error });
				log?.debug("Intermediate workflow branch delete failed", { repoRoot, branch, error: res.error });
			}
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			failed.push({ branch, error });
			log?.debug("Intermediate workflow branch delete threw", { repoRoot, branch, error });
		}
	}
	return { deleted, failed };
}
