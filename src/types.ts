// Purpose: Shared types, constants, and the error/termination classification taxonomy.
/**
 * brl-subagent — Type Definitions
 *
 * All shared type definitions and constants for the brl-subagent extension.
 */

import type { DispatchKind } from "./dispatch-header";
import type { RunPolicySnapshot } from "./policy";
import type { delegateTaskParamsSchema } from "./schema";
import type { TranscriptMessage } from "./transcript-tail";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

export type ApprovalMode = "auto" | "writes" | "always";

export const COMPLETION_NOTIFY_MODES = ["all", "failed", "off"] as const;
export type CompletionNotifyMode = (typeof COMPLETION_NOTIFY_MODES)[number];

export const DEFAULT_COMPLETION_NOTIFY: CompletionNotifyMode = "all";

// Option B U3 (D4): boot recovery posture. "offer" surfaces interrupted runs
// (Run History row + one boot notice); "off" silences the notice and marks
// newly dispatched runs so they are never offered. "auto" is deliberately NOT
// a member (U4 territory), enforced by RECOVERY_MODES being the shape guard.
export const RECOVERY_MODES = ["offer", "off"] as const;
export type RecoveryMode = (typeof RECOVERY_MODES)[number];

export const DEFAULT_RECOVERY: RecoveryMode = "offer";

/**
 * Issue #616: the TERMINAL statuses of an agent record — one definition, shared
 * by `session-manager`'s `isTerminalAgentStatus` (the long-standing export) and
 * by the stop contract, which must not accept the word "Stopped" for a record
 * that is still live.
 */
export const TERMINAL_AGENT_STATUSES = ["completed", "failed", "stopped"] as const;

export function isTerminalAgentStatusValue(status: AgentStatus): boolean {
	return (TERMINAL_AGENT_STATUSES as readonly string[]).includes(status);
}

/**
 * Issue #616: WHY a retry attempt exists. Two different retries mint the same
 * lineage shape (same `dispatchId`, `resumeOf` pointing at the source,
 * `attempt + 1`), so the shape alone cannot tell them apart:
 *
 *   - `"transport"` — the background transport auto-retry (#365): the run died
 *     on a transport-class error and one replacement was dispatched for it.
 *     It is part of the dispatch a `stop_subagent` aims at.
 *   - `"manual"` — a caller-driven retry (`retryRunId`): a run someone
 *     deliberately started. A stop aimed at the original dispatch must NOT
 *     halt it (naming it directly does).
 *
 * Additive by contract: a record written before this field exists lacks it, and
 * ABSENT READS AS **UNKNOWN** — never as either cause, and never as the
 * stop-scoped one. Inference from the parent's failure class cannot substitute:
 * a manual retry of a transport-failed attempt looks identical (issue #616 F6).
 */
export const RETRY_CAUSES = ["transport", "manual"] as const;
export type RetryCause = (typeof RETRY_CAUSES)[number];

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/**
 * Issue #443: the ONE membership test for a thinking level — the guard every
 * seam that can launch a subagent calls before a DECLARED level is resolved.
 *
 * Why it is not `resolveThinkingLevel`: that function CLAMPS, and it cannot
 * report failure. An unknown value (`"bogus"`, `"MAX"`, `" high"`) has index
 * -1, so `THINKING_LEVELS[Math.min(-1, maxIdx)]` is `undefined` — the level is
 * then erased into argv as `--thinking undefined`, pi warns and runs at ITS OWN
 * default, and the configured cap is bypassed rather than a launch refused.
 * Callers therefore check membership first and keep `resolveThinkingLevel`
 * exactly as it is for valid input.
 *
 * Case- and whitespace-exact by construction (`THINKING_LEVELS.includes`), so
 * `"High"` and `" high"` are rejected too. `""` is NOT a level: the dispatch
 * seams preserve its existing meaning (top level → the configured maximum,
 * per unit → the global level), so the empty string is handled by them, not
 * here. pi's own `max` is not a delegated level.
 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export type Priority = "critical" | "high" | "normal" | "low";

export const PRIORITY_ORDER: Record<Priority, number> = {
	critical: 0,
	high: 1,
	normal: 2,
	low: 3,
};

export const DEFAULT_PRIORITY: Priority = "normal";

export type ErrorCategory =
	| "timeout"
	| "model_unavailable"
	| "tool_error"
	| "permission_denied"
	| "parse_error"
	| "aborted"
	| "exit_error"
	| "crash"
	| "unknown"
	// Issue #179: additive terminal-reason categories. "truncated" = the model
	// hit its output/context limit (stopReason "length"); "incomplete" = the
	// agent stopped mid-turn without a terminal answer (stopReason
	// "toolUse"/"deferred"/"pending"). Existing consumers treat categories as
	// string keys (metrics/SLA breakdown), so both are additive.
	| "truncated"
	| "incomplete"
	// Issue #705 Milestone 1: outputSchema validation failed after a clean exit.
	// Non-transport by construction; never triggers the automatic transport retry.
	| "schema_violation"
	// Issue #737: a live budget cap (maxRunCostUsd / maxTokens / session cost
	// ceiling) was crossed. Never auto-retried and never treated as a user abort.
	| "budget_exceeded";

// Issue #120 (Review round): single source of truth for the user-abort stamp.
// Used by the abort handler (runner.ts), the stopped/aborted settlement paths
// and the settle-handler catch-all (session-manager.ts), and matched (via its
// distinctive "aborted by user" substring) by classifyError below. Keep the
// literal in sync with classifyError — do NOT reword one without the other.
export const SUBAGENT_ABORTED_MESSAGE = "Subagent aborted by user";

// Issue #295: external-signal kill stamp. A SIGKILL/SIGTERM that was NOT staged
// by our own timeout/abort handler leaves no terminal event, and Node reports
// code === null for a signal death. The foreground close handler stamps this
// message (with the signal name) so classifyError can record the honest cause
// instead of the false 'done' that a fabricated exit 0 produced. Matched below
// on its distinctive "killed by external signal" substring (mirroring the
// SUBAGENT_ABORTED_MESSAGE match) — keep the literal in sync with classifyError.
export const SUBAGENT_SIGNAL_KILLED_MESSAGE = "Subagent killed by external signal";

// Issue #447: the honest stamp for a dispatch that never reached
// `session.prompt()`. Shared by the in-process pre-start cleanup
// (session-manager) and the boot scan's never-started finalize (recovery) so
// the two surfaces cannot describe the same non-event differently. It carries
// no classifyError keyword on purpose — a pre-start failure is `unknown`, not a
// timeout, an abort, or an exit error.
export const PROMPT_NEVER_ISSUED_MESSAGE = "Subagent prompt was never issued";

/**
 * Issue #616 (Q3): the stamp on a transport retry that a dispatch-scoped stop
 * cancelled while it was being set up — armed, but never prompted. Shared by the
 * pre-prompt gate that writes it (session-manager) and the stop tool, which
 * reports the cancel, so the two surfaces cannot describe the same non-event
 * differently.
 *
 * It deliberately carries the "aborted" vocabulary `classifyError` already maps
 * (like SUBAGENT_ABORTED_MESSAGE): a cancelled retry is a stop, never a failure.
 */
export const CANCELLED_RETRY_MESSAGE =
	"Transport retry stopped before its prompt was issued (cancelled by stop_subagent)";

/**
 * Classify a subagent result into an error category based on its errorMessage,
 * stopReason, exitCode, and stderr content. Inspects patterns in priority order.
 */
export function classifyError(result: SubagentResult): ErrorCategory {
	if (result.errorCategory === "schema_violation") return "schema_violation";
	// Issue #737: an already-stamped budget breach survives reclassification even
	// when the SDK reports stopReason "aborted" because we aborted the session.
	if (result.errorCategory === "budget_exceeded") return "budget_exceeded";
	if (result.stopReason === "aborted") return "aborted";
	// Issue #179: a terminal stopReason with no terminal answer is a failure in
	// its own right — classify it before the message/exitCode fallbacks so the
	// honest category wins (length → "truncated"; mid-turn → "incomplete").
	if (result.stopReason === "length") return "truncated";
	if (
		result.stopReason === "toolUse" ||
		result.stopReason === "deferred" ||
		result.stopReason === "pending"
	) {
		return "incomplete";
	}

	const msg = (result.errorMessage ?? "").toLowerCase();
	const err = (result.stderr ?? "").toLowerCase();

	if (msg.includes("timed out")) return "timeout";

	// Issue #120 (Track 1): an abort stamp written BEFORE a kill (the abort
	// handler) carries the honest source in errorMessage (SUBAGENT_ABORTED_MESSAGE,
	// "Subagent aborted by user"). classifyError can't infer an abort from a dead
	// process — the exitCode is just non-zero — so the stamped message must
	// survive reclassification. Matched on the EXACT stamped substring here so a
	// provider-side "stream aborted" is not misclassified as our user-abort (and
	// skips Track-2 enrichment); keep this substring in sync with
	// SUBAGENT_ABORTED_MESSAGE. The stamped category is preserved so it is not
	// clobbered by the exitError/unknown fallbacks below.
	if (msg.includes("aborted by user")) return "aborted";

	// Issue #295: a signal death we did NOT stage (no timeout/abort reason) is
	// stamped with SUBAGENT_SIGNAL_KILLED_MESSAGE + the signal name by the
	// foreground close handler. classifyError cannot infer it from the dead
	// process (a signal death carries no numeric code), so the stamp must survive
	// reclassification as a genuine crash — checked before the exitCode fallback,
	// which the -1 signal sentinel would otherwise turn into exit_error. Keep this
	// substring in sync with the constant above.
	if (msg.includes("killed by external signal")) return "crash";

	if (msg.includes("model not found") || msg.includes("model unavailable"))
		return "model_unavailable";

	if (msg.includes("permission denied") || msg.includes("eacces")) return "permission_denied";

	if (err.includes("parse error") || err.includes("parse_error") || err.includes("unexpected token"))
		return "parse_error";

	if (err.includes("crash") || err.includes("panic") || err.includes("segmentation fault"))
		return "crash";

	if (msg.includes("spawn") || msg.includes("not found") || msg.includes("enoent"))
		return "tool_error";

	if (result.exitCode !== 0) return "exit_error";

	if (result.stopReason === "error") return "exit_error";

	return "unknown";
}

export interface SubagentPreset {
	name: string;
	description?: string;
	systemPrompt?: string;
	inheritSystemPrompt?: boolean;
	thinkingLevel?: string;
	model?: string; // "provider/model-id", e.g. "anthropic/claude-opus-4-6"
	outputFile?: string;
	timeout?: number;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	promptGuideline?: string;
	/** Issue #705 M1: JSON Schema object for typed structured output. */
	outputSchema?: Record<string, unknown>;
	/** Preset frontmatter sibling file reference (resolved at load time into `outputSchema`). */
	outputSchemaFile?: string;
	sandbox?: SandboxMode;
	sandboxNetwork?: boolean;
	sandboxReadOnlyPaths?: string[];
	/** Issue #737: per-run budget caps (positive finite USD / positive integer tokens). */
	maxRunCostUsd?: number;
	maxTokens?: number;
}

export interface TaskTemplate {
	name: string;
	description?: string;
	task: string;
	preset?: string;
	thinkingLevel?: string;
	outputFile?: string;
	/** Issue #728 / #705 M1: inline JSON Schema object for typed structured output. */
	outputSchema?: Record<string, unknown>;
	timeout?: number;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	inheritSystemPrompt?: boolean;
	/**
	 * Issue #606 (§3a): the kind a rendered dispatch declares. Validated as an
	 * ENUM (an unknown or misspelled value is a render error naming the field
	 * and the allowed set — never a silently ignored key).
	 */
	dispatch?: DispatchKind;
}

export interface CircuitBreakerState {
	consecutiveFailures: number;
	lastFailureTime: number; // epoch ms
	circuitOpen: boolean;
	degradedThinkingLevel?: ThinkingLevel;
}

export const GIT_MODES = ["branch", "worktree", "none"] as const;
export type GitMode = (typeof GIT_MODES)[number];

export function isGitMode(value: unknown): value is GitMode {
	return typeof value === "string" && (GIT_MODES as readonly string[]).includes(value);
}

export const WORKTREE_POLICIES = ["keep-branch", "diff-and-discard", "auto-merge"] as const;
export type WorktreePolicy = (typeof WORKTREE_POLICIES)[number];

export function isWorktreePolicy(value: unknown): value is WorktreePolicy {
	return typeof value === "string" && (WORKTREE_POLICIES as readonly string[]).includes(value);
}

export const SANDBOX_MODES = ["none", "os", "docker"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export function isSandboxMode(value: unknown): value is SandboxMode {
	return typeof value === "string" && (SANDBOX_MODES as readonly string[]).includes(value);
}

export interface SLAMetrics {
	errorCategoryBreakdown: Record<string, number>;
	totalRuns: number;
	successRate: number;
	failureRate: number;
	averageDurationMs: number;
	p50DurationMs: number;
	p95DurationMs: number;
	p99DurationMs: number;
	totalCost: number;
	averageCost: number;
}

export interface DegradationReport {
	degraded: boolean;
	successRateChange: number;
	p95Change: number;
	recommendations: string[];
}

export const DEFAULT_SLA_WINDOW_SIZE = 50;
export const MIN_SLA_WINDOW_SIZE = 10;
export const MAX_SLA_WINDOW_SIZE = 500;

// E5: Compliance report types
/** Provenance of a compliance finding: ground-truth audit log or historical heuristics. */
export type ComplianceSource = "audit" | "heuristic";

export interface FileAccessReport {
	files: Record<string, string[]>;
	/** Issue #738: "audit" when any run resolved a ground-truth audit log, else "heuristic". */
	source: ComplianceSource;
	/** Additive mixed-provenance marker: true when heuristic fallback also contributed. */
	hasHeuristic?: boolean;
	/** Issue #738: file → run IDs whose ground-truth audit entry read/searched that path. */
	read: Record<string, string[]>;
	/** Issue #738: file → run IDs whose ground-truth audit entry wrote/edited that path. */
	write: Record<string, string[]>;
}

export interface SecretsExposureEntry {
	file: string;
	runId: string;
	runLabel?: string;
	severity: "high" | "medium" | "low";
	/** Issue #738: provenance of this finding. */
	source: ComplianceSource;
	/** Issue #738: audit action that produced the finding, when known. */
	action?: "read" | "write" | "search" | "exec" | "other";
	/** Issue #739: policy path-deny decision surfaced from the audit log. */
	policyDecision?: "allow" | "deny";
	/** Issue #739: inline DLP action surfaced from the audit log. */
	dlpAction?: "none" | "audit" | "redact" | "block";
	/** Issue #739: DLP rule IDs that matched the tool result. */
	dlpMatches?: string[];
}

export interface SecretsExposureReport {
	exposures: SecretsExposureEntry[];
	/** Issue #738: "audit" when any run resolved a ground-truth audit log, else "heuristic". */
	source: ComplianceSource;
	/** Additive mixed-provenance marker: true when heuristic fallback or task text also contributed. */
	hasHeuristic?: boolean;
}

export interface ComplianceSummary {
	totalRuns: number;
	dateRange: {
		earliest: string;
		latest: string;
	};
	metrics: SLAMetrics;
	filesAccessed: number;
	sensitiveFilesTouched: number;
	highSeverityFindings: number;
	/** Issue #738: provenance of the underlying file/secrets reports. */
	source?: ComplianceSource;
	/** Additive mixed-provenance marker: true when heuristic fallback also contributed. */
	hasHeuristic?: boolean;
}

export interface SubagentState {
	model?: { provider: string; id: string };
	maxThinkingLevel: ThinkingLevel;
	maxParallel: number; // 0 = unlimited
	maxSubagentDepth: number; // 0 = no recursion allowed, 1 = one level, etc.
	gitMode: GitMode; // P3: branch-based git workflow
	sandbox: SandboxMode; // #684 M2: default execution sandbox tier
	approvalMode: ApprovalMode; // P4: change approval workflow
	// Issue #147: completion-push wake knob — when a background run reaches a
	// terminal state the conductor is woken (delivery is always-on, minimum
	// nextTurn; wake is the configurable part). "all" wakes on every terminal
	// state, "failed" wakes only on failed/stopped, "off" never wakes (still
	// delivers passively at the next user prompt).
	completionNotify: CompletionNotifyMode;
	// Option B U3 (D4): recovery posture for the session. Applies to newly
	// dispatched runs (snapshotted per run) and to the boot notice.
	recovery: RecoveryMode;
	maxHistoryEntries: number; // 0 = unlimited
	sessionCostLimit: number; // 0 = unlimited
	perTaskCostEstimate: number; // 0 = no estimate, use default
	seenRunIds: string[];
	presets: SubagentPreset[];
	templates: TaskTemplate[];
	circuitBreaker: CircuitBreakerState;
	slaTrackingEnabled: boolean; // E4: SLA tracking toggle
	slaWindowSize: number; // E4: number of recent runs to analyze (10-500)
	lastSLAMetrics?: SLAMetrics; // E4: persisted baseline for degradation comparison
}

/**
 * Result shape returned by brl-subagent tool handlers.
 *
 * `AgentToolResult<T>` is the pi SDK contract (details is required). The
 * handlers extend it with the legacy `isError` flag the tool contract and
 * tests pin — the pi runtime ignores `isError` on returned results (v0.84
 * signals errors by throwing), so it is metadata for the repo's own contract,
 * not a pi behavior switch.
 */
export type ToolResult<T = unknown> = AgentToolResult<T> & { isError?: boolean };

/**
 * Option B U1: identity of the conductor process that owns a run record.
 *
 * `pid` plus `start` (the process start-time token — `/proc/<pid>/stat` field
 * 22 on Linux) lets a fresh process distinguish "a live conductor still owns
 * this record" from "its conductor is dead", including two conductors sharing
 * one cwd (which would otherwise be indistinguishable by pid alone after a
 * reboot). `start` is `""` when the platform cannot supply a start token; the
 * boot scan then treats ownership as unverifiable and never marks the record.
 */
export interface ProcessOwner {
	pid: number;
	start: string;
}

/**
 * Issue #381 (audit D5): the retry-override snapshot taken from the caller's
 * raw delegate_task params at dispatch (see `snapshotOriginalParams` in
 * params.ts). Declared once so the snapshotter and the run record cannot
 * drift apart; `errorCategory` is deliberately NOT a snapshot field — the
 * failure paths stamp it onto `originalParams` after the fact.
 */
export interface SnapshotParams {
	systemPrompt?: string;
	inheritSystemPrompt?: boolean;
	model?: string;
	thinkingLevel?: string;
	/** Issue #114: per-unit priority survives retries. */
	priority?: string;
	outputFile?: string;
	timeout?: number;
	cwd?: string;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	preset?: string;
	/**
	 * Issue #227: the execution-shape fields survive retries, so a retried
	 * background run stays background and a retried branch-mode run keeps its
	 * work branch, its approvalMode gating and its force override.
	 */
	background?: boolean;
	gitMode?: string;
	worktreePolicy?: WorktreePolicy;
	sandbox?: SandboxMode;
	sandboxNetwork?: boolean;
	sandboxReadOnlyPaths?: string[];
	approvalMode?: string;
	force?: boolean;
	dryRun?: boolean;
	/** Issue #705 M1: typed output contract survives retries. */
	outputSchema?: Record<string, unknown>;
	/** Issue #737: declared per-run caps survive explicit manual retries (ADR 0009). */
	maxRunCostUsd?: number;
	maxTokens?: number;
	/**
	 * Issue #740: the dispatch trace linkage captured at spawn so a transport
	 * auto-retry (which runs outside the original ALS context) resumes under the
	 * same trace instead of falling back to env/root.
	 */
	traceparent?: string;
	tracestate?: string;
	/**
	 * Issue #401: the original, un-prefixed task — recorded ONLY by the transport
	 * auto-retry spawn site, whose child record's `task` also carries the resume
	 * preamble. `snapshotOriginalParams` never writes it (the run record's `task`
	 * is the normal carrier); it exists so a further retry resolves from the
	 * original text instead of stacking preambles.
	 */
	task?: string;
}

export interface SubagentRun {
	id: string;
	task: string;
	label?: string;
	/**
	 * Issue #179 (D1/D2): terminal stopReason of the final assistant turn
	 * ("stop" | "error" | "aborted" | "length" | "toolUse" | "deferred" |
	 * "pending"). Recorded on the finalized entry so consumers can tell a real
	 * success from a resolved-but-failed run.
	 */
	stopReason?: string;
	/**
	 * Issue #179 (D1/D2): classified error category at the TOP level. The legacy
	 * `originalParams.errorCategory` is kept populated for back-compat (metrics,
	 * retry snapshot), but new consumers should prefer this field.
	 */
	errorCategory?: ErrorCategory;
	/**
	 * Issue #179 (D3): assistant turns folded from the session usage. 0 means the
	 * run burned nothing ("did nothing"); > 0 with `finalTurnError` means it did
	 * work and then died.
	 */
	turns?: number;
	/** Issue #179 (D3): whether the final assistant turn was a provider error. */
	finalTurnError?: boolean;
	// Issue #98: background run entries carry the agent description (the label
	// the caller passed at spawn) — kept separate from `label` for symmetry
	// with the background agent record.
	description?: string;
	status: "running" | "done" | "failed";
	model: string;
	thinkingLevel: string;
	// Issue #114: per-unit priority (may be absent — the run's slot priority
	// then fell back to the call-level default, which is not recorded here).
	priority?: string;
	// Option B U1 (D3/D4): additive durability identity — all optional, so
	// records written before this change simply lack the keys.
	// - dispatchId: uuid of the logical dispatch; a retry inherits it.
	// - resumeOf: the run id a retry resumes (retries only).
	// - attempt: 1 at first dispatch, (prior.attempt ?? 1) + 1 on a retry.
	// - interruptedAt: D3 mark set by the boot scan when the conductor died;
	//   status stays "running" (see isInterruptedRun).
	// - owner: conductor process identity written at dispatch.
	// - childMarker: uuid injected into the child process env on the foreground
	//   path; the boot scan discovers the orphan via /proc/*/environ.
	dispatchId?: string;
	resumeOf?: string;
	attempt?: number;
	/**
	 * Issue #616: why THIS attempt exists. Absent on a first dispatch and on every
	 * record written before the field existed — absent means UNKNOWN, and unknown
	 * is never treated as the stop-scoped cause (`transport`).
	 */
	retryCause?: RetryCause;
	/** Issue #705 M2: owning background workflow ID when this run is a workflow node. */
	workflowId?: string;
	interruptedAt?: string;
	owner?: ProcessOwner;
	childMarker?: string;
	// Option B U3 (D4): the recovery posture in force when this run was
	// dispatched. Additive: a pre-U3 record lacks it and reads as "offer".
	recoveryPosture?: RecoveryMode;
	/**
	 * Issue #511 (U2): the absolute path of this run's scratch directory
	 * (`<root>/runs/<id>`, owner-only 0700), written at spawn by the seam in
	 * `scratch-spawn.ts`. The progress bank lives at `<scratchDir>/bank.md`, and a
	 * terminal settle leaves a `.done` marker in the same directory.
	 *
	 * Additive and optional: a run whose scratch preparation was refused before
	 * anything was created never reaches the record, and a pre-U2 record simply
	 * lacks the key (readers must treat absence as "no known scratch dir", not as
	 * a path to derive). The retry preamble (U3) reads it, which is why it is
	 * persisted at spawn rather than reconstructed at settle.
	 */
	scratchDir?: string;
	/**
	 * Issue #447: the acceptance marker. `null` at creation — the dispatch is
	 * TRACKED (agent record + run entry + registry entry written) but has not
	 * reached `session.prompt()`; an ISO timestamp written immediately before
	 * the prompt; absent on records written before the field existed.
	 *
	 * The tri-state IS the compatibility contract: `null` cannot be produced by
	 * a pre-upgrade record (JSON keeps `null`, where `undefined` would vanish),
	 * so the boot scan reads `null` as never-started without taking the retry
	 * offer away from a legacy record. It is NOT a display status — the
	 * vocabulary stays running | completed | failed | stopped, and "started,
	 * outcome unknown" remains #439's business (see `isInterruptedRun`).
	 */
	acceptedAt?: string | null;
	startedAt: string;
	finishedAt?: string;
	durationMs?: number;
	cost?: number;
	tokensIn?: number;
	tokensOut?: number;
	errorMessage?: string;
	outputSummary?: string;
	fullOutput?: string;
	/** #684 M2: execution sandbox tier active for this run. */
	sandbox?: SandboxMode;
	/** #684 M3: true when this run executed as a preview (worktree + unconditional discard). */
	dryRun?: boolean;
	/**
	 * #704 Milestone 1: the policy-tightened effective dispatch values and the
	 * rules that produced them. Additive: absent when no policy rules were active,
	 * and `originalParams` keeps the caller's declared params for retries.
	 */
	policy?: RunPolicySnapshot;
	originalParams?: SnapshotParams & {
		/** Issue #179 (D1/D2): classification stamped by the failure paths. */
		errorCategory?: ErrorCategory;
	};
}

export interface LiveSubagent {
	id: string;
	label?: string;
	task: string;
	model: string;
	thinkingLevel: string;
	// Issue #114: per-unit priority for the drill-in header (`p:critical` etc.).
	priority?: string;
	startedAt: number;
	/**
	 * Issue #423: absolute deadline (epoch ms) for this run, when it has a timer.
	 * Absent for a foreground run with no explicit timeout (foreground has no
	 * default deadline) and for a background run with no persisted budget (an
	 * old record). Display only — the kill remains the timer owner's business.
	 */
	deadlineAt?: number;
	liveOutput: string;
	usage: { input: number; output: number };
	ctx: ExtensionContext;
	/**
	 * Issue #105: live streaming transcript for FOREGROUND runs — captured from
	 * the subprocess's `message_update` JSONL events (thinking/text/toolCall
	 * deltas) and threaded through the live monitor. Background runs render
	 * from `_sessionRef` instead; this field is populated only on the
	 * foreground path.
	 */
	transcript?: TranscriptMessage[];
}

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

/**
 * Issue #648: one model-attributed slice of a run's spend, carried in the HOST's
 * `Usage` shape (`input`/`output`/`cacheRead`/`cacheWrite`/`totalTokens`/`cost`)
 * rather than our flattened {@link UsageStats}.
 *
 * The pair `(provider, model)` is the SAME key pi's footer breakdown groups by
 * (`${provider}/${responseModel ?? model}`), so appending one entry per group
 * keeps `/session`'s per-model table truthful when a single run spans models.
 */
export interface SubagentUsageGroup {
	provider: string;
	model: string;
	usage: Usage;
}

export interface SubagentResult {
	messages: Array<Record<string, unknown>>;
	model?: string;
	usage: UsageStats;
	stopReason?: string;
	errorMessage?: string;
	exitCode: number;
	stderr: string;
	label?: string;
	errorCategory?: ErrorCategory;
	/**
	 * Issue #737: unified settled usage groups when the foreground fold has
	 * sources the projected messages do not (raw entries, timeout carryover).
	 */
	usageGroups?: SubagentUsageGroup[];
	/** Issue #705 M1: validated structured output (omitted on schema violation). */
	structuredOutput?: Record<string, unknown>;
	/**
	 * Issue #105: streaming transcript captured from the subprocess's
	 * `message_update` JSONL events (foreground parity with the background
	 * drill-in). Populated incrementally while the subprocess runs; the array
	 * is a live tail capped at LIVE_TRANSCRIPT_MAX_MESSAGES / 64KB (runner.ts).
	 */
	liveTranscript?: TranscriptMessage[];
	// P3: Git integration fields
	gitBranch?: string;
	/** Issue #705 M2: commit SHA of work branch HEAD at settlement (worktree chaining). */
	commitSha?: string;
	gitDiff?: string;
	worktreeOutcome?: string;
	// #684 M2: Execution sandbox mode active for this run
	sandbox?: SandboxMode;
	/** #684 M3: true when this run executed as a preview (worktree + unconditional discard). */
	dryRun?: boolean;
	/** #684 M3: structured per-file diff for preview runs, parsed from `gitDiff`. */
	diffFiles?: FileDiff[];
	// P4: Change approval workflow
	approved?: boolean;
}

export interface SubagentToolOptions {
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
}

// ---------------------------------------------------------------------------
// P1+P2: Task chaining & parallel mode types
// ---------------------------------------------------------------------------

/** One step in a chain or one task in a parallel group. */
export interface SubTaskParams {
	task: string;
	label?: string;
	/** Model override for this step (provider/model-id, e.g. "anthropic/claude-opus-4-6"). */
	model?: string;
	thinkingLevel?: string;
	/** Issue #114: per-unit concurrency priority for tasks[]/graph[] items. */
	priority?: string;
	systemPrompt?: string;
	inheritSystemPrompt?: boolean;
	cwd?: string;
	timeout?: number;
	outputFile?: string;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	worktreePolicy?: WorktreePolicy;
	/** Issue #705 M1: per-unit output schema (overrides call-level/preset). */
	outputSchema?: Record<string, unknown>;
	/** Issue #737: per-unit budget caps (override call-level/preset). */
	maxRunCostUsd?: number;
	maxTokens?: number;
}

/** Result of a single subtask execution. */
export interface SubTaskResult {
	label?: string;
	task: string;
	step?: number;
	exitCode: number;
	messages: Array<Record<string, unknown>>;
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	errorCategory?: ErrorCategory;
	/** Issue #705 M1: validated structured output (omitted on schema violation). */
	structuredOutput?: Record<string, unknown>;
	gitBranch?: string;
	gitDiff?: string;
	worktreeOutcome?: string;
	/** #684 M3: preview-run marker and structured diff. */
	dryRun?: boolean;
	diffFiles?: FileDiff[];
	/**
	 * Issue #474: the worktree-state block for a FAILED unit, probed at that
	 * unit's OWN cwd (a step may declare one, distinct from the dispatch cwd).
	 * Absent on success — the block is failure-path reporting, not noise.
	 */
	worktreeState?: string;
}

/** Aggregate result for chain and parallel modes. */
export interface MultiSubagentDetails {
	mode: "chain" | "parallel";
	results: SubTaskResult[];
	totalInput: number;
	totalOutput: number;
	totalCost: number;
	totalTurns: number;
}

export interface ChainDetails extends MultiSubagentDetails {
	mode: "chain";
	completedSteps: number;
	totalSteps: number;
	stoppedEarly: boolean;
}

export interface ParallelDetails extends MultiSubagentDetails {
	mode: "parallel";
	succeeded: number;
	failed: number;
}

// ---------------------------------------------------------------------------
// P10: Dependency graph types
// ---------------------------------------------------------------------------

/** A single node in a dependency graph. */
export interface GraphTask {
	id: string;
	task: string;
	label?: string;
	/** Model override for this task (provider/model-id, e.g. "anthropic/claude-opus-4-6"). */
	model?: string;
	thinkingLevel?: string;
	/** Issue #114: per-unit concurrency priority for this graph node. */
	priority?: string;
	cwd?: string;
	timeout?: number;
	outputFile?: string;
	tools?: string[];
	excludeTools?: string[];
	noBuiltinTools?: boolean;
	systemPrompt?: string;
	inheritSystemPrompt?: boolean;
	dependsOn?: string[];
	/** Issue #705 M1: per-node output schema (overrides call-level/preset). */
	outputSchema?: Record<string, unknown>;
	/** Issue #737: per-node budget caps (override call-level/preset). */
	maxRunCostUsd?: number;
	maxTokens?: number;
}

/** One wave of tasks executed together in a graph. */
export interface GraphWave {
	waveIndex: number;
	tasks: SubTaskResult[];
	parallel: boolean;
}

/** Aggregate result for graph mode. */
export interface GraphDetails {
	mode: "graph";
	waves: GraphWave[];
	totalInput: number;
	totalOutput: number;
	totalCost: number;
	totalTurns: number;
}

/**
 * Union of every details shape delegate_task can produce — the tool's TDetails
 * generic (issue #117). Single mode yields SubagentResult; chain / parallel /
 * graph modes yield their mode-specific aggregates (GraphDetails does NOT
 * extend MultiSubagentDetails, so it must be a member explicitly); error paths
 * yield undefined.
 */
export type DelegateTaskDetails =
	| SubagentResult
	| ChainDetails
	| ParallelDetails
	| GraphDetails
	| undefined;

/**
 * The delegate_task handler's params (issue #229 item 4) — the type the
 * handler's inline block used to spell out, hoisted here so it is nameable.
 *
 * Why it matters: `approvalMode` is in the registered schema and in
 * KNOWN_DELEGATE_KEYS, and reaches execute() at runtime through the spread —
 * but a reader of `params` inside the handler could not see it. The key-set
 * is compile-time ratcheted in src/index.ts against KNOWN_DELEGATE_KEYS
 * (schema ↔ KNOWN_DELEGATE_KEYS ↔ this type); the missing key is invisible at
 * runtime, so only the compiler can catch its removal.
 *
 * A type ALIAS, not an interface: the handler passes `params` to
 * findUnknownParams/resolveSubagentParams (Record<string, unknown> params),
 * and only a type alias gets the implicit index signature an interface
 * lacks.
 */
export type DelegateTaskParams = Static<typeof delegateTaskParamsSchema>;

/**
 * The multi-unit breakdown shown in the footer while a graph/chain dispatch is
 * in flight (issue #133). `SessionState.modeContext` carries it for the
 * duration of the dispatch; the footer formatter (src/tui-format.ts) renders
 * it, so the shape lives here rather than in `state.ts`.
 */
export type ModeContext =
	| { kind: "graph"; wave: number; totalWaves: number; node: number; totalNodes: number }
	| { kind: "chain"; step: number; totalSteps: number };

// ---------------------------------------------------------------------------
// Resolved params (after preset merging + validation)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Resolved params (after preset merging + validation)
// ---------------------------------------------------------------------------

export interface ResolvedParams {
	task: string;
	label: string | undefined;
	inheritSP: boolean;
	customSP: string | undefined;
	outputFile: string | undefined;
	outputSchema: Record<string, unknown> | undefined;
	/** Issue #737: resolved per-run budget caps. */
	maxRunCostUsd?: number;
	maxTokens?: number;
	timeout: number | undefined;
	effectiveCwd: string;
	thinkingLevel: ThinkingLevel;
	toolOptions: SubagentToolOptions | undefined;
	/** Set only when autoRoutePreset chose the preset (not explicitly requested). */
	autoRoutedPreset: SubagentPreset | undefined;
	/** Set only when auto-route chose the preset: the keyword that matched —
	 * surfaced in the dispatch result as the auto-route evidence. */
	autoRouteKeyword?: string;
}

// ---------------------------------------------------------------------------
// Log levels
// ---------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";

// ---------------------------------------------------------------------------
// Event bus types
// ---------------------------------------------------------------------------

/** Types of lifecycle events that can be emitted. */
export type SubagentEventType =
	| "subagent:created"
	| "subagent:started"
	| "subagent:completed"
	| "subagent:failed"
	| "subagent:stopped"
	| "subagent:steered";

/** An event emitted during the subagent lifecycle. */
export interface SubagentEvent {
	type: SubagentEventType;
	agentId: string;
	timestamp: number;
	data: Record<string, unknown>;
}

/** Callback function for event listeners. */
export type SubagentEventListener = (event: SubagentEvent) => void;

// ---------------------------------------------------------------------------
// Transcript (agent conversation log) types
// ---------------------------------------------------------------------------

/** Entry kinds written to an agent's transcript file. */
export type TranscriptEntryType = "system" | "user";

/** A single line in an agent's transcript file. */
export interface TranscriptEntry {
	type: TranscriptEntryType;
	timestamp: number;
	content: string;
	metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const EMPTY_USAGE: UsageStats = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 0,
	turns: 0,
};

export const NAV_FOOTER = "\u2191\u2193 navigate \u2022 enter select \u2022 esc cancel";

export const SIGKILL_GRACE_MS = 5000;
/** Poll interval while waiting for a reaped child to die (B4 early exit, bounded by SIGKILL_GRACE_MS). */
export const SIGKILL_POLL_MS = 100;
export const STATUS_RESET_DELAY_MS = 3000;
export const TEMP_FILE_MODE = 0o600;
export const TASK_PREVIEW_MAX_LENGTH = 80;
export const COLLAPSED_OUTPUT_LINES = 5;
export const DEFAULT_OUTPUT_CAP_BYTES = 100 * 1024; // 100KB

// P5: Output diffing constants
export const MAX_HUNKS_PER_FILE = 10;
export const COLLAPSED_DIFF_FILES_PREVIEW = 5; // max file entries in collapsed view
export const EXPANDED_HUNKS_PER_FILE = 5; // max hunks shown per file in expanded view

export const DEFAULT_MAX_SUBAGENT_DEPTH = 3;

export const MAX_RUN_HISTORY_ENTRIES = 500;
export const MAX_TEMP_DIR_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

// Circuit breaker constants
export const MAX_CONSECUTIVE_FAILURES = 5;
export const CIRCUIT_BREAKER_RESET_MS = 60000; // 1 min auto-recovery
export const CIRCUIT_DEGRADED_THINKING: ThinkingLevel = "minimal";

export const TEMPLATE_PARAM_RE = /\$\{(\w+)\}/g;

export const DEFAULT_SESSION_COST_LIMIT = 0;

export const CUSTOM_ENTRY_TYPES = {
	run: "brl-subagent-run",
	state: "brl-subagent-state",
} as const;

// P5: File-level diff summary for structured diff output
export interface FileDiff {
	path: string;        // relative file path (e.g. "src/logging.ts")
	additions: number;   // count of + lines
	deletions: number;   // count of - lines
	hunks: string[];     // first 10 hunk texts, capped
	totalHunks: number;  // actual total (may be more than hunks.length)
}

// ---------------------------------------------------------------------------
// P1+P2: Chain / parallel constants
// ---------------------------------------------------------------------------

export const MAX_CHAIN_STEPS = 10;
export const MAX_PARALLEL_TASKS = 8;
export const MAX_GRAPH_TASKS = 12;
export const PREVIOUS_OUTPUT_PLACEHOLDER = "{previous}";
export const GRAPH_OUTPUT_PLACEHOLDER_RE = /\{(\w+)\}/g;

/** Pattern matching names starting and ending with double underscores (TUI sentinels). */
export const RESERVED_NAME_PATTERN = /^__.*__$/;

/** Command names that collide with /brl-subagent completions. */
export const RESERVED_COMMAND_NAMES = new Set([
	"model", "thinking", "concurrency", "depth", "history", "monitor",
	"preset", "retry", "reset", "priority", "templates", "dashboard", "approval",
	"sandbox", "costlimit", "historyentries", "sla", "completionnotify", "recovery",
	"graph", "sla-stats", "compliance", "policy",
]);

// ---------------------------------------------------------------------------
// Phase 6: Background agent session types
// ---------------------------------------------------------------------------

export type AgentStatus = "pending" | "running" | "steered" | "completed" | "failed" | "stopped";

export interface BackgroundAgent {
	id: string;
	sessionId: string;
	type: string;
	description: string;
	status: AgentStatus;
	startedAt: number;
	completedAt?: number;
	/**
	 * Issue #423: the EFFECTIVE budget of this background run (explicit timeout,
	 * else the 30 m default), persisted at spawn so the result and wake can
	 * state it after the closure that armed the timer is gone. Absent on records
	 * written before the field existed — read as "no budget known".
	 */
	timeoutMs?: number;
	task: string;
	model: string;
	thinkingLevel: ThinkingLevel;
	// Issue #114: per-unit priority for the drill-in header (`p:critical` etc.).
	priority?: string;
	error?: string;
	/**
	 * Issue #574: the KIND of this record's terminal state, stamped by the status
	 * flip that produced it — a deadline and a user stop are BOTH
	 * `status:"stopped"`, so the status alone cannot name the friction. Additive:
	 * absent on records written before the field existed, and never invented by
	 * the settlement or the boot scan (a record that stopped for an unknown
	 * reason reads as "no kind known", not as `aborted`).
	 */
	errorCategory?: ErrorCategory;
	/** The terminal stopReason of that same flip (mirrors `SubagentRun.stopReason`). */
	stopReason?: string;
	result?: SubagentResult;
	finalOutput?: string;
	/**
	 * Issue #465: the work branch this run's `gitMode=branch` isolation created,
	 * stamped when the branch is created so a DURABLE record names it even if the
	 * run never settles (a stuck owner never writes `result.gitBranch`, which is
	 * settle-only). Serializable on purpose — a refusal's message is built from it.
	 */
	workBranch?: string;
	/** #684 M2: execution sandbox tier active for this background run. */
	sandbox?: SandboxMode;
	/** #684 M3: preview-run marker (worktree + unconditional discard). */
	dryRun?: boolean;
	/** #704: policy-tightened effective values + applied rules, mirrored from the run record. */
	policy?: RunPolicySnapshot;
	/** @internal — session reference for live monitor polling */
	_sessionRef?: import('@earendil-works/pi-coding-agent').AgentSession;
	/**
	 * Issue #474: the directory this run was spawned in, stamped at spawn so a
	 * settled failure can report the worktree it may have left. Absolute by
	 * construction (the spawn's resolved cwd); additive, so a record written
	 * before the field existed reads as "no recorded cwd".
	 */
	cwd?: string;
	/**
	 * @internal — Option B U2: the on-disk session file for this run, captured
	 * from `SessionManager.getSessionFile()` at spawn. Used by the settle path to
	 * prune the EXACT per-run directory. Live-only: stripped by `persistAgent`,
	 * never a persisted record field (D4).
	 */
	_sessionFile?: string;
	// Option B U1 (D3/D4): additive durability identity, mirroring SubagentRun.
	// Background records carry dispatchId/owner/attempt. `childMarker` is
	// declared for round-trip tolerance with the run-record/agent-record JSON
	// shape (`isSubagentRunShape`) — no background path sets it, because the
	// session is in-process and has no child process to mark.
	dispatchId?: string;
	resumeOf?: string;
	attempt?: number;
	// Issue #616: why this attempt exists (mirrors `SubagentRun.retryCause`).
	// Persisted so the stop lineage can scope a dispatch-scoped stop to the
	// automatic transport retries; absent means unknown, never "transport".
	retryCause?: RetryCause;
	/** Issue #705 M2: owning background workflow ID when this agent runs as a workflow node. */
	workflowId?: string;
	interruptedAt?: string;
	owner?: ProcessOwner;
	childMarker?: string;
	// Option B U3 (D4): the recovery posture at dispatch, mirrored from the
	// run record. Additive (absent reads as "offer").
	recoveryPosture?: RecoveryMode;
}

/**
 * Issue #439: the part of a spawned background run that is needed to REPORT it,
 * captured as a plain record the instant the spawn returns.
 *
 * Why a separate record rather than the agent itself: everything after the
 * spawn is contained (a fault there must classify the run as STARTED, never as
 * a failed spawn), and a containment whose degraded path still formats from the
 * live agent re-opens the window it exists to close. Callers format from these
 * fields only; `label` is `description` under the name `delegate_task` takes it
 * from the caller, so a fan-out can render its unit label from the same record.
 */
export interface BackgroundAgentIdentity {
	id: string;
	label?: string;
	description: string;
	task: string;
	status: AgentStatus;
	model: string;
}

/**
 * Issue #439: what the background-spawn tail returns. `agent` is the live
 * record the tail's own poller/deadline close over; `identity` is the plain
 * reporting record (all callers format from it); `tailFailures` is the
 * containments' ledger — empty when the whole tail attached.
 *
 * A non-empty `tailFailures` means exactly one thing: **the run started and its
 * monitoring is degraded**. It is never a spawn failure, so no caller may
 * classify it as an error (the transport retry reads `isError` as "did not
 * start" and would surface a false source failure).
 */
export interface BackgroundAgentSpawnResult {
	agent: BackgroundAgent;
	identity: BackgroundAgentIdentity;
	tailFailures: string[];
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * The approval modes that make a background spawn impossible (W5, issue #28).
 *
 * ONE definition, two consumers — `rejectApprovalAlwaysInBackground`
 * (prelude.ts, the background gates) and `resolveThinkingDispatchSwitch`
 * (params.ts, the dispatch pre-flight that must not switch a dispatch into a
 * rejection — issue #433). A re-spelled `=== "always"` at either site is the
 * drift this helper exists to prevent: widening or narrowing what background
 * can accept must change the pre-flight's verdict in the same edit.
 */
export const approvalBlocksBackground = (m: ApprovalMode): boolean => m === "always";

export function resolveThinkingLevel(
	requested: ThinkingLevel | undefined,
	maxAllowed: ThinkingLevel,
): ThinkingLevel {
	if (!requested) return maxAllowed;
	const requestedIdx = THINKING_LEVELS.indexOf(requested);
	const maxIdx = THINKING_LEVELS.indexOf(maxAllowed);
	return THINKING_LEVELS[Math.min(requestedIdx, maxIdx)];
}

/**
 * Issue #443: the value that actually REACHES resolution — the per-call
 * declaration, else the selected preset's — before any clamping.
 *
 * ONE spelling, three readers: `resolveSubagentParams` merges it, and both
 * dispatch seams guard it (`execute` and `spawnBackgroundRun`, the latter for
 * the transport auto-retry). A guard that computed this differently would
 * judge a value the merge never uses, which is the silent-drift class this
 * helper removes; `resolveThinkingLevel` then clamps what it returns.
 *
 * `undefined` (omitted) and `""` are returned unchanged on purpose — they are
 * existing declarations, not values to judge (see `isThinkingLevel`).
 */
export function declaredThinkingLevel(
	callLevel: string | undefined,
	presetLevel: string | undefined,
): string | undefined {
	return callLevel ?? presetLevel;
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsageStats(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

export function getFinalOutput(messages: Array<Record<string, unknown>>): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i] as Record<string, unknown>;
		if (msg.role === "assistant") {
			const content = msg.content as Array<Record<string, unknown>> | undefined;
			if (content) {
				for (const part of content) {
					if (part.type === "text") return part.text as string;
				}
			}
		}
	}
	return "";
}

export function isSubagentError(result: SubagentResult): boolean {
	if (result.exitCode !== 0) return true;
	if (result.errorCategory === "schema_violation") return true;
	// Issue #737: a budget breach is a failure even if a cooperative abort left
	// exitCode 0 / a non-failure stopReason.
	if (result.errorCategory === "budget_exceeded") return true;
	// Issue #179: a resolved-but-failed terminal reason is still an error. This
	// is the foreground terminal-status derivation (finalizeRunRecord) — the
	// background path classifies via classifyTerminalOutcome below.
	return result.stopReason === "error"
		|| result.stopReason === "aborted"
		|| result.stopReason === "length"
		|| result.stopReason === "toolUse"
		|| result.stopReason === "deferred"
		|| result.stopReason === "pending";
}

/**
 * Issue #298 (C2): the ONE home for the partial-vs-settled renderer decision.
 *
 * `exitCode === -1` is overloaded. Since #206 it is the UNSETTLED streaming
 * sentinel (`emitSubagentUpdate` in runner.ts stamps `{ ...result, exitCode: -1 }`
 * on every live partial). Since #295 a SETTLED signal death — external kill,
 * staged timeout, staged abort — also settles at -1, so the sentinel alone no
 * longer means "still running":
 *
 *   - a live partial carries the sentinel and normally no errorCategory — the
 *     exception is the abort stamp: `runner.ts` sets `errorCategory: "aborted"`
 *     on the live result before close, so a post-abort partial can carry both.
 *     The predicate then returns false and it renders the failure branch — the
 *     same outcome as the local logic this replaces (the qualifier is comment
 *     precision, not a behavior change; #311 review nit);
 *   - every FINALIZED foreground result carries an errorCategory because
 *     `runSubagent` ends with `result.errorCategory = classifyError(result)`
 *     and classifyError is total (its `unknown` fallback means it never returns
 *     undefined). A classified -1 is a settled FAILURE and must take the verdict
 *     branch, never the raw running text.
 *
 * Encoding that (exitCode, errorCategory) invariant EXACTLY ONCE here is the
 * point of #298: the local disambiguation it replaces (the F1 fix, PR #297) was
 * the same defect class it fixed — inferring liveness from a correlated field
 * in the renderer. Callers must use this predicate rather than re-deriving the
 * pair; the terminal-status structural ratchet in
 * `src/__tests__/terminal-status-consistency.test.ts` fails a local copy.
 */
export function isUnsettledPartial(
	details: { exitCode: number; errorCategory?: ErrorCategory } | undefined,
): boolean {
	return !details || (details.exitCode === -1 && !details.errorCategory);
}

/**
 * Issue #179 (review ratchet): the NARROWER question — was the terminal turn a
 * provider/model error specifically?
 *
 * This is distinct from `isSubagentError` (did the run fail at all): a `length`,
 * `toolUse`, `deferred` or `pending` ending is a FAILED RUN but NOT a provider
 * error, and callers asking this narrower question want only `"error"`.
 *
 * Named so the literal has exactly one home — a consistency ratchet test fails if
 * any other module compares `stopReason` against a failure reason directly, which
 * is how the private copies of the wider predicate silently desynced.
 */
export function isProviderError(stopReason: string | undefined): boolean {
	return stopReason === "error";
}

/**
 * Issue #179 (C1 fix): tally subtask outcomes by the SHARED failure predicate.
 * Deriving success from `exitCode === 0` alone mislabels a truncated or
 * mid-turn run (a resolved prompt with stopReason length/toolUse/deferred/
 * pending, exitCode 0) as a success — the exact "failure displayed as a
 * success" defect. Every aggregate (parallel succeeded/failed, chain/graph
 * success, the TUI verdicts) must route through isSubagentError so a future
 * widening of the predicate cannot silently desync a private copy.
 */
export function countSubagentOutcomes(
	results: ReadonlyArray<SubagentResult | undefined>,
): { succeeded: number; failed: number } {
	let succeeded = 0;
	let failed = 0;
	for (const r of results) {
		if (!r) continue;
		if (isSubagentError(r)) failed++;
		else succeeded++;
	}
	return { succeeded, failed };
}

// ---------------------------------------------------------------------------
// Issue #179: terminal outcome classification
// ---------------------------------------------------------------------------

/** Terminal status a settled run can take. */
export type TerminalStatus = "completed" | "failed" | "stopped";

export interface TerminalOutcome {
	status: TerminalStatus;
	errorCategory?: ErrorCategory;
}

/**
 * Issue #449: what the settle site saw in the session's PROJECTED message array.
 *
 * `"absent"` means exactly ONE thing: the array was READ and contained no
 * assistant message. It is supplied only by the background settle site, which
 * reads the projection the SDK rewrote before settling; a missing or throwing
 * `messages` getter is `"unknown"` (it never reaches the classifier — the settle
 * handler's catch-all owns it), and a projection holding an assistant message is
 * `"present"` whatever that message contains.
 */
export type AssistantEvidence = "present" | "absent" | "unknown";

/**
 * Issue #449: the fixed failure headline for a run that settled with no
 * assistant output. The omitted message cannot be recovered, so this asserts the
 * OBSERVATION (no output) and only offers truncation as a possibility — it never
 * claims truncation as fact. Deliberately free of every TRANSPORT_SIGNATURES
 * substring (transport-retry.ts), so an automatic transport retry cannot fire on
 * this class; its `incomplete` category is independently excluded by that
 * predicate's class gate.
 */
export const NO_ASSISTANT_OUTPUT_REASON =
	"Run settled with no assistant output — the provider's response may have been truncated and omitted by the SDK (see #449)";

/**
 * Issue #179 (D1): classify a run's terminal outcome from its final assistant
 * stopReason. This is the settle-time counterpart to classifyError/isSubagentError
 * and REUSES classifyError for every failure reason (single taxonomy).
 *
 * | stopReason               | status    | errorCategory              |
 * |--------------------------|-----------|----------------------------|
 * | stop                     | completed | —                          |
 * | undefined                | completed | —                          |
 * | undefined + absent (449) | failed    | incomplete                 |
 * | aborted                  | stopped   | aborted                    |
 * | error                    | failed    | from classifyError         |
 * | length                   | failed    | truncated                  |
 * | toolUse/deferred/pending | failed    | incomplete                 |
 *
 * Issue #449: `extra.assistantEvidence` defaults to `"unknown"`, so every caller
 * that does not pass it keeps the pre-#449 result byte for byte. Only an already-
 * KNOWN terminal outcome (the switch arms above) beats the evidence; the evidence
 * decides the formerly-default case alone. The omitted message is unrecoverable,
 * so this is a structural guard: it cannot tell a truncation omission from any
 * other resolve-with-no-assistant-message.
 */
export function classifyTerminalOutcome(
	stopReason: string | undefined,
	errorMessage?: string,
	extra?: { stderr?: string; exitCode?: number; assistantEvidence?: AssistantEvidence },
): TerminalOutcome {
	switch (stopReason) {
		case "aborted":
			return { status: "stopped", errorCategory: "aborted" };
		case "error":
		case "length":
		case "toolUse":
		case "deferred":
		case "pending":
			return {
				status: "failed",
				errorCategory: classifyError({
					messages: [],
					usage: { ...EMPTY_USAGE },
					exitCode: extra?.exitCode ?? 0,
					stderr: extra?.stderr ?? "",
					errorMessage,
					stopReason,
				}),
			};
		default:
			// Issue #449: no terminal stopReason at all. A projection READ as an
			// array holding no assistant message is not a success — the still-open
			// turn has no answer to show for itself. Only the MISSING reason can be
			// decided by the evidence: any stopReason the caller observed (including
			// "stop") is an already-known outcome and keeps its existing result.
			if (stopReason === undefined && extra?.assistantEvidence === "absent") {
				return { status: "failed", errorCategory: "incomplete" };
			}
			return { status: "completed" };
	}
}

/**
 * Issue #179 (C1 fix): a failed run entry/result must carry a terminal reason
 * that AGREES with its status — never undefined, never "stop". Any reason the
 * classifier already treats as a failure (error / length / toolUse / deferred
 * / pending / aborted) is coherent and kept; a missing or success reason is
 * coerced to the honest failure reason derived from the classified category.
 *
 * Issue #187: lives here (not session-manager) so BOTH the background
 * finalize (session-manager.ts) and the foreground finalize (history.ts) apply
 * the SAME rule through one implementation instead of two copies.
 */
export function coherentFailureReason(
	stopReason: string | undefined,
	errorCategory: ErrorCategory | undefined,
): string {
	// Issue #737: a budget breach must not be collapsed to the SDK's "aborted"
	// stopReason — keep a truthful failure reason; errorCategory stays budget_exceeded.
	if (errorCategory === "budget_exceeded") return "error";
	if (stopReason && classifyTerminalOutcome(stopReason).status !== "completed") {
		return stopReason;
	}
	return errorCategory === "aborted" ? "aborted" : "error";
}

export function formatModel(m: { provider: string; id: string } | undefined): string {
	return m ? `${m.provider}/${m.id}` : "Not set";
}

export function formatMaxParallel(n: number): string {
	return n === 0 ? "Unlimited" : String(n);
}

/**
 * Type guard: checks if a value is a valid state object shape.
 * Used to safely restore persisted state without `as any` casts.
 */
export function isSubagentStateShape(value: unknown): value is SubagentState {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;

	// model is optional but must be valid if present
	if (v.model !== undefined && v.model !== null) {
		if (typeof v.model !== "object") return false;
		const m = v.model as Record<string, unknown>;
		if (typeof m.provider !== "string" || typeof m.id !== "string") return false;
	}

	// maxThinkingLevel must be a valid level if present
	if (v.maxThinkingLevel !== undefined && typeof v.maxThinkingLevel === "string") {
		if (!THINKING_LEVELS.includes(v.maxThinkingLevel as ThinkingLevel)) return false;
	}

	// maxParallel must be a non-negative number
	if (v.maxParallel !== undefined) {
		if (typeof v.maxParallel !== "number" || v.maxParallel < 0) return false;
	}

	// maxSubagentDepth must be a non-negative number if present
	if (v.maxSubagentDepth !== undefined) {
		if (typeof v.maxSubagentDepth !== "number" || v.maxSubagentDepth < 0) return false;
	}

	// gitMode must be "branch", "worktree", or "none" if present
	if (v.gitMode !== undefined) {
		if (!isGitMode(v.gitMode)) return false;
	}

	// sandbox must be one of SANDBOX_MODES if present
	if (v.sandbox !== undefined) {
		if (!isSandboxMode(v.sandbox)) return false;
	}

	// approvalMode must be "auto", "writes", or "always" if present
	if (v.approvalMode !== undefined) {
		if (v.approvalMode !== "auto" && v.approvalMode !== "writes" && v.approvalMode !== "always") return false;
	}

	// completionNotify must be one of COMPLETION_NOTIFY_MODES if present
	if (v.completionNotify !== undefined) {
		if (!COMPLETION_NOTIFY_MODES.includes(v.completionNotify as CompletionNotifyMode)) return false;
	}

	// recovery must be one of RECOVERY_MODES if present ("auto" is rejected)
	if (v.recovery !== undefined) {
		if (!RECOVERY_MODES.includes(v.recovery as RecoveryMode)) return false;
	}

	// maxHistoryEntries must be a non-negative number if present
	if (v.maxHistoryEntries !== undefined) {
		if (typeof v.maxHistoryEntries !== "number" || v.maxHistoryEntries < 0) return false;
	}

	// sessionCostLimit must be a non-negative number if present
	if (v.sessionCostLimit !== undefined) {
		if (typeof v.sessionCostLimit !== "number" || v.sessionCostLimit < 0) return false;
	}

	// perTaskCostEstimate must be a non-negative number if present
	if (v.perTaskCostEstimate !== undefined) {
		if (typeof v.perTaskCostEstimate !== "number" || v.perTaskCostEstimate < 0) return false;
	}

	// slaTrackingEnabled must be a boolean if present
	if (v.slaTrackingEnabled !== undefined && typeof v.slaTrackingEnabled !== "boolean") return false;

	// slaWindowSize must be a number 10-500 if present
	if (v.slaWindowSize !== undefined) {
		if (typeof v.slaWindowSize !== "number" || v.slaWindowSize < 10 || v.slaWindowSize > 500) return false;
	}

	return true;
}

/**
 * Type guard: validates a SubagentRun entry shape.
 */
export function isSubagentRunShape(value: unknown): value is SubagentRun {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (typeof v.id !== "string") return false;
	if (typeof v.task !== "string") return false;
	if (!["running", "done", "failed"].includes(v.status as string)) return false;
	// U3 (D4): a malformed snapshot is rejected like any other bad field; an
	// absent one is fine (pre-U3 records) and reads as "offer" via the helper.
	if (v.recoveryPosture !== undefined) {
		if (!RECOVERY_MODES.includes(v.recoveryPosture as RecoveryMode)) return false;
	}
	// Issue #616: a MISTYPED retry cause is rejected like any other bad field; an
	// ABSENT one is fine (a first dispatch, and every pre-#616 record) and reads
	// as unknown through `runRetryCause`.
	if (v.retryCause !== undefined) {
		if (!(RETRY_CAUSES as readonly unknown[]).includes(v.retryCause)) return false;
	}
	return true;
}

/**
 * Issue #616: the retry cause recorded for an attempt, or `undefined` when it
 * cannot be established. ONE reader, so no consumer invents a cause: absent (a
 * first dispatch, a pre-#616 record) and an unrecognized value both read as
 * unknown. Unknown is NOT `"transport"` — the stop contract must never widen a
 * dispatch-scoped stop on a cause it cannot prove.
 */
export function runRetryCause(
	run: Pick<SubagentRun, "retryCause">,
): RetryCause | undefined {
	return (RETRY_CAUSES as readonly unknown[]).includes(run.retryCause)
		? run.retryCause
		: undefined;
}

/**
 * Option B U3 (D4): the recovery posture recorded for a run. Absent (pre-U3
 * records) or an unrecognized value reads as the default "offer" — the
 * additive-field contract (no migration).
 */
export function runRecoveryPosture(
	run: Pick<SubagentRun, "recoveryPosture">,
): RecoveryMode {
	return run.recoveryPosture === "off" ? "off" : DEFAULT_RECOVERY;
}

/**
 * Option B U1 (D3): the ONE interrupted-state predicate. Status deliberately
 * stays "running" (a new status value would be dropped by old readers and
 * misread as resolved by the `!== "running"` guards); the additive
 * `interruptedAt` mark is the only signal. Consumers must key on THIS helper,
 * never on a raw status compare.
 */
export function isInterruptedRun(run: SubagentRun): boolean {
	return run.status === "running" && !!run.interruptedAt;
}

/**
 * Fix B (item 2): TRUE when a terminal run record represents an ABORT rather
 * than a genuine failure. Abandon writes the store's ONLY stopped-outcome
 * shape — `failed` + `stopReason`/`errorCategory` "aborted" (D5 mapping) — and
 * a user `stop_subagent` writes the same. Failure tallies (SLA) must exclude
 * these. The run record carries no dedicated "abandoned" marker and D5 forbids
 * adding one, so a user-ABANDONED run and a user-STOPPED run are
 * indistinguishable here; both are treated as non-failures.
 */
export function isAbortedRun(
	run: Pick<SubagentRun, "stopReason" | "errorCategory" | "originalParams">,
): boolean {
	// Issue #737: a budget breach is a failure, never a user abort — even when
	// the SDK's stopReason says "aborted" because we aborted the session.
	if (
		run.errorCategory === "budget_exceeded" ||
		run.originalParams?.errorCategory === "budget_exceeded"
	) {
		return false;
	}
	return (
		run.stopReason === "aborted" ||
		run.errorCategory === "aborted" ||
		run.originalParams?.errorCategory === "aborted"
	);
}

/**
 * Type guard: checks if a value is a valid MultiSubagentDetails shape.
 */
export function isMultiSubagentDetails(value: unknown): value is MultiSubagentDetails {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (v.mode !== "chain" && v.mode !== "parallel" && v.mode !== "graph") return false;
	if (typeof v.totalInput !== "number") return false;
	if (typeof v.totalOutput !== "number") return false;
	if (typeof v.totalCost !== "number") return false;
	if (typeof v.totalTurns !== "number") return false;
	return true;
}

/** Type guard for graph mode details. */
export function isGraphDetails(value: unknown): value is GraphDetails {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (v.mode !== "graph") return false;
	if (!Array.isArray(v.waves)) return false;
	if (typeof v.totalInput !== "number") return false;
	if (typeof v.totalOutput !== "number") return false;
	if (typeof v.totalCost !== "number") return false;
	if (typeof v.totalTurns !== "number") return false;
	return true;
}

// ---------------------------------------------------------------------------
