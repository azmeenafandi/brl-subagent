// Purpose: The three foreground batch-mode runners (chain, parallel, graph) plus their per-unit helpers, built over one runtime context.
/**
 * brl-subagent — the mode runners (cycle S2, ADR 0027 D1/D3/D6)
 *
 * `runChainMode`, `runParallelMode` and `runGraphMode` used to be closures
 * inside `src/index.ts`'s default export, alongside the two per-unit helpers
 * they share (`resolveStepModel`, `applyUnitShapeGuard`) and the two record
 * mappings (`graphTaskToSubTaskParams`, `toSubTaskResult`). ~1,300 lines of the
 * composition root were the mode implementations themselves.
 *
 * D3: this module may import the `src/*.ts` modules it needs, and NOT the
 * composition root — `architecture-rules` forbids a non-entry module importing
 * `index.ts`. The three bindings the moved bodies read from their old closure
 * (`pi`, `log`, `state`) arrive as the `RuntimeContext` argument; everything else
 * they touch was already a module import.
 *
 * The move is verbatim. `createModeRunners` destructures its context on its
 * first lines and the bodies carry their original indentation, so a body line
 * that differs from 46b427e is a bug in this commit, not a refactor: the diff is
 * moves plus the alias wrapper. Notably NOT part of the wrapper: an adapter
 * object, a re-stated signature per call, or a fourth context field (ADR 0027
 * F1 — a runner needing one means the split is wrong).
 *
 * The factory's return properties ARE the interface the composition root
 * consumes. Only `BatchGuardContext` is exported as a type: `execute` builds it
 * and, until S3, `runBackgroundFanOut` takes it as a parameter.
 */

import type { RuntimeContext } from "./runtime";
import type { AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { acquireSlot, releaseSlot, repaintStatus } from "./concurrency";
import { Intercom } from "./messaging";
import { runModePrologue, type ModeGlobalParams } from "./mode-prologue";
import { currentTraceContext, startSpan } from "./otel";
import { modelIsAvailable, parseModelString } from "./model-availability";
import { shouldDropUnitTimeout, THINKING_UNIT_TIMEOUT_DROP_NOTICE, type UnitShape } from "./params";
import {
	checkPolicyModelForDispatch,
	explicitOriginalParamsSandbox,
	formatPolicyNotesFor,
	formatValidationWarnings,
	invalidWorktreePolicyRejection,
	prefixPolicyError,
	rejection,
	resolveModeModel,
	validateUnitPrePass,
} from "./prelude";
import {
	buildRunPolicySnapshot,
	effectiveSessionCostLimit,
	runtimePolicyFromEffective,
	tightestConcurrencyPolicy,
	type EffectivePolicy,
} from "./policy";
import { tightestSessionLimit } from "./budget";
import { buildSubagentPrompt, describePromptMode } from "./prompt";
import { currentProcessOwner } from "./recovery";
import { runSubagent } from "./runner";
import { buildCrashResult, capOutput, sanitizeErrorMessage } from "./sanitize";
import { topologicalSort, validateGraph } from "./scheduler";
import {
	formatWorktreeTeardownSummary,
	mergeParentsIntoWorktree,
	prepareWorktreeRun,
	pruneIntermediateBranches,
	reanchorOutputFile,
	settleWorktreeRun,
	settleWorktreeRunSync,
	type WorktreeHandle,
} from "./worktree-lifecycle";
import { describeWorktreeState } from "./worktree-report";
import {
	EMPTY_USAGE,
	DEFAULT_PRIORITY,
	GRAPH_OUTPUT_PLACEHOLDER_RE,
	getFinalOutput,
	isAbortedRun,
	isSubagentError,
	countSubagentOutcomes,
	classifyError,
	type ChainDetails,
	type DelegateTaskDetails,
	type DelegateTaskParams,
	type GitMode,
	type GraphDetails,
	type GraphTask,
	type GraphWave,
	type ParallelDetails,
	type Priority,
	type SandboxMode,
	type SubagentResult,
	type SubagentRun,
	type SubTaskParams,
	type SubTaskResult,
	type ThinkingLevel,
	type ToolResult,
	type WorktreePolicy,
} from "./types";
import { anyUnitHasOutputSchema, displayTaskName, mergeSubTaskParams, type MergedSubTaskParams } from "./unit-params";
import { formatStructuredDiffSummary, parseDiff } from "./diff";
import { createUnitRun, finalizeUnitRun, finalizeUnitRunCrash, makeLiveOnUpdate, pruneHistoryIfNeeded, registerLiveRun } from "./unit-run";
import { interpolateChainTask, interpolateGraphTask, type UpstreamOutput } from "./workflow-interpolate";

/**
 * Issue #434: what every unit of ONE dispatch needs from the dispatch-level
 * pre-flight — threaded from `execute` into the four batch handlers, never
 * re-derived at a unit site.
 *
 *   - `processChecks` is the project opt-in `execute` already resolved from the
 *     dispatch's OWN cwd. Re-reading it per unit (from a relative
 *     `params.cwd`) judges a different directory than the dispatch did.
 *   - `dispatchDeclaredLevel` is the declared (uncapped) level the dispatch arm
 *     judged, so a unit that declares only a `timeout` is still judged against
 *     the thinking level it actually inherits.
 *   - `force` and `unitShape` are the dispatch-level facts the unit projection
 *     asks for; `params` is in scope at every unit site, so passing them here is
 *     what keeps the predicate's inputs in ONE place.
 *   - `noticeEmitted` is the one-shot flag on this shared object (all handlers
 *     received the same reference): the unit projection emits AT MOST one
 *     additional notice per dispatch, and a dispatch-arm notice starts it true
 *     (the drop still happens — the deadline is the hazard, the notice is the
 *     report). A flag on the shared context, not a boolean copy, because the
 *     first unit to reach its run is whichever won the slot, not the first in
 *     the array.
 */
export interface BatchGuardContext {
	processChecks: boolean;
	dispatchDeclaredLevel: ThinkingLevel | undefined;
	/** The dispatch's `force` — the override applies to every unit of it. */
	force: boolean | undefined;
	unitShape: UnitShape;
	/** True once any notice for this dispatch went out — mutated at the unit site. */
	noticeEmitted: boolean;
}

/**
 * The five functions `createModeRunners` hands the composition root. Declared
 * once as the module's public contract rather than inferred: the return
 * statement is checked against it, so a runner whose signature drifts is a
 * compile error here instead of a surprise at the `execute` call site. S3
 * receives these as its function dependencies — the properties, not the module.
 */
interface ModeRunners {
	runChainMode: (
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	) => Promise<ToolResult<SubagentResult | ChainDetails | undefined>>;
	runParallelMode: (
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	) => Promise<ToolResult<SubagentResult | ParallelDetails | undefined>>;
	runGraphMode: (
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	) => Promise<ToolResult<SubagentResult | GraphDetails | undefined>>;
	resolveStepModel: (
		ctx: ExtensionContext,
		stepModel: string | undefined,
		globalModel: { provider: string; id: string },
	) => { provider: string; id: string };
	applyUnitShapeGuard: (
		ctx: ExtensionContext,
		guard: BatchGuardContext,
		step: SubTaskParams,
		merged: MergedSubTaskParams,
	) => void;
}

/**
 * Build the three batch-mode runners over one runtime context (ADR 0027 D1).
 *
 * The destructure is the whole point of the wrapper: it re-creates, as locals,
 * the three names the bodies read from their old closure, so every moved
 * statement stays byte-identical. Nothing else is captured — `createModeRunners`
 * allocates no state of its own, so two contexts produce two independent runner
 * sets over two independent stores (the S2 boundary test pins exactly that).
 */
export function createModeRunners(rt: RuntimeContext): ModeRunners {
	const { pi, log, state } = rt;

/**
 * Issue #381 (audit D4): the one graph-node → SubTaskParams mapping, shared by
 * the graph pre-pass and the per-wave dispatch. GraphTask is a structural
 * superset of SubTaskParams, so the node-only scheduling fields are dropped by
 * destructuring instead of re-listing every per-subtask field — a field added
 * to either type can no longer be silently forgotten at one of the two sites.
 */
function graphTaskToSubTaskParams(node: GraphTask): SubTaskParams {
	const { id: _id, dependsOn: _dependsOn, ...subTask } = node;
	return subTask;
}

/**
 * Issue #376 (audit D3): the one `SubagentResult` → `SubTaskResult` field
 * mapping, shared by every dispatch mode (chain, parallel, graph). The ten
 * assignments plus the error classification were copied per mode, so a field
 * added to `SubTaskResult` could be silently forgotten at one of the sites —
 * and `errorCategory` could be passed through unclassified. Callers add their
 * own mode-specific fields (`step`/`task`/`label`) around this mapping.
 *
 * Issue #474: the failure-only `worktreeState` rides the same mapping, probed at
 * `cwd` — the unit's OWN resolved cwd, which the caller has and this function
 * cannot guess. It is a subprocess read, so it runs only for a FAILED unit
 * (successful runs pay nothing and carry no block).
 */
function toSubTaskResult(
	result: SubagentResult,
	cwd: string,
): Pick<
	SubTaskResult,
	| "exitCode"
	| "messages"
	| "stderr"
	| "usage"
	| "model"
	| "stopReason"
	| "errorMessage"
	| "errorCategory"
	| "gitBranch"
	| "gitDiff"
	| "worktreeOutcome"
	| "worktreeState"
	| "dryRun"
	| "diffFiles"
	| "structuredOutput"
> {
	return {
		exitCode: result.exitCode,
		messages: result.messages,
		stderr: result.stderr,
		usage: result.usage,
		model: result.model,
		stopReason: result.stopReason,
		errorMessage: result.errorMessage,
		// The classification path is part of the mapping: every mode derives the
		// category from the raw result, never from the runner's own field.
		errorCategory: classifyError(result),
		gitBranch: result.gitBranch,
		gitDiff: result.gitDiff,
		...(result.worktreeOutcome ? { worktreeOutcome: result.worktreeOutcome } : {}),
		...(result.dryRun ? { dryRun: true } : {}),
		...(result.diffFiles ? { diffFiles: result.diffFiles } : {}),
		...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
		...(isSubagentError(result)
			? {
					worktreeState: result.worktreeOutcome
						? formatWorktreeTeardownSummary(result)
						: describeWorktreeState(cwd),
				}
			: {}),
	};
}

/**
 * Issue #474: the `SubTaskResult` an allSettled REJECTION earns.
 *
 * Before this, a unit whose run threw (and whose crash finalizer rethrew) was
 * logged and then silently dropped from the aggregate; every other unit's row
 * survived, so the conductor read a shorter list as "nothing failed there".
 * The synthesized row states the failure, carries the unit's own worktree block
 * and classifies through the SAME `classifyError` as a real result (a subagent
 * with this shape classifies identically — exitCode 1, the sanitized reason).
 */
function rejectedUnitResult(
	task: string,
	label: string | undefined,
	cwd: string,
	reason: unknown,
	worktreeCrash?: { gitBranch?: string; worktreeOutcome?: string },
): SubTaskResult {
	const entry: SubTaskResult = {
		task,
		label,
		exitCode: 1,
		messages: [],
		// The raw reason persists for post-mortems, like a real unit's stderr;
		// `errorMessage` is the sanitized half the conductor reads.
		stderr: String(reason),
		usage: { ...EMPTY_USAGE },
		errorMessage: sanitizeErrorMessage(
			reason instanceof Error ? reason.message || String(reason) : String(reason),
			cwd,
		),
		...(worktreeCrash?.gitBranch ? { gitBranch: worktreeCrash.gitBranch } : {}),
		...(worktreeCrash?.worktreeOutcome ? { worktreeOutcome: worktreeCrash.worktreeOutcome } : {}),
		worktreeState: worktreeCrash?.worktreeOutcome
			? formatWorktreeTeardownSummary(worktreeCrash)
			: describeWorktreeState(cwd),
	};
	entry.errorCategory = classifyError(entry);
	return entry;
}

/**
 * Concise worktree outcome block appended to parallel mode's text result when
 * any unit ran in a managed worktree. Empty when no unit carries worktree
 * metadata so non-worktree parallel results stay byte-identical.
 */
function formatParallelWorktreeSummary(results: readonly SubTaskResult[]): string {
	const lines: string[] = [];
	for (let i = 0; i < results.length; i++) {
		const r = results[i];
		if (!r.worktreeOutcome && !r.gitBranch) continue;
		const name = r.label ? `"${r.label}"` : `Task ${i + 1}`;
		const outcome = r.worktreeOutcome ?? "unknown";
		const branchPart = r.gitBranch ? ` (branch: ${r.gitBranch})` : "";
		lines.push(`- ${name}: ${outcome}${branchPart}`);
	}
	if (lines.length === 0) return "";
	return `\n\n[worktree outcomes]\n${lines.join("\n")}`;
}
	// C3: Resolve a step's model override (step.model > global resolved model).
	// Parsed + availability-checked; falls back to the global model on failure.
	function resolveStepModel(
		ctx: ExtensionContext,
		stepModel: string | undefined,
		globalModel: { provider: string; id: string },
	): { provider: string; id: string } {
		if (stepModel) {
			const parsed = parseModelString(stepModel);
			if (!parsed) {
				log.warn("Step model is not a valid provider/model-id, falling back to global model", { model: stepModel });
			} else if (modelIsAvailable(ctx.modelRegistry, parsed)) {
				log.info("Using step model override", { model: stepModel });
				return parsed;
			} else {
				log.warn("Step model unavailable, falling back to global model", { model: stepModel });
			}
		}
		return globalModel;
	}

	/** #704: enforce live policy model ceilings for one unit's effective model. */
	function enforceUnitModelPolicy(
		ctx: ExtensionContext,
		policy: EffectivePolicy | undefined,
		prefix: string | undefined,
		stepOverride: string | undefined,
		globalModel: { provider: string; id: string },
	): ToolResult<undefined> | undefined {
		if (!policy || (!policy.allowedModels && !policy.deniedModels)) return undefined;
		const stepModel = resolveStepModel(ctx, stepOverride, globalModel);
		const error = checkPolicyModelForDispatch(policy, `${stepModel.provider}/${stepModel.id}`);
		return error ? prefixPolicyError(error, prefix) : undefined;
	}

	/**
	 * Issue #434: apply the dispatch pre-flight's UNIT projection to one merged
	 * unit — `merged.timeout = undefined` before the unit's run record exists, so
	 * the retry snapshot records an absent deadline (ADR 0009) and no
	 * `createUnitRun`/`startBackgroundAgent` ever sees it. The decision itself
	 * lives in `shouldDropUnitTimeout` (params.ts): re-stating the condition here
	 * is the drift #361's resolver extraction exists to prevent.
	 *
	 * EVERY input is threaded (`ctx`'s guard) or the unit's own declaration
	 * (`step`) — the unit site reads no config, no manifest and no cap of its
	 * own. `merged.thinkingLevel` is deliberately not an input: it is the capped
	 * level, and the default cap would silently disable the guard.
	 *
	 * Emission discipline (issue #434 [c2]): called from the unit's dispatch
	 * point, AFTER its slot is held and immediately BEFORE its run — a pre-pass
	 * would announce a unit that a cancellation can still skip. At most ONE
	 * notice per dispatch: a dispatch-arm notice suppresses this one entirely
	 * (the drop still happens — the deadline is the hazard, the notice is the
	 * report), and the first unit to reach its run claims it.
	 */
	function applyUnitShapeGuard(
		ctx: ExtensionContext,
		guard: BatchGuardContext,
		step: SubTaskParams,
		merged: MergedSubTaskParams,
	): void {
		const shouldDrop = shouldDropUnitTimeout({
			processChecks: guard.processChecks,
			force: guard.force,
			dispatchDeclaredLevel: guard.dispatchDeclaredLevel,
			unitShape: guard.unitShape,
			declaredLevel: step.thinkingLevel as ThinkingLevel | "" | undefined,
			declaredTimeout: step.timeout,
			mergedTimeout: merged.timeout,
		});
		if (!shouldDrop) return;

		const previousTimeout = merged.timeout;
		const unit = displayTaskName(merged);
		const effectiveLevel = step.thinkingLevel || guard.dispatchDeclaredLevel;
		// The drop precedes `createUnitRun`: that is what makes the recorded
		// `originalParams.timeout` absent, so a retry re-derives instead of
		// restoring the cap (ADR 0009). A drop after it passes every
		// runner-argument assertion and still restores the deadline on retry.
		merged.timeout = undefined;
		log.info("Dispatch pre-flight: unit-declared timeout dropped, unit stays foreground", {
			unit,
			thinkingLevel: effectiveLevel,
			previousTimeout,
		});
		if (!guard.noticeEmitted) {
			guard.noticeEmitted = true;
			pi.sendMessage({
				customType: "delegate-notification",
				content: THINKING_UNIT_TIMEOUT_DROP_NOTICE,
				display: true,
				details: {
					unit,
					thinkingLevel: effectiveLevel,
					// The ACTUAL ms value, mirroring the dispatch drop arm: the
					// friction log needs the number to tell a budget cap from a clock.
					previousTimeout,
				},
			}, { deliverAs: "followUp" });
			ctx.ui.notify(THINKING_UNIT_TIMEOUT_DROP_NOTICE, "warning");
		}
	}

	// -------------------------------------------------------------------
	// P1: runChainMode
	// -------------------------------------------------------------------

	async function runChainMode(
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	): Promise<ToolResult<SubagentResult | ChainDetails | undefined>> {
		const chainSteps: SubTaskParams[] = params.chain!;

		// Issue #133: dispatch-start timestamp — the aggregate run entry's
		// startedAt (captured once, at mode entry, not at completion).
		const chainModeStartedAt = new Date().toISOString();

		// Mode prologue (issue #379): cost → depth → resolve → targets →
		// preflight → H1, the sequence every batch mode shares (mode-prologue.ts).
		// Chain's per-mode inputs are only the label and the unit count; H1 here
		// validates the MODE-level params (top-level tasks are empty, so only the
		// hard outputFile-vs-write conflict applies), while every step's own
		// cwd/outputFile/tools belong to the per-step pass below (issue #222).
		const pro = runModePrologue({
			params,
			state,
			ctx,
			log,
			label: "Chain",
			units: chainSteps.length,
			hasPerUnitOutputSchema: anyUnitHasOutputSchema(chainSteps),
		});
		if (!pro.ok) return pro.error;
		const effectiveSessionLimit = effectiveSessionCostLimit(state.config.sessionCostLimit, pro.policy).value;
		const { globalParams, resolvedCwd, currentDepth } = pro;
		const originalSandboxForRetry = explicitOriginalParamsSandbox(params, globalParams);

		// Per-step pre-pass (issue #222): resolve + validate EVERY step before
		// any spawn, so a single bad step rejects the chain with nothing
		// started — the same all-before-any-spawn semantics the background
		// fan-out and the parallel `tasks` shape use. Chain steps are fully
		// known up front and a step's cwd/outputFile never depend on a previous
		// step's output (only its TASK text consumes {previous}), so the pass
		// can run up front — and must, because discovering step 5's bad cwd
		// after four steps already ran would waste their whole budget.
		const stepPass = validateUnitPrePass({
			units: chainSteps,
			label: "Chain",
			gitMode: globalParams.resolvedGitMode,
			gitModeExplicit: globalParams.gitModeExplicit,
			ctx,
			log,
			force: params.force as boolean | undefined,
			policyContext: {
				params,
				preset: globalParams.resolvedPreset,
				shape: "chain",
				isBackground: false,
				resolvedDryRun: globalParams.resolvedDryRun,
				sandbox: globalParams.resolvedSandbox,
				sandboxNetwork: globalParams.resolvedSandboxNetwork,
				gitMode: globalParams.resolvedGitMode,
				gitModeExplicit: globalParams.gitModeExplicit,
			},
			// Issue #443: the DECLARED per-step level (the merged one is resolved).
			declaredThinkingLevel: (step) => step.thinkingLevel,
			merge: (step) =>
				mergeSubTaskParams(globalParams, step, state.config.maxThinkingLevel),
			describe: (_step, merged, i) => ({
				prefix: `Step ${i + 1} ("${displayTaskName(merged)}")`,
				logContext: { step: i + 1 },
			}),
		});
		if (!stepPass.ok) return stepPass.error;
		const stepCwds = stepPass.units.map((u) => u.cwd);
		const stepWarnings = stepPass.warnings;

		// Mode tail (issue #379): resolve the model (preset + per-call override,
		// auto-route included in `resolvedPreset`), reject an empty resolution,
		// then the circuit breaker. It runs AFTER the per-step pass — IN8 keeps
		// a bad step's rejection ahead of an unconfigured model.
		const tail = resolveModeModel({
			state,
			ctx,
			log,
			preset: globalParams.resolvedPreset,
			perCallModel: params.model,
		});
		if (!tail.ok) return tail.error;
		const subagentModel = tail.model;
		const modelStr = tail.modelStr;
		for (const unit of stepPass.units) {
			const modelPolicyError = enforceUnitModelPolicy(
				ctx,
				unit.policy,
				unit.prefix,
				unit.merged.model,
				subagentModel,
			);
			if (modelPolicyError) return modelPolicyError;
		}

		// Resolve priority (issue #114: no config knob — the call-level default)
		const chainPriority: Priority = (
			params.priority && ["critical", "high", "normal", "low"].includes(params.priority as string)
				? (params.priority as Priority)
				: DEFAULT_PRIORITY
		);

		// Acquire concurrency slot for the chain — it holds one slot across every
		// unit, so the strictest dispatch/unit maxConcurrency policy applies.
		const chainPolicy = tightestConcurrencyPolicy([
			pro.policy,
			...stepPass.units.map((u) => u.policy),
		]);
		const acquired = await acquireSlot(state, ctx, signal, chainPriority, chainPolicy);
		if (!acquired) {
			return {
				content: [
					{
						type: "text" as const,
						text: "Chain cancelled while waiting for concurrency slot.",
					},
				],
				details: undefined,
				isError: true,
			};
		}

		let chainSuccess = false;
		const intermediateBranches = new Map<string, string[]>();
		const allTrackedBranches = new Map<string, string[]>();
		const trackBranch = (map: Map<string, string[]>, repoRoot: string, branch: string | undefined): void => {
			if (!branch) return;
			const list = map.get(repoRoot) ?? [];
			list.push(branch);
			map.set(repoRoot, list);
		};
		try {
			const basePrompt = ctx.getSystemPrompt();
			let previousUpstream: UpstreamOutput | undefined;
			let prevCommitSha: string | undefined;
			let prevRepoRoot: string | undefined;
			const chainResults: SubTaskResult[] = [];
			let stoppedEarly = false;

			for (let i = 0; i < chainSteps.length; i++) {
				const step = chainSteps[i];
				const unit = stepPass.units[i];
				const unitEffectiveSessionLimit = tightestSessionLimit([
					effectiveSessionLimit,
					unit.policy ? effectiveSessionCostLimit(state.config.sessionCostLimit, unit.policy).value : 0,
				]);
				const isLeaf = i === chainSteps.length - 1;

				// Merge params for this step
				const merged = mergeSubTaskParams(globalParams, step, state.config.maxThinkingLevel);
				const declaredTimeout = merged.timeout;

				// Issue #434: the unit projection of the dispatch pre-flight (#412/#431).
				// A chain holds its ONE mode-level slot across the whole loop, so the
				// slot is already held here; the drop lands BEFORE `createUnitRun`
				// below, or the retry snapshot would restore the deadline (ADR 0009).
				applyUnitShapeGuard(ctx, guard, step, merged);
				const timeoutDropped = declaredTimeout !== undefined && merged.timeout === undefined;
				const unitTimeout = timeoutDropped
					? unit.policy?.maxTimeoutMs?.value
					: (unit.effectiveTimeout ?? merged.timeout);
				const unitToolOptions = unit.effectiveToolOptions ?? merged.toolOptions;
				const unitSandbox = unit.sandbox ?? globalParams.resolvedSandbox;
				const unitSandboxNetwork = unit.sandboxNetwork ?? globalParams.resolvedSandboxNetwork;

				// C3: Resolve this step's model override (step.model > global resolved model)
				const stepModel = resolveStepModel(ctx, merged.model, subagentModel);
				const policySnapshot =
					unit.policy?.active && unit.policyEffective
						? buildRunPolicySnapshot({
							model: `${stepModel.provider}/${stepModel.id}`,
							effective: unit.policyEffective,
						})
						: undefined;

				// Substitute {previous} and {previous.<dot.path>} (fail-closed on missing dot-path).
				const interpolated = interpolateChainTask(merged.task, previousUpstream);
				if (!interpolated.ok) {
					const failedStep: SubTaskResult = {
						step: i + 1,
						task: merged.task,
						label: merged.label,
						exitCode: 1,
						messages: [],
						stderr: "",
						usage: { ...EMPTY_USAGE },
						errorMessage: interpolated.error,
						errorCategory: "exit_error",
					};
					chainResults.push(failedStep);
					if (i < chainSteps.length - 1) stoppedEarly = true;
					break;
				}
				merged.task = interpolated.task;

				// Create SubTaskResult for this step
				const subTaskResult: SubTaskResult = {
					step: i + 1,
					task: merged.task,
					label: merged.label,
					exitCode: 0,
					messages: [],
					stderr: "",
					usage: { ...EMPTY_USAGE },
				};

				// Issue #133: status-bar breakdown — the mode context shows the
				// current step while the dispatch is in flight.
				state.modeContext = {
					kind: "chain",
					step: i + 1,
					totalSteps: chainSteps.length,
				};
				// Issue #133: render the breakdown — the chain holds ONE mode-level
				// slot (acquired at mode start, released in the finally), so no
				// per-step acquire/release calls repaintStatus while the
				// mode context is set. Call it directly here (mirrors how the
				// graph path's per-node slot operations trigger the render).
				repaintStatus(state, ctx);

				// Emit initial progress for this step
				const modeInfo = describePromptMode(
					merged.inheritSP,
					Boolean(merged.customSP),
				);
				onUpdate?.({
					content: [
						{
							type: "text" as const,
							text: `Chain step ${i + 1}/${chainSteps.length} (${modeInfo})...`,
						},
					],
					details: {
						messages: [],
						usage: { ...EMPTY_USAGE },
						exitCode: -1,
						stderr: "",
					},
				});

				// Issue #133: per-step run entry — mirrors runParallelMode's
				// per-unit block (issue #119): the runId doubles as the live id,
				// so sweepStaleLiveSubagents finds a 'running' record for every
				// foreground live entry (the #130 invariant gap that swept
				// graph/chain entries immediately).
				const chainSandboxMeta =
					unitSandbox !== "none" || policySnapshot
						? {
								...(unitSandbox !== "none"
									? {
											sandbox: unitSandbox,
											sandboxNetwork: unitSandboxNetwork,
											sandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
										}
									: {}),
								...(policySnapshot ? { policy: policySnapshot } : {}),
								originalParamsSandbox: originalSandboxForRetry,
							}
						: undefined;
				const { runId, run } = createUnitRun(
					merged,
					stepModel,
					chainPriority,
					globalParams.resolvedPreset?.name,
					state.config.recovery,
					chainSandboxMeta,
				);
				state.persistRun(pi, run, "unit");

				// R2: Prune old run entries if history exceeds limit
				pruneHistoryIfNeeded(state, ctx, log);

				// Register for live monitor — chain steps now appear in the
				// drill-in under the runId (issue #133 single identity, mirrors
				// parallel mode's issue #119 registration). Fall back to
				// "Step N" when the step carries no label (liveRowName would
				// otherwise show the truncated task).
				registerLiveRun(state, run, ctx, merged.label ?? `Step ${i + 1}`, unitTimeout);

				// Wrap onUpdate so the live monitor sees per-step progress
				// (mirrors parallel mode's taskOnUpdate).
				const stepOnUpdate = makeLiveOnUpdate(state, runId, onUpdate);

				const unitGitMode = unit.gitMode;
				const unitRepoRoot = unit.worktreeRepoRoot;
				const leafPolicy: WorktreePolicy = globalParams.resolvedDryRun
					? "diff-and-discard"
					: (globalParams.resolvedWorktreePolicy ?? "keep-branch");
				// Intermediate steps always keep-branch while the chain runs; dryRun
				// unconditionally prunes all tracked branches at mode exit.
				const stepWorktreePolicy: WorktreePolicy = isLeaf ? leafPolicy : "keep-branch";
				let worktreeHandle: WorktreeHandle | undefined;

				// Run the subagent for this step — crash-protected (issue #130,
				// #133 R1/C1 discipline): a throw must finalize the run entry as
				// failed AND release the live entry, or the persisted record stays
				// 'running' forever. finalizeLiveSubagent is idempotent; the
				// rethrow is handled by the mode's existing outer catch (chain is
				// sequential — no sibling wave to cancel).
				let result: SubagentResult;
				try {
					if (unitGitMode === "worktree" && unitRepoRoot) {
						const baseRef = prevRepoRoot === unitRepoRoot ? prevCommitSha : undefined;
						worktreeHandle = prepareWorktreeRun({
							runId,
							repoRoot: unitRepoRoot,
							hostCwd: stepCwds[i],
							kind: "foreground",
							worktreePolicy: stepWorktreePolicy,
							...(globalParams.resolvedDryRun && isLeaf ? { dryRun: true } : {}),
							...(baseRef ? { baseRef } : {}),
							owner: run.owner ?? currentProcessOwner(),
							log,
						});
						trackBranch(allTrackedBranches, unitRepoRoot, worktreeHandle.workBranch);
						if (!isLeaf) trackBranch(intermediateBranches, unitRepoRoot, worktreeHandle.workBranch);
					}

					const childCwd = worktreeHandle ? worktreeHandle.effectiveCwd : stepCwds[i];
					const effectiveOutputFile = worktreeHandle
						? reanchorOutputFile(stepCwds[i], unit.outputFile ?? merged.outputFile, worktreeHandle.effectiveCwd)
						: merged.outputFile;

					// Build system prompt (after re-anchoring outputFile when in a worktree).
					const subagentPrompt = buildSubagentPrompt(
						basePrompt,
						merged.inheritSP,
						merged.customSP,
						effectiveOutputFile,
						unitToolOptions?.tools,
						globalParams.resolvedPreset?.promptGuideline,
						merged.outputSchema,
						unitToolOptions?.tools !== undefined && unitToolOptions.tools.length === 0,
					);

					const waveSpan = startSpan("workflow.wave", {
						parent: currentTraceContext(),
						attributes: {
							"brl.workflow.kind": "chain",
							"brl.workflow.node": `step-${i + 1}`,
						},
					});
					try {
						result = await runSubagent(
						// Issue #222: this step's OWN validated cwd (or its isolated worktree).
						childCwd,
						subagentPrompt,
						stepModel,
						merged.thinkingLevel,
						merged.task,
						signal,
						stepOnUpdate,
						unitToolOptions,
						unitTimeout,
						getFinalOutput,
						log,
						currentDepth + 1,
						undefined, // intercom
						undefined, // subagentId
						run.childMarker,
						// Issue #511 (U2): the run record's id names the scratch directory.
						run.id,
						unitSandbox !== "none"
							? {
									sandbox: unitSandbox,
									network: unitSandboxNetwork,
									readOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
									repoRoot: worktreeHandle?.repoRoot ?? unitRepoRoot,
									projectRoot: stepCwds[i],
									sharedLinks: worktreeHandle?.sharedLinks,
									conductorCwd: ctx.cwd,
								}
							: undefined,
						merged.outputSchema
							? {
									schema: merged.outputSchema,
									...(effectiveOutputFile ? { outputFile: effectiveOutputFile } : {}),
								}
							: undefined,
						{
							state,
							ctx,
							effectiveSessionLimit: unitEffectiveSessionLimit,
							...((unit.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd) !== undefined
								? { maxRunCostUsd: unit.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd }
								: {}),
							...((unit.policyEffective?.maxTokens ?? merged.maxTokens) !== undefined
								? { maxTokens: unit.policyEffective?.maxTokens ?? merged.maxTokens }
								: {}),
						},
						(() => {
							const runtime = runtimePolicyFromEffective(unit.policyEffective);
							return runtime ? { ...runtime, cwd: childCwd } : undefined;
						})(),
						waveSpan.context,
					);
					} finally {
						waveSpan.end();
					}

					if (worktreeHandle) {
						const wtSettled = await settleWorktreeRun(worktreeHandle, {
							policy: stepWorktreePolicy,
							failed: isSubagentError(result),
							aborted: isAbortedRun(result),
							commitMessage: `brl-subagent ${runId}: chain step ${i + 1}`,
							log,
						});
						result.gitBranch = wtSettled.gitBranch;
						result.gitDiff = wtSettled.gitDiff;
						result.worktreeOutcome = wtSettled.worktreeOutcome;
						if (wtSettled.commitSha && unitRepoRoot) {
							prevCommitSha = wtSettled.commitSha;
							prevRepoRoot = unitRepoRoot;
						}
						if (globalParams.resolvedDryRun && isLeaf) {
							result.dryRun = true;
							if (result.gitDiff) result.diffFiles = parseDiff(result.gitDiff);
						}
					}
				} catch (err) {
					if (worktreeHandle && !worktreeHandle.settled) {
						try {
							settleWorktreeRunSync(worktreeHandle, {
								policy: stepWorktreePolicy,
								failed: true,
								commitMessage: `brl-subagent ${runId}: chain step ${i + 1} crash recovery`,
								log,
							});
						} catch {
							// Preserve original crash error.
						}
					}
					// Issue #133 (mirrors the #119 R1/C1 discipline): finalize the
					// run entry as failed — crashOutput comes from the live entry's
					// last streamed output (the crash result itself has no
					// messages), and errorCategory is classified onto originalParams.
					finalizeUnitRunCrash(state, pi, run, err, "Chain step", stepCwds[i], log, {
						step: i + 1,
					});
				}

				// Issue #133: finalize the per-step run entry — status, duration,
				// cost, tokens and sanitized output land on the entry (mirrors
				// parallel's issue #119 finalize; result carries the SubagentResult
				// shape finalizeRunRecord expects, errorCategory included).
				finalizeUnitRun(state, pi, ctx, run, result, log);

				// Fill SubTaskResult (one shared field mapping — issue #376/D3).
				// Issue #474: the step's OWN cwd, so a failed step reports the tree
				// it ran in rather than the dispatch's.
				Object.assign(subTaskResult, toSubTaskResult(result, stepCwds[i]));

				chainResults.push(subTaskResult);

				// Emit update with current ChainDetails
				const completedSteps = chainResults.length;
				const currentDetails: ChainDetails = {
					mode: "chain",
					results: chainResults,
					totalInput: chainResults.reduce(
						(s, r) => s + r.usage.input,
						0,
					),
					totalOutput: chainResults.reduce(
						(s, r) => s + r.usage.output,
						0,
					),
					totalCost: chainResults.reduce(
						(s, r) => s + r.usage.cost,
						0,
					),
					totalTurns: chainResults.reduce(
						(s, r) => s + r.usage.turns,
						0,
					),
					completedSteps,
					totalSteps: chainSteps.length,
					stoppedEarly: false,
				};

				const stepFailed = isSubagentError(result);
				onUpdate?.({
					content: [
						{
							type: "text" as const,
							text: `Chain step ${completedSteps}/${chainSteps.length} completed${stepFailed ? " (failed)" : ""}`,
						},
					],
					details: currentDetails,
				});

				// Stop on failure (unless this was the last step)
				if (stepFailed && i < chainSteps.length - 1) {
					stoppedEarly = true;
					break;
				}

				// Set previous output for the next step (structuredOutput when present, else text).
				previousUpstream = {
					finalOutput: getFinalOutput(result.messages),
					...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
				};
			}

			chainSuccess = countSubagentOutcomes(chainResults).failed === 0;

			// D4: clean non-dryRun prunes intermediate branches only (dryRun discards ALL in finally).
			if (!globalParams.resolvedDryRun && chainSuccess) {
				for (const [repoRoot, branches] of intermediateBranches) {
					pruneIntermediateBranches(repoRoot, branches, undefined, log);
				}
			}

			// Compute aggregated totals
			const totalInput = chainResults.reduce(
				(s, r) => s + r.usage.input,
				0,
			);
			const totalOutput = chainResults.reduce(
				(s, r) => s + r.usage.output,
				0,
			);
			const totalCost = chainResults.reduce(
				(s, r) => s + r.usage.cost,
				0,
			);
			const totalTurns = chainResults.reduce(
				(s, r) => s + r.usage.turns,
				0,
			);

			const chainDetails: ChainDetails = {
				mode: "chain",
				results: chainResults,
				totalInput,
				totalOutput,
				totalCost,
				totalTurns,
				completedSteps: chainResults.length,
				totalSteps: chainSteps.length,
				stoppedEarly,
			};

			// R1: Record circuit breaker outcome
			if (chainSuccess) {
				state.recordSuccess();
			} else {
				state.recordFailure();
			}

			log.info("Chain completed", {
				totalSteps: chainSteps.length,
				completedSteps: chainResults.length,
				stoppedEarly,
				totalInput,
				totalOutput,
				totalCost,
			});

			// Issue #133: one aggregate run entry per chain dispatch — fresh id,
			// persisted ONCE as done (no live entry: the drill-in shows the
			// per-step entries while running; the aggregate is a post-hoc audit
			// summary). Fields come from the dispatch-level resolved values and
			// the aggregate totals; startedAt is the mode-entry timestamp.
			const chainAggregateRun: SubagentRun = {
				id: crypto.randomUUID(),
				task: `Chain dispatch: ${chainSteps.length} steps`,
				label: globalParams.label ?? "chain",
				// Issue #133: persist the ACTUAL outcome — "failed" when any step
				// failed (chainSuccess === false), "done" otherwise.
				status: chainSuccess ? "done" : "failed",
				model: `${subagentModel.provider}/${subagentModel.id}`,
				thinkingLevel: globalParams.thinkingLevel,
				priority: chainPriority,
				startedAt: chainModeStartedAt,
				finishedAt: new Date().toISOString(),
				durationMs: Date.now() - new Date(chainModeStartedAt).getTime(),
				cost: totalCost,
				tokensIn: totalInput,
				tokensOut: totalOutput,
				outputSummary: capOutput(JSON.stringify(chainDetails, null, 2)),
				...(pro.policy.active
					? { policy: buildRunPolicySnapshot({ model: modelStr, effective: pro.policyEffective }) }
					: {}),
			};
			state.persistRun(pi, chainAggregateRun);

			// Per-step validation warnings ride the result, prefixed with their
			// step (issue #222), after the JSON payload — empty renders nothing so
			// warning-free results stay byte-identical.
			return {
				content: [
					{
						type: "text" as const,
						text:
							JSON.stringify(chainDetails, null, 2) +
							formatValidationWarnings(stepWarnings) +
							formatPolicyNotesFor(stepPass.units.map((u) => u.policyEffective?.applied ?? [])),
					},
				],
				details: chainDetails,
			};
		} catch (err) {
			// F7 (issue #65): err.message may embed absolute paths — sanitize
			// BEFORE it reaches the main agent's context (tool result content +
			// details.errorMessage). resolvedCwd is the validated subagent cwd.
			const result = buildCrashResult("Chain mode", err, resolvedCwd);
			log.error("Chain mode crashed", { error: result.details.errorMessage });
			return result;
		} finally {
			if (globalParams.resolvedDryRun) {
				for (const [repoRoot, branches] of allTrackedBranches) {
					pruneIntermediateBranches(repoRoot, branches, undefined, log);
				}
			}
			// Issue #133: clear the status-bar mode breakdown — the dispatch is
			// over (success or outer-catch crash).
			state.modeContext = undefined;
			releaseSlot(state, chainSuccess, ctx);
		}
	}

	// -------------------------------------------------------------------
	// P2: runParallelMode
	// -------------------------------------------------------------------

	async function runParallelMode(
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	): Promise<ToolResult<SubagentResult | ParallelDetails | undefined>> {
		const taskList: SubTaskParams[] = params.tasks!;

		// Mode prologue (issue #379): cost → depth → resolve → targets →
		// preflight → H1, the sequence every batch mode shares (mode-prologue.ts).
		// Parallel's per-mode inputs are only the label and the unit count; H1
		// validates the MODE-level params (top-level tasks are empty, so only the
		// hard outputFile-vs-write conflict applies — issue #34), while every
		// task's own cwd/outputFile/tools belong to the per-task pass below.
		const pro = runModePrologue({
			params,
			state,
			ctx,
			log,
			label: "Parallel",
			units: taskList.length,
			hasPerUnitOutputSchema: anyUnitHasOutputSchema(taskList),
		});
		if (!pro.ok) return pro.error;
		const effectiveSessionLimit = effectiveSessionCostLimit(state.config.sessionCostLimit, pro.policy).value;
		const { globalParams, resolvedCwd, currentDepth } = pro;
		const originalSandboxForRetry = explicitOriginalParamsSandbox(params, globalParams);

		const callPolicyError = invalidWorktreePolicyRejection(params.worktreePolicy);
		if (callPolicyError) return callPolicyError;

		// Per-task pre-pass (issue #220, extended by #222): validate EVERY task
		// before any spawn, so a single bad task rejects the batch with nothing
		// started (`force` degrades capability errors to warnings) — the same
		// semantics runBackgroundFanOut applies. Each task's OWN cwd is resolved
		// and validated here (with its outputFile, resolved against that cwd) and
		// the resolved value is what that task spawns in — issue #222 closed the
		// gap where a per-task `cwd` was merged but the spawn still used the
		// mode-level cwd. Per-task warnings are prefixed with their unit and
		// collected here to ride the final result. The mode-entry validation
		// above stays for the mode-level outputFile (issue #34).
		const taskPass = validateUnitPrePass({
			units: taskList,
			label: "Parallel",
			gitMode: globalParams.resolvedGitMode,
			gitModeExplicit: globalParams.gitModeExplicit,
			ctx,
			log,
			force: params.force as boolean | undefined,
			policyContext: {
				params,
				preset: globalParams.resolvedPreset,
				shape: "parallel",
				isBackground: false,
				resolvedDryRun: globalParams.resolvedDryRun,
				sandbox: globalParams.resolvedSandbox,
				sandboxNetwork: globalParams.resolvedSandboxNetwork,
				gitMode: globalParams.resolvedGitMode,
				gitModeExplicit: globalParams.gitModeExplicit,
			},
			// Issue #443: the DECLARED per-task level (the merged one is resolved).
			declaredThinkingLevel: (task) => task.thinkingLevel,
			declaredWorktreePolicy: (task) => task.worktreePolicy,
			merge: (task) =>
				mergeSubTaskParams(globalParams, task, state.config.maxThinkingLevel),
			describe: (_task, merged, i) => ({
				prefix: `Task ${i + 1} ("${displayTaskName(merged)}")`,
				logContext: { task: i + 1 },
			}),
		});
		if (!taskPass.ok) return taskPass.error;
		// Parallel index → the task's own validated cwd/outputFile & worktree preflight (issue #222 / #684).
		const taskCwds = taskPass.units.map((u) => u.cwd);
		const taskOutputFiles = taskPass.units.map((u) => u.outputFile);
		const taskGitModes = taskPass.units.map((u) => u.gitMode);
		const taskWorktreeRepoRoots = taskPass.units.map((u) => u.worktreeRepoRoot);
		const taskWarnings = taskPass.warnings;

		// Mode tail (issue #379): model resolution (preset + per-call override,
		// auto-route included in `resolvedPreset`), the empty-model rejection and
		// the circuit check. Runs AFTER the per-task pass (IN8).
		const tail = resolveModeModel({
			state,
			ctx,
			log,
			preset: globalParams.resolvedPreset,
			perCallModel: params.model,
		});
		if (!tail.ok) return tail.error;
		const subagentModel = tail.model;
		const modelStr = tail.modelStr;
		for (const unit of taskPass.units) {
			const modelPolicyError = enforceUnitModelPolicy(
				ctx,
				unit.policy,
				unit.prefix,
				unit.merged.model,
				subagentModel,
			);
			if (modelPolicyError) return modelPolicyError;
		}

		// Build base prompt once
		const basePrompt = ctx.getSystemPrompt();

		// Results array — final positions match taskList indices
		const results: SubTaskResult[] = [];
		const unitCrashWorktreeInfo: Array<{ gitBranch?: string; worktreeOutcome?: string } | undefined> = [];
		let completedCount = 0;

		// E10: Intercom for subagent-to-subagent messaging
		const intercom = new Intercom();

		// Individual task runner (captures merged params, runs subagent)
		const runTask = async (
			index: number,
			merged: MergedSubTaskParams,
			unitCwd: string,
			unitOutputFile: string | undefined,
			unitGitMode: GitMode,
			unitRepoRoot: string | undefined,
		): Promise<boolean> => {
			const unit = taskPass.units[index];
			const unitEffectiveSessionLimit = tightestSessionLimit([
				effectiveSessionLimit,
				unit.policy ? effectiveSessionCostLimit(state.config.sessionCostLimit, unit.policy).value : 0,
			]);
			const declaredTimeout = merged.timeout;

			// Issue #434: the unit projection of the dispatch pre-flight. Applied
			// HERE, not in the launcher's pre-merge: the launcher awaits
			// `acquireSlot` and only then calls this, so a unit cancelled while
			// waiting for its slot is never announced (and never dropped). The
			// drop still precedes `createUnitRun` below, so the retry snapshot
			// records an absent deadline rather than restoring the cap.
			applyUnitShapeGuard(ctx, guard, taskList[index], merged);
			const timeoutDropped = declaredTimeout !== undefined && merged.timeout === undefined;
			const unitTimeout = timeoutDropped
				? unit.policy?.maxTimeoutMs?.value
				: (unit.effectiveTimeout ?? merged.timeout);
			const unitToolOptions = unit.effectiveToolOptions ?? merged.toolOptions;
			const unitSandbox = unit.sandbox ?? globalParams.resolvedSandbox;
			const unitSandboxNetwork = unit.sandboxNetwork ?? globalParams.resolvedSandboxNetwork;

			// C3: Resolve this step's model override (step.model > global resolved model)
			const stepModel = resolveStepModel(ctx, merged.model, subagentModel);
			const policySnapshot =
				unit.policy?.active && unit.policyEffective
					? buildRunPolicySnapshot({
							model: `${stepModel.provider}/${stepModel.id}`,
							effective: unit.policyEffective,
						})
					: undefined;

			// Create SubTaskResult
			const subTaskResult: SubTaskResult = {
				task: merged.task,
				label: merged.label,
				exitCode: 0,
				messages: [],
				stderr: "",
				usage: { ...EMPTY_USAGE },
			};

			// E10: Register subagent ID for intercom
			const subagentId = merged.label ?? `parallel-${index}`;
			intercom.register(subagentId);

			// Issue #119: per-subtask run entry — created at spawn so the
			// monitor drill-in shows per-unit priority and a post-hoc audit
			// trail exists per subtask (mirrors single-mode run persistence).
			const parallelSandboxMeta =
				unitSandbox !== "none" || globalParams.resolvedDryRun || policySnapshot
					? {
							...(unitSandbox !== "none"
								? {
										sandbox: unitSandbox,
										sandboxNetwork: unitSandboxNetwork,
										sandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
									}
								: {}),
							...(globalParams.resolvedDryRun ? { dryRun: true } : {}),
							...(policySnapshot ? { policy: policySnapshot } : {}),
							originalParamsSandbox: originalSandboxForRetry,
						}
					: undefined;
			const { runId, run } = createUnitRun(
				merged,
				stepModel,
				parallelPriority,
				globalParams.resolvedPreset?.name,
				state.config.recovery,
				parallelSandboxMeta,
			);
			state.persistRun(pi, run, "unit");

			// R2: Prune old run entries if history exceeds limit
			pruneHistoryIfNeeded(state, ctx, log);

			// Register for live monitor — parallel subtasks now appear in the
			// drill-in with their per-unit priority (issue #119). The merged
			// timeout rides along as the display deadline (issue #423).
			registerLiveRun(state, run, ctx, undefined, unitTimeout);

			log.debug("Parallel subtask run registered", { runId, index });

			// Emit initial progress
			const modeInfo = describePromptMode(
				merged.inheritSP,
				Boolean(merged.customSP),
			);
			onUpdate?.({
				content: [
					{
						type: "text" as const,
						text: `Parallel task ${index + 1}/${taskList.length} (${modeInfo})...`,
					},
				],
				details: {
					messages: [],
					usage: { ...EMPTY_USAGE },
					exitCode: -1,
					stderr: "",
				},
			});

			// Wrap onUpdate for per-task progress — also feed the live monitor so
			// the drill-in streams output instead of showing "waiting for first
			// output…" for the whole run (mirrors single mode's liveOnUpdate).
			const taskOnUpdate = makeLiveOnUpdate(state, runId, onUpdate);

			const effectivePolicy: WorktreePolicy = globalParams.resolvedDryRun
				? "diff-and-discard"
				: (merged.worktreePolicy ?? "keep-branch");
			let worktreeHandle: WorktreeHandle | undefined;

			// Run subagent — the post-spawn body is crash-protected (issue #119
			// R1, C1 fix): a throw here (e.g. runner writeToTempFile) must
			// finalize the run entry and release the live monitor, or the entry
			// stays 'running' forever and sweepStaleLiveSubagents cannot reclaim
			// the live ghost (grace logic treats a 'running' record as live).
			try {
				if (unitGitMode === "worktree" && unitRepoRoot) {
					worktreeHandle = prepareWorktreeRun({
						runId,
						repoRoot: unitRepoRoot,
						hostCwd: unitCwd,
						kind: "foreground",
						worktreePolicy: effectivePolicy,
						...(globalParams.resolvedDryRun ? { dryRun: true } : {}),
						owner: run.owner ?? currentProcessOwner(),
						log,
					});
				}

				const childCwd = worktreeHandle ? worktreeHandle.effectiveCwd : unitCwd;
				const effectiveOutputFile = worktreeHandle
					? reanchorOutputFile(unitCwd, unitOutputFile ?? merged.outputFile, worktreeHandle.effectiveCwd)
					: merged.outputFile;

				// Build system prompt for this task (after re-anchoring outputFile into the worktree).
				const subagentPrompt = buildSubagentPrompt(
					basePrompt,
					merged.inheritSP,
					merged.customSP,
					effectiveOutputFile,
					unitToolOptions?.tools,
					globalParams.resolvedPreset?.promptGuideline,
					merged.outputSchema,
					unitToolOptions?.tools !== undefined && unitToolOptions.tools.length === 0,
				);

				const result = await runSubagent(
					// Issue #222: this task's OWN validated cwd (or its isolated worktree).
					childCwd,
					subagentPrompt,
					stepModel,
					merged.thinkingLevel,
					merged.task,
					signal,
					taskOnUpdate,
					unitToolOptions,
					unitTimeout,
					getFinalOutput,
					log,
					currentDepth + 1,
					intercom,
					subagentId,
					run.childMarker,
					// Issue #511 (U2): the run record's id names the scratch directory.
					run.id,
					unitSandbox !== "none"
						? {
								sandbox: unitSandbox,
								network: unitSandboxNetwork,
								readOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
								repoRoot: worktreeHandle?.repoRoot ?? unitRepoRoot,
								projectRoot: unitCwd,
								sharedLinks: worktreeHandle?.sharedLinks,
								conductorCwd: ctx.cwd,
							}
						: undefined,
					merged.outputSchema
						? {
								schema: merged.outputSchema,
								...(effectiveOutputFile ? { outputFile: effectiveOutputFile } : {}),
							}
						: undefined,
					{
						state,
						ctx,
						effectiveSessionLimit: unitEffectiveSessionLimit,
						...((unit.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd) !== undefined
							? { maxRunCostUsd: unit.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd }
							: {}),
						...((unit.policyEffective?.maxTokens ?? merged.maxTokens) !== undefined
							? { maxTokens: unit.policyEffective?.maxTokens ?? merged.maxTokens }
							: {}),
					},
					(() => {
						const runtime = runtimePolicyFromEffective(unit.policyEffective);
						return runtime ? { ...runtime, cwd: childCwd } : undefined;
					})(),
					currentTraceContext(),
				);

				if (worktreeHandle) {
					const wtSettled = await settleWorktreeRun(worktreeHandle, {
						policy: effectivePolicy,
						failed: isSubagentError(result),
						aborted: isAbortedRun(result),
						commitMessage: `brl-subagent ${runId}: parallel work`,
						log,
					});
					result.gitBranch = wtSettled.gitBranch;
					result.gitDiff = wtSettled.gitDiff;
					result.worktreeOutcome = wtSettled.worktreeOutcome;
					if (globalParams.resolvedDryRun) {
						result.dryRun = true;
						if (result.gitDiff) result.diffFiles = parseDiff(result.gitDiff);
					}
				}

				// Fill SubTaskResult (one shared field mapping — issue #376/D3).
				// Issue #474: probed at THIS task's own cwd (or worktree teardown summary).
				Object.assign(subTaskResult, toSubTaskResult(result, unitCwd));

				results[index] = subTaskResult;
				completedCount++;

				// Issue #119: finalize the per-subtask run entry — status, duration,
				// cost, tokens and sanitized output land on the entry (mirrors
				// single-mode finalization; result carries the SubagentResult shape
				// finalizeRunRecord expects, errorCategory included).
				finalizeUnitRun(state, pi, ctx, run, result, log);
			} catch (err) {
				if (worktreeHandle && !worktreeHandle.settled) {
					try {
						const settled = settleWorktreeRunSync(worktreeHandle, {
							policy: effectivePolicy,
							failed: true,
							commitMessage: `brl-subagent ${runId}: parallel crash recovery`,
							log,
						});
						unitCrashWorktreeInfo[index] = {
							gitBranch: settled.gitBranch,
							worktreeOutcome: settled.worktreeOutcome,
						};
					} catch (wtErr) {
						const detail = wtErr instanceof Error ? wtErr.message : String(wtErr);
						log.error("Parallel crash worktree teardown failed — preserving original crash error", {
							runId,
							index,
							error: detail,
						});
						unitCrashWorktreeInfo[index] = {
							gitBranch: worktreeHandle.workBranch,
							worktreeOutcome: `cleanup-failed (${detail})`,
						};
					}
				}
				// Issue #119 R1 (C1 fix): mirror the single-mode crash catch — a
				// post-spawn throw must finalize the entry as failed and release
				// the live monitor, or the persisted entry stays 'running' and
				// the live drill-in loops forever. finalizeLiveSubagent is
				// idempotent; the rethrow keeps Promise.allSettled semantics (the
				// caller's finally still releases the concurrency slot).
				finalizeUnitRunCrash(state, pi, run, err, "Parallel subtask", unitCwd, log, {
					index,
				});
			}

			// Emit progress update
			const { succeeded, failed } = countSubagentOutcomes(results);
			const completed = succeeded + failed;

			const partialDetails: ParallelDetails = {
				mode: "parallel",
				results: results.filter((r) => r !== undefined),
				totalInput: results.reduce(
					(s, r) => s + (r?.usage.input ?? 0),
					0,
				),
				totalOutput: results.reduce(
					(s, r) => s + (r?.usage.output ?? 0),
					0,
				),
				totalCost: results.reduce(
					(s, r) => s + (r?.usage.cost ?? 0),
					0,
				),
				totalTurns: results.reduce(
					(s, r) => s + (r?.usage.turns ?? 0),
					0,
				),
				succeeded,
				failed,
			};

			onUpdate?.({
				content: [
					{
						type: "text" as const,
						text: `Parallel: ${completed}/${taskList.length} completed (${succeeded} succeeded, ${failed} failed)`,
					},
				],
				details: partialDetails,
			});

			// Issue #137: return the unit's real success so the caller's slot
			// release is honest — the status bar's "N failed" count reflects the
			// true outcome (same check as the aggregate chainSuccess).
			return !isSubagentError(subTaskResult);
		};

		// Resolve priority — the FALLBACK for per-unit priority (issue #114): a
		// task-level priority on tasks[] items wins per slot; this is the floor.
		const parallelPriority: Priority = (
			params.priority && ["critical", "high", "normal", "low"].includes(params.priority as string)
				? (params.priority as Priority)
				: DEFAULT_PRIORITY
		);

		// Launch all tasks concurrently using acquireSlot for natural concurrency limiting
		const promises = taskList.map(async (_, index) => {
			// Issue #114: per-unit priority wins the slot — the step's merged
			// priority (if any) beats the call-level parallelPriority fallback.
			const merged = mergeSubTaskParams(globalParams, taskList[index], state.config.maxThinkingLevel);
			const acquired = await acquireSlot(
				state,
				ctx,
				signal,
				merged.priority ?? parallelPriority,
				taskPass.units[index].policy,
			);
			if (!acquired) {
				results[index] = {
					task: taskList[index].task,
					exitCode: 1,
					messages: [],
					stderr: "",
					usage: { ...EMPTY_USAGE },
					errorMessage:
						"Cancelled while waiting for concurrency slot",
					errorCategory: "aborted",
				};
				completedCount++;
				return;
			}
			let taskSuccess = false;
			try {
				taskSuccess = await runTask(
					index,
					merged,
					taskCwds[index],
					taskOutputFiles[index],
					taskGitModes[index],
					taskWorktreeRepoRoots[index],
				);
			} finally {
				// Issue #137: release with the unit's real success — the status
				// bar's "N failed" count reflects the true outcome.
				releaseSlot(state, taskSuccess, ctx);
			}
		});

		const settledUnits = await Promise.allSettled(promises);
		// Issue #474: a rejected unit is a FAILED unit, not an absent one — it earns
		// a row (the crash finalizer rethrows, so "rejected" is the only trace of a
		// unit that died). `results[index]` is never set on that path (the rejection
		// skips the assignment inside `runTask`), so the guard is belt-and-braces.
		settledUnits.forEach((settled, index) => {
			if (settled.status !== "rejected" || results[index]) return;
			results[index] = rejectedUnitResult(
				taskList[index].task,
				taskList[index].label,
				taskCwds[index],
				settled.reason,
				unitCrashWorktreeInfo[index],
			);
		});

		// Compute final aggregates
		const finalResults = results.filter(Boolean);
		const totalInput = finalResults.reduce(
			(s, r) => s + r.usage.input,
			0,
		);
		const totalOutput = finalResults.reduce(
			(s, r) => s + r.usage.output,
			0,
		);
		const totalCost = finalResults.reduce(
			(s, r) => s + r.usage.cost,
			0,
		);
		const totalTurns = finalResults.reduce(
			(s, r) => s + r.usage.turns,
			0,
		);
		const { succeeded, failed } = countSubagentOutcomes(finalResults);

		const parallelDetails: ParallelDetails = {
			mode: "parallel",
			results: finalResults,
			totalInput,
			totalOutput,
			totalCost,
			totalTurns,
			succeeded,
			failed,
		};

		// R1: Record circuit breaker outcome
		if (failed === 0) {
			state.recordSuccess();
		} else {
			state.recordFailure();
		}

		log.info("Parallel execution completed", {
			totalTasks: taskList.length,
			succeeded,
			failed,
			totalInput,
			totalOutput,
			totalCost,
		});

		// C: per-task validation warnings ride the result, prefixed with their
		// task (issue #220), after the JSON payload — empty renders nothing so
		// warning-free results stay byte-identical.
		return {
			content: [
				{
					type: "text" as const,
					text:
						JSON.stringify(parallelDetails, null, 2) +
						formatParallelWorktreeSummary(finalResults) +
						finalResults
							.filter((r) => r.dryRun && r.diffFiles?.length)
							.map((r) => `\n\n${r.label ? `${r.label}: ` : ""}${formatStructuredDiffSummary(r.diffFiles ?? [])}`)
							.join("") +
						formatValidationWarnings(taskWarnings) +
						formatPolicyNotesFor(taskPass.units.map((u) => u.policyEffective?.applied ?? [])),
				},
			],
			details: parallelDetails,
		};
	}

	// -------------------------------------------------------------------
	// P10: runGraphMode
	// -------------------------------------------------------------------

	async function runGraphMode(
		params: DelegateTaskParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<DelegateTaskDetails> | undefined,
		ctx: ExtensionContext,
		guard: BatchGuardContext,
	): Promise<ToolResult<SubagentResult | GraphDetails | undefined>> {
		const graphTasks: GraphTask[] = params.graph!;

		// Issue #133: dispatch-start timestamp — the aggregate run entry's
		// startedAt (captured once, at mode entry, not at completion).
		const graphModeStartedAt = new Date().toISOString();

		// Mode prologue (issue #379): cost → depth → resolve → targets →
		// preflight → H1, with the DAG check as the graph-only pre-cost hook — a
		// malformed graph (empty / over-limit / duplicate id / missing dep) is
		// rejected before the session spends anything (IN1 boundary). Cycles are
		// NOT caught here; topologicalSort rejects them after the tail.
		const pro = runModePrologue({
			params,
			state,
			ctx,
			log,
			label: "Graph",
			units: graphTasks.length,
			hasPerUnitOutputSchema: anyUnitHasOutputSchema(graphTasks),
			beforeCost: () => {
				const errors = validateGraph(graphTasks);
				return errors.length === 0
					? undefined
					: rejection(`Graph validation failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
			},
		});
		if (!pro.ok) return pro.error;
		const effectiveSessionLimit = effectiveSessionCostLimit(state.config.sessionCostLimit, pro.policy).value;
		const { globalParams, resolvedCwd, currentDepth } = pro;
		const originalSandboxForRetry = explicitOriginalParamsSandbox(params, globalParams);

		// Mode tail (issue #379): model resolution (preset + per-call override,
		// auto-route included in `resolvedPreset`), the empty-model rejection and
		// the circuit check. It runs BEFORE the topological sort and the per-node
		// pass (IN8/IN11): a graph with a bad node AND an unconfigured model
		// reports the MODEL error first.
		const tail = resolveModeModel({
			state,
			ctx,
			log,
			preset: globalParams.resolvedPreset,
			perCallModel: params.model,
		});
		if (!tail.ok) return tail.error;
		const subagentModel = tail.model;
		const modelStr = tail.modelStr;

		// Resolve priority — the FALLBACK for per-unit priority (issue #114): a
		// task-level priority on graph[] items wins per slot; this is the floor.
		const graphPriority: Priority = (
			params.priority && ["critical", "high", "normal", "low"].includes(params.priority as string)
				? (params.priority as Priority)
				: DEFAULT_PRIORITY
		);

		// Topological sort → execution waves
		const sortResult = topologicalSort(graphTasks);
		if (!sortResult.ok) {
			return {
				content: [
					{ type: "text" as const, text: `Graph scheduling failed: ${sortResult.error}` },
				],
				details: undefined,
				isError: true,
			};
		}
		const waves = sortResult.waves;

		// Per-node pre-pass (issue #222): resolve + validate EVERY node before
		// any spawn, so a single bad node rejects the whole graph with nothing
		// started — the same all-before-any-spawn semantics the background
		// fan-out, the parallel `tasks` shape and the chain use. Each node's OWN
		// cwd is resolved and validated here (with its outputFile, resolved
		// against that cwd) and the resolved value is what that node spawns in.
		// The pre-pass runs on the DECLARED task text, before {id} substitution
		// (the substituted text is only known mid-dispatch, once a dependency's
		// output exists) — the declared text is validated with the placeholder
		// TOKENS stripped (a dependency whose id happens to be a blocking
		// keyword must not make `{<id>}` itself trip the keyword rules), while
		// the SUBSTITUTED content stays unvalidated by design. The host's own
		// wording is still validated, and refusing to validate up front would
		// mean a bad node in the LAST wave is discovered after every earlier
		// wave already spent its budget.
		const nodePass = validateUnitPrePass({
			units: graphTasks,
			label: "Graph",
			gitMode: globalParams.resolvedGitMode,
			gitModeExplicit: globalParams.gitModeExplicit,
			ctx,
			log,
			force: params.force as boolean | undefined,
			policyContext: {
				params,
				preset: globalParams.resolvedPreset,
				shape: "graph",
				isBackground: false,
				resolvedDryRun: globalParams.resolvedDryRun,
				sandbox: globalParams.resolvedSandbox,
				sandboxNetwork: globalParams.resolvedSandboxNetwork,
				gitMode: globalParams.resolvedGitMode,
				gitModeExplicit: globalParams.gitModeExplicit,
			},
			// Issue #443: the DECLARED per-node level (the merged one is resolved).
			declaredThinkingLevel: (node) => node.thinkingLevel,
			merge: (node) =>
				mergeSubTaskParams(globalParams, graphTaskToSubTaskParams(node), state.config.maxThinkingLevel),
			describe: (node, merged) => ({
				prefix: `Node "${node.id}"`,
				logContext: { id: node.id },
				// Placeholder TOKENS stripped (issue #222 review): the rules
				// read the declared string, so a `{<id>}` whose dependency id
				// is a blocking keyword would block on a token, not on text
				// the host wrote. The declared wording around it is unchanged
				// and still validated. Graph policy — it stays here, not in
				// the shared helper.
				task: merged.task.replace(GRAPH_OUTPUT_PLACEHOLDER_RE, " "),
			}),
		});
		if (!nodePass.ok) return nodePass.error;
		const nodeCwds = new Map(nodePass.units.map((u) => [u.unit.id, u.cwd] as const));
		const nodeUnits = new Map(nodePass.units.map((u) => [u.unit.id, u] as const));
		const nodeWarnings = nodePass.warnings;
		for (const unit of nodePass.units) {
			const modelPolicyError = enforceUnitModelPolicy(
				ctx,
				unit.policy,
				unit.prefix,
				unit.merged.model,
				subagentModel,
			);
			if (modelPolicyError) return modelPolicyError;
		}

		// Build base prompt once
		const basePrompt = ctx.getSystemPrompt();

		// Results map: task id → SubTaskResult (populated as waves complete)
		const resultMap = new Map<string, SubTaskResult>();
		const upstreamMap = new Map<string, UpstreamOutput>();
		const knownNodeIds = new Set(graphTasks.map((t) => t.id));
		const nonLeafIds = new Set<string>();
		for (const t of graphTasks) {
			for (const dep of t.dependsOn ?? []) nonLeafIds.add(dep);
		}
		const nodeGitMap = new Map<string, { repoRoot: string; commitSha: string; workBranch?: string }>();
		const intermediateBranches = new Map<string, string[]>();
		const allTrackedBranches = new Map<string, string[]>();
		const trackBranch = (map: Map<string, string[]>, repoRoot: string, branch: string | undefined): void => {
			if (!branch) return;
			const list = map.get(repoRoot) ?? [];
			list.push(branch);
			map.set(repoRoot, list);
		};
		const failedOrSkippedIds = new Set<string>();
		const allWaves: GraphWave[] = [];

		// E10: Intercom for subagent-to-subagent messaging
		const intercom = new Intercom();

		// Issue #133: global node counter — node positions are reported against
		// the WHOLE dispatch (dispatch-wide ordinal), not the current wave; a
		// later wave's first node is its true global position (e.g. node 3/5),
		// not "node 1/5". Incremented once per node as each wave's nodes run.
		let globalNodeCounter = 0;
		let chainSuccess = false;
		try {
			for (let w = 0; w < waves.length; w++) {
				const wave = waves[w];
				const waveIndex = w + 1;
				const isParallel = wave.length > 1;

				// Issue #133: status-bar breakdown — wave-level context set at
				// each wave start (nodes within the wave refine it as they start).
				state.modeContext = {
					kind: "graph",
					wave: waveIndex,
					totalWaves: waves.length,
					node: 0,
					totalNodes: graphTasks.length,
				};

				// Emit initial progress
				onUpdate?.({
					content: [
						{
							type: "text" as const,
							text: `Graph wave ${waveIndex}/${waves.length} (${wave.length} task${wave.length > 1 ? "s" : ""})...`,
						},
					],
					details: {
						messages: [],
						usage: { ...EMPTY_USAGE },
						exitCode: -1,
						stderr: "",
					},
				});

				// Run all tasks in this wave concurrently
				const wavePromises = wave.map(async (graphTask) => {
					// Issue #133: capture this node's dispatch-wide ordinal before any
					// sibling node advances the counter (same-wave siblings run
					// concurrently, so the value must be pinned here).
					const globalNode = ++globalNodeCounter;
					const subTaskParams = graphTaskToSubTaskParams(graphTask);

					const merged = mergeSubTaskParams(globalParams, subTaskParams, state.config.maxThinkingLevel);
					const unit = nodeUnits.get(graphTask.id);
					const unitEffectiveSessionLimit = tightestSessionLimit([
						effectiveSessionLimit,
						unit?.policy ? effectiveSessionCostLimit(state.config.sessionCostLimit, unit.policy).value : 0,
					]);
					// Issue #222: the node's OWN validated cwd (pre-pass);
					// resolvedCwd (the mode-level cwd) is the guaranteed
					// fallback, so a node that declares none still resolves.
					const nodeCwd = nodeCwds.get(graphTask.id) ?? resolvedCwd;
					const unitToolOptions = unit?.effectiveToolOptions ?? merged.toolOptions;
					const unitSandbox = unit?.sandbox ?? globalParams.resolvedSandbox;
					const unitSandboxNetwork = unit?.sandboxNetwork ?? globalParams.resolvedSandboxNetwork;
					const unitGitMode = unit?.gitMode ?? globalParams.resolvedGitMode;
					const unitRepoRoot = unit?.worktreeRepoRoot;
					const isLeaf = !nonLeafIds.has(graphTask.id);

					// D7: Skip downstream dependents of failed/skipped nodes while letting independent siblings finish.
					const failedDeps = (graphTask.dependsOn ?? []).filter((d) => failedOrSkippedIds.has(d));
					if (failedDeps.length > 0) {
						return {
							id: graphTask.id,
							failed: true,
							result: {
								task: merged.task,
								label: merged.label,
								exitCode: 1,
								messages: [],
								stderr: "",
								usage: { ...EMPTY_USAGE },
								errorMessage: `Skipped because upstream dependency failed: ${failedDeps.join(", ")}`,
								errorCategory: "aborted" as const,
							} satisfies SubTaskResult,
						};
					}

					// C3: Resolve this step's model override (step.model > global resolved model)
					const stepModel = resolveStepModel(ctx, merged.model, subagentModel);
					const policySnapshot =
						unit?.policy?.active && unit.policyEffective
							? buildRunPolicySnapshot({
									model: `${stepModel.provider}/${stepModel.id}`,
									effective: unit.policyEffective,
							  })
							: undefined;

					// Substitute {<id>} and {<id>.<dot.path>} placeholders (fail-closed on missing dot-path).
					const interpolated = interpolateGraphTask(merged.task, upstreamMap, knownNodeIds);
					if (!interpolated.ok) {
						return {
							id: graphTask.id,
							failed: true,
							result: {
								task: merged.task,
								label: merged.label,
								exitCode: 1,
								messages: [],
								stderr: "",
								usage: { ...EMPTY_USAGE },
								errorMessage: interpolated.error,
								errorCategory: "exit_error" as const,
							} satisfies SubTaskResult,
						};
					}
					merged.task = interpolated.task;

					// Acquire concurrency slot — issue #114: per-unit priority wins the
					// slot; the call-level graphPriority is the fallback.
					const acquired = await acquireSlot(
						state,
						ctx,
						signal,
						merged.priority ?? graphPriority,
						unit?.policy,
					);
					if (!acquired) {
						return {
							id: graphTask.id,
							failed: true,
							result: {
								task: merged.task,
								label: merged.label,
								exitCode: 1,
								messages: [],
								stderr: "",
								usage: { ...EMPTY_USAGE },
								errorMessage: "Cancelled while waiting for concurrency slot",
								errorCategory: "aborted" as const,
							} satisfies SubTaskResult,
						};
					}

					const subagentId = graphTask.id;
					intercom.register(subagentId);

					// Issue #434: the unit projection of the dispatch pre-flight, applied
					// after this node's slot is held (a node cancelled above never
					// reaches here) and BEFORE `createUnitRun` below, so the retry
					// snapshot records the dropped deadline (ADR 0009).
					const declaredTimeout = merged.timeout;
					applyUnitShapeGuard(ctx, guard, subTaskParams, merged);
					const timeoutDropped = declaredTimeout !== undefined && merged.timeout === undefined;
					const unitTimeout = timeoutDropped
						? unit?.policy?.maxTimeoutMs?.value
						: (unit?.effectiveTimeout ?? merged.timeout);

					// Issue #133: status-bar breakdown — the node's dispatch-wide
					// position (globalNode, not the wave-local nodeIndex) so a later
					// wave reports its true global ordinal.
					state.modeContext = {
						kind: "graph",
						wave: waveIndex,
						totalWaves: waves.length,
						node: globalNode,
						totalNodes: graphTasks.length,
					};

					// Issue #133: per-node run entry — mirrors runParallelMode's
					// per-unit block (issue #119): the runId doubles as the live id,
					// so sweepStaleLiveSubagents finds a 'running' record for every
					// foreground live entry (the #130 invariant gap that swept
					// graph/chain entries immediately).
					const graphSandboxMeta =
						unitSandbox !== "none" || policySnapshot
							? {
									...(unitSandbox !== "none"
										? {
												sandbox: unitSandbox,
												sandboxNetwork: unitSandboxNetwork,
												sandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
											}
										: {}),
									...(policySnapshot ? { policy: policySnapshot } : {}),
									originalParamsSandbox: originalSandboxForRetry,
								}
							: undefined;
					const { runId, run } = createUnitRun(
						merged,
						stepModel,
						graphPriority,
						globalParams.resolvedPreset?.name,
						state.config.recovery,
						graphSandboxMeta,
					);
					state.persistRun(pi, run, "unit");

					// R2: Prune old run entries if history exceeds limit
					pruneHistoryIfNeeded(state, ctx, log);

					// Register for live monitor — graph nodes now appear in the
					// drill-in under the runId with their per-unit priority
					// (issue #133 single identity, mirrors parallel mode's issue
					// #119 registration). A FRESH runId per node: subagentSessions
					// is host-global, so raw graph-task ids would collide across
					// concurrent graph runs (the intercom namespace is per-run and
					// stays untouched).
					// Issue #423: the merged timeout rides along as the display deadline.
					registerLiveRun(state, run, ctx, undefined, unitTimeout);

					const leafPolicy: WorktreePolicy = globalParams.resolvedDryRun
						? "diff-and-discard"
						: (globalParams.resolvedWorktreePolicy ?? "keep-branch");
					const nodeWorktreePolicy: WorktreePolicy = isLeaf ? leafPolicy : "keep-branch";
					let worktreeHandle: WorktreeHandle | undefined;
					let nodeSuccess = false;
					try {
						if (unitGitMode === "worktree" && unitRepoRoot) {
							const parents = (graphTask.dependsOn ?? [])
								.map((depId) => ({ id: depId, git: nodeGitMap.get(depId) }))
								.filter(
									(entry): entry is { id: string; git: { repoRoot: string; commitSha: string; workBranch?: string } } =>
										entry.git !== undefined && entry.git.repoRoot === unitRepoRoot,
								)
								.sort((a, b) => a.id.localeCompare(b.id));
							worktreeHandle = prepareWorktreeRun({
								runId,
								repoRoot: unitRepoRoot,
								hostCwd: nodeCwd,
								kind: "foreground",
								worktreePolicy: nodeWorktreePolicy,
								...(globalParams.resolvedDryRun && isLeaf ? { dryRun: true } : {}),
								...(parents.length > 0 ? { baseRef: parents[0].git.commitSha } : {}),
								owner: run.owner ?? currentProcessOwner(),
								log,
							});
							if (parents.length > 1) {
								const joinRes = mergeParentsIntoWorktree(
									worktreeHandle,
									parents.slice(1).map((p) => ({ id: p.id, ref: p.git.commitSha })),
									undefined,
									log,
								);
								if (!joinRes.ok) {
									const conflictResult: SubagentResult = {
										exitCode: 1,
										messages: [],
										stderr: joinRes.error,
										usage: { ...EMPTY_USAGE },
										errorMessage: joinRes.error,
										worktreeOutcome: "merge-conflict (rolled back)",
									};
									finalizeUnitRun(state, pi, ctx, run, conflictResult, log);
									return {
										id: graphTask.id,
										failed: true,
										result: {
											task: merged.task,
											label: merged.label,
											...toSubTaskResult(conflictResult, nodeCwd),
										} satisfies SubTaskResult,
									};
								}
							}
							trackBranch(allTrackedBranches, unitRepoRoot, worktreeHandle.workBranch);
							if (!isLeaf) trackBranch(intermediateBranches, unitRepoRoot, worktreeHandle.workBranch);
						}

						const childCwd = worktreeHandle ? worktreeHandle.effectiveCwd : nodeCwd;
						const effectiveOutputFile = worktreeHandle
							? reanchorOutputFile(nodeCwd, unit?.outputFile ?? merged.outputFile, worktreeHandle.effectiveCwd)
							: merged.outputFile;

						// Build system prompt (after re-anchoring outputFile when in a worktree).
						const subagentPrompt = buildSubagentPrompt(
							basePrompt,
							merged.inheritSP,
							merged.customSP,
							effectiveOutputFile,
							unitToolOptions?.tools,
							globalParams.resolvedPreset?.promptGuideline,
							merged.outputSchema,
							unitToolOptions?.tools !== undefined && unitToolOptions.tools.length === 0,
						);

						// Wrap onUpdate for per-node progress — also feed the live
						// monitor so the drill-in streams output instead of showing
						// "waiting for first output…" (mirrors parallel mode's
						// taskOnUpdate).
						const stepOnUpdate = makeLiveOnUpdate(state, runId, onUpdate);

						const waveSpan = startSpan("workflow.wave", {
							parent: currentTraceContext(),
							attributes: {
								"brl.workflow.kind": "graph",
								"brl.workflow.node": graphTask.id,
							},
						});
						let result: SubagentResult;
						try {
							result = await runSubagent(
							childCwd,
							subagentPrompt,
							stepModel,
							merged.thinkingLevel,
							merged.task,
							signal,
							stepOnUpdate,
							unitToolOptions,
							unitTimeout,
							getFinalOutput,
							log,
							currentDepth + 1,
							intercom,
							subagentId,
							run.childMarker,
							// Issue #511 (U2): the run record's id names the scratch directory.
							run.id,
							unitSandbox !== "none"
								? {
										sandbox: unitSandbox,
										network: unitSandboxNetwork,
										readOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
										repoRoot: worktreeHandle?.repoRoot ?? unitRepoRoot,
										projectRoot: nodeCwd,
										sharedLinks: worktreeHandle?.sharedLinks,
										conductorCwd: ctx.cwd,
									}
								: undefined,
							merged.outputSchema
								? {
										schema: merged.outputSchema,
										...(effectiveOutputFile ? { outputFile: effectiveOutputFile } : {}),
									}
								: undefined,
							{
								state,
								ctx,
								effectiveSessionLimit: unitEffectiveSessionLimit,
								...((unit?.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd) !== undefined
									? { maxRunCostUsd: unit?.policyEffective?.maxRunCostUsd ?? merged.maxRunCostUsd }
									: {}),
								...((unit?.policyEffective?.maxTokens ?? merged.maxTokens) !== undefined
									? { maxTokens: unit?.policyEffective?.maxTokens ?? merged.maxTokens }
									: {}),
							},
							(() => {
								const runtime = runtimePolicyFromEffective(unit?.policyEffective);
								return runtime ? { ...runtime, cwd: childCwd } : undefined;
							})(),
							waveSpan.context,
						);
						} finally {
							waveSpan.end();
						}

						let nodeCommitSha: string | undefined;
						if (worktreeHandle) {
							const wtSettled = await settleWorktreeRun(worktreeHandle, {
								policy: nodeWorktreePolicy,
								failed: isSubagentError(result),
								aborted: isAbortedRun(result),
								commitMessage: `brl-subagent ${runId}: graph node ${graphTask.id}`,
								log,
							});
							result.gitBranch = wtSettled.gitBranch;
							result.gitDiff = wtSettled.gitDiff;
							result.worktreeOutcome = wtSettled.worktreeOutcome;
							nodeCommitSha = wtSettled.commitSha;
							if (globalParams.resolvedDryRun && isLeaf) {
								result.dryRun = true;
								if (result.gitDiff) result.diffFiles = parseDiff(result.gitDiff);
							}
						}

						// One shared field mapping — issue #376/D3 (the graph literal was a
						// third copy of it).
						const subTaskResult: SubTaskResult = {
							task: merged.task,
							label: merged.label,
							// Issue #474: probed at THIS node's own cwd.
							...toSubTaskResult(result, nodeCwd),
						};

						// Issue #133: finalize the per-node run entry — status, duration,
						// cost, tokens and sanitized output land on the entry (mirrors
						// parallel's issue #119 finalize; result carries the
						// SubagentResult shape finalizeRunRecord expects, errorCategory
						// included).
						finalizeUnitRun(state, pi, ctx, run, result, log);
						// Issue #137: the node's real success — the status bar's
						// "N failed" count reflects the true outcome (same check as
						// the aggregate chainSuccess).
						nodeSuccess = !isSubagentError(result);

						return {
							id: graphTask.id,
							failed: !nodeSuccess,
							...(nodeCommitSha && unitRepoRoot
								? { git: { repoRoot: unitRepoRoot, commitSha: nodeCommitSha, workBranch: result.gitBranch } }
								: {}),
							result: subTaskResult,
						};
					} catch (err) {
						if (worktreeHandle && !worktreeHandle.settled) {
							try {
								settleWorktreeRunSync(worktreeHandle, {
									policy: nodeWorktreePolicy,
									failed: true,
									commitMessage: `brl-subagent ${runId}: graph node ${graphTask.id} crash recovery`,
									log,
								});
							} catch {
								// Preserve original crash error.
							}
						}
						// Issue #133 (mirrors the #119 R1/C1 discipline): crash-protected
						// — a post-spawn throw must finalize the run entry as failed AND
						// release the live entry, or the persisted record stays
						// 'running' forever and the sweep treats the ghost as live.
						// finalizeLiveSubagent is idempotent; the rethrow keeps
						// Promise.allSettled semantics (a failing node must NOT cancel
						// sibling nodes in the wave).
						finalizeUnitRunCrash(state, pi, run, err, "Graph node", nodeCwd, log, {
							id: graphTask.id,
						});
					} finally {
						releaseSlot(state, nodeSuccess, ctx);
					}
				});

				const waveResults = await Promise.allSettled(wavePromises);
				const graphWaveTasks: SubTaskResult[] = [];

				for (const [nodeIndex, settled] of waveResults.entries()) {
					if (settled.status === "fulfilled") {
						const val = settled.value;
						resultMap.set(val.id, val.result);
						graphWaveTasks.push(val.result);
						if (val.failed) {
							failedOrSkippedIds.add(val.id);
						} else {
							upstreamMap.set(val.id, {
								finalOutput: getFinalOutput(val.result.messages),
								...(val.result.structuredOutput !== undefined
									? { structuredOutput: val.result.structuredOutput }
									: {}),
							});
							if (val.git) nodeGitMap.set(val.id, val.git);
						}
					} else {
						log.error("Graph wave task rejected", { error: String(settled.reason) });
						// Issue #474: the rejected node keeps its place in the wave as a
						// FAILED row — a dropped row made a crashed node read as an
						// absent one, and the aggregate could settle `done`.
						const node = wave[nodeIndex];
						failedOrSkippedIds.add(node.id);
						graphWaveTasks.push(
							rejectedUnitResult(
								node.task,
								node.label,
								nodeCwds.get(node.id) ?? resolvedCwd,
								settled.reason,
							),
						);
					}
				}

				const graphWave: GraphWave = {
					waveIndex,
					tasks: graphWaveTasks,
					parallel: isParallel,
				};
				allWaves.push(graphWave);

				// Emit progress update
				onUpdate?.({
					details: undefined,
					content: [
						{
							type: "text" as const,
							text: `Graph wave ${waveIndex}/${waves.length} completed`,
						},
					],
				});
			}

			// Compute final aggregates
			const allResults = allWaves.flatMap((w) => w.tasks);
			const totalInput = allResults.reduce((s, r) => s + r.usage.input, 0);
			const totalOutput = allResults.reduce((s, r) => s + r.usage.output, 0);
			const totalCost = allResults.reduce((s, r) => s + r.usage.cost, 0);
			const totalTurns = allResults.reduce((s, r) => s + r.usage.turns, 0);

			chainSuccess = countSubagentOutcomes(allResults).failed === 0;

			// D4: dryRun unconditionally discards ALL branches; clean non-dryRun prunes intermediate branches only.
			if (globalParams.resolvedDryRun) {
				for (const [repoRoot, branches] of allTrackedBranches) {
					pruneIntermediateBranches(repoRoot, branches, undefined, log);
				}
			} else if (chainSuccess) {
				for (const [repoRoot, branches] of intermediateBranches) {
					pruneIntermediateBranches(repoRoot, branches, undefined, log);
				}
			}

			const graphDetails: GraphDetails = {
				mode: "graph",
				waves: allWaves,
				totalInput,
				totalOutput,
				totalCost,
				totalTurns,
			};

			// R1: Record circuit breaker outcome
			if (chainSuccess) {
				state.recordSuccess();
			} else {
				state.recordFailure();
			}

			log.info("Graph completed", {
				totalTasks: graphTasks.length,
				waves: allWaves.length,
				totalInput,
				totalOutput,
				totalCost,
			});

			// Issue #133: one aggregate run entry per graph dispatch — fresh id,
			// persisted ONCE as done (no live entry: the drill-in shows the
			// per-node entries while running; the aggregate is a post-hoc audit
			// summary). Fields come from the dispatch-level resolved values and
			// the aggregate totals; startedAt is the mode-entry timestamp.
			const graphAggregateRun: SubagentRun = {
				id: crypto.randomUUID(),
				task: `Graph dispatch: ${graphTasks.length} tasks in ${allWaves.length} waves`,
				label: globalParams.label ?? "graph",
				// Issue #133: persist the ACTUAL outcome — "failed" when any node
				// failed (chainSuccess === false), "done" otherwise.
				status: chainSuccess ? "done" : "failed",
				model: `${subagentModel.provider}/${subagentModel.id}`,
				thinkingLevel: globalParams.thinkingLevel,
				priority: graphPriority,
				startedAt: graphModeStartedAt,
				finishedAt: new Date().toISOString(),
				durationMs: Date.now() - new Date(graphModeStartedAt).getTime(),
				cost: totalCost,
				tokensIn: totalInput,
				tokensOut: totalOutput,
				outputSummary: capOutput(JSON.stringify(graphDetails, null, 2)),
				...(pro.policy.active
					? { policy: buildRunPolicySnapshot({ model: modelStr, effective: pro.policyEffective }) }
					: {}),
			};
			state.persistRun(pi, graphAggregateRun);

			// Per-node validation warnings ride the result, prefixed with their
			// node id (issue #222), after the JSON payload — empty renders
			// nothing so warning-free results stay byte-identical.
			return {
				content: [
					{
						type: "text" as const,
						text:
							JSON.stringify(graphDetails, null, 2) +
							formatValidationWarnings(nodeWarnings) +
							formatPolicyNotesFor(nodePass.units.map((u) => u.policyEffective?.applied ?? [])),
					},
				],
				details: graphDetails,
			};
		} catch (err) {
			if (globalParams.resolvedDryRun) {
				for (const [repoRoot, branches] of allTrackedBranches) {
					pruneIntermediateBranches(repoRoot, branches, undefined, log);
				}
			}
			// F7 (issue #65): err.message may embed absolute paths — sanitize
			// BEFORE it reaches the main agent's context (tool result content +
			// details.errorMessage). resolvedCwd is the validated subagent cwd.
			const result = buildCrashResult("Graph mode", err, resolvedCwd);
			log.error("Graph mode crashed", { error: result.details.errorMessage });
			return result;
		} finally {
			// Issue #133: clear the status-bar mode breakdown — the dispatch is
			// over (success or outer-catch crash).
			state.modeContext = undefined;
			releaseSlot(state, chainSuccess, ctx);
		}
	}

	return { runChainMode, runParallelMode, runGraphMode, resolveStepModel, applyUnitShapeGuard };
}
