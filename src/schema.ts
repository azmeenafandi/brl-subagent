// Purpose: The registered `delegate_task` parameter schema — the single source of truth for its types.
/**
 * delegate_task parameter schema — the SINGLE source of truth (issue #239).
 * index.ts registers this object; DelegateTaskParams (types.ts) is
 * Static<typeof delegateTaskParamsSchema>, so schema and types cannot drift.
 */
import { Type } from "typebox";
import { MAX_CHAIN_STEPS, MAX_PARALLEL_TASKS, MAX_GRAPH_TASKS, THINKING_LEVELS } from "./types";

/**
 * Issue #381 (audit D7): the per-unit fields registered for `chain[]` steps,
 * `tasks[]` items and `graph[]` nodes — defined once here, spread into the
 * three `Type.Object` literals below.
 *
 * The modes differ only in their `task` wording, whether the unit carries a
 * per-unit `priority` (chain[] does not: its steps never compete for a
 * concurrency slot, array order IS the priority), and graph's node-only
 * `id`/`dependsOn`. Those differences are slotted at their existing positions
 * because the registered key ORDER is part of the contract — the schema is the
 * LLM contract, so this extraction must not reorder a single field.
 */
const STEP_HEAD_FIELDS = {
	label: Type.Optional(Type.String({})),
	model: Type.Optional(Type.String({ description: "Model override for this step (provider/model-id). Defaults to the global subagent model." })),
};

/**
 * Issue #443: the accepted thinking levels as a schema `enum`, derived from
 * `THINKING_LEVELS` so the declaration cannot drift from the runtime guard
 * (`isThinkingLevel`).
 *
 * The EMPTY STRING is a member on purpose: it is an existing declaration with a
 * meaning (call level → the configured maximum, per unit → inherit the global
 * level), so the enum must not turn it into a validation failure. An `enum`
 * beats a union of literals here because pi-schema's error names the whole set
 * (`thinkingLevel: expected one of [...]`) instead of only the first branch.
 *
 * This is the FIRST line of defence only: pi validates raw tool arguments, so
 * a preset object, a restored `retryRunId` value, the transport retry's rebuilt
 * params and every per-unit declaration reach the handler WITHOUT passing here.
 * `invalidThinkingLevelRejection` (prelude.ts) is the runtime guard.
 */
const THINKING_LEVEL_ENUM = [...THINKING_LEVELS, ""];

const STEP_THINKING_LEVEL_FIELD = {
	thinkingLevel: Type.Optional(
		Type.String({
			enum: THINKING_LEVEL_ENUM,
			description:
				"Thinking level override for this subtask. Same values and rules as the call-level thinkingLevel: " +
				`${THINKING_LEVELS.join(", ")} (exact match). An unknown value rejects the whole batch before anything starts. ` +
				"Empty inherits the call-level level.",
		}),
	),
};

/** Per-unit concurrency priority — tasks[] and graph[] only (issue #114). */
const STEP_PRIORITY_FIELD = {
	priority: Type.Optional(
		Type.Union([
			Type.Literal("critical"),
			Type.Literal("high"),
			Type.Literal("normal"),
			Type.Literal("low"),
		], { description: "Concurrency priority for this subtask (overrides the call-level default)." }),
	),
};

/** Per-unit worktree teardown policy — tasks[] only (not chain[] or graph[]). */
const STEP_WORKTREE_POLICY_FIELD = {
	worktreePolicy: Type.Optional(
		Type.Union(
			[
				Type.Literal("keep-branch"),
				Type.Literal("diff-and-discard"),
				Type.Literal("auto-merge"),
			],
			{
				description:
					"Worktree teardown policy override for this subtask: 'keep-branch', 'diff-and-discard', or 'auto-merge'.",
			},
		),
	),
};

/** Issue #705 M1: validated structured-output JSON Schema object for one subtask. */
const OUTPUT_SCHEMA_FIELD = {
	outputSchema: Type.Optional(
		Type.Record(Type.String(), Type.Any(), {
			description:
				"JSON Schema object (top-level type \"object\") the subagent's structured output must satisfy. " +
				"Validated pre-spawn and live; invalid output settles the unit as failed with errorCategory 'schema_violation'.",
		}),
	),
};

const STEP_TAIL_FIELDS = {
	cwd: Type.Optional(Type.String({})),
	timeout: Type.Optional(Type.Number({})),
	maxRunCostUsd: Type.Optional(
		Type.Number({
			description:
				"Per-run budget cap for this unit (positive finite USD). Live usage crossing it aborts only this unit with errorCategory 'budget_exceeded'.",
		}),
	),
	maxTokens: Type.Optional(
		Type.Number({
			description:
				"Per-run cumulative total-token cap for this unit (positive integer). Live usage crossing it aborts only this unit with errorCategory 'budget_exceeded'.",
		}),
	),
	outputFile: Type.Optional(Type.String({})),
	...OUTPUT_SCHEMA_FIELD,
	tools: Type.Optional(Type.Array(Type.String({}))),
	excludeTools: Type.Optional(Type.Array(Type.String({}))),
	noBuiltinTools: Type.Optional(Type.Boolean({})),
	systemPrompt: Type.Optional(Type.String({})),
	inheritSystemPrompt: Type.Optional(Type.Boolean({})),
};

export const delegateTaskParamsSchema = Type.Object({
			task: Type.Optional(Type.String({
				description: "Detailed description of the task for the subagent to complete (required for single mode, optional for chain/tasks/graph)",
			})),
			systemPrompt: Type.Optional(
				Type.String({
					description:
						"Custom system prompt or additional instructions for the subagent. " +
						"When inheritSystemPrompt is true (default), this is appended after the inherited prompt. " +
						"When inheritSystemPrompt is false, this replaces the inherited prompt entirely.",
				}),
			),
			inheritSystemPrompt: Type.Optional(
				Type.Boolean({
					description:
						"Whether to inherit the main agent's system prompt. " +
						"Default: true. Set to false to use only your custom systemPrompt, " +
						"or to avoid passing a large inherited prompt to the subagent.",
				}),
			),
			thinkingLevel: Type.Optional(
				Type.String({
					enum: THINKING_LEVEL_ENUM,
					description:
						"Requested thinking level for this subagent call. " +
						`One of: ${THINKING_LEVELS.join(", ")} — matched exactly, so case and whitespace matter. ` +
						"An unknown value is rejected (pi's own `max` is not a delegated level). " +
						"Capped at the user's configured maximum. If omitted, or an empty string, the user's configured level is used.",
				}),
			),
			outputFile: Type.Optional(
				Type.String({
					description:
						"Project-relative path where the subagent should write its full findings. " +
						"When provided, the subagent is instructed to write complete output to this file " +
						"and return only a structured summary.",
				}),
			),
			...OUTPUT_SCHEMA_FIELD,
			label: Type.Optional(
				Type.String({
					description:
						"Human-readable label for this subagent (e.g., 'security-audit', 'docs-review'). " +
						"Appears in the status bar and tool call display. " +
						"Omit to use the default anonymous counter.",
				}),
			),
			model: Type.Optional(Type.String({ description: "Model override (provider/model-id). Defaults to the global subagent model." })),
			timeout: Type.Optional(
				Type.Number({
					description:
						"Maximum time in milliseconds the subagent is allowed to run. " +
						"A **background** run with no valid timeout (none passed, or normalized away) gets the 30-minute default deadline; a **foreground** run has no default. " +
						"An explicit **positive** timeout is honored as given, except values that normalize to no timeout (a raw value `≥ 2^31-1` or a nonpositive value; a background run then gets the 30-minute default, a foreground run has none) and the opt-in `processChecks` high/xhigh foreground switch, which may drop an explicit timeout. " +
						"**Foreground expiry** kills the process (SIGTERM, 5s grace, then SIGKILL); the expired attempt's result is a timeout error, and with `retryOnTimeout: true` the tool may retry automatically and return the later result. " +
						"**Background expiry** requests a cooperative abort — a prompt that ignores it keeps running; the run's **timeout snapshot** (`failed`/`timeout`) is written at expiry, and a later settle **amends** that record (never re-classifies it).",
				}),
			),
			maxRunCostUsd: Type.Optional(
				Type.Number({
					description:
						"Per-run budget cap in USD (positive finite number). Live usage crossing it aborts the run with errorCategory 'budget_exceeded' and an honest error naming the cap, observed cost, and limit. Per-unit overrides on chain/tasks/graph take precedence.",
				}),
			),
			maxTokens: Type.Optional(
				Type.Number({
					description:
						"Per-run cumulative total-token cap (positive integer). Live usage crossing it aborts the run with errorCategory 'budget_exceeded' and an honest error naming the cap, observed tokens, and limit. Per-unit overrides on chain/tasks/graph take precedence.",
				}),
			),
			cwd: Type.Optional(
				Type.String({
					description:
						"Working directory for the subagent. Must be an existing directory. " +
						"Defaults to the conductor's current working directory.",
				}),
			),
			tools: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Explicit allowlist of tool names for the subagent. Maps to pi's --tools flag. " +
						"An EMPTY array means no child tools (pi --no-tools); omitting the field keeps pi's defaults.",
				}),
			),
			excludeTools: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Tool names to disable for the subagent. Maps to pi's --exclude-tools flag.",
				}),
			),
			noBuiltinTools: Type.Optional(
				Type.Boolean({
					description:
						"Disable all built-in tools for the subagent. Maps to pi's --no-builtin-tools flag.",
				}),
			),
			preset: Type.Optional(
				Type.String({
					description:
						"Name of a saved delegation preset (created via /brl-subagent preset). " +
						"Preset values are used as defaults; explicit parameters on this call override them.",
				}),
			),
			template: Type.Optional(
				Type.String({
					description:
						"Name of a saved task template. Use with params to fill template slots. " +
						"Templates are file-backed: 9 builtin templates ship with the extension " +
						"(browse via /brl-subagent templates); override or add via .md files in " +
						"~/.pi/agent/brl-subagent/templates/ or .pi/brl-subagent/templates/ " +
						"(project-local wins over user-global over builtin).",
				}),
			),
			params: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description:
						"Parameter values for template ${param} slots. " +
						"Keys are param names, values are the substitution text.",
				}),
			),
			retryRunId: Type.Optional(
				Type.String({
					description:
						"ID of a previously failed subagent run to retry. " +
						"The retry rebuilds the parameter object from a fixed field set, falling back to the " +
						"original run's recorded values, with explicit values on this call winning: task, label, " +
						"model, preset, systemPrompt, inheritSystemPrompt, thinkingLevel, priority, outputFile, " +
						"timeout, cwd, tools, excludeTools, noBuiltinTools, maxRunCostUsd, maxTokens, background, gitMode, approvalMode, force. " +
						"The execution-shape fields ARE restored: a retried background run stays background (with its " +
						"completion wake), and a retried branch-mode run keeps its work branch, its approvalMode " +
						"gating and its force override. Qualify that by the effective gitMode - when neither the record " +
						"nor this call carries one, the configured default applies, which may still be 'branch'. " +
						"Not restored: chain/tasks/graph and params, so a retried multi-step run silently degrades to a " +
						"single task - re-issue it fresh. retryOnTimeout is explicit-only: never restored, honoured when passed. " +
						"template is asymmetric: the original's template is NOT restored, but a template passed on the " +
						"retry call DOES take effect (it is resolved before the retry merge). " +
						"Fan-out units (parallel/chain/graph origin) record no background, so retrying one is a single " +
						"foreground run - pass background: true for a background retry. " +
						"Only works with runs that ended in failure (exitCode != 0, timeout, error, or abort).",
				}),
			),
			resumeWorkflowId: Type.Optional(
				Type.String({
					description:
						"ID (or unique 8+ hex prefix) of an interrupted or failed durable background workflow (chain/graph) to resume. " +
						"Skips already-completed node checkpoints (never re-runs them), re-evaluates live Policy-as-Code rules for remaining nodes, " +
						"and re-runs failed/interrupted/skipped/pending nodes.",
				}),
			),
			gitMode: Type.Optional(
				Type.String({
					description:
						"Git integration mode for this subagent call. " +
						"'worktree' runs the subagent in an isolated linked git worktree on a new branch without touching the host checkout. " +
						"'branch' creates a work branch in-place, captures the diff, and switches back. " +
						"'none' (default) does nothing. Falls back to the configured default.",
				}),
			),
			worktreePolicy: Type.Optional(
				Type.Union(
					[
						Type.Literal("keep-branch"),
						Type.Literal("diff-and-discard"),
						Type.Literal("auto-merge"),
					],
					{
						description:
							"Teardown policy when gitMode is 'worktree': " +
							"'keep-branch' removes the worktree and keeps a non-empty work branch; " +
							"'diff-and-discard' removes the worktree and deletes the branch after capturing the diff; " +
							"'auto-merge' removes the worktree and merges into the host base branch if clean (falling back to 'keep-branch' otherwise). " +
							"Defaults to 'keep-branch' for background and tasks, and follows approvalMode for single foreground.",
					},
				),
			),
			sandbox: Type.Optional(
				Type.Union(
					[
						Type.Literal("none"),
						Type.Literal("os"),
						Type.Literal("docker"),
					],
					{
						description:
							"Execution sandbox tier for this subagent call: " +
							"'os' enforces Tier 1 OS containment (Linux bwrap / macOS sandbox-exec) across file tools, search tools, and bash, masking host credentials and blocking .git writes; " +
							"'docker' enforces Tier 2 containment by running bash/find/grep in an ephemeral docker run --rm container with only policy roots mounted at identical host paths (requires an explicit image from brl-subagent.sandboxDockerImage or BRL_SANDBOX_DOCKER_IMAGE; never implicitly pulls); " +
							"'none' (default) runs unsandboxed. Fails closed pre-spawn if the requested tier's binary/daemon/image is unavailable.",
					},
				),
			),
			sandboxNetwork: Type.Optional(
				Type.Boolean({
					description:
						"Allow outbound network access inside a sandbox (sandbox: 'os' or 'docker'). Default: false (network disabled: bwrap --unshare-net / sandbox-exec deny network* / docker --network=none).",
				}),
			),
			sandboxReadOnlyPaths: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Additional host paths to expose read-only inside a sandbox (sandbox: 'os' or 'docker'). " +
						"Protected host credential paths are always denied even if listed here.",
				}),
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description:
						"Preview mode (default false): run in a disposable managed git worktree, capture the full structured diff, and unconditionally discard the worktree and branch (even on failure or abort) — the host repository and branches stay clean. " +
						"Composes orthogonally with sandbox 'none' | 'os' | 'docker' and works with single, tasks, chain, and graph shapes. Explicit gitMode 'none'/'branch' is rejected pre-spawn.",
				}),
			),
			retryOnTimeout: Type.Optional(
				Type.Boolean({
					description:
						"If true and a FOREGROUND subagent times out, automatically retry with the same parameters. " +
						"Only retries once — the second timeout is treated as a final failure. " +
						"A background run is not retried on its deadline, but it is retried once automatically on a transport-class error; any other background failure needs an explicit retryRunId.",
				}),
			),
			approvalMode: Type.Optional(
				Type.String({
					description:
						"Change approval mode: auto (never ask), writes (ask when files changed), " +
						"always (ask every time). Default is user config (/brl-subagent approval).",
				}),
			),
			force: Type.Optional(
				Type.Boolean({
					description:
						"Override for capability pre-flight errors (default false). A dispatch is blocked when the task clearly needs a capability the resolved toolset lacks — " +
						"a run/execute/test/compile/benchmark task with no bash, or an exploration task (search/grep/find/list/locate/glob) with none of find/ls/grep/bash. " +
						"Set force: true to dispatch anyway: the mismatch is then delivered as a warning in the result instead of rejecting the call. " +
						"Warnings are surfaced either way. force never suppresses outputFile-without-write conflicts.",
				}),
			),
			background: Type.Optional(
				Type.Boolean({
					description:
						"Run the subagent in the background without blocking the conductor. " +
						"When true, the tool returns immediately with an agent ID (or workflow ID for chain/graph). " +
						"The conductor is woken with a completion message; use get_subagent_result for post-wake retrieval and stall checks. " +
						"Supports single, tasks fan-out (one background agent and wake per task), and durable background chain/graph workflows (requires explicit background: true; omitted background stays foreground for chain/graph). " +
						"Default: conditional. Omitted, a single task or tasks fan-out runs in the BACKGROUND when the effective approvalMode is 'auto' (call param, else config); it stays foreground for 'writes'/'always' (a background run has no approval dialog, so the gate must stay in front of the user) and for chain/graph, which stay foreground unless background: true is passed explicitly. " +
						"Pass background: false for a quick probe whose answer the next step needs inline. Explicit true/false wins. ONE pre-flight exception exists, and only in a project that opted into its own process checks (package.json `brl-subagent.processChecks: true`; this repository): a high/xhigh-thinking dispatch that resolves FOREGROUND and carries an explicit timeout loses that timeout, because a foreground run persists nothing and a deadline there loses all its work. The shape it lands in depends on the effective approvalMode (call param, else config), in two outcomes: when a background run is possible (explicit background: false with 'auto'/'writes') the dispatch is switched to background, where the 30-minute default applies; when it is not (an effective 'always', which background cannot present a dialog for, or an omitted background whose approval mode keeps it foreground) the run STAYS FOREGROUND with NO deadline at all, so the call blocks until the child settles instead of being killed. Either outcome is announced to the conductor and the user; pass force: true to keep the explicit timeout. The same judgement is made PER BATCH UNIT: a tasks/chain/graph unit that declares its own high/xhigh thinking level with a positive timeout has that unit's timeout dropped before it runs, while a background fan-out unit keeps its own — there the deadline is the budget. Without that project opt-in the explicit shape and its timeout stand. " +
						"A background run defaults to a 30-minute deadline when no timeout is given.",
				}),
			),
			priority: Type.Optional(
				Type.Union([
					Type.Literal("critical"),
					Type.Literal("high"),
					Type.Literal("normal"),
					Type.Literal("low"),
				], {
					description: "Concurrency priority for this delegation: critical, high, normal, or low. Higher-priority delegations queue ahead. Defaults to normal.",
				})
			),
			// Issue #114: NO per-step `priority` on chain[] — chain steps never
			// compete for concurrency slots (the chain holds ONE slot for its whole
			// duration); array order IS the priority.
			chain: Type.Optional(Type.Array(Type.Object({
				task: Type.String({ description: "Task description. Use {previous} or {previous.field.path} to reference the previous step output (structuredOutput JSON when present, else text)." }),
				...STEP_HEAD_FIELDS,
				...STEP_THINKING_LEVEL_FIELD,
				...STEP_TAIL_FIELDS,
			}), {
				description: "Sequential chain of tasks. Each step receives the previous step output via {previous} or {previous.field.path} (dot-paths fail closed if missing). Chain stops at the first failure. Supports gitMode 'worktree', dryRun, and explicit background: true. Max " + MAX_CHAIN_STEPS + " steps."
			})),
			tasks: Type.Optional(Type.Array(Type.Object({
				task: Type.String({ description: "Task description for this parallel subtask" }),
				...STEP_HEAD_FIELDS,
				...STEP_THINKING_LEVEL_FIELD,
				...STEP_PRIORITY_FIELD,
				...STEP_WORKTREE_POLICY_FIELD,
				...STEP_TAIL_FIELDS,
			}), {
				description: "Parallel tasks to execute concurrently. All tasks run regardless of individual failures. Max " + MAX_PARALLEL_TASKS + " tasks."
			})),
			graph: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ description: "Unique identifier for this task node" }),
				task: Type.String({ description: "Task description. Use {<nodeId>} or {<nodeId>.field.path} to reference output from another task (word-character id; dot-paths fail closed if missing)." }),
				...STEP_HEAD_FIELDS,
				dependsOn: Type.Optional(Type.Array(Type.String({}), { description: "IDs of tasks that must complete before this one starts" })),
				...STEP_THINKING_LEVEL_FIELD,
				...STEP_PRIORITY_FIELD,
				...STEP_TAIL_FIELDS,
			}), {
				description: "Declare tasks with dependencies. The scheduler parallelizes independent tasks and sequences dependent ones. Supports gitMode 'worktree' (with deterministic multi-parent merges failing closed on conflict), dryRun, and explicit background: true. Max " + MAX_GRAPH_TASKS + " tasks."
			})),
		});
