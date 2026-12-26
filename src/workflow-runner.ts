// Purpose: Durable background chain/graph workflow orchestrator — wave throttling, checkpointing, worktree chaining, stop, and policy-revalidated resume.

import type { BackgroundAgentSpawnRequest, SessionManagerSpawnDeps } from "./background-pipeline";
import type { BatchGuardContext } from "./mode-runners";
import type { RuntimeContext } from "./runtime";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatStructuredDiffSummary, parseDiff } from "./diff";
import * as eventBus from "./event-bus";
import {
	checkPolicyModelForDispatch,
	formatPolicyNotesFor,
	prefixPolicyError,
	rejectApprovalAlwaysInBackground,
	rejection,
	resolveModeModel,
	validateUnitPrePass,
} from "./prelude";
import { runModePrologue } from "./mode-prologue";
import { formatStructuredOutputSummary } from "./output-contract";
import {
	buildRunPolicySnapshot,
	effectiveForegroundConcurrency,
	tightestConcurrencyPolicy,
	type EffectivePolicy,
	type EvaluatedDispatch,
} from "./policy";
import { resolveDelivery, sendCompletionNotification, type CompletionMessagePayload, type CompletionStatus } from "./notify-completion";
import { buildSubagentPrompt } from "./prompt";
import { currentProcessOwner } from "./recovery";
import { topologicalSort, validateGraph } from "./scheduler";
import {
	DEFAULT_COMPLETION_NOTIFY,
	DEFAULT_PRIORITY,
	GRAPH_OUTPUT_PLACEHOLDER_RE,
	isAbortedRun,
	isSubagentError,
	isTerminalAgentStatusValue,
	type BackgroundAgent,
	type BackgroundAgentSpawnResult,
	type DelegateTaskParams,
	type GraphTask,
	type Priority,
	type SubTaskParams,
	type SubagentEvent,
	type SubagentEventListener,
	type ToolResult,
	type WorktreePolicy,
} from "./types";
import { anyUnitHasOutputSchema, displayTaskName, mergeSubTaskParams, type MergedSubTaskParams } from "./unit-params";
import { interpolateChainTask, interpolateGraphTask, type UpstreamOutput } from "./workflow-interpolate";
import {
	newWorkflowId,
	readWorkflowRecord,
	resolveWorkflowId,
	writeWorkflowRecord,
	type WorkflowDispatchSnapshot,
	type WorkflowKind,
	type WorkflowNodeRecord,
	type WorkflowRecord,
	type WorkflowStatus,
} from "./workflow-store";
import { pruneIntermediateBranches, type WorktreeParentRef } from "./worktree-lifecycle";

/** Session-manager mutators loaded lazily (keeps `architecture-rules` reader-API rule clean). */
export interface WorkflowSessionManagerDeps extends SessionManagerSpawnDeps {
	getAgent: (typeof import("./session-manager"))["getAgent"];
	stopAgent: (typeof import("./session-manager"))["stopAgent"];
}

export interface WorkflowRunnerDeps {
	loadSessionManager: () => Promise<WorkflowSessionManagerDeps>;
	startBackgroundAgent: (
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		spawn: BackgroundAgentSpawnRequest,
	) => Promise<BackgroundAgentSpawnResult>;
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
	getSession: () => ExtensionContext | undefined;
}

export interface WorkflowRunner {
	startBackgroundWorkflow: (
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		params: DelegateTaskParams,
		guard: BatchGuardContext,
	) => Promise<ToolResult<undefined>>;
	resumeWorkflow: (
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		rawId: string,
		overrideParams: DelegateTaskParams,
		guard: BatchGuardContext,
	) => Promise<ToolResult<undefined>>;
	stopWorkflow: (rawId: string) => Promise<{ text: string; isError?: boolean }>;
	release: () => void;
}

interface ActiveWorkflowState {
	stopped: boolean;
	runningAgentIds: Set<string>;
	pendingWaiters: Map<string, () => void>;
}

const TERMINAL_EVENTS = ["subagent:completed", "subagent:failed", "subagent:stopped"] as const;

function graphTaskToSubTaskParams(node: GraphTask): SubTaskParams {
	const { id: _id, dependsOn: _dependsOn, ...subTask } = node;
	return subTask;
}

function computeNonLeafIds(nodes: readonly WorkflowNodeRecord[]): Set<string> {
	const nonLeaf = new Set<string>();
	for (const node of nodes) {
		for (const dep of node.dependsOn) nonLeaf.add(dep);
	}
	return nonLeaf;
}

function buildWorkflowCompletionMessage(record: WorkflowRecord): CompletionMessagePayload {
	const terminalStatus: CompletionStatus =
		record.status === "completed"
			? "completed"
			: record.status === "stopped"
				? "stopped"
				: "failed";
	const leafNodes = (() => {
		const nonLeaf = computeNonLeafIds(record.nodes);
		const leaves = record.nodes.filter((n) => !nonLeaf.has(n.id));
		return leaves.length > 0 ? leaves : record.nodes;
	})();
	const primaryLeaf = leafNodes[leafNodes.length - 1];
	const completedCount = record.nodes.filter((n) => n.status === "completed").length;
	const failedCount = record.nodes.filter((n) => n.status === "failed").length;
	const skippedCount = record.nodes.filter((n) => n.status === "skipped").length;

	const headerLabel = record.label ? `"${record.label}"` : record.kind;
	const lines: string[] = [
		`Background workflow ${headerLabel} (${record.id}) — ${terminalStatus} (${completedCount}/${record.nodes.length} completed` +
			`${failedCount > 0 ? `, ${failedCount} failed` : ""}` +
			`${skippedCount > 0 ? `, ${skippedCount} skipped` : ""})`,
	];

	if (record.errorMessage) {
		lines.push(`Error: ${record.errorMessage}`);
	}

	lines.push("");
	lines.push("Nodes:");
	for (const node of record.nodes) {
		const name = node.label ? `${node.id} ("${node.label}")` : node.id;
		const wt = node.worktreeOutcome ? ` · ${node.worktreeOutcome}` : "";
		const branch = node.workBranch ? ` (${node.workBranch})` : "";
		const err = node.errorMessage ? ` — ${node.errorMessage.slice(0, 160)}` : "";
		lines.push(`- ${name}: ${node.status}${branch}${wt}${err}`);
	}

	if (record.dispatch.dryRun && primaryLeaf?.diffFiles && primaryLeaf.diffFiles.length > 0) {
		const diffSummary = formatStructuredDiffSummary(primaryLeaf.diffFiles);
		if (diffSummary) {
			lines.push("");
			lines.push(diffSummary);
		}
	}

	if (primaryLeaf?.structuredOutput !== undefined) {
		lines.push("");
		lines.push(formatStructuredOutputSummary(primaryLeaf.structuredOutput));
	} else if (primaryLeaf?.finalOutput) {
		const tail = primaryLeaf.finalOutput.length > 4000
			? primaryLeaf.finalOutput.slice(-4000)
			: primaryLeaf.finalOutput;
		lines.push("");
		lines.push(`Output:\n${tail}`);
	}

	return {
		customType: "subagent-completion",
		content: lines.join("\n"),
		display: true,
		details: {
			id: record.id,
			status: terminalStatus,
			errorCategory: terminalStatus === "completed" ? "none" : (primaryLeaf?.errorCategory ?? "unknown"),
			...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
			label: record.label,
			...(primaryLeaf?.workBranch ? { gitBranch: primaryLeaf.workBranch } : {}),
			...(primaryLeaf?.worktreeOutcome ? { worktreeOutcome: primaryLeaf.worktreeOutcome } : {}),
			...(record.dispatch.dryRun ? { dryRun: true } : {}),
			...(record.dispatch.dryRun && primaryLeaf?.diffFiles ? { diffFiles: primaryLeaf.diffFiles } : {}),
			...(primaryLeaf?.structuredOutput !== undefined
				? { structuredOutput: primaryLeaf.structuredOutput }
				: {}),
			workflowId: record.id,
			workflowKind: record.kind,
			workflowNodes: record.nodes.map((n) => ({
				id: n.id,
				...(n.label ? { label: n.label } : {}),
				status: n.status,
				...(n.workBranch ? { gitBranch: n.workBranch } : {}),
				...(n.worktreeOutcome ? { worktreeOutcome: n.worktreeOutcome } : {}),
				...(n.errorMessage ? { errorMessage: n.errorMessage } : {}),
			})),
		},
	};
}

/**
 * Format a `WorkflowRecord` for `get_subagent_result({ workflowId })`.
 */
export function formatWorkflowResult(record: WorkflowRecord, verbose: boolean = false): string {
	const lines: string[] = [
		`Workflow: ${record.id} (${record.kind})`,
		`Status: ${record.status}`,
		...(record.label ? [`Label: ${record.label}`] : []),
		`Created: ${record.createdAt}`,
		`Updated: ${record.updatedAt}`,
		...(record.completedAt ? [`Completed: ${record.completedAt}`] : []),
		...(record.interruptedAt ? [`Interrupted: ${record.interruptedAt}`] : []),
		...(record.dispatch.dryRun ? ["Dry-run: true"] : []),
		...(record.errorMessage ? [`Error: ${record.errorMessage}`] : []),
		"",
		"Nodes:",
	];

	for (const node of record.nodes) {
		const name = node.label ? `${node.id} ("${node.label}")` : node.id;
		const deps = node.dependsOn.length > 0 ? ` [dependsOn: ${node.dependsOn.join(", ")}]` : "";
		lines.push(`- ${name}: ${node.status}${deps} (attempts: ${node.attempts})`);
		if (node.agentId) lines.push(`  agentId: ${node.agentId}`);
		if (node.workBranch) lines.push(`  gitBranch: ${node.workBranch}`);
		if (node.commitSha) lines.push(`  commitSha: ${node.commitSha}`);
		if (node.worktreeOutcome) lines.push(`  worktreeOutcome: ${node.worktreeOutcome}`);
		if (node.errorMessage) lines.push(`  error: ${node.errorMessage}`);
		if (node.diffFiles && node.diffFiles.length > 0) {
			const diffSummary = formatStructuredDiffSummary(node.diffFiles);
			if (diffSummary) lines.push(`  ${diffSummary.replace(/\n/g, "\n  ")}`);
		}
		if (node.structuredOutput !== undefined) {
			lines.push(`  ${formatStructuredOutputSummary(node.structuredOutput).replace(/\n/g, "\n  ")}`);
		} else if (verbose && node.finalOutput) {
			const text = node.finalOutput.length > 4000 ? `${node.finalOutput.slice(0, 4000)}\n…[truncated]` : node.finalOutput;
			lines.push(`  output: ${text}`);
		}
	}

	return lines.join("\n");
}

function collectBranchesByRepo(
	nodes: readonly WorkflowNodeRecord[],
	onlyNonLeaf: boolean,
): Map<string, string[]> {
	const nonLeaf = onlyNonLeaf ? computeNonLeafIds(nodes) : undefined;
	const byRepo = new Map<string, string[]>();
	for (const node of nodes) {
		if (!node.repoRoot || !node.workBranch) continue;
		if (nonLeaf && !nonLeaf.has(node.id)) continue;
		const list = byRepo.get(node.repoRoot) ?? [];
		list.push(node.workBranch);
		byRepo.set(node.repoRoot, list);
	}
	return byRepo;
}

function pruneBranchesMap(byRepo: Map<string, string[]>, log: RuntimeContext["log"]): void {
	for (const [repoRoot, branches] of byRepo) {
		pruneIntermediateBranches(repoRoot, branches, undefined, log);
	}
}

export function createWorkflowRunner(rt: RuntimeContext, deps: WorkflowRunnerDeps): WorkflowRunner {
	const { pi, log, state } = rt;
	const activeWorkflows = new Map<string, ActiveWorkflowState>();
	const settlementWaiters = new Map<string, Set<() => void>>();

	const subscriptions: Array<{ type: (typeof TERMINAL_EVENTS)[number]; listener: SubagentEventListener }> = [];
	let subscribed = false;
	let released = false;

	const notifyWaiters = (agentId: string): void => {
		const waiters = settlementWaiters.get(agentId);
		if (!waiters) return;
		settlementWaiters.delete(agentId);
		for (const fn of waiters) fn();
	};

	const ensureSubscribed = (): void => {
		if (subscribed || released) return;
		subscribed = true;
		for (const type of TERMINAL_EVENTS) {
			const listener: SubagentEventListener = (event: SubagentEvent) => {
				notifyWaiters(event.agentId);
			};
			subscriptions.push({ type, listener });
			eventBus.on(type, listener);
		}
	};

	const unsubscribeListeners = (): void => {
		if (!subscribed) return;
		subscribed = false;
		for (const { type, listener } of subscriptions) {
			eventBus.off(type, listener);
		}
		subscriptions.length = 0;
	};

	function release(): void {
		if (released) return;
		released = true;
		unsubscribeListeners();
		for (const waiters of settlementWaiters.values()) {
			for (const fn of waiters) fn();
		}
		settlementWaiters.clear();
	}

	function persistRecord(record: WorkflowRecord): void {
		record.updatedAt = new Date().toISOString();
		writeWorkflowRecord(record);
	}

	function emitTerminalWake(record: WorkflowRecord): void {
		const terminalStatus: CompletionStatus =
			record.status === "completed"
				? "completed"
				: record.status === "stopped"
					? "stopped"
					: "failed";
		const message = buildWorkflowCompletionMessage(record);
		const delivery = resolveDelivery(terminalStatus, record.dispatch.completionNotify ?? DEFAULT_COMPLETION_NOTIFY);
		sendCompletionNotification(pi, message, delivery);
	}

	function waitForAgentSettlement(
		agentId: string,
		sm: WorkflowSessionManagerDeps,
		active: ActiveWorkflowState,
	): Promise<BackgroundAgent | null> {
		const current = sm.getAgent(agentId);
		if (!current || isTerminalAgentStatusValue(current.status) || active.stopped) {
			return Promise.resolve(current ?? null);
		}
		return new Promise((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				active.pendingWaiters.delete(agentId);
				resolve(sm.getAgent(agentId) ?? null);
			};
			let set = settlementWaiters.get(agentId);
			if (!set) {
				set = new Set();
				settlementWaiters.set(agentId, set);
			}
			set.add(finish);
			active.pendingWaiters.set(agentId, finish);
			// Re-check after registering to eliminate the race between check and subscribe.
			const recheck = sm.getAgent(agentId);
			if (!recheck || isTerminalAgentStatusValue(recheck.status) || active.stopped) {
				const curSet = settlementWaiters.get(agentId);
				curSet?.delete(finish);
				finish();
			}
		});
	}

	function markTransitiveDependentsSkipped(record: WorkflowRecord, failedNodeId: string): void {
		const queue = [failedNodeId];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const node of record.nodes) {
				if (visited.has(node.id)) continue;
				if (!node.dependsOn.includes(cur)) continue;
				visited.add(node.id);
				if (node.status === "pending") {
					node.status = "skipped";
					node.errorMessage = `Skipped because upstream dependency "${failedNodeId}" failed.`;
					node.errorCategory = "aborted";
				}
				queue.push(node.id);
			}
		}
	}

	function recordToParams(record: WorkflowRecord): DelegateTaskParams {
		const d = record.dispatch;
		const base: DelegateTaskParams = {
			cwd: d.cwd,
			gitMode: d.gitMode,
			...(d.worktreePolicy ? { worktreePolicy: d.worktreePolicy } : {}),
			...(d.dryRun ? { dryRun: true } : {}),
			sandbox: d.sandbox,
			sandboxNetwork: d.sandboxNetwork,
			...(d.sandboxReadOnlyPaths ? { sandboxReadOnlyPaths: d.sandboxReadOnlyPaths } : {}),
			...(d.preset ? { preset: d.preset } : {}),
			...(d.model ? { model: d.model } : {}),
			...(d.thinkingLevel !== undefined ? { thinkingLevel: d.thinkingLevel } : {}),
			...(d.approvalMode ? { approvalMode: d.approvalMode } : {}),
			...(d.force ? { force: true } : {}),
			...(d.priority ? { priority: d.priority } : {}),
			...(d.timeout !== undefined ? { timeout: d.timeout } : {}),
			...(d.systemPrompt !== undefined ? { systemPrompt: d.systemPrompt } : {}),
			...(d.inheritSystemPrompt !== undefined ? { inheritSystemPrompt: d.inheritSystemPrompt } : {}),
			...(d.tools ? { tools: d.tools } : {}),
			...(d.excludeTools ? { excludeTools: d.excludeTools } : {}),
			...(d.noBuiltinTools !== undefined ? { noBuiltinTools: d.noBuiltinTools } : {}),
			...(d.outputFile ? { outputFile: d.outputFile } : {}),
			...(d.outputSchema ? { outputSchema: d.outputSchema } : {}),
			...(record.label ? { label: record.label } : {}),
			background: true,
		};
		if (record.kind === "chain") {
			base.chain = record.nodes.map((n) => ({
				task: n.taskTemplate,
				...n.unitParams,
				priority: undefined,
			}));
		} else {
			base.graph = record.nodes.map((n) => ({
				id: n.id,
				dependsOn: [...n.dependsOn],
				task: n.taskTemplate,
				...n.unitParams,
				...(n.unitParams.priority && ["critical", "high", "normal", "low"].includes(n.unitParams.priority)
					? { priority: n.unitParams.priority as Priority }
					: { priority: undefined }),
			}));
		}
		return base;
	}

	async function runWorkflowLoop(
		ctx: ExtensionContext,
		record: WorkflowRecord,
		effectiveMaxConcurrency: number | undefined,
		unitByNodeId: Map<
			string,
			{
				cwd: string;
				outputFile?: string;
				gitMode: WorkflowDispatchSnapshot["gitMode"];
				worktreeRepoRoot?: string;
				sandbox?: WorkflowDispatchSnapshot["sandbox"];
				sandboxNetwork?: boolean;
				effectiveTimeout?: number;
				effectiveToolOptions?: { tools?: string[]; excludeTools?: string[]; noBuiltinTools?: boolean };
				policy?: EffectivePolicy;
				policyEffective?: EvaluatedDispatch;
				merged: MergedSubTaskParams;
			}
		>,
		globalParams: {
			resolvedPreset?: { name?: string; promptGuideline?: string };
			resolvedSandbox: WorkflowDispatchSnapshot["sandbox"];
			resolvedSandboxNetwork: boolean;
			resolvedSandboxReadOnlyPaths?: string[];
			resolvedWorktreePolicy?: WorktreePolicy;
			resolvedDryRun?: boolean;
			label?: string;
		},
		subagentModel: { provider: string; id: string },
		guard: BatchGuardContext,
	): Promise<void> {
		const active: ActiveWorkflowState = {
			stopped: false,
			runningAgentIds: new Set(),
			pendingWaiters: new Map(),
		};
		activeWorkflows.set(record.id, active);
		ensureSubscribed();

		const nonLeafIds = computeNonLeafIds(record.nodes);
		const knownNodeIds = new Set(record.nodes.map((n) => n.id));
		const basePrompt = ctx.getSystemPrompt();
		const workflowPriority: Priority = record.dispatch.priority ?? DEFAULT_PRIORITY;
		const resolvedCap = effectiveMaxConcurrency ?? state.config.maxParallel;
		const concurrencyCap = resolvedCap > 0 ? resolvedCap : Math.max(1, record.nodes.length);

		try {
			const sm = await deps.loadSessionManager();
			const inFlight = new Set<Promise<void>>();
			const inFlightNodeIds = new Set<string>();

			const launchNode = async (node: WorkflowNodeRecord): Promise<void> => {
				if (active.stopped) {
					node.status = "stopped";
					persistRecord(record);
					return;
				}
				const unit = unitByNodeId.get(node.id);
				if (!unit) {
					node.status = "failed";
					node.errorMessage = `Internal error: missing pre-validated unit metadata for node "${node.id}".`;
					node.errorCategory = "crash";
					persistRecord(record);
					markTransitiveDependentsSkipped(record, node.id);
					return;
				}

				// Interpolate task template from completed upstream checkpoints (fail-closed D6).
				const upstreams = new Map<string, UpstreamOutput>();
				for (const candidate of record.nodes) {
					if (candidate.status === "completed") {
						upstreams.set(candidate.id, {
							finalOutput: candidate.finalOutput ?? "",
							...(candidate.structuredOutput !== undefined
								? { structuredOutput: candidate.structuredOutput }
								: {}),
						});
					}
				}

				let interpolatedTask = node.taskTemplate;
				if (record.kind === "chain") {
					const prev = node.index > 0 ? record.nodes[node.index - 1] : undefined;
					const prevUpstream = prev && prev.status === "completed" ? upstreams.get(prev.id) : undefined;
					const res = interpolateChainTask(node.taskTemplate, prevUpstream);
					if (!res.ok) {
						node.status = "failed";
						node.errorMessage = res.error;
						node.errorCategory = "exit_error";
						persistRecord(record);
						markTransitiveDependentsSkipped(record, node.id);
						return;
					}
					interpolatedTask = res.task;
				} else {
					const res = interpolateGraphTask(node.taskTemplate, upstreams, knownNodeIds);
					if (!res.ok) {
						node.status = "failed";
						node.errorMessage = res.error;
						node.errorCategory = "exit_error";
						persistRecord(record);
						markTransitiveDependentsSkipped(record, node.id);
						return;
					}
					interpolatedTask = res.task;
				}

				const isLeaf = !nonLeafIds.has(node.id);
				const leafPolicy: WorktreePolicy = globalParams.resolvedDryRun
					? "diff-and-discard"
					: (globalParams.resolvedWorktreePolicy ?? "keep-branch");
				const nodeWorktreePolicy: WorktreePolicy = isLeaf ? leafPolicy : "keep-branch";

				// Compute worktree base ref & additional parent refs for same repoRoot (D3).
				let worktreeBaseRef: string | undefined;
				let worktreeAdditionalParents: WorktreeParentRef[] | undefined;
				if (unit.gitMode === "worktree" && unit.worktreeRepoRoot) {
					const parents = node.dependsOn
						.map((depId) => record.nodes.find((n) => n.id === depId))
						.filter(
							(p): p is WorkflowNodeRecord =>
								p !== undefined &&
								p.status === "completed" &&
								p.repoRoot === unit.worktreeRepoRoot &&
								typeof p.commitSha === "string" &&
								p.commitSha.length > 0,
						)
						.sort((a, b) => a.id.localeCompare(b.id));
					if (parents.length > 0) {
						worktreeBaseRef = parents[0].commitSha;
					}
					if (parents.length > 1) {
						worktreeAdditionalParents = parents.slice(1).map((p) => ({
							id: p.id,
							ref: p.commitSha!,
						}));
					}
				}

				const stepModel = deps.resolveStepModel(ctx, unit.merged.model, subagentModel);
				const modelStr = `${stepModel.provider}/${stepModel.id}`;
				const policySnapshot =
					unit.policy?.active && unit.policyEffective
						? buildRunPolicySnapshot({
								model: modelStr,
								effective: unit.policyEffective,
						  })
						: undefined;

				const unitToolOptions = unit.effectiveToolOptions ?? unit.merged.toolOptions;
				const buildPromptFor = (outputFile: string | undefined): string =>
					buildSubagentPrompt(
						basePrompt,
						unit.merged.inheritSP,
						unit.merged.customSP,
						outputFile,
						unitToolOptions?.tools,
						globalParams.resolvedPreset?.promptGuideline,
						unit.merged.outputSchema,
						unitToolOptions?.tools !== undefined && unitToolOptions.tools.length === 0,
					);

				const nodeStep: SubTaskParams = { task: node.taskTemplate, ...node.unitParams };
				deps.applyUnitShapeGuard(ctx, guard, nodeStep, unit.merged);

				node.status = "running";
				node.attempts += 1;
				node.startedAt = new Date().toISOString();
				node.errorMessage = undefined;
				node.errorCategory = undefined;
				if (unit.worktreeRepoRoot) node.repoRoot = unit.worktreeRepoRoot;
				persistRecord(record);

				let spawned: BackgroundAgentSpawnResult;
				try {
					spawned = await deps.startBackgroundAgent(pi, ctx, {
						task: interpolatedTask,
						type: "workflow-node",
						description: node.label ?? `${record.kind}:${node.id}`,
						model: modelStr,
						thinkingLevel: unit.merged.thinkingLevel,
						priority: unit.merged.priority ?? workflowPriority,
						systemPrompt: buildPromptFor(unit.outputFile ?? unit.merged.outputFile),
						buildSystemPrompt: buildPromptFor,
						cwd: unit.cwd,
						toolOptions: unitToolOptions,
						timeout: unit.effectiveTimeout ?? unit.merged.timeout,
						gitMode: unit.gitMode,
						worktreePolicy: nodeWorktreePolicy,
						worktreeRepoRoot: unit.worktreeRepoRoot,
						...(worktreeBaseRef ? { worktreeBaseRef } : {}),
						...(worktreeAdditionalParents ? { worktreeAdditionalParents } : {}),
						workflowId: record.id,
						outputFile: unit.outputFile ?? unit.merged.outputFile,
						...(unit.merged.outputSchema ? { outputSchema: unit.merged.outputSchema } : {}),
						sanitizeCwd: unit.cwd,
						recoveryPosture: record.dispatch.recoveryPosture,
						sandbox: unit.sandbox ?? globalParams.resolvedSandbox,
						sandboxNetwork: unit.sandboxNetwork ?? globalParams.resolvedSandboxNetwork,
						sandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
						...(globalParams.resolvedDryRun && isLeaf ? { dryRun: true } : {}),
						...(policySnapshot ? { policy: policySnapshot } : {}),
					});
				} catch (err) {
					node.status = active.stopped ? "stopped" : "failed";
					node.completedAt = new Date().toISOString();
					node.errorMessage = err instanceof Error ? err.message : String(err);
					node.errorCategory = active.stopped ? "aborted" : "exit_error";
					persistRecord(record);
					if (!active.stopped) markTransitiveDependentsSkipped(record, node.id);
					return;
				}

				const agentId = spawned.identity.id;
				node.agentId = agentId;
				active.runningAgentIds.add(agentId);
				persistRecord(record);

				const settledAgent = await waitForAgentSettlement(agentId, sm, active);
				active.runningAgentIds.delete(agentId);

				if (active.stopped) {
					node.status = "stopped";
					node.completedAt = new Date().toISOString();
					persistRecord(record);
					return;
				}

				if (!settledAgent) {
					node.status = "failed";
					node.completedAt = new Date().toISOString();
					node.errorMessage = `Child agent ${agentId} disappeared before settlement.`;
					node.errorCategory = "crash";
					persistRecord(record);
					markTransitiveDependentsSkipped(record, node.id);
					return;
				}

				const result = settledAgent.result;
				const failed =
					settledAgent.status === "failed" ||
					settledAgent.status === "stopped" ||
					(result !== undefined && (isSubagentError(result) || isAbortedRun(result)));

				node.completedAt = new Date().toISOString();
				node.model = settledAgent.model;
				node.finalOutput = settledAgent.finalOutput ?? "";
				if (result?.structuredOutput !== undefined) {
					node.structuredOutput = result.structuredOutput;
				}
				if (result?.gitBranch) node.workBranch = result.gitBranch;
				if (result?.commitSha) node.commitSha = result.commitSha;
				if (result?.gitDiff !== undefined) node.gitDiff = result.gitDiff;
				if (result?.diffFiles) {
					node.diffFiles = result.diffFiles;
				} else if (globalParams.resolvedDryRun && isLeaf && result?.gitDiff) {
					node.diffFiles = parseDiff(result.gitDiff);
				}
				if (result?.worktreeOutcome) node.worktreeOutcome = result.worktreeOutcome;
				if (result?.usage) node.usage = result.usage;

				if (failed) {
					node.status = settledAgent.status === "stopped" ? "stopped" : "failed";
					node.errorMessage = result?.errorMessage ?? settledAgent.error ?? "Node failed";
					node.errorCategory = result?.errorCategory ?? settledAgent.errorCategory ?? "exit_error";
					persistRecord(record);
					markTransitiveDependentsSkipped(record, node.id);
				} else {
					node.status = "completed";
					persistRecord(record);
				}
			};

			while (!active.stopped) {
				const ready = record.nodes.filter(
					(n) =>
						n.status === "pending" &&
						!inFlightNodeIds.has(n.id) &&
						n.dependsOn.every((depId) => record.nodes.find((c) => c.id === depId)?.status === "completed"),
				);
				while (!active.stopped && ready.length > 0 && inFlight.size < concurrencyCap) {
					const next = ready.shift()!;
					inFlightNodeIds.add(next.id);
					const promise = launchNode(next).finally(() => {
						inFlight.delete(promise);
						inFlightNodeIds.delete(next.id);
					});
					inFlight.add(promise);
				}

				if (inFlight.size === 0) break;
				await Promise.race(inFlight);
			}

			if (inFlight.size > 0) {
				await Promise.allSettled(inFlight);
			}

			// Determine terminal workflow status.
			if (active.stopped) {
				for (const node of record.nodes) {
					if (node.status === "pending" || node.status === "running") {
						node.status = "stopped";
					}
				}
				record.status = "stopped";
			} else if (record.nodes.some((n) => n.status === "failed" || n.status === "stopped" || n.status === "skipped")) {
				record.status = "failed";
				const firstFailed = record.nodes.find((n) => n.status === "failed");
				if (firstFailed?.errorMessage) {
					record.errorMessage = `Node "${firstFailed.id}" failed: ${firstFailed.errorMessage}`;
				}
			} else {
				record.status = "completed";
			}
			record.completedAt = new Date().toISOString();

			// D4: dryRun unconditionally discards ALL branches; clean non-dryRun prunes intermediate branches only.
			if (record.dispatch.dryRun) {
				pruneBranchesMap(collectBranchesByRepo(record.nodes, false), log);
			} else if (record.status === "completed") {
				pruneBranchesMap(collectBranchesByRepo(record.nodes, true), log);
			}

			persistRecord(record);
			emitTerminalWake(record);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			log.error("Background workflow loop crashed", { workflowId: record.id, error: msg });
			record.status = active.stopped ? "stopped" : "failed";
			record.errorMessage = msg;
			record.completedAt = new Date().toISOString();
			if (record.dispatch.dryRun) {
				pruneBranchesMap(collectBranchesByRepo(record.nodes, false), log);
			}
			persistRecord(record);
			emitTerminalWake(record);
		} finally {
			activeWorkflows.delete(record.id);
			if (activeWorkflows.size === 0) unsubscribeListeners();
		}
	}

	async function prepareAndLaunch(
		piArg: ExtensionAPI,
		ctx: ExtensionContext,
		params: DelegateTaskParams,
		kind: WorkflowKind,
		guard: BatchGuardContext,
		existingRecord?: WorkflowRecord,
	): Promise<ToolResult<undefined>> {
		const isResume = existingRecord !== undefined;
		const completedIds = new Set<string>(
			isResume ? existingRecord.nodes.filter((n) => n.status === "completed").map((n) => n.id) : [],
		);

		const rawChain: SubTaskParams[] = kind === "chain" ? (params.chain ?? []) : [];
		const rawGraph: GraphTask[] = kind === "graph" ? (params.graph ?? []) : [];
		const unitCount = kind === "chain" ? rawChain.length : rawGraph.length;

		const pro = runModePrologue({
			params,
			state,
			ctx,
			log,
			label: kind === "chain" ? "Chain" : "Graph",
			units: unitCount,
			hasPerUnitOutputSchema:
				kind === "chain" ? anyUnitHasOutputSchema(rawChain) : anyUnitHasOutputSchema(rawGraph),
			...(kind === "graph"
				? {
						beforeCost: () => {
							const errors = validateGraph(rawGraph);
							return errors.length === 0
								? undefined
								: rejection(`Graph validation failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
						},
				  }
				: {}),
		});
		if (!pro.ok) return pro.error;
		const { globalParams, resolvedCwd } = pro;

		const approvalRejected = rejectApprovalAlwaysInBackground(globalParams.resolvedApprovalMode);
		if (approvalRejected) return approvalRejected;

		if (kind === "graph") {
			const sortResult = topologicalSort(rawGraph);
			if (!sortResult.ok) {
				return rejection(`Graph scheduling failed: ${sortResult.error}`);
			}
		}

		// Re-evaluate live Policy-as-Code (#704) fresh for all remaining (non-completed) nodes (D8).
		const activeChainUnits = isResume
			? rawChain.filter((_, i) => !completedIds.has(`step-${i + 1}`))
			: rawChain;
		const activeGraphUnits = isResume
			? rawGraph.filter((n) => !completedIds.has(n.id))
			: rawGraph;

		const unitPass =
			kind === "chain"
				? validateUnitPrePass({
						units: rawChain,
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
							isBackground: true,
							resolvedDryRun: globalParams.resolvedDryRun,
							sandbox: globalParams.resolvedSandbox,
							sandboxNetwork: globalParams.resolvedSandboxNetwork,
							gitMode: globalParams.resolvedGitMode,
							gitModeExplicit: globalParams.gitModeExplicit,
						},
						declaredThinkingLevel: (step) => step.thinkingLevel,
						merge: (step) => mergeSubTaskParams(globalParams, step, state.config.maxThinkingLevel),
						describe: (_step, merged, i) => ({
							prefix: `Step ${i + 1} ("${displayTaskName(merged)}")`,
							logContext: { step: i + 1 },
						}),
				  })
				: validateUnitPrePass({
						units: rawGraph,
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
							isBackground: true,
							resolvedDryRun: globalParams.resolvedDryRun,
							sandbox: globalParams.resolvedSandbox,
							sandboxNetwork: globalParams.resolvedSandboxNetwork,
							gitMode: globalParams.resolvedGitMode,
							gitModeExplicit: globalParams.gitModeExplicit,
						},
						declaredThinkingLevel: (node) => node.thinkingLevel,
						merge: (node) =>
							mergeSubTaskParams(globalParams, graphTaskToSubTaskParams(node), state.config.maxThinkingLevel),
						describe: (node, merged) => ({
							prefix: `Node "${node.id}"`,
							logContext: { id: node.id },
							task: merged.task.replace(GRAPH_OUTPUT_PLACEHOLDER_RE, " "),
						}),
				  });
		if (!unitPass.ok) return unitPass.error;

		// Ensure no remaining unit attempts approvalMode: "always" in background.
		for (let i = 0; i < unitPass.units.length; i++) {
			const unitId = kind === "chain" ? `step-${i + 1}` : rawGraph[i].id;
			if (isResume && completedIds.has(unitId)) continue;
			const rej = rejectApprovalAlwaysInBackground(globalParams.resolvedApprovalMode);
			if (rej) return rej;
		}

		const tail = resolveModeModel({
			state,
			ctx,
			log,
			preset: globalParams.resolvedPreset,
			perCallModel: params.model,
		});
		if (!tail.ok) return tail.error;
		const subagentModel = tail.model;

		for (let i = 0; i < unitPass.units.length; i++) {
			const u = unitPass.units[i];
			const unitId = kind === "chain" ? `step-${i + 1}` : rawGraph[i].id;
			if (isResume && completedIds.has(unitId)) continue;
			if (!u.policy) continue;
			const stepModel = deps.resolveStepModel(ctx, u.merged.model, subagentModel);
			const modelErr = checkPolicyModelForDispatch(u.policy, `${stepModel.provider}/${stepModel.id}`);
			if (modelErr) return prefixPolicyError(modelErr, u.prefix);
		}

		// D8: Throttle in-flight wave nodes to effective maxConcurrency; refuse pre-spawn
		// ONLY when activeSubagents >= maxConcurrency leaves zero capacity to start wave 1.
		const activePolicyUnits = isResume
			? unitPass.units.filter((_, i) => {
					const unitId = kind === "chain" ? `step-${i + 1}` : rawGraph[i].id;
					return !completedIds.has(unitId);
			  })
			: unitPass.units;
		const tightPolicy = tightestConcurrencyPolicy([pro.policy, ...activePolicyUnits.map((u) => u.policy)]);
		const effConcurrency = tightPolicy
			? effectiveForegroundConcurrency(state.config.maxParallel, tightPolicy)
			: { value: state.config.maxParallel };
		const effectiveMaxConcurrency = effConcurrency.value;
		if (effectiveMaxConcurrency > 0 && state.activeSubagents >= effectiveMaxConcurrency) {
			const source = effConcurrency.rule ? ` (policy maxConcurrency=${effConcurrency.rule.value})` : "";
			return rejection(
				`Cannot start background ${kind} workflow: active subagents (${state.activeSubagents}) already fill effective concurrency limit (${effectiveMaxConcurrency})${source}.`,
			);
		}
		void activeChainUnits;
		void activeGraphUnits;

		const now = new Date().toISOString();
		const workflowPriority: Priority =
			params.priority && ["critical", "high", "normal", "low"].includes(params.priority as string)
				? (params.priority as Priority)
				: DEFAULT_PRIORITY;
		const snapshotThinking =
			params.thinkingLevel !== undefined
				? (params.thinkingLevel as WorkflowDispatchSnapshot["thinkingLevel"])
				: undefined;

		const record: WorkflowRecord = existingRecord
			? {
					...existingRecord,
					status: "running",
					owner: currentProcessOwner(),
					updatedAt: now,
					completedAt: undefined,
					interruptedAt: undefined,
					errorMessage: undefined,
					nodes: existingRecord.nodes.map((n) =>
						n.status === "completed"
							? n
							: {
									...n,
									status: "pending",
									errorMessage: undefined,
									errorCategory: undefined,
							  },
					),
			  }
			: {
					version: 1,
					id: newWorkflowId(),
					kind,
					status: "running",
					owner: currentProcessOwner(),
					createdAt: now,
					updatedAt: now,
					...(globalParams.label ? { label: globalParams.label } : {}),
					dispatch: {
						cwd: resolvedCwd,
						gitMode: globalParams.resolvedGitMode,
						gitModeExplicit: globalParams.gitModeExplicit,
						...(globalParams.resolvedWorktreePolicy ? { worktreePolicy: globalParams.resolvedWorktreePolicy } : {}),
						...(globalParams.resolvedDryRun ? { dryRun: true } : {}),
						sandbox: globalParams.resolvedSandbox,
						sandboxNetwork: globalParams.resolvedSandboxNetwork,
						...(globalParams.resolvedSandboxReadOnlyPaths
							? { sandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths }
							: {}),
						...(globalParams.resolvedPreset?.name ? { preset: globalParams.resolvedPreset.name } : {}),
						...(params.model ? { model: params.model } : {}),
						...(snapshotThinking !== undefined ? { thinkingLevel: snapshotThinking } : {}),
						completionNotify: state.config.completionNotify ?? DEFAULT_COMPLETION_NOTIFY,
						recoveryPosture: state.config.recovery,
						...(params.approvalMode ? { approvalMode: globalParams.resolvedApprovalMode } : {}),
						...(params.force ? { force: true } : {}),
						priority: workflowPriority,
						...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
						...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
						...(params.inheritSystemPrompt !== undefined ? { inheritSystemPrompt: params.inheritSystemPrompt } : {}),
						...(params.tools ? { tools: params.tools } : {}),
						...(params.excludeTools ? { excludeTools: params.excludeTools } : {}),
						...(params.noBuiltinTools !== undefined ? { noBuiltinTools: params.noBuiltinTools } : {}),
						...(params.outputFile ? { outputFile: params.outputFile } : {}),
						...(params.outputSchema ? { outputSchema: params.outputSchema } : {}),
					},
					nodes:
						kind === "chain"
							? rawChain.map((step, i) => {
									const { task, ...unitParams } = step;
									return {
										id: `step-${i + 1}`,
										index: i,
										...(step.label ? { label: step.label } : {}),
										dependsOn: i > 0 ? [`step-${i}`] : [],
										taskTemplate: task,
										unitParams,
										status: "pending",
										attempts: 0,
									};
							  })
							: rawGraph.map((node, i) => {
									const { id, dependsOn, task, ...unitParams } = node;
									return {
										id,
										index: i,
										...(node.label ? { label: node.label } : {}),
										dependsOn: [...(dependsOn ?? [])],
										taskTemplate: task,
										unitParams,
										status: "pending",
										attempts: 0,
									};
							  }),
			  };

		if (!writeWorkflowRecord(record)) {
			return rejection(`Failed to persist durable workflow record for ${record.id}.`);
		}

		const unitByNodeId = new Map<
			string,
			{
				cwd: string;
				outputFile?: string;
				gitMode: WorkflowDispatchSnapshot["gitMode"];
				worktreeRepoRoot?: string;
				sandbox?: WorkflowDispatchSnapshot["sandbox"];
				sandboxNetwork?: boolean;
				effectiveTimeout?: number;
				effectiveToolOptions?: { tools?: string[]; excludeTools?: string[]; noBuiltinTools?: boolean };
				policy?: EffectivePolicy;
				policyEffective?: EvaluatedDispatch;
				merged: MergedSubTaskParams;
			}
		>();
		for (let i = 0; i < unitPass.units.length; i++) {
			const u = unitPass.units[i];
			const nodeId = kind === "chain" ? `step-${i + 1}` : rawGraph[i].id;
			unitByNodeId.set(nodeId, {
				cwd: u.cwd,
				outputFile: u.outputFile,
				gitMode: u.gitMode,
				worktreeRepoRoot: u.worktreeRepoRoot,
				sandbox: u.sandbox,
				sandboxNetwork: u.sandboxNetwork,
				effectiveTimeout: u.effectiveTimeout,
				effectiveToolOptions: u.effectiveToolOptions,
				policy: u.policy,
				policyEffective: u.policyEffective,
				merged: u.merged,
			});
		}

		// Launch async orchestrator loop without blocking the delegate_task call.
		void piArg;
		void runWorkflowLoop(
			ctx,
			record,
			effectiveMaxConcurrency,
			unitByNodeId,
			{
				resolvedPreset: globalParams.resolvedPreset,
				resolvedSandbox: globalParams.resolvedSandbox,
				resolvedSandboxNetwork: globalParams.resolvedSandboxNetwork,
				resolvedSandboxReadOnlyPaths: globalParams.resolvedSandboxReadOnlyPaths,
				resolvedWorktreePolicy: globalParams.resolvedWorktreePolicy,
				resolvedDryRun: globalParams.resolvedDryRun,
				label: globalParams.label,
			},
			subagentModel,
			guard,
		);

		const policyNote = formatPolicyNotesFor(unitPass.units.map((u) => u.policyEffective?.applied ?? []));
		const actionWord = isResume ? "Resumed" : "Started";
		const skippedCount = isResume ? completedIds.size : 0;
		const resumeNote = skippedCount > 0 ? ` (${skippedCount} completed node(s) preserved)` : "";
		return {
			content: [
				{
					type: "text" as const,
					text:
						`${actionWord} background ${kind} workflow ${record.id} (${record.nodes.length} nodes${resumeNote}).\n` +
						`Use get_subagent_result({ workflowId: "${record.id}" }) to inspect progress or stop_subagent({ workflowId: "${record.id}" }) to stop it. ` +
						`A single completion wake will arrive when the workflow settles.` +
						policyNote,
				},
			],
			details: undefined,
		};
	}

	async function startBackgroundWorkflow(
		piArg: ExtensionAPI,
		ctx: ExtensionContext,
		params: DelegateTaskParams,
		guard: BatchGuardContext,
	): Promise<ToolResult<undefined>> {
		const kind: WorkflowKind = params.chain && params.chain.length > 0 ? "chain" : "graph";
		return prepareAndLaunch(piArg, ctx, params, kind, guard);
	}

	async function resumeWorkflow(
		piArg: ExtensionAPI,
		ctx: ExtensionContext,
		rawId: string,
		overrideParams: DelegateTaskParams,
		guard: BatchGuardContext,
	): Promise<ToolResult<undefined>> {
		const resolution = resolveWorkflowId(rawId);
		if (resolution.kind === "ambiguous") {
			return rejection(
				`Workflow id prefix "${rawId}" is ambiguous — matches: ${resolution.matches.join(", ")}`,
			);
		}
		if (resolution.kind === "unresolved") {
			return rejection(`Workflow ${rawId} not found.`);
		}
		const existing = readWorkflowRecord(resolution.id);
		if (!existing) {
			return rejection(`Workflow ${resolution.id} could not be read.`);
		}
		if (activeWorkflows.has(existing.id) || existing.status === "running") {
			return rejection(`Workflow ${existing.id} is already running.`);
		}
		if (existing.status !== "interrupted" && existing.status !== "failed") {
			return rejection(
				`Workflow ${existing.id} has status "${existing.status}" and cannot be resumed (only "interrupted" or "failed" workflows are resumable).`,
			);
		}

		const rebuiltParams: DelegateTaskParams = {
			...recordToParams(existing),
			...(overrideParams.model !== undefined ? { model: overrideParams.model } : {}),
			...(overrideParams.thinkingLevel !== undefined ? { thinkingLevel: overrideParams.thinkingLevel } : {}),
			...(overrideParams.timeout !== undefined ? { timeout: overrideParams.timeout } : {}),
			...(overrideParams.sandbox !== undefined ? { sandbox: overrideParams.sandbox } : {}),
			...(overrideParams.sandboxNetwork !== undefined ? { sandboxNetwork: overrideParams.sandboxNetwork } : {}),
			...(overrideParams.gitMode !== undefined ? { gitMode: overrideParams.gitMode } : {}),
			...(overrideParams.worktreePolicy !== undefined ? { worktreePolicy: overrideParams.worktreePolicy } : {}),
			...(overrideParams.force !== undefined ? { force: overrideParams.force } : {}),
			background: true,
		};
		return prepareAndLaunch(piArg, ctx, rebuiltParams, existing.kind, guard, existing);
	}

	async function stopWorkflow(rawId: string): Promise<{ text: string; isError?: boolean }> {
		const resolution = resolveWorkflowId(rawId);
		if (resolution.kind === "ambiguous") {
			return {
				text: `Workflow id prefix "${rawId}" is ambiguous — matches: ${resolution.matches.join(", ")}. Nothing was stopped.`,
				isError: true,
			};
		}
		if (resolution.kind === "unresolved") {
			return { text: `Workflow ${rawId} not found`, isError: true };
		}
		const record = readWorkflowRecord(resolution.id);
		if (!record) {
			return { text: `Workflow ${resolution.id} could not be read`, isError: true };
		}

		const active = activeWorkflows.get(record.id);
		if (record.status !== "running" && !active) {
			return { text: `Workflow ${record.id} is already terminal (${record.status}).` };
		}

		if (active) {
			active.stopped = true;
		}

		const sm = await deps.loadSessionManager();
		const toStop = new Set<string>(active ? [...active.runningAgentIds] : []);
		for (const node of record.nodes) {
			if (node.status === "running" && node.agentId) toStop.add(node.agentId);
		}
		for (const agentId of toStop) {
			try {
				await sm.stopAgent(agentId);
			} catch (err) {
				log.warn("stopWorkflow: stopAgent threw", {
					workflowId: record.id,
					agentId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
			notifyWaiters(agentId);
		}

		// If the orchestrator loop is not live in this process, finalize the record directly.
		if (!active) {
			for (const node of record.nodes) {
				if (node.status === "pending" || node.status === "running") {
					node.status = "stopped";
					node.completedAt = new Date().toISOString();
				}
			}
			record.status = "stopped";
			record.completedAt = new Date().toISOString();
			if (record.dispatch.dryRun) {
				pruneBranchesMap(collectBranchesByRepo(record.nodes, false), log);
			}
			persistRecord(record);
			emitTerminalWake(record);
		}

		return {
			text: `Stopped workflow ${record.id} (signaled ${toStop.size} active node(s)).`,
		};
	}

	return {
		startBackgroundWorkflow,
		resumeWorkflow,
		stopWorkflow,
		release,
	};
}
