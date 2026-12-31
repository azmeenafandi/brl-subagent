// Purpose: Per-unit run-entry helpers shared by chain, parallel, and graph modes.
/**
 * Per-unit run-entry helpers extracted from src/index.ts (issue #132).
 *
 * Chain, parallel and graph modes each build a per-unit SubagentRun entry,
 * wrap onUpdate for live-monitor progress, and finalize the entry on the
 * success path. Those blocks were duplicated 4x/3x/3x; these helpers make the
 * behavior single-source. This is a behavior-identical refactor (the one
 * intentional delta: the mode-specific finalize debug line is replaced by a
 * single generic log inside finalizeUnitRun).
 *
 * The crash paths (buildCrashResult + finalizeLiveSubagent + finalizeRunRecord
 * + classify + persistRun + rethrow) are extracted as finalizeUnitRunCrash;
 * the per-unit live registration and the history prune are extracted as
 * registerLiveRun and pruneHistoryIfNeeded. Single mode's record creation
 * block and the background/retry registration paths remain in index.ts.
 */

import type { Logger } from "./logging";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	getFinalOutput,
	classifyError,
	DEFAULT_RECOVERY,
	type SandboxMode,
	type SubagentResult,
	type SubagentRun,
	type SubagentToolOptions,
	type Priority,
	type RecoveryMode,
} from "./types";
import { snapshotOriginalParams } from "./params";
import { currentProcessOwner } from "./recovery";
import { capOutput, stripAnsi, buildCrashResult } from "./sanitize";
import { prepareRunScratch } from "./scratch-spawn";
import { finalizeRunRecord, pruneSessionRuns } from "./history";
import { usageGroupsFrom } from "./runner";
import { SessionState } from "./state";
import { attachWorktreeState } from "./worktree-report";

// ---------------------------------------------------------------------------
// Structural source for a per-unit run entry
// ---------------------------------------------------------------------------

/**
 * The per-unit fields shared by chain/parallel/graph modes (`merged` from
 * mergeSubTaskParams, unit-params.ts). Kept structural so the call sites
 * verify by shape — this module writes a run record and has no reason to
 * depend on the merge itself.
 */
export interface UnitRunSource {
	task: string;
	label?: string;
	customSP?: string;
	inheritSP: boolean;
	model?: string;
	thinkingLevel: string;
	priority?: Priority;
	outputFile?: string;
	outputSchema?: Record<string, unknown>;
	maxRunCostUsd?: number;
	maxTokens?: number;
	timeout?: number;
	effectiveCwd: string;
	toolOptions?: SubagentToolOptions;
}

// ---------------------------------------------------------------------------
// makeLiveOnUpdate
// ---------------------------------------------------------------------------

/**
 * Wrap a foreground `onUpdate` callback so partial results also stream into
 * the live monitor for this run's `runId`. Returns undefined when `onUpdate`
 * is undefined (the callers then pass the unwrapped value through).
 */
export function makeLiveOnUpdate(
	state: SessionState,
	runId: string,
	onUpdate?: AgentToolUpdateCallback<SubagentResult>,
): AgentToolUpdateCallback<SubagentResult> | undefined {
	return onUpdate
		? (partial: AgentToolResult<SubagentResult>) => {
				onUpdate(partial);
				if (partial.details) {
					state.updateLiveSubagent(
						runId,
						getFinalOutput(partial.details.messages),
						partial.details.usage.input,
						partial.details.usage.output,
						partial.details.liveTranscript,
					);
				}
			}
		: undefined;
}

// ---------------------------------------------------------------------------
// createUnitRun
// ---------------------------------------------------------------------------

/**
 * Create the per-unit SubagentRun entry for a chain/parallel/graph unit and
 * return it with a fresh runId (the runId doubles as the live id, so
 * sweepStaleLiveSubagents finds a 'running' record for every foreground live
 * entry). `priorityFloor` is the call-level floor for this mode; `source.priority`
 * wins when present. `presetName` feeds snapshotOriginalParams (issue #114
 * retry-snapshot visibility).
 */
export function createUnitRun(
	source: UnitRunSource,
	stepModel: { provider: string; id: string },
	priorityFloor: Priority,
	presetName?: string,
	// U3 (D4): the session recovery posture at dispatch. Optional so existing
	// callers/tests stay valid; production passes `state.config.recovery`.
	recoveryPosture: RecoveryMode = DEFAULT_RECOVERY,
	sandboxMeta?: {
		sandbox?: SandboxMode;
		sandboxNetwork?: boolean;
		sandboxReadOnlyPaths?: string[];
		dryRun?: boolean;
		/** Policy-tightened effective values recorded on the run audit snapshot. */
		policy?: SubagentRun["policy"];
		/** Pre-policy resolved sandbox kept in originalParams for retry fidelity. */
		originalParamsSandbox?: SandboxMode;
	},
): { runId: string; run: SubagentRun } {
	const runId = crypto.randomUUID();
	// Issue #511 (U2): the unit's scratch directory is created HERE, at record
	// creation, so the record can carry it. Best-effort: the spawn seam in
	// `runner.ts` re-prepares (idempotently) and is the gate that refuses to
	// start a child whose root could not be placed — this call only decides what
	// the durable record says.
	const scratch = prepareRunScratch(runId);
	const isSandboxed = sandboxMeta?.sandbox !== undefined && sandboxMeta.sandbox !== "none";
	const sandboxMode = isSandboxed ? sandboxMeta.sandbox : undefined;
	const originalSandbox =
		sandboxMeta !== undefined && "originalParamsSandbox" in sandboxMeta
			? sandboxMeta.originalParamsSandbox
			: sandboxMode;
	const run: SubagentRun = {
		id: runId,
		task: source.task,
		label: source.label,
		// Issue #98 symmetry: the background entry carries the caller
		// label as `description` — kept separate from `label`.
		description: source.label,
		status: "running",
		model: `${stepModel.provider}/${stepModel.id}`,
		thinkingLevel: source.thinkingLevel,
		// Issue #114: per-unit priority wins; the call-level floor is the
		// fallback when the unit declares none. Issue #119 R3: snapshot the
		// RESOLVED priority so a retry of a fallback-priority unit restores the
		// same priority the run entry itself carried.
		priority: source.priority ?? priorityFloor,
		startedAt: new Date().toISOString(),
		// Option B U1: durability identity. Fan-out units are never a retry
		// target (a retried unit degrades to a single foreground run), so a
		// fresh dispatchId/attempt=1 and a fresh child marker always apply.
		dispatchId: crypto.randomUUID(),
		attempt: 1,
		owner: currentProcessOwner(),
		childMarker: crypto.randomUUID(),
		// U3 (D4): snapshot the posture so the boot notice/offer reads what was
		// in force at dispatch.
		recoveryPosture,
		// Issue #511 (U2): attach the unit's scratch directory to the record at
		// creation, so a retry of this run (the retry preamble, U3) can name the
		// bank path from the durable record. Best-effort HERE: the spawn seam in
		// `runner.ts` is the gate that refuses to start a child without one, so a
		// refusal here persists a record with no `scratchDir` and the runner reports
		// the named code.
		scratchDir: scratch.ok ? scratch.runDir : undefined,
		...(sandboxMode ? { sandbox: sandboxMode } : {}),
		...(sandboxMeta?.dryRun ? { dryRun: true } : {}),
		...(sandboxMeta?.policy ? { policy: sandboxMeta.policy } : {}),
		// The execution-shape fields (background/gitMode/approvalMode/force) are
		// deliberately omitted: a fan-out unit retries as a SINGLE run, so it must
		// not inherit the fan-out's background-ness. A retry that wants background
		// passes background: true explicitly.
		originalParams: snapshotOriginalParams({
			systemPrompt: source.customSP,
			inheritSystemPrompt: source.inheritSP,
			model: source.model,
			thinkingLevel: source.thinkingLevel,
			priority: source.priority ?? priorityFloor,
			outputFile: source.outputFile,
			outputSchema: source.outputSchema,
			...(source.maxRunCostUsd !== undefined ? { maxRunCostUsd: source.maxRunCostUsd } : {}),
			...(source.maxTokens !== undefined ? { maxTokens: source.maxTokens } : {}),
			timeout: source.timeout,
			cwd: source.effectiveCwd,
			tools: source.toolOptions?.tools,
			excludeTools: source.toolOptions?.excludeTools,
			noBuiltinTools: source.toolOptions?.noBuiltinTools,
			preset: presetName,
			...(originalSandbox && originalSandbox !== "none" ? { sandbox: originalSandbox } : {}),
			...(sandboxMeta?.sandboxNetwork !== undefined ? { sandboxNetwork: sandboxMeta.sandboxNetwork } : {}),
			...(sandboxMeta?.dryRun ? { dryRun: true } : {}),
			...(sandboxMeta?.sandboxReadOnlyPaths !== undefined ? { sandboxReadOnlyPaths: sandboxMeta.sandboxReadOnlyPaths } : {}),
		}),
	};
	return { runId, run };
}

// ---------------------------------------------------------------------------
// finalizeUnitRun
// ---------------------------------------------------------------------------

/**
 * Finalize a per-unit run entry on the success path: status/duration/cost/
 * tokens/sanitized output land on the entry, the errorCategory is classified
 * onto originalParams, the entry is persisted, run history is pruned past
 * maxHistoryEntries, and the live entry is released. `runId` is `run.id` (the
 * run entry carries the same id used as the live id).
 */
export function finalizeUnitRun(
	state: SessionState,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	run: SubagentRun,
	result: SubagentResult,
	log: Logger,
): void {
	const finalOutput = capOutput(stripAnsi(getFinalOutput(result.messages)));
	finalizeRunRecord(run, result, finalOutput, new Date(run.startedAt).getTime());
	run.originalParams = { ...run.originalParams, errorCategory: result.errorCategory };
	if (result.errorCategory === "budget_exceeded") run.errorCategory = "budget_exceeded";
	// Issue #648 (Q6) / #737: the terminal write carries the run's spend — one
	// footer entry per model group — through the required-payload choke point.
	// Prefer the runner's unified groups when present (raw entries / carryover).
	state.persistSettledRun(pi, run, result.usageGroups ?? usageGroupsFrom(result.messages));
	state.clearLiveBudget(run.id);
	pruneHistoryIfNeeded(state, ctx, log);
	state.finalizeLiveSubagent(run.id);
	log.debug("Unit run finalized", { runId: run.id, status: run.status });
}

// ---------------------------------------------------------------------------
// finalizeUnitRunCrash
// ---------------------------------------------------------------------------

/**
 * Finalize a per-unit run entry on the crash path and rethrow the original
 * error (returns `never`). Single-source for the near-identical crash blocks
 * that chain/parallel/graph modes each duplicated: build the crash result,
 * release the live entry, land the failure + classified errorCategory on the
 * record, persist it, log the mode-specific failure, and rethrow so the
 * caller's outer catch/`finally` semantics are preserved.
 *
 * `modeLabel` is the human label ("Chain step", "Parallel subtask", "Graph
 * node"); `logContext` carries the mode-specific context fields (chain passes
 * the step index, parallel passes the task index, graph passes the node id)
 * spread into the log call alongside runId/error.
 *
 * Issue #474: `resolvedCwd` is the UNIT's cwd, and the block for it is attached
 * to the rethrown error BEFORE the rethrow — the mode's outer catch only knows
 * the dispatch cwd, so without the attachment a unit crash in its own directory
 * would report a sibling's tree. `buildCrashResult` prefers the attachment.
 */
export function finalizeUnitRunCrash(
	state: SessionState,
	pi: ExtensionAPI,
	run: SubagentRun,
	err: unknown,
	modeLabel: string,
	resolvedCwd: string,
	log: Logger,
	logContext?: Record<string, unknown>,
): never {
	attachWorktreeState(err, resolvedCwd);
	const crash = buildCrashResult(modeLabel, err, resolvedCwd);
	state.finalizeLiveSubagent(run.id);
	const crashOutput = state.subagentSessions.get(run.id)?.liveOutput ?? "";
	finalizeRunRecord(run, crash.details, crashOutput, new Date(run.startedAt).getTime());
	// buildCrashResult.details carries no errorCategory — classify it
	// so the entry follows the completion path's errorCategory
	// convention (issue #114 retry-snapshot visibility).
	run.originalParams = {
		...run.originalParams,
		errorCategory: classifyError(crash.details),
	};
	// Issue #648: a crash before the first assistant turn has nothing to append;
	// the empty group list is the honest measurement, not a missing call.
	state.persistSettledRun(pi, run, usageGroupsFrom(crash.details.messages));
	state.clearLiveBudget(run.id);
	log.error(`${modeLabel} crashed`, {
		...logContext,
		runId: run.id,
		error: crash.details.errorMessage,
	});
	throw err;
}

// ---------------------------------------------------------------------------
// pruneHistoryIfNeeded
// ---------------------------------------------------------------------------

/**
 * Prune persisted run history when `maxHistoryEntries` is configured, logging
 * the count when any entries are removed. Single-source for the identical
 * prune block that chain/parallel/graph/single modes each repeated.
 */
export function pruneHistoryIfNeeded(
	state: SessionState,
	ctx: ExtensionContext,
	log: Logger,
): void {
	if (state.config.maxHistoryEntries > 0) {
		const p = pruneSessionRuns(ctx, state.config.maxHistoryEntries);
		if (p > 0) log.debug("Run history pruned", { pruned: p });
	}
}

// ---------------------------------------------------------------------------
// registerLiveRun
// ---------------------------------------------------------------------------

/**
 * Register a per-unit run in the live monitor from its `SubagentRun` entry.
 * label/task/model/thinkingLevel/priority and startedAt (converted to epoch ms
 * for the LiveSubagent shape) all derive from the record, so the registration
 * is single-source. `run.startedAt` is used as the live timestamp (more
 * correct than `Date.now()` at registration; display-identical).
 *
 * `labelOverride` supplies the live entry's label when the caller wants one
 * that differs from `run.label` (e.g. chain's unlabeled-step fallback).
 * When omitted the live label defaults to `run.label`.
 *
 * `timeoutMs` is the run's MERGED timeout (param/preset/template) — never the
 * raw caller param (issue #423). It becomes the live entry's absolute
 * `deadlineAt`, anchored on the run's own start clock. Absent or non-positive
 * means "no deadline": a foreground run has no default deadline.
 */
export function registerLiveRun(
	state: SessionState,
	run: SubagentRun,
	ctx: ExtensionContext,
	labelOverride?: string,
	timeoutMs?: number,
): void {
	const startedAt = new Date(run.startedAt).getTime();
	const deadlineAt = timeoutMs && timeoutMs > 0 ? startedAt + timeoutMs : undefined;
	state.registerLiveSubagent(run.id, {
		id: run.id,
		label: labelOverride ?? run.label,
		task: run.task,
		model: run.model,
		thinkingLevel: run.thinkingLevel,
		priority: run.priority,
		startedAt,
		...(deadlineAt !== undefined ? { deadlineAt } : {}),
		ctx,
	});
}
