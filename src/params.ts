// Purpose: Param resolution: per-call + preset merge, thinking caps, timeout normalization, tool and git/approval resolution, auto-routing.
/**
 * brl-subagent — Parameter Resolution (issue #59)
 *
 * resolveSubagentParams merges per-call params with the resolved preset,
 * then applies thinking-level caps, timeout normalization, the edit→write
 * tool fix, git mode / approval mode resolution, and E2 auto-routing.
 *
 * The function used to live as a closure inside src/index.ts's default
 * export, which forced the integration tests to replicate it — a copy that
 * silently drifted from the real behavior. Extracted here so the tests can
 * drive the REAL function (no more silent test drift).
 */

import type { Logger } from "./logging";
import type { SessionState } from "./state";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	approvalBlocksBackground,
	declaredThinkingLevel,
	isGitMode,
	isSandboxMode,
	isWorktreePolicy,
	resolveThinkingLevel,
	type ThinkingLevel,
	type SubagentPreset,
	type GitMode,
	type SandboxMode,
	type WorktreePolicy,
	type ApprovalMode,
	type SubagentToolOptions,
	type ResolvedParams,
	type SnapshotParams,
	type DelegateTaskParams,
} from "./types";
import { getAllPresets, getPreset } from "./presets";
import { classifyTask } from "./router";
import { splitDispatchHeader } from "./dispatch-header";
import { normalizeTimeout } from "./validate";

// ---------------------------------------------------------------------------
// delegate_task known keys (issue #99)
// ---------------------------------------------------------------------------

/**
 * Keys the delegate_task schema declares. TypeBox's Type.Object allows
 * additional properties by default, so this set is the source of truth for
 * the unknown-param warn: any received key outside it is silently ignored
 * by execute and worth a warn.
 *
 * Single source of truth (review R1): index.ts imports this instead of
 * carrying a duplicate, and per-step-model.test.ts ratchets it against the
 * REAL registered schema (the #108-class drift that #99's fix targeted can
 * never silently return). Keep in sync with the schema's Type.Object({ ... })
 * block in index.ts.
 */
export const KNOWN_DELEGATE_KEYS = new Set([
	"task", "systemPrompt", "inheritSystemPrompt", "thinkingLevel",
	"outputFile", "outputSchema", "label", "model", "timeout", "maxRunCostUsd", "maxTokens", "cwd", "tools",
	"excludeTools", "noBuiltinTools", "preset", "template", "params",
	"retryRunId", "resumeWorkflowId", "gitMode", "worktreePolicy", "sandbox", "sandboxNetwork",
	"sandboxReadOnlyPaths", "dryRun", "retryOnTimeout", "approvalMode", "background",
	"priority", "chain", "tasks", "graph", "force",
] as const);

/**
 * Issue #99: warn-worthy unknown keys in a delegate_task params object.
 * TypeBox's Type.Object allows additional properties by default and pi's
 * validateToolArguments returns validated args UNCHANGED — so unknown keys
 * survive to execute and are silently ignored. Comparing received keys
 * against the schema's known keys converts that silent class into a
 * visible one (warn-not-reject: never break a delegation).
 */
export function findUnknownParams(
	received: Record<string, unknown>,
	knownKeys: ReadonlySet<string>,
): string[] {
	return Object.keys(received).filter((k) => !knownKeys.has(k));
}

/**
 * Issue #108: snapshot the caller's raw delegate_task params onto a run
 * record's originalParams — single source of truth for the retry merge
 * (resolveRetryParams). The background and foreground run-record creation
 * sites previously duplicated this 12-field literal (priority added, issue
 * #114); a future param added to one and not the other would silently
 * degrade retries of that path.
 * NOTE: the schema's `params` (template slots) key is intentionally NOT
 * snapshotted — it is a template-resolution input, not a retry override.
 * The execution-shape keys (background, gitMode, approvalMode, force) ARE
 * snapshotted: omitting them is the known failure mode of this design, since
 * resolveRetryParams rebuilds a fresh literal and a key missing here is both
 * unrestored AND discarded when passed explicitly on a retry call. Records
 * written before this change simply lack the keys (additive, undefined-safe).
 *
 * Issue #381 (audit D5): the 16-field shape is declared once, as
 * `SnapshotParams` in types.ts, and shared with `SubagentRun["originalParams"]`;
 * this signature previously carried its own copy of the literal.
 */
export function snapshotOriginalParams(params: SnapshotParams): Record<string, unknown> {
	return {
		systemPrompt: params.systemPrompt,
		inheritSystemPrompt: params.inheritSystemPrompt,
		model: params.model,
		thinkingLevel: params.thinkingLevel,
		priority: params.priority,
		outputFile: params.outputFile,
		...(params.outputSchema !== undefined ? { outputSchema: params.outputSchema } : {}),
		...(params.maxRunCostUsd !== undefined ? { maxRunCostUsd: params.maxRunCostUsd } : {}),
		...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
		timeout: params.timeout,
		cwd: params.cwd,
		tools: params.tools,
		excludeTools: params.excludeTools,
		noBuiltinTools: params.noBuiltinTools,
		preset: params.preset,
		background: params.background,
		gitMode: params.gitMode,
		worktreePolicy: params.worktreePolicy,
		sandbox: params.sandbox,
		sandboxNetwork: params.sandboxNetwork,
		sandboxReadOnlyPaths: params.sandboxReadOnlyPaths,
		approvalMode: params.approvalMode,
		force: params.force,
		dryRun: params.dryRun,
		...(params.traceparent !== undefined ? { traceparent: params.traceparent } : {}),
		...(params.tracestate !== undefined ? { tracestate: params.tracestate } : {}),
	};
}

// ---------------------------------------------------------------------------
// Effective approval mode + the background default (issue #361)
// ---------------------------------------------------------------------------

/**
 * The approval mode that would actually apply to a child dispatched with these
 * params: per-call param > configured default.
 *
 * Single source of truth (issue #361): `resolveSubagentParams` resolves the
 * child's mode through this function, and the dispatch chokepoint uses it to
 * pick the background default, so the mode that decides "can this run
 * unattended?" is always the mode the child runs with. Presets declare no
 * `approvalMode` field today (see SubagentPreset), so there is no preset tier;
 * should one be added, it would slot in between the call param and the
 * configured default.
 */
export function resolveEffectiveApprovalMode(
	approvalMode: string | undefined,
	state: Pick<SessionState, "config">,
): ApprovalMode {
	return approvalMode === "auto" || approvalMode === "writes" || approvalMode === "always"
		? approvalMode
		: state.config.approvalMode;
}

/**
 * Dispatch shapes that can select a `background` default. `parallel` is the
 * `tasks` fan-out; `chain`/`graph` are batch modes that always block.
 */
export type DispatchShape = "single" | "parallel" | "chain" | "graph";

/**
 * Whether an EXPLICIT `background` value must be rejected for the dispatch
 * shape. Since #705 M2 (D1), explicit `background: true` launches a durable
 * background workflow for `chain`/`graph`, while omitted `background` stays
 * foreground via `defaultBackgroundFor`.
 */
export function shouldRejectBackgroundForBatch(
	_shape: DispatchShape,
	_explicit: boolean | undefined,
): boolean {
	return false;
}

/**
 * Issue #361: the CONDITIONAL default for `background` when the caller omits
 * it. Background wins only where it cannot weaken a gate:
 *
 *   - `chain`/`graph` stay foreground — they block by definition and an
 *     explicit `background: true` is still rejected at dispatch.
 *   - an effective approval mode that needs the interactive dialog
 *     (`always`) or gates on writes (`writes`) stays foreground — a
 *     background run has no dialog, so defaulting there would either break
 *     the run or silently auto-approve diffs the user asked to review.
 *   - everything else (single task, `tasks` fan-out, effective `auto`) is
 *     background: the tool returns an agent id immediately and the conductor
 *     is woken on terminal state.
 *
 * Explicit `true`/`false` always wins — callers spread `params.background ??
 * defaultBackgroundFor(...)`.
 */
export function defaultBackgroundFor(
	shape: DispatchShape,
	effectiveApprovalMode: ApprovalMode,
): boolean {
	if (shape === "chain" || shape === "graph") return false;
	return effectiveApprovalMode === "auto";
}

// ---------------------------------------------------------------------------
// The thinking-level dispatch-shape pre-flight (issue #412, rule 2)
// ---------------------------------------------------------------------------

/**
 * The notice the dispatch emits when it auto-switches the shape. The text
 * states the TRUE tool fact (why the shape matters), because that is the only
 * thing that makes the switch acceptable to the conductor that asked for
 * foreground: a foreground run has no transcript to resume, so a timeout there
 * loses the work, while a background run keeps its session and is retried on a
 * transport error.
 */
export const THINKING_SWITCH_NOTICE =
	"Dispatch pre-flight (no deadline means the durable path): a high/xhigh-thinking run was dispatched FOREGROUND with an explicit timeout. " +
	"The explicit timeout was dropped — foreground runs persist nothing, so a timeout there loses the run's whole context, while the 30-minute background deadline applies instead. " +
	"The run is now background; the conductor is woken on terminal state. Pass force: true to keep it foreground (state the reason in the task text).";

/** The pre-flight's verdict for one dispatch. */
export type ThinkingDispatchSwitch = "switch" | "drop-timeout" | "forced" | "none";

/**
 * The notice the dispatch emits on the SECOND arm (issue #431): the run was
 * going to be killed by its own explicit foreground timeout, but its approval
 * mode makes a background run impossible (or it never asked for one), so the
 * deadline is dropped and the shape stays foreground.
 *
 * Deliberately NOT `THINKING_SWITCH_NOTICE`: that text says "the run is now
 * background", which is a lie on this arm. The trade-off (no clock on a hung
 * child) is stated rather than hidden — a dropped deadline removes the only
 * bound the runner had.
 */
export const THINKING_TIMEOUT_DROP_NOTICE =
	"Dispatch pre-flight (no deadline means the durable path): a high/xhigh-thinking run carried an explicit timeout, but its effective approval mode needs the interactive approval dialog — a background run would be rejected ('always') or would silently auto-approve ('writes'), so the shape cannot move. " +
	"The explicit timeout was dropped and the run stays FOREGROUND: foreground runs have no default deadline, so no clock kills it, and the conductor's call blocks until the child settles. " +
	"The trade-off is explicit — a dropped deadline also removes the only clock on a child that hangs. Pass force: true to keep the explicit timeout.";

/**
 * Issue #412 (rule 2: "no deadline ⇒ durable path") — what should the
 * pre-flight do with this dispatch?
 *
 * The 2026-10-31 incident: a plan critique ran foreground under a 15-minute
 * timeout, was killed at ~14 minutes ("almost done"), and lost everything —
 * the background re-run then cost another 17 minutes. The decision was
 * conductor discretion; this predicate makes the durable shape the only one
 * for the runs where losing the context is expensive.
 *
 * One rule, two arms — the run must not be killable by its own deadline:
 *
 *   processChecks (the project opted into OUR process — issue #415)
 *     + thinkingLevel high|xhigh
 *     + an explicit timeout (the deadline that would kill it)
 *     + an effective FOREGROUND shape
 *
 *     → "switch": move to background and drop the timeout (the 30-minute
 *       background default applies) — used when a background run is possible.
 *     → "drop-timeout": keep foreground and drop the timeout (a foreground
 *       run has no default deadline since #423) — used when it is not:
 *         · `background: false` + effective `always`: switching there would be
 *           REJECTED (no dialog in background), and a pre-flight must never
 *           turn a valid dispatch into an error (#433);
 *         · `background` omitted where the #361 default resolved FOREGROUND
 *           (effective `writes`/`always`): the default already judged the
 *           approval mode, so the deadline is all that is left to remove.
 *
 * Deliberately exempt:
 *   - `processChecks: false` — this is a CONDUCTOR decision rule, not product
 *     behavior. A user's explicit foreground timeout is usually a budget cap,
 *     so overriding it could triple time and cost against their instruction.
 *     The umbrella flag (ADR 0019) is what makes the pre-flight opt-in; the
 *     predicate has no global mode.
 *   - `chain`/`graph` — an uncapped batch multiplies a hang across N units and
 *     has no per-unit pre-flight (#434); the exemption is about the BATCH now,
 *     not about `background: true` being rejected (which motivated it for the
 *     switch arm only).
 *   - an explicit `background: true` — the caller asked for background; there
 *     is no foreground deadline to lose.
 *   - an omitted `background` whose effective shape is background (`auto`) —
 *     the #361 default already chose the durable shape.
 *   - no explicit timeout — there is no deadline to drop.
 *   - `force: true` — the override, reported as `forced` (not `none`) so the
 *     caller can tell "kept by request" from "never applied". `force` carries
 *     no reason field (ADR 0007): the dispatch text is the reason.
 *     PRECEDENCE: force maps `switch`/`drop-timeout` → `forced`; an arm that
 *     computes `none` stays `none` REGARDLESS of force — there is nothing to
 *     override, and the call site's "foreground forced" log line must never
 *     print for a run that is already background.
 *
 * The omitted-background arm keys on the EFFECTIVE SHAPE via
 * `defaultBackgroundFor`, never on a re-spelled mode list — the same helper the
 * #361 default uses, so the two cannot disagree. `effectiveApprovalMode` is
 * resolved by `resolveEffectiveApprovalMode(params.approvalMode, state)` at the
 * call site, never read from the raw call param: a config-tier mode must reach
 * this predicate, and the `always` guard goes through `approvalBlocksBackground`
 * — the same helper the background gates reject with.
 *
 * INVARIANT (MAJ-7): "drop the timeout" is `params.timeout = undefined`, which
 * `resolveSubagentParams` merges as `params.timeout ?? preset?.timeout`. The
 * drop arm's no-deadline guarantee therefore holds ONLY because no preset can
 * carry a `timeout` at runtime (`presetFromFrontmatter` maps none, so
 * `SubagentPreset.timeout` is dead). If preset timeouts ever map, the drop
 * silently re-merges one, no test fails, and the notice becomes a lie — merge
 * or skip the preset value here first.
 *
 * `thinkingLevel` is the DECLARED level (per-call, else the named preset's),
 * not the capped one: `maxThinkingLevel` defaults to `off` for an unconfigured
 * session, so applying the cap here would disable the pre-flight exactly where
 * nobody configured anything — the drift this rule exists to remove.
 */
/**
 * #434 review (DRY): the two levels the pre-flight treats as "high thinking".
 * ONE member test, used by the dispatch predicate and by its unit projection —
 * the literal pair is shared core, not a documented divergence, and U10 pins
 * that the two predicates agree on the same declared pair.
 */
export function isHighDeclaredLevel(level: ThinkingLevel | string | undefined): boolean {
	return level === "high" || level === "xhigh";
}

export function resolveThinkingDispatchSwitch(input: {
	processChecks: boolean;
	thinkingLevel: ThinkingLevel | undefined;
	explicitBackground: boolean | undefined;
	timeout: number | undefined;
	force: boolean | undefined;
	shape: DispatchShape;
	/** The mode the child will actually run with (call param, else config). */
	effectiveApprovalMode: ApprovalMode;
}): ThinkingDispatchSwitch {
	if (!input.processChecks) return "none";
	if (input.shape === "chain" || input.shape === "graph") return "none";
	if (!isHighDeclaredLevel(input.thinkingLevel)) return "none";
	if (input.timeout === undefined) return "none";
	const base: ThinkingDispatchSwitch =
		input.explicitBackground === true
			? "none"
			: input.explicitBackground === false
				? approvalBlocksBackground(input.effectiveApprovalMode)
					? "drop-timeout"
					: "switch"
				: defaultBackgroundFor(input.shape, input.effectiveApprovalMode)
					? "none"
					: "drop-timeout";
	if (base === "none") return "none";
	return input.force === true ? "forced" : base;
}

/**
 * The notice a batch dispatch emits when the UNIT projection of the same rule
 * (issue #434) removes a unit's own declared deadline.
 *
 * Emitted at most once per dispatch, at the first affected unit's run — so the
 * wording deliberately claims NO completeness: it names that one unit and says
 * when the others are judged. A unit cancelled before its run is never named,
 * and a unit whose own declaration is not eligible gets no line at all.
 *
 * Deliberately NOT `THINKING_TIMEOUT_DROP_NOTICE`: that text reasons about the
 * DISPATCH's effective approval mode, which says nothing about a unit that
 * declared its own pair inside a batch the caller already shaped.
 */
export const THINKING_UNIT_TIMEOUT_DROP_NOTICE =
	"Dispatch pre-flight (no deadline means the durable path): a batch unit declares its own high/xhigh thinking level with an explicit timeout, so that unit's timeout is dropped and it runs FOREGROUND — a foreground run has no default deadline, so no clock kills it. " +
	"Only the unit this notice is attached to is reported here; the other units are judged when each reaches its run, so a unit that has not started yet is not covered. " +
	"Pass force: true to keep the units' declared timeouts.";

/**
 * Whether a UNIT runs foreground or background — the unit's own shape, which
 * decides whether its declared deadline is a foreground hazard at all (issue
 * #434).
 *
 * Background units are excluded by construction: a `tasks` fan-out spawns its
 * units as detached background agents, where the deadline is the legitimate
 * 30-minute budget and dropping it would REMOVE a bound instead of adding
 * durability. Chain/graph units are always foreground (an explicit
 * `background: true` batch is rejected at dispatch).
 */
export type UnitShape = "foreground" | "background";

/**
 * Issue #434 — the UNIT projection of `resolveThinkingDispatchSwitch`.
 *
 * The dispatch rule only judges the DISPATCH-level pair (`params.thinkingLevel`
 * + `params.timeout`). Batch units carry their own (`schema.ts`
 * `STEP_HEAD_FIELDS`/`STEP_THINKING_LEVEL_FIELD`/`STEP_TAIL_FIELDS`) and
 * `mergeSubTaskParams` lets the unit win per field, so a unit declaring
 * `thinkingLevel: "high"` + `timeout: 600000` under no top-level pair
 * reproduced the 2026-11-06 incident for that unit alone: the dispatch
 * predicate exits early on `params.timeout === undefined`.
 *
 * Only ONE arm is available per unit — a unit cannot become its own background
 * dispatch (it is one spawn inside a batch the caller already shaped), so the
 * projection answers a boolean and never re-states the switch/drop-timeout
 * approval arms that decide a DISPATCH's shape.
 *
 * Eligible when ALL hold:
 *
 *   1. `processChecks` — threaded from `execute` so a unit is judged by the
 *      same project opt-in as its dispatch. NEVER re-read at the unit site: a
 *      relative `params.cwd` re-read (against the process cwd instead of
 *      `ctx.cwd`) measured `false` where the dispatch resolved `true`.
 *   2. `force !== true` — the override reaches units too; it is the caller's
 *      statement that the declared pair is intentional.
 *   3. the unit's EFFECTIVE DECLARED level is high/xhigh: its own declaration,
 *      else the dispatch's declared level, which the unit inherits. NOT
 *      `merged.thinkingLevel`: that value is CAPPED, and the default cap is
 *      `off`, so judging it would silently disable this guard exactly where
 *      nobody configured anything — the same drift #443 removed one level up.
 *   4. the MERGED timeout is defined and `> 0`. Only a positive timeout arms a
 *      foreground timer (`runner.ts`: `if (timeout && timeout > 0)`), and
 *      `mergeSubTaskParams` merges with `??`, so a declared `timeout: 0`
 *      OVERRIDES an inherited timeout and arms nothing — never eligible.
 *   5. the unit DECLARES the pair — a non-empty `thinkingLevel`, or `timeout`
 *      present (a `0` included: it is a declaration, it just never arms a
 *      timer). This is the #434/#431 boundary: a unit that declares NEITHER
 *      and inherits the dispatch's pair was already judged at dispatch level,
 *      including the chain/graph exemption — so inherited pairs stay exempt
 *      (pinned, not accidental) while unit-declared ones do not.
 *   6. the unit's shape is FOREGROUND (`unitShape`, passed explicitly so the
 *      exclusion is visible at the call site).
 *
 * The caller applies the effect — `merged.timeout = undefined` — before the
 * unit's run record is created, so the retry snapshot records an absent
 * deadline instead of restoring the cap (ADR 0009).
 */
export function shouldDropUnitTimeout(input: {
	processChecks: boolean;
	force: boolean | undefined;
	/** The DISPATCH's declared level, threaded from `execute` (clause 3). */
	dispatchDeclaredLevel: ThinkingLevel | undefined;
	unitShape: UnitShape;
	/** The unit's OWN declaration: `""`/`undefined` both mean "inherit". */
	declaredLevel: ThinkingLevel | "" | undefined;
	/** The unit's OWN timeout declaration (`undefined` = inherit). */
	declaredTimeout: number | undefined;
	/** `mergeSubTaskParams`' result: the deadline the unit would actually run with. */
	mergedTimeout: number | undefined;
}): boolean {
	if (!input.processChecks) return false;
	if (input.force === true) return false;
	if (input.unitShape !== "foreground") return false;
	const effectiveDeclaredLevel = input.declaredLevel || input.dispatchDeclaredLevel;
	if (!isHighDeclaredLevel(effectiveDeclaredLevel)) return false;
	if (input.mergedTimeout === undefined || input.mergedTimeout <= 0) return false;
	return Boolean(input.declaredLevel) || input.declaredTimeout !== undefined;
}

/**
 * The resolver's input: the dispatch-param fields resolution actually reads,
 * derived from the registered schema (issue #379) instead of re-spelled here.
 *
 * `task` is OPTIONAL because the schema says so (`chain`/`tasks`/`graph`
 * dispatches carry no mode-level task) — batch call sites therefore pass the
 * registered params object through unchanged. The four `params as {…}`
 * assertions this replaces existed only to claim a `task` the schema never
 * required. `resolveSubagentParams` defaults it with `?? ""`, which every
 * reader of the field treats like `undefined` (see the `task` line below).
 *
 * Compile-time coverage of this key list is ratcheted in index.ts
 * (`_ResolveInputCoverage`) — a schema field the resolver forgets is silent at
 * runtime, so only the compiler can catch it.
 */
export type ResolveInputParams = Pick<
	DelegateTaskParams,
	| "task"
	| "label"
	| "preset"
	| "systemPrompt"
	| "inheritSystemPrompt"
	| "thinkingLevel"
	| "outputFile"
	| "outputSchema"
	| "maxRunCostUsd"
	| "maxTokens"
	| "timeout"
	| "cwd"
	| "tools"
	| "excludeTools"
	| "noBuiltinTools"
	| "gitMode"
	| "worktreePolicy"
	| "sandbox"
	| "sandboxNetwork"
	| "sandboxReadOnlyPaths"
	| "dryRun"
	| "approvalMode"
	| "template"
	// Capability-block override: carried here so the validation call sites
	// (which receive the resolved params) can forward it to validatePreTask.
	// Resolution itself ignores it.
	| "force"
>;

/**
 * Issue #412: resolve the preset a dispatch will actually run with, INCLUDING
 * the auto-route decision. Extracted from `resolveSubagentParams` so the
 * dispatch pre-flight can ask "what thinking level will this run have?"
 * without re-spelling the routing condition — a second copy of that condition
 * is exactly the silent drift `_ResolveInputCoverage` and the KNOWN_DELEGATE_KEYS
 * ratchet exist to prevent.
 *
 * `name` is what the caller asked for (or the routed match); `preset` is the
 * resolved record, `undefined` when neither exists. `autoRouted` distinguishes
 * a routed match from an explicit request (the caller logs the evidence).
 */
export function resolveDispatchPreset(
	params: Pick<
		ResolveInputParams,
		"preset" | "template" | "tools" | "excludeTools" | "noBuiltinTools" | "task"
	>,
	state: Pick<SessionState, "builtinPresets" | "customPresets">,
): { name?: string; preset?: SubagentPreset; autoRouted: boolean; keyword?: string } {
	if (params.preset) {
		return { name: params.preset, preset: getPreset(params.preset, state.builtinPresets, state.customPresets), autoRouted: false };
	}
	// E2: an explicit template or tool preference is intent that must win over
	// keyword routing (issue #57) — unchanged from the resolver's rule.
	const hasExplicitToolPreference =
		params.tools !== undefined ||
		params.excludeTools !== undefined ||
		params.noBuiltinTools !== undefined;
	if (params.template || hasExplicitToolPreference) return { autoRouted: false };
	const matched = classifyTask(
		// Issue #606 (§3b): classify the BODY, never the header. `classifyTask`
		// matches keywords over the whole string, first rule wins, so a mandatory
		// `dispatch: review` line would re-route a task whose body said "write
		// tests" — a dispatch line must not be a routing decision. The header is
		// stripped here (the caller), not in the classifier: the classifier's
		// contract is "classify the text you are given", and T10/P9 pin both
		// halves — the body-only preset, and that the whole task would differ.
		splitDispatchHeader(params.task ?? "").body,
		getAllPresets(state.builtinPresets, state.customPresets),
	);
	if (!matched) return { autoRouted: false };
	return {
		name: matched.preset,
		preset: getPreset(matched.preset, state.builtinPresets, state.customPresets),
		autoRouted: true,
		keyword: matched.keyword,
	};
}

/**
 * Resolve effective `gitMode` from explicit per-call param, legacy preset-name
 * fallback, and session config default.
 *
 * QUIRK (pre-existing, preserved from the original closure): gitMode merges
 * from preset?.NAME, not a preset gitMode field (SubagentPreset has none).
 * A preset literally named "branch"/"none" would silently set gitMode.
 * Deliberately NOT changed here — altering it is a behavior change beyond
 * issue #59's scope. Confined strictly to "branch" | "none" so a preset
 * named "worktree" never silently enables worktree mode.
 */
export function resolveGitMode(
	rawGitMode: unknown,
	presetName: string | undefined,
	configGitMode: GitMode,
): GitMode {
	if (isGitMode(rawGitMode)) return rawGitMode;
	if (presetName === "branch" || presetName === "none") return presetName;
	return configGitMode;
}

/**
 * Resolve effective execution sandbox mode: explicit per-call param > preset >
 * session config default (`"none"`).
 */
export function resolveSandboxMode(
	rawSandbox: unknown,
	presetSandbox: SandboxMode | undefined,
	configSandbox: SandboxMode,
): SandboxMode {
	if (isSandboxMode(rawSandbox)) return rawSandbox;
	if (isSandboxMode(presetSandbox)) return presetSandbox;
	return isSandboxMode(configSandbox) ? configSandbox : "none";
}

export function resolveSubagentParams(
	params: ResolveInputParams,
	state: SessionState,
	ctx: ExtensionContext,
	log: Logger,
): ResolvedParams & {
	resolvedGitMode: GitMode;
	gitModeExplicit: boolean;
	resolvedWorktreePolicy?: WorktreePolicy;
	resolvedSandbox: SandboxMode;
	resolvedSandboxNetwork: boolean;
	resolvedSandboxReadOnlyPaths: string[];
	resolvedDryRun: boolean;
	resolvedApprovalMode: ApprovalMode;
	resolvedPreset?: SubagentPreset;
	autoRoutedPreset?: SubagentPreset; // set only when autoRoutePreset chose it
	/** Set only when auto-route chose the preset: the keyword that matched —
	 * the evidence the dispatch result surfaces (auto-route transparency). */
	autoRouteKeyword?: string;
} {
	// E2: Auto-route to best preset only when the conductor expressed NO
	// explicit preference — an explicit preset, template, or tool parameters
	// (tools/excludeTools/noBuiltinTools) all count as intent that must win over
	// keyword-based routing (issue #57). The rule lives in `resolveDispatchPreset`
	// so the dispatch pre-flight (#412) resolves the SAME preset this merge does.
	const routed = resolveDispatchPreset(params, state);
	const resolvedPreset = routed.name;
	const wasAutoRouted = routed.autoRouted;
	const routeKeyword = routed.keyword;
	if (wasAutoRouted) {
		log.info("Auto-routed task to preset", { preset: resolvedPreset, keyword: routeKeyword });
	}

	const preset = resolvedPreset
		? getPreset(resolvedPreset, state.builtinPresets, state.customPresets)
		: undefined;
	const autoRoutedPreset = wasAutoRouted ? preset : undefined;

	// The DECLARED level (per-call, else the selected preset's) — read through the
	// shared helper so both dispatch guards (issue #443) judge exactly the value
	// this merge resolves, not a second interpretation of it.
	const mergedThinkingLevel = declaredThinkingLevel(
		params.thinkingLevel,
		preset?.thinkingLevel,
	) as ThinkingLevel | undefined;
	const mergedSystemPrompt = params.systemPrompt ?? preset?.systemPrompt;
	const mergedInheritSP = params.inheritSystemPrompt ?? preset?.inheritSystemPrompt;
	const mergedOutputFile = params.outputFile ?? preset?.outputFile;
	const mergedOutputSchema = params.outputSchema ?? preset?.outputSchema;
	const mergedMaxRunCostUsd = params.maxRunCostUsd ?? preset?.maxRunCostUsd;
	const mergedMaxTokens = params.maxTokens ?? preset?.maxTokens;
	const mergedTimeout = normalizeTimeout(params.timeout ?? preset?.timeout);
	const mergedTools = params.tools ?? preset?.tools;
	// Fix: edit depends on write in pi's tool system.
	// If edit is in the allowlist but write is not, all tools fail to resolve.
	const resolvedTools = mergedTools && mergedTools.includes("edit") && !mergedTools.includes("write")
		? [...mergedTools, "write"]
		: mergedTools;
	const mergedExcludeTools = params.excludeTools ?? preset?.excludeTools;
	const mergedNoBuiltinTools = params.noBuiltinTools ?? preset?.noBuiltinTools;

	// #684 M3: dryRun always selects the disposable linked worktree (overrides
	// config defaults and preset-name quirks); explicit conflicts are rejected
	// pre-spawn by `invalidDryRunRejection`.
	const resolvedDryRun = params.dryRun === true;
	const rawGitMode = resolveGitMode(params.gitMode, preset?.name, state.config.gitMode);
	const resolvedGitMode = resolvedDryRun ? "worktree" : rawGitMode;
	const gitModeExplicit = resolvedDryRun || isGitMode(params.gitMode);
	const resolvedWorktreePolicy: WorktreePolicy | undefined = resolvedDryRun
		? "diff-and-discard"
		: isWorktreePolicy(params.worktreePolicy)
			? params.worktreePolicy
			: undefined;
	const resolvedSandbox = resolveSandboxMode(params.sandbox, preset?.sandbox, state.config.sandbox);
	const resolvedSandboxNetwork = (params.sandboxNetwork ?? preset?.sandboxNetwork) === true;
	const resolvedSandboxReadOnlyPaths = params.sandboxReadOnlyPaths ?? preset?.sandboxReadOnlyPaths ?? [];

	// P4: Resolve approval mode: per-call param > state config > default "writes"
	// (shared with the dispatch chokepoint's background default, issue #361).
	const resolvedApprovalMode = resolveEffectiveApprovalMode(params.approvalMode, state);

	const thinkingLevel = resolveThinkingLevel(
		mergedThinkingLevel,
		state.config.maxThinkingLevel,
	);

	const toolOptions: SubagentToolOptions | undefined =
		resolvedTools || mergedExcludeTools || mergedNoBuiltinTools
			? {
					tools: resolvedTools,
					excludeTools: mergedExcludeTools,
					noBuiltinTools: mergedNoBuiltinTools,
				}
			: undefined;

	return {
		// "" ≡ undefined at all three readers of the field: mergeSubTaskParams
		// (`subTask.task || globalParams.task`), validatePreTask
		// (`config.task || ''`) and classifyTask (`if (!task …)`).
		task: params.task ?? "",
		label: params.label?.trim() || undefined,
		inheritSP: mergedInheritSP !== false,
		customSP: mergedSystemPrompt,
		outputFile: mergedOutputFile,
		outputSchema: mergedOutputSchema,
		...(mergedMaxRunCostUsd !== undefined ? { maxRunCostUsd: mergedMaxRunCostUsd } : {}),
		...(mergedMaxTokens !== undefined ? { maxTokens: mergedMaxTokens } : {}),
		timeout: mergedTimeout,
		effectiveCwd: params.cwd || ctx.cwd,
		thinkingLevel,
		toolOptions,
		resolvedGitMode,
		gitModeExplicit,
		resolvedWorktreePolicy,
		resolvedSandbox,
		resolvedSandboxNetwork,
		resolvedSandboxReadOnlyPaths,
		resolvedDryRun,
		resolvedApprovalMode,
		resolvedPreset: preset,
		autoRoutedPreset,
		autoRouteKeyword: autoRoutedPreset ? routeKeyword : undefined,
	};
}
