// Purpose: Per-run OTel GenAI instrumentation tracker — subagent.run, gen_ai.turn, gen_ai.tool.call spans and metrics over existing runner/session hooks.

import type { PolicyRuntimeEvent } from "./audit-log";
import type { EffectiveDlpPolicy, ResolvedDlpPolicy } from "./dlp";
import type { TraceContext } from "./otel-context";
import type { OtelAttributes } from "./otel-exporter";
import {
	isContentCaptureEnabled,
	parseModelRef,
	prepareCapturedContent,
	recordCostUsd,
	recordOperationDuration,
	recordTokenUsage,
	startSpan,
	type CaptureResult,
} from "./otel";

export interface RunTelemetryOptions {
	runId: string;
	mode: "foreground" | "background";
	sandbox?: string;
	model?: string;
	provider?: string;
	parentContext?: TraceContext;
	dlp?: EffectiveDlpPolicy | ResolvedDlpPolicy;
	env?: NodeJS.ProcessEnv;
	startTimeMs?: number;
	task?: string;
}

export interface RunTelemetryFinishInput {
	errorCategory?: string;
	stopReason?: string;
	status?: string;
	usage: { input: number; output: number; cost: number };
	model?: string;
	provider?: string;
	sandbox?: string;
	endTimeMs?: number;
}

export interface RunTelemetry {
	/** This run span's active context to propagate to child spans/processes. */
	readonly spanContext?: TraceContext;
	onMessageEnd(msg: Record<string, unknown>): void;
	onToolExecutionStart(event: Record<string, unknown>): void;
	onToolExecutionEnd(event: Record<string, unknown>): void;
	onPolicyEvent(event: PolicyRuntimeEvent): void;
	flushIncomplete(nowMs?: number): void;
	finish(input: RunTelemetryFinishInput): void;
	readonly denyCount: number;
	readonly dlpMatchCount: number;
}

interface ToolAnnotation {
	policyDecision?: "allow" | "deny";
	dlpAction?: "audit" | "redact" | "block";
	dlpMatches?: string[];
}

interface PendingTool {
	toolCallId: string;
	toolName: string;
	startTimeMs: number;
	capturedArgs?: CaptureResult;
	endTimeMs?: number;
	isError: boolean;
	interrupted: boolean;
	exitCode?: number;
	capturedResult?: CaptureResult;
}

const DLP_ACTION_RANK = { none: 0, audit: 1, redact: 2, block: 3 } as const;

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function safeJson(value: unknown): string {
	try {
		const text = JSON.stringify(value);
		return text === undefined ? String(value) : text;
	} catch {
		return "[unserializable]";
	}
}

function extractMessageText(msg: Record<string, unknown>): string | undefined {
	const content = msg.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (
			typeof block === "object" &&
			block !== null &&
			(block as Record<string, unknown>).type === "text" &&
			typeof (block as Record<string, unknown>).text === "string"
		) {
			parts.push((block as Record<string, unknown>).text as string);
		}
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

function mergeDlpMatches(...lists: Array<readonly string[] | undefined>): string[] {
	const out: string[] = [];
	for (const list of lists) {
		if (!list) continue;
		for (const item of list) if (!out.includes(item)) out.push(item);
	}
	return out;
}

function pickDlpAction(
	annotation: "audit" | "redact" | "block" | undefined,
	captured: "none" | "audit" | "redact" | "block" | undefined,
): "none" | "audit" | "redact" | "block" {
	const a = annotation ?? "none";
	const b = captured ?? "none";
	return DLP_ACTION_RANK[a] >= DLP_ACTION_RANK[b] ? a : b;
}

function createNoopTelemetry(spanContext?: TraceContext): RunTelemetry {
	return {
		spanContext,
		onMessageEnd: () => {},
		onToolExecutionStart: () => {},
		onToolExecutionEnd: () => {},
		onPolicyEvent: () => {},
		flushIncomplete: () => {},
		finish: () => {},
		denyCount: 0,
		dlpMatchCount: 0,
	};
}

/** Create a per-run tracker; dormant (all no-ops, no context) when OTel is disabled. */
export function createRunTelemetry(options: RunTelemetryOptions): RunTelemetry {
	const startTimeMs = options.startTimeMs ?? Date.now();
	const modelRef = parseModelRef(options.model, options.provider);
	const provider = modelRef.provider;
	const modelId = modelRef.model;
	const attributes: OtelAttributes = {
		"brl.subagent.run_id": options.runId,
		"brl.subagent.mode": options.mode,
		"brl.subagent.sandbox": options.sandbox ?? "none",
	};
	if (provider) {
		attributes["gen_ai.provider.name"] = provider;
		attributes["gen_ai.system"] = provider;
	}
	if (modelId) attributes["gen_ai.request.model"] = modelId;

	const env = options.env ?? process.env;
	if (options.task !== undefined && isContentCaptureEnabled(env)) {
		const captured = prepareCapturedContent(options.task, { dlp: options.dlp, env });
		if (captured.allowed && captured.text !== undefined) {
			attributes["gen_ai.content.prompt"] = captured.text;
		}
	}

	const runSpan = startSpan("subagent.run", {
		parent: options.parentContext,
		kind: "internal",
		attributes,
		startTimeMs,
	});
	if (!runSpan.recording || !runSpan.context) return createNoopTelemetry(undefined);
	const spanContext = runSpan.context;

	let finished = false;
	let lastTurnEndMs: number | undefined;
	let denyCount = 0;
	let dlpMatchCount = 0;
	let toolSeq = 0;
	const pendingTools = new Map<string, PendingTool>();
	const completedTools: PendingTool[] = [];
	const annotations = new Map<string, ToolAnnotation>();

	const toolCallIdOf = (event: Record<string, unknown>): string => {
		const raw = event.toolCallId;
		if (typeof raw === "string" && raw.length > 0) return raw;
		toolSeq += 1;
		return `tool-${toolSeq}`;
	};

	const recordCapture = (value: unknown): CaptureResult | undefined => {
		if (!isContentCaptureEnabled(env)) return undefined;
		return prepareCapturedContent(safeJson(value), { dlp: options.dlp, env });
	};

	const finalizeIncomplete = (nowMs: number): void => {
		if (pendingTools.size === 0) return;
		const open = [...pendingTools.values()];
		pendingTools.clear();
		for (const tool of open) {
			tool.endTimeMs = nowMs;
			tool.isError = true;
			tool.interrupted = true;
			completedTools.push(tool);
		}
	};

	const emitToolSpan = (tool: PendingTool): void => {
		const annotation = annotations.get(tool.toolCallId);
		const dlpAction = pickDlpAction(
			annotation?.dlpAction,
			tool.capturedArgs?.dlpAction ?? tool.capturedResult?.dlpAction,
		);
		const dlpMatches = mergeDlpMatches(
			annotation?.dlpMatches,
			tool.capturedArgs?.dlpMatches,
			tool.capturedResult?.dlpMatches,
		);
		const endTimeMs = tool.endTimeMs ?? Date.now();
		const durationMs = Math.max(0, endTimeMs - tool.startTimeMs);
		const attrs: OtelAttributes = {
			"gen_ai.tool.name": tool.toolName,
			"gen_ai.tool.call.id": tool.toolCallId,
			"gen_ai.operation.name": "execute_tool",
			"brl.tool.duration_ms": durationMs,
			"brl.tool.is_error": tool.isError,
			"brl.policy.decision": annotation?.policyDecision ?? "allow",
			"brl.dlp.action": dlpAction,
			"brl.dlp.matches": dlpMatches,
		};
		if (tool.exitCode !== undefined) attrs["brl.tool.exit_code"] = tool.exitCode;
		if (tool.interrupted) attrs["brl.tool.interrupted"] = true;
		if (provider) {
			attrs["gen_ai.provider.name"] = provider;
			attrs["gen_ai.system"] = provider;
		}
		if (modelId) attrs["gen_ai.request.model"] = modelId;
		if (tool.capturedArgs?.allowed && tool.capturedArgs.text !== undefined) {
			attrs["gen_ai.tool.call.arguments"] = tool.capturedArgs.text;
		}
		if (tool.capturedResult?.allowed && tool.capturedResult.text !== undefined) {
			attrs["gen_ai.tool.call.result"] = tool.capturedResult.text;
		}
		const span = startSpan("gen_ai.tool.call", {
			parent: spanContext,
			kind: "internal",
			attributes: attrs,
			startTimeMs: tool.startTimeMs,
		});
		if (tool.isError || dlpAction === "block") span.setStatus("ERROR");
		else span.setStatus("OK");
		span.end({ endTimeMs });
	};

	const telemetry: RunTelemetry = {
		spanContext,
		onMessageEnd(msg) {
			if (finished) return;
			if (msg.role !== "assistant") return;
			const now = Date.now();
			const usage = (msg.usage ?? {}) as Record<string, unknown>;
			const cost = (usage.cost ?? {}) as Record<string, unknown>;
			const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
			const turnStart = lastTurnEndMs ?? startTimeMs;
			const attrs: OtelAttributes = {
				"gen_ai.operation.name": "chat",
				"brl.subagent.run_id": options.runId,
				"gen_ai.usage.input_tokens": asNumber(usage.input),
				"gen_ai.usage.output_tokens": asNumber(usage.output),
				"brl.subagent.cost_usd": asNumber(cost.total),
			};
			if (provider) {
				attrs["gen_ai.provider.name"] = provider;
				attrs["gen_ai.system"] = provider;
			}
			if (modelId) attrs["gen_ai.request.model"] = modelId;
			if (stopReason) attrs["gen_ai.response.finish_reasons"] = [stopReason];
			if (isContentCaptureEnabled(env)) {
				const text = extractMessageText(msg);
				if (text !== undefined) {
					const captured = prepareCapturedContent(text, { dlp: options.dlp, env });
					if (captured.allowed && captured.text !== undefined) {
						attrs["gen_ai.content.completion"] = captured.text;
					}
					if (captured.dlpAction !== "none") {
						attrs["brl.dlp.action"] = captured.dlpAction;
						attrs["brl.dlp.matches"] = captured.dlpMatches;
					}
				}
			}
			const turnSpan = startSpan("gen_ai.turn", {
				parent: spanContext,
				kind: "internal",
				attributes: attrs,
				startTimeMs: turnStart,
			});
			turnSpan.end({ endTimeMs: now });
			lastTurnEndMs = now;
		},
		onToolExecutionStart(event) {
			if (finished) return;
			const toolCallId = toolCallIdOf(event);
			const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
			pendingTools.set(toolCallId, {
				toolCallId,
				toolName,
				startTimeMs: Date.now(),
				isError: false,
				interrupted: false,
				...(event.args !== undefined ? { capturedArgs: recordCapture(event.args) } : {}),
			});
		},
		onToolExecutionEnd(event) {
			if (finished) return;
			const toolCallId = toolCallIdOf(event);
			const now = Date.now();
			const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
				? event.durationMs
				: undefined;
			const pending = pendingTools.get(toolCallId);
			if (pending) pendingTools.delete(toolCallId);
			const toolName =
				typeof event.toolName === "string" ? event.toolName : pending?.toolName ?? "unknown";
			const startTimeMs = pending?.startTimeMs ?? now - (durationMs ?? 0);
			const resultObject =
				typeof event.result === "object" && event.result !== null
					? (event.result as Record<string, unknown>)
					: undefined;
			const details =
				resultObject && typeof resultObject.details === "object" && resultObject.details !== null
					? (resultObject.details as Record<string, unknown>)
					: undefined;
			const exitCode =
				typeof details?.exitCode === "number" && Number.isFinite(details.exitCode)
					? details.exitCode
					: undefined;
			const completed: PendingTool = {
				...(pending ?? {}),
				toolCallId,
				toolName,
				startTimeMs,
				endTimeMs: durationMs !== undefined ? startTimeMs + durationMs : now,
				isError: event.isError === true,
				interrupted: false,
				...(exitCode !== undefined ? { exitCode } : {}),
				...(event.result !== undefined ? { capturedResult: recordCapture(event.result) } : {}),
			};
			completedTools.push(completed);
		},
		onPolicyEvent(event) {
			if (finished) return;
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			if (event.kind === "tool_call_deny") {
				denyCount += 1;
				if (toolCallId) {
					const annotation = annotations.get(toolCallId) ?? {};
					annotation.policyDecision = "deny";
					annotations.set(toolCallId, annotation);
				}
				return;
			}
			const matches = Array.isArray(event.dlpMatches)
				? event.dlpMatches.filter((item): item is string => typeof item === "string")
				: [];
			if (matches.length > 0) dlpMatchCount += new Set(matches).size;
			if (toolCallId) {
				const annotation = annotations.get(toolCallId) ?? {};
				annotation.dlpAction = event.dlpAction;
				if (matches.length > 0) {
					annotation.dlpMatches = mergeDlpMatches(annotation.dlpMatches, matches);
				}
				annotations.set(toolCallId, annotation);
			}
		},
		flushIncomplete(nowMs = Date.now()) {
			if (finished) return;
			finalizeIncomplete(nowMs);
		},
		finish(input) {
			if (finished) return;
			finished = true;
			const endTimeMs = input.endTimeMs ?? Date.now();
			finalizeIncomplete(endTimeMs);
			for (const tool of completedTools) emitToolSpan(tool);

			const finishModelRef = input.model
				? parseModelRef(input.model, input.provider ?? provider)
				: { provider: input.provider ?? provider, model: modelId };
			const providerName = input.provider ?? finishModelRef.provider ?? provider;
			const model = finishModelRef.model ?? modelId;
			const status = input.status ?? input.errorCategory ?? "completed";
			const inputTokens = asNumber(input.usage.input);
			const outputTokens = asNumber(input.usage.output);
			const cost = asNumber(input.usage.cost);
			runSpan.setAttributes({
				"gen_ai.usage.input_tokens": inputTokens,
				"gen_ai.usage.output_tokens": outputTokens,
				"brl.subagent.cost_usd": cost,
				"brl.policy.deny_count": denyCount,
				"brl.dlp.match_count": dlpMatchCount,
				"brl.subagent.status": status,
			});
			if (input.stopReason) runSpan.setAttribute("gen_ai.response.finish_reasons", [input.stopReason]);
			if (input.errorCategory) runSpan.setAttribute("brl.subagent.error_category", input.errorCategory);
			if (input.errorCategory === "budget_exceeded") runSpan.setAttribute("brl.budget.breached", true);
			if (input.sandbox) runSpan.setAttribute("brl.subagent.sandbox", input.sandbox);
			if (input.errorCategory) runSpan.setStatus("ERROR");
			else runSpan.setStatus("OK");
			runSpan.end({ endTimeMs });

			recordTokenUsage({
				inputTokens,
				outputTokens,
				provider: providerName,
				model,
				status,
				mode: options.mode,
			});
			recordOperationDuration(Math.max(0, endTimeMs - startTimeMs), {
				operation: "invoke_agent",
				provider: providerName,
				model,
				status,
				mode: options.mode,
			});
			recordCostUsd(cost, {
				provider: providerName,
				model,
				status,
				mode: options.mode,
			});
		},
		get denyCount() {
			return denyCount;
		},
		get dlpMatchCount() {
			return dlpMatchCount;
		},
	};
	return telemetry;
}
