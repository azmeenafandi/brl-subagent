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
 *
 * THE AGE RULE (review 624 r2, B1): **age may reclaim an INTENT, never a
 * CANCEL.** An UNCLAIMED marker past `ARMED_RETRY_STALE_MS` is crash residue and
 * is reclaimed on read (and by the boot sweep); a marker whose
 * `cancelRequested === true` is NEVER stale and is never unlinked by age, in any
 * reader. The stretch between the arm and the pre-prompt gate is NOT bounded —
 * the spawn waits in the process-wide spawn queue, and a `gitMode: 'branch'`
 * retry waits on another run's repository lock, bound only by that run's
 * lifetime — so a cancel can still have its gate coming arbitrarily far away.
 * Reclaiming it on age would silently lose a live stop, which is the failure this
 * issue exists to prevent.
 *
 * THE ACCEPTED RESIDUAL (stated, not papered over): a cancel whose spawn never
 * materialises — the process died after the cancel write, before the gate — stays
 * on disk forever, and every later stop of that dispatch keeps the "not claimed
 * quiescent" disclosure. A permanent false NOT-QUIESCENT is acceptable; a false
 * QUIESCENT is the bug this issue exists for.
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
 * Issue #616 / review 624 (B1) — the RE-ARM BOUND.
 *
 * The ONE thing this bound decides is whether a SECOND arm for the same source
 * may inherit a cancel from the previous one. Inside it, a re-arm PRESERVES the
 * cancel (a second `scheduleTransportRetry` must not un-cancel a stop that
 * already reached the dispatch). Beyond it the previous arm describes a spawn
 * that never made it (the process died between arm and gate), so a cancel on it
 * belongs to a spawn that is gone — preserving it would let a phantom kill the
 * retry this arm is about to start.
 *
 * It is NOT a staleness bound: no reader reclaims a marker on this age, and age
 * never reclaims a cancel at all (see `ARMED_RETRY_STALE_MS`).
 */
export const ARMED_RETRY_SPAWN_BOUND_MS = 120_000;

/**
 * Issue #616 / review 624 (B1) — the UNCLAIMED-MARKER STALE BOUND.
 *
 * Nothing clears a marker when the process dies between the arm write and the
 * spawn, and no run-shaped reader enumerates `armed/` (that is what keeps an
 * intent from rendering as a run row), so without an age rule a phantom marker
 * makes every later stop of that dispatch print "Cancelled transport retry …"
 * for a retry that will never exist, and suppress the universal claim forever.
 *
 * AGE RECLAIMS AN INTENT, NEVER A CANCEL. This bound applies ONLY to a marker
 * with no `cancelRequested` (see the module header). A CANCELLED marker is never
 * stale at any age — in the gate, in the stop's cancel, and in the boot sweep —
 * because its gate can still be an unbounded wait away.
 *
 * THE ACCEPTED RESIDUAL: a cancel whose spawn never materialises stays on disk
 * indefinitely and keeps its dispatch's "not claimed quiescent" disclosure. The
 * safe direction is deliberate: a false not-quiescent is survivable, a false
 * quiescent is not.
 */
export const ARMED_RETRY_STALE_MS = 600_000;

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
function armedAgeMs(retry: ArmedRetry): number | null {
	const armedAt = Date.parse(retry.armedAt);
	if (!Number.isFinite(armedAt)) return null;
	return Date.now() - armedAt;
}

/**
 * Is this marker an unclaimed intent old enough to be crash residue?
 *
 * RULE (1), review 624 r2: a CANCEL is never stale — its spawn's gate can still
 * be waiting behind the spawn queue or another run's repository lock, so an age
 * bound would silently drop a live stop. Only an UNCLAIMED marker is judged, and
 * only by age.
 *
 * TOTAL and CHEAP: one parse of a stamp already in memory. An unjudgeable stamp
 * (a rolled-back clock, a corrupt `armedAt`) is NOT stale — the conservative
 * side is to honour an intent we cannot date (review 624, N-r2-4).
 */
function isStaleArmedRetry(retry: ArmedRetry): boolean {
	if (retry.cancelRequested === true) return false;
	const age = armedAgeMs(retry);
	if (age === null) return false;
	return age > ARMED_RETRY_STALE_MS;
}

/** Unlink a marker file. Best-effort: a failed unlink leaves it readable. */
function reclaimArmed(file: string): boolean {
	try {
		fs.unlinkSync(file);
		return true;
	} catch {
		// ENOENT (already gone) and EACCES (cannot reclaim) both leave a marker that
		// the next read judges stale again — no state is corrupted by failing here.
		return false;
	}
}

/** Read one marker. Total: absent/unreadable/malformed all read as `null`. */
export function readArmedRetry(parentId: string): ArmedRetry | null {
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
	// A cancel is never stale (rule 1), so this can only drop an unclaimed intent.
	if (isStaleArmedRetry(parsed)) {
		reclaimArmed(file);
		return null;
	}
	return parsed;
}

/**
 * Arm `attempt` for `parentId`. Idempotent WITHIN THE RE-ARM BOUND: re-arming an
 * already-armed retry refreshes the stamp but PRESERVES a cancel that is already
 * requested (a second arming must not un-cancel a stop that already reached it).
 *
 * BEYOND the re-arm bound the previous marker cannot be about this spawn: it
 * outlived an arm whose spawn never reached the gate (the process died), so a
 * cancel on it describes a spawn that is gone. Preserving it would let a phantom
 * kill THIS retry at the gate, so the arm starts fresh instead (review 624, B1).
 *
 * An age that CANNOT be judged is IN-WINDOW (review 624, N-r2-4): honour the
 * cancel rather than discard one that every other reader would still honour.
 */
export function armRetry(input: {
	parentId: string;
	attempt: number;
	armedAt: string;
}): boolean {
	const existing = readArmedRetry(input.parentId);
	const age = existing ? armedAgeMs(existing) : null;
	const inSpawnWindow = age === null || age <= ARMED_RETRY_SPAWN_BOUND_MS;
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
export function cancelArmedRetry(parentId: string, attempt: number): CancelOutcome {
	// Reclaim-on-read applies here too (B1): an unclaimed marker past the stale
	// bound is `gone` for every attempt, and is unlinked rather than left to
	// mislead the next reader. A CANCEL is never stale (rule 1).
	const existing = readArmedRetry(parentId);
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
 * Is this file NOT a marker for the name it sits under? Total, and never throws.
 *
 * A file that cannot be parsed, does not have the marker shape, or names a
 * different `parentId` can never be returned by `readArmedRetry(fileParentId)`:
 * the path is derived from the id and the read additionally requires the parsed
 * id to match. An UNREADABLE file (EACCES, a race with the unlink) is NOT orphan
 * evidence — the sweep leaves what it cannot judge to the next boot.
 */
function isOrphanMarkerFile(fileParentId: string, file: string): boolean {
	let text: string;
	try {
		text = fs.readFileSync(file, 'utf-8');
	} catch {
		return false;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return true;
	}
	return !isArmedRetry(parsed) || parsed.parentId !== fileParentId;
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
 *
 * TWO KINDS OF RESIDUE (review 624 r2, N-r2-2):
 *
 *   - a MARKER whose own read judges it stale — reclaimed by the read itself;
 *   - a FILE that is not a marker for the name it sits under (its `parentId`
 *     names another run, or it does not parse into a marker at all). Every
 *     reader is keyed by `parentId` and rejects the mismatch, so nothing can
 *     ever consume it — it is rubbish that would otherwise be re-scanned on
 *     every boot. Unlinking it drops no cancel any reader could honour.
 *
 * RULE (1) IS OBEYED: a well-formed, correctly-named marker with
 * `cancelRequested === true` is never reclaimed here at any age — its gate may
 * still be an unbounded wait away (see the module header).
 */
export function sweepStaleArmedRetries(): {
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
		const full = path.join(armedDir(), file);
		scanned += 1;
		if (isOrphanMarkerFile(parentId, full)) {
			if (reclaimArmed(full)) reclaimed += 1;
			continue;
		}
		if (readArmedRetry(parentId) === null && !fs.existsSync(full)) {
			reclaimed += 1;
		}
	}
	return { scanned, reclaimed };
}
