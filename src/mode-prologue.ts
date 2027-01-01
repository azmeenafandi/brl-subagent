// Purpose: The batch-mode prologue (cost → depth → resolve → targets → preflight → H1), one call per foreground batch handler.
/**
 * Batch-mode prologue (issue #379, the D1 cluster).
 *
 * `runChainMode`, `runParallelMode` and `runGraphMode` open with the SAME six
 * gates in the SAME order:
 *
 *     [graph only: DAG validation]  →  cost  →  depth  →  resolve params
 *        →  mode-level target validation  →  pre-flight  →  H1
 *
 * That sequence used to be copied into each handler (~110 lines × 3). This
 * module owns it once. The per-mode differences are parameters, not forks:
 *
 *   - `label`    — the warning/log lead: "Chain" → "Chain delegation" (cost
 *                  and depth logs), "Chain pre-flight check failed", "Chain
 *                  pre-task validation warnings/failed";
 *   - `units`    — the cost estimate's multiplier (IN2: the declared unit
 *                  count for chain/parallel/graph — never a wave count);
 *   - `beforeCost` — graph's DAG validation, the ONE hook that must run before
 *                  the cost gate (IN1 boundary: a malformed graph is rejected
 *                  before the session spends anything).
 *
 * Deliberately NOT here:
 *
 *   - the per-unit pre-pass (`validateUnitPrePass`, prelude.ts) — each handler
 *     CALLS it at its own position, because that position is part of the
 *     contract (IN8: chain/parallel before model resolution, graph after the
 *     circuit check and the topological sort);
 *   - the model tail (`resolveModeModel`, prelude.ts) — same reason: graph
 *     resolves the model before its per-node pass, chain/parallel after;
 *   - the single foreground path and the two background paths — they are a
 *     different gate sequence (design note §2.1; IN1/IN3/IN6), so forcing
 *     them through this skeleton would normalise their order.
 *
 * The gate functions are imported from `prelude.ts` (not re-implemented), so
 * the existing suite's call-through wrappers still observe each gate at the
 * same point in the sequence.
 */

import type { Logger } from "./logging";
import type { SessionState } from "./state";
import type { ToolResult } from "./types";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveSubagentParams, type ResolveInputParams } from "./params";
import { getCurrentDepth } from "./sanitize";
import { preflightCheck } from "./preflight";
import {
	depthLimitRejection,
	evaluatePolicyForDispatch,
	gateSessionCost,
	invalidDryRunRejection,
	invalidBudgetCapsRejection,
	invalidOutputSchemaRejection,
	invalidSandboxRejection,
	loadDispatchPolicy,
	policyCwdForDispatch,
	rejection,
	runPreTaskValidation,
	validateDelegationTargets,
	validateSandboxPreflight,
} from "./prelude";
import { derivePolicyExplicitFlags, effectiveMaxDepth, type EffectivePolicy, type EvaluatedDispatch } from "./policy";

/** The params object the shared resolver consumes (`ResolveInputParams`,
 * params.ts) — the same type the background and single paths pass. */
export interface ModePrologueInput {
	params: ResolveInputParams;
	state: SessionState;
	ctx: ExtensionContext;
	log: Logger;
	/** Mode name, used as the warning/log lead: "Chain" | "Parallel" | "Graph". */
	label: string;
	/** Dispatch shape (defaults from `label` when omitted). */
	shape?: "chain" | "parallel" | "graph";
	/** Units this dispatch would spawn — the cost estimate's multiplier (IN2). */
	units: number;
	/** True when any unit declares its own outputSchema (per-unit contract sink). */
	hasPerUnitOutputSchema?: boolean;
	/**
	 * Mode-specific validation that MUST run before the cost gate. Graph uses
	 * it for `validateGraph`; chain/parallel pass nothing. Returns the
	 * rejection to surface, or `undefined` when the mode's precondition holds.
	 */
	beforeCost?: () => ToolResult<undefined> | undefined;
}

/** The resolved dispatch the handlers build on (IN4: resolved exactly once). */
export type ModeGlobalParams = ReturnType<typeof resolveSubagentParams>;

export type ModePrologueOutcome =
	| { ok: false; error: ToolResult<undefined> }
	| {
			ok: true;
			globalParams: ModeGlobalParams;
			resolvedCwd: string;
			/** The depth the depth gate measured — every unit spawns at `+ 1`. */
			currentDepth: number;
			/** #704: dispatch-level loaded policy and mode-level evaluation. */
			policy: EffectivePolicy;
			policyEffective: EvaluatedDispatch;
		};

/**
 * Run the batch-mode prologue. Returns the resolved params + validated cwd on
 * success, or the first gate's rejection in the verbatim wording the suites
 * pin. Gate order is the invariant (IN1/IN3/IN4/IN5/IN6/IN7): `beforeCost` →
 * cost → depth → resolve → targets → preflight → H1.
 */
export function runModePrologue(input: ModePrologueInput): ModePrologueOutcome {
	const { params, state, ctx, log, label, units, beforeCost } = input;

	// 0. Mode precondition (graph: DAG validation) — before the cost gate.
	const preCost = beforeCost?.();
	if (preCost) return { ok: false, error: preCost };

	// 0a2. Issue #737: invalid per-run budget caps rejected before cost/spawn.
	const budgetInvalid = invalidBudgetCapsRejection({
		maxRunCostUsd: params.maxRunCostUsd,
		maxTokens: params.maxTokens,
	});
	if (budgetInvalid) return { ok: false, error: budgetInvalid };

	// 0b. Explicit invalid sandbox mode rejected before cost/spawn.
	const sandboxInvalid = invalidSandboxRejection(params.sandbox);
	if (sandboxInvalid) return { ok: false, error: sandboxInvalid };

	// 0c. dryRun conflicts (explicit gitMode none/branch, chain/graph) rejected pre-spawn.
	const shape = input.shape ?? (label.toLowerCase() === "parallel" ? "parallel" : label.toLowerCase() === "graph" ? "graph" : "chain");
	const dryRunInvalid = invalidDryRunRejection({ dryRun: params.dryRun, gitMode: params.gitMode, shape });
	if (dryRunInvalid) return { ok: false, error: dryRunInvalid };

	// 0d. #704: load policy fresh for this dispatch before cost/depth gates.
	const loadedPolicy = loadDispatchPolicy(policyCwdForDispatch(params.cwd, ctx.cwd));
	if (!loadedPolicy.ok) return { ok: false, error: loadedPolicy.error };

	// 1. Session cost gate (R5) — the first gate of every batch mode.
	const costError = gateSessionCost({
		state,
		ctx,
		log,
		units,
		label: `${label} delegation`,
		policy: loadedPolicy.policy,
	});
	if (costError) return { ok: false, error: costError };

	// 2. Recursion depth gate (IN3) — absent from the background paths by
	//    design (they spawn in-process SDK sessions, which do not stamp the
	//    depth env key); pinning the asymmetry, not "fixing" it here.
	const currentDepth = getCurrentDepth();
	const effectiveDepth = effectiveMaxDepth(state.config.maxSubagentDepth, loadedPolicy.policy).value;
	if (currentDepth >= effectiveDepth) {
		log.warn(`${label} delegation rejected: max depth reached`, {
			currentDepth,
			maxDepth: effectiveDepth,
		});
		return {
			ok: false,
			error: depthLimitRejection(currentDepth, effectiveDepth),
		};
	}

	// 3. Resolve the global params exactly once (IN4).
	const globalParams = resolveSubagentParams(params, state, ctx, log);
	const outputSchemaError = invalidOutputSchemaRejection(globalParams.outputSchema);
	if (outputSchemaError) return { ok: false, error: outputSchemaError };
	const resolvedBudgetError = invalidBudgetCapsRejection({
		maxRunCostUsd: globalParams.maxRunCostUsd,
		maxTokens: globalParams.maxTokens,
	});
	if (resolvedBudgetError) return { ok: false, error: resolvedBudgetError };

	// 4. Mode-level target validation — cwd only. Every unit's own outputFile
	//    is validated by the per-unit pre-pass (IN5); the message bytes are
	//    identical to the inline spelling this replaced.
	const targets = validateDelegationTargets({ ctx, effectiveCwd: globalParams.effectiveCwd });
	if (!targets.ok) return { ok: false, error: targets.error };

	// 4b. #704: mode-level policy evaluation runs before preflight so upgraded
	//     sandbox/gitMode values flow through fail-closed preflight. Write-
	//     qualified rules are deferred to each unit's per-unit pre-pass.
	const modeExplicit = derivePolicyExplicitFlags(
		params,
		globalParams.resolvedPreset,
		globalParams.resolvedDryRun,
	);
	const modeToolOptions = modeExplicit.tools
		? globalParams.toolOptions
		: { tools: [] as string[] };
	const modePolicy = evaluatePolicyForDispatch(loadedPolicy.policy, {
		params,
		preset: globalParams.resolvedPreset,
		resolvedDryRun: globalParams.resolvedDryRun,
		shape,
		isBackground: false,
		sandbox: globalParams.resolvedSandbox,
		sandboxNetwork: globalParams.resolvedSandboxNetwork,
		gitMode: globalParams.resolvedGitMode,
		gitModeExplicit: globalParams.gitModeExplicit,
		timeout: globalParams.timeout,
		...(globalParams.maxRunCostUsd !== undefined ? { maxRunCostUsd: globalParams.maxRunCostUsd } : {}),
		...(globalParams.maxTokens !== undefined ? { maxTokens: globalParams.maxTokens } : {}),
		toolOptions: modeToolOptions,
		outputSchema: globalParams.outputSchema,
		outputContractActive:
			globalParams.outputSchema !== undefined || input.hasPerUnitOutputSchema === true,
		skipWriteQualifiers: true,
	});
	if (!modePolicy.ok) return { ok: false, error: modePolicy.error };
	const modeEffective = modePolicy.effective;

	// 5. Pre-flight checks — fail fast before consuming resources (IN6).
	const pfResult = preflightCheck(targets.cwd);
	if (!pfResult.ok) {
		log.warn(`${label} pre-flight check failed`, { error: pfResult.error });
		return { ok: false, error: rejection(`Pre-flight check failed: ${pfResult.error}`) };
	}

	// 5b. Fail-closed OS sandbox preflight (D6) — applies to all sources (call, preset, config).
	const sbPreflight = validateSandboxPreflight(modeEffective.sandbox, log, { projectRoot: targets.cwd });
	if (!sbPreflight.ok) return { ok: false, error: sbPreflight.error };

	// 6. H1 at mode entry — mode-level params only, never prefixed and never
	//    carrying `force` (IN7). Warnings are logged, not surfaced: the result
	//    warnings come from the per-unit passes.
	const preTask = runPreTaskValidation({
		log,
		label,
		preTask: {
			task: globalParams.task,
			toolOptions: modeExplicit.tools ? modeEffective.toolOptions : globalParams.toolOptions,
			thinkingLevel: globalParams.thinkingLevel,
			gitMode: modeEffective.gitMode,
			outputFile: globalParams.outputFile,
			// Project-local process checks key on the DISPATCH cwd (the project
			// whose manifest opts in).
			cwd: targets.cwd,
		},
	});
	if (preTask.error) return { ok: false, error: preTask.error };

	return {
		ok: true,
		globalParams,
		resolvedCwd: targets.cwd,
		currentDepth,
		policy: loadedPolicy.policy,
		policyEffective: modeEffective,
	};
}
