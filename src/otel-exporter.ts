// Purpose: Zero-dependency OTLP/HTTP JSON exporter — config resolution, pure span/metric serializers, bounded batch queue, fetch sender, and hardened 0o600 JSONL file sink.

import { createLogger, type Logger } from "./logging";
import { closeSync, constants as fsConstants, fchmodSync, openSync, writeSync } from "node:fs";

export const OTEL_ENDPOINT_ENV_KEY = "OTEL_EXPORTER_OTLP_ENDPOINT";
export const OTEL_TRACES_ENDPOINT_ENV_KEY = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
export const OTEL_METRICS_ENDPOINT_ENV_KEY = "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT";
export const OTEL_HEADERS_ENV_KEY = "OTEL_EXPORTER_OTLP_HEADERS";
export const OTEL_SERVICE_NAME_ENV_KEY = "OTEL_SERVICE_NAME";
export const BRL_OTEL_FILE_ENV_KEY = "BRL_OTEL_FILE";
export const OTEL_CAPTURE_CONTENT_ENV_KEYS = ["OTEL_GENAI_CAPTURE_CONTENT", "BRL_OTEL_CAPTURE_CONTENT"] as const;

/** Non-secret export target env vars forwarded into a foreground child `pi` for recursive spans. */
export const NON_SECRET_OTEL_FORWARD_KEYS = [
	OTEL_ENDPOINT_ENV_KEY,
	OTEL_TRACES_ENDPOINT_ENV_KEY,
	OTEL_METRICS_ENDPOINT_ENV_KEY,
	OTEL_SERVICE_NAME_ENV_KEY,
	BRL_OTEL_FILE_ENV_KEY,
] as const;

/** Secret/sensitive env keys stripped from child `bash` environments. */
export const SENSITIVE_OTEL_BASH_KEYS = [OTEL_HEADERS_ENV_KEY, BRL_OTEL_FILE_ENV_KEY] as const;

/** Host-policy telemetry config shape (validated in policy-schema; kept structural here). */
export interface TelemetryPolicyConfig {
	endpoint?: string;
	tracesEndpoint?: string;
	metricsEndpoint?: string;
	serviceName?: string;
	headers?: Record<string, string>;
}

/** Resolved runtime OTel configuration (headers never logged or serialized to snapshots). */
export interface ResolvedOtelConfig {
	enabled: boolean;
	tracesEndpoint?: string;
	metricsEndpoint?: string;
	headers: Record<string, string>;
	serviceName: string;
	filePath?: string;
}

export type OtelAttributeValue =
	| string
	| number
	| boolean
	| readonly string[]
	| readonly number[]
	| readonly boolean[];
export type OtelAttributes = Record<string, OtelAttributeValue>;

export type OtelSpanKind = "internal" | "client" | "server" | "producer" | "consumer";

export interface OtelSpanData {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	traceFlags?: string;
	tracestate?: string;
	name: string;
	kind?: OtelSpanKind;
	startTimeMs: number;
	endTimeMs: number;
	attributes?: OtelAttributes;
	status?: { code?: "UNSET" | "OK" | "ERROR"; message?: string };
}

export interface OtelMetricPoint {
	name: string;
	unit: string;
	description?: string;
	kind: "sum_int" | "sum_double" | "histogram";
	value: number;
	attributes?: OtelAttributes;
	startTimeMs: number;
	timeMs: number;
	monotonic?: boolean;
}

const SPAN_KIND_CODE: Record<OtelSpanKind, number> = {
	internal: 1,
	client: 3,
	server: 2,
	producer: 4,
	consumer: 5,
};

const HISTOGRAM_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

const fallbackLog = createLogger("otel");

function trimmedOrUndefined(value: string | undefined | null): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Parse a standard `OTEL_EXPORTER_OTLP_HEADERS` (`key=value,key2=value2`) string. */
export function parseOtlpHeaders(raw: string | undefined | null): Record<string, string> {
	const headers: Record<string, string> = {};
	const text = trimmedOrUndefined(raw);
	if (!text) return headers;
	for (const segment of text.split(",")) {
		const part = segment.trim();
		if (!part) continue;
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		const key = part.slice(0, eq).trim();
		if (!key) continue;
		const rawValue = part.slice(eq + 1).trim();
		let value = rawValue;
		if (value.includes("%")) {
			try {
				value = decodeURIComponent(value);
			} catch {
				// Keep the raw value when it is not valid percent-encoding.
			}
		}
		headers[key] = value;
	}
	return headers;
}

function appendOtlpPath(base: string, path: string): string {
	const trimmed = base.replace(/\/+$/, "");
	return `${trimmed}${path}`;
}

function resolveTraceEndpoint(
	env: NodeJS.ProcessEnv,
	telemetry: TelemetryPolicyConfig | undefined,
): string | undefined {
	const direct = trimmedOrUndefined(env[OTEL_TRACES_ENDPOINT_ENV_KEY]);
	if (direct) return direct;
	const base = trimmedOrUndefined(env[OTEL_ENDPOINT_ENV_KEY]);
	if (base) return appendOtlpPath(base, "/v1/traces");
	const hostDirect = trimmedOrUndefined(telemetry?.tracesEndpoint);
	if (hostDirect) return hostDirect;
	const hostBase = trimmedOrUndefined(telemetry?.endpoint);
	if (hostBase) return appendOtlpPath(hostBase, "/v1/traces");
	return undefined;
}

function resolveMetricEndpoint(
	env: NodeJS.ProcessEnv,
	telemetry: TelemetryPolicyConfig | undefined,
): string | undefined {
	const direct = trimmedOrUndefined(env[OTEL_METRICS_ENDPOINT_ENV_KEY]);
	if (direct) return direct;
	const base = trimmedOrUndefined(env[OTEL_ENDPOINT_ENV_KEY]);
	if (base) return appendOtlpPath(base, "/v1/metrics");
	const hostDirect = trimmedOrUndefined(telemetry?.metricsEndpoint);
	if (hostDirect) return hostDirect;
	const hostBase = trimmedOrUndefined(telemetry?.endpoint);
	if (hostBase) return appendOtlpPath(hostBase, "/v1/metrics");
	return undefined;
}

/**
 * Resolve runtime OTel config with deterministic env-over-host-policy precedence.
 * Returns `enabled: false` (dormant) when no endpoint and no file sink is configured.
 */
export function resolveOtelConfig(
	input: { env?: NodeJS.ProcessEnv; telemetry?: TelemetryPolicyConfig | undefined } = {},
): ResolvedOtelConfig {
	const env = input.env ?? process.env;
	const telemetry = input.telemetry;
	const tracesEndpoint = resolveTraceEndpoint(env, telemetry);
	const metricsEndpoint = resolveMetricEndpoint(env, telemetry);
	const envHeaders = parseOtlpHeaders(env[OTEL_HEADERS_ENV_KEY]);
	const headers =
		Object.keys(envHeaders).length > 0
			? envHeaders
			: { ...(telemetry?.headers ?? {}) };
	const serviceName =
		trimmedOrUndefined(env[OTEL_SERVICE_NAME_ENV_KEY]) ??
		trimmedOrUndefined(telemetry?.serviceName) ??
		"brl-subagent";
	const filePath = trimmedOrUndefined(env[BRL_OTEL_FILE_ENV_KEY]);
	const enabled = Boolean(tracesEndpoint || metricsEndpoint || filePath);
	return {
		enabled,
		...(tracesEndpoint ? { tracesEndpoint } : {}),
		...(metricsEndpoint ? { metricsEndpoint } : {}),
		headers,
		serviceName,
		...(filePath ? { filePath } : {}),
	};
}

/** Delete secret/sensitive OTel env keys from a child environment in place. */
export function stripSensitiveOtelEnv(env: Record<string, string | undefined>): void {
	for (const key of SENSITIVE_OTEL_BASH_KEYS) delete env[key];
}

/** Header names only — safe for logs (never values). */
export function headerNames(headers: Record<string, string>): string[] {
	return Object.keys(headers).sort();
}

function unixNano(ms: number): string {
	const value = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0;
	return (BigInt(value) * 1_000_000n).toString();
}

function serializeAttributeValue(value: OtelAttributeValue): Record<string, unknown> {
	if (typeof value === "string") return { stringValue: value };
	if (typeof value === "boolean") return { boolValue: value };
	if (typeof value === "number") {
		if (Number.isInteger(value)) return { intValue: String(value) };
		return { doubleValue: value };
	}
	return { arrayValue: { values: value.map((item) => serializeAttributeValue(item as OtelAttributeValue)) } };
}

function serializeAttributes(attributes: OtelAttributes | undefined): Array<{ key: string; value: Record<string, unknown> }> {
	if (!attributes) return [];
	const out: Array<{ key: string; value: Record<string, unknown> }> = [];
	for (const key of Object.keys(attributes).sort()) {
		const value = attributes[key];
		if (value === undefined) continue;
		out.push({ key, value: serializeAttributeValue(value) });
	}
	return out;
}

function resourceAttributes(serviceName: string): Array<{ key: string; value: Record<string, unknown> }> {
	return [
		{ key: "service.name", value: { stringValue: serviceName } },
		{ key: "telemetry.sdk.name", value: { stringValue: "brl-subagent" } },
		{ key: "telemetry.sdk.language", value: { stringValue: "typescript" } },
	];
}

/** Pure OTLP JSON serializer for ExportTraceServiceRequest. */
export function serializeSpansRequest(spans: readonly OtelSpanData[], serviceName: string): Record<string, unknown> {
	return {
		resourceSpans: [
			{
				resource: { attributes: resourceAttributes(serviceName) },
				scopeSpans: [
					{
						scope: { name: "brl-subagent", version: "1" },
						spans: spans.map((span) => {
							const statusCode =
								span.status?.code === "ERROR" ? 2 : span.status?.code === "OK" ? 1 : 0;
							return {
								traceId: span.traceId,
								spanId: span.spanId,
								...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
								...(span.traceFlags ? { flags: parseInt(span.traceFlags, 16) } : {}),
								...(span.tracestate ? { traceState: span.tracestate } : {}),
								name: span.name,
								kind: SPAN_KIND_CODE[span.kind ?? "internal"],
								startTimeUnixNano: unixNano(span.startTimeMs),
								endTimeUnixNano: unixNano(span.endTimeMs),
								attributes: serializeAttributes(span.attributes),
								status: {
									code: statusCode,
									...(span.status?.message ? { message: span.status.message } : {}),
								},
							};
						}),
					},
				],
			},
		],
	};
}

interface MetricGroup {
	name: string;
	unit: string;
	description?: string;
	kind: OtelMetricPoint["kind"];
	monotonic?: boolean;
	points: OtelMetricPoint[];
}

function serializeMetricDataPoint(point: OtelMetricPoint): Record<string, unknown> {
	const base = {
		attributes: serializeAttributes(point.attributes),
		startTimeUnixNano: unixNano(point.startTimeMs),
		timeUnixNano: unixNano(point.timeMs),
	};
	if (point.kind === "histogram") {
		const value = Number.isFinite(point.value) ? point.value : 0;
		const bucketCounts = HISTOGRAM_BOUNDS.map((bound) => (value <= bound ? "1" : "0"));
		bucketCounts.push(value <= HISTOGRAM_BOUNDS[HISTOGRAM_BOUNDS.length - 1] ? "0" : "1");
		return {
			...base,
			count: "1",
			sum: value,
			bucketCounts,
			explicitBounds: [...HISTOGRAM_BOUNDS],
		};
	}
	if (point.kind === "sum_int") {
		return { ...base, asInt: String(Math.trunc(Number.isFinite(point.value) ? point.value : 0)) };
	}
	return { ...base, asDouble: Number.isFinite(point.value) ? point.value : 0 };
}

/** Pure OTLP JSON serializer for ExportMetricsServiceRequest. */
export function serializeMetricsRequest(
	points: readonly OtelMetricPoint[],
	serviceName: string,
): Record<string, unknown> {
	const groups = new Map<string, MetricGroup>();
	for (const point of points) {
		let group = groups.get(point.name);
		if (!group) {
			group = {
				name: point.name,
				unit: point.unit,
				...(point.description !== undefined ? { description: point.description } : {}),
				kind: point.kind,
				...(point.monotonic !== undefined ? { monotonic: point.monotonic } : {}),
				points: [],
			};
			groups.set(point.name, group);
		}
		group.points.push(point);
	}
	const metrics = [...groups.values()].map((group) => {
		const dataPoints = group.points.map(serializeMetricDataPoint);
		if (group.kind === "histogram") {
			return {
				name: group.name,
				unit: group.unit,
				...(group.description ? { description: group.description } : {}),
				histogram: {
					dataPoints,
					aggregationTemporality: 2,
				},
			};
		}
		return {
			name: group.name,
			unit: group.unit,
			...(group.description ? { description: group.description } : {}),
			sum: {
				dataPoints,
				aggregationTemporality: 2,
				isMonotonic: group.monotonic ?? false,
			},
		};
	});
	return {
		resourceMetrics: [
			{
				resource: { attributes: resourceAttributes(serviceName) },
				scopeMetrics: [
					{
						scope: { name: "brl-subagent", version: "1" },
						metrics,
					},
				],
			},
		],
	};
}

const OTEL_FILE_MODE = 0o600 as const;

function appendOtelFileLine(path: string, line: string, log: Logger): void {
	let fd: number | undefined;
	try {
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_APPEND |
			(fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(path, flags, OTEL_FILE_MODE);
		fchmodSync(fd, OTEL_FILE_MODE);
		writeSync(fd, `${line}\n`);
	} catch (error) {
		log.warn("otel file sink: append failed — telemetry dropped", {
			error: error instanceof Error ? error.message : String(error),
		});
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best-effort close
			}
		}
	}
}

export interface OtelExporterOptions {
	log?: Logger;
	fetch?: typeof fetch;
	now?: () => number;
	maxQueueSize?: number;
	warnIntervalMs?: number;
	requestTimeoutMs?: number;
	flushIntervalMs?: number;
}

type QueueItem =
	| { kind: "span"; span: OtelSpanData }
	| { kind: "metric"; metric: OtelMetricPoint };

export interface OtelExporterStats {
	queued: number;
	dropped: number;
}

/**
 * Best-effort bounded batch OTLP exporter. Never throws or blocks subagent
 * execution; overflow drops oldest entries with a rate-limited warning.
 */
export class OtelExporter {
	private readonly config: ResolvedOtelConfig;
	private readonly log: Logger;
	private readonly fetchImpl: typeof fetch | undefined;
	private readonly now: () => number;
	private readonly maxQueueSize: number;
	private readonly warnIntervalMs: number;
	private readonly requestTimeoutMs: number;
	private readonly flushIntervalMs: number;
	private queue: QueueItem[] = [];
	private dropped = 0;
	private lastOverflowWarnMs = Number.NEGATIVE_INFINITY;
	private scheduledTimer: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(config: ResolvedOtelConfig, options: OtelExporterOptions = {}) {
		this.config = config;
		this.log = options.log ?? fallbackLog;
		this.fetchImpl = options.fetch ?? (typeof fetch === "function" ? fetch : undefined);
		this.now = options.now ?? (() => Date.now());
		this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 512);
		this.warnIntervalMs = Math.max(0, options.warnIntervalMs ?? 60_000);
		this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? 1500);
		this.flushIntervalMs = Math.max(1, options.flushIntervalMs ?? 250);
	}

	get enabled(): boolean {
		return this.config.enabled;
	}

	stats(): OtelExporterStats {
		return { queued: this.queue.length, dropped: this.dropped };
	}

	enqueueSpan(span: OtelSpanData): void {
		if (!this.config.enabled || this.closed) return;
		this.enqueue({ kind: "span", span });
	}

	enqueueMetric(metric: OtelMetricPoint): void {
		if (!this.config.enabled || this.closed) return;
		this.enqueue({ kind: "metric", metric });
	}

	private enqueue(item: QueueItem): void {
		if (this.queue.length >= this.maxQueueSize) {
			this.queue.shift();
			this.dropped += 1;
			const now = this.now();
			if (this.warnIntervalMs === 0 || now - this.lastOverflowWarnMs >= this.warnIntervalMs) {
				this.lastOverflowWarnMs = now;
				this.log.warn("otel exporter: queue overflow — dropped oldest entries", {
					dropped: this.dropped,
					maxQueueSize: this.maxQueueSize,
				});
			}
		}
		this.queue.push(item);
		this.scheduleFlush();
	}

	private scheduleFlush(): void {
		if (this.scheduledTimer !== undefined || this.closed) return;
		const timer = setTimeout(() => {
			this.scheduledTimer = undefined;
			void this.flush(this.requestTimeoutMs);
		}, this.flushIntervalMs);
		if (typeof (timer as { unref?: () => void }).unref === "function") {
			(timer as { unref: () => void }).unref();
		}
		this.scheduledTimer = timer;
	}

	private clearScheduled(): void {
		if (this.scheduledTimer === undefined) return;
		clearTimeout(this.scheduledTimer);
		this.scheduledTimer = undefined;
	}

	/** Bounded best-effort flush; never throws, never exceeds `timeoutMs` meaningfully. */
	async flush(timeoutMs: number = 2000): Promise<void> {
		if (!this.config.enabled) return;
		this.clearScheduled();
		const deadline = this.now() + Math.max(0, timeoutMs);
		while (this.queue.length > 0) {
			const remaining = deadline - this.now();
			if (remaining <= 0) break;
			const batch = this.queue.splice(0);
			await this.withTimeout(this.deliver(batch, deadline), remaining);
		}
	}

	/** Alias for flush used at session shutdown. */
	async shutdown(timeoutMs: number = 2000): Promise<void> {
		await this.flush(timeoutMs);
		this.closed = true;
		this.clearScheduled();
	}

	private withTimeout(work: Promise<void>, timeoutMs: number): Promise<void> {
		if (timeoutMs <= 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(finish, timeoutMs);
			if (typeof (timer as { unref?: () => void }).unref === "function") {
				(timer as { unref: () => void }).unref();
			}
			void work.then(finish, finish);
		});
	}

	private async deliver(batch: QueueItem[], deadline: number): Promise<void> {
		const spans: OtelSpanData[] = [];
		const metrics: OtelMetricPoint[] = [];
		for (const item of batch) {
			if (item.kind === "span") spans.push(item.span);
			else metrics.push(item.metric);
		}
		if (this.config.filePath) {
			if (spans.length > 0) {
				appendOtelFileLine(
					this.config.filePath,
					JSON.stringify(serializeSpansRequest(spans, this.config.serviceName)),
					this.log,
				);
			}
			if (metrics.length > 0) {
				appendOtelFileLine(
					this.config.filePath,
					JSON.stringify(serializeMetricsRequest(metrics, this.config.serviceName)),
					this.log,
				);
			}
		}
		const sends: Array<Promise<void>> = [];
		if (spans.length > 0 && this.config.tracesEndpoint) {
			sends.push(
				this.send(this.config.tracesEndpoint, serializeSpansRequest(spans, this.config.serviceName), "traces", deadline),
			);
		}
		if (metrics.length > 0 && this.config.metricsEndpoint) {
			sends.push(
				this.send(
					this.config.metricsEndpoint,
					serializeMetricsRequest(metrics, this.config.serviceName),
					"metrics",
					deadline,
				),
			);
		}
		await Promise.allSettled(sends);
	}

	private async send(
		endpoint: string,
		payload: Record<string, unknown>,
		signal: "traces" | "metrics",
		deadline: number,
	): Promise<void> {
		if (!this.fetchImpl) return;
		const remaining = Math.max(1, Math.min(this.requestTimeoutMs, deadline - this.now()));
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), remaining);
		if (typeof (timer as { unref?: () => void }).unref === "function") {
			(timer as { unref: () => void }).unref();
		}
		try {
			const response = await this.fetchImpl(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...this.config.headers,
				},
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			if (!response.ok) {
				this.log.warn("otel exporter: collector rejected batch — telemetry dropped", {
					status: response.status,
					signal,
				});
			}
		} catch (error) {
			this.log.warn("otel exporter: request failed — telemetry dropped", {
				signal,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			clearTimeout(timer);
		}
	}
}

/** Build an exporter for an enabled config, or undefined when dormant. */
export function createOtelExporter(
	config: ResolvedOtelConfig,
	options: OtelExporterOptions = {},
): OtelExporter | undefined {
	if (!config.enabled) return undefined;
	return new OtelExporter(config, options);
}
