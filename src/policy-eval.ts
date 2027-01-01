// Purpose: Pure pre-spawn policy evaluator: toolset semantics, model checks, floors/ceilings, and resource caps.

import type { EffectiveDlpPolicy } from "./dlp";
import {
	BUILTIN_TOOL_SET,
	DEFAULT_BUILTIN_TOOLS,
	GIT_MODE_RANK,
	OPAQUE_EXTENSION_TOOLS,
	SANDBOX_RANK,
	WRITE_CAPABILITY_TOOLS,
	type EffectivePolicy,
	type EvaluatedDispatch,
	type PolicyApplication,
	type PolicyEvaluationResult,
	type PolicyExplicitFlags,
	type PolicyRule,
	type PolicyRuleKey,
	type PolicyTier,
} from "./policy-schema";
import { isGitMode, isSandboxMode, type GitMode, type SandboxMode, type SubagentPreset, type SubagentToolOptions } from "./types";
import { DEFAULT_BACKGROUND_DEADLINE_MS } from "./validate";

function dedupe<T>(items: readonly T[]): T[] {
	const seen = new Set<T>();
	const out: T[] = [];
	for (const item of items) {
		if (seen.has(item)) continue;
		seen.add(item);
		out.push(item);
	}
	return out;
}

export interface ToolsetModel {
	/** Known tool names surviving composition (built-ins, plus named non-built-ins under noBuiltinTools). */
	builtins: string[];
	/**
	 * True when extension/custom tools survive composition and cannot be
	 * enumerated by policy. Downstream `--no-builtin-tools` keeps them, so they
	 * may be write-capable and cannot be narrowed by name. An explicit empty
	 * allowlist (`tools: []`) maps to `--no-tools` and yields false.
	 */
	extensionTools: boolean;
}

export function resolveEffectiveToolset(toolOptions?: SubagentToolOptions): ToolsetModel {
	const explicitEmpty = toolOptions?.tools !== undefined && toolOptions.tools.length === 0;
	if (explicitEmpty) return { builtins: [], extensionTools: false };
	const noBuiltins = toolOptions?.noBuiltinTools === true;
	const excluded = new Set(toolOptions?.excludeTools ?? []);
	const base =
		toolOptions?.tools !== undefined
			? dedupe(toolOptions.tools)
			: noBuiltins
				? []
				: [...DEFAULT_BUILTIN_TOOLS];
	const builtins = base.filter(
		(tool) => !excluded.has(tool) && !(noBuiltins && BUILTIN_TOOL_SET.has(tool)),
	);
	return { builtins, extensionTools: noBuiltins };
}

export function effectiveToolset(toolOptions?: SubagentToolOptions): string[] {
	const model = resolveEffectiveToolset(toolOptions);
	return model.extensionTools
		? dedupe([...model.builtins, OPAQUE_EXTENSION_TOOLS])
		: model.builtins;
}

export function hasWriteCapability(toolOptions?: SubagentToolOptions): boolean {
	const model = resolveEffectiveToolset(toolOptions);
	if (model.extensionTools) return true;
	return WRITE_CAPABILITY_TOOLS.some((name) => model.builtins.includes(name));
}

function modelPatternMatches(model: string, pattern: string): boolean {
	const modelNorm = model.trim().toLowerCase();
	const patternNorm = pattern.trim().toLowerCase();
	if (patternNorm.endsWith("/*")) {
		const provider = patternNorm.slice(0, -2);
		const modelProvider = modelNorm.split("/")[0] ?? "";
		return modelProvider === provider;
	}
	return modelNorm === patternNorm;
}

type PolicyViolation = { ok: false; error: string; tier: PolicyTier; rule: PolicyRuleKey };
type RuleOutcome<T> = { ok: true; value: T } | PolicyViolation;

function policyViolation(tier: PolicyTier, rule: PolicyRuleKey, detail: string): PolicyViolation {
	return {
		ok: false,
		error: `Cannot delegate: policy rule '${rule}' (${tier}) ${detail}`,
		tier,
		rule,
	};
}

export function checkPolicyModel(
	policy: EffectivePolicy,
	model: string | undefined,
): { ok: true } | PolicyViolation {
	if (!model) return { ok: true };
	if (policy.deniedModels && policy.deniedModels.value.some((pattern) => modelPatternMatches(model, pattern))) {
		const tier = policy.deniedModels.tier;
		return {
			ok: false,
			error: `Cannot delegate: policy rule 'deniedModels' (${tier}) denies model '${model}'`,
			tier,
			rule: "deniedModels",
		};
	}
	if (
		policy.allowedModels &&
		!policy.allowedModels.value.some((pattern) => modelPatternMatches(model, pattern))
	) {
		const tier = policy.allowedModels.tier;
		return {
			ok: false,
			error: `Cannot delegate: policy rule 'allowedModels' (${tier}) does not allow model '${model}'`,
			tier,
			rule: "allowedModels",
		};
	}
	return { ok: true };
}

export interface EvaluateDispatchPolicyInput {
	policy: EffectivePolicy;
	shape?: "single" | "parallel" | "chain" | "graph";
	isBackground?: boolean;
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	timeout: number | undefined;
	/**
	 * The caller/preset-declared timeout BEFORE normalizeTimeout can drop an
	 * out-of-range value (e.g. >= 2^31-1). Keeps an explicit overflow a refusal
	 * against maxTimeoutMs instead of a silent ceiling adoption.
	 */
	declaredTimeout?: number;
	/** Resolved per-run budget caps (caller/preset value before policy ceilings). */
	maxRunCostUsd?: number;
	maxTokens?: number;
	toolOptions?: SubagentToolOptions;
	model?: string;
	/** Resolved output contract schema; only when present is the internal `submit_output` sink registered. */
	outputSchema?: Record<string, unknown>;
	/** True when any call-level or per-unit output contract activates the internal sink. */
	outputContractActive?: boolean;
	explicit: PolicyExplicitFlags;
	/**
	 * Batch dispatches evaluate write-qualified rules per unit against the unit's
	 * own effective toolset, never against the dispatch-level default toolset.
	 * The mode-level pass sets this so its global rules apply without inventing a
	 * write floor for read-only units.
	 */
	skipWriteQualifiers?: boolean;
}

function recordApplication(
	applied: PolicyApplication[],
	rule: PolicyRuleKey,
	tier: PolicyTier,
	value: unknown,
): void {
	if (!applied.some((entry) => entry.rule === rule && entry.tier === tier)) {
		applied.push({ rule, tier, value });
	}
}

/** Derive caller/preset explicitness (D5: call params and presets explicit; config defaults adopted). */
export function derivePolicyExplicitFlags(
	params: {
		sandbox?: unknown;
		sandboxNetwork?: unknown;
		gitMode?: unknown;
		timeout?: unknown;
		tools?: unknown;
		dryRun?: unknown;
		maxRunCostUsd?: unknown;
		maxTokens?: unknown;
	},
	preset?: Pick<
		SubagentPreset,
		"name" | "sandbox" | "sandboxNetwork" | "timeout" | "tools" | "maxRunCostUsd" | "maxTokens"
	> | null,
	resolvedDryRun = false,
): PolicyExplicitFlags {
	return {
		sandbox: isSandboxMode(params.sandbox) || preset?.sandbox !== undefined,
		sandboxNetwork: params.sandboxNetwork !== undefined || preset?.sandboxNetwork !== undefined,
		gitMode:
			isGitMode(params.gitMode) ||
			preset?.name === "branch" ||
			preset?.name === "none" ||
			params.dryRun === true ||
			resolvedDryRun,
		timeout: params.timeout !== undefined || preset?.timeout !== undefined,
		tools: params.tools !== undefined || preset?.tools !== undefined,
		maxRunCostUsd: params.maxRunCostUsd !== undefined || preset?.maxRunCostUsd !== undefined,
		maxTokens: params.maxTokens !== undefined || preset?.maxTokens !== undefined,
	};
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
	const sa = new Set(a);
	const sb = new Set(b);
	if (sa.size !== sb.size) return false;
	for (const item of sa) if (!sb.has(item)) return false;
	return true;
}

function opaqueToolPolicyViolation(policy: EffectivePolicy): PolicyViolation {
	const rule = policy.allowedTools ?? policy.deniedTools;
	const ruleKey: PolicyRuleKey = policy.allowedTools ? "allowedTools" : "deniedTools";
	return policyViolation(
		rule?.tier ?? "host",
		ruleKey,
		"cannot be enforced on extension/custom tools retained by noBuiltinTools (pass tools: [] to disable them)",
	);
}

/** Rule 1 (D6): refuse explicit disallowed tools; narrow omitted tools to the policy intersection. */
function evaluateToolPolicy(
	input: EvaluateDispatchPolicyInput,
	applied: PolicyApplication[],
): RuleOutcome<SubagentToolOptions | undefined> {
	const { policy } = input;
	const hasToolRules = Boolean(policy.allowedTools || policy.deniedTools);
	if (!hasToolRules) return { ok: true, value: input.toolOptions };

	let toolOptions = input.toolOptions;
	const requestedTools = toolOptions?.tools;
	if (input.explicit.tools) {
		if (requestedTools !== undefined) {
			for (const tool of requestedTools) {
				if (policy.deniedTools?.value.includes(tool)) {
					return policyViolation(
						policy.deniedTools.tier,
						"deniedTools",
						`denies tool '${tool}' (explicitly requested)`,
					);
				}
				// Issue #705 M1: submit_output is an internal contract sink (zero fs/shell
				// capability), never blocked by a policy tool allowlist — but only when the
				// output contract is actually active (call-level or per-unit schema
				// present), so a caller-supplied custom tool that merely reuses the name
				// cannot evade allowedTools.
				const outputContractActive =
					input.outputContractActive ?? input.outputSchema !== undefined;
				const isInternalContractSink = outputContractActive && tool === "submit_output";
				if (
					!isInternalContractSink &&
					policy.allowedTools &&
					!policy.allowedTools.value.includes(tool)
				) {
					return policyViolation(
						policy.allowedTools.tier,
						"allowedTools",
						`does not allow tool '${tool}' (explicitly requested)`,
					);
				}
			}
		}
		if (resolveEffectiveToolset(toolOptions).extensionTools) {
			// Explicit tools plus noBuiltinTools still keeps extension/custom tools
			// downstream; a policy tool ceiling cannot be verified for them. Keyed
			// on extensionTools regardless of whether tools is present so an
			// explicit flag with toolOptions.tools undefined cannot pass vacuously.
			return opaqueToolPolicyViolation(policy);
		}
		return { ok: true, value: toolOptions };
	}

	const model = resolveEffectiveToolset(toolOptions);
	if (model.extensionTools) {
		// Omitted tools under noBuiltinTools resolve to an unenumerable extension/
		// custom toolset. Narrowing can only be enforced by disabling all tools
		// (tools: [] maps to --no-tools), never by pretending the set is empty.
		if (policy.allowedTools) {
			recordApplication(applied, "allowedTools", policy.allowedTools.tier, policy.allowedTools.value);
		}
		if (policy.deniedTools) {
			recordApplication(applied, "deniedTools", policy.deniedTools.tier, policy.deniedTools.value);
		}
		toolOptions = { ...(toolOptions ?? {}), tools: [] };
		return { ok: true, value: toolOptions };
	}

	const beforePolicy = model.builtins;
	let narrowed = beforePolicy.filter((tool) => {
		if (policy.deniedTools?.value.includes(tool)) return false;
		if (policy.allowedTools && !policy.allowedTools.value.includes(tool)) return false;
		return true;
	});
	// Pi's `edit` tool depends on `write`: an allowlist that keeps `edit` without
	// `write` makes every tool fail to resolve at runtime.
	if (narrowed.includes("edit") && !narrowed.includes("write")) {
		narrowed = narrowed.filter((tool) => tool !== "edit");
	}
	if (!sameStringSet(narrowed, beforePolicy)) {
		toolOptions = { ...(toolOptions ?? {}), tools: narrowed };
		const deniedRemoved = policy.deniedTools
			? beforePolicy.some((tool) => policy.deniedTools?.value.includes(tool))
			: false;
		const allowedRemoved = policy.allowedTools
			? beforePolicy.some((tool) => !policy.allowedTools?.value.includes(tool))
			: false;
		if (policy.allowedTools && allowedRemoved) {
			recordApplication(applied, "allowedTools", policy.allowedTools.tier, policy.allowedTools.value);
		}
		if (policy.deniedTools && deniedRemoved) {
			recordApplication(applied, "deniedTools", policy.deniedTools.tier, policy.deniedTools.value);
		}
	}
	return { ok: true, value: toolOptions };
}

/** Rule 2: sandbox floors (global always; write-qualified only for write-capable tasks). */
function applySandboxFloor(
	rule: PolicyRuleKey,
	entry: PolicyRule<SandboxMode> | undefined,
	sandbox: SandboxMode,
	explicitSandbox: boolean,
	applied: PolicyApplication[],
): RuleOutcome<SandboxMode> {
	if (!entry) return { ok: true, value: sandbox };
	if (SANDBOX_RANK[sandbox] >= SANDBOX_RANK[entry.value]) return { ok: true, value: sandbox };
	if (explicitSandbox) {
		return policyViolation(
			entry.tier,
			rule,
			`requires sandbox '${entry.value}' or stronger; caller explicitly requested '${sandbox}'`,
		);
	}
	recordApplication(applied, rule, entry.tier, entry.value);
	return { ok: true, value: entry.value };
}

function evaluateSandboxFloors(
	policy: EffectivePolicy,
	sandbox: SandboxMode,
	explicitSandbox: boolean,
	writeQualified: boolean,
	applied: PolicyApplication[],
): RuleOutcome<SandboxMode> {
	const globalFloor = applySandboxFloor(
		"minSandbox",
		policy.minSandbox,
		sandbox,
		explicitSandbox,
		applied,
	);
	if (!globalFloor.ok || !writeQualified) return globalFloor;
	return applySandboxFloor(
		"minSandboxForWrites",
		policy.minSandboxForWrites,
		globalFloor.value,
		explicitSandbox,
		applied,
	);
}

/** Rule 3: allowSandboxNetwork false wins. */
function evaluateSandboxNetwork(
	policy: EffectivePolicy,
	sandboxNetwork: boolean,
	explicitSandboxNetwork: boolean,
	applied: PolicyApplication[],
): RuleOutcome<boolean> {
	if (policy.allowSandboxNetwork?.value !== false || sandboxNetwork !== true) {
		return { ok: true, value: sandboxNetwork };
	}
	if (explicitSandboxNetwork) {
		return policyViolation(
			policy.allowSandboxNetwork.tier,
			"allowSandboxNetwork",
			"forbids sandboxNetwork true; caller explicitly requested true",
		);
	}
	recordApplication(applied, "allowSandboxNetwork", policy.allowSandboxNetwork.tier, false);
	return { ok: true, value: false };
}

interface GitModeOutcome {
	gitMode: GitMode;
	gitModeExplicit: boolean;
	gitModeRule?: { rule: PolicyRuleKey; tier: PolicyTier };
}

/** Rule 4: git mode write floor + allowed/denied lists. */
function evaluateGitModeRules(
	policy: EffectivePolicy,
	shape: EvaluateDispatchPolicyInput["shape"],
	isBackground: boolean | undefined,
	gitModeInput: GitMode,
	explicitInput: boolean,
	writeQualified: boolean,
	applied: PolicyApplication[],
): RuleOutcome<GitModeOutcome> {
	let gitMode = gitModeInput;
	let gitModeExplicit = explicitInput;
	let gitModeRule: { rule: PolicyRuleKey; tier: PolicyTier } | undefined;
	const requiredRule = writeQualified ? policy.requiredGitModeForWrites : undefined;
	const hasGitRules = Boolean(requiredRule || policy.allowedGitModes || policy.deniedGitModes);
	if (!hasGitRules) return { ok: true, value: { gitMode, gitModeExplicit } };
	const satisfiesRequired = (mode: GitMode): boolean =>
		requiredRule ? GIT_MODE_RANK[mode] >= GIT_MODE_RANK[requiredRule.value] : true;
	const satisfiesLists = (mode: GitMode): boolean =>
		!policy.deniedGitModes?.value.includes(mode) &&
		(!policy.allowedGitModes || policy.allowedGitModes.value.includes(mode));
	const shapeAllows = (mode: GitMode): boolean =>
		!(mode === "branch" && shape === "parallel" && isBackground === true);
	const shapeLabel = shape ?? "this";

	if (gitModeExplicit) {
		if (requiredRule && !satisfiesRequired(gitMode)) {
			return policyViolation(
				requiredRule.tier,
				"requiredGitModeForWrites",
				`requires gitMode '${requiredRule.value}' or stricter for write-capable dispatches; caller explicitly requested '${gitMode}'`,
			);
		}
		if (policy.deniedGitModes?.value.includes(gitMode)) {
			return policyViolation(
				policy.deniedGitModes.tier,
				"deniedGitModes",
				`denies gitMode '${gitMode}' (explicitly requested)`,
			);
		}
		if (policy.allowedGitModes && !policy.allowedGitModes.value.includes(gitMode)) {
			return policyViolation(
				policy.allowedGitModes.tier,
				"allowedGitModes",
				`does not allow gitMode '${gitMode}' (explicitly requested)`,
			);
		}
		return { ok: true, value: { gitMode, gitModeExplicit } };
	}

	const satisfiesAll = (mode: GitMode): boolean =>
		satisfiesRequired(mode) && satisfiesLists(mode) && shapeAllows(mode);
	if (satisfiesAll(gitMode)) {
		if (requiredRule && gitMode === "worktree") {
			// Policy mandates a write-capable git floor and the session default already
			// provides 'worktree': mark it explicit so worktree preflight fails closed
			// (non-git / unborn HEAD) instead of silently falling back to 'none'.
			return {
				ok: true,
				value: { gitMode, gitModeExplicit: true, gitModeRule: { rule: "requiredGitModeForWrites", tier: requiredRule.tier } },
			};
		}
		return { ok: true, value: { gitMode, gitModeExplicit } };
	}

	const candidates: readonly GitMode[] = ["none", "branch", "worktree"];
	const chosen = candidates.find((mode) => satisfiesAll(mode));
	if (!chosen) {
		if (requiredRule && !shapeAllows(requiredRule.value)) {
			return policyViolation(
				requiredRule.tier,
				"requiredGitModeForWrites",
				`requires gitMode '${requiredRule.value}' for write-capable dispatches, which is not supported with ${shapeLabel} mode`,
			);
		}
		if (requiredRule && policy.deniedGitModes?.value.includes(requiredRule.value)) {
			return policyViolation(
				policy.deniedGitModes.tier,
				"deniedGitModes",
				`denies gitMode '${requiredRule.value}' required by requiredGitModeForWrites`,
			);
		}
		if (
			requiredRule &&
			policy.allowedGitModes &&
			!policy.allowedGitModes.value.includes(requiredRule.value)
		) {
			return policyViolation(
				policy.allowedGitModes.tier,
				"allowedGitModes",
				`does not allow gitMode '${requiredRule.value}' required by requiredGitModeForWrites`,
			);
		}
		if (policy.deniedGitModes && candidates.every((mode) => policy.deniedGitModes?.value.includes(mode))) {
			return policyViolation(
				policy.deniedGitModes.tier,
				"deniedGitModes",
				"leaves no permitted gitMode for this dispatch",
			);
		}
		if (policy.allowedGitModes) {
			return policyViolation(
				policy.allowedGitModes.tier,
				"allowedGitModes",
				"leaves no permitted gitMode for this dispatch",
			);
		}
		if (requiredRule) {
			return policyViolation(
				requiredRule.tier,
				"requiredGitModeForWrites",
				"leaves no permitted gitMode for this dispatch",
			);
		}
		return policyViolation("host", "allowedGitModes", "leaves no permitted gitMode for this dispatch");
	}

	const previous = gitMode;
	gitMode = chosen;
	gitModeExplicit = true;
	if (requiredRule && !satisfiesRequired(previous)) {
		recordApplication(applied, "requiredGitModeForWrites", requiredRule.tier, requiredRule.value);
		gitModeRule = { rule: "requiredGitModeForWrites", tier: requiredRule.tier };
	}
	if (policy.deniedGitModes?.value.includes(previous)) {
		recordApplication(applied, "deniedGitModes", policy.deniedGitModes.tier, policy.deniedGitModes.value);
		gitModeRule ??= { rule: "deniedGitModes", tier: policy.deniedGitModes.tier };
	}
	if (policy.allowedGitModes && !policy.allowedGitModes.value.includes(previous)) {
		recordApplication(applied, "allowedGitModes", policy.allowedGitModes.tier, policy.allowedGitModes.value);
		gitModeRule ??= { rule: "allowedGitModes", tier: policy.allowedGitModes.tier };
	}
	return {
		ok: true,
		value: { gitMode, gitModeExplicit, ...(gitModeRule ? { gitModeRule } : {}) },
	};
}

/** Rule 5b: per-run budget ceilings from Policy v2 (explicit overflow refuses, omitted adopts). */
function evaluateBudgetCeiling(
	ruleKey: "maxRunCostUsd" | "maxTokens",
	rule: PolicyRule<number> | undefined,
	value: number | undefined,
	explicit: boolean,
	applied: PolicyApplication[],
): RuleOutcome<number | undefined> {
	if (!rule) return { ok: true, value };
	if (explicit && value !== undefined && value > rule.value) {
		const unit = ruleKey === "maxRunCostUsd" ? "USD" : "tokens";
		return policyViolation(
			rule.tier,
			ruleKey,
			`caps ${ruleKey} at ${rule.value} ${unit}; caller explicitly requested ${value}`,
		);
	}
	if (value === undefined) {
		recordApplication(applied, ruleKey, rule.tier, rule.value);
		return { ok: true, value: rule.value };
	}
	if (value > rule.value) {
		recordApplication(applied, ruleKey, rule.tier, rule.value);
		return { ok: true, value: rule.value };
	}
	return { ok: true, value };
}

/**
 * Rule 5c: Policy v2 repo-local path denies need an execution sandbox when bash
 * (or opaque extension tools) survive the effective toolset, so bash cannot
 * bypass file-tool glob denials. Omitted sandbox auto-promotes to "os"; an
 * explicit `sandbox: "none"` refuses pre-spawn naming the tier and rule.
 */
function evaluatePathDenySandbox(
	policy: EffectivePolicy,
	toolOptions: SubagentToolOptions | undefined,
	sandbox: SandboxMode,
	explicitSandbox: boolean,
	applied: PolicyApplication[],
): RuleOutcome<SandboxMode> {
	const readRule =
		policy.deniedReadPaths && policy.deniedReadPaths.value.length > 0
			? policy.deniedReadPaths
			: undefined;
	const writeRule =
		!readRule && policy.deniedWritePaths && policy.deniedWritePaths.value.length > 0
			? policy.deniedWritePaths
			: undefined;
	const ruleKey: PolicyRuleKey | undefined = readRule
		? "deniedReadPaths"
		: writeRule
			? "deniedWritePaths"
			: undefined;
	const rule = readRule ?? writeRule;
	if (!ruleKey || !rule) return { ok: true, value: sandbox };
	if (sandbox !== "none") return { ok: true, value: sandbox };
	const toolset = effectiveToolset(toolOptions);
	const execCapable = toolset.includes("bash") || toolset.includes(OPAQUE_EXTENSION_TOOLS);
	if (!execCapable) return { ok: true, value: sandbox };
	if (explicitSandbox) {
		return policyViolation(
			rule.tier,
			ruleKey,
			`requires an execution sandbox when '${ruleKey}' is active and bash-capable tools are enabled; caller explicitly requested 'none'`,
		);
	}
	recordApplication(applied, ruleKey, rule.tier, "os");
	return { ok: true, value: "os" };
}

/** Rule 5: timeout ceiling (explicit overflow refuses, omitted adopts). */
function evaluateTimeoutCeiling(
	policy: EffectivePolicy,
	timeoutInput: number | undefined,
	declaredTimeout: number | undefined,
	explicitTimeout: boolean,
	isBackground: boolean | undefined,
	applied: PolicyApplication[],
): RuleOutcome<number | undefined> {
	let timeout = timeoutInput;
	const rule = policy.maxTimeoutMs;
	if (!rule) return { ok: true, value: timeout };
	if (explicitTimeout && declaredTimeout !== undefined && declaredTimeout > rule.value) {
		return policyViolation(
			rule.tier,
			"maxTimeoutMs",
			`caps timeout at ${rule.value}ms; caller explicitly requested ${declaredTimeout}ms`,
		);
	}
	if (timeout !== undefined) {
		if (timeout > rule.value) {
			if (explicitTimeout) {
				return policyViolation(
					rule.tier,
					"maxTimeoutMs",
					`caps timeout at ${rule.value}ms; caller explicitly requested ${timeout}ms`,
				);
			}
			timeout = rule.value;
			recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
		}
	} else if (isBackground) {
		const effectiveDefault = Math.min(DEFAULT_BACKGROUND_DEADLINE_MS, rule.value);
		if (effectiveDefault < DEFAULT_BACKGROUND_DEADLINE_MS) {
			timeout = effectiveDefault;
			recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
		}
	} else {
		timeout = rule.value;
		recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
	}
	return { ok: true, value: timeout };
}

/**
 * Pure pre-spawn evaluator. It narrows tools first, computes write capability
 * from the resolved effective toolset, then applies sandbox/git qualifiers, model
 * ceilings, and timeout bounds. Explicit call/preset conflicts refuse; omitted
 * or session-default values adopt the effective floor/ceiling transparently.
 */
export function evaluateDispatchPolicy(input: EvaluateDispatchPolicyInput): PolicyEvaluationResult {
	const { policy } = input;
	const applied: PolicyApplication[] = [];

	const toolOutcome = evaluateToolPolicy(input, applied);
	if (!toolOutcome.ok) return toolOutcome;
	const toolOptions = toolOutcome.value;
	const writeCapability = hasWriteCapability(toolOptions);
	const writeQualified = writeCapability && input.skipWriteQualifiers !== true;

	const sandboxFloorOutcome = evaluateSandboxFloors(
		policy,
		input.sandbox,
		input.explicit.sandbox,
		writeQualified,
		applied,
	);
	if (!sandboxFloorOutcome.ok) return sandboxFloorOutcome;
	const sandboxOutcome = evaluatePathDenySandbox(
		policy,
		toolOptions,
		sandboxFloorOutcome.value,
		input.explicit.sandbox,
		applied,
	);
	if (!sandboxOutcome.ok) return sandboxOutcome;

	const networkOutcome = evaluateSandboxNetwork(
		policy,
		input.sandboxNetwork,
		input.explicit.sandboxNetwork,
		applied,
	);
	if (!networkOutcome.ok) return networkOutcome;

	const gitOutcome = evaluateGitModeRules(
		policy,
		input.shape,
		input.isBackground,
		input.gitMode,
		input.explicit.gitMode,
		writeQualified,
		applied,
	);
	if (!gitOutcome.ok) return gitOutcome;

	const timeoutOutcome = evaluateTimeoutCeiling(
		policy,
		input.timeout,
		input.declaredTimeout,
		input.explicit.timeout,
		input.isBackground,
		applied,
	);
	if (!timeoutOutcome.ok) return timeoutOutcome;

	const maxRunCostUsdOutcome = evaluateBudgetCeiling(
		"maxRunCostUsd",
		policy.maxRunCostUsd,
		input.maxRunCostUsd,
		input.explicit.maxRunCostUsd === true,
		applied,
	);
	if (!maxRunCostUsdOutcome.ok) return maxRunCostUsdOutcome;
	const maxTokensOutcome = evaluateBudgetCeiling(
		"maxTokens",
		policy.maxTokens,
		input.maxTokens,
		input.explicit.maxTokens === true,
		applied,
	);
	if (!maxTokensOutcome.ok) return maxTokensOutcome;

	const modelCheck = checkPolicyModel(policy, input.model);
	if (!modelCheck.ok) return modelCheck;

	const effective: EvaluatedDispatch = {
		sandbox: sandboxOutcome.value,
		sandboxNetwork: networkOutcome.value,
		gitMode: gitOutcome.value.gitMode,
		gitModeExplicit: gitOutcome.value.gitModeExplicit,
		timeout: timeoutOutcome.value,
		toolOptions,
		hasWriteCapability: writeCapability,
		applied,
		provenance: { ...policy.provenance },
		limits: {
			...(policy.maxCostUsd ? { maxCostUsd: policy.maxCostUsd } : {}),
			...(policy.maxConcurrency ? { maxConcurrency: policy.maxConcurrency } : {}),
			...(policy.maxDepth ? { maxDepth: policy.maxDepth } : {}),
			...(policy.maxTimeoutMs ? { maxTimeoutMs: policy.maxTimeoutMs } : {}),
			...(policy.maxRunCostUsd ? { maxRunCostUsd: policy.maxRunCostUsd } : {}),
			...(policy.maxTokens ? { maxTokens: policy.maxTokens } : {}),
		},
		...(maxRunCostUsdOutcome.value !== undefined
			? { maxRunCostUsd: maxRunCostUsdOutcome.value }
			: {}),
		...(maxTokensOutcome.value !== undefined ? { maxTokens: maxTokensOutcome.value } : {}),
		...(policy.deniedReadPaths && policy.deniedReadPaths.value.length > 0
			? { deniedReadPaths: policy.deniedReadPaths.value }
			: {}),
		...(policy.deniedWritePaths && policy.deniedWritePaths.value.length > 0
			? { deniedWritePaths: policy.deniedWritePaths.value }
			: {}),
		...(policy.dlp ? { dlp: policy.dlp.value } : {}),
		...(policy.telemetry ? { telemetry: policy.telemetry.value } : {}),
		...(gitOutcome.value.gitModeRule ? { gitModeRule: gitOutcome.value.gitModeRule } : {}),
		policy,
	};
	return { ok: true, effective };
}

// ---------------------------------------------------------------------------
// Resource-cap helpers
// ---------------------------------------------------------------------------

/** Effective foreground concurrency limit: min(config, policy), treating config 0 as unlimited. */
export function effectiveForegroundConcurrency(
	configMaxParallel: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxConcurrency) return { value: configMaxParallel };
	const rule = policy.maxConcurrency;
	if (configMaxParallel === 0 || rule.value <= configMaxParallel) {
		return { value: rule.value, rule };
	}
	return { value: configMaxParallel };
}

/** Background runs cannot queue: returns the binding concurrency rule when a batch would exceed it. */
export function backgroundConcurrencyViolation(
	activeBackground: number,
	batchSize: number,
	policy: EffectivePolicy,
): PolicyRule<number> | undefined {
	if (!policy.maxConcurrency) return undefined;
	return activeBackground + batchSize > policy.maxConcurrency.value ? policy.maxConcurrency : undefined;
}

/** A chain holds one slot across all units: pick the strictest unit/dispatch maxConcurrency policy. */
export function tightestConcurrencyPolicy(
	policies: readonly (EffectivePolicy | undefined)[],
): EffectivePolicy | undefined {
	let tightest: EffectivePolicy | undefined;
	for (const policy of policies) {
		const rule = policy?.maxConcurrency;
		if (!rule) continue;
		if (!tightest?.maxConcurrency || rule.value < tightest.maxConcurrency.value) tightest = policy;
	}
	return tightest;
}

export function effectiveMaxDepth(
	configMaxDepth: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxDepth) return { value: configMaxDepth };
	return policy.maxDepth.value <= configMaxDepth
		? { value: policy.maxDepth.value, rule: policy.maxDepth }
		: { value: configMaxDepth };
}

/** Effective session cost limit: min(config, policy), treating config 0 as unlimited. */
export function effectiveSessionCostLimit(
	configLimit: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxCostUsd) return { value: configLimit };
	if (configLimit === 0 || policy.maxCostUsd.value <= configLimit) {
		return { value: policy.maxCostUsd.value, rule: policy.maxCostUsd };
	}
	return { value: configLimit };
}


/** Policy v2 runtime options threaded from dispatch evaluation into a spawn surface. */
export interface RunPolicyRuntimeOptions {
	/** Base cwd for repo-relative glob matching; defaults to the run cwd when absent. */
	cwd?: string;
	deniedReadPaths?: readonly string[];
	deniedWritePaths?: readonly string[];
	dlp?: EffectiveDlpPolicy;
}

/** Derive the runtime-policy propagation value from an evaluated dispatch (undefined when inactive). */
export function runtimePolicyFromEffective(
	effective: EvaluatedDispatch | undefined,
): RunPolicyRuntimeOptions | undefined {
	if (!effective) return undefined;
	const deniedReadPaths = effective.deniedReadPaths ?? [];
	const deniedWritePaths = effective.deniedWritePaths ?? [];
	const dlp = effective.dlp;
	if (deniedReadPaths.length === 0 && deniedWritePaths.length === 0 && !dlp) return undefined;
	return {
		...(deniedReadPaths.length > 0 ? { deniedReadPaths: [...deniedReadPaths] } : {}),
		...(deniedWritePaths.length > 0 ? { deniedWritePaths: [...deniedWritePaths] } : {}),
		...(dlp ? { dlp } : {}),
	};
}
