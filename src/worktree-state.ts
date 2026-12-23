// Purpose: Durable per-run worktree state store (ADR 0026 pattern): write-ahead WorktreeRecord persistence, guarded boot reconciliation, shared terminal/abandon cleanup, and 30-day age sweep.
/**
 * Managed worktree crash durability — mirrors `src/headstate.ts` (ADR 0026).
 *
 * Every managed worktree run writes a per-run durable record at
 * `.pi/worktree-state/<runId>.json` BEFORE `git worktree add` runs. Because
 * worktree runs execute concurrently against the same repository, records are
 * keyed by `runId` (not by `repoRoot`).
 *
 * Boot reconciliation (`reconcileWorktreeStates`) and user abandon
 * (`cleanupRecordedWorktree`) share one DRY cleanup sequence:
 *   unlink sharedLinks -> commitAll if dirty -> removeWorktree --force ->
 *   pruneWorktrees -> clearWorktreeState.
 *
 * What this module must NEVER do: delete a `workBranch`. After a crash or
 * forced teardown, the work branch is the only durable copy of the run's edits.
 */

import type { HeadState } from "./git";
import type { OwnerState } from "./recovery-engine";
import type { ProcessOwner } from "./types";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomicSync } from "./atomic-write";
import { ensureOwnerOnlyDir } from "./store-permissions";

/** On-disk record version. Any other value yields `skip-record`. */
export const WORKTREE_STATE_VERSION = 1;

/** Housekeeping age for records whose repository no longer resolves (30 days). */
export const WORKTREE_STATE_SWEEP_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Custom-entry type of the one-per-boot worktree-state notice. */
export const WORKTREE_STATE_NOTICE_CUSTOM_TYPE = "subagent-worktree-state";

/** Persisted teardown/integration policy carried across transport retries. */
export type WorktreeRecordPolicy = "keep-branch" | "diff-and-discard" | "auto-merge";

const VALID_POLICIES: ReadonlySet<string> = new Set<WorktreeRecordPolicy>([
	"keep-branch",
	"diff-and-discard",
	"auto-merge",
]);

/** Write-ahead durable record for one managed worktree run. */
export interface WorktreeRecord {
	version: number;
	runId: string;
	/** Canonical absolute repository root of the host checkout. */
	repoRoot: string;
	/** Absolute path to the linked worktree (`<scratch-root>/worktrees/<runId>`). */
	worktreePath: string;
	/** Subdirectory path relative to `repoRoot` (`""` when dispatched at repo root). */
	relativeCwd: string;
	/** Dedicated work branch (`brl-subagent-<8hex>`), minted before creation. */
	workBranch: string;
	/** Verbatim host `HEAD` captured at spawn. */
	base: HeadState;
	kind: "background" | "foreground";
	/** Effective policy persisted so transport auto-retry (incl. fan-out) preserves it. */
	worktreePolicy?: WorktreeRecordPolicy;
	/** #684 M3: preview run — cleanup deletes the work branch too (unconditional discard). */
	dryRun?: boolean;
	/** Provisioned relative symlink paths to unlink before `commitAll` / diff capture. */
	sharedLinks: string[];
	owner: ProcessOwner;
	createdAt: string;
}

// ---------------------------------------------------------------------------
// Storage location + keying
// ---------------------------------------------------------------------------

/** Store directory, cwd-relative like `.pi/head-state` and `.pi/run-registry`. */
let WORKTREE_STATE_DIR = ".pi/worktree-state";

/** TEST-ONLY: point the store at an alternate directory (mirrors `__setHeadStateDir`). */
export function __setWorktreeStateDir(dir: string): void {
	WORKTREE_STATE_DIR = dir;
}

/** The active store directory. */
export function worktreeStateDir(): string {
	return WORKTREE_STATE_DIR;
}

function isSafeRunId(runId: string): boolean {
	return (
		typeof runId === "string" &&
		runId.length > 0 &&
		runId !== "." &&
		runId !== ".." &&
		!runId.includes("/") &&
		!runId.includes("\\") &&
		!runId.includes("\0")
	);
}

/** The record path for one run id. Throws if `runId` is not a single safe path segment. */
export function worktreeStatePath(runId: string): string {
	if (!isSafeRunId(runId)) {
		throw new Error(`Invalid worktree state runId: ${String(runId)}`);
	}
	return join(WORKTREE_STATE_DIR, `${runId}.json`);
}

// ---------------------------------------------------------------------------
// Shape + IO
// ---------------------------------------------------------------------------

function isWorktreeRecord(value: unknown): value is WorktreeRecord {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (v.version !== WORKTREE_STATE_VERSION) return false;
	if (typeof v.runId !== "string" || !isSafeRunId(v.runId)) return false;
	if (typeof v.repoRoot !== "string" || v.repoRoot.length === 0) return false;
	if (typeof v.worktreePath !== "string" || v.worktreePath.length === 0) return false;
	if (typeof v.relativeCwd !== "string") return false;
	if (typeof v.workBranch !== "string" || v.workBranch.length === 0) return false;
	if (typeof v.createdAt !== "string") return false;
	if (v.kind !== "background" && v.kind !== "foreground") return false;
	if (v.worktreePolicy !== undefined && (typeof v.worktreePolicy !== "string" || !VALID_POLICIES.has(v.worktreePolicy))) {
		return false;
	}
	if (v.dryRun !== undefined && typeof v.dryRun !== "boolean") return false;
	if (!Array.isArray(v.sharedLinks) || !v.sharedLinks.every((item) => typeof item === "string")) {
		return false;
	}
	const base = v.base as Record<string, unknown> | undefined;
	if (!base || typeof base !== "object") return false;
	if (typeof base.sha !== "string" || typeof base.branch !== "string" || typeof base.detached !== "boolean") {
		return false;
	}
	const owner = v.owner as Record<string, unknown> | undefined;
	if (!owner || typeof owner !== "object") return false;
	return typeof owner.pid === "number" && typeof owner.start === "string";
}

/** A record read: absent and corrupt are distinct so corrupt records are preserved and reported. */
export type WorktreeStateRead =
	| { state: "ok"; record: WorktreeRecord }
	| { state: "absent" }
	| { state: "corrupt" };

/** One enumerated state file and what it parsed to. */
export interface WorktreeStateEntry {
	file: string;
	read: WorktreeStateRead;
}

function readStateFile(file: string): WorktreeStateRead {
	let text: string;
	try {
		text = readFileSync(file, "utf-8");
	} catch {
		return existsSync(file) ? { state: "corrupt" } : { state: "absent" };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isWorktreeRecord(parsed)) return { state: "corrupt" };
		// Filename stem must match `record.runId` so a mismatched file can never
		// clear or operate on a different run's durable record.
		if (basename(file, ".json") !== parsed.runId) return { state: "corrupt" };
		return { state: "ok", record: parsed };
	} catch {
		return { state: "corrupt" };
	}
}

/** Read the durable worktree record for one run id. Never throws. */
export function readWorktreeState(runId: string): WorktreeStateRead {
	if (!isSafeRunId(runId)) return { state: "absent" };
	return readStateFile(worktreeStatePath(runId));
}

/**
 * Atomically write (or replace) a run's worktree record (`0o700` dir, `0o600` file,
 * same-directory temp+rename). Best-effort: returns `false` instead of throwing.
 */
export function writeWorktreeState(record: WorktreeRecord): boolean {
	if (!isWorktreeRecord(record)) return false;
	try {
		const file = worktreeStatePath(record.runId);
		ensureOwnerOnlyDir(WORKTREE_STATE_DIR);
		writeFileAtomicSync(file, JSON.stringify(record, null, 2), { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

/** Remove a run's durable worktree record. Missing file or invalid id is a no-op. */
export function clearWorktreeState(runId: string): void {
	if (!isSafeRunId(runId)) return;
	try {
		unlinkSync(worktreeStatePath(runId));
	} catch {
		// Already cleared or never written.
	}
}

/** Enumerate every `.json` state file in the store with its parse result. */
export function listWorktreeStateEntries(): WorktreeStateEntry[] {
	let names: string[];
	try {
		names = readdirSync(WORKTREE_STATE_DIR).sort();
	} catch {
		return [];
	}
	const entries: WorktreeStateEntry[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(WORKTREE_STATE_DIR, name);
		entries.push({ file, read: readStateFile(file) });
	}
	return entries;
}

/** Every parseable record; `[]` when the store is absent. */
export function listWorktreeStates(): WorktreeRecord[] {
	const records: WorktreeRecord[] = [];
	for (const entry of listWorktreeStateEntries()) {
		if (entry.read.state === "ok") records.push(entry.read.record);
	}
	return records;
}

// ---------------------------------------------------------------------------
// Shared cleanup sequence (used by Row 6 boot recovery AND abandonProductionRun)
// ---------------------------------------------------------------------------

/** Injected fs/git surface for cleaning up a recorded worktree without deleting its branch. */
export interface WorktreeCleanupDeps {
	pathExists(targetPath: string): boolean;
	unlinkSharedLinks(worktreePath: string, sharedLinks: readonly string[]): void;
	hasUncommittedChanges(cwd: string): boolean;
	commitAll(cwd: string, message: string): { ok: true; sha: string } | { ok: false; error: string };
	removeWorktree(repoRoot: string, worktreePath: string): { ok: true } | { ok: false; error: string };
	pruneWorktrees(repoRoot: string): { ok: true } | { ok: false; error: string };
	/** Optional branch deletion used ONLY for dryRun records (unconditional discard). */
	deleteBranch?(repoRoot: string, branch: string): { ok: true } | { ok: false; error: string };
}

/** Result of `cleanupRecordedWorktree`. */
export type WorktreeCleanupResult =
	| { status: "absent" }
	| { status: "corrupt" }
	| { status: "cleaned"; workBranch: string; committed: boolean; removed: boolean }
	| { status: "failed"; workBranch: string; error: string };

const PRESERVE_COMMIT_MESSAGE = "brl-subagent: preserve interrupted work";

function deleteDryRunBranch(record: WorktreeRecord, repoRoot: string, deps: WorktreeCleanupDeps): void {
	if (!record.dryRun || !deps.deleteBranch) return;
	try {
		deps.deleteBranch(repoRoot, record.workBranch);
	} catch {
		// Best-effort branch discard (missing branch or transient git error).
	}
}

function cleanupWorktreeRecord(
	record: WorktreeRecord,
	repoRoot: string,
	deps: WorktreeCleanupDeps,
): { status: "cleaned"; workBranch: string; committed: boolean; removed: boolean } | { status: "failed"; workBranch: string; error: string } {
	let exists: boolean;
	try {
		exists = deps.pathExists(record.worktreePath);
	} catch (err) {
		return {
			status: "failed",
			workBranch: record.workBranch,
			error: err instanceof Error ? err.message : String(err),
		};
	}

	if (!exists) {
		try {
			deps.pruneWorktrees(repoRoot);
		} catch {
			// Best-effort metadata prune.
		}
		deleteDryRunBranch(record, repoRoot, deps);
		clearWorktreeState(record.runId);
		return { status: "cleaned", workBranch: record.workBranch, committed: false, removed: false };
	}

	if (record.sharedLinks.length > 0) {
		try {
			deps.unlinkSharedLinks(record.worktreePath, record.sharedLinks);
		} catch (err) {
			// Fail closed: never run `commitAll` while shared symlinks may still be
			// present (would commit `120000` symlink entries onto `workBranch`).
			return {
				status: "failed",
				workBranch: record.workBranch,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	let committed = false;
	try {
		if (deps.hasUncommittedChanges(record.worktreePath)) {
			const commitResult = deps.commitAll(record.worktreePath, PRESERVE_COMMIT_MESSAGE);
			if (!commitResult.ok) {
				// Never force-remove a dirty worktree whose edits could not be preserved.
				return { status: "failed", workBranch: record.workBranch, error: commitResult.error };
			}
			committed = true;
		}
	} catch (err) {
		return {
			status: "failed",
			workBranch: record.workBranch,
			error: err instanceof Error ? err.message : String(err),
		};
	}

	let removed: { ok: true } | { ok: false; error: string };
	try {
		removed = deps.removeWorktree(repoRoot, record.worktreePath);
	} catch (err) {
		return {
			status: "failed",
			workBranch: record.workBranch,
			error: err instanceof Error ? err.message : String(err),
		};
	}
	if (!removed.ok) {
		return { status: "failed", workBranch: record.workBranch, error: removed.error };
	}

	try {
		deps.pruneWorktrees(repoRoot);
	} catch {
		// Best-effort metadata prune.
	}
	deleteDryRunBranch(record, repoRoot, deps);
	clearWorktreeState(record.runId);
	return { status: "cleaned", workBranch: record.workBranch, committed, removed: true };
}

/**
 * Shared pure cleanup helper for a recorded worktree (`abandonProductionRun`,
 * boot Row 6, and superseded interrupted runs):
 *   read record -> unlink `sharedLinks` -> `commitAll` if dirty ->
 *   `removeWorktree --force` + `pruneWorktrees` -> `clearWorktreeState(runId)`.
 *
 * Never deletes `workBranch`.
 */
export function cleanupRecordedWorktree(runId: string, deps: WorktreeCleanupDeps): WorktreeCleanupResult {
	const read = readWorktreeState(runId);
	if (read.state !== "ok") return { status: read.state };
	return cleanupWorktreeRecord(read.record, read.record.repoRoot, deps);
}

// ---------------------------------------------------------------------------
// Boot reconciliation (6-verdict policy table)
// ---------------------------------------------------------------------------

/** Injected process/registry/fs/git surface for boot reconciliation. */
export interface WorktreeStateDeps extends WorktreeCleanupDeps {
	getRepoRoot(dir: string): string | undefined;
	classifyOwner(owner: ProcessOwner): OwnerState;
	/** True when `runId` is still marked Interrupted in the durable run registry. */
	isRunInterrupted(runId: string): boolean;
}

/** Boot reconciliation verdicts (6 primary policy rows + explicit `cleanup-failed`). */
export type WorktreeStateVerdict =
	/** Unparseable/unversioned/mismatched JSON: no git command runs, record kept. */
	| "skip-record"
	/** Owning process is live or unknown: untouched. */
	| "skip-owner"
	/** Recorded repoRoot no longer resolves: kept for 30-day sweep. */
	| "skip-missing"
	/** Owner dead + worktree directory already gone: pruned metadata and cleared record. */
	| "already-gone"
	/** Owner dead + run is Interrupted in registry: kept intact for inspection/abandon. */
	| "retained-interrupted"
	/** Owner dead + run is terminal: preserved dirty edits onto branch, removed dir, kept branch. */
	| "cleaned-terminal"
	/** Row-6 cleanup or path inspection failed: worktree and record kept intact for next boot / human review. */
	| "cleanup-failed";

/** Boot decision for one worktree state entry. */
export interface WorktreeStateOutcome {
	verdict: WorktreeStateVerdict;
	runId?: string;
	repoRoot?: string;
	worktreePath?: string;
	workBranch?: string;
	committed?: boolean;
	detail?: string;
}

function reconcileEntry(entry: WorktreeStateEntry, deps: WorktreeStateDeps): WorktreeStateOutcome {
	// 1. Corrupt/unversioned/mismatched record -> leave untouched on disk.
	if (entry.read.state !== "ok") {
		return { verdict: "skip-record", detail: entry.file };
	}
	const record = entry.read.record;
	const identity = {
		runId: record.runId,
		repoRoot: record.repoRoot,
		worktreePath: record.worktreePath,
		workBranch: record.workBranch,
	};

	// 2. Owner live or unknown -> untouched.
	if (deps.classifyOwner(record.owner) !== "dead") {
		return { ...identity, verdict: "skip-owner" };
	}

	// 3. Repo root no longer resolves -> kept for 30-day sweep.
	const repoRoot = deps.getRepoRoot(record.repoRoot);
	if (!repoRoot) {
		return { ...identity, verdict: "skip-missing" };
	}

	// 4. Owner dead + worktree directory already gone -> prune + clear record.
	let exists: boolean;
	try {
		exists = deps.pathExists(record.worktreePath);
	} catch (err) {
		return {
			...identity,
			verdict: "cleanup-failed",
			detail: err instanceof Error ? err.message : String(err),
		};
	}
	if (!exists) {
		try {
			deps.pruneWorktrees(repoRoot);
		} catch {
			// Best-effort prune.
		}
		deleteDryRunBranch(record, repoRoot, deps);
		clearWorktreeState(record.runId);
		return { ...identity, verdict: "already-gone" };
	}

	// 5. Owner dead + run is Interrupted in registry -> keep dir & record intact.
	if (deps.isRunInterrupted(record.runId)) {
		return { ...identity, verdict: "retained-interrupted" };
	}

	// 6. Owner dead + run is terminal -> unlink shares -> commitAll if dirty ->
	//    removeWorktree --force + pruneWorktrees -> clear record (never delete branch).
	const cleaned = cleanupWorktreeRecord(record, repoRoot, deps);
	if (cleaned.status === "failed") {
		return { ...identity, verdict: "cleanup-failed", detail: cleaned.error };
	}
	return { ...identity, verdict: "cleaned-terminal", committed: cleaned.committed };
}

/** Run the boot policy table over every worktree record in the store. */
export function reconcileWorktreeStates(deps: WorktreeStateDeps): WorktreeStateOutcome[] {
	const outcomes: WorktreeStateOutcome[] = [];
	for (const entry of listWorktreeStateEntries()) {
		try {
			outcomes.push(reconcileEntry(entry, deps));
		} catch (err) {
			const record = entry.read.state === "ok" ? entry.read.record : undefined;
			outcomes.push({
				...(record
					? {
							runId: record.runId,
							repoRoot: record.repoRoot,
							worktreePath: record.worktreePath,
							workBranch: record.workBranch,
						}
					: {}),
				verdict: "cleanup-failed",
				detail: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return outcomes;
}

/** Verdicts surfaced to the user in the one-per-boot notice. */
export function isWorktreeOutcomeReportable(outcome: WorktreeStateOutcome): boolean {
	return outcome.verdict !== "skip-owner" && outcome.verdict !== "already-gone";
}

// ---------------------------------------------------------------------------
// Notice builder + 30-day sweep
// ---------------------------------------------------------------------------

function describeOutcome(outcome: WorktreeStateOutcome): string[] {
	const repo = outcome.repoRoot ? basename(outcome.repoRoot) : "an unknown repository";
	const branch = outcome.workBranch ?? "the work branch";
	const id8 = outcome.runId ? outcome.runId.slice(0, 8) : "unknown";
	switch (outcome.verdict) {
		case "cleaned-terminal":
			return [
				`  \u2022 ${repo} (${id8}) \u00b7 CLEANED \u00b7 removed stale worktree and kept ${branch}${outcome.committed ? " (uncommitted edits committed)" : ""}.`,
			];
		case "cleanup-failed":
			return [
				`  \u2022 ${repo} (${id8}) \u00b7 CLEANUP FAILED \u00b7 kept worktree and record (${outcome.detail ?? "unknown reason"}).`,
			];
		case "retained-interrupted":
			return [
				`  \u2022 ${repo} (${id8}) \u00b7 RETAINED \u00b7 interrupted worktree kept on ${branch} until retried or abandoned.`,
			];
		case "skip-record":
			return [
				`  \u2022 an unreadable worktree-state record was left in place (${outcome.detail ?? "unknown file"}).`,
			];
		case "skip-missing":
			return [
				`  \u2022 ${repo} (${id8}) \u00b7 SKIPPED \u00b7 repository no longer resolves (${outcome.repoRoot}); swept after ${Math.round(WORKTREE_STATE_SWEEP_AGE_MS / 86_400_000)} days.`,
			];
		default:
			return [];
	}
}

/**
 * Pure builder for the one-per-boot worktree-state notice. Returns `undefined`
 * when nothing reportable happened so the caller can skip `sendMessage`.
 */
export function buildWorktreeStateNotice(
	outcomes: WorktreeStateOutcome[],
): { customType: string; content: string; display: boolean; details: Record<string, unknown> } | undefined {
	const reportable = outcomes.filter(isWorktreeOutcomeReportable);
	if (reportable.length === 0) return undefined;
	const lines = reportable.flatMap(describeOutcome);
	const content =
		`Worktree isolation left state that this boot inspected (${reportable.length}):\n\n` +
		`${lines.join("\n")}\n\n` +
		`Interrupted worktrees remain on disk for inspection until retried or abandoned; ` +
		`terminal worktrees preserve dirty edits onto their work branch before removal and never delete branches at boot.`;
	return {
		customType: WORKTREE_STATE_NOTICE_CUSTOM_TYPE,
		content,
		display: true,
		details: { count: reportable.length, verdicts: reportable.map((o) => o.verdict) },
	};
}

/** Options for `sweepWorktreeStates`. */
export interface WorktreeStateSweepOptions {
	/** Age past which an unreachable record is swept (default 30 days). */
	maxAgeMs?: number;
	/** Injectable clock (tests). */
	now?: number;
	/** True when the record's repository no longer resolves. */
	repoGone(record: WorktreeRecord): boolean;
}

/**
 * Bounded 30-day housekeeping for records whose repository is gone (or corrupt
 * files older than `maxAgeMs`). Live repositories are never swept by age.
 * Returns the number of removed files. Never throws.
 */
export function sweepWorktreeStates(options: WorktreeStateSweepOptions, now?: number): number {
	const maxAgeMs = options.maxAgeMs ?? WORKTREE_STATE_SWEEP_AGE_MS;
	const effectiveNow = now ?? options.now ?? Date.now();
	let removed = 0;
	for (const entry of listWorktreeStateEntries()) {
		try {
			if (entry.read.state === "ok") {
				const age = effectiveNow - Date.parse(entry.read.record.createdAt);
				if (!(age > maxAgeMs) || !options.repoGone(entry.read.record)) continue;
			} else if (entry.read.state === "corrupt") {
				if (!(effectiveNow - statSync(entry.file).mtimeMs > maxAgeMs)) continue;
			} else {
				continue;
			}
			unlinkSync(entry.file);
			removed++;
		} catch {
			// Record vanished mid-scan.
		}
	}
	return removed;
}
