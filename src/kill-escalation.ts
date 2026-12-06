// Purpose: The one SIGTERM → grace → SIGKILL escalation shared by foreground reap, abort/timeout, and boot recovery.
/**
 * Process kill escalation (Option B U1, review items B4 + B7).
 *
 * The SIGTERM → grace → SIGKILL sequence was duplicated four times with
 * inconsistent wait semantics. This module owns the ONE sequence; each site
 * supplies its own targets and death check:
 *
 *   - `runner.ts` `reapActiveChildren` — every tracked foreground child at once
 *   - `runner.ts` abort handler          — one child
 *   - `runner.ts` timeout handler        — one child
 *   - `recovery.ts` `reapPids`           — every marker-verified orphan at once
 *
 * Order is terminate → wait → force-kill. With `pollMs` set the wait ends as
 * soon as every target verifies dead (B4: the shutdown reap no longer blocks
 * the full 5 s when children exit promptly), bounded by `graceMs`; without it
 * the helper waits the full grace once (the boot scan's wait-once shape).
 *
 * `verifyDeath` is supplied per site but must always answer "is the process
 * REALLY dead" — for a child, `exitCode`/`signalCode`; for a pid, `kill -0`
 * liveness. It must never be a "a signal was delivered" check: `child.killed`
 * flips when SIGTERM is SENT, so gating SIGKILL on it skips escalation for a
 * SIGTERM-ignoring child (issue #303). What is shared is the
 * terminate-then-escalate order and the no-throw-on-vanished discipline.
 *
 * #299 Option B adds two target shapes and one sequence addition:
 *   - `groupTarget` signals the process GROUP best-effort AND the pid directly
 *     (D2/D3) — the group catches env-scrubbed descendants the marker cannot;
 *     the direct signal is never replaced (a `#322` non-detached child has no
 *     group of its own, so `-pid` is ESRCH while the direct signal still lands).
 *   - `processTarget` picks the group shape when a `killGroup` primitive is
 *     supplied (POSIX; D4), else the direct-only `pidTarget` (Windows; D6).
 *   - after the grace window `escalateKill` calls an optional `forceKillGroup`
 *     UNCONDITIONALLY (D5), so a TERM-stubborn member survives neither the
 *     leader exiting early nor the leader-based survivor check.
 *
 * #299 REVIEW FIX (review round on `62e2537`) closes the two majors:
 *   - Major 1 (pid reuse): a marker pid verified by a `/proc` scan at SCAN time
 *     may exit and be reused before the signal. `SignalGuard` re-reads the live
 *     marker IMMEDIATELY before every marker-derived signal; a pid that is alive
 *     but no longer carries the marker (the reuse case) is never signaled, group
 *     or direct. The residual read→`kill` window is documented on the guard.
 *   - Major 2 (grace bypassed): a group target's `verifyDeath` is now LEADER DEAD
 *     **AND** GROUP EMPTY (`groupHasMembers`), so a dead leader no longer reads
 *     as "all dead" and the escalation honours the grace window for a member's
 *     cleanup. The unconditional `forceKillGroup` still ends a TERM-stubborn
 *     member, but only after the grace window. `verifyProcessAlive` keeps the
 *     direct `forceKill` (and the survivor report) honest for a group target
 *     whose leader already exited, so the final group SIGKILL stays the sole
 *     mechanism for that case (the D5 tripwire).
 *
 * #299 RE-REVIEW FIX A.1 closes one more major on `0fa2fc2`:
 *   - A reaped pid must classify as GONE in `pidGone` (positive `kill(pid,0)`
 *     sample + `/proc/<pid>/stat` ENOENT **or** ESRCH — see src/proc.ts), so our
 *     own reaped leader is not mistaken for a live FOREIGN pid and refused its
 *     group kill. Both vanished codes are absence-of-process evidence; any other
 *     read failure stays ambiguous.
 *   - Honest reporting: a REFUSED final group SIGKILL over a group that still
 *     has live members is counted as a survivor (`refusedForceKillGroup`), so a
 *     guard decision can never yield a clean `survivors=[]` over a live group we
 *     targeted. The skip log is unchanged.
 *
 * #299 FIX A.2 closes one more major on `ae6d313`:
 *   - Group membership is THREE-state (`true` / positively-empty `false` /
 *     `unknown` = `undefined`). A partial or unavailable inspection must never
 *     read as empty: `groupTarget.verifyDeath` treats `unknown` as NOT dead (no
 *     early-exit; the unconditional final group SIGKILL still fires) and
 *     `refusedForceKillGroup` treats `unknown` as a survivor (fail-safe
 *     reporting). Only a POSITIVELY empty group may report clean.
 */

/** A process handle the escalation helper can signal and liveness-check. */
export interface EscalationTarget {
	/** Send SIGTERM; may throw when the target is already gone. */
	terminate(): void;
	/** Send SIGKILL; may throw when the target is already gone. */
	forceKill(): void;
	/** True when the target is confirmed dead (group-empty for a group target). */
	verifyDeath(): boolean;
	/**
	 * #299 review Major 2: true when the DIRECT process the target names is still
	 * alive. A group target's `verifyDeath` is group-empty (a dead leader with a
	 * live member is NOT dead), but `forceKill` signals the leader directly; the
	 * escalation consults this so it never force-kills an already-exited leader.
	 * Such a group is ended by the unconditional `forceKillGroup` instead, which
	 * keeps D5's tripwire honest. Absent = treat as alive (direct-only targets).
	 */
	verifyProcessAlive?(): boolean;
	/**
	 * #299 Option B D5: optional UNCONDITIONAL final group SIGKILL, called for
	 * every target after the grace window even when `verifyDeath()` reports the
	 * leader dead. A group target's `verifyDeath` is group-empty, so a
	 * TERM-stubborn member whose group leader already exited would otherwise never
	 * be force-killed. Must tolerate ESRCH (a vanished/empty group is the desired
	 * end state). Absent on direct-only pid targets.
	 */
	forceKillGroup?(): void;
	/**
	 * #299 re-review A.1: true when the FINAL group SIGKILL above was REFUSED by
	 * the signal guard AND the targeted group still has live members — i.e. the
	 * escalation deliberately left a live group it could not verify as ours.
	 * `escalateKill` counts such a target as a survivor, so a refused group kill
	 * can never be reported as a clean `survivors=[]`. Absent on direct-only
	 * targets (no group to leave behind).
	 */
	refusedForceKillGroup?(): boolean;
}

/**
 * True when the platform offers POSIX process groups: `detached: true` makes a
 * child a session/group leader and `kill(-pgid)` signals the whole group.
 * Windows has neither, so every group path falls back to direct signals (D6).
 *
 * `__setProcessGroupKillSupportedForTest` is the injectable seam that lets a
 * test prove the Windows fallback without running on Windows.
 */
let processGroupKillOverride: boolean | undefined;

export function supportsProcessGroupKill(): boolean {
	if (processGroupKillOverride !== undefined) return processGroupKillOverride;
	return process.platform !== "win32";
}

/**
 * TEST-ONLY: force the process-group capability answer (undefined restores real
 * platform detection), mirroring `__setProcAvailableForTest` in `src/proc.ts`.
 */
export function __setProcessGroupKillSupportedForTest(value: boolean | undefined): void {
	processGroupKillOverride = value;
}

/**
 * #299 review Major 1 — signal-time identity guard for MARKER-DERIVED targets.
 *
 * A marker pid comes from a `/proc` scan at SCAN time; between that scan and the
 * signal the pid may exit and be reused by an unrelated process. Every signal
 * derived from a marker pid must therefore be preceded by an immediate
 * re-verification that the pid is still OURS. `isOwn(pid)` performs that read
 * (the LIVE `/proc/<pid>/environ` marker) and is consulted at each dispatch:
 *
 *   - direct pid signal — allowed only when `isOwn(pid)` is true;
 *   - group signal — allowed when `isOwn(pid)` is true OR the pid is confirmed
 *     GONE (`!pidAlive(pid)`). The gone case keeps D5's group SIGKILL for a
 *     TERM-stubborn member working after the leader exits, and it PREMISES that
 *     the pgid still names OUR group — which the reuse check cannot prove: a pid
 *     reused by a FOREIGN process and then reaped can leave its number naming
 *     that foreign group, and a same-uid group signal is not `EPERM`ed by the
 *     kernel (the boundary is uid, not the marker — see `groupTarget`). An ALIVE
 *     pid that no longer carries the marker IS the review's reused-pid case:
 *     EVERY signal is skipped, never unverified.
 *
 * `onSkip` records a refused signal. A skipped signal is never retried
 * unverified.
 *
 * `isGone(pid)` separates a REUSED pid from a merely GONE one: a zombie (not yet
 * reaped) and a reaped pid are both "gone", while an alive process that no
 * longer carries the marker is the reuse case. The group signal is skipped ONLY
 * for the alive-foreign case — a gone/zombie leader's pgid must still be signaled
 * so its surviving members (D5) are reached.
 *
 * RESIDUAL (documented at the call sites too): the re-check narrows the reuse
 * window to the read→`kill` syscall boundary — the same exposure the direct
 * signals have carried since Option A. It is narrowed, not eliminated.
 */
export interface SignalGuard {
	/** True when `pid` still carries OUR marker at this instant. */
	isOwn(pid: number): boolean;
	/** True when `pid` is gone: reaped OR a not-yet-reaped zombie. */
	isGone(pid: number): boolean;
	/** Called when a signal is refused (verification failed). */
	onSkip?(pid: number, signal: NodeJS.Signals, phase: SignalPhase): void;
}

/** Which dispatch attempt a guard check precedes (for skip logging). */
export type SignalPhase = "terminate" | "forceKill" | "forceKillGroup";

/**
 * The DIRECT-signal guard dispatch shared by `pidTarget` and `groupTarget`: the
 * signal runs only while `pid` still carries OUR marker, otherwise the refusal
 * is recorded and the signal is skipped (Major 1). `groupTarget` keeps a
 * separate dispatch for the GROUP signal, which additionally honours a
 * confirmed-gone leader and remembers a refused final group SIGKILL.
 */
function dispatchIfOwned(
	pid: number,
	guard: SignalGuard | undefined,
	signal: NodeJS.Signals,
	phase: SignalPhase,
	run: () => void,
): void {
	if (guard && !guard.isOwn(pid)) {
		guard.onSkip?.(pid, signal, phase);
		return;
	}
	run();
}

/**
 * Build the `EscalationTarget` for ONE pid from injected kill/liveness
 * primitives. Shared by the boot-scan reap (`reapPids`) and the marker sweeps
 * (`reapActiveChildren`, the run-exit sweep) so the pid-target shape —
 * SIGTERM, SIGKILL, `verifyDeath` = pid-not-alive — cannot drift between sites.
 *
 * `guard` (optional) re-verifies a marker-derived pid at signal time (Major 1);
 * an absent guard leaves the historical unconditional direct target.
 */
export function pidTarget(
	pid: number,
	kill: (pid: number, signal: NodeJS.Signals) => void,
	pidAlive: (pid: number) => boolean,
	guard?: SignalGuard,
): EscalationTarget {
	return {
		terminate: () => dispatchIfOwned(pid, guard, "SIGTERM", "terminate", () => kill(pid, "SIGTERM")),
		forceKill: () => dispatchIfOwned(pid, guard, "SIGKILL", "forceKill", () => kill(pid, "SIGKILL")),
		verifyDeath: () => {
			if (guard) return guard.isGone(pid) || !guard.isOwn(pid);
			return !pidAlive(pid);
		},
	};
}

/** Best-effort group signal: a vanished/empty group (ESRCH) is success. */
function bestEffortGroupKill(
	killGroup: (pgid: number, signal: NodeJS.Signals) => void,
	pgid: number,
	signal: NodeJS.Signals,
): void {
	try {
		killGroup(pgid, signal);
	} catch {
		// Best-effort per D2/D3: the group may not exist (a non-detached target,
		// or a leader that already exited). The direct signal is never skipped.
	}
}

/**
 * #299 Option B D2/D3: build a GROUP-reaching target for one pid — signal the
 * process group (`kill(-pid)`) best-effort AND the pid directly. The direct
 * signal is never replaced: a `#322` test-seam child may not be a group leader,
 * so `-pid` names no group (ESRCH) while the direct signal still lands.
 *
 * #299 review Major 2: `verifyDeath` is LEADER DEAD **AND** GROUP EMPTY — a
 * leader exiting does not empty the group, so the escalation waits out the grace
 * for a member's cleanup. `groupHasMembers` is the injected /proc reader; when
 * absent (no /proc platform) it degrades to leader liveness (documented
 * boundary). #299 fix A.2 makes that reader THREE-state: `undefined` (inspection
 * unavailable or partial) is UNKNOWN and must never read as empty, so
 * `verifyDeath` reports NOT dead until a COMPLETED inspection proves emptiness.
 * `verifyProcessAlive` exposes the DIRECT leader liveness so `forceKill` is never
 * sent to an already-exited leader — the unconditional `forceKillGroup` below
 * remains the sole end for a stubborn GROUP member after the leader is gone
 * (D5).
 *
 * `guard` (optional) re-verifies a marker-derived pid at signal time (Major 1).
 *
 * BOUNDARY (pre-existing, NOT widened by #644): `isGone` licenses the group
 * signal when the pid is gone, which assumes the pgid still names OUR group. A
 * pid reused by a FOREIGN process and then reaped can leave its number naming
 * that foreign group — and a same-uid group is not `EPERM`ed by the kernel, so
 * `kill(-pgid)` lands on it. The marker constrains the pid, not the pgid; the
 * real boundary here is uid, not the reuse check. This is identical on the
 * pre-existing `ENOENT` path — #644 only adds a second vanished errno to the
 * same classification, so it does not widen the exposure.
 */
export function groupTarget(
	pid: number,
	kill: (pid: number, signal: NodeJS.Signals) => void,
	killGroup: (pgid: number, signal: NodeJS.Signals) => void,
	pidAlive: (pid: number) => boolean,
	groupHasMembers?: (pgid: number) => boolean | undefined,
	guard?: SignalGuard,
): EscalationTarget {
	// A group signal is skipped ONLY for a live pid that is no longer ours (the
	// reused-pid case). A gone/zombie leader's group signal must still land (D5):
	// those members are exactly the ones we need to reach. The pgid is trusted to
	// name OUR group; a reused-then-reaped pid number naming a same-uid FOREIGN
	// group is the known residual documented in BOUNDARY above.
	// #299 re-review A.1: remember a REFUSED final group SIGKILL so the escalation
	// can report the still-live group it could not end (never a clean report).
	let finalGroupRefused = false;
	const dispatchGroup = (signal: NodeJS.Signals, phase: SignalPhase, run: () => void): void => {
		if (guard && !guard.isOwn(pid) && !guard.isGone(pid)) {
			guard.onSkip?.(pid, signal, phase);
			if (phase === "forceKillGroup") finalGroupRefused = true;
			return;
		}
		run();
	};
	return {
		terminate: () => {
			dispatchGroup("SIGTERM", "terminate", () => bestEffortGroupKill(killGroup, pid, "SIGTERM"));
			dispatchIfOwned(pid, guard, "SIGTERM", "terminate", () => kill(pid, "SIGTERM"));
		},
		forceKill: () => {
			dispatchGroup("SIGKILL", "forceKill", () => bestEffortGroupKill(killGroup, pid, "SIGKILL"));
			dispatchIfOwned(pid, guard, "SIGKILL", "forceKill", () => kill(pid, "SIGKILL"));
		},
		verifyProcessAlive: () => (guard ? !guard.isGone(pid) && guard.isOwn(pid) : pidAlive(pid)),
		verifyDeath: () => {
			// A live member keeps the group (and so the target) alive even after the
			// leader is gone — including a not-yet-reaped ZOMBIE leader, which
			// `pidAlive` still reports as alive (Major 2).
			//
			// #299 fix A.2: membership is THREE-state. `true` (live members) and
			// `undefined` (inspection unavailable or partial — UNKNOWN) both mean the
			// group is NOT confirmed empty, so the target is NOT dead and the escalation
			// honours the full grace window. Only `false` (a COMPLETED inspection found
			// no live member) lets the leader-liveness check decide. An ABSENT reader (no
			// /proc platform) keeps the documented leader-only fallback.
			if (groupHasMembers && groupHasMembers(pid) !== false) return false;
			if (guard) return guard.isGone(pid) || !guard.isOwn(pid);
			return !pidAlive(pid); // no guard: leader-only fallback
		},
		forceKillGroup: () => {
			dispatchGroup("SIGKILL", "forceKillGroup", () => bestEffortGroupKill(killGroup, pid, "SIGKILL"));
		},
		// #299 re-review A.1: a refused final group SIGKILL over a group that still
		// has live members is a real survivor — the escalation left a live group it
		// could not verify as ours.
		//
		// #299 fix A.2: only a POSITIVELY empty group (`false`) may report clean.
		// `undefined` (unknown inspection) and an ABSENT reader both mean emptiness
		// could not be established, so the fail-safe is to count a survivor.
		//
		// #644 residual (deliberate, decision Q3): this one boolean therefore CONFLATES
		// "the group has live members we could not signal" with "the group's state could
		// not be established" (an ambiguous read — `undefined`). Both are reported as one
		// bare pid. That is deliberate: no consumer branches on the distinction and the
		// operator's action is the same (inspect the pid), so making it visible is its own
		// unit rather than a field added here.
		refusedForceKillGroup: () =>
			finalGroupRefused && (groupHasMembers ? groupHasMembers(pid) !== false : true),
	};
}

/**
 * Choose the group-reaching target when a group primitive is available (POSIX;
 * D4), else the direct-only `pidTarget` (Windows fallback; D6). The presence of
 * `killGroup` IS the capability gate — callers pass it only where supported.
 */
export function processTarget(
	pid: number,
	kill: (pid: number, signal: NodeJS.Signals) => void,
	pidAlive: (pid: number) => boolean,
	killGroup?: (pgid: number, signal: NodeJS.Signals) => void,
	groupHasMembers?: (pgid: number) => boolean | undefined,
	guard?: SignalGuard,
): EscalationTarget {
	return killGroup
		? groupTarget(pid, kill, killGroup, pidAlive, groupHasMembers, guard)
		: pidTarget(pid, kill, pidAlive, guard);
}

/**
 * #455: the default post-SIGKILL confirmation window. SIGKILL delivery is
 * ASYNCHRONOUS — sampling death in the same pass that signalled reads `R`
 * (signal pending) or `Z` (awaiting reap) and calls a dying process a survivor.
 * 100 ms is a bounded confirmation window, not a wait for a kill to work.
 */
const DEFAULT_DRAIN_MS = 100;

/** #455: drain poll interval when the caller set no `pollMs`. */
const DEFAULT_DRAIN_POLL_MS = 10;

export interface EscalationOptions {
	/** Grace window between SIGTERM and SIGKILL (ms). */
	graceMs: number;
	/** Sleep between SIGTERM and the liveness re-check (injectable). */
	sleep(ms: number): Promise<void>;
	/**
	 * Poll interval for the early-exit wait (B4). When > 0 the helper returns as
	 * soon as every target verifies dead, bounded by `graceMs`; when omitted the
	 * helper waits the full `graceMs` once. Also used as the #455 drain interval.
	 */
	pollMs?: number;
	/** Injectable clock for the deadline (defaults to Date.now). */
	now?(): number;
	/**
	 * #455: bounded post-SIGKILL confirmation window (ms) — how long the helper
	 * re-samples `verifyDeath()` for the targets it just force-killed before it
	 * classifies survivors. Defaults to {@link DEFAULT_DRAIN_MS}; `0` (any
	 * non-positive value) disables it and restores the legacy single-sample
	 * classification (the documented escape). Ignored when no `forceKill` was issued: a target that died during
	 * the grace window has no signal in flight to confirm.
	 */
	drainMs?: number;
}

/**
 * #455 phase B: re-sample `verifyDeath()` for the targets that were force-killed
 * until every one confirms dead or the drain deadline passes. SIGKILL delivery
 * and reaping are asynchronous, so the classification below must not be decided
 * by the sample taken in the same instant as the signal.
 *
 * Bounded by `now() + drainMs` (never "poll until dead") and cheap when nothing
 * is in flight: zero force-killed targets ⇒ no sleep, no clock read.
 */
async function drainForceKilled(
	forceKilled: EscalationTarget[],
	options: EscalationOptions,
): Promise<void> {
	const drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
	if (forceKilled.length === 0 || drainMs <= 0) return;
	const pollMs = options.pollMs && options.pollMs > 0 ? options.pollMs : DEFAULT_DRAIN_POLL_MS;
	const now = options.now ?? Date.now;
	const deadline = now() + drainMs;
	// TWO bounds, deliberately. The clock bound is the contract ("100 ms"); the
	// iteration bound is what keeps a sleep that does not actually advance time
	// (a no-op injected sleep) from turning the drain into a hot spin — measured
	// at 61k samples inside one 100 ms window before this bound existed.
	const maxPolls = Math.max(1, Math.ceil(drainMs / pollMs));
	for (let poll = 0; poll < maxPolls; poll++) {
		if (forceKilled.every((target) => target.verifyDeath())) return;
		const remaining = deadline - now();
		if (remaining <= 0) return;
		await options.sleep(Math.min(pollMs, remaining));
	}
}

/**
 * Escalate every target together: SIGTERM all, wait (at most) one grace window,
 * then SIGKILL every target that still verifies alive (direct), then the
 * unconditional final group SIGKILL, then report survivors. Never throws on a
 * target that vanished mid-sequence.
 *
 * #299 review Major 2: the wait uses `verifyDeath`, which for a group target is
 * LEADER DEAD **AND** GROUP EMPTY, so a leader that dies promptly no longer
 * short-circuits the grace window for a member still doing cleanup. The direct
 * `forceKill` (and the survivor report) consult `verifyProcessAlive` so a group
 * whose leader already exited is not direct-signaled — its surviving member is
 * ended by the unconditional `forceKillGroup` below (the D5 mechanism).
 *
 * #299 re-review A.1: after the unconditional group SIGKILL loop, any target
 * whose final group signal was REFUSED while its group still had live members is
 * appended to the survivors (`refusedForceKillGroup`), so a refined guard
 * decision can never report a clean result over a live group we targeted.
 *
 * #455: the SIGKILL pass is three phases — (A) dispatch `forceKill` to every
 * target still verifying alive, (B) a BOUNDED post-SIGKILL drain of
 * `verifyDeath` for exactly those targets, (C) classify survivors. Phases A and
 * C were one pass before, which decided the survivor list from a sample taken
 * in the same instant as the signal: SIGKILL is asynchronous, so a dying process
 * (state `R`, or `Z` awaiting reap) read as a survivor every time. The refused
 * group rule and the unconditional final group SIGKILL stay AFTER phase C — a
 * refusal is a decision, not a timing window.
 */
export async function escalateKill(
	targets: EscalationTarget[],
	options: EscalationOptions,
): Promise<EscalationTarget[]> {
	for (const target of targets) {
		try {
			target.terminate();
		} catch {
			// Already gone — the desired end state.
		}
	}

	if (targets.length > 0) {
		const pollMs = options.pollMs ?? 0;
		if (pollMs > 0) {
			const now = options.now ?? Date.now;
			const deadline = now() + options.graceMs;
			// #455 review: the SAME two-bound rule as the drain below — a sleep that
			// does not advance an injected clock must not turn this into a hot spin.
			// With a real clock the iteration cap is exactly the number of polls the
			// window can hold, so it never truncates a legitimate wait.
			const maxPolls = Math.max(1, Math.ceil(options.graceMs / pollMs));
			for (let poll = 0; poll < maxPolls; poll++) {
				if (now() >= deadline || targets.every((target) => target.verifyDeath())) break;
				const remaining = Math.max(deadline - now(), 1);
				await options.sleep(Math.min(pollMs, remaining));
			}
		} else {
			await options.sleep(options.graceMs);
		}
	}

	// Phase A — force-kill pass. Only force-kill the DIRECT process while it is
	// still alive; a group whose leader already exited is ended by the
	// unconditional group SIGKILL below.
	const forceKilled: EscalationTarget[] = [];
	for (const target of targets) {
		if (target.verifyDeath()) continue;
		if (target.verifyProcessAlive?.() ?? true) {
			try {
				target.forceKill();
				forceKilled.push(target);
			} catch {
				// Exited between the liveness check and the signal: nothing in flight.
			}
		}
	}

	// Phase B — bounded drain (#455): let the SIGKILLs that were just dispatched
	// land and be reaped before anything is classified as a survivor.
	await drainForceKilled(forceKilled, options);

	// Phase C — classify. A survivor is a target that is still not dead AND still
	// process-alive, exactly as before — only now the sample is not taken in the
	// same instant as the signal.
	const survivors: EscalationTarget[] = [];
	for (const target of targets) {
		if (target.verifyDeath()) continue;
		if (target.verifyProcessAlive?.() ?? true) survivors.push(target);
	}

	// D5 (option b): the final GROUP SIGKILL is UNCONDITIONAL. `verifyDeath` is
	// group-empty (Major 2), so the escalation may reach here while a group is
	// still non-empty; a TERM-stubborn member whose leader has already exited must
	// still be killed, and this is the only signal that reaches it. Group targets
	// swallow ESRCH; pid targets have no `forceKillGroup` and are untouched.
	for (const target of targets) {
		if (!target.forceKillGroup) continue;
		try {
			target.forceKillGroup();
		} catch {
			// Vanished group — the desired end state.
		}
		// #299 re-review A.1: a REFUSED final group SIGKILL over a still-live group
		// leaves members we targeted alive. Surface that as a survivor so a refined
		// guard decision can never produce a dishonest `survivors=[]`.
		if (target.refusedForceKillGroup?.() && !survivors.includes(target)) {
			survivors.push(target);
		}
	}
	return survivors;
}
