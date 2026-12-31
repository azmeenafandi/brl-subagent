// Purpose: Session-bound state container with versioned validation and migration for persisted settings.
/**
 * brl-subagent — State Management (F5, F7, F9)
 *
 * Session-bound state container with validation and migration support.
 *
 * F5: Type-safe state restoration — no `as any` casts.
 * F7: Session-bound state — initialized in session_start, cleaned in session_shutdown.
 * F9: State schema validation — validates on load, migrates legacy formats.
 */

import type { Logger } from "./logging";
import type { TranscriptMessage } from "./transcript-tail";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	isGitMode,
	isSandboxMode,
	isSubagentStateShape,
	isSubagentRunShape,
	isInterruptedRun,
	CUSTOM_ENTRY_TYPES,
	MAX_RUN_HISTORY_ENTRIES,
	DEFAULT_MAX_SUBAGENT_DEPTH,
	DEFAULT_SESSION_COST_LIMIT,
	DEFAULT_COMPLETION_NOTIFY,
	COMPLETION_NOTIFY_MODES,
	DEFAULT_RECOVERY,
	RECOVERY_MODES,
	MAX_CONSECUTIVE_FAILURES,
	CIRCUIT_BREAKER_RESET_MS,
	CIRCUIT_DEGRADED_THINKING,
	type SubagentState,
	type SubagentRun,
	type SubagentUsageGroup,
	type LiveSubagent,
	type ThinkingLevel,
	type ApprovalMode,
	type CompletionNotifyMode,
	type RecoveryMode,
	type CircuitBreakerState,
	type Priority,
	type ModeContext,
} from "./types";
import { cleanupRuns } from "./history";
import { drainPendingQueue } from "./concurrency";
import { persistRunRecord, persistSettledRunRecord, type InflightRunKind } from "./run-registry";
import {
	checkRunBudget,
	tightestSessionLimit,
	type BudgetAbortCallback,
	type BudgetBreach,
	type LiveBudgetEntry,
	type LiveBudgetUsage,
} from "./budget";

// ---------------------------------------------------------------------------
// Live-monitor staleness sweep (issue #52 part 2)
// ---------------------------------------------------------------------------

/**
 * How long a finalized live entry stays visible in the monitor map before it
 * is deleted (the poller's "brief reset window" — see finalizeLiveSubagent).
 */
export const FINALIZE_RESET_WINDOW_MS = 3000;

/**
 * Background-progress poller tick interval (src/index.ts, `setInterval(..., 2000)`
 * in the background spawn branch).
 */
const POLLER_TICK_MS = 2000;

/**
 * Liveness boundary for the stale sweep. The poller finalizes a completed
 * agent on its NEXT tick after `completedAt` is set, i.e. within at most one
 * POLLER_TICK_MS. A terminal record that is OLDER than this boundary and
 * still present in the live map therefore proves the poller can no longer be
 * the one to finalize it — it died mid-run — so the sweep may claim the
 * finalize (and its counter adjustment) without racing a live poller.
 */
export const STALE_FINALIZE_GRACE_MS = POLLER_TICK_MS + 1000;

// ---------------------------------------------------------------------------
// Run-entry lookup contract (issue #185)
// ---------------------------------------------------------------------------

/**
 * Terminal-preferring run-entry lookup — the ONE implementation of the
 * preference rule. Recovery's `dedupeRunEntriesById` delegates here, so the
 * boot scan and every display/retry lookup agree by construction.
 *
 * Each run writes a spawn entry (status "running", carrying `originalParams`)
 * FIRST, then its terminal entry (status "done"/"failed", stamped with
 * fullOutput/cost/duration) at settle. A run stopped by the deadline writes ONE
 * MORE terminal entry at the late settle — a payload AMENDMENT of the deadline's
 * classification snapshot (issue #453, ADR 0023 decision 4). Preference, in order:
 *
 *   1. the LAST terminal entry (status !== "running") — with an amendment that
 *      is the amended payload; without one it is the only terminal entry, so
 *      this is unchanged for every pre-#453 run (mutant M5 is `find` here);
 *   2. among non-terminal entries, one carrying the D3 `interruptedAt` mark —
 *      append-only stores keep the original spawn entry forever, so the marked
 *      clone is the authoritative RECOVERED state U3's shared lookup reads;
 *   3. otherwise the first match (the pre-finalize spawn shape).
 *
 * Ordering contract: callers pass a store-ordered list (`getRunEntries` is
 * newest-first with a STABLE sort, so a run's entries stay in append order —
 * spawn, snapshot, amendment). "Last" therefore means "appended last".
 *
 * Returns undefined when no entry matches.
 */
export function resolveTerminalRunEntry(
	entries: SubagentRun[],
	id: string,
): SubagentRun | undefined {
	const matching = entries.filter((r) => r.id === id);
	if (matching.length === 0) return undefined;
	return (
		matching.findLast((r) => r.status !== "running") ??
		matching.find((r) => r.interruptedAt) ??
		matching[0]
	);
}

/**
 * Issue #453 (ADR 0023 decision 4): ONE logical run per id — the projection every
 * raw-entry consumer reads.
 *
 * A run that hits its deadline and settles late has three entries sharing its id
 * (spawn, `failed/timeout` snapshot, payload amendment). Aggregates that take the
 * raw list count it two or three times and sum two full payloads (measured: 3
 * runs / $5 for a $2 snapshot + $3 amendment pair). This yields, per id, the LAST
 * entry in the input's order: the amendment when there is one (so the amended
 * payload — the real cost/tokens/output — is what readers see), the terminal entry
 * for an ordinary run, the spawn entry for a run still in flight.
 *
 * ORDER: the output keeps each id's FIRST-seen position and drops repeats, so a
 * caller's window (`slice(0, n)`) applied AFTER this projects runs, not entries.
 * That is the contract — apply the projection BEFORE any window or cap, or a
 * window can split one run's entries across its edge.
 */
export function projectLogicalRuns(entries: SubagentRun[]): SubagentRun[] {
	const lastById = new Map<string, SubagentRun>();
	const order: string[] = [];
	for (const entry of entries) {
		if (!lastById.has(entry.id)) order.push(entry.id);
		lastById.set(entry.id, entry);
	}
	return order.map((id) => lastById.get(id)!);
}

/**
 * Run-history display projection (issue #259): ONE record per SETTLED run.
 *
 * Each run appends two entries sharing its id — a spawn entry (status
 * "running") first, then the terminal entry at settle — so a raw entry list
 * renders every run twice and the spawn row shows a stale "running" forever.
 * This collapses each id to its terminal-preferred entry via the ONE shared
 * rule (`resolveTerminalRunEntry`). Callers pass the LOGICAL list
 * (`getLogicalRunEntries`) since #453, so an amended run is already one entry. Runs still in flight (spawn entry, no
 * terminal entry yet) are omitted: live state belongs to the monitor. U3 (D1)
 * carves ONE exception — an INTERRUPTED run (running + `interruptedAt`, per
 * `isInterruptedRun`) is surfaced, because the human must see it to recover or
 * abandon it.
 *
 * Ordering is preserved from `entries`; callers pass `getRunEntries` output
 * (newest-first via `cleanupRuns`), which stays the single ordering authority —
 * no re-sort is performed here.
 */
export function collapseRunsForHistory(entries: SubagentRun[]): SubagentRun[] {
	const display: SubagentRun[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		const resolved = resolveTerminalRunEntry(entries, entry.id);
		if (resolved && (resolved.status !== "running" || isInterruptedRun(resolved))) {
			display.push(resolved);
		}
	}
	return display;
}

/**
 * U3 (D3): the retry surface's candidate projection — settled FAILED runs plus
 * unresolved INTERRUPTED runs, one row per id. Built on the SAME
 * terminal-preferred collapse the history list uses, so the two surfaces can
 * never disagree about which record represents a run. The retry offer reuses
 * the existing `retryRunId` machinery (recorded params restored by
 * `resolveRetryParams`), so an interrupted run is recoverable without any new
 * delegate_task parameter.
 */
export function retryableRuns(entries: SubagentRun[]): SubagentRun[] {
	return collapseRunsForHistory(entries).filter(
		(r) => r.status === "failed" || isInterruptedRun(r),
	);
}

// ---------------------------------------------------------------------------
// SessionState — session-bound mutable state
// ---------------------------------------------------------------------------

export class SessionState {
	/** Current configuration */
	config: SubagentState;

	/** Module-level progress counters (now session-bound) */
	activeSubagents = 0;
	completedSubagents = 0;
	failedSubagents = 0;
	unseenSubagents = 0;

	/**
	 * Issue #354: the footer activity ticker — the single interval that animates
	 * the status-line spinner while a run is active. Owned by src/concurrency.ts
	 * (syncProgressTicker / stopProgressTicker), undefined when idle; it lives on
	 * the session so shutdown can clear it and no module-level timer leaks.
	 */
	statusTicker: ReturnType<typeof setInterval> | undefined;

	/**
	 * Issue #354 (F2): the single 3 s linger timer that clears the settled
	 * counters and hands the footer back to the idle config line. Owned by
	 * src/concurrency.ts (syncProgressLinger / clearProgressLinger): armed at
	 * most once per burst of settled runs — edge-triggered on `active === 0`,
	 * never re-armed by repeated renders — and cleared when a new run starts,
	 * when it fires, and on session_shutdown. Lives on the session for the same
	 * reason as `statusTicker`: no timer may outlive the session.
	 */
	statusResetTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Issue #354: epoch ms at which the oldest still-active run started — the
	 * ` · 1m 14s` suffix's anchor. Set when the active count first rises above
	 * zero, cleared when the last run settles.
	 */
	activeSinceMs: number | undefined;

	/** Concurrency queue */
	pendingQueue: Array<{
		run: () => void;
		signal: AbortSignal | undefined;
		ctx: ExtensionContext;
		priority: Priority;
		maxParallel: number;
	}> = [];

	/** Live subagent sessions for the monitor dashboard */
	subagentSessions = new Map<string, LiveSubagent>();

	/**
	 * Issue #737: per-run live in-flight spend, keyed by run ID. One source of
	 * truth for both foreground and background runs; cleared on settlement so a
	 * run is represented exactly once (live entry OR persisted record).
	 */
	liveBudget = new Map<string, LiveBudgetEntry>();

	/** Issue #737: active-run abort callbacks for session-cap broadcast. */
	private budgetAbortCallbacks = new Map<string, BudgetAbortCallback>();

	/**
	 * Issue #133: multi-unit mode breakdown for the status bar — set by
	 * runGraphMode / runChainMode (src/index.ts) while a dispatch is in
	 * flight, composed into the status text by repaintStatus
	 * (src/concurrency.ts), cleared in the mode's finally. Undefined when no
	 * graph/chain dispatch is active.
	 */
	modeContext?: ModeContext;

	/**
	 * Ids whose live entry has been finalized (deferred delete pending).
	 * Makes finalizeLiveSubagent idempotent so the stale sweep and the poller
	 * can race the same id without double-finalizing (issue #52).
	 */
	private _finalizedLiveIds = new Set<string>();

	/**
	 * The pending deferred-delete handle per finalized id (issue #423). Kept so
	 * a RE-registration can cancel it: a retry inside the 3 s window re-claims
	 * the id, and a stale delete would otherwise evict the fresh live row that
	 * the display surfaces just started rendering again.
	 */
	private _finalizeTimers = new Map<string, ReturnType<typeof setTimeout>>();

	/** Loaded built-in presets */
	builtinPresets = new Array<import("./types").SubagentPreset>();

	/** Loaded built-in task templates (companions to the builtin presets) */
	builtinTemplates = new Array<import("./types").TaskTemplate>();

	/** Loaded custom presets from user directories */
	customPresets = new Array<import("./types").SubagentPreset>();

	/**
	 * Migration: session-persisted presets read during restoreFromSession.
	 * These are stored here for src/presets.ts:migrateSessionPresets() to
	 * write to files in a subsequent step, then cleared.
	 */
	_migratedPresets?: import("./types").SubagentPreset[];

	/** Logger instance */
	log: Logger | undefined;

	constructor(log?: Logger) {
		this.log = log;
		this.config = {
			maxThinkingLevel: "off",
			maxParallel: 0,
			maxSubagentDepth: DEFAULT_MAX_SUBAGENT_DEPTH,
			gitMode: "none",
			sandbox: "none",
			approvalMode: "writes",
			completionNotify: DEFAULT_COMPLETION_NOTIFY,
			recovery: DEFAULT_RECOVERY,
			maxHistoryEntries: MAX_RUN_HISTORY_ENTRIES,
			sessionCostLimit: DEFAULT_SESSION_COST_LIMIT,
			perTaskCostEstimate: 0,
			seenRunIds: [],
			presets: [],
			templates: [],
			circuitBreaker: this.defaultCircuitBreaker(),
			slaTrackingEnabled: false,
			slaWindowSize: 50,
		};
	}

	// -------------------------------------------------------------------
	// State persistence
	// -------------------------------------------------------------------

	persistState(pi: ExtensionAPI): void {
		pi.appendEntry(CUSTOM_ENTRY_TYPES.state, {
			model: this.config.model,
			maxThinkingLevel: this.config.maxThinkingLevel,
			maxParallel: this.config.maxParallel,
			maxSubagentDepth: this.config.maxSubagentDepth,
			gitMode: this.config.gitMode,
			sandbox: this.config.sandbox,
			approvalMode: this.config.approvalMode,
			completionNotify: this.config.completionNotify,
			recovery: this.config.recovery,
			maxHistoryEntries: this.config.maxHistoryEntries,
			sessionCostLimit: this.config.sessionCostLimit,
			perTaskCostEstimate: this.config.perTaskCostEstimate,
			seenRunIds: this.config.seenRunIds,
			circuitBreaker: this.config.circuitBreaker,
		slaTrackingEnabled: this.config.slaTrackingEnabled,
		slaWindowSize: this.config.slaWindowSize,
		lastSLAMetrics: this.config.lastSLAMetrics,
		});
	}

	/**
	 * Persist a run record through the ONE choke point (`persistRunRecord`),
	 * which appends the session entry AND mirrors the record into the durable
	 * in-flight registry. `kind` is supplied at dispatch; terminal writes clear
	 * the registry entry.
	 */
	persistRun(pi: ExtensionAPI, run: SubagentRun, kind?: InflightRunKind): void {
		persistRunRecord(pi, run, kind);
	}

	/**
	 * Issue #648 (Q6): the TERMINAL subagent write. `usageGroups` is REQUIRED —
	 * the run's spend rides on the same choke point as its record, so a future
	 * settle site that forgets to pass it is a type error, not a silent
	 * undercount in the footer. Aggregate/structural writes keep `persistRun`.
	 */
	persistSettledRun(
		pi: ExtensionAPI,
		run: SubagentRun,
		usageGroups: readonly SubagentUsageGroup[],
	): void {
		persistSettledRunRecord(pi, run, usageGroups);
	}

	// -------------------------------------------------------------------
	// F5/F9: Safe state restoration from session entries
	// -------------------------------------------------------------------

	/**
	 * Restore state from the last persisted state entry.
	 * Uses type guards instead of `as any` casts.
	 * Returns true if state was restored, false if defaults were used.
	 */
	restoreFromSession(ctx: ExtensionContext): boolean {
		const entries = ctx.sessionManager.getEntries();
		const stateEntry = entries
			.filter(
				(e: { type: string; customType?: string }) =>
					e.type === "custom" && e.customType === CUSTOM_ENTRY_TYPES.state,
			)
			.pop() as { data?: unknown } | undefined;

		if (!stateEntry?.data) {
			this.log?.debug("No persisted state found, using defaults");
			return false;
		}

		const data = stateEntry.data;

		if (!isSubagentStateShape(data)) {
			this.log?.warn("Corrupted state entry detected, falling back to defaults", {
				dataType: typeof data,
			});
			return false;
		}

		// Restore fields with fallback to defaults
		if (data.model) this.config.model = data.model;
		if (data.maxThinkingLevel) this.config.maxThinkingLevel = data.maxThinkingLevel;
		if (data.maxParallel !== undefined) this.config.maxParallel = data.maxParallel;
		if (data.maxSubagentDepth !== undefined) this.config.maxSubagentDepth = data.maxSubagentDepth;
		this.config.gitMode = isGitMode(data.gitMode) ? data.gitMode : "none";
		this.config.sandbox = isSandboxMode(data.sandbox) ? data.sandbox : "none";
		this.config.approvalMode =
			data.approvalMode === "auto" || data.approvalMode === "writes" || data.approvalMode === "always"
				? data.approvalMode
				: "writes";
		this.config.completionNotify =
			COMPLETION_NOTIFY_MODES.includes(data.completionNotify as CompletionNotifyMode)
				? data.completionNotify
				: DEFAULT_COMPLETION_NOTIFY;
		this.config.recovery = RECOVERY_MODES.includes(data.recovery as RecoveryMode)
			? data.recovery
			: DEFAULT_RECOVERY;
		if (data.maxHistoryEntries !== undefined) this.config.maxHistoryEntries = data.maxHistoryEntries;
		if (data.sessionCostLimit !== undefined) this.config.sessionCostLimit = data.sessionCostLimit;
		if (data.perTaskCostEstimate !== undefined) this.config.perTaskCostEstimate = data.perTaskCostEstimate;

		if (Array.isArray(data.seenRunIds)) this.config.seenRunIds = data.seenRunIds;

		// Migration: old session-persisted presets — store for file-backed migration
		if (Array.isArray(data.presets) && data.presets.length > 0) {
			this._migratedPresets = data.presets;
		}

		// Templates are file-backed only (issue #66) — never persisted to session state.
		if (
			data.circuitBreaker &&
			typeof data.circuitBreaker === "object" &&
			typeof (data.circuitBreaker as CircuitBreakerState).consecutiveFailures === "number"
		) {
			const cb = data.circuitBreaker as CircuitBreakerState;
			this.config.circuitBreaker.consecutiveFailures = cb.consecutiveFailures;
			this.config.circuitBreaker.lastFailureTime = cb.lastFailureTime;
			this.config.circuitBreaker.circuitOpen = cb.circuitOpen;
			if (cb.degradedThinkingLevel) {
				this.config.circuitBreaker.degradedThinkingLevel = cb.degradedThinkingLevel;
			}
		}

		// Restore SLA fields (E4)
		if (typeof data.slaTrackingEnabled === "boolean") this.config.slaTrackingEnabled = data.slaTrackingEnabled;
		if (typeof data.slaWindowSize === "number" && data.slaWindowSize >= 10 && data.slaWindowSize <= 500) {
			this.config.slaWindowSize = data.slaWindowSize;
		}
		if (data.lastSLAMetrics && typeof data.lastSLAMetrics === "object") {
			this.config.lastSLAMetrics = data.lastSLAMetrics as import("./types").SLAMetrics;
		}

		this.log?.info("State restored from session", {
			model: data.model ? `${data.model.provider}/${data.model.id}` : "none",
			thinkingLevel: data.maxThinkingLevel,
		});

		return true;
	}

	// -------------------------------------------------------------------
	// Run entry access
	// -------------------------------------------------------------------

	/**
	 * The RAW run-entry store, session order (oldest append first), uncapped.
	 * Two callers only: {@link getRunEntries} (the raw view) and
	 * {@link getLogicalRunEntries} (the one every aggregate reads).
	 */
	private readRunEntries(ctx: ExtensionContext): SubagentRun[] {
		return ctx.sessionManager
			.getEntries()
			.filter((e: { type: string; customType?: string }) =>
				e.type === "custom" && e.customType === CUSTOM_ENTRY_TYPES.run,
			)
			.map((e: { type: string; data?: unknown }) => {
				const data = e.data;
				if (isSubagentRunShape(data)) return data;
				this.log?.warn("Corrupted run entry skipped", { entryType: typeof data });
				return undefined;
			})
			.filter((r): r is SubagentRun => r !== undefined);
	}

	/**
	 * The RAW run-entry view, newest-first and capped at `maxHistoryEntries`
	 * ENTRIES. Not the display/aggregate view — a run has two entries (spawn +
	 * terminal) and a deadline-stopped one has three, so a consumer that counts,
	 * sums or windows these sees one run several times. It remains the right view
	 * for `findSpawnRunById` (which deliberately wants the SPAWN entry) and for
	 * raw-store bookkeeping.
	 */
	getRunEntries(ctx: ExtensionContext): SubagentRun[] {
		return cleanupRuns(this.readRunEntries(ctx), this.config.maxHistoryEntries);
	}

	/**
	 * Issue #453: the LOGICAL run-entry view — one entry per run id, carrying the
	 * amended payload when the deadline and a late settle both wrote (see
	 * {@link projectLogicalRuns}). Every aggregate/display consumer uses THIS:
	 * metrics, cost accounting, history, the reports and the dashboard.
	 *
	 * The projection runs BEFORE the cap, so `maxHistoryEntries` counts RUNS: an
	 * amended run cannot be half-kept, and its amendment can never be windowed
	 * away from the snapshot it amends.
	 */
	getLogicalRunEntries(ctx: ExtensionContext): SubagentRun[] {
		return cleanupRuns(projectLogicalRuns(this.readRunEntries(ctx)), this.config.maxHistoryEntries);
	}

	/**
	 * Spawn-oriented lookup: the FIRST entry matching `id`. Runs append the
	 * spawn entry (status "running", carrying `originalParams`) before the
	 * final entry, so retry resolution — which reads `originalParams` via
	 * resolveRetryParams — must use THIS lookup, not the terminal-preferring
	 * one.
	 */
	findSpawnRunById(ctx: ExtensionContext, id: string): SubagentRun | undefined {
		return this.getRunEntries(ctx).find((r) => r.id === id);
	}

	/**
	 * Terminal-preferring lookup: the finalized entry (status !== "running") when
	 * present, else the first match. Use for fields stamped at settle — `status`,
	 * `fullOutput`, `cost`, `durationMs`, `errorCategory`.
	 */
	findTerminalRunById(ctx: ExtensionContext, id: string): SubagentRun | undefined {
		// #453 review: the LOGICAL view, not the raw capped list — at the
		// `maxHistoryEntries` edge a raw read can return the deadline snapshot while
		// every other surface shows the later amendment (the run's real payload).
		return resolveTerminalRunEntry(this.getLogicalRunEntries(ctx), id);
	}

	// -------------------------------------------------------------------
	// Live subagent tracking
	// -------------------------------------------------------------------

	registerLiveSubagent(id: string, data: Omit<LiveSubagent, "liveOutput" | "usage">): void {
		// Issue #423: a registration means the id is live AGAIN — a retry
		// re-registers inside the 3 s linger window, and every display surface
		// filters finalized ids, so the claim (and its pending delete) must not
		// survive the re-registration.
		this.clearLiveFinalize(id);
		this.subagentSessions.set(id, { ...data, liveOutput: "", usage: { input: 0, output: 0 } });
	}

	updateLiveSubagent(
		id: string,
		output: string,
		input: number,
		outputTokens: number,
		transcript?: TranscriptMessage[],
	): void {
		const s = this.subagentSessions.get(id);
		if (s) {
			s.liveOutput = output;
			s.usage = { input, output: outputTokens };
			// Issue #105: foreground streaming transcript — stored by reference
			// (the runner mutates the same tail array; the 200ms drill-in tick
			// re-reads it, so no copy is needed).
			if (transcript) s.transcript = transcript;
		}
	}

	finalizeLiveSubagent(id: string): boolean {
		// Idempotent: the poller (completion/crash paths) and the stale sweep
		// can both race to finalize the same id — the first call claims it,
		// repeats are no-ops. Returns true when THIS call claimed the finalize,
		// so callers that adjust counters can gate on it (issue #52, PR #71
		// review: the poller must not decrement when the sweep already did).
		if (this._finalizedLiveIds.has(id)) return false;
		this._finalizedLiveIds.add(id);
		this._finalizeTimers.set(
			id,
			setTimeout(() => {
				this._finalizeTimers.delete(id);
				this.subagentSessions.delete(id);
				this._finalizedLiveIds.delete(id);
			}, FINALIZE_RESET_WINDOW_MS),
		);
		return true;
	}

	/**
	 * Drop a pending finalize claim AND its deferred delete (issue #423). Called
	 * by {@link registerLiveSubagent} when an id is registered again.
	 */
	private clearLiveFinalize(id: string): void {
		const handle = this._finalizeTimers.get(id);
		if (handle !== undefined) {
			clearTimeout(handle);
			this._finalizeTimers.delete(id);
		}
		this._finalizedLiveIds.delete(id);
	}

	/** True when the live entry has been finalized (deferred delete pending). */
	isLiveEntryFinalized(id: string): boolean {
		return this._finalizedLiveIds.has(id);
	}

	/**
	 * Race-safe stale-entry finalize used by the monitor's staleness sweep
	 * (issue #52 part 2). Claims the finalize for `id` exactly once and
	 * removes the entry from the live map IMMEDIATELY (stale entries must not
	 * linger — a stale-only map must render as empty right away).
	 *
	 * Returns false (no-op) when:
	 *  - the entry is already finalized (poller or an earlier sweep pass), or
	 *  - `completedAt` is set but too fresh: a live poller finalizes within one
	 *    poller tick of completion, so a fresher record means the poller may
	 *    still fire — finalizing here would double-decrement the counter.
	 *
	 * NOTE: this method does NOT touch activeSubagents — callers that know the
	 * entry was counted (background agents) must mirror the poller's
	 * decrement+clamp after a truthy return.
	 */
	finalizeStaleLiveSubagent(id: string, completedAt?: number): boolean {
		if (this._finalizedLiveIds.has(id)) return false;
		if (completedAt !== undefined && Date.now() - completedAt < STALE_FINALIZE_GRACE_MS) {
			return false;
		}
		// Claim through finalizeLiveSubagent (the shared claim set makes this
		// race-safe with the poller), then remove the entry synchronously —
		// stale entries must not linger. Return the claim result explicitly so
		// the sweep's caller knows WHO won the race (PR #71 review).
		const claimed = this.finalizeLiveSubagent(id);
		this.subagentSessions.delete(id);
		return claimed;
	}

	/**
	 * Session-shutdown hygiene: drop all pending finalize claims so a fresh
	 * session can claim the same ids again. Claims are time-bounded anyway
	 * (FINALIZE_RESET_WINDOW_MS), but the shutdown handler clears the live
	 * map and counters too — the claim set must follow suit or a new session
	 * would no-op on an id a stale claim still remembers (PR #71 review).
	 */
	resetLiveFinalizeClaims(): void {
		for (const handle of this._finalizeTimers.values()) clearTimeout(handle);
		this._finalizeTimers.clear();
		this._finalizedLiveIds.clear();
	}

	// -------------------------------------------------------------------
	// Seen/unseen tracking
	// -------------------------------------------------------------------

	markRunSeen(runId: string): boolean {
		if (!this.config.seenRunIds.includes(runId)) {
			this.config.seenRunIds.push(runId);
			if (this.unseenSubagents > 0) this.unseenSubagents--;
			return true;
		}
		return false;
	}

	// -------------------------------------------------------------------
	// Circuit breaker
	// -------------------------------------------------------------------

	private defaultCircuitBreaker(): CircuitBreakerState {
		return {
			consecutiveFailures: 0,
			lastFailureTime: 0,
			circuitOpen: false,
		};
	}

	/**
	 * Reset consecutiveFailures to 0, close the circuit, and clear
	 * the degraded thinking level.
	 */
	recordSuccess(): void {
		this.config.circuitBreaker.consecutiveFailures = 0;
		this.config.circuitBreaker.circuitOpen = false;
		this.config.circuitBreaker.degradedThinkingLevel = undefined;
		this.config.circuitBreaker.lastFailureTime = 0;
	}

	/**
	 * Increment consecutiveFailures. If the threshold is reached,
	 * open the circuit, record the failure time, and set the
	 * degraded thinking level.
	 */
	recordFailure(): void {
		this.config.circuitBreaker.consecutiveFailures++;
		if (this.config.circuitBreaker.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
			this.config.circuitBreaker.circuitOpen = true;
			this.config.circuitBreaker.lastFailureTime = Date.now();
			this.config.circuitBreaker.degradedThinkingLevel = CIRCUIT_DEGRADED_THINKING;
		}
	}

	/**
	 * Check whether the circuit breaker is currently open.
	 * Applies auto-recovery if enough time has passed since
	 * the last failure. Returns the result with status info.
	 */
	checkCircuit(): { isOpen: boolean; message?: string; waitTimeRemaining?: number } {
		const cb = this.config.circuitBreaker;

		if (!cb.circuitOpen) {
			return { isOpen: false };
		}

		const elapsed = Date.now() - cb.lastFailureTime;

		// Auto-recover if the reset window has passed
		if (elapsed >= CIRCUIT_BREAKER_RESET_MS) {
			cb.consecutiveFailures = 0;
			cb.circuitOpen = false;
			cb.degradedThinkingLevel = undefined;
			cb.lastFailureTime = 0;
			return { isOpen: false };
		}

		const waitTimeRemaining = CIRCUIT_BREAKER_RESET_MS - elapsed;
		return {
			isOpen: true,
			message:
				`Circuit breaker is open: ${cb.consecutiveFailures} consecutive failures. ` +
				`Auto-recovery in ${Math.ceil(waitTimeRemaining / 1000)}s. ` +
				`Wait or reduce thinkingLevel to ${CIRCUIT_DEGRADED_THINKING} and try again.`,
			waitTimeRemaining,
		};
	}

	// -------------------------------------------------------------------
	// Cost governance — R5
	// -------------------------------------------------------------------

	/**
	 * Sum the cost of all completed runs in the current session.
	 */
	getSessionTotalCost(ctx: ExtensionContext): number {
		// Issue #453: one row per run — a deadline snapshot and its amendment both
		// carry a full cost, so summing raw entries would charge the run twice.
		const runs = this.getLogicalRunEntries(ctx);
		return runs.reduce((acc, r) => acc + (r.cost ?? 0), 0);
	}

	/**
	 * Check if adding `cost` would exceed the session cost limit.
	 * Returns true if the limit would be exceeded (or is already exceeded).
	 * Returns false if the limit is 0 (unlimited) or the new total is within budget.
	 */
	checkCostLimit(cost: number, ctx: ExtensionContext): boolean {
		if (this.config.sessionCostLimit === 0) return false;
		const currentTotal = this.getSessionTotalCost(ctx);
		return currentTotal + cost > this.config.sessionCostLimit;
	}

	// -------------------------------------------------------------------
	// Reset
	// -------------------------------------------------------------------
	// -------------------------------------------------------------------
	// Issue #737: live budget accounting and session-cap enforcement
	// -------------------------------------------------------------------

	/** Update one run's live cumulative spend (absolute values from the runner's fold). */
	updateLiveBudget(
		runId: string,
		cost: number,
		tokens: number,
		opts: {
			effectiveSessionLimit: number;
			maxRunCostUsd?: number;
			maxTokens?: number;
			usage?: LiveBudgetUsage;
		},
	): LiveBudgetEntry {
		const existing = this.liveBudget.get(runId);
		const entry: LiveBudgetEntry = existing ?? {
			cost: 0,
			tokens: 0,
			effectiveSessionLimit: opts.effectiveSessionLimit,
		};
		entry.effectiveSessionLimit = opts.effectiveSessionLimit;
		if (opts.maxRunCostUsd !== undefined) entry.maxRunCostUsd = opts.maxRunCostUsd;
		if (opts.maxTokens !== undefined) entry.maxTokens = opts.maxTokens;
		if (!entry.frozen) {
			entry.cost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
			entry.tokens = Number.isFinite(tokens) && tokens >= 0 ? tokens : 0;
			if (opts.usage) entry.usage = opts.usage;
		}
		this.liveBudget.set(runId, entry);
		return entry;
	}

	getLiveBudget(runId: string): LiveBudgetEntry | undefined {
		return this.liveBudget.get(runId);
	}

	/** Freeze a live entry after a failed budget-snapshot write (fail-closed). */
	freezeLiveBudget(runId: string): void {
		const entry = this.liveBudget.get(runId);
		if (entry) entry.frozen = true;
	}

	/** Settlement / cleanup: drop the live entry and its abort callback. */
	clearLiveBudget(runId: string): void {
		this.liveBudget.delete(runId);
		this.budgetAbortCallbacks.delete(runId);
	}

	registerBudgetAbort(runId: string, callback: BudgetAbortCallback): void {
		this.budgetAbortCallbacks.set(runId, callback);
	}

	unregisterBudgetAbort(runId: string, callback?: BudgetAbortCallback): void {
		if (!callback || this.budgetAbortCallbacks.get(runId) === callback) {
			this.budgetAbortCallbacks.delete(runId);
		}
	}

	/** Session-cap breach broadcast: invoke every active run's abort callback. */
	broadcastBudgetBreach(breach: BudgetBreach): void {
		for (const callback of [...this.budgetAbortCallbacks.values()]) {
			try {
				callback(breach);
			} catch (err) {
				this.log?.warn("Budget abort callback failed", {
					runId: breach.runId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	/**
	 * The uncapped settled cost: the same logical projection as
	 * `getSessionTotalCost`, WITHOUT the `maxHistoryEntries` display prune, plus
	 * one live-or-persisted representation per run id. A run that still has a
	 * live entry (including a deadline snapshot waiting on its settle amendment)
	 * counts its current live spend, floored by its persisted terminal snapshot
	 * cost, so snapshot and live can never both count.
	 */
	getSharedSessionCost(ctx: ExtensionContext): number {
		const logical = projectLogicalRuns(this.readRunEntries(ctx));
		let total = 0;
		const countedLive = new Set<string>();
		for (const run of logical) {
			if (run.status === "running") continue;
			const persisted = Number.isFinite(run.cost) ? (run.cost ?? 0) : 0;
			const live = this.liveBudget.get(run.id);
			if (live) {
				total += Math.max(persisted, live.cost);
				countedLive.add(run.id);
			} else {
				total += persisted;
			}
		}
		for (const [id, live] of this.liveBudget) {
			if (countedLive.has(id)) continue;
			total += live.cost;
		}
		return total;
	}

	/** The tightest session limit across the current dispatch and active live runs. */
	reconciledSessionCostLimit(currentDispatchLimit: number): number {
		const limits: number[] = [currentDispatchLimit];
		for (const entry of this.liveBudget.values()) limits.push(entry.effectiveSessionLimit);
		return tightestSessionLimit(limits);
	}

	/**
	 * Shared session-cap check (pre-spawn gate + live runners). Returns the
	 * breach when `shared total + additionalCost` strictly exceeds the reconciled
	 * tightest effective session limit; 0 everywhere is unlimited.
	 */
	checkSessionBudget(input: {
		ctx: ExtensionContext;
		effectiveSessionLimit: number;
		additionalCost?: number;
		runId?: string;
	}): BudgetBreach | undefined {
		const limit = this.reconciledSessionCostLimit(input.effectiveSessionLimit);
		if (limit <= 0) return undefined;
		const observed = this.getSharedSessionCost(input.ctx) + (input.additionalCost ?? 0);
		if (observed > limit) {
			return { kind: "session_cost", observed, limit, ...(input.runId ? { runId: input.runId } : {}) };
		}
		return undefined;
	}

	/** Evaluate per-run and session budgets for one live run (session takes precedence). */
	evaluateLiveBudget(input: {
		runId: string;
		ctx: ExtensionContext;
		effectiveSessionLimit: number;
	}): BudgetBreach | undefined {
		const sessionBreach = this.checkSessionBudget({
			ctx: input.ctx,
			effectiveSessionLimit: input.effectiveSessionLimit,
			runId: input.runId,
		});
		if (sessionBreach) return sessionBreach;
		const entry = this.liveBudget.get(input.runId);
		if (!entry) return undefined;
		return checkRunBudget(input.runId, entry);
	}

	/** Session shutdown/reset: clear the live-spend map and abort-callback registry. */
	clearBudgetState(): void {
		this.liveBudget.clear();
		this.budgetAbortCallbacks.clear();
	}

	// -------------------------------------------------------------------
	// Reset
	// -------------------------------------------------------------------

	reset(): void {
		this.config.model = undefined;
		this.config.maxThinkingLevel = "off";
		this.config.maxParallel = 0;
		this.config.maxSubagentDepth = DEFAULT_MAX_SUBAGENT_DEPTH;
		this.config.gitMode = "none";
		this.config.sandbox = "none";
		this.config.approvalMode = "writes";
		this.config.completionNotify = DEFAULT_COMPLETION_NOTIFY;
		this.config.recovery = DEFAULT_RECOVERY;
		this.config.maxHistoryEntries = MAX_RUN_HISTORY_ENTRIES;
		this.config.sessionCostLimit = DEFAULT_SESSION_COST_LIMIT;
		this.config.perTaskCostEstimate = 0;
		this.config.templates = [];
		this.config.circuitBreaker = this.defaultCircuitBreaker();
		this.config.slaTrackingEnabled = false;
		this.config.slaWindowSize = 50;
		this.config.lastSLAMetrics = undefined;
		this.clearBudgetState();
	}
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createSessionState(log?: Logger): SessionState {
	return new SessionState(log);
}

// ---------------------------------------------------------------------------
// Live-monitor staleness sweep (issue #52 part 2)
// ---------------------------------------------------------------------------

/**
 * Self-healing sweep for stale live-monitor entries.
 *
 * Staleness vector: the live map (`state.subagentSessions`) is only emptied
 * when the background poller's completion/crash paths call finalizeLiveSubagent
 * or when session_shutdown clears the whole map. If the poller dies mid-run
 * (extension reload, process kill, hard-cap crash), the map entry survives and
 * the monitor shows "running" for an agent whose disk record is terminal.
 *
 * This sweep runs in the monitor/dashboard render path and finalizes every
 * entry that is provably terminal:
 *  - `getAgent(id)` returns a record with `completedAt` set → the background
 *    agent is terminal (completed/failed/stopped) but the poller never
 *    finalized it → finalize + mirror the poller's activeSubagents bookkeeping
 *    (decrement + clamp at 0). The grace window inside
 *    finalizeStaleLiveSubagent guarantees the poller can no longer fire, so
 *    the counter cannot be double-decremented.
 *  - `getAgent(id)` returns null → no agent record. Background agents ALWAYS
 *    have a record (in-memory + disk), so a null record means either a
 *    FOREGROUND run (registered with a runId, never persisted as an agent) or
 *    a record removed out-of-band. Foreground runs persist run entries, so a
 *    'running' run entry proves the entry is genuinely live; anything else
 *    (done/failed, or no run entry) is stale → finalize WITHOUT counter
 *    adjustment (foreground entries are never counted in activeSubagents).
 *
 * The sweep never touches `completedSubagents`/`failedSubagents`/
 * `unseenSubagents`: those are incremented by the poller's own completion
 * paths, and the sweep exists only to cover the poller-DEAD case.
 *
 * Returns the number of entries finalized (0 when nothing was stale).
 */
export function sweepStaleLiveSubagents(
	state: SessionState,
	getAgent: (id: string) => { completedAt?: number } | null,
): number {
	let finalized = 0;

	// Snapshot: sweep-finalized entries are deleted synchronously, so the map
	// changes under iteration — iterate a copy to stay well-defined.
	for (const [id, session] of Array.from(state.subagentSessions)) {
		const agent = getAgent(id);
		if (agent) {
			// Background agent with a record. Terminal on disk but still in the
			// live map = the poller died before its finalize tick.
			if (agent.completedAt && state.finalizeStaleLiveSubagent(id, agent.completedAt)) {
				// Mirror the poller's counter bookkeeping exactly (index.ts):
				// finalize, decrement, clamp at 0.
				state.activeSubagents--;
				if (state.activeSubagents < 0) state.activeSubagents = 0;
				drainPendingQueue(state);
				finalized++;
			}
		} else {
			// No agent record — foreground run or a removed record. A foreground
			// run is live only while its run entry says 'running'.
			const runStatus = state.findTerminalRunById(session.ctx, id)?.status;
			if (runStatus !== "running" && state.finalizeStaleLiveSubagent(id)) {
				finalized++;
			}
		}
	}

	return finalized;
}
