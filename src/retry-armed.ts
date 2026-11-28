// Purpose: The durable "retry armed" marker for the background transport auto-retry (issue #616).
/**
 * Issue #616 (Q3) — the ARMED-RETRY marker.
 *
 * The background transport auto-retry has an unaddressable window: the retry
 * attempt's id is minted inside `spawnBackgroundSession` and its agent record +
 * registry entry only land several statements later. Between the two, nothing
 * durable says the retry exists, so a `stop_subagent` aimed at the dispatch
 * finds a dead attempt 1 and truthfully-but-uselessly reports "stopped" while
 * the retry is being started.
 *
 * This module closes that window with a marker that is an **intent, not a run**:
 *
 *   - it is written by `scheduleTransportRetry` BEFORE the spawn
 *     (`armRetry`), naming the SOURCE run it replaces and the attempt it will
 *     become;
 *   - a stop of that dispatch sets `cancelRequested` (`cancelArmedRetry`);
 *   - the spawn honours it at its pre-prompt gate
 *     (`isRetryCancelRequested` → settle `stopped`, never prompt) and clears it
 *     once the retry is durable (`clearArmedRetry`).
 *
 * WHY NOT A FIELD ON THE EXISTING REGISTRY ENTRY: the retry's entry does not
 * exist yet inside the window — that IS the window. The marker therefore hangs
 * off the one id that does exist, the source run.
 *
 * WHY A SUBDIRECTORY (`.pi/run-registry/armed/`): every run-shaped reader —
 * `listInflightRuns` (and therefore the boot scan), run history, the monitor —
 * enumerates `*.json` files directly in the registry directory. A nested
 * directory is invisible to all of them by construction, which is what keeps an
 * INTENT from rendering as a RUN ROW. (`src/__tests__/stop-subagent-lineage.test.ts`
 * pins that: arming produces no registry entry and no run record.)
 *
 * Writes are atomic (temp + rename) and owner-only (0o600), mirroring the
 * registry's own discipline. Every reader is total: a missing, unreadable or
 * malformed marker reads as "nothing armed" and never throws — the failure mode
 * is the pre-#616 window, not a broken stop.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomicSync } from './atomic-write';
import { registryDir } from './run-registry';
import { assertSafeAgentId } from './sanitize';
import { ensureOwnerOnlyDir } from './store-permissions';

/** The armed retry's cause. Only the automatic transport retry is ever armed. */
export type ArmedRetryCause = 'transport';

/**
 * Issue #616 / review 624 (B1) — the SPAWN-PREFIX BOUND.
 *
 * A marker exists for the window between `armRetry` and the spawn's pre-prompt
 * gate. Reaching that gate costs one dynamic import and a handful of sync
 * filesystem reads (`resolveRetryParams`, the retained-session stat, the
 * acceptance write) — MEASURED WELL UNDER ONE SECOND, with no model call in
 * between. 120 s is therefore ~2 orders of magnitude of slack over the prefix:
 * enough for a loaded machine or a slow filesystem, far too short for a live
 * spawn to still be arriving.
 *
 * Beyond it a marker cannot describe a spawn in flight, so it may be reclaimed
 * EARLY when the source's record is already terminal (the common residue of a
 * process that died between arm and spawn).
 */
export const ARMED_RETRY_SPAWN_BOUND_MS = 120_000;

/**
 * Issue #616 / review 624 (B1) — the HARD STALE BOUND.
 *
 * Nothing clears a marker when the process dies between the arm write and the
 * spawn, and no run-shaped reader enumerates `armed/` (that is what keeps an
 * intent from rendering as a run row), so without an age rule a phantom marker
 * makes every later stop of that dispatch print "Cancelled transport retry …"
 * for a retry that will never exist, and suppress the universal claim forever.
 *
 * 600 s is ~3 orders of magnitude over the measured spawn prefix (see
 * `ARMED_RETRY_SPAWN_BOUND_MS`), so a marker this old cannot be about a spawn
 * that is still on its way even when the source's record cannot be read to
 * confirm it. A stale marker is RECLAIMED on read, never merely ignored.
 */
export const ARMED_RETRY_STALE_MS = 600_000;

/**
 * How to judge a marker's age. Both fields are optional so the readers stay
 * total and the module stays free of `session-manager` (which imports this one):
 *
 *   - `nowMs` — the clock, so one call and its tests share a single reading.
 *   - `isParentTerminal` — a TOTAL lookup answering true only when the persisted
 *     record for the given id exists AND is terminal. Only consulted in the
 *     band between the spawn bound and the hard stale bound, and never able to
 *     make a marker look FRESHER than it is.
 */
export interface ArmedReadContext {
	nowMs?: number;
	isParentTerminal?: (parentId: string) => boolean;
}

/** One durable "a transport retry is being started for this run" intent. */
export interface ArmedRetry {
	/** The SOURCE run id — the attempt a stop of the dispatch resolves to. */
	parentId: string;
	/** The attempt number the retry will carry (`sourceAttempt + 1`). */
	attempt: number;
	cause: ArmedRetryCause;
	/** ISO stamp of the arm write (diagnostics and ordering). */
	armedAt: string;
	/** Set by a stop that reached the dispatch while the retry was unspawned. */
	cancelRequested?: boolean;
	/** ISO stamp of that cancel. */
	cancelRequestedAt?: string;
}

/** The marker subdirectory, resolved against the CURRENT registry dir per call. */
function armedDir(): string {
	return path.join(registryDir(), 'armed');
}

/** `<registry>/armed/<parentId>.json`, or `null` for an unusable id. */
function armedPath(parentId: string): string | null {
	try {
		assertSafeAgentId(parentId);
	} catch {
		return null;
	}
	return path.join(armedDir(), `${parentId}.json`);
}

function isArmedRetry(value: unknown): value is ArmedRetry {
	if (!value || typeof value !== 'object') return false;
	const v = value as Record<string, unknown>;
	if (typeof v.parentId !== 'string' || v.parentId === '') return false;
	if (typeof v.attempt !== 'number' || !Number.isFinite(v.attempt) || v.attempt < 1) return false;
	if (v.cause !== 'transport') return false;
	if (typeof v.armedAt !== 'string' || v.armedAt === '') return false;
	if (v.cancelRequested !== undefined && typeof v.cancelRequested !== 'boolean') return false;
	if (v.cancelRequestedAt !== undefined && typeof v.cancelRequestedAt !== 'string') return false;
	return true;
}

function writeArmed(retry: ArmedRetry): boolean {
	const file = armedPath(retry.parentId);
	if (!file) return false;
	try {
		ensureOwnerOnlyDir(armedDir());
		writeFileAtomicSync(file, JSON.stringify(retry, null, 2));
		return true;
	} catch {
		// Best-effort by contract: a marker that cannot be written leaves the
		// pre-#616 window, which is strictly better than refusing the retry.
		return false;
	}
}

/** The marker's age in ms, or `null` when its stamp cannot be read. */
function armedAgeMs(retry: ArmedRetry, nowMs: number): number | null {
	const armedAt = Date.parse(retry.armedAt);
	if (!Number.isFinite(armedAt)) return null;
	return nowMs - armedAt;
}

/**
 * Is this marker too old to be an intent about a spawn still on its way?
 *
 * TOTAL and CHEAP: one parse of a stamp already in memory, plus (only inside the
 * narrow band) one record lookup the caller supplies. An unjudgeable stamp (a
 * rolled-back clock, a corrupt `armedAt`) is NOT stale — the conservative side is
 * to honour an intent we cannot date, and the hard bound also stops that from
 * being permanent for every marker whose stamp parses.
 */
function isStaleArmedRetry(retry: ArmedRetry, ctx: ArmedReadContext): boolean {
	const nowMs = ctx.nowMs ?? Date.now();
	const age = armedAgeMs(retry, nowMs);
	if (age === null) return false;
	if (age > ARMED_RETRY_STALE_MS) return true;
	if (age > ARMED_RETRY_SPAWN_BOUND_MS) {
		return ctx.isParentTerminal?.(retry.parentId) === true;
	}
	return false;
}

/** Drop a marker whose intent has expired. Best-effort: a failed unlink leaves it readable. */
function reclaimArmed(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch {
		// ENOENT (already gone) and EACCES (cannot reclaim) both leave a marker that
		// the next read judges stale again — no state is corrupted by failing here.
	}
}

/** Read one marker. Total: absent/unreadable/malformed all read as `null`. */
export function readArmedRetry(parentId: string, ctx: ArmedReadContext = {}): ArmedRetry | null {
	const file = armedPath(parentId);
	if (!file) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
	} catch {
		return null;
	}
	if (!isArmedRetry(parsed)) return null;
	// The id in the FILE must be the id we asked about: a mismatched marker is
	// not this run's intent.
	if (parsed.parentId !== parentId) return null;
	// Review 624 (B1): reclaim on read. A stale marker must not be honoured by
	// ANY reader — the gate, the cancel and the stop report all come through here.
	if (isStaleArmedRetry(parsed, ctx)) {
		reclaimArmed(file);
		return null;
	}
	return parsed;
}

/**
 * Arm `attempt` for `parentId`. Idempotent WITHIN THE SPAWN BOUND: re-arming an
 * already-armed retry refreshes the stamp but PRESERVES a cancel that is already
 * requested (a second arming must not un-cancel a stop that already reached it).
 *
 * BEYOND the spawn bound the previous marker cannot be about this spawn: it
 * outlived an arm whose spawn never reached the gate (the process died), so a
 * cancel on it describes a spawn that is gone. Preserving it would let a phantom
 * kill THIS retry at the gate, so the arm starts fresh instead (review 624, B1).
 */
export function armRetry(input: {
	parentId: string;
	attempt: number;
	armedAt: string;
}): boolean {
	const existing = readArmedRetry(input.parentId);
	const age = existing ? armedAgeMs(existing, Date.now()) : null;
	const inSpawnWindow = age !== null && age <= ARMED_RETRY_SPAWN_BOUND_MS;
	if (existing && existing.attempt === input.attempt && inSpawnWindow) {
		return writeArmed({ ...existing, armedAt: input.armedAt });
	}
	return writeArmed({
		parentId: input.parentId,
		attempt: input.attempt,
		cause: 'transport',
		armedAt: input.armedAt,
	});
}

/**
 * What a stop's cancel attempt did. Three outcomes, not two, because the caller
 * must distinguish "the retry has not spawned yet" (`cancelled`) from "the
 * marker was already gone because the retry became durable" (`gone` — worth ONE
 * lineage re-read, since the retry is now a normal record) from "the marker is
 * there and could not be written" (`failed` — the retry may still prompt, which
 * is an error the caller must report).
 */
export type CancelOutcome = 'cancelled' | 'gone' | 'failed';

/** Request the cancel on an armed retry. Never throws. */
export function cancelArmedRetry(
	parentId: string,
	attempt: number,
	ctx: ArmedReadContext = {},
): CancelOutcome {
	// Reclaim-on-read applies here too (B1): a stale marker is `gone` for every
	// attempt, and is unlinked rather than left to mislead the next reader.
	const existing = readArmedRetry(parentId, ctx);
	// A marker for a DIFFERENT attempt is not this retry's intent: treat it as
	// gone for this attempt (the gate compares attempts too, so no cancel leaks).
	if (!existing || existing.attempt !== attempt) return 'gone';
	const cancelled: ArmedRetry = {
		...existing,
		cancelRequested: true,
		cancelRequestedAt: new Date().toISOString(),
	};
	return writeArmed(cancelled) ? 'cancelled' : 'failed';
}

/**
 * The PRE-PROMPT gate (issue #616's Q3 seam): has a stop cancelled the retry
 * that is about to prompt? Total — an unreadable marker answers `false`, which
 * degrades to the pre-#616 behaviour rather than blocking a legitimate retry.
 */
export function isRetryCancelRequested(parentId: string, attempt: number): boolean {
	const armed = readArmedRetry(parentId);
	return !!armed && armed.attempt === attempt && armed.cancelRequested === true;
}

/** Drop the marker for `parentId` when it names `attempt`. True when none is left. */
export function clearArmedRetry(parentId: string, attempt?: number): boolean {
	const file = armedPath(parentId);
	if (!file) return true;
	const existing = readArmedRetry(parentId);
	if (existing && attempt !== undefined && existing.attempt !== attempt) return false;
	try {
		fs.unlinkSync(file);
		return true;
	} catch (err) {
		// Only ENOENT proves the desired end state (the same rule
		// `clearInflightRun` follows).
		return (err as NodeJS.ErrnoException).code === 'ENOENT';
	}
}

/**
 * Issue #616 / review 624 (B1) — the BOOT SWEEP.
 *
 * Nothing outside a marker's own lifecycle clears it, so a process death between
 * the arm write and the spawn leaves a file that every later stop of that
 * dispatch would read as an armed retry. The readers already reclaim what they
 * touch; this reclaims what no reader will touch for a while, so a stale intent
 * does not sit on disk until the dispatch is stopped again.
 *
 * Cheap by construction: one `readdir` of a directory that holds at most one
 * marker per in-flight retry, and the same total read every other caller uses.
 * The caller may supply `isParentTerminal` (the spawn-prefix accelerator);
 * without it the hard stale bound alone decides, so boot needs no store handle.
 */
export function sweepStaleArmedRetries(ctx: ArmedReadContext = {}): {
	scanned: number;
	reclaimed: number;
} {
	let files: string[];
	try {
		files = fs.readdirSync(armedDir());
	} catch {
		return { scanned: 0, reclaimed: 0 };
	}
	let scanned = 0;
	let reclaimed = 0;
	for (const file of files) {
		if (!file.endsWith('.json')) continue;
		const parentId = file.slice(0, -'.json'.length);
		scanned += 1;
		if (readArmedRetry(parentId, ctx) === null && !fs.existsSync(path.join(armedDir(), file))) {
			reclaimed += 1;
		}
	}
	return { scanned, reclaimed };
}
