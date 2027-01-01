// Purpose: Background execution: SDK sessions (`createAgentSession`), agent records, timeouts, steering, and settle paths.
import type { TraceContext } from './otel-context';
import type { RunPolicyRuntimeOptions } from './policy-eval';
import type { SessionState } from './state';
import type { WorktreeRecord } from './worktree-state';
import { randomUUID } from 'crypto';
import { basename, dirname, join, resolve } from 'path';
import { writeFileSync, readFileSync, readdirSync, existsSync, rmSync, statSync, unlinkSync, type Dirent } from 'fs';
import {
	EMPTY_USAGE,
	classifyError,
	classifyTerminalOutcome,
	isProviderError,
	isTerminalAgentStatusValue,
	coherentFailureReason,
	SUBAGENT_ABORTED_MESSAGE,
	NO_ASSISTANT_OUTPUT_REASON,
	CANCELLED_RETRY_MESSAGE,
	PROMPT_NEVER_ISSUED_MESSAGE,
	type BackgroundAgent,
	type AgentStatus,
	type GitMode,
	type RecoveryMode,
	type RetryCause,
	type SandboxMode,
	type SubagentResult,
	type SubagentRun,
	type SubagentUsageGroup,
	type ThinkingLevel,
	type SubagentToolOptions,
	type UsageStats,
	type ErrorCategory,
	type AssistantEvidence,
	type WorktreePolicy,
} from './types';
import { sumUsageGroups, usageGroupsFromSession } from './runner';
import { formatBudgetBreach, usageTotalsFrom, type BudgetBreach } from './budget';
import * as eventBus from './event-bus';
import * as transcript from './transcript';
import { createEvent } from './event-bus';
import { assertSafeAgentId, sanitizeErrorMessage } from './sanitize';
import { wrapTask } from './prompt';
import { createLogger } from './logging';
import {
	getCurrentBranch,
	getHeadState,
	restoreHead,
	createWorkBranch,
	newWorkBranchName,
	captureDiff,
	deleteBranch,
	hasUncommittedChanges,
	getRepoRoot,
	commitAll,
	captureWorkingDiff,
	type HeadState,
} from './git';
import { clearHeadState, readHeadState, writeHeadState, HEAD_STATE_VERSION } from './headstate';
import { effectiveBackgroundBudget } from './validate';
import { currentProcessOwner, classifyOwner, defaultRecoveryDeps, type AgentRecordFailureReason } from './recovery';
import {
	persistRunRecord,
	persistSettledRunRecord,
	listInflightRuns,
	clearInflightRun,
	markRecordFlipPending,
	type InflightRun,
	type RecordFlipStatus,
} from './run-registry';
import { isTransportRetryable } from './transport-retry';
import { ensureOwnerOnlyDir, repairOwnerOnlyFiles } from './store-permissions';
import { writeFileAtomicSync } from './atomic-write';
import { buildEngineeringBarSection } from './engineering-bar';
import { prepareRunScratch, markSettled } from './scratch-spawn';
import { createAuditSession, type AuditSession } from './audit-log';
import { createRunTelemetry, type RunTelemetry } from './otel-instrumentation';
import {
	createPolicyRuntimeExtensionFactory,
	verifyPolicyRuntimeExtensionLoaded,
	POLICY_RUNTIME_VERSION,
	type PolicyRuntimeManifest,
} from './policy-runtime-extension';
import { dlpRedactorFor, redactDlpValue, resolveDlpPolicy, wrapLoggerWithDlp, type ResolvedDlpPolicy } from './dlp';
import { resolveCanonicalWithTail } from './policy-glob';
import { readRequiredGuard, resolveGuardPath, verifyGuardLoaded } from './background-guard';
import { clearArmedRetry, isRetryCancelRequested } from './retry-armed';
import { createBackgroundEnvExtensionFactory, createSandboxExtensionFactory, verifySandboxExtensionLoaded } from './sandbox-extension';
import {
	OUTPUT_CONTRACT_TOOL_NAME,
	createOutputContractExtensionFactory,
	verifyOutputContractExtensionLoaded,
} from './output-contract-extension';
import { resolveContractOutput, validateOutputSchema, type OutputSchema } from './output-contract';
import { createOsSandboxBackend, probeOsSandbox } from './sandbox-os';
import { createDockerSandboxBackend, probeDockerSandbox } from './sandbox-docker';
import { parseDiff } from './diff';
import { resolveSandboxPolicy, type SandboxBackend } from './sandbox-policy';
import {
	attachExistingWorktree,
	mergeParentsIntoWorktree,
	prepareWorktreeRun,
	reanchorOutputFile,
	settleWorktreeRun,
	settleWorktreeRunSync,
	type WorktreeHandle,
	type WorktreeParentRef,
} from './worktree-lifecycle';

const baseLog = createLogger('brl-subagent');
const log = baseLog;
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Serialize concurrent spawn attempts — pi's API modules aren't safe for
// concurrent access from extensions.
var spawnQueue: Promise<void> = Promise.resolve();

// C2: per-repo locks serializing the FULL gitMode=branch lifecycle (setup →
// settle → teardown). Keyed by the resolved repository root, falling back to
// the cwd path for directories that are not inside a repository — different
// repos don't conflict, but different directories of one repo DO share a
// working tree and must serialize (issue #224).
const gitBranchLocks = new Map<string, Promise<void>>();

/**
 * Issue #465 (b): WHO holds each branch lock (run id). `gitBranchLocks` records
 * only that a repository is locked — and a waiter that is refused (rather than
 * left hanging) has to say whose run it is waiting on.
 *
 * Set once the lock is actually acquired, and cleared ONLY by the matching
 * release: a queued spawn's chain entry may already have replaced ours, so an
 * owner must never be deleted by a stale id. In-process state, like the lock
 * itself — neither survives a restart, which is why a restart is the documented
 * recovery from a wedged owner.
 */
const gitBranchLockOwners = new Map<string, string>();

/**
 * Issue #465 (b): how long a terminal-but-unsettled owner is given before later
 * branch-mode dispatches are refused. 30 s is a measurement, not a guess: the
 * cooperative settle lag after a deadline measured 88 ms (W460P-P6) plus the
 * largest observed `cleanupWorkBranch` (commitAll + captureDiff + restoreHead +
 * deleteBranch) — orders of magnitude below this — while a human staring at a
 * hung dispatch deserves an answer well inside a minute. The grace bounds only
 * the false-positive window; after the first refusal it changes nothing.
 */
const DEFAULT_STUCK_OWNER_GRACE_MS = 30_000;
let stuckOwnerGraceMs = DEFAULT_STUCK_OWNER_GRACE_MS;

/**
 * TEST-ONLY: shorten the stuck-owner grace. A unit test cannot wait out the
 * shipped 30 s, and the predicate's shape (not its constant) is what it pins.
 */
export function __setStuckOwnerGraceMs(ms: number): void {
  stuckOwnerGraceMs = ms;
}

/**
 * Issue #465 (b): is `runId` a branch-lock owner that is terminal on paper but
 * still holding its SDK session — i.e. the settle (the only releaser of the
 * branch lock) never ran?
 *
 * `_sessionRef` is the clause that separates "settling" from "wedged": every
 * settle path releases the lock in `cleanupWorkBranch` and only then clears the
 * ref, so a run that is still reachable here has not begun its teardown. It is
 * defence in depth rather than the only guard — `completedAt` plus the grace
 * already covers the settle-in-flight window that a deadline opens (measured
 * 88 ms, W460P-P6) — and removing it changes no verdict this tree can reach
 * (the six settle paths order the release before the clear). It stays because
 * the next change to that ordering must not silently turn a settling run into a
 * refused one.
 */
function isStuckTerminalOwner(runId: string): boolean {
  const owner = agents.get(runId);
  if (!owner?.completedAt) return false;
  if (owner._sessionRef === undefined) return false;
  return Date.now() - owner.completedAt >= stuckOwnerGraceMs;
}

/**
 * TEST-ONLY: release every held git branch lock. The lock is normally held
 * for the agent's lifetime (released at settle), but tests that never settle
 * (hanging prompt mocks) would leak it into the next test.
 */
export function __testResetGitBranchLocks(): void {
  gitBranchLocks.clear();
  gitBranchLockOwners.clear();
}

/**
 * Issue #450 (D5): `prompt()`'s rejection value and a synchronous throw are both
 * `unknown` by contract, and a normaliser that is not TOTAL replaces the failure
 * it describes: `String(reason)` throws for a hostile `toPrimitive`/Proxy, and
 * `reason instanceof Error` throws for a Proxy whose `getPrototypeOf` trap
 * throws (spec E18 — pre-fix the caller received `Error: conversion failed`
 * instead of its own throw). Every branch below is total.
 */
function normalizeThrown(thrown: unknown): Error {
  try {
    return thrown instanceof Error ? thrown : new Error(String(thrown));
  } catch {
    return new Error('unprintable thrown value');     // never a second throw
  }
}

/**
 * Issue #450 (D5): the message of an arbitrary thrown value, total for EVERY
 * input — including an Error-shaped Proxy whose `.message` getter throws.
 */
function thrownMessage(thrown: unknown): string {
  try {
    return normalizeThrown(thrown).message;
  } catch {
    return 'unprintable thrown value';                // an Error-shaped Proxy whose .message throws
  }
}

/**
 * Issue #450 (D5): a log call on an ERROR path must never replace the error it
 * reports — a throwing sink becomes the caller's error and skips every later
 * step of the cleanup. Both sink faults are now contained at the sink itself:
 * #543 the console mirror (swallowed like a file-write fault), #545 the entry
 * build (`JSON.stringify` on a cyclic or `BigInt` `data` used to throw). This
 * wrapper stays as belt-and-braces, local to the settle/pre-start paths, where
 * a third fault class would otherwise become the caller's error.
 */
function safeLog(write: () => void): void {
  try {
    write();
  } catch {
    // a throwing sink must not mask the original throw nor skip a later step
  }
}

// Robust UUID generation with fallback
function generateUUID(): string {
  try {
    return randomUUID();
  } catch {
    // Fallback for contexts where crypto is not available
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}

// In-memory store of background agents
const agents = new Map<string, BackgroundAgent>();

// Persistence directory — overridable for tests (issue #52): unit tests must
// NOT write into the real repo .pi/ dir; the setter is test-only.
let STORAGE_DIR = '.pi/subagents';

/**
 * TEST-ONLY: point the agent-record storage at an alternate directory.
 * The tests call this in beforeEach to isolate from the real repo .pi/.
 */
export function __setStorageDir(dir: string): void {
  STORAGE_DIR = dir;
}

/**
 * Ensure storage directory exists
 */
function ensureStorageDir(): void {
  // F6 (issue #29): records hold the full task/result conversation — the dir
  // must be owner-only (0o700) so other local users cannot list the files.
  // Issue #408: a create-only `mode` never repaired a pre-existing store, so
  // this runs on EVERY use and chmods a wider directory back to 0o700.
  ensureOwnerOnlyDir(STORAGE_DIR);
}

/**
 * The root that holds the per-run SDK session dirs. The dir mode is what denies
 * other local users traversal; repairing it here keeps a pre-F6 `.pi` store
 * from exposing every retained conversation beneath it.
 */
function ensureSessionsRoot(): string {
  const root = join(STORAGE_DIR, SESSIONS_SUBDIR);
  ensureOwnerOnlyDir(root);
  return root;
}

// ---------------------------------------------------------------------------
// Option B U2 (D1/D2): file-backed background sessions + retention.
//
// Background runs are persisted by the SDK's SessionManager-created files, one
// per-run directory BESIDE the agent records (`.pi/subagents/sessions/<id>/`).
// The directory NAME is the run→file mapping — no new record field is needed,
// and no resume/re-drive/UI logic lives here (that is U3/U4). The per-run dir is
// removed when the run reaches a TERMINAL state; a run marked interrupted (U1's
// boot scan, D3) KEEPS its file until it is resolved by a later unit.
//
// Boundaries (stated once, referenced by the PR): no resume (U4); no UI/notice/
// abandon (U3); background is in-process only; a session file has a single
// writer (the settled run's own process).
//
// D5 measurement (one week of use):
//   du -sh .pi/subagents/sessions
//   find .pi/subagents/sessions -name '*.jsonl' | wc -l
// The expected steady state between runs is EMPTY, plus:
//   - one dir per currently-interrupted run (kept by design, D3), and
//   - up to RETAINED_MAX_DIRS transport-failed dirs bearing the retention
//     marker (issue #404 — bounded by the settle-time sweep, see the #404
//     block below).
// These two classes are the documented exceptions: a session dir whose name is
// NOT one of those is a prune-path regression. Judge by the marker file
// (`.transport-retained`), not by the raw count. There is no runtime metric.
// ---------------------------------------------------------------------------

/** Subdirectory of the agent-record store that holds per-run session dirs. */
const SESSIONS_SUBDIR = 'sessions';

/**
 * The per-run session directory for `id`: `<STORAGE_DIR>/sessions/<id>`.
 * The id is validated first — this path is fed to SessionManager.create() and
 * to rmSync(), so a traversal id must never reach either.
 */
export function backgroundSessionDir(id: string): string {
  assertSafeAgentId(id);
  return join(STORAGE_DIR, SESSIONS_SUBDIR, id);
}

/**
 * Issue #404: the ABSOLUTE path a retry preamble may name for a retained session.
 * `backgroundSessionDir` is relative to the conductor's storage root (the default
 * `.pi/subagents`); the retried child resolves paths against ITS OWN cwd, which can
 * differ in worktree/branch mode — so the pointer must be resolved HERE, once.
 */
export function retainedSessionPointer(id: string): string {
  return resolve(backgroundSessionDir(id));
}

/**
 * TRUE when `dir` is shaped exactly like `<...>/sessions/<id>` — the one
 * precondition every path that touches a session directory requires before it
 * can delete or brand it.
 */
function isSessionDirFor(id: string, dir: string): boolean {
  const target = resolve(dir);
  return basename(target) === id && basename(dirname(target)) === SESSIONS_SUBDIR;
}

/**
 * Remove ONE per-run session directory. Defensive by construction: the target
 * must look like `<...>/sessions/<id>` (basename === id, parent basename ===
 * 'sessions') before rmSync runs, so a caller can never delete a path outside
 * the sessions tree. Idempotent (force: true); best-effort (never throws).
 */
function pruneSessionDir(id: string, dir: string): void {
  try {
    assertSafeAgentId(id);
  } catch {
    log.error(`Refusing to prune session dir for invalid id: ${id}`);
    return;
  }
  if (!isSessionDirFor(id, dir)) {
    log.error(`Refusing to prune session dir outside ${SESSIONS_SUBDIR}/: ${resolve(dir)}`);
    return;
  }
  try {
    rmSync(resolve(dir), { recursive: true, force: true });
  } catch (err) {
    // Pruning is hygiene — it must never break execution or a settle path.
    log.warn(`Failed to prune session dir for ${id}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * U2 (D2): remove the persisted session for a finalized/abandoned background
 * run. Validated (throws on an unsafe id) and idempotent — a missing directory
 * is a success. Exposed for U3's abandon action to reuse; the internal settle
 * path prunes the CAPTURED directory instead so a mid-run STORAGE_DIR change
 * (tests swap it per case) can never mis-target.
 *
 * U3 (D5) documented boundary — abandon after a STORAGE_DIR change: this
 * PUBLIC helper recomputes the root from the CURRENT STORAGE_DIR, so if the
 * root moved between the spawn and the abandon it prunes the new root (a
 * no-op when nothing lives there) and leaves the old-root session dir behind
 * as debris. That is prod-safe today (only tests swap the root; production
 * uses one root per process), so U3 does NOT try to track the captured dir
 * across sessions — the run's `_sessionFile` is live-only process state and is
 * not persisted (D4). Debris, if any, is bounded and inspectable under the old
 * root.
 */
export function pruneBackgroundSession(id: string): void {
  pruneSessionDir(id, backgroundSessionDir(id));
}

// ---------------------------------------------------------------------------
// Issue #404: bounded retention of a transport-failed run's session.
//
// The #401 resume preamble named no artifact beyond the working tree and the
// bank, because the SDK session dir — the only place the conversation lives —
// was pruned on every terminal settle. A transport failure is the ONE class a
// retry re-dispatches automatically, so it is the one class whose session is
// worth keeping: the retry's child reads the tail of it to recover what attempt
// 1 had already worked out.
//
// Retention is an OPTIMIZATION; boundedness is the invariant. A retained dir is
// branded with RETAINED_MARKER, and the sweep at the same choke points enforces
// the caps below over MARKED dirs only — an interrupted run's dir (kept by
// design, unmarked) and the agent-record store are never candidates. Nothing in
// this block may throw into a settle path.
//
// Root-local, like the U3 D5 boundary above: the sweep walks the sessions root
// the settled run actually wrote to, so a dir retained under a previous
// STORAGE_DIR root is not reclaimed by a later settle under a new one.
// ---------------------------------------------------------------------------

/** Brand on a retained session dir — the sweep's only selection criterion. */
const RETAINED_MARKER = '.transport-retained';
/** Keep at most this many retained dirs (oldest marker mtime goes first). */
const RETAINED_MAX_DIRS = 5;
/** Keep the marked set under this total on-disk size. */
const RETAINED_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** Drop a retained dir once its marker is older than this. */
const RETAINED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * Below this size there is nothing worth a retention slot: a run that died on a
 * connection error before its first assistant turn leaves a start-entry-only
 * file (the SDK writes the header at create()), and pointing a retry at a
 * contentless file is worse than not pointing at all.
 */
const RETAINED_MIN_BYTES = 2 * 1024;

/**
 * Recursive on-disk size of `dir`. Unreadable entries count as zero and
 * symlinks are never followed, so the walk cannot escape `dir`.
 */
function dirTotalBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // raced with a delete — size it as absent
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
      } else if (entry.isFile()) {
        try {
          total += statSync(child).size;
        } catch {
          // vanished mid-walk — ignore
        }
      }
    }
  }
  return total;
}

/**
 * Enforce the #404 caps over the marked session dirs beside `currentDir`.
 *
 * `currentDir` is EXEMPT for the settle that just marked it. Without that, a
 * single over-cap dir would be deleted at the instant it was retained — and the
 * largest, most salvageable runs are exactly the ones that would lose. So one
 * dir may overshoot by one; the NEXT settle reclaims it.
 *
 * Best-effort by construction: selection is guarded, and deletion goes through
 * the validated, never-throwing `pruneSessionDir`.
 */
function sweepRetainedSessions(currentDir: string): void {
  const current = resolve(currentDir);
  const root = dirname(current);
  if (basename(root) !== SESSIONS_SUBDIR) return; // never walk outside sessions/
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return; // root missing/unreadable — nothing to bound
  }
  const now = Date.now();
  const retained: Array<{ dir: string; size: number; markedAt: number }> = [];
  for (const name of names) {
    // Only ids our own spawn can mint are sweepable; a foreign name is left for
    // a human instead of being deleted on a guess.
    try {
      assertSafeAgentId(name);
    } catch {
      continue;
    }
    const dir = join(root, name);
    const marker = join(dir, RETAINED_MARKER);
    // UNMARKED ⇒ interrupted (D3), live, or foreign. Never a candidate.
    if (!existsSync(marker)) continue;
    try {
      retained.push({ dir, size: dirTotalBytes(dir), markedAt: statSync(marker).mtimeMs });
    } catch {
      // marker disappeared between the check and the stat — re-read as unmarked
    }
  }
  retained.sort((a, b) => a.markedAt - b.markedAt);
  let count = retained.length;
  let total = retained.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of retained) {
    if (entry.dir === current) continue; // this settle's own dir — see the doc comment
    // Ages ascend with the sort, so the oldest candidate's age speaks for the rest.
    const tooMany = count > RETAINED_MAX_DIRS;
    const tooBig = total > RETAINED_MAX_TOTAL_BYTES;
    const tooOld = now - entry.markedAt > RETAINED_MAX_AGE_MS;
    if (!tooMany && !tooBig && !tooOld) break;
    pruneSessionDir(basename(entry.dir), entry.dir);
    count -= 1;
    total -= entry.size;
  }
}

// ---------------------------------------------------------------------------
// Issue #554: temp residue from the atomic record writer.
//
// A SIGKILL cannot run `writeFileAtomicSync`'s cleanup, so `.tmp` siblings
// accumulate in the agent store (measured: 8 leftovers in 20 kills). The record
// scans filter `.json`, so they are invisible to every reader — which is exactly
// why they need their own bounded sweep instead of aging out silently.
//
// The 1-hour age floor is the safety property: a temp belonging to a LIVE
// writer must survive another process's boot, and a writer that is merely slow
// can hold one for seconds, not an hour. A fresh temp is NEVER removed.
// ---------------------------------------------------------------------------

/** Only temps older than this are sweepable — a live writer's temp is younger. */
export const AGENT_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Remove `*.tmp` residue in the agent store older than one hour. Returns the
 * number removed. Never throws: the store may be missing or unwritable, and a
 * boot must not fail on hygiene.
 */
export function sweepAgentRecordTemps(): number {
  let names: string[];
  try {
    names = readdirSync(STORAGE_DIR);
  } catch {
    return 0; // store absent/unreadable — nothing to bound
  }
  const now = Date.now();
  let swept = 0;
  for (const name of names) {
    if (!name.endsWith('.tmp')) continue;
    const file = join(STORAGE_DIR, name);
    try {
      if (now - statSync(file).mtimeMs <= AGENT_TEMP_MAX_AGE_MS) continue;
      unlinkSync(file);
      swept += 1;
    } catch {
      // vanished between the readdir and the stat/unlink, or the store is not
      // writable — leave it for the next boot.
    }
  }
  return swept;
}

/**
 * Retain `dir` for the #401 resume preamble: brand it with the retention marker
 * (its mtime is the recency source) and enforce the caps.
 *
 * Returns TRUE when the dir is now retained — the caller then SKIPS the prune —
 * and FALSE when retention was skipped or failed, in which case the caller must
 * prune as before. Fail-closed on purpose: retention is an optimization, while
 * boundedness is the invariant, and a dir whose marker write failed would be
 * invisible to the sweep forever.
 */
function retainSessionDir(id: string, dir: string): boolean {
  try {
    if (!isSessionDirFor(id, dir) || !existsSync(dir)) return false;
    // Issue #408: a retained settle is the longest-lived session dir — repair
    // the dir mode (the traversal boundary) and its files while it is cheap.
    ensureOwnerOnlyDir(dir);
    repairOwnerOnlyFiles(dir);
    if (dirTotalBytes(dir) < RETAINED_MIN_BYTES) return false;
    writeFileSync(join(dir, RETAINED_MARKER), `${new Date().toISOString()}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch (err) {
    log.warn(`Not retaining session dir for ${id} (marker write failed)`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  try {
    sweepRetainedSessions(dir);
  } catch (err) {
    // The sweep guards its own steps; this is belt-and-braces so a settle can
    // never be broken by hygiene.
    log.warn(`Retained-session sweep failed for ${id}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return true;
}

/**
 * Persist agent record to disk
 */
function persistAgent(agent: BackgroundAgent): void {
  // F24: agent.id may come from a disk-loaded record (loadAgent JSON.parse's
  // the id field unvalidated). A planted record with a traversal id would
  // make join() escape STORAGE_DIR — validate BEFORE building the write path.
  const filePath = agentRecordPath(agent.id);
  if (!filePath) {
    log.error(`Refusing to persist agent with invalid id: ${agent.id}`);
    return;
  }
  ensureStorageDir();
  // Strip live/non-serializable fields before stringify — `_sessionRef` holds the
  // ENTIRE live pi session graph (1.4MB+ for an empty session, and uninitialized
  // getters like Theme can make JSON.stringify throw). `_sessionFile` (U2) is the
  // on-disk session path — live-only bookkeeping for precise pruning, never a
  // persisted record field (D4).
  const { _sessionRef, _sessionFile, ...persistable } = agent;
  try {
    // Issue #554: atomic (temp+rename) so a SIGKILL between the truncate and the
    // write cannot leave a torn record. `mode` is applied on the temp and
    // survives the rename (the inode changes; the record is still `0o600`).
    // F6 (issue #29): records contain task, error, result.messages (full
    // conversation) and finalOutput — write owner-only (0o600) so other local
    // users cannot read subagent tasks/output. mode applies on file CREATE;
    // pre-existing files keep their old mode (not retroactive) — and a
    // read-only record no longer blocks the write: a writable DIRECTORY does
    // (issue #554's accepted permission-contract change).
    writeFileAtomicSync(filePath, JSON.stringify(persistable, null, 2));
  } catch (err) {
    // Log but never throw — persistence must not break execution
    log.error(`Failed to persist agent ${agent.id}`, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * The agent store's record path for `id`: `<STORAGE_DIR>/<id>.json`.
 *
 * F24: ids reach the store from disk and from LLM tool params, and `join` does
 * not sanitize `../` or absolute segments — validate BEFORE building the write
 * path. `null` means "no record is addressable for this id" (the writer could
 * never have created one), which every reader treats as absent.
 *
 * Issue #546 (major 2): the ONE path helper. `persistAgent`, `loadAgent`, the
 * tri-state reader and `flipAgentRecord` all build the path here, so the
 * absence test and the write target cannot drift apart.
 */
function agentRecordPath(id: string): string | null {
  try {
    assertSafeAgentId(id);
  } catch {
    return null;
  }
  return join(STORAGE_DIR, `${id}.json`);
}

/** The tri-state record read plus the #554 named failure kind. */
export interface AgentRecordRead {
  record: BackgroundAgent | null;
  exists: boolean;
  /** `"corrupt"` when the bytes are not JSON; `"unreadable"` when stat/read failed. */
  reason?: AgentRecordFailureReason;
}

/**
 * Issue #546 (major 2): the disk-only, TRI-STATE read of one agent record.
 *
 * `loadAgent` collapses "there is no record" and "there is a record I cannot
 * parse" into `null`, and the flip must not: the first means nothing durable can
 * go stale (retire the marker), the second means we know nothing (keep it).
 * `exists` is the stat of the validated path, so a chmod-000 or corrupt file
 * reports `{ record: null, exists: true }`.
 *
 * Issue #554: the two failure kinds are NAMED on the result (`reason`) instead
 * of being collapsed — `"corrupt"` (the file read but JSON.parse rejected it:
 * repair the file) vs `"unreadable"` (stat/read failed: fix permissions or the
 * filesystem). The flip's decisions are unchanged; only the boot ledger can now
 * count the corrupt subset by name.
 */
export function readAgentRecordFromDisk(id: string): AgentRecordRead {
  const filePath = agentRecordPath(id);
  if (!filePath) return { record: null, exists: false };
  try {
    statSync(filePath);
  } catch (err) {
    // ONLY `ENOENT` is a CONFIRMED absence. `existsSync` also answers false when a
    // parent directory cannot be traversed (EACCES): reporting that as absence
    // lets the flip retire a marker over a record that is still `running`
    // (r2 major 1). An uncertain stat is treated like an unreadable record —
    // `exists: true`, `record: null` — so the marker is kept and counted failed.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { record: null, exists: false };
    log.warn(`Could not stat agent record ${id} — treating it as unreadable`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { record: null, exists: true, reason: 'unreadable' };
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch (err) {
    log.warn(`Could not read agent record ${id} — treating it as unreadable`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { record: null, exists: true, reason: 'unreadable' };
  }
  try {
    return { record: JSON.parse(text), exists: true };
  } catch {
    // The bytes are there and they are not JSON (a torn write before #554, or a
    // zero-byte file). Never repaired or retired here — the count names them.
    return { record: null, exists: true, reason: 'corrupt' };
  }
}

/**
 * Load agent record from disk. `null` on absent OR unreadable — use
 * `readAgentRecordFromDisk` wherever the difference matters (issue #546).
 */
function loadAgent(id: string): BackgroundAgent | null {
  return readAgentRecordFromDisk(id).record;
}

/**
 * Get agent record by ID
 */
export function getAgent(id: string): BackgroundAgent | null {
  // F24: id may arrive from LLM tool params (get_agent_status, steer_subagent,
  // get_agent_result). Validate BEFORE any map/fs access — path.join does not
  // sanitize "../" or absolute segments, so a traversal id like "../../etc/foo"
  // would otherwise read arbitrary .json files via loadAgent(). Invalid ids
  // surface as "agent not found" to tool callers.
  try {
    assertSafeAgentId(id);
  } catch {
    return null;
  }
  return agents.get(id) || loadAgent(id);
}

/**
 * Option B U1: every agent record persisted on disk (cross-session — the
 * `.pi/subagents/` store survives a process death; the conductor's session run
 * entries do not). Boot recovery does NOT use this: it sources candidates from
 * the durable run registry and reads background records ONE at a time by id
 * (`recoverInflightRuns`'s `readAgentRecord`), precisely to avoid parsing the
 * whole store; production has no caller for this sweep. Unreadable/corrupt
 * files and unsafe ids are skipped, never thrown.
 */
export function listPersistedAgents(): BackgroundAgent[] {
  let files: string[];
  try {
    if (!existsSync(STORAGE_DIR)) return [];
    files = readdirSync(STORAGE_DIR);
  } catch {
    return [];
  }
  const records: BackgroundAgent[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const id = file.slice(0, -'.json'.length);
    try {
      assertSafeAgentId(id);
    } catch {
      continue;
    }
    const record = loadAgent(id);
    if (record) records.push(record);
  }
  return records;
}

// ---------------------------------------------------------------------------
// Issue #396: retry lineage for `get_subagent_result`.
//
// A run id is not necessarily the id of the run that actually finished it: the
// background transport auto-retry (#365) re-dispatches the same logical task as
// `attempt: 2`, and a manual `retryRunId` can mint attempt 3 whose `resumeOf`
// points at attempt 2. The durable agent store therefore has to be consulted
// before "not found" or a terminal source status is reported as final.
//
// Two properties drive the implementation:
//
//   1. ID FORM — notices render the first 8 hex characters of a UUID, while
//      `resumeOf`/record ids are full UUIDs. Resolve a unique 8-hex prefix
//      before either the record read or the lineage match; an ambiguous prefix
//      is refused explicitly rather than guessed.
//   2. COST — the agent store is large and never pruned (measured 2026-10:
//      ~1160 records / ~116 MB on the live store; a full parse is ~0.5 s per
//      tool call, and a synthetic 100 KB-payload fixture of the same shape
//      measures ~225 MB). This reader
//      stats first, keeps only records inside a 7-day mtime window, caps the
//      number read at `RETRY_SCAN_CAP`, and extracts just the identity fields
//      with a top-level scanner instead of JSON-parsing result.messages.
//
// Deliberately NOT `listPersistedAgents()`: that sweep full-parses every
// record, and its "production has no caller" comment documents that decision.
// ---------------------------------------------------------------------------

/** How far back the lineage reader looks (mtime of the record file). */
export const RETRY_SCAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Upper bound on records read for one lineage answer. */
const RETRY_SCAN_CAP = 200;

/** The scan window in whole days (the user-facing caveat derives from it). */
export const RETRY_SCAN_WINDOW_DAYS = RETRY_SCAN_WINDOW_MS / (24 * 60 * 60 * 1000);

/** The short form rendered by notices: the first 8 hex characters of a UUID. */
const SHORT_AGENT_ID_RE = /^[0-9a-f]{8}$/i;

/**
 * The single source of the retry-identity key set, shared with the scanner tests
 * (`src/__tests__/json-scanner.test.ts`).
 */
export const RETRY_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'dispatchId',
  'resumeOf',
  'attempt',
  'status',
  'startedAt',
  // Issue #616: the retry cause. Read by the shallow scanner so a dispatch-scoped
  // stop can scope itself to `transport` without a full record parse.
  'retryCause',
]);

const AGENT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'running',
  'steered',
  'completed',
  'failed',
  'stopped',
]);

/** One record's lineage-relevant fields — never its result/transcript. */
export interface RetryRecordIdentity {
  id: string;
  dispatchId?: string;
  resumeOf?: string;
  attempt: number;
  status: AgentStatus;
  /** Epoch milliseconds (agent records store ms; registry ISO is normalised). */
  startedAt: number;
  /**
   * Issue #616: why this attempt exists, when the record says. ABSENT means
   * UNKNOWN — neither cause is assumed, and unknown is never the stop-scoped
   * `transport`.
   */
  retryCause?: RetryCause;
}

export type AgentIdResolution =
  | { kind: 'resolved'; id: string }
  | { kind: 'ambiguous'; matches: string[] }
  | { kind: 'unresolved'; id: string };

export interface RetryLineage {
  id: string;
  /** Every known attempt of the logical dispatch, ordered by attempt/start. */
  family: RetryRecordIdentity[];
  /** The requested id's own record, when it exists. */
  found: RetryRecordIdentity | null;
  /** The newest attempt in the family. */
  latest: RetryRecordIdentity | null;
  /** Registry entries that name the id itself or a member of its family. */
  inflight: InflightRun[];
  /**
   * Issue #616 (Q7): whether the scan was TRUNCATED, which is what a caller
   * needs to avoid printing a universal claim over a partial read. `capped` is
   * the `RETRY_SCAN_CAP` cut; a record older than `windowDays` is the caller's
   * own check (it knows the requested record's `startedAt`).
   */
  bounds: { capped: boolean; windowDays: number };
}

function isSafeAgentId(id: string): boolean {
  try {
    assertSafeAgentId(id);
    return true;
  } catch {
    return false;
  }
}

/**
 * Issue #546: what a record flip actually did — the value the boot ledger counts
 * (see `flipAgentRecord`). `false` is the fail-closed "not settled" outcome.
 */
export type AgentFlipOutcome = 'repaired' | 'retired' | false;

export function isTerminalAgentStatus(status: AgentStatus): boolean {
  // Issue #616: the vocabulary lives in `types.ts` (one definition, two readers —
  // this export and the stop contract's post-stop verification).
  return isTerminalAgentStatusValue(status);
}

function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === 'string' && AGENT_STATUSES.has(value);
}

function normalizeStartedAt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function safeListInflightRuns(): InflightRun[] {
  try {
    return listInflightRuns();
  } catch {
    return [];
  }
}

/**
 * Resolve the tool's id parameter before any record lookup. A full UUID passes
 * through; a unique 8-hex prefix resolves to its full id; multiple matches are
 * returned as `ambiguous` (fail closed); anything else stays unresolved and
 * follows today's not-found path.
 *
 * Candidates come from live records, the agent store's file names, and the
 * in-flight registry — every surface on which an id can currently exist.
 */
export function resolveAgentId(raw: string): AgentIdResolution {
  if (isSafeAgentId(raw)) return { kind: 'resolved', id: raw };
  if (!SHORT_AGENT_ID_RE.test(raw)) return { kind: 'unresolved', id: raw };

  const needle = raw.toLowerCase();
  const matches = new Set<string>();

  for (const id of agents.keys()) {
    if (id.toLowerCase().startsWith(needle)) matches.add(id);
  }

  try {
    if (existsSync(STORAGE_DIR)) {
      for (const file of readdirSync(STORAGE_DIR)) {
        if (!file.endsWith('.json')) continue;
        const id = file.slice(0, -'.json'.length);
        if (isSafeAgentId(id) && id.toLowerCase().startsWith(needle)) matches.add(id);
      }
    }
  } catch {
    // An unreadable store is not a prefix match — fall through to the registry.
  }

  for (const run of safeListInflightRuns()) {
    if (run.id.toLowerCase().startsWith(needle)) matches.add(run.id);
  }

  const ids = [...matches].sort();
  if (ids.length === 1) return { kind: 'resolved', id: ids[0] };
  if (ids.length > 1) return { kind: 'ambiguous', matches: ids };
  return { kind: 'unresolved', id: raw };
}

// ---------------------------------------------------------------------------
// Shallow JSON identity reader
// ---------------------------------------------------------------------------

type JsonScalar = string | number | boolean | null;

function skipWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

/**
 * Read one JSON string starting at `start`; returns the decoded `value` and the
 * offset just past the closing quote. Offsets are UTF-16 code units.
 *
 * Contract (pinned by `src/__tests__/json-scanner.test.ts`, issue #428):
 *  - precondition: `start` is the `"` that opens the value.
 *  - never throws; `end` is always a number in
 *    `[start, max(start, text.length)]` (when `start` is past the end, it
 *    returns `start`).
 *  - unterminated string -> `end === text.length` and `value` is the raw
 *    remainder (D1): a corrupt record is skipped by the caller, never surfaced
 *    as an error.
 *  - the value is `JSON.parse`'s when it parses. When it does not (an invalid
 *    escape), the fallback returns the RAW text between the quotes with a
 *    correct `end` (D5) — best-effort: an invalid escape inside `"id"` yields a
 *    value `assertSafeAgentId` rejects, so the record leaves retry lineage.
 *  - an escape consumes exactly one following character, including `\\` and
 *    `\"`; a `"` reached after an escape is content, not a terminator.
 * Exposed for tests; not part of the reader API (architecture-rules.test.ts).
 */
export function readJsonStringAt(text: string, start: number): { value: string; end: number } {
  let i = start + 1;
  let escaped = false;
  while (i < text.length) {
    const char = text[i];
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (char === '"') {
      const raw = text.slice(start, i + 1);
      i += 1;
      try {
        return { value: JSON.parse(raw) as string, end: i };
      } catch {
        return { value: raw.slice(1, -1), end: i };
      }
    }
    i += 1;
  }
  return { value: text.slice(start + 1), end: i };
}

/**
 * Skip one JSON value (scalar, object, or array) without parsing it; returns the
 * offset just past the value. Offsets are UTF-16 code units.
 *
 * Contract (pinned by `src/__tests__/json-scanner.test.ts`, issue #428):
 *  - precondition: `start` is the value's FIRST character; the caller has
 *    already skipped whitespace (`scanTopLevelScalars` does, via `skipWhitespace`).
 *  - never throws; always returns a number in
 *    `[start, max(start, text.length)]` (when `start` is past the end, it
 *    returns `start`).
 *  - unterminated container or string -> `text.length` (D1: corrupt records are
 *    dropped upstream by `readAgentIdentity`, never surfaced as an error).
 *  - containers are depth-counted on a single pass, +1 for `{`/`[` and -1 for
 *    `}`/`]`; the counting is bracket-TYPE-AGNOSTIC, so `'[1}'` ends at 3.
 *    Strictness is `JSON.parse`'s job (D3).
 *  - the scalar branch scans to the first `,` or `}` or EOF — it does NOT stop
 *    at `]` (D4), so `'1]'` returns 2. Both call sites sit in an object's
 *    top-level value position, so `]` is unreachable on valid input.
 * Exposed for tests; not part of the reader API (architecture-rules.test.ts).
 */
export function skipJsonValue(text: string, start: number): number {
  if (text[start] === '"') return readJsonStringAt(text, start).end;
  if (text[start] === '{' || text[start] === '[') {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === '{' || char === '[') depth += 1;
      else if (char === '}' || char === ']') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    return text.length;
  }
  let i = start;
  while (i < text.length && text[i] !== ',' && text[i] !== '}') i += 1;
  return i;
}

function parseJsonScalar(raw: string): JsonScalar {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (raw !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return raw;
}

/**
 * Extract top-level scalar fields from a record's JSON text. Nested values
 * (notably `result.messages` and `finalOutput`) are skipped, not parsed — the
 * reader only ever touches the six identity keys.
 *
 * Contract (pinned by `src/__tests__/json-scanner.test.ts`, issue #428):
 *  - never throws; a record with no leading `{` yields an empty map.
 *  - whitespace around the braces, keys, `:` and values is skipped with
 *    `/\s/` — deliberately WIDER than JSON's four whitespace characters, so a
 *    BOM- or NBSP-prefixed record is still read instead of silently vanishing
 *    from retry lineage (D2).
 *  - a wanted key holding a container is skipped, not read (the key stays
 *    absent); a wanted key holding a scalar is parsed with `parseJsonScalar`.
 *  - a non-wanted key's value is skipped with `skipJsonValue`, whole — a nested
 *    `"status"` or `"attempt"` inside `result.messages` is never mistaken for a
 *    top-level one.
 *  - a duplicate key keeps the last value; a malformed byte stops the scan
 *    rather than hanging it.
 * Exposed for tests; not part of the reader API (architecture-rules.test.ts).
 */
export function scanTopLevelScalars(text: string, wanted: ReadonlySet<string>): Map<string, JsonScalar> {
  const out = new Map<string, JsonScalar>();
  let i = skipWhitespace(text, 0);
  if (text[i] !== '{') return out;
  i += 1;

  while (i < text.length) {
    i = skipWhitespace(text, i);
    if (i >= text.length) break;
    const char = text[i];
    if (char === '}') break;
    if (char === ',') {
      i += 1;
      continue;
    }
    if (char !== '"') {
      // Malformed object: make progress rather than looping forever.
      i += 1;
      continue;
    }

    const keyStart = i;
    const key = readJsonStringAt(text, i);
    i = skipWhitespace(text, key.end);
    if (text[i] !== ':') break;
    i = skipWhitespace(text, i + 1);
    if (i >= text.length) break;

    if (wanted.has(key.value)) {
      const valueStart = text[i];
      if (valueStart === '"') {
        const value = readJsonStringAt(text, i);
        out.set(key.value, value.value);
        i = value.end;
      } else if (valueStart === '{' || valueStart === '[') {
        i = skipJsonValue(text, i);
      } else {
        let end = i;
        while (end < text.length && text[end] !== ',' && text[end] !== '}') end += 1;
        out.set(key.value, parseJsonScalar(text.slice(i, end).trim()));
        i = end;
      }
    } else {
      i = skipJsonValue(text, i);
    }

    if (i <= keyStart) break;
  }

  return out;
}

/** Read one agent record's identity fields; null when malformed/incomplete. */
function readAgentIdentity(file: string): RetryRecordIdentity | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch {
    return null;
  }

  const fields = scanTopLevelScalars(text, RETRY_IDENTITY_KEYS);
  const embeddedId = fields.get('id');
  const id = typeof embeddedId === 'string' ? embeddedId : basename(file, '.json');
  if (!isSafeAgentId(id)) return null;

  const status = fields.get('status');
  if (!isAgentStatus(status)) return null;

  const startedAt = normalizeStartedAt(fields.get('startedAt'));
  if (startedAt === null) return null;

  const attemptValue = fields.get('attempt');
  const attempt =
    typeof attemptValue === 'number' && Number.isFinite(attemptValue) && attemptValue > 0
      ? Math.floor(attemptValue)
      : 1;

  const dispatchId = fields.get('dispatchId');
  const resumeOf = fields.get('resumeOf');
  const retryCause = fields.get('retryCause');
  return {
    id,
    status,
    startedAt,
    attempt,
    ...(typeof dispatchId === 'string' ? { dispatchId } : {}),
    ...(typeof resumeOf === 'string' ? { resumeOf } : {}),
    // Issue #616: an unrecognized cause is ABSENT (unknown), never coerced.
    ...(retryCause === 'transport' || retryCause === 'manual' ? { retryCause } : {}),
  };
}

/**
 * The bounded store read: stat every record (cheap), keep the ones inside the
 * mtime window, sort newest-first, cap at `RETRY_SCAN_CAP`, then read only the
 * surviving files' identity fields. Corrupt/unsafe records are skipped.
 *
 * `capped` reports whether the CAP cut anything (issue #616, Q7): a caller that
 * makes a universal claim over the answer must be able to say the scan was
 * truncated.
 */
function readRecentAgentIdentities(): { records: RetryRecordIdentity[]; capped: boolean } {
  let files: string[];
  try {
    if (!existsSync(STORAGE_DIR)) return { records: [], capped: false };
    files = readdirSync(STORAGE_DIR);
  } catch {
    return { records: [], capped: false };
  }

  const cutoff = Date.now() - RETRY_SCAN_WINDOW_MS;
  const recent: Array<{ file: string; mtime: number }> = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const id = file.slice(0, -'.json'.length);
    if (!isSafeAgentId(id)) continue;
    const fullPath = join(STORAGE_DIR, file);
    try {
      const stat = statSync(fullPath);
      if (stat.mtimeMs >= cutoff) recent.push({ file: fullPath, mtime: stat.mtimeMs });
    } catch {
      // Vanished between readdir and stat — not a lineage candidate.
    }
  }

  recent.sort((a, b) => b.mtime - a.mtime);
  const capped = recent.length > RETRY_SCAN_CAP;
  const records: RetryRecordIdentity[] = [];
  for (const entry of recent.slice(0, RETRY_SCAN_CAP)) {
    const record = readAgentIdentity(entry.file);
    if (record) records.push(record);
  }
  return { records, capped };
}

function identityFromAgent(agent: BackgroundAgent): RetryRecordIdentity | null {
  const startedAt = normalizeStartedAt(agent.startedAt);
  if (startedAt === null) return null;
  return {
    id: agent.id,
    status: agent.status,
    startedAt,
    attempt: agent.attempt ?? 1,
    ...(agent.dispatchId ? { dispatchId: agent.dispatchId } : {}),
    ...(agent.resumeOf ? { resumeOf: agent.resumeOf } : {}),
    ...(agent.retryCause ? { retryCause: agent.retryCause } : {}),
  };
}

function identityFromRegistry(run: InflightRun): RetryRecordIdentity | null {
  const startedAt = normalizeStartedAt(run.startedAt);
  if (startedAt === null) return null;
  return {
    id: run.id,
    // The registry has no status field: an entry being present IS the claim that
    // the run is in flight. Review 624 (F4): that claim is the WEAKEST one in the
    // family and is only used when no persisted record exists — see the fold in
    // `findRetryLineage`.
    status: 'running',
    startedAt,
    attempt: run.attempt ?? 1,
    ...(run.dispatchId ? { dispatchId: run.dispatchId } : {}),
    ...(run.retryCause ? { retryCause: run.retryCause } : {}),
  };
}

/**
 * The persisted identity for `id`, read OUTSIDE the shallow scan window.
 *
 * Review 624 (F4): `readRecentAgentIdentities` is bounded (7-day mtime window,
 * 200-record cap), so a record can be absent from it while its registry entry
 * survives — the crash-residue shape. One targeted read per registry entry (a
 * handful at most, never a scan) makes "the persisted record wins" independent
 * of that window. A record whose embedded id disagrees with its file name is not
 * this run's record and is ignored.
 */
function persistedIdentityFor(id: string): RetryRecordIdentity | null {
  const file = agentRecordPath(id);
  if (!file) return null;
  const persisted = readAgentIdentity(file);
  return persisted && persisted.id === id ? persisted : null;
}

/**
 * Find the logical dispatch family for `id`.
 *
 * Family membership is `dispatchId` (inherited by every attempt, including a
 * manual attempt 3 whose `resumeOf` names attempt 2). Records without a
 * `dispatchId` fall back to direct `resumeOf` matching. The registry is folded
 * in so an in-flight retry is visible without a store record.
 */
export function findRetryLineage(id: string, source?: BackgroundAgent | null): RetryLineage {
  const empty: RetryLineage = {
    id,
    family: [],
    found: null,
    latest: null,
    inflight: [],
    bounds: { capped: false, windowDays: RETRY_SCAN_WINDOW_DAYS },
  };
  if (!isSafeAgentId(id)) return empty;

  const scan = readRecentAgentIdentities();
  const byId = new Map<string, RetryRecordIdentity>();
  for (const record of scan.records) byId.set(record.id, record);

  const sourceIdentity = source && source.id === id ? identityFromAgent(source) : null;
  if (sourceIdentity) byId.set(id, sourceIdentity);

  const registry = safeListInflightRuns();
  for (const run of registry) {
    if (byId.has(run.id)) continue;
    // Review 624 (F4): a PERSISTED record is authoritative over the registry's
    // hardcoded `running` — even when the record fell outside the shallow scan
    // (its 7-day window or its 200-record cap). Without this, crash residue (a
    // registry entry outliving a terminal record) planned the terminal attempt as
    // live, `stopAgent` returned it unchanged, and the report printed
    // "Stopped agent …" for an attempt that was already dead.
    const identity = persistedIdentityFor(run.id) ?? identityFromRegistry(run);
    if (identity) byId.set(identity.id, identity);
  }

  const all = [...byId.values()];
  const found = byId.get(id) ?? sourceIdentity;
  // Newest-first so the dispatch chosen for an unknown id comes from its most
  // recent direct descendant, not from readdir order.
  const direct = all
    .filter((record) => record.resumeOf === id && record.id !== id)
    .sort((a, b) => b.attempt - a.attempt || b.startedAt - a.startedAt);
  const familyDispatch = found?.dispatchId ?? direct[0]?.dispatchId;

  const members = familyDispatch
    ? all.filter((record) => record.dispatchId === familyDispatch)
    : [...(found ? [found] : []), ...direct];

  const family = [...new Map(members.map((record) => [record.id, record])).values()];
  family.sort(
    (a, b) => a.attempt - b.attempt || a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );

  const latest = family.length > 0 ? family[family.length - 1] : null;
  const inflight = registry.filter(
    (run) => run.id === id || (familyDispatch !== undefined && run.dispatchId === familyDispatch),
  );

  return {
    id,
    family,
    found,
    latest,
    inflight,
    bounds: { capped: scan.capped, windowDays: RETRY_SCAN_WINDOW_DAYS },
  };
}

/**
 * Option B U1 (D3): read-modify-write the interrupted mark onto a persisted
 * agent record. Idempotent: an already-marked record is returned unchanged.
 * Returns null when the record does not exist.
 */
export function markAgentInterrupted(id: string, interruptedAt: string): BackgroundAgent | null {
  const agent = getAgent(id);
  if (!agent) return null;
  if (!agent.interruptedAt) {
    agent.interruptedAt = interruptedAt;
    agents.set(id, agent);
    persistAgent(agent);
  }
  return agent;
}

/**
 * Issue #574: state the run's KIND on the record, so the status flip that
 * follows persists it. A deadline and a user stop are both `status:"stopped"`;
 * only the category tells the two frictions apart.
 *
 * WHY BEFORE THE FLIP AND NOT AFTER: `updateAgentStatus` persists the record
 * itself, so a stamp written afterwards is absent from the bytes an observer
 * reads at the flip — and never lands at all if the settle that would write it
 * never arrives (a real stop is exactly that case: `stopAgent` persists
 * `stopped` before any abort settles).
 *
 * The `agents.set` is load-bearing: `getAgent` is memory-first, so a record that
 * exists only on disk would be re-loaded WITHOUT this stamp between the call and
 * its persist. Re-inserting the stamped object makes the flip write what this
 * function just said.
 */
function stampAgentKind(
  agent: BackgroundAgent,
  errorCategory: ErrorCategory,
  stopReason: string,
): void {
  agent.errorCategory = errorCategory;
  agent.stopReason = stopReason;
  agents.set(agent.id, agent);
}

/**
 * Update agent status
 */
export function updateAgentStatus(id: string, status: AgentStatus, error?: string): BackgroundAgent | null {
  const agent = getAgent(id);
  if (!agent) return null;
  
  agent.status = status;
  if (status === 'completed' || status === 'failed' || status === 'stopped') {
    agent.completedAt = Date.now();
  }
  if (error) agent.error = error;
  
  agents.set(id, agent);
  persistAgent(agent);

  if (status === 'running') {
    eventBus.emit(eventBus.createEvent('subagent:started', id, {}));
  } else if (status === 'completed') {
    eventBus.emit(eventBus.createEvent('subagent:completed', id, { error }));
  } else if (status === 'failed') {
    eventBus.emit(eventBus.createEvent('subagent:failed', id, { error }));
  } else if (status === 'stopped') {
    eventBus.emit(eventBus.createEvent('subagent:stopped', id, {}));
  } else if (status === 'steered') {
    eventBus.emit(eventBus.createEvent('subagent:steered', id, {}));
  }

  return agent;
}

/**
 * Issue #546: the agent-record step, in its TWO contracts — ONE shared disk
 * verdict, two different assumptions BEFORE the write.
 *
 * `settleLiveAgentRecord` is the LIVE pre-start writer (#542's pin). It runs in
 * the process that owns the in-memory map, so the MEMORY record must become
 * terminal in EVERY fault — an absent record, an unreadable record, a persist
 * that `persistAgent` swallows. A `running` memory row after a failed pre-start
 * is a lie this same process is still asked about (`get_subagent_result`,
 * `get_agent_status`), and it is exactly what #542 fixed: r3 reintroduced it by
 * making the live writer share the boot's disk-only decision.
 *
 * `flipAgentRecord` is the boot REPLAY (`recoverInflightRuns`'s
 * `applyRecordFlip`). A fresh process has no memory to trust, so it decides from
 * the DISK alone: absent ⇒ retire; present-but-unreadable ⇒ keep the marker and
 * count a failure; `running` + a provably dead owner ⇒ flip (the flip itself
 * loads the record into memory); already terminal ⇒ retire with no write.
 *
 * RETIREMENT IS THE SAME RULE ON BOTH SIDES: retire only when the disk is
 * terminal or PROVABLY absent (`ENOENT`); keep the marker when the disk is
 * `running` or unreadable. That is `terminalVerdictAfterWrite`.
 *
 * TOTAL: neither function throws. The outcome vocabulary:
 *
 *   - `'retired'`  — nothing durable is left to repair: no record is stored, or
 *     (replay only) it was already terminal, so no `completedAt` re-stamp and no
 *     second `subagent:failed`. The marker may be retired;
 *   - `'repaired'` — the record was written and the store says terminal;
 *   - `false`      — the end state is UNCERTAIN: present-but-unreadable/corrupt,
 *     a write that did not land, or a live id that is in neither the map nor the
 *     store. The caller keeps the marker (fail-closed).
 */
export function flipAgentRecord(id: string, status: RecordFlipStatus, error?: string): AgentFlipOutcome {
  // PRE-FLIP READ: the DISK, not the in-memory map (major 2 + 3). `getAgent` is
  // memory-first, and that map is module state that can hold a record another
  // process already flipped — deciding on it would re-stamp `completedAt` and
  // re-emit `subagent:failed` for a run that is already settled. Reading the
  // store first makes a boot that begins after another finished INERT, makes a
  // same-process retry attempt the write again once the store is writable, and
  // separates confirmed absence from present-but-unreadable.
  const before = readAgentRecordFromDisk(id);
  if (!before.exists) return 'retired';              // confirmed absence (or unsafe id)
  if (!before.record) {
    // Present but unreadable/corrupt: we know nothing, so we may not retire the
    // only marker that can repair it.
    log.warn(`Could not read the agent record for ${id} — keeping the record-flip marker`, {});
    return false;
  }
  if (isTerminalAgentStatus(before.record.status)) return 'retired';  // replay is inert
  let touched: BackgroundAgent | null = null;
  try {
    touched = updateAgentStatus(id, status, error);
  } catch (err) {
    log.warn(`Failed to flip the terminal record for ${id}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    // persistAgent strips the ref from the persisted copy anyway, so this is
    // memory-only — and it must run even when the flip's own try failed.
    if (touched) touched._sessionRef = undefined;
  }
  return terminalVerdictAfterWrite(id);
}

/**
 * The DISK verdict after a terminal write, shared by both contracts above:
 *
 *   - `'repaired'` — the store says the record is terminal;
 *   - `'retired'`  — no record is stored (confirmed `ENOENT`, or the id is not
 *     addressable): nothing durable can go stale, so the marker's only purpose
 *     is vacuous;
 *   - `false`      — the store cannot tell: present-but-unreadable/corrupt, or
 *     the write was swallowed and the record is STILL `running`. `false` is the
 *     value that keeps the caller's marker for the next boot.
 *
 * `persistAgent` swallows write errors (V8), so a throw-free write is not a
 * landed write: the verdict is read from the STORE, never inferred from a
 * return value.
 */
function terminalVerdictAfterWrite(id: string): AgentFlipOutcome {
  const after = readAgentRecordFromDisk(id);
  if (!after.exists) return 'retired';               // vanished/writable: nothing durable left
  if (!after.record) {
    log.warn(`Could not re-read the agent record for ${id} after the flip`, {});
    return false;
  }
  return isTerminalAgentStatus(after.record.status) ? 'repaired' : false;
}

/**
 * Issue #546 r4 (the #542 pin): the LIVE writer's record step — MEMORY first,
 * disk verdict second. TOTAL: it never throws.
 *
 * The memory write is NOT conditional on the disk. Whatever the store says —
 * absent, unreadable, still `running` after a swallowed persist — this process's
 * record must read terminal the moment the pre-start path returns. Only the
 * RETIREMENT is conditional, and it is conditional on the disk:
 *
 *   disk absent        → `'retired'`  (nothing durable to repair: retire the marker)
 *   disk terminal      → `'repaired'` (retire the marker)
 *   disk `running`     → `false`      (a persist was swallowed: KEEP the marker)
 *   disk unreadable    → `false`      (we cannot tell: KEEP the marker)
 *
 * `updateAgentStatus` returns `null` only when the id is in neither the map nor
 * the store — impossible for an id this process just registered, and a `false`
 * (keep the marker) if it ever happens, because then nothing is pinned.
 *
 * `_sessionRef` is NOT released here: the caller's release is a plain statement
 * outside every `try` (it cannot throw and must always run) and `persistAgent`
 * strips the ref from the persisted copy anyway.
 */
function settleLiveAgentRecord(id: string, status: RecordFlipStatus, error?: string): AgentFlipOutcome {
  try {
    if (!updateAgentStatus(id, status, error)) {
      log.warn(`Could not settle the live agent record for ${id} — it is in neither the map nor the store`, {});
      return false;
    }
  } catch (err) {
    // Contained: `updateAgentStatus` mutates the map BEFORE it persists and
    // emits, so the memory record is terminal even when this throws. The disk
    // verdict below still decides whether the marker may be retired.
    log.warn(`Failed to flip the terminal record for ${id}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return terminalVerdictAfterWrite(id);
}

/**
 * Issue #179 (D4): when a run ends in a failure, the prose extracted by
 * extractFinalOutput may come from an EARLIER turn — the failing turn carries
 * no text of its own. Prefixing the failure reason makes the output honest
 * instead of a plausible-looking success narrative.
 */
export function buildFailureHeadline(reason: string, output: string): string {
  const trimmed = output.trim();
  return trimmed ? `${reason}\n\n${trimmed}` : reason;
}

/**
 * Issue #179 (D3/D4): a run that ended without a terminal answer must still
 * record WHY. When the provider supplied no message, synthesize one from the
 * stopReason so the run entry never claims a failure with an empty reason.
 */
function defaultTerminalMessage(stopReason: string | undefined): string {
  switch (stopReason) {
    case 'error':
      return 'Run ended with a provider error (stopReason "error")';
    case 'length':
      return 'Run ended early: output length limit reached (stopReason "length")';
    case 'toolUse':
      return 'Run ended mid-turn without a final answer (stopReason "toolUse")';
    case 'deferred':
      return 'Run ended deferred without a final answer (stopReason "deferred")';
    case 'pending':
      return 'Run ended while still pending (stopReason "pending")';
    default:
      return 'Run ended without completing';
  }
}

/**
 * Extract the final assistant text from a session's messages.
 * Falls back to the LAST assistant message with non-empty text content — the
 * final message is often a tool-call-only turn (agent stopped mid-turn, failed,
 * or hit the deadline), and that turn carries no text of its own.
 */
export function extractFinalOutput(session: { messages: Array<{ role: string; content?: Array<{ type: string; text?: string }> | string | null }> }): string {
  const assistants = [...session.messages].reverse().filter(m => m.role === 'assistant');
  for (const msg of assistants) {
    const content = msg.content;
    let text = '';
    if (Array.isArray(content)) {
      text = content.filter(c => c.type === 'text').map(c => c.text ?? '').join('');
    } else if (typeof content === 'string') {
      text = content;
    }
    if (text.trim()) return text;
  }
  return '';
}

/**
 * Set the final assistant output captured from the agent's session
 */
export function setAgentFinalOutput(id: string, output: string): BackgroundAgent | null {
  const agent = getAgent(id);
  if (!agent) return null;
  
  agent.finalOutput = output;
  
  agents.set(id, agent);
  persistAgent(agent);
  return agent;
}

/**
 * Update a background agent's worktree branch/outcome metadata (e.g. when a
 * failed transport auto-retry retires attempt 1's retained worktree) and
 * persist the updated record so `get_subagent_result` reflects the final state.
 */
export function updateAgentWorktreeResult(
  id: string,
  info: { gitBranch?: string; worktreeOutcome: string },
): BackgroundAgent | null {
  const agent = getAgent(id);
  if (!agent) return null;

  agent.result = {
    ...(agent.result ?? {}),
    exitCode: agent.result?.exitCode ?? (agent.status === 'completed' ? 0 : 1),
    messages: agent.result?.messages ?? [],
    stderr: agent.result?.stderr ?? '',
    usage: agent.result?.usage ?? EMPTY_USAGE,
    ...(info.gitBranch ? { gitBranch: info.gitBranch } : {}),
    worktreeOutcome: info.worktreeOutcome,
  };

  agents.set(id, agent);
  persistAgent(agent);
  return agent;
}

/**
 * Stop a running agent — REAL abort (PR #28 W1).
 *
 * Probe contract (sdk-abort-contract.test.ts): session.prompt() RESOLVES on
 * abort — the SDK's runWithLifecycle catches the AbortError and converts it
 * into a failure message with stopReason "aborted". So:
 *   1. set status 'stopped' FIRST (the .then in spawnBackgroundSession will
 *      fire after abort settles and must not overwrite it), then
 *   2. await session.abort() (waits for the agent to become idle), then
 *   3. complete the transcript.
 */
export async function stopAgent(id: string): Promise<BackgroundAgent | null> {
  const agent = getAgent(id);
  if (!agent) return null;
  // Nothing to stop — already terminal.
  if (agent.status === 'completed' || agent.status === 'failed' || agent.status === 'stopped') {
    return agent;
  }

  // Issue #574: the KIND comes before the flip that persists it — this is the
  // earliest observable point of a user stop (the abort settles later, if at
  // all).
  stampAgentKind(agent, 'aborted', 'aborted');

  // Mark stopped BEFORE aborting so the spawnBackgroundSession .then handler
  // (which fires after the run settles) keeps the stopped state.
  updateAgentStatus(id, 'stopped');

  const session = agent._sessionRef;
  if (session) {
    try {
      await session.abort();
    } catch (err) {
      // Abort can throw if the session is mid-dispose; the status flip above
      // is already recorded, so this is non-fatal.
      log.warn(`stopAgent: abort failed for ${id}`, { error: (err as Error).message });
    }
  }

  transcript.completeTranscript(id, 'stopped');
  return agent;
}

/**
 * Steer a running agent by injecting a message into its live session.
 *
 * Issue #241: steering DELIVERS via the SDK's `AgentSession.steer()` — the
 * message is queued while the agent is running and delivered after the current
 * assistant turn finishes its tool calls, before the next model call.
 *
 * Steering is NOT a state transition: the agent stays 'running' (no status
 * flip, no persistAgent) so REPEAT steers keep working. Delivery failures
 * propagate to the caller — a false success would tell the conductor a steer
 * landed when the agent never saw it. The transcript line is an audit record
 * written AFTER successful delivery, best-effort: a landed steer must never be
 * reported as failed because the audit write failed.
 */
export async function steerAgent(id: string, message: string): Promise<BackgroundAgent | null> {
  const agent = getAgent(id);
  if (!agent) return null;
  if (agent.status !== 'running') {
    throw new Error(`Cannot steer agent ${id}: status is ${agent.status}, not running`);
  }

  const session = agent._sessionRef;
  if (!session) {
    throw new Error(`Cannot steer agent ${id}: no live session (the run may be settling)`);
  }
  if (typeof session.steer !== 'function') {
    throw new Error('installed pi SDK has no AgentSession.steer — steering unsupported');
  }

  // Deliver FIRST — a rejection here must surface as a real tool error, never
  // a recorded-but-undelivered steer.
  await session.steer(message);

  // Audit line — best-effort. The steer already landed; an append failure is
  // logged, not propagated.
  try {
    transcript.appendEntry(id, 'user', `Steering: ${message}`);
  } catch (err) {
    log.warn(`steerAgent: transcript append failed for ${id}`, { error: (err as Error).message });
  }

  eventBus.emit(eventBus.createEvent('subagent:steered', agent.id, { message }));

  return agent;
}

/**
 * Get transcript path for an agent.
 *
 * Issue #276: the format lives in `transcript-path.ts` (the single source).
 * This re-export preserves the historical `session-manager.getTranscriptPath`
 * surface for `index.ts`'s dynamic import and the existing tests.
 */
export { transcriptPath as getTranscriptPath } from './transcript-path';

/**
 * Issue #466 (ADR 0026 D4): the pre-flight refusal for a repository whose
 * durable head-state record is still unresolved and whose owner is NOT alive —
 * i.e. the boot could not repair it (a dirty tree, an unreadable record, a
 * failed restore, or a boot that never ran in this project).
 *
 * Returns the message, or undefined when the dispatch may proceed. Ordered
 * BEFORE the dirty check because an unresolved record is the more specific
 * fact: the tree is on a branch a dead run left behind, and only this record
 * names its base. A record with a corrupt shape, and a record whose owner is
 * ALIVE, never refuse — the first cannot be acted on by either side (L1/L2 of
 * the dossier), and a live owner may still be writing its own run.
 *
 * The message names the BRANCH, the BASE and the COMMANDS (never a path):
 * `sanitizeErrorMessage` neutralises the cwd and its parent downstream (#460 §4.2).
 */
function unresolvedHeadStateRefusal(repoRoot: string): string | undefined {
  const read = readHeadState(repoRoot);
  if (read.state !== 'ok') return undefined;
  const record = read.record;
  if (classifyOwner(record.owner, defaultRecoveryDeps()) === 'alive') return undefined;
  const base = record.base.detached
    ? `detached HEAD at ${record.base.sha.slice(0, 8)}`
    : record.base.branch;
  const checkout = record.base.detached
    ? `git checkout --detach ${record.base.sha}`
    : `git checkout ${record.base.branch}`;
  return (
    `this repository still carries an unresolved branch-run state: the working tree was left on ` +
    `${record.workBranch} by an interrupted run whose recorded base is ${base}. ` +
    `Inspect it with \`git status\`, then restore the base by hand: ` +
    `git stash push -u -m "brl-subagent interrupted work" && ${checkout}. ` +
    `Keep ${record.workBranch} until its work is reviewed — it is the only copy.`
  );
}

/**
 * Spawn a background session using pi's session API
 * 
 * This creates a real pi session that runs independently.
 * The session can be polled later with getAgent() or steered with steerAgent().
 */
export async function spawnBackgroundSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  params: {
    task: string;
    type?: string;
    description?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
    systemPrompt?: string;
    /** Issue #411: conductor-authored resume context for an auto-retry,
     *  appended to the system prompt as a `<resume-context>` section —
     *  never inside the `<task>` fence. */
    resumeContext?: string;
    cwd?: string;
    toolOptions?: SubagentToolOptions;
    /** Per-agent deadline in ms — the session is aborted when exceeded (issue #28 W3). */
    timeout?: number;
    /** Git isolation for the background run — "branch" creates a work branch, "worktree" creates a linked worktree. */
    gitMode?: GitMode;
    /** Teardown policy for gitMode "worktree" (defaults to "keep-branch" in background). */
    worktreePolicy?: WorktreePolicy;
    /** Pre-validated repository root for gitMode "worktree". */
    worktreeRepoRoot?: string;
    /** Issue #705 M2: optional upstream commit SHA/branch for worktree chaining. */
    worktreeBaseRef?: string;
    /** Issue #705 M2: additional parent refs to merge into a DAG join worktree. */
    worktreeAdditionalParents?: WorktreeParentRef[];
    /** Issue #705 M2: owning durable workflow ID (silences individual child wakes). */
    workflowId?: string;
    /** Validated host outputFile path — re-anchored inside the worktree when gitMode is "worktree". */
    outputFile?: string;
    /** Issue #705 M1: validated typed output schema (in-memory submit_output capture + fallback). */
    outputSchema?: OutputSchema;
    /** Rebuilds the system prompt with a re-anchored outputFile for gitMode "worktree". */
    buildSystemPrompt?: (outputFile: string | undefined) => string;
    /** Retained attempt-1 WorktreeRecord handed off to attempt 2 on transport auto-retry. */
    reuseWorktree?: WorktreeRecord;
    /** #684 M3: preview mode — worktree only, unconditional diff-and-discard. */
    dryRun?: boolean;
    /** Issue #98: snapshot of the caller's raw params — lets retryRunId restore
     *  the original model/thinkingLevel/preset for background runs (mirrors the
     *  foreground run-record creation in index.ts). */
    originalParams?: SubagentRun["originalParams"];
    /** #704 Milestone 1: policy-tightened effective values + rule provenance. */
    policy?: SubagentRun["policy"];
    /** Issue #114: per-unit priority — recorded on the run entry + agent record
     *  so the drill-in header and history carry it (absent → no segment). */
    priority?: string;
    /** Option B U1: durability identity. A retry inherits the original's
     *  dispatchId and records resumeOf/attempt; a fresh dispatch omits them. */
    dispatchId?: string;
    resumeOf?: string;
    attempt?: number;
    /** Issue #616: why this attempt exists — `transport` for the automatic
     *  background retry, `manual` for a caller-driven `retryRunId` retry. Absent
     *  on a first dispatch, and then it reads as UNKNOWN (never `transport`).
     *  Recorded on the agent record, the run entry and the registry entry. */
    retryCause?: RetryCause;
    /** Option B U3 (D4): recovery posture at dispatch — snapshotted onto the
     *  agent record + run entry so the boot notice reads the posture the run
     *  was actually dispatched under. Absent reads as "offer". */
    recoveryPosture?: RecoveryMode;
    /** Execution sandbox tier ("none" | "os" | "docker"). */
    sandbox?: SandboxMode;
    /** Whether network access is permitted inside a sandbox (default false). */
    sandboxNetwork?: boolean;
    /** Extra host read-only paths admitted into a sandbox. */
    sandboxReadOnlyPaths?: string[];
    /** Issue #737: session live-spend registry. Omitted by legacy/test callers (no live enforcement). */
    budgetState?: SessionState;
    /** Issue #737: effective session cost limit for this dispatch (0 = unlimited). */
    effectiveSessionLimit?: number;
    /** Issue #737: per-run budget caps. */
    maxRunCostUsd?: number;
    maxTokens?: number;
    /** Policy v2 runtime rules (path denies + DLP). */
    policyRuntime?: RunPolicyRuntimeOptions;
    /** Per-run parent trace context; never mutates process.env.TRACEPARENT. */
    traceContext?: TraceContext;
  }
): Promise<BackgroundAgent> {
  let resolvedDlp: ResolvedDlpPolicy | undefined;
  if (params.policyRuntime?.dlp) {
    try {
      resolvedDlp = resolveDlpPolicy(params.policyRuntime.dlp);
    } catch (err) {
      throw new Error(`Policy runtime DLP refused: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const dlpRedactor = dlpRedactorFor(resolvedDlp);
  const scrubDlpText = (text: string): string => (dlpRedactor ? dlpRedactor(text) : text);
  const log = wrapLoggerWithDlp(baseLog, resolvedDlp);
  let auditSink: AuditSession | undefined;
  let telemetryTracker: RunTelemetry | undefined;
  // Serialize access to pi API to prevent concurrent import races
  const prev = spawnQueue;
  let resolveNext!: () => void;
  spawnQueue = new Promise<void>(r => { resolveNext = r; });
  await prev;

  // Issue #465 (d): the queue's critical section is the pi API access below
  // (the dynamic import + createAgentSession), NOT the per-repo git wait
  // further down — which can last a whole run. The release is therefore
  // explicit AND idempotent: the branch block releases before it waits on
  // another run's repository, and the `finally` still releases on every other
  // exit path (measured before this: a healthy branch-mode run made an
  // unrelated non-git spawn stay PENDING for its entire duration).
  let spawnQueueReleased = false;
  const releaseSpawnQueue = (): void => {
    if (spawnQueueReleased) return;
    spawnQueueReleased = true;
    resolveNext();
  };
  
  try {
  const id = generateUUID();
  // Issue #620: the conductor's required background guard is RESOLVED AND
  // CONTAINED here — before the SDK is imported, before the loader exists, and
  // therefore before any agent record or run entry can exist. The resolution
  // root is `ctx.cwd` (the CONDUCTOR's project), never `params.cwd` — the child's
  // directory is model-chosen, so a guard resolved against it would be a guard
  // the model chooses. A missing, escaping or malformed guard throws here and
  // the pipeline's existing catch renders it as an ordinary spawn failure.
  //
  // ORDER, stated because it is load-bearing twice: resolve → reload → verify →
  // scratch → createAgentSession. The scratch directory is created AFTER the
  // guard is verified (PR #627 review, F3), so a refused spawn — missing, broken
  // or handler-less guard — leaves NO `runs/<uuid>` directory behind, matching the
  // "no agent record, no run entry" promise both refusals make. Nothing between
  // the resolver and the verifier needs the directory: the loader and the session
  // manager are given `effectiveCwd`, not the scratch path.
  const guardName = readRequiredGuard(ctx.cwd);
  const guardPath = guardName === null ? null : resolveGuardPath(ctx.cwd, guardName);
  const effectiveCwd = params.cwd ?? ctx.cwd;
  let outputSchema: OutputSchema | undefined;
  if (params.outputSchema !== undefined) {
    const validatedOutputSchema = validateOutputSchema(params.outputSchema);
    if (!validatedOutputSchema.ok) {
      throw new Error(`Invalid outputSchema: ${validatedOutputSchema.error}`);
    }
    outputSchema = validatedOutputSchema.schema;
  }
  let capturedOutput: { value: unknown } | undefined;
  const outputContractFactory = outputSchema
    ? createOutputContractExtensionFactory(outputSchema, {
        onAccepted: (value) => {
          capturedOutput = { value };
        },
      })
    : undefined;
  const sandboxTier = params.sandbox === 'os' || params.sandbox === 'docker' ? params.sandbox : undefined;
  const useSandbox = sandboxTier !== undefined;
  let dockerImage: string | undefined;
  if (sandboxTier === 'os') {
    const probe = probeOsSandbox();
    if (!probe.ok) {
      throw new Error(`Sandbox pre-flight failed (${probe.code}): ${probe.error}`);
    }
  } else if (sandboxTier === 'docker') {
    const probe = probeDockerSandbox({ projectRoot: effectiveCwd });
    if (!probe.ok) {
      throw new Error(`Sandbox pre-flight failed (${probe.code}): ${probe.error}`);
    }
    dockerImage = probe.image;
  }
  const owner = currentProcessOwner();
  // Dynamic import — static import fails under concurrent jiti loads
  const { getAgentDir, createAgentSession, SessionManager, SettingsManager, DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const agentDir = getAgentDir();

  // Resolve the model STRING to a real Model object — createAgentSession expects
  // Model<any>, not "provider/id". Passing a string makes provider resolution
  // yield undefined ("No API key found for undefined") and clamps thinking to "off".
  // Falls back to undefined → SDK's findInitialModel picks the settings default.
  let resolvedModel;
  if (params.model) {
    const slashIdx = params.model.indexOf('/');
    if (slashIdx > 0) {
      const provider = params.model.slice(0, slashIdx);
      const modelId = params.model.slice(slashIdx + 1);
      resolvedModel = ctx.modelRegistry.find(provider, modelId);
    }
  }

  let worktreeHandle: WorktreeHandle | undefined;
  let sandboxBackend: SandboxBackend | undefined;
  let runScratchDir = '';
  let sessionCwd = effectiveCwd;
  let effectiveOutputFile = params.outputFile;

  const disposeSandboxBackend = (): void => {
    if (!sandboxBackend) return;
    const target = sandboxBackend;
    sandboxBackend = undefined;
    try {
      target.dispose?.();
    } catch (disposeErr) {
      safeLog(() => log.warn(`spawnBackgroundSession: sandbox dispose failed for ${id}`, {
        error: thrownMessage(disposeErr),
      }));
    }
  };

  const rollbackPreRecordWorktree = (): void => {
    if (!worktreeHandle || worktreeHandle.settled) return;
    try {
      settleWorktreeRunSync(worktreeHandle, {
        policy: params.reuseWorktree ? 'keep-branch' : 'diff-and-discard',
        failed: true,
        commitMessage: `brl-subagent ${id}: pre-record worktree rollback`,
        log,
      });
    } catch (rbErr) {
      safeLog(() => log.warn(`spawnBackgroundSession: pre-record worktree rollback failed for ${id}`, {
        error: thrownMessage(rbErr),
      }));
    }
  };

  let sessionFile: string | undefined;
  let scratch!: Extract<ReturnType<typeof prepareRunScratch>, { ok: true }>;
  let session!: Awaited<ReturnType<typeof createAgentSession>>['session'];
  let attempt!: number;
  let budgetMs!: number;
  let startedAtMs!: number;
  let agent!: BackgroundAgent;
  let run!: SubagentRun;

  try {
    if (params.gitMode === 'worktree') {
      // Worktree isolation bypasses gitBranchLocks completely. Prepare/attach the
      // worktree before SessionManager / SettingsManager / DefaultResourceLoader /
      // createAgentSession so every SDK component targets the worktree directory
      // and re-anchored outputFile, rolling back cleanly on any pre-record throw
      // all the way through persistRunRecord (before failPreStart owns teardown).
      if (params.reuseWorktree) {
        worktreeHandle = attachExistingWorktree(params.reuseWorktree, id, owner);
      } else {
        const repoRoot = params.worktreeRepoRoot ?? getRepoRoot(effectiveCwd);
        if (!repoRoot) {
          throw new Error("gitMode 'worktree' requires a git repository.");
        }
        worktreeHandle = prepareWorktreeRun({
          runId: id,
          repoRoot,
          hostCwd: effectiveCwd,
          kind: 'background',
          worktreePolicy: params.dryRun ? 'diff-and-discard' : params.worktreePolicy,
          ...(params.dryRun ? { dryRun: true } : {}),
          ...(params.worktreeBaseRef ? { baseRef: params.worktreeBaseRef } : {}),
          owner,
          log,
        });
        if (params.worktreeAdditionalParents && params.worktreeAdditionalParents.length > 0) {
          const joinRes = mergeParentsIntoWorktree(
            worktreeHandle,
            params.worktreeAdditionalParents,
            undefined,
            log,
          );
          if (!joinRes.ok) {
            worktreeHandle = undefined;
            throw new Error(joinRes.error);
          }
        }
      }
      sessionCwd = worktreeHandle.effectiveCwd;
    }

    if (worktreeHandle) {
      const reanchoredOutput = reanchorOutputFile(effectiveCwd, params.outputFile, sessionCwd);
      effectiveOutputFile = reanchoredOutput;
      if (reanchoredOutput !== params.outputFile) {
        params = {
          ...params,
          systemPrompt: params.buildSystemPrompt
            ? params.buildSystemPrompt(reanchoredOutput)
            : params.systemPrompt?.replaceAll(params.outputFile!, reanchoredOutput!),
        };
      }
    }

    // Create the session manager for this background agent. U2 (D1): an explicit
    // per-run sessionDir is REQUIRED — `inMemory` persists nothing (no post-hoc
    // inspection, no U4 resume) and the SDK default (`~/.pi/agent/sessions/<cwd-key>/`,
    // passed as `undefined`) would scatter our runs into the global store. The
    // directory lives beside the agent record: `.pi/subagents/sessions/<id>/`.
    //
    // Issue #408: create the sessions root owner-only BEFORE the SDK sees it —
    // its `mkdirSync` (and ours) applies `mode` only on CREATE, so a pre-existing
    // 0o755 root would otherwise stay traversable.
    ensureSessionsRoot();
    const sessionManager = SessionManager.create(sessionCwd, backgroundSessionDir(id));
    // Capture the exact path the SDK will write. The settle path derives the
    // prune target from THIS (not from a freshly-computed STORAGE_DIR path) so a
    // change of STORAGE_DIR between spawn and settle cannot mis-target the delete.
    sessionFile = sessionManager.getSessionFile();
    const settingsManager = SettingsManager.create(sessionCwd);

    // E20: Inject the subagent prompt into the session's system prompt.
    // The SDK has no systemPrompt option on createAgentSession — the sanctioned
    // injection point is the resource loader's appendSystemPrompt (the same
    // mechanism pi uses for --append-system-prompt).
    //
    // F26: resolvePromptInput (resource-loader.js:16) checks existsSync(input)
    // and readFileSync's the string if it matches a real path — a raw prompt
    // value like ".env" or "package.json" would be silently REPLACED by that
    // file's contents (arbitrary-file-read-into-prompt).
    //
    // The defense is NOT "newlines are invalid in filenames" (false on POSIX —
    // filenames can contain \n). The actual mechanism:
    //   1. The "/" in "</system-prompt>" forces a multi-component RELATIVE path
    //      (never absolute — leading \n guarantees no "/" prefix), so the
    //      wrapped value can never equal a single-component name like ".env".
    //   2. buildSubagentPrompt ALWAYS appends SUBAGENT_INSTRUCTIONS (measured
    //      1644 bytes, no "/"), so one contiguous path component exceeds
    //      NAME_MAX=255 on mainstream filesystems → the path can never be
    //      created → existsSync is always false.
    //   3. Windows: \n, <, > are illegal in filenames — impossible outright.
    //
    // Residual (theoretical): a filesystem with component limit > ~1663 bytes,
    // cwd write access, AND byte-exact prediction of the full prompt could
    // plant a newline-named dir + symlink leaf. Not exploitable realistically;
    // do not "simplify" the frame (e.g. dropping the "/" marker) without
    // re-verifying this property.
    // Issue #411: the appendSystemPrompt entries are built as an ordered array —
    // <system-prompt> first, then <resume-context> — so an auto-retry's resume
    // preamble rides the system-prompt side and never the <task> fence.
    const sections: string[] = [];
    if (params.systemPrompt?.trim()) {
      sections.push(`\n<system-prompt>\n${params.systemPrompt}\n</system-prompt>\n`);
    }
    if (params.resumeContext?.trim()) {
      sections.push(`\n<resume-context>\n${params.resumeContext.trim()}\n</resume-context>\n`);
    }
    // Issue #421: the project's engineering bar is the LAST section, so a retry's
    // resume preamble stays adjacent to the system prompt it qualifies. It is
    // injected here — not chosen by the conductor — so no preset selection can
    // drop it. Gated by the project flag (ADR 0019); `engineering-bar.ts` owns the
    // read, the failure warning and the framing, so this builder still
    // interpolates only the two caller fields pinned by the neutralization ratchet
    // in session-manager.test.ts.
    const barSection = buildEngineeringBarSection(effectiveCwd, log);
    if (barSection) sections.push(barSection);
    //
    // F25: ALWAYS build our own loader (even without a systemPrompt). If
    // resourceLoader is undefined, createAgentSession constructs its own
    // DefaultResourceLoader({ cwd, agentDir, settingsManager }) and reload()s it
    // — importing extension/skill code from the LLM-controlled target cwd into
    // THIS process (RCE; background mode has no trust prompt).
    //
    // noExtensions + noSkills are BLANKET (they also disable user-global
    // extensions/skills from agentDir, e.g. ~/.pi/agent/skills). This is a
    // deliberate security choice: background sessions have no trust prompt, so
    // nothing is imported from anywhere — the prompt is fully specified by the
    // caller. Users needing skills/extensions should use foreground delegation.
    //
    // Issue #620 is the ONE exception, and it is not a discovery path: the
    // conductor's project NAMED a guard in its own manifest, `resolveGuardPath`
    // turned that name into one absolute, contained, realpathed file, and no key
    // at all is added otherwise. F5: a relative entry would resolve against the
    // loader's cwd — the CHILD's — so the entry is absolute by construction.
    const policyRuntimeActive = Boolean(
      params.policyRuntime &&
        ((params.policyRuntime.deniedReadPaths?.length ?? 0) > 0 ||
          (params.policyRuntime.deniedWritePaths?.length ?? 0) > 0 ||
          params.policyRuntime.dlp !== undefined),
    );
    const policyRuntimeManifest: PolicyRuntimeManifest | undefined = policyRuntimeActive
      ? {
          version: POLICY_RUNTIME_VERSION,
          runId: id,
          cwd: resolveCanonicalWithTail(sessionCwd).canonical,
          deniedReadPaths: [...(params.policyRuntime?.deniedReadPaths ?? [])],
          deniedWritePaths: [...(params.policyRuntime?.deniedWritePaths ?? [])],
          ...(params.policyRuntime?.dlp ? { dlp: params.policyRuntime.dlp } : {}),
        }
      : undefined;
    const policyRuntimeFactory = policyRuntimeManifest
      ? createPolicyRuntimeExtensionFactory(policyRuntimeManifest, {
          onPolicyEvent: (event) => {
            auditSink?.recordPolicyEvent(event);
            telemetryTracker?.onPolicyEvent(event);
          },
        })
      : undefined;
    const loader = new DefaultResourceLoader({
      cwd: sessionCwd,
      agentDir,
      settingsManager,
      ...(sections.length ? { appendSystemPrompt: sections } : {}),
      noExtensions: true,
      noSkills: true,
      ...(useSandbox ? { disabledBuiltinExtensions: ['mcp'] } : {}),
      ...(guardPath === null ? {} : { additionalExtensionPaths: [guardPath] }),
      extensionFactories: [
        ...(outputContractFactory ? [outputContractFactory] : []),
        ...(policyRuntimeFactory ? [policyRuntimeFactory] : []),
        useSandbox
          ? createSandboxExtensionFactory(
              () => {
                if (!sandboxBackend) {
                  throw new Error('Sandbox backend is not initialized');
                }
                return sandboxBackend;
              },
              { cwd: sessionCwd, noBuiltinTools: params.toolOptions?.noBuiltinTools === true },
            )
          : createBackgroundEnvExtensionFactory(
              sessionCwd,
              () => runScratchDir,
              params.toolOptions?.noBuiltinTools === true,
            ),
      ],
    });
    await loader.reload();
    // Issue #620: loading is not registration (F9: `reload()` never throws). The
    // named guard is verified BEFORE createAgentSession, so an absent, errored or
    // handler-less guard refuses the spawn rather than producing a run that looks
    // guarded and is not. A refusal here throws before any agent record.
    if (guardPath !== null) {
      verifyGuardLoaded(loader, guardPath);
      log.info("Background guard verified", {
        agentId: id,
        guard: guardName,
        path: guardPath,
        handlers: ["tool_call", "before_agent_start"],
      });
    }
    if (useSandbox) {
      verifySandboxExtensionLoaded(loader, params.toolOptions?.noBuiltinTools !== true);
    }
    if (outputContractFactory) {
      verifyOutputContractExtensionLoaded(loader);
    }
    if (policyRuntimeFactory) {
      verifyPolicyRuntimeExtensionLoaded(loader);
    }
    // Issue #511 (U2): the scratch seam for the BACKGROUND surface, reached only
    // once the guard is verified (F3 of the PR #627 review: a refused spawn must not
    // leave an orphan run directory). This function is the single place a background
    // agent record and run entry are created (single, fan-out and the transport retry
    // all pass through it), so the run's directory is resolved and created HERE —
    // before the SDK is asked for a session, and therefore before `session.prompt()`
    // can start the child.
    //
    // A refusal is PRE-SPAWN and NAMED: it throws before any record exists, and
    // both pipeline callers translate a throw from this function into their
    // ordinary "Failed to spawn background agent: …" result — the same shape as
    // every other spawn failure.
    //
    // Per-run `BRL_SCRATCH` and allowlisted `getSafeEnv()` are supplied to child
    // `bash` commands via the inline `spawnHook` extension above without mutating
    // the host `process.env`.
    const preparedScratch = prepareRunScratch(id, { log });
    if (!preparedScratch.ok) {
      throw new Error(`scratch root unavailable (${preparedScratch.code}): ${preparedScratch.message}`);
    }
    scratch = preparedScratch;
    runScratchDir = scratch.runDir;
    if (sandboxTier) {
      const resolvedPolicy = resolveSandboxPolicy({
        runId: id,
        tier: sandboxTier,
        cwd: sessionCwd,
        runScratchDir: scratch.runDir,
        repoRoot: worktreeHandle?.repoRoot ?? getRepoRoot(sessionCwd) ?? undefined,
        projectRoot: effectiveCwd,
        sharedLinks: worktreeHandle?.sharedLinks,
        explicitReadOnlyPaths: params.sandboxReadOnlyPaths,
        ...(params.policyRuntime?.deniedReadPaths && params.policyRuntime.deniedReadPaths.length > 0
          ? { deniedReadPaths: params.policyRuntime.deniedReadPaths }
          : {}),
        ...(params.policyRuntime?.deniedWritePaths && params.policyRuntime.deniedWritePaths.length > 0
          ? { deniedWritePaths: params.policyRuntime.deniedWritePaths }
          : {}),
        network: params.sandboxNetwork,
        noBuiltinTools: params.toolOptions?.noBuiltinTools,
        ...(dockerImage ? { dockerImage } : {}),
        log,
      });
      if (!resolvedPolicy.ok) {
        throw new Error(`Sandbox policy rejected: ${resolvedPolicy.error}`);
      }
      sandboxBackend = resolvedPolicy.policy.tier === 'docker'
        ? createDockerSandboxBackend(resolvedPolicy.policy)
        : createOsSandboxBackend(resolvedPolicy.policy);
    }
    const resourceLoader: InstanceType<typeof DefaultResourceLoader> = loader;

    // Create the session — honor the resolved tool restrictions so the
    // background agent's ACTUAL toolset matches what the prompt tells it
    // (and what H1 validation checked). Pre-PR this was a hardcoded full
    // toolset, so an agent told "read-only" by the prompt still had write.
    const bgTools = params.toolOptions?.tools;
    const bgExcludeTools = params.toolOptions?.excludeTools;
    const bgEmptyTools = bgTools !== undefined && bgTools.length === 0;
    const bgNoBuiltinTools = params.toolOptions?.noBuiltinTools === true;
    const bgDefaultTools = bgTools ?? ['read', 'bash', 'grep', 'find', 'ls', 'write', 'edit'];
    const bgContractTools =
      outputSchema && !bgDefaultTools.includes(OUTPUT_CONTRACT_TOOL_NAME)
        ? [...bgDefaultTools, OUTPUT_CONTRACT_TOOL_NAME]
        : bgDefaultTools;
    const bgToolSessionOpts = bgEmptyTools
      ? { noTools: 'all' as const }
      : bgNoBuiltinTools
        ? { noTools: 'builtin' as const }
        : { tools: bgContractTools };
    ({ session } = await createAgentSession({
      cwd: sessionCwd,
      agentDir,
      sessionManager,
      settingsManager,
      // NOTE: modelRegistry is NOT part of CreateAgentSessionOptions (pi 0.84
      // SDK surface) and the runtime never reads it — the model is passed
      // explicitly via `model: resolvedModel` above, so this option was dead.
      resourceLoader,
      model: resolvedModel,
      thinkingLevel: params.thinkingLevel,
      ...bgToolSessionOpts,
      ...(bgExcludeTools ? { excludeTools: bgExcludeTools } : {}),
    }));
    // Issue #408: the SDK's `SessionManager.create` made the per-run dir with the
    // process default mode (0o755). THE DIR MODE IS THE CONFIDENTIALITY BOUNDARY
    // — no traversal means the session files inside are unreachable by other
    // local users; the file repair below is defense-in-depth. Best-effort: a
    // permission failure here must never break a spawn.
    const spawnedSessionDir = sessionFile ? dirname(sessionFile) : backgroundSessionDir(id);
    ensureOwnerOnlyDir(spawnedSessionDir);
    repairOwnerOnlyFiles(spawnedSessionDir);

    // Set session name
    session.setSessionName(`background-${id.slice(0, 8)}`);

    // Option B U1: durability identity. Background runs have no child process
    // (the session is in-process), so there is no childMarker — only the owner
    // identity that a boot scan uses to tell a live conductor from a dead one.
    const dispatchId = params.dispatchId ?? generateUUID();
    attempt = params.attempt ?? 1;

    // Issue #453 (decision 5): the run's budget, computed ONCE. The record's
    // `timeoutMs` (what the monitor displays as `deadlineAt`) and the armed timer
    // derive from the same value, so the display cannot drift from the timer.
    budgetMs = effectiveBackgroundBudget(params.timeout);

    // Create agent record
    agent = {
      id,
      sessionId: session.sessionId ?? id,
      type: params.type || 'general-purpose',
      description: params.description || params.task.slice(0, 50),
      status: 'running',
      startedAt: Date.now(),
      // Issue #423: the EFFECTIVE budget (explicit timeout, else the 30m default),
      // stamped BEFORE persistAgent so the initial record already carries it — a
      // result/wake read after the spawn closure is gone must not fall back to
      // "unknown".
      timeoutMs: budgetMs,
      task: params.task,
      model: params.model || 'unknown',
      thinkingLevel: params.thinkingLevel || 'medium',
      priority: params.priority,
      // Issue #474: the directory this run was spawned in, stamped so a settled
      // failure can report the worktree it may have left. `effectiveCwd` is the
      // resolved, validated absolute path (params.cwd ?? ctx.cwd), and
      // `persistAgent` strips only the live-only pointers — so this survives the
      // record and the completion wake can read it.
      cwd: effectiveCwd,
      ...(worktreeHandle ? { workBranch: worktreeHandle.workBranch } : {}),
      ...(sandboxTier ? { sandbox: sandboxTier } : {}),
      ...(params.dryRun ? { dryRun: true } : {}),
      ...(params.policy ? { policy: params.policy } : {}),
      ...(params.workflowId ? { workflowId: params.workflowId } : {}),
      dispatchId,
      resumeOf: params.resumeOf,
      attempt,
      // Issue #616: the retry's cause, persisted on the record so a
      // dispatch-scoped stop can scope itself to automatic transport retries and
      // never to a manual one. Absent on a first dispatch (⇒ unknown).
      retryCause: params.retryCause,
      owner,
      // Option B U3 (D4): per-run recovery posture snapshot. Additive — absent
      // reads as "offer" via `runRecoveryPosture`/the notice collector.
      recoveryPosture: params.recoveryPosture,
      // U2: live-only pointer to this run's session file (stripped before persist).
      _sessionFile: sessionFile,
    };

    agents.set(id, agent);
    persistAgent(agent);

    // Issue #98: background runs must be retry-able — persist a session run
    // entry at spawn (id == agent id, so retryRunId: <agent-id> resolves via
    // state.findSpawnRunById → getRunEntries). The entry lives in the same session
    // custom-entry store the foreground path writes to (state.persistRun); the
    // background path previously never wrote there, so retries silently no-oped.
    startedAtMs = agent.startedAt; // reuse the agent record's start clock
    run = {
      id, // SAME as agent.id — the caller holds this id
      task: params.task,
      description: params.description,
      // Issue #98 (review F3): history/reports consumers read run.label —
      // the background label (params.description) must land there too, not
      // only in description.
      label: params.description,
      status: "running",
      model: params.model || "unknown",
      thinkingLevel: params.thinkingLevel || "medium",
      priority: params.priority,
      startedAt: new Date().toISOString(),
      originalParams: params.originalParams,
      dispatchId,
      resumeOf: params.resumeOf,
      attempt,
      retryCause: params.retryCause,
      ...(params.workflowId ? { workflowId: params.workflowId } : {}),
      owner,
      recoveryPosture: params.recoveryPosture,
      // Issue #511 (U2): the run's scratch directory (`<root>/runs/<id>`, 0700),
      // created above. Persisted at spawn so the retry preamble (U3) and the
      // settle path read one value rather than re-deriving a location.
      scratchDir: scratch.runDir,
      ...(sandboxTier ? { sandbox: sandboxTier } : {}),
      ...(params.dryRun ? { dryRun: true } : {}),
      ...(params.policy ? { policy: params.policy } : {}),
      // Issue #447: the acceptance marker starts `null` — the dispatch is
      // TRACKED from here on (agent record + registry entry) but the prompt has
      // not been issued. Only the write immediately above `session.prompt()`
      // turns it into a timestamp; a boot scan that finds `null` knows nothing
      // was started (a pre-upgrade record simply lacks the field instead).
      acceptedAt: null,
    };
    persistRunRecord(pi, run, "background");
  } catch (err) {
    disposeSandboxBackend();
    rollbackPreRecordWorktree();
    throw err;
  }

  // Issue #98: keep the session run entry in lockstep with the agent record —
  // every terminal branch that flips agent.status also finalizes the run entry
  // ("done"/"failed"). The guard keeps the entry single-finalized even when a
  // settle handler throws after finalizing (markTerminalBestEffort catch-all).
  //
  // U2 (D2) retention: this is the SINGLE terminal choke point for a background
  // run — git-setup refusal, a synchronous prompt throw, the .then completed /
  // provider-failed / aborted branches, the .catch stopped / failed branches, the
  // markTerminalBestEffort catch-all and (since #453) the deadline timer ALL land
  // here. The session-dir decision below therefore covers every settle path. The
  // index.ts poller crash notices are NOT settlements (they flip only the live UI
  // state and leave the run/agent record to this settle); an interrupted run (U1
  // boot-scan mark) never reaches this function and KEEPS its file (D3).
  //
  // Issue #453 (ADR 0023 decision 3): TWO once-only guards, not one.
  //   - `entryWritten` — a terminal RECORD for this id is durable. The deadline
  //     may write it first (a classification snapshot); every later write is then
  //     a payload AMENDMENT of that snapshot, never a second classification.
  //   - `pruned` — the session-dir decision has been made. Only a SETTLE makes it
  //     (the deadline passes `prune: false`), and it is made even when the entry
  //     already exists — otherwise a cooperative timeout would stop pruning.
  // Collapsing the two is the M4 mutant the dir-survives test kills.
  let entryWritten = false;
  let pruned = false;
  /**
   * The DEADLINE's classification snapshot — the amendment's base, and ONLY the
   * deadline ever sets it (see the arm site). A settle→settle re-entry (the
   * catch-all after a throwing handler) therefore still writes nothing, which is
   * the single-terminal-entry contract the old `runFinalized` guard enforced.
   * CONSUMED by the amendment (issue #648 review r2): one snapshot, one amendment,
   * so a second terminal call cannot append the run's spend twice.
   */
  let snapshot: SubagentRun | undefined;
  /** Issue #738: the single session subscription now serves both audit capture and live budget. */
  let unsubscribeSession: (() => void) | undefined;
  let budgetReleased = false;
  let auditDetached = false;
  const budgetState: SessionState | undefined = params.budgetState;

  /**
   * Issue #738: ground-truth audit capture is UNCONDITIONAL — independent of
   * `budgetState` and never torn down by `releaseLiveBudget()`. The log lives
   * under `<scratch-root>/audit/<id>.jsonl`, outside the child's BRL_SCRATCH.
   */
  const audit = createAuditSession(id, {
    log,
    ...(dlpRedactor ? { scrubText: dlpRedactor } : {}),
  });
  auditSink = audit;
  const telemetry = createRunTelemetry({
    runId: id,
    mode: 'background',
    sandbox: sandboxTier ?? 'none',
    model: params.model || 'unknown',
    ...(params.traceContext ? { parentContext: params.traceContext } : {}),
    ...(resolvedDlp ? { dlp: resolvedDlp } : {}),
    task: params.task,
    startTimeMs: startedAtMs,
  });
  telemetryTracker = telemetry;

  /** Flush in-flight tool calls, then detach the subscription. Idempotent. */
  const detachAudit = (): void => {
    if (auditDetached) return;
    auditDetached = true;
    try {
      audit.flushIncomplete();
    } catch (err) {
      safeLog(() => log.warn(`spawnBackgroundSession: audit flush failed for ${id}`, {
        error: thrownMessage(err),
      }));
    }
    try {
      unsubscribeSession?.();
    } catch {
      // unsubscribe is best-effort cleanup
    }
    unsubscribeSession = undefined;
  };

  /**
   * Issue #737: a successful terminal write owns the run's single representation.
   * Issue #738: audit capture stays armed until actual settlement/detach, so a
   * budget-breached run still records the in-flight tool call the abort interrupts.
   */
  const releaseLiveBudget = (): void => {
    if (!budgetState) return;
    budgetReleased = true;
    budgetState.clearLiveBudget(id);
  };

  /**
   * Issue #648 (Q4/C): the child session's own entries. The child's footer sums
   * assistant messages AND `toolResult` usage (the messages half, taken from
   * `session.messages`) plus `type: "usage"` entries and compaction/branch-summary
   * calls, so a run's recorded spend must fold the same sources to agree with what
   * the child would have reported. Defensive by contract: a session fixture without
   * a manager (most tests) is an empty source, never a throw.
   */
  const childEntries = (): ReadonlyArray<unknown> => {
    try {
      const entries = session.sessionManager?.getEntries?.();
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  };

  /** The groups the TERMINAL write (and its amendment) appends. Never the snapshot. */
  const terminalUsageGroups = (): SubagentUsageGroup[] =>
    usageGroupsFromSession(session.messages ?? [], childEntries(), run.model);

  /**
   * This call's OWN classification. The retention/prune gate reads THIS — never
   * the snapshot's — because at the deadline a run looks like `timeout` (not
   * transport-retryable) while its true settle category may decide otherwise
   * (ADR 0023 decision 3).
   *
   * Issue #179 (D1/D2): the classifier's explicit category wins (it knows the
   * terminal stopReason); otherwise fall back to the legacy message-based
   * classification (refused spawns, sync throws, preflight rejections, the
   * catch-all) so no failure is ever left uncategorized.
   */
  const classifyFailure = (
    status: "done" | "failed",
    error?: string,
    terminal?: { errorCategory?: ErrorCategory },
  ): ErrorCategory | undefined =>
    status === "failed"
      ? terminal?.errorCategory ??
        (error
          ? classifyError({
              messages: [],
              usage: { ...EMPTY_USAGE },
              exitCode: 1,
              stderr: "",
              errorMessage: error,
            })
          : undefined)
      : undefined;

  /** Scrub every persisted background result surface in redact/block mode. */
  const scrubBackgroundSurfaces = (): void => {
    if (!dlpRedactor || !resolvedDlp) return;
    if (agent.finalOutput !== undefined) {
      agent.finalOutput = redactDlpValue(agent.finalOutput, resolvedDlp) as string;
    }
    if (typeof agent.error === "string") {
      agent.error = redactDlpValue(agent.error, resolvedDlp) as string;
    }
    const result = agent.result;
    if (result !== undefined) {
      if (Array.isArray(result.messages)) {
        result.messages = redactDlpValue(result.messages, resolvedDlp) as Array<Record<string, unknown>>;
      }
      if (typeof result.stderr === "string") {
        result.stderr = redactDlpValue(result.stderr, resolvedDlp) as string;
      }
      if (typeof result.errorMessage === "string") {
        result.errorMessage = redactDlpValue(result.errorMessage, resolvedDlp) as string;
      }
      if (result.structuredOutput !== undefined) {
        result.structuredOutput = redactDlpValue(result.structuredOutput, resolvedDlp) as Record<string, unknown>;
      }
      if (typeof result.gitDiff === "string") {
        result.gitDiff = redactDlpValue(result.gitDiff, resolvedDlp) as string;
      }
    }
  };

  /** Returns the entry it appended (the terminal record or the amendment), if any. */
  const finalizeRunEntry = (
    status: "done" | "failed",
    error?: string,
    terminal?: {
      stopReason?: string;
      errorCategory?: ErrorCategory;
      prune?: boolean;
      /**
       * Issue #648 (Q2): this write is the DEADLINE's classification snapshot, not
       * a measurement. A still-running agent's usage is zero/partial, so the
       * snapshot appends NO footer entry — the payload lands on the amendment the
       * late settle writes. Set by the one call site that IS the deadline; every
       * other terminal write leaves it unset and appends its groups.
       */
      snapshot?: boolean;
      /**
       * Issue #546: do NOT retire the registry entry here — the caller owns the
       * retirement and performs it only once the record flip is durable. Only the
       * pre-start terminal path passes this; every other writer keeps
       * retire-then-append.
       */
      deferRetire?: boolean;
    },
  ): SubagentRun | undefined => {
    // Issue #511 (U2): settling includes the scratch directory's `.done` marker.
    // This is the SINGLE terminal choke point for a background run (git-setup
    // refusal, a synchronous prompt throw, the .then/.catch branches, the
    // catch-all and the deadline), so the marker is written here and no settle
    // path can forget it. Best-effort: `markSettled` logs and never throws, so
    // it cannot change the run's outcome. A run with no directory (a pre-U2
    // record) is a no-op.
    markSettled(run, log);
    if (terminal?.prune !== false) disposeSandboxBackend();
    scrubBackgroundSurfaces();
    if (dlpRedactor && error !== undefined) error = dlpRedactor(error);
    const usage = agent.result?.usage ?? EMPTY_USAGE;
    const rawFinalOutput = agent.finalOutput ?? "";
    const finalOutput = dlpRedactor ? dlpRedactor(rawFinalOutput) : rawFinalOutput;
    if (dlpRedactor && agent.finalOutput !== undefined) agent.finalOutput = finalOutput;
    // The TRUE category of THIS call — see the note on `classifyFailure`.
    const errorCategory = classifyFailure(status, error, terminal);
    if (!terminal?.snapshot) {
      telemetryTracker?.finish({
        errorCategory,
        stopReason: terminal?.stopReason ?? agent.result?.stopReason,
        usage: {
          input: agent.result?.usage?.input ?? usage.input,
          output: agent.result?.usage?.output ?? usage.output,
          cost: agent.result?.usage?.cost ?? usage.cost,
        },
        model: params.model || run.model,
        sandbox: sandboxTier ?? 'none',
      });
    }
    // U2 (D2) prune + #404 retention. THE INVARIANT: the prune/mark decision
    // precedes the run-record write, and everything above it is pure — so no
    // throw between the decision and the write can leave a terminal run's session
    // dir behind. Interrupted runs keep theirs (D3) and are never marked.
    //
    // The retention gate is the auto-retry predicate itself (#365/#401): only a
    // run that will be re-dispatched has a reader for the retained session, and
    // it is built from the values this record is about to carry, so the reader
    // and the retainer can never disagree.
    //
    // Issue #453: gated on `pruned` (not on `entryWritten`) and skipped when the
    // CALLER asks (`prune: false` — the deadline). One flag for both would make a
    // successful deadline write suppress this decision (mutant M4).
    if ((terminal?.prune ?? true) && !pruned && !agent.interruptedAt) {
      pruned = true;
      // The CAPTURED dir — tests swap STORAGE_DIR per case, and a mid-run change
      // of root must never mis-target the delete or the marker.
      const sessionDir = agent._sessionFile ? dirname(agent._sessionFile) : backgroundSessionDir(id);
      const retained = isTransportRetryable({
        status,
        errorCategory,
        errorMessage: error,
        attempt: run.attempt,
        originalParams: run.originalParams,
      });
      // Marker write failure => prune: retention is an optimization, boundedness
      // is the invariant (an unmarked retained dir would escape the sweep).
      if (!retained || !retainSessionDir(id, sessionDir)) {
        pruneSessionDir(id, sessionDir);
      }
    }

    // Issue #453 (ADR 0023 decision 4): a second write is an AMENDMENT — the
    // deadline already wrote the classification, so only the PAYLOAD moves
    // (cost/usage/output/final detail). `status`, `errorCategory`, `stopReason`
    // and `errorMessage` are the snapshot's and are never rewritten: a late
    // settle's real usage must not re-open what the run WAS (that would be a
    // second classification claim — mutant M7).
    if (entryWritten) {
      // No snapshot => this is a settle RE-ENTRY (the settle already wrote the
      // record, and any deadline snapshot has already been amended); nothing new
      // to say. Only an UNCONSUMED deadline snapshot is amendable.
      if (!snapshot) return undefined;
      const amended: SubagentRun = {
        ...snapshot,
        turns: usage.turns,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        cost: usage.cost,
        tokensIn: usage.input,
        tokensOut: usage.output,
        outputSummary: finalOutput.slice(0, 200),
        fullOutput: finalOutput || undefined,
      };
      persistSettledRunRecord(pi, amended, terminalUsageGroups());
      releaseLiveBudget();
      // Issue #648 review r2: the latch is CONSUMED by the write that used it.
      // Leaving the snapshot set let a LATER terminal call (the catch-all after a
      // settle-handler step threw — a read-only transcript, a throwing emit) amend
      // the same snapshot a SECOND time. Before #648 that duplicated a record;
      // with the run's spend riding on the write it duplicated MONEY — the footer
      // over-counted that run by its whole cost. Cleared only AFTER the append
      // resolved, so a throwing write still leaves the amendment retryable.
      snapshot = undefined;
      log.info("Background run amended after a late settle", {
        agentId: id,
        status: amended.status,
        errorCategory: amended.errorCategory,
        turns: usage.turns,
        tokensOut: usage.output,
        cost: usage.cost,
      });
      return amended;
    }
    // Issue #187: capture the RAW terminal reason BEFORE coercion. `finalTurnError`
    // means "the final turn was a PROVIDER error" (isProviderError); deriving it
    // from the COERCED reason would turn a missing/success reason into 'error' and
    // mislabel a non-provider failure (hard-cap timeout, spawn throw) as one.
    const rawStopReason = terminal?.stopReason ?? agent.result?.stopReason;
    const stopReason =
      status === "failed"
        ? coherentFailureReason(rawStopReason, errorCategory)
        : rawStopReason;
    const entry: SubagentRun = {
      ...run,
      status,
      // Issue #179 (D2): the run entry carries the CLASSIFIED reason, not just
      // an opaque error string.
      stopReason,
      errorCategory,
      // Issue #179 (D3): work volume + terminal-error signal. `turns`/`tokensOut`
      // are already in the usage data; recording them here makes "did nothing"
      // (turns 0) explicit versus "did work then died" (turns > 0, error).
      turns: usage.turns,
      finalTurnError: isProviderError(rawStopReason),
      errorMessage: error,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      // Issue #122: audit fields — usage and final output are already
      // captured on the agent record before the terminal finalize runs.
      cost: usage.cost,
      tokensIn: usage.input,
      tokensOut: usage.output,
      outputSummary: finalOutput.slice(0, 200),
      fullOutput: finalOutput || undefined,
      originalParams:
        errorCategory
          ? { ...(run.originalParams ?? {}), errorCategory }
          : run.originalParams,
    };
    persistSettledRunRecord(pi, entry, terminal?.snapshot ? [] : terminalUsageGroups(), {
      deferRetire: terminal?.deferRetire,
    });
    // Issue #737 / round-1 minor: a deadline classification snapshot must keep
    // the live entry and budget subscription fail-closed until the settle
    // amendment or cleanup — a cooperative-abort-ignoring session may keep
    // spending. A budget-breach snapshot IS the run's single representation, so
    // it releases the live entry here.
    if (!terminal?.snapshot || errorCategory === 'budget_exceeded') {
      releaseLiveBudget();
    }
    // Issue #453: set only AFTER the append resolved. A throwing write therefore
    // leaves `entryWritten === false`, so a later settle still classifies the run
    // instead of amending a record that was never written (mutant M3).
    entryWritten = true;
    // Issue #179 (D6): the explicit settle line — the log's job is to record the
    // CLASSIFIED OUTCOME, which cwd alone can never convey.
    // Issue #556: the row carries the LINEAGE too. Without it the only way to
    // group a retry with what it resumed was spawn adjacency in the log, which
    // reads wrong across concurrent runs — the durable records had the answer
    // and the log did not. `attempt` defaults to the documented 1 (a record
    // written before the field existed IS a first attempt); `resumeOf` is
    // OMITTED, never null: an absent key is what "this run resumed nothing"
    // looks like, and a null would read as a lookup that failed.
    log.info("Background run settled", {
      agentId: id,
      status,
      stopReason,
      turns: usage.turns,
      tokensOut: usage.output,
      errorCategory,
      error: error ?? null,
      attempt: entry.attempt ?? 1,
      ...(entry.resumeOf !== undefined ? { resumeOf: entry.resumeOf } : {}),
    });
    return entry;
  };

  // Issue #447: git teardown state + the teardown itself, declared BEFORE the
  // pre-start region (the closures do nothing at declaration time) so the ONE
  // pre-start cleanup below can reach them; the branch is only CREATED later,
  // in the `gitMode === 'branch'` block further down.
  let headState: HeadState | undefined;
  let workBranchName: string | undefined;
  let releaseGitLock: (() => void) | undefined;
  // Idempotency guard for cleanupWorkBranch: it must be safe to call from both
  // the normal settle path and the catch-all that runs when a settle step
  // throws FIRST (before its own cleanup call). Without this the second call
  // would re-restore/re-delete and log spurious warnings.
  let gitCleanupDone = false;
  const gitCwd = params.cwd ?? ctx.cwd;
  // Issue #466: the repository root the head-state record is keyed by — the SAME
  // resolution the branch lock below uses, so the write and the clear cannot
  // disagree about which record they own (a record keyed on `process.cwd()`
  // would name the wrong repo for a run dispatched with `cwd` elsewhere).
  const headStateRepoRoot = (): string => getRepoRoot(gitCwd) ?? gitCwd;

  // Branch teardown — commit the agent's work (so the diff is real), capture
  // the diff, switch back to the original branch, delete the work branch, and
  // release the per-repo git lock. Runs on EVERY settle path. C1: agents
  // rarely commit, so captureDiff(base...HEAD) alone would be empty and the
  // uncommitted edits would leak into the base working tree on switch —
  // commitAll first makes the diff real and the switch clean.
  const cleanupWorkBranch = (): { gitBranch?: string; gitDiff?: string } => {
    if (gitCleanupDone || !workBranchName || !headState) return {};
    gitCleanupDone = true;
    const info: { gitBranch?: string; gitDiff?: string } = { gitBranch: workBranchName };
    // The lock MUST be released on every exit path — early returns included.
    try {
      try {
        const stillOnOurBranch = getCurrentBranch(gitCwd) === workBranchName;
        if (!stillOnOurBranch) {
          log.warn(`cleanupWorkBranch: tree moved off ${workBranchName} — skipping switch/delete`, {
            agentId: id,
          });
          // Issue #466: the tree is VERIFIED off our branch (moved by hand), so
          // the record has nothing left to repair — clear it (M7's counterpart).
          clearHeadState(headStateRepoRoot());
          return info;
        }
      } catch (err) {
        log.warn(`getCurrentBranch failed during cleanup for background agent ${id}`, {
          error: thrownMessage(err),
        });
        // Issue #466: KEEP the record — we cannot tell where the tree is, which
        // is exactly the crash-equivalent state the boot's retry is for.
        return info;
      }
      try {
        // C1: commit the agent's work so captureDiff sees it. If no identity is
        // configured, fall back to capturing the working-tree diff directly.
        const dirty = hasUncommittedChanges(gitCwd);
        if (dirty) {
          const commitResult = commitAll(gitCwd, `brl-subagent ${id}: background work`);
          if (commitResult.ok) {
            log.info('Committed background agent work on work branch', {
              sha: commitResult.sha,
              branch: workBranchName,
              agentId: id,
            });
          } else {
            log.warn(`commitAll failed for background agent ${id} — capturing working diff`, {
              error: commitResult.error,
            });
            const workingDiff = captureWorkingDiff(gitCwd);
            if (workingDiff) info.gitDiff = workingDiff;
          }
        }
        const diffResult = captureDiff(gitCwd, headState.sha);
        if (diffResult.ok && diffResult.diff.trim()) {
          // Merge committed + working diffs — either can exist alone.
          info.gitDiff = info.gitDiff
            ? `${info.gitDiff}\n${diffResult.diff}`
            : diffResult.diff;
        }
      } catch (err) {
        log.warn(`captureDiff failed for background agent ${id}`, { error: thrownMessage(err) });
      }
      try {
        const restoreResult = restoreHead(gitCwd, headState);
        if (!restoreResult.ok) {
          log.warn(`restoreHead failed for background agent ${id}`, { error: restoreResult.error });
          // Issue #466: a FAILED restore keeps the record (mutants M3/M4) — the
          // tree is still on the work branch and the base lives only here.
        } else {
          // Verified off the work branch: the record has done its job.
          clearHeadState(headStateRepoRoot());
        }
      } catch (err) {
        log.warn(`restoreHead failed for background agent ${id}`, { error: thrownMessage(err) });
      }
      try {
        deleteBranch(gitCwd, workBranchName);
      } catch (err) {
        log.warn(`deleteBranch failed for background agent ${id}`, { error: thrownMessage(err) });
      }
    } finally {
      releaseGitLock?.();
      releaseGitLock = undefined;
    }
    return info;
  };

  type GitTeardownInfo = { gitBranch?: string; commitSha?: string; gitDiff?: string; worktreeOutcome?: string };

  const effectiveWorktreePolicy = (): WorktreePolicy =>
    params.dryRun ? 'diff-and-discard' : worktreeHandle?.worktreePolicy ?? params.worktreePolicy ?? 'keep-branch';

  const worktreeDryRunMeta = (gitInfo: GitTeardownInfo): Partial<SubagentResult> => ({
    ...(params.dryRun ? { dryRun: true } : {}),
    ...(params.dryRun && gitInfo.gitDiff ? { diffFiles: parseDiff(gitInfo.gitDiff) } : {}),
  });

  const settleWorktreeAsync = async (opts: {
    failed?: boolean;
    aborted?: boolean;
    retainForTransportRetry?: boolean;
  }): Promise<GitTeardownInfo> => {
    if (!worktreeHandle) return {};
    return settleWorktreeRun(worktreeHandle, {
      policy: effectiveWorktreePolicy(),
      failed: opts.failed,
      aborted: opts.aborted,
      retainForTransportRetry: opts.retainForTransportRetry,
      commitMessage: `brl-subagent ${id}: background work`,
      log,
    });
  };

  const settleWorktreeSync = (opts: {
    failed?: boolean;
    aborted?: boolean;
  }): GitTeardownInfo => {
    if (!worktreeHandle) return {};
    return settleWorktreeRunSync(worktreeHandle, {
      policy: effectiveWorktreePolicy(),
      failed: opts.failed,
      aborted: opts.aborted,
      commitMessage: `brl-subagent ${id}: background work`,
      log,
    });
  };

  const stampWorktreeResult = (
    wtInfo: GitTeardownInfo,
    defaultExitCode: number,
    defaultStopReason: SubagentResult['stopReason'],
  ): void => {
    if (!wtInfo.gitBranch && !wtInfo.worktreeOutcome) return;
    agent.result = {
      ...(agent.result ?? {}),
      exitCode: agent.result?.exitCode ?? defaultExitCode,
      messages: agent.result?.messages ?? [],
      stderr: agent.result?.stderr ?? '',
      usage: agent.result?.usage ?? EMPTY_USAGE,
      stopReason: agent.result?.stopReason ?? defaultStopReason,
      ...(wtInfo.gitBranch ? { gitBranch: wtInfo.gitBranch } : {}),
      ...(wtInfo.commitSha ? { commitSha: wtInfo.commitSha } : {}),
      ...(wtInfo.gitDiff !== undefined ? { gitDiff: wtInfo.gitDiff } : {}),
      ...(wtInfo.worktreeOutcome ? { worktreeOutcome: wtInfo.worktreeOutcome } : {}),
      ...worktreeDryRunMeta(wtInfo),
    } as SubagentResult;
  };

  // Issue #447: the deadline handle is declared HERE, above the pre-start
  // region, so the pre-start cleanup can clear it. It is only ARMED below
  // (just before prompt()), so on the earlier throw sites clearing it is a
  // no-op by construction.
  let deadlineHandle: ReturnType<typeof setTimeout> | undefined;

  /**
   * Issue #465 (b) / #466 (ADR 0026 D4) / #542: the terminal write for a run that
   * was PROVABLY never issued — the branch refusals below and every pre-start
   * throw end here. ONE definition.
   *
   * **ORDER.** The three writes run **run entry → record flip → transcript**. This
   * is deliberately NOT #466's record-first order, for two measured reasons:
   *
   * 1. **Crash window.** A kill after the run-entry append **commits** and before
   *    the record flip leaves a **`running` agent with a terminal run entry** — not
   *    a terminal agent with an unfinalized run. The first residue costs a stale
   *    row whose run entry already says `failed`, registry retired, session dir
   *    pruned, and which no retry or interrupted-run surface can pick up
   *    (§Residual window, **including the earlier window inside this step**). The
   *    second is F1's: an unfinalized `running` run entry, a leaked registry
   *    entry, and a retained session dir only a manual sweep removes.
   * 2. **Reentrancy.** The `subagent:failed` event is emitted by the record flip —
   *    the **second** write. So the run-entry prune/retention decision
   *    (`finalizeRunEntry`'s `!agent.interruptedAt` gate) has already been taken
   *    when a listener runs, and a listener that synchronously sets
   *    `interruptedAt` cannot change the retention outcome. Under the record-first
   *    order it can, and it does: measured, the directory survives.
   *
   * **ATTEMPTED, NOT COMMITTED.** The event follows the run-entry write being
   * **attempted**, not its having been committed. `persistRunRecord` retires the
   * registry **before** it appends (`run-registry.ts:345-352`), so an append that
   * throws leaves no terminal entry; and **each step is contained separately** —
   * every caller rethrows the ORIGINAL failure (`failPreStart(…); throw err`), so
   * no step may replace it or suppress another (`updateAgentStatus` is total only
   * through its error-reporting path, R1/D3; the transcript note is not total at
   * all, R2). The consequence on the STEP-A fault is stated plainly: the record
   * flip and the note still happen, so the residue is **`agent=failed` with the
   * run entry uncommitted (`running`)** — the designed outcome of a fault, not a
   * second defect, and pinned separately from the committed case (test (b)).
   *
   * **NOTHING IS CAPTURED and the ref is dropped INLINE, outside every `try`.**
   * `captureAndReleaseSession` is not used here: it would fabricate a
   * `finalOutput` for a session that never produced one, and it is declared below
   * call site A — a TDZ reference there. `persistAgent` strips `_sessionRef`
   * anyway, so the release is memory-only and must nonetheless always run (the
   * issue's second bullet).
   */
  const markSpawnFailedBeforePrompt = (message: string): void => {
    // STEP 0 (#546) — the durable INTENT, written while the registry entry still
    // exists: retirement is an unlink, so a marker written after it has nowhere to
    // live. Best-effort and total; `false` means the entry was already gone, in
    // which case there is nothing for a crash to strand.
    const marked = markRecordFlipPending(id, { status: 'failed', error: message, at: new Date().toISOString() });
    if (!marked) {
      // Issue #546 (major 1): a marker that did not land must NOT defer the
      // retirement. With no durable intent, STEP A takes the PRE-#546 order
      // (retire, then append) — a crash in its window is the historical residue
      // (record `running`, entry gone, no marker: unrepairable by design), which
      // is strictly better than an entry that looks repairable and is not.
      // `writeAtomic` is temp-file + rename, so a failed write cannot leave a
      // half-marked entry: the store holds either the old entry or the full one.
      safeLog(() => log.warn(`spawnBackgroundSession: record-flip marker not written for ${id} — using the pre-#546 retire-then-append order`, {}));
    }
    try {                          // STEP A — run entry (+ retention/prune; retirement DEFERRED only when marked)
      finalizeRunEntry('failed', message, { deferRetire: marked });
    } catch (err) {
      safeLog(() => log.warn(`spawnBackgroundSession: pre-start finalize failed for ${id}`,
        { error: thrownMessage(err) }));
    }
    // STEP B — record flip (completedAt + error, emits subagent:failed). Issue
    // #546 r4: the LIVE writer's variant — the MEMORY record becomes terminal in
    // every fault (#542's pin), and only the RETIREMENT is decided from the disk.
    // `landed === false` means the store is `running` or unreadable, so the
    // marker must survive for the next boot.
    const landed = settleLiveAgentRecord(id, 'failed', message);
    try {                          // STEP C — transcript note (no-op+warn when the file is missing)
      transcript.completeTranscript(id, 'failed');
    } catch (err) {
      safeLog(() => log.warn(`spawnBackgroundSession: pre-start transcript note failed for ${id}`,
        { error: thrownMessage(err) }));
    }
    agent._sessionRef = undefined;  // outside every try — cannot throw, must always run
    // Issue #737 / round-2 P2: release the live budget entry, abort callback and
    // subscription even when the pre-start terminal write above threw.
    releaseLiveBudget();
    // Issue #738: pre-start exit — flush any in-flight audit calls and detach.
    detachAudit();
    // STEP D (#546) — retire LAST, and only when the flip is durable. Retiring a
    // run whose record is still `running` is the whole defect: the registry entry
    // is the only thing a fresh process can read, so keeping it turns this crash
    // into an ordinary interrupted candidate the next boot can finish.
    if (marked && landed && !clearInflightRun(id)) {
      // The record is settled but the entry survived (major 4): keep going — the
      // next boot sees a terminal record and re-attempts only the retirement.
      safeLog(() => log.warn(`spawnBackgroundSession: record settled but the registry entry survived for ${id} — the next boot retries the retirement`, {}));
    }
  };

  /**
   * Issue #447: the pre-start cleanup. Every throw between the durable
   * dispatch records (agent record + run entry + registry entry, written
   * above) and `session.prompt()` funnels here: the transcript start, the
   * acceptance write, and the prompt call itself each rethrow through it.
   *
   * PRUNING IS PROVABLY SAFE HERE — and only here. `finalizeRunEntry` prunes
   * the run's session dir per its #404 retention gate; for a run whose prompt
   * was never issued nothing can be writing to that dir and no retry will be
   * offered for it, so there is no reader to retain it for.
   *
   * "Never issued" is a CONTRACT, not an observation — issue #450 D2.1: it
   * holds because the call site invokes (a) the SDK's own `async` `prompt`
   * through (b) a plain property read, with (c) a side-effect-free argument.
   * A wrapper/getter that starts the real method and then throws breaks all of
   * that (spec E24: `live=true` after the synchronous throw); such a call shape
   * must NOT reach this function. See the REGIME 1 comment at the call site.
   *
   * The terminal write is best-effort so a throw in the cleanup cannot mask
   * the original spawn error: `persistRunRecord` retires the registry entry
   * BEFORE appending the entry, and `clearInflightRun` is idempotent, so the
   * residue is gone either way.
   *
   * Issue #542: STEP 2 is the FULL terminal flip — run entry, record flip and
   * transcript note — via `markSpawnFailedBeforePrompt` (its contract comment
   * above states the order, the attemptedness rule and the containment rule).
   * The "pruning is provably safe here" argument above is unchanged by it.
   */
  const failPreStart = (message: string): void => {
    if (deadlineHandle) clearTimeout(deadlineHandle);
    // EVERY step is contained: a throw here would replace the original spawn failure at
    // every call site (all do `failPreStart(...); throw err`).
    try {                                      // STEP 1 — teardown (defence in depth, M18 green)
      cleanupWorkBranch();
      const wtInfo = settleWorktreeSync({ failed: true });
      stampWorktreeResult(wtInfo, 1, 'error');
    } catch (err) {
      safeLog(() => log.error(`spawnBackgroundSession: work-branch teardown failed for ${id} — the original spawn failure is preserved`,
        { error: thrownMessage(err) }));
    }
    // STEP 2 — the FULL terminal flip (#542): marker, run entry, record flip and
    // transcript note, each contained in the shared helper (which is total).
    // #546: the helper also owns the registry retirement (its STEP D), because the
    // retire is now conditional on the record flip being durable — a blanket
    // `clearInflightRun` here would delete the marker that repairs this crash.
    markSpawnFailedBeforePrompt(message);
  };

  /** The pre-start failure stamp: the issue's honest reason plus the cause. */
  const neverIssued = (err: unknown): string =>
    `${PROMPT_NEVER_ISSUED_MESSAGE}: ` +
    sanitizeErrorMessage(err instanceof Error ? err.message : String(err), effectiveCwd);

  /**
   * Issue #616 (Q3): settle a retry whose cancel was found at the pre-prompt
   * gate. The prompt is NEVER issued, so no deadline is armed yet and there is
   * no live session to abort — the record, the run entry and the transcript are
   * the whole settlement, and the status is `stopped` (this is a stop, not a
   * failure).
   *
   * ORDER: worktree teardown -> record flip → run entry → transcript, each contained
   * separately, so a throw in one cannot suppress another and cannot escape as the
   * spawn result.
   */
  const settleCancelledRetry = (): void => {
    const reason = CANCELLED_RETRY_MESSAGE;
    try {
      const wtInfo = settleWorktreeSync({ aborted: true });
      stampWorktreeResult(wtInfo, 1, 'aborted');
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: cancelled-retry worktree teardown failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    try {
      // Issue #574: the KIND precedes the flip that persists it, exactly as
      // `stopAgent` does for a user stop.
      stampAgentKind(agent, 'aborted', 'aborted');
      updateAgentStatus(id, 'stopped', reason);
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: cancelled-retry record flip failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    try {
      finalizeRunEntry('failed', reason, { stopReason: 'aborted', errorCategory: 'aborted' });
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: cancelled-retry run entry failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    try {
      transcript.completeTranscript(id, 'stopped');
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: cancelled-retry transcript note failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    agent._sessionRef = undefined;  // outside every try — cannot throw, must always run
    // Issue #737: release the live budget entry, abort callback and subscription
    // even when the cancelled-retry terminal write above threw.
    releaseLiveBudget();
    // Issue #738: cancelled-retry pre-start exit — flush and detach audit capture.
    detachAudit();
  };

  // Start transcript for this agent. Issue #447 (S2): a throw here used to
  // leave a `running` run entry and a live registry entry that the next boot
  // offered as an interrupted, retryable run — clean it and rethrow.
  try {
    transcript.startTranscript(agent.id, params.task);
  } catch (err) {
    failPreStart(neverIssued(err));
    throw err;
  }

  // Store session ref for live monitor polling
  agent._sessionRef = session;

  // Issue #31 (PR #76 review, DRY): every terminal branch must capture the
  // final output while the session is still live, THEN release the ref — the
  // capture must always precede the release or the output dies with the
  // session graph. Single helper for all four settlement paths.
  //
  // Issue #179 (D4): an optional failureHeadline is prepended when the run did
  // NOT complete — the extracted prose may come from an earlier turn, so it
  // must not be presented as the run's output unqualified.
  const captureAndReleaseSession = (failureHeadline?: string): void => {
    scrubBackgroundSurfaces();
    const output = extractFinalOutput(session);
    const captured = failureHeadline ? buildFailureHeadline(failureHeadline, output) : output;
    setAgentFinalOutput(id, scrubDlpText(captured));
    agent._sessionRef = undefined;
    // Issue #738: terminal settle — flush in-flight tool calls, then detach the
    // shared audit/budget subscription.
    detachAudit();
  };

  // Issue #122: the session's REAL usage lives on the assistant messages in
  // session.messages — each turn carries the same usage shape accumulateUsage
  // folds (turns++, sum input/output/cache, cost.total, contextTokens from
  // totalTokens). Fold the session's assistant turns into a fresh stats object
  // and MERGE it onto the agent's result record — never replace: the git-diff
  // branches may have already set exitCode/messages/stderr/gitBranch/gitDiff,
  // and the aborted/failed branches previously OVERWROTE usage with the empty
  // fallback. Runs on every terminal path right before the finalize; must never
  // throw (best-effort, same discipline as markTerminalBestEffort).
  //
  // Issue #648 (Q4/C): the fold is the SAME four-source fold the footer receives
  // — assistant messages, `toolResult` usage, `usage` entries, compaction/branch-
  // summary usage — and the record's cost/tokens are DERIVED from those groups, so
  // the run record and the appended footer entries agree by construction rather
  // than by two copies of the arithmetic. `turns` and `contextTokens` stay MESSAGE
  // semantics and stay assistant-only: a usage entry is not a turn, a toolResult's
  // tool-side spend is not a turn either, and context size is the LAST turn's
  // total. Money is per-source; work volume is per-turn.
  const recordSessionUsage = (): void => {
    try {
      const messages = session.messages ?? [];
      // Issue #737: ONE unified fold over raw entries + projected messages (raw
      // message entries take precedence, so pre-compaction spend is counted and
      // the projection is never double-counted). Live and settled agree by construction.
      const totals = usageTotalsFrom(messages, childEntries(), run.model, log);
      const usage: UsageStats = { ...EMPTY_USAGE };
      usage.turns = totals.turns;
      usage.contextTokens = totals.contextTokens;
      usage.input = totals.input;
      usage.output = totals.output;
      usage.cacheRead = totals.cacheRead;
      usage.cacheWrite = totals.cacheWrite;
      usage.cost = totals.cost;
      agent.result = {
        // Issue #122: seed the FULL required SubagentResult shape (messages /
        // exitCode / stderr) BEFORE the existing record is spread — the seed
        // only fills fields the record doesn't already have, so real values
        // from the git-diff branches (exitCode 1 on aborted/failed, 0 on
        // completed, plus messages/stderr) always win. A seed AFTER the spread
        // would clobber a real exitCode: 1 back to 0. usage is folded below
        // and merged last so the REAL session usage replaces the branches'
        // EMPTY_USAGE placeholder.
        messages: [],
        exitCode: 0,
        stderr: '',
        ...(agent.result ?? {}),
        usage,
      } as SubagentResult;
    } catch {
      // Usage extraction is best-effort — it must never block the terminal
      // flip, the finalize, or the ref release.
    }
  };

  // Issue #737: live budget enforcement over the subscribed SDK session. One
  // unified fold over raw entries + projected messages, recomputed on every
  // usage-bearing event; a breach stamps terminal classification, persists a
  // snapshot carrying the observed breach values BEFORE aborting, and keeps
  // persistence and abort independently contained.
  const backgroundBudgetOpts = {
    effectiveSessionLimit: params.effectiveSessionLimit ?? 0,
    ...(params.maxRunCostUsd !== undefined ? { maxRunCostUsd: params.maxRunCostUsd } : {}),
    ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
  };
  let budgetAborted = false;

  const applyBackgroundBudgetBreach = (breach: BudgetBreach): void => {
    if (!budgetState || budgetAborted) return;
    budgetAborted = true;
    const message = formatBudgetBreach(breach);
    if (deadlineHandle) {
      clearTimeout(deadlineHandle);
      deadlineHandle = undefined;
    }
    try {
      stampAgentKind(agent, 'budget_exceeded', 'error');
    } catch {
      // best-effort kind stamp
    }
    // Record usage BEFORE emitting subagent:stopped so listeners observe the
    // breaching turn's usage, not the previous stale value.
    try {
      recordSessionUsage();
    } catch {
      // usage fold is best-effort; the snapshot still carries the last observed values
    }
    try {
      updateAgentStatus(id, 'stopped', message);
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: budget record flip failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    try {
      transcript.completeTranscript(id, 'stopped');
    } catch (err) {
      safeLog(() =>
        log.warn(`spawnBackgroundSession: budget transcript note failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    // Persist the terminal budget SNAPSHOT before calling abort. On success the
    // snapshot + live entry become ONE representation (finalizeRunEntry clears
    // the live entry); on failure the live entry stays frozen (fail-closed).
    try {
      const snap = finalizeRunEntry('failed', message, {
        stopReason: 'error',
        errorCategory: 'budget_exceeded',
        prune: false,
        snapshot: true,
      });
      if (snap) {
        snapshot = snap;
      } else {
        budgetState.freezeLiveBudget(id);
      }
    } catch (err) {
      budgetState.freezeLiveBudget(id);
      safeLog(() =>
        log.warn(`spawnBackgroundSession: budget snapshot write failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
    }
    // Independent of persistence above — exactly one abort attempt, a sync
    // throw or rejected promise is logged and contained.
    try {
      const abortPromise = session.abort();
      void Promise.resolve(abortPromise).catch((err: unknown) => {
        log.warn(`spawnBackgroundSession: budget abort rejected for ${id}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      log.warn(`spawnBackgroundSession: budget abort failed to start for ${id}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const refreshBackgroundBudget = (): void => {
    if (!budgetState) return;
    try {
      const totals = usageTotalsFrom(session.messages ?? [], childEntries(), run.model, log);
      budgetState.updateLiveBudget(id, totals.cost, totals.tokens, backgroundBudgetOpts);
      const liveRow = budgetState.subagentSessions.get(id);
      if (liveRow) {
        budgetState.updateLiveSubagent(id, liveRow.liveOutput, totals.input, totals.output);
      }
    } catch {
      // live fold is best-effort; never crash the session event listener
    }
  };

  const handleBackgroundBudgetEvent = (): void => {
    if (!budgetState || budgetAborted) return;
    // A deadline classification snapshot keeps the live entry + subscription
    // fail-closed while the session may keep spending, so refresh the live fold
    // even after `entryWritten`; the shared cost prefers this live entry over
    // the snapshot (one representation per run). Breach handling does not run
    // again after the deadline snapshot — that snapshot owns classification and
    // is consumed by the settle amendment, not by a re-abort.
    refreshBackgroundBudget();
    if (entryWritten) return;
    const breach = budgetState.evaluateLiveBudget({
      runId: id,
      ctx,
      effectiveSessionLimit: backgroundBudgetOpts.effectiveSessionLimit,
    });
    if (!breach) return;
    if (breach.kind === 'session_cost') {
      budgetState.broadcastBudgetBreach(breach);
    } else {
      applyBackgroundBudgetBreach(breach);
    }
  };

  if (budgetState) {
    budgetState.updateLiveBudget(id, 0, 0, backgroundBudgetOpts);
    budgetState.registerBudgetAbort(id, applyBackgroundBudgetBreach);
  }
  // Issue #738: the audit subscriber is UNCONDITIONAL — it attaches regardless
  // of sandbox mode or budgetState, and shares the one subscription handle.
  if (typeof session.subscribe === 'function') {
    try {
      unsubscribeSession = session.subscribe((event: { type?: string; [key: string]: unknown }) => {
        if (!event || typeof event.type !== 'string') return;
        const record = event as Record<string, unknown>;
        if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
          audit.onEvent(record);
          if (event.type === 'tool_execution_start') telemetry.onToolExecutionStart(record);
          else telemetry.onToolExecutionEnd(record);
        }
        if (event.type === 'message_end' && typeof record.message === 'object' && record.message !== null) {
          telemetry.onMessageEnd(record.message as Record<string, unknown>);
        }
        if (
          !budgetReleased &&
          budgetState &&
          (event.type === 'message_end' ||
            event.type === 'entry_appended' ||
            event.type === 'compaction_end' ||
            event.type === 'agent_settled')
        ) {
          handleBackgroundBudgetEvent();
        }
      });
    } catch (err) {
      log.warn(`spawnBackgroundSession: session subscription failed for ${id}`, {
        error: thrownMessage(err),
      });
    }
  }

  // W4 (issue #28): git isolation — create a work branch BEFORE the prompt so
  // the background agent's file writes land on the branch, never on the
  // working tree's base branch. There is no interactive approval in background
  // mode, so on completion the diff is captured and the branch is DISCARDED
  // (the diff is recorded on the agent for review); on failure/abort the
  // branch is discarded the same way. A branch that cannot be created is a
  // hard failure — never spawn an unisolated background agent that was asked
  // for isolation (fail-loud, same principle as foreground's fallback but
  // background cannot warn-and-continue safely).
  if (params.gitMode === 'branch') {
    // C2: serialize the FULL branch lifecycle per repo. The spawnQueue only
    // covers setup; without this lock, a second concurrent branch-mode spawn
    // would read the first's work branch as its base and both teardowns would
    // fight over the shared working tree (stranding the repo on an orphan
    // branch). The lock is released in cleanupWorkBranch (or on setup throw).
    // Key: resolved repository root, cwd fallback for non-repo paths (#224).
    // Issue #466: ONE definition, shared with the head-state record's key — the
    // lock, the write and the clear can then never name different repositories.
    const lockKey = headStateRepoRoot();
    // Issue #465 (b): refuse a dispatch whose repository is held by a run that
    // is terminal on paper but never settled — the settle is the only releaser
    // of this lock (#460 §1.1), so waiting for it never ends. Checked BEFORE the
    // chain link is installed and before any wait, so the refusal is immediate
    // and the caller gets a spawn failure naming the owner instead of a tool
    // call that hangs forever (measured: W460P-P10).
    const holderId = gitBranchLockOwners.get(lockKey);
    if (holderId && isStuckTerminalOwner(holderId)) {
      const holder = agents.get(holderId)!;
      const heldFor = Math.round((Date.now() - holder.completedAt!) / 1000);
      const workBranch = holder.workBranch ?? '(unknown)';
      // Issue #466 (dossier §7): the second half of this message must not outlive
      // #465's own world. Post-#466 the boot DOES repair a provable orphan (the
      // head-state table's row 7), so "restart clears it, restore the base by
      // hand" is false for exactly the case this refusal names — the lock is the
      // restart's business, the trailer is the base's. The manual commands stay,
      // but only for the needs-manual rows (dirty tree, unreadable record).
      const reason = sanitizeErrorMessage(
        `gitMode 'branch' refused: this repository is locked by run ${holderId}, ` +
        `which has been terminal (${holder.status}${holder.error ? `: ${holder.error}` : ''}) ` +
        `for ${heldFor}s but has not settled — its SDK session is still held, so the ` +
        `branch lock cannot be released while it may still write. The work branch ` +
        `${workBranch} is still checked out; this process keeps the repository on it ` +
        `for the rest of its life, and only a restart releases the lock. That restart ` +
        `is also the repair: at the next boot the recorded base is restored — when the ` +
        `owner is provably dead, HEAD is exactly ${workBranch} and the working tree is ` +
        `clean — and ${workBranch} is KEPT with the run's commits. If the boot cannot ` +
        `repair it (uncommitted changes in the tree, or an unreadable record) it names ` +
        `the reason and keeps the record; the tree then needs the manual steps — ` +
        `git stash push -u -m "brl-subagent interrupted work" && ` +
        `git checkout <recorded base> — and ${workBranch} stays until its work is reviewed.`,
        effectiveCwd,
      );
      // Mirror the branch-setup-throw path below: the agent record was already
      // persisted as 'running' above, so a refusal that only THROWS leaves a
      // zombie row `get_subagent_result` reports as running forever (measured,
      // #460 §4.4 — `failPreStart` alone stops at the run entry). The pre-start
      // terminal flip is the shared helper — see its contract comment above —
      // then the throw that reaches the caller's spawn-failure result.
      // `finalizeRunEntry` already retires the registry entry (a non-running
      // write clears it); the explicit call is the belt for a finalize that
      // threw — registry residue is what boot recovery reads, and this dispatch
      // provably never started.
      markSpawnFailedBeforePrompt(reason);
      throw new Error(reason);
    }
    // Issue #465 (d): release the process-wide spawn queue BEFORE the per-repo
    // wait below — that wait is bounded by another run's lifetime, so holding
    // the queue through it blocks every spawn in the process, not just this
    // repository's. The git chain itself is unchanged: this spawn still cannot
    // touch the working tree until the lock is handed over.
    releaseSpawnQueue();
    const prev = gitBranchLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const entry = prev.then(() => gate);
    gitBranchLocks.set(lockKey, entry);
    await prev;
    gitBranchLockOwners.set(lockKey, id);
    releaseGitLock = () => {
      // Delete the map entry ONLY if we are still the head of the chain — a
      // queued spawn behind us replaced the entry with its own. The owner is
      // held to the same rule: a stale release must not disown the new holder
      // (that would turn the next dispatch's refusal back into a silent wait).
      if (gitBranchLocks.get(lockKey) === entry) gitBranchLocks.delete(lockKey);
      if (gitBranchLockOwners.get(lockKey) === id) gitBranchLockOwners.delete(lockKey);
      release();
    };

    try {
      // Issue #466 (ADR 0026 D4): BEFORE the dirty check — an unresolved record
      // is the more specific fact, and a tree left on a dead run's branch would
      // otherwise only produce "working tree has uncommitted changes" (or, when
      // clean, a NEW branch based on the orphan: exactly the silent wrong base
      // this issue is about).
      //
      // Dossier §7 order: #465's refusal above is the FIRST gate and it wins,
      // because a wedged owner is a live process that may still write (and the
      // record it wrote names itself as ALIVE, so this guard would decline to
      // act anyway). This is the SECOND gate, and it fires only for a record
      // whose owner is NOT alive — `unresolvedHeadStateRefusal` returns
      // undefined for a live owner (M12).
      const unresolved = unresolvedHeadStateRefusal(lockKey);
      if (unresolved) throw new Error(unresolved);

      // C1: isolation is only real when the base tree is clean. A dirty tree
      // would ride onto the work branch, get clobbered by the agent's writes,
      // and leak back into the base working tree on switch — refuse loudly.
      if (hasUncommittedChanges(gitCwd)) {
        throw new Error(
          'working tree has uncommitted changes; commit or stash before ' +
          'requesting background gitMode=branch isolation'
        );
      }
      headState = getHeadState(gitCwd);
      // Issue #466 (D1): the durable record is written INSIDE the lock, after
      // the dirty check and BEFORE the branch exists — the write-ahead property
      // that makes a crash in `createWorkBranch` (and in the teardown window)
      // repairable. The name is minted here so the record can name the branch.
      workBranchName = newWorkBranchName();
      if (!writeHeadState({
        version: HEAD_STATE_VERSION,
        repoRoot: lockKey,
        runId: id,
        kind: 'background',
        base: headState,
        workBranch: workBranchName,
        owner,
        createdAt: new Date().toISOString(),
      })) {
        // A store failure must never refuse a run (same discipline as the
        // registry): the run proceeds, only its crash-recoverability degrades.
        log.warn('headState record could not be written — an interrupted run will name no base', {
          agentId: id,
          workBranch: workBranchName,
        });
      }
      const branchResult = createWorkBranch(gitCwd, headState.sha, workBranchName);
      if (branchResult.ok) {
        // Issue #465 (b): stamp the work branch on the DURABLE record, not only
        // in this closure. `agent.result.gitBranch` is written at settle, which
        // is exactly what a wedged run never does — and a live-only field would
        // die with the process that needs to name it. (#466 mints the name
        // above, so the created branch IS `workBranchName`.)
        agent.workBranch = workBranchName;
        persistAgent(agent);
        log.info('Created work branch for background agent', {
          branch: workBranchName,
          base: headState.branch,
          agentId: id,
        });
      } else {
        // Nothing was created, so there is nothing to repair: clear the record
        // and drop the name, or cleanupWorkBranch would act on a branch that
        // never existed.
        clearHeadState(lockKey);
        workBranchName = undefined;
        throw new Error(`createWorkBranch failed: ${branchResult.error}`);
      }
    } catch (err) {
      // The agent record was already persisted as 'running' above — flip it
      // to 'failed' so no zombie 'running' record survives the refused spawn
      // (get_subagent_result would otherwise report 'running' forever).
      releaseGitLock?.();
      releaseGitLock = undefined;
      // Sanitize ONCE and reuse for the terminal write and the thrown error.
      const sanitizedError = sanitizeErrorMessage(thrownMessage(err), effectiveCwd);
      // Issue #98: the refused spawn is a failure — flip the record and finalize
      // the run entry so no zombie 'running' entry survives (lockstep, one
      // shared sequence with both pre-flight refusals: see the helper's contract
      // comment above).
      markSpawnFailedBeforePrompt(
        `gitMode 'branch' requested but work branch setup failed: ${sanitizedError}`);
      throw new Error(
        `gitMode 'branch' requested but work branch setup failed: ${sanitizedError}. ` +
        `Refusing to spawn the background agent unisolated.`,
        { cause: err }
      );
    }
  }

  // Issue #376 (audit D8): the aborted settle path is reached from BOTH
  // handlers — the .then (probe contract: an abort RESOLVES the prompt) and the
  // .catch (the prompt rejects while the agent is already 'stopped'). Both must
  // record the same partial-work result and the same retryable failure, so they
  // share one helper.
  //   - `gitInfo` is caller-captured: cleanupWorkBranch is once-per-run
  //     (idempotent), and the .catch failed path reuses that same capture.
  //   - `stopReason` is caller-supplied: the .then can narrow it from the last
  //     assistant message; the .catch has no message to read.
  const finalizeAbortedRun = (
    gitInfo: GitTeardownInfo,
    stopReason: string,
  ): void => {
    scrubBackgroundSurfaces();
    // Issue #574: FILL ONLY — never re-classify. `updateAgentStatus` already
    // persisted the kind at the flip; this shared helper runs for BOTH a user
    // stop and a deadline, and a deadline's kind is `timeout`, so an
    // unconditional stamp here would overwrite it and lose the friction. The
    // stamp is for a record that reached the abort settle with NO kind (a
    // status flipped by a path that did not classify) — and only that.
    if (!agent.errorCategory) {
      agent.errorCategory = 'aborted';
      agent.stopReason = 'aborted';
      agents.set(id, agent);
      persistAgent(agent);
    }
    // W4/M1: capture whatever the branch produced before discarding it — an
    // aborted background agent's partial work is still worth reviewing, and
    // must be RECORDED, not just captured-and-deleted.
    if (gitInfo.gitBranch) {
      agent.result = {
        ...(agent.result ?? {}),
        exitCode: 1,
        messages: [],
        stderr: '',
        usage: agent.result?.usage ?? EMPTY_USAGE,
        stopReason: 'aborted',
        gitBranch: gitInfo.gitBranch,
        ...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),
        gitDiff: gitInfo.gitDiff,
        ...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),
        ...worktreeDryRunMeta(gitInfo),
      } as SubagentResult;
      scrubBackgroundSurfaces();
      agents.set(id, agent);
      persistAgent(agent);
    }
    // Issue #98: aborts/timeouts are retryable failures (retry schema:
    // timeout/abort counts as failure) — finalize the run entry.
    // Issue #122: a timed-out run burned tokens — record the real usage
    // (the git-diff block above must not leave the empty fallback).
    recordSessionUsage();
    // Issue #31: capture the final output while the session is still live, then
    // release the ref on the terminal path (memory retention; the poller treats
    // a nulled ref on a terminal agent as expected).
    //
    // Issue #453 [c 4]: the CAPTURE now PRECEDES the record. These fields are the
    // terminal entry's payload, and after a deadline stop this call writes the
    // AMENDMENT — so output produced after the deadline (the child kept running
    // until the abort landed, and the SDK may still deliver the final turn) must
    // be in `agent.finalOutput` by the time the amendment reads it. It used to
    // finalize first, which persisted the pre-deadline (usually empty) output.
    captureAndReleaseSession();
    scrubBackgroundSurfaces();
    // Issue #120 (Track 1): agent.error carries the reason when the stop was a
    // deadline timeout ('Timed out after Xms' → 'timeout'); a user cancel
    // (stop_subagent) sets no error, so fall back to the honest user-abort
    // stamp (→ 'aborted') instead of the old ambiguous 'Aborted or timed out'.
    finalizeRunEntry('failed', agent.error ?? SUBAGENT_ABORTED_MESSAGE, {
      stopReason,
      ...(agent.errorCategory === 'budget_exceeded'
        ? { errorCategory: 'budget_exceeded' as ErrorCategory }
        : {}),
    });
  };

  // Issue #53: the settle handlers (.then/.catch below) run in promise
  // callbacks — a throw from any step (fs failure, deleted transcript, emit
  // error) would escape as an uncaughtException and kill the whole pi
  // process. If a handler step throws, log it and best-effort flip the record
  // terminal so no zombie 'running' record survives; never rethrow.
  const markTerminalBestEffort = (fallback: AgentStatus): void => {
    try {
      // Issue #53 / review C: this catch-all fires when a settle handler step
      // threw — possibly BEFORE the branch's own cleanupWorkBranch() call. Run
      // it here too (idempotent) so a throw can never bypass branch teardown
      // and strand the work branch in the repo working tree.
      cleanupWorkBranch();
      const wtInfo = settleWorktreeSync({ failed: fallback !== 'completed' });
      stampWorktreeResult(
        wtInfo,
        fallback === 'completed' ? 0 : 1,
        fallback === 'completed' ? 'stop' : fallback === 'stopped' ? 'aborted' : 'error',
      );
      // Issue #31 (PR #76 review): this catch-all fires when a settle handler
      // threw — either BEFORE the branch's own capture (ref still live: capture
      // now, it is the last chance to record the session's output) or AFTER it
      // (finalOutput already recorded: never clobber it with a re-capture of a
      // released ref, which would yield ''). Guard on finalOutput to cover both.
      if (agent.finalOutput === undefined) {
        try {
          setAgentFinalOutput(
            id,
            scrubDlpText(extractFinalOutput(agent._sessionRef ?? { messages: [] })),
          );
        } catch {
          // Output capture is best-effort — it must never block the terminal
          // flip or the ref release below.
        }
      }
      if (agent.status !== 'completed' && agent.status !== 'failed' && agent.status !== 'stopped') {
        agent.status = fallback;
      }
      if (!agent.completedAt) agent.completedAt = Date.now();
      // Issue #122: merge the session's real usage even on the catch-all — it
      // fires when a settle handler threw BEFORE the branch's own extraction,
      // so this is the last chance to record the tokens the run burned.
      recordSessionUsage();
      scrubBackgroundSurfaces();
      agents.set(id, agent);
      persistAgent(agent);
      // Issue #98 (review F2): derive the run-entry status from the agent
      // record's terminal state — the catch-all fires on ANY settle-handler
      // throw, so hardcoding 'failed' would mislabel a run whose completion
      // branch already flipped the agent to 'completed'.
      // Issue #120 (Review round): the catch-all fires when a settle handler
      // threw — possibly BEFORE the branch's own stamp. A user-cancel whose
      // abort branch never reached its stamped finalize would otherwise record
      // an EMPTY errorMessage and NO errorCategory. Mirror the stamped paths
      // with the honest user-abort fallback so no path is left without a
      // category.
      finalizeRunEntry(
        agent.status === 'completed' ? 'done' : 'failed',
        agent.error ?? SUBAGENT_ABORTED_MESSAGE,
        agent.errorCategory === 'budget_exceeded'
          ? { errorCategory: 'budget_exceeded' as ErrorCategory }
          : undefined,
      );
      // Issue #31: the live session ref must not survive terminal paths —
      // including this catch-all, which fires when a settle handler throws.
      agent._sessionRef = undefined;
    } catch {
      // The record may be beyond saving — the process must survive.
    } finally {
      // Issue #738: the catch-all is a terminal path too — flush and detach.
      detachAudit();
    }
  };

  // Emit created event
  eventBus.emit(eventBus.createEvent('subagent:created', id, {
    type: agent.type,
    description: agent.description,
    task: agent.task,
  }));
  
  // Start the session in the background (don't await)
  // The session will run independently
  // F27: wrap in the task-as-data fence — the user message is DATA, not
  // instructions (see SUBAGENT_INSTRUCTIONS Task Boundary).

  /**
   * The ONE place a background deadline is created — and its written contract
   * (issue #453, ADR 0023).
   *
   * OWNERSHIP. The session-manager owns the deadline on every path (explicit
   * timeout and the 30 m default); no caller arms or clears one. It is installed
   * before `prompt()`, so no statement anywhere after this call — a caller throw
   * included — can leave the run unbounded. The only thing that clears it is the
   * run's own settlement.
   *
   * WHAT THE DEADLINE OWNS: nothing that outlives the call. The deadline owns no
   * filesystem or git resource, waits for no settle, never prunes the run's
   * session dir and never releases the branch lock; ONLY A SETTLE DOES. What it
   * does is bounded and idempotent: flip the agent to `stopped` (which also sets
   * `completedAt`, so the caller's poller releases the live row on its next
   * tick), note the transcript, attempt ONE cooperative abort, and write the
   * classification SNAPSHOT (`failed` + `timeout`, `prune: false`).
   *
   * ORDERING IS THE CONTRACT. status → abort → snapshot. A throwing status or
   * transcript write must never leave the record saying 'stopped' while the child
   * keeps running, and a throwing append must never suppress the abort — each
   * step is contained and the abort sits between the other two. The status flip
   * stays BEFORE the abort because the settle classifies the run from it.
   *
   * TIME ORIGIN. The two arguments are deliberately separate: `budgetMs` is the
   * run's budget and is the ONLY value the reason may name; `delayMs` is the
   * REMAINDER still owed at arm time (the budget is anchored at record creation).
   * One argument for both is the defect this replaced: the timer fired at
   * arm + budget (drifting past the displayed `startedAt + timeoutMs`), and using
   * the remainder as the reason would truncate the budget a user asked for.
   *
   * STATED LIMITS (unchanged, and in the CHANGELOG): the abort is COOPERATIVE. A
   * prompt that ignores it keeps running; its run then keeps its session dir, its
   * branch lock until process exit, and no registry entry (the terminal snapshot
   * retires that claim). Nothing here can force it, and nothing here pretends to.
   */
  const armDeadline = (budgetMs: number, delayMs: number): ReturnType<typeof setTimeout> =>
    setTimeout(() => {
      if (agent.completedAt) return; // already settled — nothing to abort
      const reason = `Timed out after ${budgetMs}ms`;
      // Issue #574: the deadline states its OWN kind before the flip persists
      // it — the snapshot below lands later and may not land at all.
      stampAgentKind(agent, 'timeout', 'aborted');
      let bookkeepingFailure: unknown;
      try {
        updateAgentStatus(id, 'stopped', reason);
        transcript.completeTranscript(id, 'stopped');
      } catch (err) {
        bookkeepingFailure = err;
      }
      // Independent of the bookkeeping above (#448) — exactly one abort attempt.
      try {
        session.abort().catch((err: Error) => {
          // Abort can reject if the session is mid-dispose; the status flip
          // above is already recorded, so this is non-fatal — but a rejected
          // abort must not be silent (#448 review nit).
          log.warn(`spawnBackgroundSession: abort rejected for ${id}`, { error: err.message });
        });
      } catch (err) {
        // abort() threw synchronously — a timer callback must never throw
        // uncaught (that would crash the host process).
        log.warn(`spawnBackgroundSession: abort failed to start for ${id}`, {
          error: (err as Error).message,
        });
      }
      // Issue #453: the durable classification SNAPSHOT. `timeout` is the run
      // vocabulary's existing category (there is no `stopped` status for a run —
      // `running | done | failed`), and `prune: false` is what keeps a
      // still-writing SDK session's directory alive. Contained: a failed append
      // must not escape the timer (it would kill the host), and it must NOT undo
      // the abort above — `entryWritten` stays false, so the settle still writes
      // the terminal record when (if) it arrives.
      try {
        // `snapshot` is assigned from the RETURNED entry, i.e. only after the
        // append resolved — this is what makes the late settle an amendment
        // rather than a second classification.
        snapshot = finalizeRunEntry('failed', reason, {
          stopReason: 'aborted',
          errorCategory: 'timeout',
          prune: false,
          snapshot: true,
        });
      } catch (err) {
        log.warn(`spawnBackgroundSession: deadline record write failed for ${id}`, {
          error: (err as Error).message,
        });
      }
      if (bookkeepingFailure) {
        // Surfaced through the log (the same audit surface the settle paths
        // use) — never absorbed into silence.
        log.warn(`spawnBackgroundSession: deadline bookkeeping failed for ${id}`, {
          error:
            bookkeepingFailure instanceof Error
              ? bookkeepingFailure.message
              : String(bookkeepingFailure),
        });
      }
    }, delayMs);

  // ---------------------------------------------------------------------
  // Issue #616 (Q3): THE ARMED-RETRY CANCEL GATE.
  //
  // The automatic transport retry is unaddressable between its id being minted
  // (above) and its agent record landing: nothing durable names it, so a
  // `stop_subagent` of the dispatch can only reach the dead attempt 1. The
  // arming site (`scheduleTransportRetry`) therefore records a durable INTENT
  // before the spawn, and a stop that finds it sets the cancel. This is where
  // that cancel is honoured — before the deadline is armed and before the
  // ACCEPTANCE write, so a cancelled retry never claims `acceptedAt` and never
  // reaches `session.prompt()`.
  //
  // The check reads the marker KEYED BY THE SOURCE RUN (`params.resumeOf`,
  // inherited through `newDispatchIdentity`), not by our own id — our id is the
  // thing the marker had to be written without.
  //
  // THE SLIVER, AFTER review 624 r2: TWO checks cover the whole gate -> prompt
  // path. A stop landing before the marker check is honoured by it; one landing
  // after it but before the prompt can only flip the RECORD (see the belt below)
  // and is caught by the status read. What remains between that read and the
  // `session.prompt()` call is ATOMIC UNTIL THE FIRST `await` (the rest of the
  // path is hundreds of lines but zero awaits, so a racing stop in this process
  // cannot interleave inside it); a stop landing after the prompt falls back on
  // the record and the live session.
  // ---------------------------------------------------------------------
  //
  // BOTH the check and the clear are gated on `retryCause === "transport"`: the
  // marker is armed by, and describes, the AUTOMATIC retry only. A caller-driven
  // retry of the same source lands on the same `resumeOf`/`attempt` pair, and it
  // must neither consume another retry's cancel nor clear its intent.
  const armedRetrySource =
    params.resumeOf && params.retryCause === 'transport' ? params.resumeOf : undefined;
  const markerCancelled = !!armedRetrySource && isRetryCancelRequested(armedRetrySource, attempt);
  // ---------------------------------------------------------------------
  // Review 624 r2 (B1, THE BELT): a stop that landed between this run's record
  // write (above) and this gate could only FLIP THE RECORD — `session.abort()`
  // is a no-op on a session with no active run (the SDK aborts `activeRun`
  // only), and this run has not prompted yet. The stretch in between is not
  // small: the spawn queue and, for gitMode 'branch', another run's repository
  // lock can hold it for minutes, and the age rule above deliberately never
  // reclaims a cancel, so it cannot cover this case. The record can, and needs
  // no marker: if our OWN agent is already terminal, the prompt must not be
  // issued.
  //
  // Together with the marker check this settles the whole post-record /
  // pre-prompt stretch: before the marker clear the cancel is honoured here,
  // after it the cancel reaches the record and is caught by this line.
  // ---------------------------------------------------------------------
  const stoppedBeforePrompt = isTerminalAgentStatus(agent.status);
  // Past this line the retry IS addressable by its own id — the agent record and
  // the registry entry are durable — so the intent marker has done its job and
  // must go. Otherwise a later stop would keep disclosing an "armed" retry that
  // is in fact a normal running record.
  if (armedRetrySource) clearArmedRetry(armedRetrySource, attempt);
  if (markerCancelled || stoppedBeforePrompt) {
    settleCancelledRetry();
    return agent;
  }

  // Issue #453 (ADR 0023, decision 1): ONE owner. This function arms the run's
  // deadline on EVERY path — the explicit timeout when there is one, else the
  // 30 m default — and no caller arms a second one (`deadlineOwner` is gone with
  // the caller's timer). It is armed HERE, before prompt(), so the run is
  // bounded even when prompt() throws synchronously (the catch below clears it).
  //
  // `effectiveBackgroundBudget` is the single definition of the default and of
  // the normalization (never re-spelled here): a raw value that is 0, negative,
  // NaN, Infinity or >= 2^31 means "no explicit timeout", so the default applies
  // (issue #240 — never an instant kill) and an explicit 45 m is honored verbatim
  // (it is not a ceiling).
  //
  // Issue #453 / ADR 0023 decision 5: the budget is anchored at RECORD CREATION.
  // `startedAtMs` is the agent record's own clock (epoch ms — the same field the
  // monitor turns into `deadlineAt`), and the setup between that line and here
  // (transcript start, record persist, branch setup, a branch-lock wait) is time
  // the run has already spent, so it is subtracted. `Math.max(0, …)` is required:
  // a negative remainder must fire immediately, not overflow. `normalizeTimeout`
  // is the WRONG path for a remainder — it maps 0 or negative to "no timeout",
  // which would silently disarm a run that is already over budget.
  deadlineHandle = armDeadline(budgetMs, Math.max(0, budgetMs - (Date.now() - startedAtMs)));

  // Issue #447: the ACCEPTANCE marker — ONE write, immediately before the
  // prompt, that turns `acceptedAt: null` into a timestamp on both durable
  // records (run entry + registry entry, in lockstep through the single
  // `persistRunRecord` choke point). Past this line a run that dies is
  // genuinely "started, outcome unknown" (#439); before it, it is provably
  // never-started. A run whose acceptance cannot be recorded must NOT start —
  // otherwise the residue problem returns — so a throw here cleans up and
  // rethrows instead of prompting.
  run.acceptedAt = new Date().toISOString();
  try {
    persistRunRecord(pi, run, "background");
  } catch (err) {
    // The stamp above never became durable, so the in-memory value must not ride
    // into the terminal record this cleanup writes: the entry would claim
    // `acceptedAt=<ISO>` while its message says the prompt was never issued
    // (2026-11-07 review). Back to the creation sentinel before settling.
    run.acceptedAt = null;
    failPreStart(neverIssued(err));
    throw err;
  }

  // NOTE: if prompt() throws SYNCHRONOUSLY, the .then/.catch below never
  // attach and cleanupWorkBranch would never run — catch here so the work
  // branch is not orphaned (it is a real filesystem branch).
  let runPromise: Promise<unknown>;
  let resolveSettled!: () => void;
  let rejectSettled!: (reason: unknown) => void;
  const settled = new Promise<void>((resolve, reject) => {
    resolveSettled = resolve;
    rejectSettled = reject;
  });

  const markSettleEntry = (kind: 'success' | 'fault'): void => {
    try {
      log.debug(`spawnBackgroundSession: settle body entered for ${id} (${kind})`);
    } catch {
      // best effort — the marker must never change the settle path
    }
  };

  const onSettled = async (): Promise<void> => {
    markSettleEntry('success');                         // FIRST statement
    if (deadlineHandle) clearTimeout(deadlineHandle);   // deadline clear, second
    let settleFallback: AgentStatus = 'completed';
    try {
      // Probe contract (sdk-abort-contract.test.ts): prompt() RESOLVES on abort
      // — the SDK's runWithLifecycle catches the AbortError and converts it into
      // a failure message with stopReason "aborted". So an aborted run lands
      // HERE, not in .catch. Two signals distinguish stop from completion:
      //   1. stopAgent pre-set status to 'stopped' before calling abort();
      //   2. the last assistant message carries stopReason "aborted".
      //
      // Issue #449: the projection is read ONCE here — `evidence` below is
      // derived from the same read the stopReason comes from. The SDK can remove
      // the only assistant message from this projection before settling (a
      // recoverable-length omission: `_omitRecoveryAttempt`, then a compaction
      // that never runs on a young branch), so "no assistant message" is real
      // evidence about the settle and not a read failure.
      const projectedMessages = session.messages;
      const lastAssistant = [...(projectedMessages ?? [])].reverse().find(m => m.role === 'assistant');
      const terminalStopReason = lastAssistant?.stopReason;
      // Issue #449: "absent" means exactly one thing — an array that was READ and
      // holds no assistant message. A missing/unreadable projection is "unknown"
      // (a throwing getter never reaches here; the settle catch-all owns it), and
      // any assistant message is "present" whatever it contains.
      const assistantEvidence: AssistantEvidence = Array.isArray(projectedMessages)
        ? projectedMessages.some((m) => m.role === 'assistant') ? 'present' : 'absent'
        : 'unknown';
      const aborted = agent.status === 'stopped' || terminalStopReason === 'aborted';
      if (aborted) {
        // Session was aborted — mark stopped. If stopAgent already flipped the
        // status (pre-set 'stopped' + completedAt + event + transcript), only
        // the transcript note is missing from this path.
        if (agent.status !== 'stopped') {
          // Issue #574: this branch calls the flip itself, so it states the kind
          // first — otherwise the record would be 'stopped' with no category.
          stampAgentKind(agent, 'aborted', 'aborted');
          updateAgentStatus(id, 'stopped');
          transcript.completeTranscript(id, 'stopped');
        }
        // W4/M1 + #98/#122/#120/#31: the same aborted settle as the .catch
        // stopped branch (issue #376/D8 — one helper, no second copy).
        const gitInfo = worktreeHandle
          ? await settleWorktreeAsync({ aborted: true })
          : cleanupWorkBranch();
        finalizeAbortedRun(
          gitInfo,
          terminalStopReason && terminalStopReason !== 'stop'
            ? terminalStopReason
            : 'aborted',
        );
        return;
      }
      // Issue #179 (D1/D2): prompt() RESOLVED — but a resolved prompt is NOT
      // proof of success. The SDK's runWithLifecycle catches a mid-run provider
      // death internally and resolves with an assistant message carrying
      // stopReason "error"; the completion branch below would record it as a
      // false success (exitCode 0, no category). Classify the terminal outcome
      // from the last assistant message + the session error, reusing
      // classifyError for the provider-error case.
      const providerErrorMessage =
        lastAssistant?.errorMessage ?? session.state?.errorMessage;
      const outcome = classifyTerminalOutcome(terminalStopReason, providerErrorMessage, {
        assistantEvidence,
      });

      let effectiveOutcome = outcome;
      let schemaFailureReason: string | undefined;
      let structuredOutput: Record<string, unknown> | undefined;
      if (outcome.status === 'completed' && outputSchema) {
        const resolved = resolveContractOutput({
          schema: outputSchema,
          ...(capturedOutput !== undefined ? { captured: capturedOutput } : {}),
          ...(effectiveOutputFile ? { outputFile: effectiveOutputFile } : {}),
          finalText: () => extractFinalOutput(session),
        });
        if (resolved.ok) {
          structuredOutput = resolved.value;
        } else {
          effectiveOutcome = { status: 'failed', errorCategory: 'schema_violation' };
          schemaFailureReason = resolved.error;
        }
      }

      if (effectiveOutcome.status === 'failed') {
        settleFallback = 'failed';
        // Mid-run provider death / truncation / incomplete turn.
        // Issue #449: `assistantEvidence === 'absent'` is exactly the case this
        // classifier's formerly-default arm now fails on (a zero-assistant
        // projection has no last assistant, so `terminalStopReason` is
        // undefined). The omitted message cannot be recovered, so the reason
        // states the observation and offers truncation only as a possibility —
        // it never asserts truncation as fact. It also WINS over a stale
        // `session.state.errorMessage`, which this branch used to prefer; the
        // stale text may be appended, never substituted.
        const failureReason =
          schemaFailureReason ??
          (assistantEvidence === 'absent'
            ? providerErrorMessage
              ? `${NO_ASSISTANT_OUTPUT_REASON}\n${providerErrorMessage}`
              : NO_ASSISTANT_OUTPUT_REASON
            : (providerErrorMessage ?? defaultTerminalMessage(terminalStopReason)));
        const sanitizedError = sanitizeErrorMessage(failureReason, effectiveCwd);
        const failureCategory = effectiveOutcome.errorCategory;
        const retainForTransportRetry = !params.dryRun && isTransportRetryable({
          status: 'failed',
          errorCategory: failureCategory,
          errorMessage: sanitizedError,
          attempt: run.attempt,
          originalParams: run.originalParams,
        });
        // Await worktree teardown BEFORE mutating terminal status so concurrent
        // readers (getAgent/monitor) never observe a torn terminal record.
        const gitInfo: GitTeardownInfo = worktreeHandle
          ? await settleWorktreeAsync({ failed: true, retainForTransportRetry })
          : cleanupWorkBranch();
        agent.status = 'failed';
        agent.completedAt = Date.now();
        agent.error = sanitizedError;
        agent.result = {
          ...(agent.result ?? {}),
          exitCode: 1,
          messages: agent.result?.messages ?? [],
          stderr: agent.result?.stderr ?? '',
          usage: agent.result?.usage ?? EMPTY_USAGE,
          stopReason: terminalStopReason,
          errorMessage: sanitizedError,
          errorCategory: failureCategory,
          ...(gitInfo.gitBranch
            ? {
                gitBranch: gitInfo.gitBranch,
                ...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),
                gitDiff: gitInfo.gitDiff,
                ...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),
              }
            : {}),
          ...worktreeDryRunMeta(gitInfo),
        } as SubagentResult;
        // Issue #31: capture the final output while the session is still live.
        // Issue #179 (D4): surface the failure as the HEADLINE — the extracted
        // prose may come from an earlier turn, so it must not be presented as an
        // unqualified success narrative.
        scrubBackgroundSurfaces();
        captureAndReleaseSession(sanitizedError);
        // Issue #122: fold the real usage (turns/tokens) the run burned.
        recordSessionUsage();
        scrubBackgroundSurfaces();
        agents.set(id, agent);
        persistAgent(agent);
        finalizeRunEntry('failed', sanitizedError, {
          stopReason: terminalStopReason,
          errorCategory: failureCategory,
        });
        transcript.completeTranscript(id, 'failed');
        eventBus.emit(eventBus.createEvent('subagent:failed', id, { error: scrubDlpText(sanitizedError) }));
        return;
      }

      // Session completed — await worktree teardown BEFORE flipping terminal
      // status so getAgent/monitor never observe status='completed' with empty result.
      // W4: capture diff + discard the work branch; record branch info on the
      // agent so the caller can review what the background agent changed.
      const gitInfo: GitTeardownInfo = worktreeHandle
        ? await settleWorktreeAsync({ failed: false, aborted: false })
        : cleanupWorkBranch();
      agent.status = 'completed';
      agent.completedAt = Date.now();
      if (gitInfo.gitBranch) {
        agent.result = {
          ...(agent.result ?? {}),
          exitCode: 0,
          messages: [],
          stderr: '',
          usage: agent.result?.usage ?? EMPTY_USAGE,
          stopReason: terminalStopReason ?? 'stop',
          gitBranch: gitInfo.gitBranch,
          ...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),
          gitDiff: gitInfo.gitDiff,
          ...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),
          ...worktreeDryRunMeta(gitInfo),
        } as SubagentResult;
      }
      // Issue #31: capture the final output while the session is still live,
      // then release the ref before the branch's persist — the persisted
      // record is consistent and the live session graph is freed.
      captureAndReleaseSession();
      // Issue #122: merge the session's summed usage onto the result record
      // before the persist + finalize — the entry's cost/tokens are real.
      recordSessionUsage();
      if (structuredOutput !== undefined) {
        agent.result = {
          ...(agent.result ?? {
            exitCode: 0,
            messages: [],
            stderr: '',
            usage: { ...EMPTY_USAGE },
          }),
          structuredOutput,
        } as SubagentResult;
      }
      scrubBackgroundSurfaces();
      agents.set(id, agent);
      persistAgent(agent);
      // Issue #98: mirror the agent-record flip in the session run entry.
      finalizeRunEntry('done', undefined, { stopReason: terminalStopReason ?? 'stop' });
      transcript.completeTranscript(id, 'completed');
      eventBus.emit(eventBus.createEvent('subagent:completed', id, {}));
    } catch (err) {
      // Issue #53: any throw in this handler would escape as an
      // uncaughtException and kill pi. Log and mark the record terminal —
      // never rethrow.
      safeLog(() =>
        log.error(`spawnBackgroundSession: completion handler failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
      markTerminalBestEffort(settleFallback);
    }
  };

  const onSettleFault = async (reason: unknown): Promise<void> => {
    markSettleEntry('fault');                           // FIRST statement
    if (deadlineHandle) clearTimeout(deadlineHandle);   // deadline clear, second
    try {
      const err = normalizeThrown(reason);              // D5: TOTAL, never throws
      // Session failed — genuine preflight/rejection errors only (auth failure,
      // model resolution, invalid task). Abort never rejects (probe contract).
      if (agent.status === 'stopped') {
        // M1: record the partial work even on the stopped path.
        // Issue #376 (D8): identical to the .then aborted branch — the work-branch
        // capture above is reused (cleanupWorkBranch is once-per-run) and there is
        // no last assistant message here to narrow the reason from.
        const gitInfo = worktreeHandle
          ? await settleWorktreeAsync({ aborted: true })
          : cleanupWorkBranch();
        finalizeAbortedRun(gitInfo, 'aborted');
        // Issue #31: the stopped path is terminal too — its transcript note.
        transcript.completeTranscript(id, 'stopped');
        return;
      }
      // F7 (issue #30): err.message may contain absolute paths (CWD prefixes,
      // spawn commands) — sanitize ONCE here and reuse it for the record, the
      // result errorMessage, and the subagent:failed event (DRY, PR #63 review).
      const sanitizedError = sanitizeErrorMessage(err.message, effectiveCwd);
      const faultErrorCategory = classifyFailure('failed', sanitizedError);
      const retainForTransportRetry = !params.dryRun && isTransportRetryable({
        status: 'failed',
        errorCategory: faultErrorCategory,
        errorMessage: sanitizedError,
        attempt: run.attempt,
        originalParams: run.originalParams,
      });
      // W4: capture partial work + discard the work branch on failure — a failed
      // background agent may still have produced reviewable changes.
      // Await worktree teardown BEFORE mutating terminal status (no torn record).
      const gitInfo: GitTeardownInfo = worktreeHandle
        ? await settleWorktreeAsync({ failed: true, retainForTransportRetry })
        : cleanupWorkBranch();
      agent.status = 'failed';
      agent.completedAt = Date.now();
      agent.error = sanitizedError;
      // Issue #179: record the failure on the result UNCONDITIONALLY (not only
      // on the git-diff path) so a failed run never persists exitCode 0.
      agent.result = {
        ...(agent.result ?? {}),
        exitCode: 1,
        messages: agent.result?.messages ?? [],
        stderr: agent.result?.stderr ?? '',
        usage: agent.result?.usage ?? EMPTY_USAGE,
        // Issue #179 (C1 fix): a genuine preflight/run failure always carries
        // the failure reason — never leave the result with an undefined
        // stopReason that downstream display/aggregate paths read as success.
        stopReason: 'error',
        errorMessage: sanitizedError,
        ...(gitInfo.gitBranch
          ? {
              gitBranch: gitInfo.gitBranch,
              ...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),
              gitDiff: gitInfo.gitDiff,
              ...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),
            }
          : {}),
        ...worktreeDryRunMeta(gitInfo),
      } as SubagentResult;
      // Issue #31: capture the final output while the session is still live,
      // then release the ref before the branch's persist — the persisted
      // record is consistent and the live session graph is freed.
      // Issue #179 (D4): lead with the failure reason (the prose may be from an
      // earlier turn).
      scrubBackgroundSurfaces();
      captureAndReleaseSession(sanitizedError);
      // Issue #122: fold any assistant turns the preflight/run did produce —
      // usually none (auth/model rejection) → honest zeros, never a crash.
      recordSessionUsage();
      scrubBackgroundSurfaces();
      agents.set(id, agent);
      persistAgent(agent);
      // Issue #98: mirror the agent-record flip in the session run entry.
      finalizeRunEntry('failed', sanitizedError, { stopReason: 'error' });
      transcript.completeTranscript(id, 'failed');
      eventBus.emit(eventBus.createEvent('subagent:failed', id, { error: scrubDlpText(sanitizedError) }));
    } catch (err) {
      // Issue #53: any throw in this handler would escape as an
      // uncaughtException and kill pi. Log and mark the record terminal —
      // never rethrow.
      safeLog(() =>
        log.error(`spawnBackgroundSession: completion handler failed for ${id}`, {
          error: thrownMessage(err),
        }),
      );
      markTerminalBestEffort('failed');
    }
  };

  // THE ATTACH: both settle handlers are on our own promise before the session
  // is asked to start. The #450 window snapshot pin covers this statement.
  settled.then(onSettled).catch(onSettleFault);

  // ---- REGIME 1: pre-start ------------------------------------------------
  // The one statement in this regime is the prompt CALL. A synchronous throw
  // from it is proof that the prompt was never issued ONLY under three
  // preconditions, and all three hold at this site TODAY (issue #450 D2.1):
  //
  //   (a) the callee is the SDK's own `async` method — `AgentSession.prompt`
  //       (node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1704,
  //       typed `prompt(text): Promise<void>` in agent-session.d.ts:573). An
  //       `async` function cannot throw to its caller: such a throw happened
  //       BEFORE entry.
  //   (b) it is reached by a PLAIN property read on the session object — no
  //       getter, no Proxy. A getter can start the real method and THEN throw,
  //       so the caller sees a synchronous throw while the session is already
  //       running (spec E24: `syncThrow=yes`, `live=true`). That shape VOIDS
  //       the proof and must be handled as a post-start fault.
  //   (c) the argument is evaluated without side effects (`wrapTask` is one
  //       `String.replace`, src/prompt.ts:67).
  //
  // If a future edit wraps `session.prompt` — a retry wrapper, a decorator, an
  // injected session double that starts work — then (a)/(b) no longer hold,
  // this regime's premise is GONE, and `failPreStart`'s directory prune plus
  // branch release would hit a LIVE session. Re-derive D2.1 before keeping it.
  try {
    runPromise = session.prompt(wrapTask(params.task));
  } catch (err) {
    // Issue #98 (review F1): a synchronous prompt() throw never reaches the
    // settle handlers — finalize the run entry so no zombie 'running' entry
    // survives (findSpawnRunById would otherwise resolve and retry a run that
    // never started). #447: the same cleanup also clears the deadline armed
    // above and retires the registry entry.
    const reason = thrownMessage(err);                          // D5: total
    failPreStart(sanitizeErrorMessage(reason, effectiveCwd));    // D5: contained, never throws
    throw err;                                                  // D6: deferred NOT settled
  }

  // ---- REGIME 2: post-start -----------------------------------------------
  // The prompt has been issued, so NOTHING in here may declare "never issued":
  // `failPreStart` / `markSpawnFailedBeforePrompt` would prune a LIVE session's
  // directory and release its branch lock while the session may still be
  // writing (strictly worse than the fault it reports). No `failPreStart`, no
  // deadline clear, no second bound —
  // the deadline armed above stays the monitor of last resort (ADR 0023
  // decision 1: ONE owner), and the spawn still resolves with a `running`
  // agent (#439 boundary: a post-start routing fault must not reject the spawn).
  //
  // WHY the intrinsic and not `runPromise.then(...)`: `PerformPromiseThen`
  // performs `SpeciesConstructor(promise)`, which READS `constructor` and then
  // `constructor[Symbol.species]` — and how it does that depends on the value; a
  // Proxy's `then` trap or a throwing `then` accessor is reached by the `.then`
  // METHOD READ, not by the intrinsic. Routing through `Promise.prototype.then`
  // therefore never touches the value's own `then`, which is what makes the
  // SUPPORTED value's attach byte-equivalent to `runPromise.then(...)` while a
  // malformed return is REFUSED here and logged instead of starting work.
  //
  // NOT `await`, and NOT `Promise.resolve(...)`: both were measured and both
  // destroy the contract below — `await` (and `Promise.resolve`) treats a
  // NON-thenable as a resolution, so `{}` would run the success body and record
  // a live run as `completed`, and the routing fault would go unlogged. See the
  // spec's Q2 rows A1 and R3.
  //
  // Issue #450 (D2.3/D3/Acceptance 8 — THE CONTRACT; the same words in all three places):
  //
  //   SUPPORTED — an ordinary native `Promise<void>` of this realm whose `constructor`
  //   and `Symbol.species` reads both complete without a throw and resolve to the
  //   intrinsic `Promise`: the routing attaches and no later rejection can be stranded.
  //
  //   UNSUPPORTED — every other value, NO GUARANTEE; measured, it splits three ways:
  //   · REFUSED, NOTHING STRANDED: a non-thenable or a custom thenable — thrown here,
  //     logged, the run is left to the deadline.
  //   · REFUSED, REJECTION UNOWNED: a Proxy over a promise, or a native promise whose
  //     `constructor` or `Symbol.species` read throws — thrown here, logged, and the
  //     value's later rejection has no handler, so the host exits 1 (default and strict).
  //   · ACCEPTED, NOT RELIED ON: a same-realm subclass and a cross-realm promise route
  //     and deliver (exit 0). `await` would also own the species-throwing case, but it
  //     registers a non-promise return as a success (spec E50), so it is not the routing.
  try {
    void Promise.prototype.then.call(runPromise, resolveSettled, rejectSettled);   // D2.3
  } catch (err) {
    // A SENSOR, not a new fault: the run already started, so this only reports
    // that it is unmonitored. `safeLog` is load-bearing — a throwing console
    // mirror here would reject the spawn (#439) and destroy the boundary above.
    safeLog(() =>                                                // a sensor, not a new fault
      log.error(
        `spawnBackgroundSession: settle routing failed for ${id} — the run is unmonitored; its deadline remains the only bound`,
        { error: thrownMessage(err) },
      ),
    );
  }

  return agent;
  } finally {
    releaseSpawnQueue();
  }
}
