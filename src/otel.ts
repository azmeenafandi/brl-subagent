// Purpose: Dormant-safe OpenTelemetry facade — runtime config cache, span/meter helpers, DLP-aware content capture, trace-context propagation, and bounded flush.

import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "./logging";
import { isResolvedDlpPolicy, redactDlpText, resolveDlpPolicy, scanDlpText, type EffectiveDlpPolicy, type ResolvedDlpPolicy } from "./dlp";
import { createSpanContext, formatTraceparent, parseIncomingTraceContext, toTraceContext, type TraceContext } from "./otel-context";
import {
	createOtelExporter,
	NON_SECRET_OTEL_FORWARD_KEYS,
	OTEL_CAPTURE_CONTENT_ENV_KEYS,
	resolveOtelConfig,
	type OtelAttributes,
	type OtelExporter,
	type OtelMetricPoint,
	type OtelSpanData,
	type OtelSpanKind,
	type ResolvedOtelConfig,
	type TelemetryPolicyConfig,
} from "./otel-exporter";

const log = createLogger("otel");
const DEFAULT_MAX_CAPTURE_CHARS = 4000;

interface OtelRuntime {
	config: ResolvedOtelConfig;
	exporter?: OtelExporter;
}

const disabledRuntime: OtelRuntime = {
	config: {
		enabled: false,
		headers: {},
		serviceName: "brl-subagent",
	},
};

let hostTelemetryPolicy: TelemetryPolicyConfig | undefined;
let cachedRuntime: { key: string; runtime: OtelRuntime } | undefined;
const activeExporters = new Set<OtelExporter>();
const traceContextStorage = new AsyncLocalStorage<TraceContext | undefined>();

/** Register/clear the host-tier telemetry policy seen by policy evaluation. */
export function setHostTelemetryPolicy(telemetry: TelemetryPolicyConfig | undefined): void {
	const next = telemetry ? { ...telemetry } : undefined;
	if (JSON.stringify(next) === JSON.stringify(hostTelemetryPolicy)) return;
	hostTelemetryPolicy = next;
	cachedRuntime = undefined;
}

/** Current host-tier telemetry policy (tests/inspection). */
export function getHostTelemetryPolicy(): TelemetryPolicyConfig | undefined {
	return hostTelemetryPolicy;
}

function runtimeForConfig(config: ResolvedOtelConfig): OtelRuntime {
	if (!config.enabled) return disabledRuntime;
	const exporter = createOtelExporter(config, { log });
	if (!exporter) return disabledRuntime;
	activeExporters.add(exporter);
	return { config, exporter };
}

/** Resolve (and cache by config fingerprint) the active OTel runtime. */
export function getOtelRuntime(env: NodeJS.ProcessEnv = process.env): OtelRuntime {
	const config = resolveOtelConfig({ env, telemetry: hostTelemetryPolicy });
	const key = JSON.stringify(config);
	if (cachedRuntime && cachedRuntime.key === key) return cachedRuntime.runtime;
	const runtime = runtimeForConfig(config);
	cachedRuntime = { key, runtime };
	return runtime;
}

/** True when OTel export is configured (endpoint or file sink). */
export function isOtelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return getOtelRuntime(env).config.enabled;
}

/** Reset cached runtime/ALS/host policy for tests. Closes any scheduled timers. */
export function resetOtelForTests(): void {
	for (const exporter of activeExporters) void exporter.shutdown(0);
	activeExporters.clear();
	cachedRuntime = undefined;
	hostTelemetryPolicy = undefined;
	traceContextStorage.disable();
}

/** Flush every active exporter with a bounded best-effort deadline. Never throws. */
export async function flushOtel(timeoutMs: number = 2000): Promise<void> {
	const exporters = [...activeExporters];
	if (exporters.length === 0) return;
	try {
		await Promise.allSettled(exporters.map((exporter) => exporter.flush(timeoutMs)));
	} catch {
		// Best-effort teardown must never throw or hang shutdown.
	}
}

export interface SpanHandle {
	readonly recording: boolean;
	readonly context?: TraceContext;
	setAttribute(key: string, value: OtelAttributes[string]): void;
	setAttributes(attributes: OtelAttributes): void;
	setStatus(code: "OK" | "ERROR", message?: string): void;
	end(options?: { endTimeMs?: number; status?: "OK" | "ERROR"; errorMessage?: string }): void;
}

function createNoopSpan(): SpanHandle {
	return {
		recording: false,
		setAttribute: () => {},
		setAttributes: () => {},
		setStatus: () => {},
		end: () => {},
	};
}

const NOOP_SPAN = createNoopSpan();

export interface StartSpanOptions {
	parent?: TraceContext;
	kind?: OtelSpanKind;
	attributes?: OtelAttributes;
	startTimeMs?: number;
}

/**
 * Start a recording span when OTel is enabled, else return a dormant no-op.
 * With no explicit parent, an incoming `TRACEPARENT`/`TRACESTATE` (validated)
 * becomes the parent so conductor startup links into upstream CI/IDE traces.
 */
export function startSpan(name: string, options: StartSpanOptions = {}): SpanHandle {
	const runtime = getOtelRuntime();
	const exporter = runtime.exporter;
	if (!runtime.config.enabled || !exporter) return NOOP_SPAN;
	const parent = options.parent ?? parseIncomingTraceContext(process.env);
	const init = createSpanContext(parent);
	const context = toTraceContext(init);
	const attributes: OtelAttributes = { ...(options.attributes ?? {}) };
	const startTimeMs = options.startTimeMs ?? Date.now();
	let ended = false;
	let statusCode: "UNSET" | "OK" | "ERROR" = "UNSET";
	let statusMessage: string | undefined;
	return {
		recording: true,
		context,
		setAttribute(key, value) {
			if (!ended) attributes[key] = value;
		},
		setAttributes(next) {
			if (ended) return;
			for (const [key, value] of Object.entries(next)) attributes[key] = value;
		},
		setStatus(code, message) {
			if (ended) return;
			statusCode = code;
			statusMessage = message;
		},
		end(endOptions) {
			if (ended) return;
			ended = true;
			const endTimeMs = endOptions?.endTimeMs ?? Date.now();
			const finalStatus =
				endOptions?.status !== undefined
					? endOptions.status === "OK"
						? "OK"
						: "ERROR"
					: statusCode;
			const message = endOptions?.errorMessage ?? statusMessage;
			const span: OtelSpanData = {
				traceId: context.traceId,
				spanId: context.spanId,
				...(init.parentSpanId ? { parentSpanId: init.parentSpanId } : {}),
				traceFlags: context.traceFlags,
				...(context.tracestate !== undefined ? { tracestate: context.tracestate } : {}),
				name,
				kind: options.kind ?? "internal",
				startTimeMs,
				endTimeMs,
				attributes,
				...(finalStatus !== "UNSET" || message
					? {
							status: {
								code: finalStatus,
								...(message ? { message } : {}),
							},
						}
					: {}),
			};
			exporter.enqueueSpan(span);
		},
	};
}

/** Start a root/entry span; links to a valid incoming TRACEPARENT when present. */
export function startRootSpan(name: string, options: Omit<StartSpanOptions, "parent"> = {}): SpanHandle {
	return startSpan(name, options);
}

/** Run a callback with the active trace context bound in AsyncLocalStorage. */
export function runWithTraceContext<T>(span: SpanHandle, fn: () => T): T {
	if (!span.context) return fn();
	return traceContextStorage.run(span.context, fn);
}

/** The trace context currently active in this async chain, if any. */
export function currentTraceContext(): TraceContext | undefined {
	return traceContextStorage.getStore();
}

/** Rehydrate a trace context from persisted `traceparent`/`tracestate` fields. */
export function traceContextFromHeaders(
	traceparent: string | undefined,
	tracestate: string | undefined,
): TraceContext | undefined {
	return parseIncomingTraceContext({ TRACEPARENT: traceparent, TRACESTATE: tracestate });
}

/** Persistable trace linkage fields (traceparent + validated tracestate) for durable records. */
export function traceFieldsFromContext(
	context: TraceContext | undefined,
): { traceparent?: string; tracestate?: string } {
	if (!context) return {};
	return {
		traceparent: formatTraceparent(context),
		...(context.tracestate !== undefined ? { tracestate: context.tracestate } : {}),
	};
}

/** Build the explicit child-process env overrides for trace + non-secret export targets. */
export function otelChildEnvOverrides(
	spanContext: TraceContext | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const overrides: Record<string, string> = {};
	if (spanContext) {
		overrides.TRACEPARENT = formatTraceparent(spanContext);
		if (spanContext.tracestate) overrides.TRACESTATE = spanContext.tracestate;
	}
	for (const key of NON_SECRET_OTEL_FORWARD_KEYS) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) overrides[key] = value;
	}
	return overrides;
}

/** Content capture is opt-in only; default spans are metadata-only. */
export function isContentCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return OTEL_CAPTURE_CONTENT_ENV_KEYS.some(
		(key) => (env[key] ?? "").trim().toLowerCase() === "true",
	);
}

export interface CaptureResult {
	allowed: boolean;
	text?: string;
	dlpAction: "none" | "audit" | "redact" | "block";
	dlpMatches: string[];
}

/**
 * Apply the privacy-by-default + #739 DLP contract to captured content.
 * Never returns matched secret values in `dlpMatches` (rule IDs only).
 */
export function prepareCapturedContent(
	text: string,
	options: {
		dlp?: EffectiveDlpPolicy | ResolvedDlpPolicy;
		env?: NodeJS.ProcessEnv;
		maxChars?: number;
	} = {},
): CaptureResult {
	if (!isContentCaptureEnabled(options.env ?? process.env)) {
		return { allowed: false, dlpAction: "none", dlpMatches: [] };
	}
	const maxChars = options.maxChars ?? DEFAULT_MAX_CAPTURE_CHARS;
	const truncate = (value: string): string =>
		value.length <= maxChars ? value : `${value.slice(0, maxChars)}…[truncated ${value.length} chars]`;
	const dlp = options.dlp;
	if (!dlp) {
		return { allowed: true, text: truncate(text), dlpAction: "none", dlpMatches: [] };
	}
	const resolved = isResolvedDlpPolicy(dlp) ? dlp : resolveDlpPolicy(dlp);
	if (!resolved) {
		return { allowed: true, text: truncate(text), dlpAction: "none", dlpMatches: [] };
	}
	if (resolved.mode === "block") {
		const ruleIds = scanDlpText(text, resolved).ruleIds;
		return { allowed: true, text: "[BLOCKED_BY_DLP]", dlpAction: "block", dlpMatches: ruleIds };
	}
	if (resolved.mode === "redact") {
		const redacted = redactDlpText(text, resolved);
		return {
			allowed: true,
			text: truncate(redacted.text),
			dlpAction: "redact",
			dlpMatches: redacted.ruleIds,
		};
	}
	const ruleIds = scanDlpText(text, resolved).ruleIds;
	return { allowed: true, text: truncate(text), dlpAction: "audit", dlpMatches: ruleIds };
}

export interface MetricContext {
	provider?: string;
	model?: string;
	status?: string;
	mode?: string;
	operation?: string;
}

function metricAttributes(context: MetricContext): OtelAttributes {
	const attrs: OtelAttributes = {};
	if (context.provider) {
		attrs["gen_ai.provider.name"] = context.provider;
		attrs["gen_ai.system"] = context.provider;
	}
	if (context.model) attrs["gen_ai.request.model"] = context.model;
	if (context.status) attrs["brl.subagent.status"] = context.status;
	if (context.mode) attrs["brl.subagent.mode"] = context.mode;
	if (context.operation) attrs["gen_ai.operation.name"] = context.operation;
	return attrs;
}

function enqueueMetric(point: OtelMetricPoint): void {
	const runtime = getOtelRuntime();
	if (!runtime.config.enabled || !runtime.exporter) return;
	runtime.exporter.enqueueMetric(point);
}

/** Record `gen_ai.client.token.usage` input/output token sums. */
export function recordTokenUsage(input: {
	inputTokens: number;
	outputTokens: number;
	provider?: string;
	model?: string;
	status?: string;
	mode?: string;
}): void {
	const now = Date.now();
	const base = metricAttributes({
		provider: input.provider,
		model: input.model,
		status: input.status,
		mode: input.mode,
		operation: "invoke_agent",
	});
	enqueueMetric({
		name: "gen_ai.client.token.usage",
		unit: "{token}",
		description: "Number of input and output tokens used",
		kind: "sum_int",
		value: Math.max(0, Math.trunc(input.inputTokens)),
		attributes: { ...base, "gen_ai.token.type": "input" },
		startTimeMs: now,
		timeMs: now,
		monotonic: true,
	});
	enqueueMetric({
		name: "gen_ai.client.token.usage",
		unit: "{token}",
		description: "Number of input and output tokens used",
		kind: "sum_int",
		value: Math.max(0, Math.trunc(input.outputTokens)),
		attributes: { ...base, "gen_ai.token.type": "output" },
		startTimeMs: now,
		timeMs: now,
		monotonic: true,
	});
}

/** Record `gen_ai.client.operation.duration` (seconds histogram). */
export function recordOperationDuration(durationMs: number, context: MetricContext = {}): void {
	const now = Date.now();
	enqueueMetric({
		name: "gen_ai.client.operation.duration",
		unit: "s",
		description: "GenAI operation duration",
		kind: "histogram",
		value: Math.max(0, durationMs) / 1000,
		attributes: metricAttributes({ operation: "invoke_agent", ...context }),
		startTimeMs: now,
		timeMs: now,
	});
}

/** Record `brl.subagent.cost.usd` cost sum. */
export function recordCostUsd(costUsd: number, context: MetricContext = {}): void {
	const now = Date.now();
	enqueueMetric({
		name: "brl.subagent.cost.usd",
		unit: "USD",
		description: "Subagent run cost in USD",
		kind: "sum_double",
		value: Number.isFinite(costUsd) ? costUsd : 0,
		attributes: metricAttributes(context),
		startTimeMs: now,
		timeMs: now,
		monotonic: true,
	});
}

/** Parse a resolved `provider/id` model string into its OTel GenAI attributes. */
export function parseModelRef(model: string | undefined, providerHint?: string): { provider?: string; model?: string } {
	if (!model) return providerHint ? { provider: providerHint } : {};
	const slash = model.indexOf("/");
	if (slash > 0 && slash < model.length - 1) {
		return {
			provider: model.slice(0, slash),
			model: model.slice(slash + 1),
		};
	}
	return {
		...(providerHint ? { provider: providerHint } : {}),
		model,
	};
}
