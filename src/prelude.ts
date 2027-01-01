// Purpose: Shared guard/validation prelude for delegation modes: the individual gates (cost, approval, targets, H1), the per-unit pre-pass, and the batch modes' model tail.
/**
 * Shared guard/validation prelude for delegation modes (issue #201).
 *
 * delegate_task's mode handlers each open with the same prelude shape:
 *
 *   1. session cost gate — perTaskEstimate fallback ($0.05) →
 *      checkCostLimit → the verbatim "Cannot delegate: session cost limit
 *      reached …" rejection;
 *   2. approvalMode 'always' rejection (background paths only) — the verbatim
 *      "Cannot spawn background agent with approvalMode 'always' …";
 *   3. cwd → outputFile → H1 pre-task validation — the same "Invalid cwd:" /
 *      "Invalid outputFile:" / joined-errors messages, optionally
 *      unit-prefixed (`Task 2 ("two"): …`) for per-unit loops.
 *
 * Each helper returns the rejection ToolResult when the gate trips and
 * `undefined` when it passes, so call sites keep their original gate order:
 *
 *     const err = gateSessionCost({ … });
 *     if (err) return err;
 *
 * Exception: runPreTaskValidation returns a { error?, warnings } outcome —
 * `error` follows the same `if (outcome.error) return outcome.error` shape,
 * and `warnings` must be surfaced in the returned tool result:
 *
 *     const pre = runPreTaskValidation({ … });
 *     if (pre.error) return pre.error;
 *
 * The per-unit pre-pass (merge → targets → H1 → warnings, repeated per unit)
 * is validateUnitPrePass. Handlers CALL it at their own position; the gate
 * order around it stays visible per mode.
 *
 * The batch modes' tail — model resolution, the empty-model rejection and the
 * circuit check (IN11) — is resolveModeModel, built on
 * resolveSubagentModelPrecedence, the one precedence chain the single and
 * background paths resolve through too.
 *
 * The three foreground batch handlers compose the cost, target, preflight and
 * H1 gates through `mode-prologue.ts` (`runModePrologue`), so their sequence
 * is defined in one place; this module keeps the individual gates.
 *
 * Messages are byte-identical to the pre-extraction copies (the suites pin
 * them); the parameters absorb only the real differences between sites — the
 * cost-gate log label and unit count, and the H1 log label / unit prefix /
 * extra log fields.
 */

import type { Logger } from "./logging";
import type { DispatchShape } from "./params";
import type { SessionState } from "./state";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolve as resolvePath } from "node:path";
import {
	approvalBlocksBackground,
	isSandboxMode,
	isThinkingLevel,
	isWorktreePolicy,
	SANDBOX_MODES,
	THINKING_LEVELS,
	WORKTREE_POLICIES,
	type ApprovalMode,
	type DelegateTaskParams,
	type GitMode,
	type SandboxMode,
	type SubagentPreset,
	type SubagentToolOptions,
	type ThinkingLevel,
	type ToolResult,
} from "./types";
import { getHeadBranch, getRepoRoot } from "./git";
import { probeOsSandbox } from "./sandbox-os";
import { probeDockerSandbox } from "./sandbox-docker";
import { validateCwd, validateOutputFile } from "./sanitize";
import { validatePreTask, type ValidateConfig } from "./validate";
import { validateOutputSchema } from "./output-contract";
import {
	checkPolicyModel,
	derivePolicyExplicitFlags,
	effectiveSessionCostLimit,
	evaluateDispatchPolicy,
	formatPolicyApplicationNote,
	loadEffectivePolicy,
	loadHostTelemetryPolicy,
	type EffectivePolicy,
	type EvaluatedDispatch,
	type PolicyApplication,
	type PolicyExplicitFlags,
	type PolicyRuleKey,
	type PolicyTier,
} from "./policy";
import { setHostTelemetryPolicy } from "./otel";
import { modelIsAvailable, parseModelString } from "./model-availability";
import { validateBudgetCaps } from "./budget";

/** The standard rejection result shape shared by these gates. */
export function rejection(text: string): ToolResult<undefined> {
	return {
		content: [{ type: "text" as const, text }],
		details: undefined,
		isError: true,
	};
}

// ── Dispatch policy (#704): load, evaluate, attribute ───────────────────

/** The caller-declared fields used to derive policy explicitness. */
export type PolicyExplicitParams = Pick<
	DelegateTaskParams,
	"sandbox" | "sandboxNetwork" | "gitMode" | "timeout" | "tools" | "dryRun" | "maxRunCostUsd" | "maxTokens"
>;

/**
 * Pre-policy sandbox for a unit's retry snapshot: only a caller/preset-declared
 * sandbox is preserved. A config-derived default is re-adopted on retry, so it
 * must not re-enter as an explicit param and trip a stricter policy floor.
 */
export function explicitOriginalParamsSandbox(
	params: PolicyExplicitParams,
	globalParams: {
		resolvedPreset?: SubagentPreset;
		resolvedDryRun: boolean;
		resolvedSandbox: SandboxMode;
	},
): SandboxMode | undefined {
	const explicit = derivePolicyExplicitFlags(
		params,
		globalParams.resolvedPreset,
		globalParams.resolvedDryRun,
	);
	return explicit.sandbox && globalParams.resolvedSandbox !== "none"
		? globalParams.resolvedSandbox
		: undefined;
}

export type LoadedDispatchPolicy =
	| { ok: true; policy: EffectivePolicy }
	| { ok: false; error: ToolResult<undefined> };

/** Resolve a dispatch/unit target cwd the same way the target gate will. */
export function policyCwdForDispatch(rawCwd: string | undefined, ctxCwd: string): string {
	return rawCwd ? resolvePath(ctxCwd, rawCwd) : ctxCwd;
}

/** Load both policy tiers fresh for one dispatch cwd; fail closed on any defect. */
export function loadDispatchPolicy(cwd: string): LoadedDispatchPolicy {
	const loaded = loadEffectivePolicy({ cwd });
	if (!loaded.ok) return { ok: false, error: rejection(`Cannot delegate: ${loaded.error}`) };
	setHostTelemetryPolicy(loaded.policy.telemetry?.value);
	return { ok: true, policy: loaded.policy };
}

/**
 * Issue #745: resolve host-tier telemetry policy before a dispatch creates its
 * `conductor.dispatch` root span, so host-policy-only configuration is active
 * on the FIRST dispatch. Reads only the host tier (no repo-policy/git walk) and
 * is best-effort — a failed load leaves the dispatch's own policy gate to
 * report the fail-closed rejection in its established order.
 */
export function primeHostTelemetryPolicy(): void {
	const loaded = loadHostTelemetryPolicy();
	if (loaded.ok) setHostTelemetryPolicy(loaded.telemetry);
}

export interface EvaluatePolicyInput {
	params: PolicyExplicitParams;
	preset?: SubagentPreset | null;
	resolvedDryRun?: boolean;
	/** Extra explicit flags declared by a per-unit call surface. */
	explicit?: Partial<PolicyExplicitFlags>;
	shape?: DispatchShape;
	isBackground?: boolean;
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	gitModeExplicit?: boolean;
	timeout: number | undefined;
	/** Resolved caller/preset per-run budget caps (before policy ceilings). */
	maxRunCostUsd?: number;
	maxTokens?: number;
	toolOptions?: SubagentToolOptions;
	model?: string;
	/** Resolved output contract schema; only when present is the internal `submit_output` sink exempt from allowedTools. */
	outputSchema?: Record<string, unknown>;
	/** True when any call-level or per-unit output contract activates the internal sink. */
	outputContractActive?: boolean;
	skipWriteQualifiers?: boolean;
}

export type EvaluatePolicyOutcome =
	| { ok: false; error: ToolResult<undefined>; tier?: PolicyTier; rule?: PolicyRuleKey }
	| { ok: true; policy: EffectivePolicy; effective: EvaluatedDispatch };

/** Evaluate a loaded policy against one resolved dispatch/unit input. */
export function evaluatePolicyForDispatch(
	policy: EffectivePolicy,
	input: EvaluatePolicyInput,
): EvaluatePolicyOutcome {
	const base = derivePolicyExplicitFlags(
		input.params,
		input.preset ?? undefined,
		input.resolvedDryRun ?? false,
	);
	const explicit: PolicyExplicitFlags = {
		sandbox: base.sandbox || input.explicit?.sandbox === true,
		sandboxNetwork: base.sandboxNetwork || input.explicit?.sandboxNetwork === true,
		gitMode: base.gitMode || input.explicit?.gitMode === true,
		timeout: base.timeout || input.explicit?.timeout === true,
		tools: base.tools || input.explicit?.tools === true,
		maxRunCostUsd: base.maxRunCostUsd || input.explicit?.maxRunCostUsd === true,
		maxTokens: base.maxTokens || input.explicit?.maxTokens === true,
	};
	const result = evaluateDispatchPolicy({
		policy,
		shape: input.shape,
		isBackground: input.isBackground,
		sandbox: input.sandbox,
		sandboxNetwork: input.sandboxNetwork,
		gitMode: input.gitMode,
		timeout: input.timeout,
		declaredTimeout: input.timeout ?? input.params.timeout ?? input.preset?.timeout,
		...(input.maxRunCostUsd !== undefined ? { maxRunCostUsd: input.maxRunCostUsd } : {}),
		...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
		toolOptions: input.toolOptions,
		model: input.model,
		outputSchema: input.outputSchema,
		...(input.outputContractActive !== undefined
			? { outputContractActive: input.outputContractActive }
			: {}),
		explicit,
		skipWriteQualifiers: input.skipWriteQualifiers,
	});
	if (!result.ok) {
		return { ok: false, error: rejection(result.error), tier: result.tier, rule: result.rule };
	}
	// Byte-identical no-policy behavior: keep the caller's own gitModeExplicit.
	const effective =
		!policy.active && input.gitModeExplicit !== undefined
			? { ...result.effective, gitModeExplicit: input.gitModeExplicit }
			: result.effective;
	return { ok: true, policy, effective };
}

/** Refuse a resolved model outside the policy's allowed/denied ceilings. */
export function checkPolicyModelForDispatch(
	policy: EffectivePolicy,
	model: string | undefined,
): ToolResult<undefined> | undefined {
	if (!model) return undefined;
	const checked = checkPolicyModel(policy, model);
	if (checked.ok) return undefined;
	return rejection(checked.error);
}

export interface UnitPolicyAtCwdInput {
	cwd: string;
	log: Logger;
	prefix?: string;
	params: PolicyExplicitParams;
	preset?: SubagentPreset | null;
	resolvedDryRun?: boolean;
	shape: DispatchShape;
	isBackground?: boolean;
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	gitModeExplicit?: boolean;
	timeout: number | undefined;
	maxRunCostUsd?: number;
	maxTokens?: number;
	toolOptions?: SubagentToolOptions;
	model?: string;
	/** Resolved output contract schema for this unit (exempts only the real internal sink). */
	outputSchema?: Record<string, unknown>;
}

export type UnitPolicyAtCwdOutcome =
	| { ok: false; error: ToolResult<undefined> }
	| { ok: true; policy: EffectivePolicy; effective: EvaluatedDispatch };

/**
 * Shared per-unit policy pass: load the unit's own-cwd policy fresh, derive
 * explicitness, and evaluate against the unit's effective toolset/timeout/model.
 * Used by the foreground per-unit pre-pass and the background fan-out pre-pass.
 */
export function evaluateUnitPolicyAtCwd(input: UnitPolicyAtCwdInput): UnitPolicyAtCwdOutcome {
	const loaded = loadDispatchPolicy(input.cwd);
	if (!loaded.ok) return { ok: false, error: prefixPolicyError(loaded.error, input.prefix) };
	const baseFlags = derivePolicyExplicitFlags(
		input.params,
		input.preset ?? undefined,
		input.resolvedDryRun ?? false,
	);
	const evaluated = evaluatePolicyForDispatch(loaded.policy, {
		params: input.params,
		preset: input.preset,
		resolvedDryRun: input.resolvedDryRun,
		explicit: {
			timeout: baseFlags.timeout || input.timeout !== undefined,
			tools: baseFlags.tools || input.toolOptions?.tools !== undefined,
			maxRunCostUsd: baseFlags.maxRunCostUsd || input.maxRunCostUsd !== undefined,
			maxTokens: baseFlags.maxTokens || input.maxTokens !== undefined,
		},
		shape: input.shape,
		isBackground: input.isBackground,
		sandbox: input.sandbox,
		sandboxNetwork: input.sandboxNetwork,
		gitMode: input.gitMode,
		gitModeExplicit: input.gitModeExplicit,
		timeout: input.timeout,
		...(input.maxRunCostUsd !== undefined ? { maxRunCostUsd: input.maxRunCostUsd } : {}),
		...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
		toolOptions: input.toolOptions,
		model: input.model,
		outputSchema: input.outputSchema,
	});
	if (!evaluated.ok) {
		return { ok: false, error: prefixPolicyError(evaluated.error, input.prefix) };
	}
	return { ok: true, policy: loaded.policy, effective: evaluated.effective };
}

/**
 * Fail-closed sandbox preflight for a policy-adopted sandbox tier, shared by
 * the foreground per-unit pre-pass and the background fan-out pre-pass.
 */
export function validatePolicySandboxPreflight(input: {
	policy: EffectivePolicy;
	modeSandbox: SandboxMode;
	effectiveSandbox: SandboxMode;
	log: Logger;
	cwd: string;
	/** Mode-level cwd the mode preflight probed (Docker image is per-project). */
	modeCwd?: string;
	prefix?: string;
}): ToolResult<undefined> | undefined {
	const dockerUnitCwdDiffers =
		input.effectiveSandbox === "docker" &&
		input.modeCwd !== undefined &&
		input.cwd !== input.modeCwd;
	if (
		input.effectiveSandbox === "none" ||
		(input.effectiveSandbox === input.modeSandbox && !dockerUnitCwdDiffers) ||
		(!input.policy.active && !dockerUnitCwdDiffers)
	) {
		return undefined;
	}
	const sbPreflight = validateSandboxPreflight(input.effectiveSandbox, input.log, {
		projectRoot: input.cwd,
	});
	if (!sbPreflight.ok) return prefixPolicyError(sbPreflight.error, input.prefix);
	return undefined;
}

/** Prefix a unit-level policy rejection with the unit's display prefix. */
export function prefixPolicyError(
	error: ToolResult<undefined>,
	prefix?: string,
): ToolResult<undefined> {
	if (!prefix) return error;
	const text = error.content[0]?.type === "text" ? error.content[0].text : "";
	return rejection(`${prefix}: ${text}`);
}

/** Render deduped policy-adoption notes for a result (empty when none applied). */
export function formatPolicyNotesFor(
	groups: readonly (readonly PolicyApplication[])[],
): string {
	const seen = new Set<string>();
	const unique: PolicyApplication[] = [];
	for (const group of groups) {
		for (const entry of group) {
			const key = `${entry.rule}:${entry.tier}:${JSON.stringify(entry.value)}`;
			if (seen.has(key)) continue;
			seen.add(key);
			unique.push(entry);
		}
	}
	return formatPolicyApplicationNote(unique);
}

// ── Shared rejection messages (one wording, every dispatch path) ────────

/**
 * The recursion-depth rejection (IN3). The gate itself lives per family (the
 * batch prologue and the single foreground path), but the wording must not
 * drift between them — the #375 prose guard treats a second copy as a build
 * failure.
 */
export function depthLimitRejection(currentDepth: number, maxDepth: number): ToolResult<undefined> {
	return rejection(
		`Cannot delegate further: subagent recursion depth limit reached ` +
		`(depth ${currentDepth}/${maxDepth}). ` +
		`Subagents can delegate up to ${maxDepth} levels deep (configurable via /brl-subagent depth). Complete the remaining work directly.`,
	);
}

/**
 * The empty-`provider/id` rejection (IN11): a model resolved to nothing usable.
 * Shared by the batch tail (`resolveModeModel`) and the single foreground path.
 */
export function modelNotConfiguredRejection(): ToolResult<undefined> {
	return rejection(
		"Subagent model is not configured. " +
		"Use /brl-subagent to set a model, or ensure your current session has a valid model.",
	);
}

// ── Gate 0: a DECLARED thinking level (issue #443) ──────────────────────

/**
 * Render a declared value for the rejection text. A string is quoted as JSON so
 * an empty/whitespace value is VISIBLE (`""` vs `" high"`); anything else
 * arrives only from a programmatic caller (the schema declares a string), so it
 * is rendered as JSON and falls back to `String` for the values JSON rejects
 * (a `BigInt` throws, a symbol stringifies to `undefined`).
 */
function renderDeclaredThinkingLevel(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/**
 * Reject an unsupported DECLARED thinking level before it reaches resolution
 * (issue #443). Returns `undefined` when the value is usable.
 *
 * This is the runtime guard; the schema's `enum` is only the first line of
 * defence, because pi validates raw TOOL ARGUMENTS. Every other route to a
 * launch — a preset object injected in memory (the file tier has its own
 * validator, `getPreset` does not re-check), a value restored by `retryRunId`,
 * the transport auto-retry's rebuilt params, a per-unit declaration — reaches
 * `resolveSubagentParams` without passing through the schema at all.
 *
 * The guard must run before resolution: `resolveThinkingLevel` erases an
 * unknown value to `undefined`, which then survives every later check
 * (`resolveSubagentParams` returns a level, it cannot report a failure) and
 * reaches the child as `--thinking undefined`, where pi warns and runs at its
 * own default — the configured cap silently bypassed.
 *
 * Deliberately NOT rejected: `undefined`/`null` (omitted) and `""`. Both are
 * existing, meaningful declarations — top level `""` means "use the configured
 * maximum", per unit `""` means "inherit the global level" — so the empty
 * string keeps its meaning rather than becoming an error.
 *
 * `prefix` names the unit a per-unit declaration came from, matching the other
 * unit-prefixed rejections (`Task 2 ("two"): …`).
 */
export function invalidThinkingLevelRejection(
	declared: unknown,
	prefix?: string,
): ToolResult<undefined> | undefined {
	// Omitted, or the preserved empty-string declaration: not a level to judge.
	if (declared === undefined || declared === null || declared === "") return undefined;
	if (isThinkingLevel(declared)) return undefined;
	return rejection(
		`${prefix ? `${prefix}: ` : ""}Invalid thinkingLevel ${renderDeclaredThinkingLevel(declared)}. ` +
			`Valid levels: ${THINKING_LEVELS.join(", ")} — matched exactly, so "High" and " high" are rejected too. ` +
			`Omit thinkingLevel, or pass "", to use the configured maximum.`,
	);
}

/**
 * Runtime guard for `outputSchema` (issue #705 M1): fail closed pre-spawn on a
 * non-object/boolean schema, a missing top-level `type: "object"`, or a remote
 * `$ref` URL. Omitted (`undefined`) is allowed.
 */
export function invalidOutputSchemaRejection(
	raw: unknown,
	prefix?: string,
): ToolResult<undefined> | undefined {
	if (raw === undefined) return undefined;
	const validated = validateOutputSchema(raw);
	if (validated.ok) return undefined;
	return rejection(`${prefix ? `${prefix}: ` : ""}Invalid outputSchema: ${validated.error}.`);
}

/**
 * Issue #737: fail-closed validation for the per-run budget caps. Omitted is
 * allowed; a present value must be a positive finite USD number / positive
 * integer token count.
 */
export function invalidBudgetCapsRejection(
	caps: { maxRunCostUsd?: unknown; maxTokens?: unknown },
	prefix?: string,
): ToolResult<undefined> | undefined {
	const error = validateBudgetCaps(caps, prefix);
	return error ? rejection(error) : undefined;
}

// ── Gate 0b: worktree mode & policy guards ──────────────────────────────

/** Modes historically excluding `gitMode: "worktree"` (lifted by #705 M2). */
export type UnsupportedWorktreeMode = "chain" | "graph";

/** Reject `gitMode: "worktree"` in modes that do not support it (chain/graph supported since #705 M2). */
export function rejectWorktreeInUnsupportedMode(
	_mode: UnsupportedWorktreeMode,
	_gitMode: GitMode,
): ToolResult<undefined> | undefined {
	return undefined;
}

/**
 * Runtime guard for `worktreePolicy` (mirroring `invalidThinkingLevelRejection`).
 * Rejects any non-omitted value outside `WORKTREE_POLICIES` (including `""`).
 */
export function invalidWorktreePolicyRejection(
	raw: unknown,
	prefix?: string,
): ToolResult<undefined> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (isWorktreePolicy(raw)) return undefined;
	return rejection(
		`${prefix ? `${prefix}: ` : ""}Invalid worktreePolicy ${renderDeclaredThinkingLevel(raw)}. ` +
			`Valid policies: ${WORKTREE_POLICIES.join(", ")}.`,
	);
}

/** Injected git probes for `validateWorktreePreflight` (tests may supply stubs). */
export interface WorktreePreflightDeps {
	getRepoRoot(cwd: string): string | undefined;
	getHeadBranch(cwd: string): { branch: string | undefined; unborn: boolean };
}

export type WorktreePreflightOutcome =
	| { ok: true; effectiveGitMode: "worktree"; repoRoot: string }
	| { ok: true; effectiveGitMode: "none" }
	| { ok: false; error: ToolResult<undefined> };

/**
 * Pre-registration worktree preflight: verifies `cwd` is inside a git repository
 * with a committed (non-unborn) HEAD before any run record is registered.
 *
 * Explicit `params.gitMode === "worktree"` fails closed; a global config default
 * warns and falls back to `"none"`.
 */
export function validateWorktreePreflight(
	cwd: string,
	gitModeExplicit: boolean,
	log: Logger,
	deps: WorktreePreflightDeps = { getRepoRoot, getHeadBranch },
	prefix?: string,
): WorktreePreflightOutcome {
	const lead = prefix ? `${prefix}: ` : "";
	const repoRoot = deps.getRepoRoot(cwd);
	if (!repoRoot) {
		if (gitModeExplicit) {
			return {
				ok: false,
				error: rejection(
					`${lead}gitMode 'worktree' requires a git repository, but the working directory is not inside a git repository.`,
				),
			};
		}
		log.warn("gitMode 'worktree' configured globally, but cwd is not a git repository — falling back to 'none'", {
			cwd,
			...(prefix ? { unit: prefix } : {}),
		});
		return { ok: true, effectiveGitMode: "none" };
	}

	const head = deps.getHeadBranch(cwd);
	if (head.unborn) {
		if (gitModeExplicit) {
			return {
				ok: false,
				error: rejection(
					`${lead}gitMode 'worktree' cannot start on an unborn HEAD (repository has no commits yet). ` +
						`Create an initial commit first or use gitMode 'none'.`,
				),
			};
		}
		log.warn("gitMode 'worktree' configured globally, but repository has an unborn HEAD — falling back to 'none'", {
			cwd,
			repoRoot,
			...(prefix ? { unit: prefix } : {}),
		});
		return { ok: true, effectiveGitMode: "none" };
	}

	return { ok: true, effectiveGitMode: "worktree", repoRoot };
}

/**
 * Runtime guard for `sandbox` (mirroring `invalidWorktreePolicyRejection`).
 * Rejects any non-omitted value outside `SANDBOX_MODES`.
 */
export function invalidSandboxRejection(
	raw: unknown,
	prefix?: string,
): ToolResult<undefined> | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (isSandboxMode(raw)) return undefined;
	return rejection(
		`${prefix ? `${prefix}: ` : ""}Invalid sandbox ${renderDeclaredThinkingLevel(raw)}. ` +
			`Valid sandbox modes: ${SANDBOX_MODES.join(", ")}.`,
	);
}

/** Injectable sandbox preflight probe seam for unit tests. */
export interface SandboxPreflightDeps {
	probeOsSandbox?: typeof probeOsSandbox;
	probeDockerSandbox?: typeof probeDockerSandbox;
	/** Project root used to resolve `brl-subagent.sandboxDockerImage` for Docker preflight. */
	projectRoot?: string;
	/** Environment override seam (tests inject `BRL_SANDBOX_DOCKER_IMAGE`). */
	env?: NodeJS.ProcessEnv;
}

/**
 * Probe the requested sandbox tier. Returns the probe result (whose `image`
 * carries the resolved Docker image on Tier 2 success).
 */
export function probeSandboxTier(
	sandbox: "os" | "docker",
	deps: SandboxPreflightDeps = {},
) {
	if (sandbox === "docker") {
		return (deps.probeDockerSandbox ?? probeDockerSandbox)({
			...(deps.projectRoot !== undefined ? { projectRoot: deps.projectRoot } : {}),
			...(deps.env !== undefined ? { env: deps.env } : {}),
		});
	}
	return (deps.probeOsSandbox ?? probeOsSandbox)();
}

/**
 * Fail-closed pre-registration sandbox preflight (D6): refuses pre-spawn for
 * ALL sources (explicit call param, preset, and `SubagentState.config.sandbox`)
 * whenever the requested tier is unavailable — missing OS sandbox binary, or
 * missing Docker image config/binary/daemon/local image.
 */
export function validateSandboxPreflight(
	sandbox: SandboxMode,
	log: Logger,
	deps: SandboxPreflightDeps = {},
): { ok: true } | { ok: false; error: ToolResult<undefined> } {
	if (sandbox === "none") return { ok: true };
	const probe = probeSandboxTier(sandbox, deps);
	if (!probe.ok) {
		log.warn(`${sandbox === "docker" ? "Docker" : "OS"} sandbox preflight failed — refusing spawn (fail-closed)`, {
			code: probe.code,
			error: probe.error,
		});
		return {
			ok: false,
			error: rejection(`Sandbox pre-flight failed (${probe.code}): ${probe.error}`),
		};
	}
	return { ok: true };
}

/**
 * Runtime guard for `dryRun` + `gitMode` conflicts. Dry-run always requires
 * the disposable linked worktree (single, tasks, chain, or graph shapes);
 * explicit `gitMode: "none" | "branch"` is rejected pre-spawn.
 */
export function invalidDryRunRejection(input: {
	dryRun: unknown;
	gitMode: unknown;
	shape?: "single" | "parallel" | "chain" | "graph";
}): ToolResult<undefined> | undefined {
	if (input.dryRun !== true) return undefined;
	if (input.gitMode === "none" || input.gitMode === "branch") {
		return rejection(
			`dryRun: true requires an isolated worktree and cannot be combined with gitMode '${input.gitMode}'. ` +
				`Omit gitMode or pass 'worktree'.`,
		);
	}
	return undefined;
}

export type UnitWorktreePreflightOutcome =
	| { ok: true; effectiveGitMode: GitMode; repoRoot: string | undefined }
	| { ok: false; error: ToolResult<undefined> };

/**
 * Per-unit worktree preflight shared by `runBackgroundFanOut` and
 * `runParallelMode` (via `validateUnitPrePass`): validates a unit's declared
 * `worktreePolicy`, then runs `validateWorktreePreflight` when the dispatch's
 * resolved `gitMode` is `"worktree"`. Runs BEFORE H1 validation so a
 * global-default non-git fallback passes effective `gitMode: "none"` to H1.
 */
export function resolveUnitWorktreePreflight(input: {
	declaredWorktreePolicy: unknown;
	gitMode: GitMode;
	gitModeExplicit: boolean;
	cwd: string;
	log: Logger;
	prefix: string;
	deps?: WorktreePreflightDeps;
}): UnitWorktreePreflightOutcome {
	const policyError = invalidWorktreePolicyRejection(input.declaredWorktreePolicy, input.prefix);
	if (policyError) return { ok: false, error: policyError };

	if (input.gitMode !== "worktree") {
		return { ok: true, effectiveGitMode: input.gitMode, repoRoot: undefined };
	}

	const preflight = validateWorktreePreflight(
		input.cwd,
		input.gitModeExplicit,
		input.log,
		input.deps,
		input.prefix,
	);
	if (!preflight.ok) return { ok: false, error: preflight.error };
	return {
		ok: true,
		effectiveGitMode: preflight.effectiveGitMode,
		repoRoot: preflight.effectiveGitMode === "worktree" ? preflight.repoRoot : undefined,
	};
}

// ── Gate 1: session cost ────────────────────────────────────────────────

/**
 * Session cost gate (R5 / W6): falls back to the $0.05 per-unit estimate,
 * checks the whole dispatch (units × estimate) against the session limit, and
 * returns the verbatim rejection result when it would be exceeded.
 *
 * This module holds the codebase's SINGLE `checkCostLimit(perTaskEstimate * …)`
 * site — the duplication that shape caused a mutation-target-drift incident
 * (issue #201).
 */
export function gateSessionCost(input: {
	state: SessionState;
	ctx: ExtensionContext;
	log: Logger;
	/** Number of units this dispatch would spawn (1 for single-task modes). */
	units: number;
	/** e.g. "Parallel delegation" → log line "Parallel delegation rejected: session cost limit reached". */
	label: string;
	/** #704 D7: when present, `maxCostUsd` tightens the configured session limit. */
	policy?: EffectivePolicy;
}): ToolResult<undefined> | undefined {
	const { state, ctx, log, units, label } = input;
	const perTaskEstimate =
		state.config.perTaskCostEstimate > 0
			? state.config.perTaskCostEstimate
			: 0.05;
	const estimate = perTaskEstimate * units;
	const configLimit = state.config.sessionCostLimit;
	const effective = input.policy
		? effectiveSessionCostLimit(configLimit, input.policy)
		: { value: configLimit };
	const limit = effective.value;
	// Issue #737: ONE shared session-cap check — uncapped settled spend +
	// live in-flight spend + this dispatch's estimate against the reconciled
	// tightest effective limit across the dispatch and active live runs.
	const breach = state.checkSessionBudget({
		ctx,
		effectiveSessionLimit: limit,
		additionalCost: estimate,
	});
	if (breach) {
		const currentTotal = state.getSharedSessionCost(ctx);
		log.warn(`${label}: session cost limit reached`, {
			currentTotal,
			estimatedCost: estimate,
			limit: breach.limit,
		});
		return rejection(
			`Cannot delegate: session cost limit reached ` +
			`($${currentTotal.toFixed(4)} spent of $${breach.limit.toFixed(2)} limit). ` +
			`Increase the limit via /brl-subagent costlimit or set to 0 for unlimited.`,
		);
	}
	return undefined;
}

// ── Gate 2: approvalMode 'always' in background ─────────────────────────

/**
 * Background paths (single spawn and fan-out) reject approvalMode 'always'
 * before spawning: there is no interactive dialog to approve the diff, so
 * 'always' cannot work — reject loudly instead of running unattended with
 * write access (W5, issue #28). Verbatim message, pinned by the suites.
 */
export function rejectApprovalAlwaysInBackground(
	approvalMode: ApprovalMode,
): ToolResult<undefined> | undefined {
	if (!approvalBlocksBackground(approvalMode)) return undefined;
	return rejection(
		`Cannot spawn background agent with approvalMode 'always': background agents run unattended ` +
		`and cannot present the approval dialog. Use approvalMode 'auto' (default) or 'writes'.`,
	);
}

// ── Gate 3a: cwd (+ outputFile) target validation ───────────────────────

export type DelegationTargetsResult =
	| { ok: true; cwd: string; outputFile: string | undefined }
	| { ok: false; error: ToolResult<undefined> };

/**
 * Validate the dispatch's target cwd, then — when `outputFile` is given — the
 * outputFile path (F1), returning both resolved values on success. `prefix`
 * (a per-unit label like `Task 2 ("two")`) is prepended as `${prefix}: ` to
 * the rejection messages; omit it for the unprefixed single-unit messages.
 *
 * Note: the foreground parallel mode historically validates only the cwd
 * here (no outputFile step) — it simply passes no outputFile.
 */
export function validateDelegationTargets(input: {
	ctx: ExtensionContext;
	effectiveCwd: string;
	/** Raw outputFile to path-validate; the step is skipped when omitted. */
	outputFile?: string;
	/** Unit prefix for the rejection messages, e.g. `Task 2 ("two")`. */
	prefix?: string;
}): DelegationTargetsResult {
	const prefix = input.prefix ? `${input.prefix}: ` : "";

	const cwdResult = validateCwd(input.effectiveCwd, input.ctx.cwd);
	if (!cwdResult.ok) {
		return { ok: false, error: rejection(`${prefix}Invalid cwd: ${cwdResult.error}`) };
	}

	let outputFile: string | undefined;
	if (input.outputFile) {
		const ofResult = validateOutputFile(input.outputFile, cwdResult.value);
		if (!ofResult.ok) {
			return { ok: false, error: rejection(`${prefix}Invalid outputFile: ${ofResult.error}`) };
		}
		outputFile = ofResult.value;
	}

	return { ok: true, cwd: cwdResult.value, outputFile };
}

// ── Gate 3b: H1 pre-task validation ─────────────────────────────────────

/** Outcome of one pre-task validation: the rejection (hard failure) and/or
 * the warnings the caller must surface in the tool result. */
export interface PreTaskValidationOutcome {
	/** Rejection result when validation failed (hard errors); undefined when it passed. */
	error?: ToolResult<undefined>;
	/** Validation warnings — surfaced in the returned tool result, not just logged. */
	warnings: string[];
}

/**
 * Render validation warnings for a tool result: one labelled, bulleted
 * block. Empty input renders the empty string so results stay
 * byte-identical when there is nothing to say.
 */
export function formatValidationWarnings(warnings: string[]): string {
	if (warnings.length === 0) return "";
	return `\n\n[pre-task validation warnings]\n` + warnings.map((w) => `- ${w}`).join("\n");
}

/**
 * Run validatePreTask (H1) with the site's exact input, warn on warnings,
 * and return the rejection outcome (joined errors) on hard failure.
 * `label` names the site in the warn logs ("Parallel pre-task validation
 * warnings" / "Background fan-out …" / "Background …"); `prefix` is
 * prepended as `${prefix}: ` to the hard-failure message; `logContext` adds
 * site fields to both warn entries (the fan-out adds the task index).
 * The returned warnings are for RESULT surfacing — the log.warn calls stay
 * regardless (a warning must reach both the log and the conductor).
 */
export function runPreTaskValidation(input: {
	log: Logger;
	preTask: ValidateConfig;
	label: string;
	/** Unit prefix for the rejection message, e.g. `Task 2 ("two")`. */
	prefix?: string;
	/** Extra structured fields merged into the warn entries. */
	logContext?: Record<string, unknown>;
}): PreTaskValidationOutcome {
	const { log, preTask, label, prefix, logContext } = input;
	const validation = validatePreTask(preTask);
	if (validation.warnings.length > 0) {
		log.warn(`${label} pre-task validation warnings`, { ...logContext, warnings: validation.warnings });
	}
	if (!validation.valid) {
		const errText = validation.errors.join("; ");
		log.warn(`${label} pre-task validation failed`, { ...logContext, errors: validation.errors });
		return {
			error: rejection(prefix ? `${prefix}: ${errText}` : errText),
			warnings: validation.warnings,
		};
	}
	return { warnings: validation.warnings };
}

// ── Gate 4: per-unit pre-pass (merge → targets → H1) ────────────────────

/**
 * A merged per-unit source, structurally (mergeSubTaskParams lives in
 * unit-params.ts and is passed in by the handler). These are the fields the
 * pre-pass reads; the handler's own type is preserved through the generic
 * `M` so it can build its mode-specific unit records from the result.
 */
export interface UnitPrePassSource {
	task: string;
	label?: string;
	effectiveCwd: string;
	outputFile?: string;
	outputSchema?: Record<string, unknown>;
	maxRunCostUsd?: number;
	maxTokens?: number;
	thinkingLevel: ThinkingLevel;
	toolOptions?: SubagentToolOptions;
	timeout?: number;
}

/** Dispatch-level inputs a per-unit policy pass needs (the unit's own cwd
 * comes from its validated target). */
export interface UnitPolicyContext {
	params: PolicyExplicitParams;
	preset?: SubagentPreset | null;
	shape: DispatchShape;
	isBackground?: boolean;
	resolvedDryRun?: boolean;
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	gitModeExplicit?: boolean;
}

/** One validated unit: the handler's unit and merged source, plus the
 * resolved cwd/outputFile and effective gitMode/repoRoot that unit must spawn in. */
export interface ValidatedUnit<U, M extends UnitPrePassSource> {
	unit: U;
	merged: M;
	cwd: string;
	outputFile: string | undefined;
	gitMode: GitMode;
	worktreeRepoRoot: string | undefined;
	/** Unit display prefix (e.g. `Task 1 ("one")`) for policy rejections. */
	prefix?: string;
	/** #704: policy-tightened effective values applied to this unit. */
	effectiveTimeout?: number;
	effectiveToolOptions?: SubagentToolOptions;
	sandbox?: SandboxMode;
	sandboxNetwork?: boolean;
	policy?: EffectivePolicy;
	policyEffective?: EvaluatedDispatch;
}

export interface UnitPrePassInput<U, M extends UnitPrePassSource> {
	units: readonly U[];
	/** The handler's mergeSubTaskParams, bound to its globalParams. */
	merge: (unit: U, index: number) => M;
	/**
	 * Per-unit display data the handler already computes — no formatting
	 * policy lives in this helper. Called after `merge` and before target
	 * validation, so the unit is described exactly once, in unit order.
	 */
	describe: (
		unit: U,
		merged: M,
		index: number,
	) => {
		/** Unit prefix, e.g. `Step 1 ("one")` / `Node "n1"`. */
		prefix: string;
		/** Extra structured fields merged into the H1 warn entries. */
		logContext: Record<string, unknown>;
		/** Text H1 validates (defaults to `merged.task`); the graph
		 * pre-pass passes its placeholder-stripped declared text. */
		task?: string;
	};
	/** H1 site label, e.g. "Chain" / "Parallel" / "Graph". */
	label: string;
	/** Mode-level resolved git mode applied to every unit's H1. */
	gitMode: GitMode;
	/** Whether `params.gitMode` was explicitly set by the caller (for worktree preflight). */
	gitModeExplicit?: boolean;
	ctx: ExtensionContext;
	log: Logger;
	/** Per-unit force flag (IN10): mode entry never carries it. */
	force?: boolean;
	/**
	 * The unit's DECLARED thinkingLevel, read from the unit itself (issue #443).
	 * Required, so a new caller cannot silently skip the check: the merged value
	 * cannot be judged — `merge` has already resolved it, and an unknown
	 * declaration comes back as `undefined` (the erasure this guard exists for).
	 * `""` and an omitted declaration are NOT rejected here: they mean "inherit
	 * the global level", which `merge` applies.
	 */
	declaredThinkingLevel: (unit: U) => unknown;
	/** Optional per-unit declared `worktreePolicy` reader (validated prior to H1). */
	declaredWorktreePolicy?: (unit: U) => unknown;
	/** #704: when supplied, every unit evaluates policy against its own unitCwd. */
	policyContext?: UnitPolicyContext;
}

export type UnitPrePassOutcome<U, M extends UnitPrePassSource> =
	| { ok: false; error: ToolResult<undefined> }
	| { ok: true; units: Array<ValidatedUnit<U, M>>; warnings: string[] };

/**
 * The per-unit pre-pass shared by chain, parallel and graph: for EVERY unit,
 * declared-level guard → merge → validate cwd/outputFile → worktree preflight →
 * H1 → collect `${prefix}: ${warning}`.
 *
 * This is a helper each handler CALLS at its own position; it is deliberately
 * not a hook the mode prologue invokes — the three modes run it at different
 * points (chain/parallel before model resolution, graph after the circuit
 * check and the topological sort), and the position is part of the contract
 * (design note #379 IN8). All units are validated before any spawn; the first
 * rejection wins, so nothing starts on a bad unit. Warnings come back in unit
 * order for the caller to surface after the result payload (IN9).
 */
export function validateUnitPrePass<U, M extends UnitPrePassSource>(
	input: UnitPrePassInput<U, M>,
): UnitPrePassOutcome<U, M> {
	const {
		units,
		merge,
		describe,
		label,
		gitMode,
		gitModeExplicit,
		ctx,
		log,
		force,
		declaredThinkingLevel,
		declaredWorktreePolicy,
		policyContext,
	} = input;
	const validated: Array<ValidatedUnit<U, M>> = [];
	const warnings: string[] = [];

	for (let i = 0; i < units.length; i++) {
		const unit = units[i];
		const merged = merge(unit, i);
		const display = describe(unit, merged, i);

		// Issue #443: the DECLARED per-unit level, before `merged.thinkingLevel`
		// (already resolved, so an unknown value is indistinguishable from
		// omitted) could hide it.
		const thinkingError = invalidThinkingLevelRejection(
			declaredThinkingLevel(unit),
			display.prefix,
		);
		if (thinkingError) return { ok: false, error: thinkingError };

		const outputSchemaError = invalidOutputSchemaRejection(merged.outputSchema, display.prefix);
		if (outputSchemaError) return { ok: false, error: outputSchemaError };

		const budgetError = invalidBudgetCapsRejection(
			{ maxRunCostUsd: merged.maxRunCostUsd, maxTokens: merged.maxTokens },
			display.prefix,
		);
		if (budgetError) return { ok: false, error: budgetError };

		const targets = validateDelegationTargets({
			ctx,
			effectiveCwd: merged.effectiveCwd,
			outputFile: merged.outputFile,
			prefix: display.prefix,
		});
		if (!targets.ok) return { ok: false, error: targets.error };

		let effectiveGitMode = gitMode;
		let effectiveGitModeExplicit = gitModeExplicit ?? false;
		let unitTimeout = merged.timeout;
		let unitToolOptions = merged.toolOptions;
		let unitSandbox: SandboxMode | undefined;
		let unitSandboxNetwork: boolean | undefined;
		let unitPolicy: EffectivePolicy | undefined;
		let unitPolicyEffective: EvaluatedDispatch | undefined;
		if (policyContext) {
			const evaluated = evaluateUnitPolicyAtCwd({
				cwd: targets.cwd,
				log,
				prefix: display.prefix,
				params: policyContext.params,
				preset: policyContext.preset,
				resolvedDryRun: policyContext.resolvedDryRun,
				shape: policyContext.shape,
				isBackground: policyContext.isBackground,
				sandbox: policyContext.sandbox,
				sandboxNetwork: policyContext.sandboxNetwork,
				gitMode: policyContext.gitMode,
				gitModeExplicit: policyContext.gitModeExplicit,
				timeout: merged.timeout,
				...(merged.maxRunCostUsd !== undefined ? { maxRunCostUsd: merged.maxRunCostUsd } : {}),
				...(merged.maxTokens !== undefined ? { maxTokens: merged.maxTokens } : {}),
				toolOptions: merged.toolOptions,
				model: undefined,
				outputSchema: merged.outputSchema,
			});
			if (!evaluated.ok) return { ok: false, error: evaluated.error };
			unitPolicy = evaluated.policy;
			unitPolicyEffective = evaluated.effective;
			unitTimeout = evaluated.effective.timeout;
			unitToolOptions = evaluated.effective.toolOptions;
			unitSandbox = evaluated.effective.sandbox;
			unitSandboxNetwork = evaluated.effective.sandboxNetwork;
			effectiveGitMode = evaluated.effective.gitMode;
			effectiveGitModeExplicit = evaluated.effective.gitModeExplicit;
			const sandboxError = validatePolicySandboxPreflight({
				policy: evaluated.policy,
				modeSandbox: policyContext.sandbox,
				effectiveSandbox: evaluated.effective.sandbox,
				log,
				cwd: targets.cwd,
				prefix: display.prefix,
			});
			if (sandboxError) return { ok: false, error: sandboxError };
		}

		const wt = resolveUnitWorktreePreflight({
			declaredWorktreePolicy: declaredWorktreePolicy?.(unit),
			gitMode: effectiveGitMode,
			gitModeExplicit: effectiveGitModeExplicit,
			cwd: targets.cwd,
			log,
			prefix: display.prefix,
		});
		if (!wt.ok) return { ok: false, error: wt.error };

		validated.push({
			unit,
			merged,
			cwd: targets.cwd,
			outputFile: targets.outputFile,
			gitMode: wt.effectiveGitMode,
			worktreeRepoRoot: wt.repoRoot,
			prefix: display.prefix,
			...(policyContext
				? {
						effectiveTimeout: unitTimeout,
						effectiveToolOptions: unitToolOptions,
						sandbox: unitSandbox,
						sandboxNetwork: unitSandboxNetwork,
						policy: unitPolicy,
						policyEffective: unitPolicyEffective,
					}
				: {}),
		});

		const validation = runPreTaskValidation({
			log,
			label,
			prefix: display.prefix,
			logContext: display.logContext,
			preTask: {
				task: display.task ?? merged.task,
				toolOptions: unitToolOptions,
				thinkingLevel: merged.thinkingLevel,
				gitMode: wt.effectiveGitMode,
				outputFile: merged.outputFile,
				force,
				cwd: targets.cwd,
			},
		});
		if (validation.error) return { ok: false, error: validation.error };
		for (const w of validation.warnings) warnings.push(`${display.prefix}: ${w}`);
	}

	return { ok: true, units: validated, warnings };
}

// ── Batch tail: model resolution + empty-model + circuit (IN11) ──────────

export type SubagentModelResolution =
	| { ok: true; model: { provider: string; id: string } }
	| { ok: false; error: ToolResult<undefined> };

/**
 * Resolve WHICH model a dispatch runs on: per-call override > preset.model >
 * configured model > conductor model. The preset handed in is the mode-level
 * `resolvedPreset` — already carrying the auto-route decision when routing
 * chose it — so this one chain serves the batch tail and the single/background
 * paths alike (the fallbacks log, they never throw).
 */
export function resolveSubagentModelPrecedence(input: {
	state: SessionState;
	ctx: ExtensionContext;
	log: Logger;
	preset: SubagentPreset | undefined;
	/** Top-level delegate_task model override (issue #96) — beats the preset. */
	perCallModel?: string;
}): SubagentModelResolution {
	const { state, ctx, log, preset, perCallModel } = input;
	let subagentModel: { provider: string; id: string } | undefined;

	if (perCallModel) {
		const parsed = parseModelString(perCallModel);
		if (!parsed) {
			log.warn("Model override is not a valid provider/model-id, falling back", { model: perCallModel });
		} else if (modelIsAvailable(ctx.modelRegistry, parsed)) {
			log.info("Using per-call model override", { model: perCallModel });
			return { ok: true, model: parsed };
		} else {
			log.warn("Model override unavailable, falling back", { model: perCallModel });
		}
	}

	if (preset?.model) {
		const parsed = parseModelString(preset.model);
		if (parsed && modelIsAvailable(ctx.modelRegistry, parsed)) {
			subagentModel = parsed;
			log.info("Using preset model", { preset: preset.name, model: preset.model });
		} else {
			// Fallback: preset model unavailable → configured model
			log.warn("Preset model unavailable, falling back to configured model", {
				preset: preset.name,
				model: preset.model,
			});
		}
	}

	if (!subagentModel) {
		subagentModel =
			state.config.model ||
			(ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined);
	}

	if (!subagentModel) {
		return {
			ok: false,
			error: rejection(
				"No model available. Configure API keys first, then use /brl-subagent to set a model.",
			),
		};
	}

	return { ok: true, model: subagentModel };
}

export type ModeModelOutcome =
	| { ok: true; model: { provider: string; id: string }; modelStr: string }
	| { ok: false; error: ToolResult<undefined> };

/**
 * The batch modes' shared tail (IN11): resolve the model (preset + per-call
 * override), reject an empty `provider/id` resolution, then apply the circuit
 * breaker. Handlers CALL it at their own position — chain/parallel after the
 * per-unit pass, graph before its topological sort and per-node pass — because
 * that position is pinned (IN8/IN11).
 */
export function resolveModeModel(input: {
	state: SessionState;
	ctx: ExtensionContext;
	log: Logger;
	preset: SubagentPreset | undefined;
	perCallModel?: string;
}): ModeModelOutcome {
	const { state, ctx, log, preset, perCallModel } = input;

	const resolution = resolveSubagentModelPrecedence({ state, ctx, log, preset, perCallModel });
	if (!resolution.ok) return { ok: false, error: resolution.error };
	const subagentModel = resolution.model;

	const modelStr = `${subagentModel.provider}/${subagentModel.id}`.trim();
	if (!modelStr || modelStr === "/") {
		log.warn("Model string is empty after resolution", { model: subagentModel });
		return {
			ok: false,
			error: modelNotConfiguredRejection(),
		};
	}

	// R1: Circuit breaker check — after model resolution (IN11).
	const circuitCheck = state.checkCircuit();
	if (circuitCheck.isOpen) {
		return { ok: false, error: rejection(circuitCheck.message!) };
	}

	return { ok: true, model: subagentModel, modelStr };
}
