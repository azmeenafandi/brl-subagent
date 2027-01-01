import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BRL_OTEL_FILE_ENV_KEY,
	createOtelExporter,
	headerNames,
	OTEL_ENDPOINT_ENV_KEY,
	OTEL_HEADERS_ENV_KEY,
	OTEL_METRICS_ENDPOINT_ENV_KEY,
	OTEL_SERVICE_NAME_ENV_KEY,
	OTEL_TRACES_ENDPOINT_ENV_KEY,
	parseOtlpHeaders,
	resolveOtelConfig,
	serializeMetricsRequest,
	serializeSpansRequest,
	stripSensitiveOtelEnv,
	type OtelMetricPoint,
	type OtelSpanData,
} from "../otel-exporter";
import type { Logger } from "../logging";

const dirs: string[] = [];
function tempDir(prefix = "brl-otel-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SPAN: OtelSpanData = {
	traceId: "0123456789abcdef0123456789abcdef",
	spanId: "0123456789abcdef",
	parentSpanId: "fedcba9876543210",
	traceFlags: "01",
	tracestate: "vendor=value",
	name: "subagent.run",
	kind: "internal",
	startTimeMs: 1700000000000,
	endTimeMs: 1700000001500,
	attributes: {
		"gen_ai.request.model": "claude-sonnet-4",
		"gen_ai.usage.input_tokens": 12,
		"brl.budget.breached": true,
		"brl.dlp.matches": ["github-pat"],
	},
	status: { code: "ERROR", message: "budget_exceeded" },
};

const METRIC: OtelMetricPoint = {
	name: "gen_ai.client.token.usage",
	unit: "{token}",
	kind: "sum_int",
	value: 12,
	monotonic: true,
	attributes: {
		"gen_ai.provider.name": "anthropic",
		"gen_ai.request.model": "claude-sonnet-4",
		"gen_ai.token.type": "input",
	},
	startTimeMs: 1700000000000,
	timeMs: 1700000000000,
};

describe("OTel config resolution", () => {
	it("is strictly dormant when no endpoint, file sink, or host telemetry exists", () => {
		const config = resolveOtelConfig({ env: {} });
		expect(config.enabled).toBe(false);
		expect(createOtelExporter(config)).toBeUndefined();
	});

	it("derives /v1/traces and /v1/metrics from the base endpoint and parses headers", () => {
		const config = resolveOtelConfig({
			env: {
				[OTEL_ENDPOINT_ENV_KEY]: "http://127.0.0.1:4318/",
				[OTEL_HEADERS_ENV_KEY]: "authorization=Bearer%20secret,x-api-key=abc",
				[OTEL_SERVICE_NAME_ENV_KEY]: "custom-service",
			},
		});
		expect(config.enabled).toBe(true);
		expect(config.tracesEndpoint).toBe("http://127.0.0.1:4318/v1/traces");
		expect(config.metricsEndpoint).toBe("http://127.0.0.1:4318/v1/metrics");
		expect(config.headers).toEqual({ authorization: "Bearer secret", "x-api-key": "abc" });
		expect(parseOtlpHeaders("a=1,b=2")).toEqual({ a: "1", b: "2" });
		expect(headerNames(config.headers)).toEqual(["authorization", "x-api-key"]);
	});

	it("lets env vars override host telemetry policy field-by-field", () => {
		const host = {
			endpoint: "http://host:4318",
			tracesEndpoint: "http://host:4318/custom/traces",
			serviceName: "host-service",
			headers: { authorization: "Bearer host-secret" },
		};
		const hostOnly = resolveOtelConfig({ env: {}, telemetry: host });
		expect(hostOnly.tracesEndpoint).toBe("http://host:4318/custom/traces");
		expect(hostOnly.metricsEndpoint).toBe("http://host:4318/v1/metrics");
		expect(hostOnly.headers).toEqual({ authorization: "Bearer host-secret" });
		expect(hostOnly.serviceName).toBe("host-service");

		const overridden = resolveOtelConfig({
			env: {
				[OTEL_TRACES_ENDPOINT_ENV_KEY]: "http://env:4318/traces",
				[OTEL_METRICS_ENDPOINT_ENV_KEY]: "http://env:4318/metrics",
				[OTEL_SERVICE_NAME_ENV_KEY]: "env-service",
				[OTEL_HEADERS_ENV_KEY]: "authorization=Bearer%20env-secret",
			},
			telemetry: host,
		});
		expect(overridden.tracesEndpoint).toBe("http://env:4318/traces");
		expect(overridden.metricsEndpoint).toBe("http://env:4318/metrics");
		expect(overridden.serviceName).toBe("env-service");
		expect(overridden.headers).toEqual({ authorization: "Bearer env-secret" });
	});

	it("strips OTEL headers and BRL_OTEL_FILE from child bash environments", () => {
		const env: Record<string, string | undefined> = {
			[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
			[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
			PATH: "/usr/bin",
		};
		stripSensitiveOtelEnv(env);
		expect(env[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();
		expect(env[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(env.PATH).toBe("/usr/bin");
	});
});

describe("OTLP JSON wire format", () => {
	it("serializes ExportTraceServiceRequest with resource, scope, attributes, status", () => {
		const request = serializeSpansRequest([SPAN], "svc") as {
			resourceSpans: Array<{
				resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
				scopeSpans: Array<{ spans: Array<Record<string, unknown>> }>;
			}>;
		};
		const rs = request.resourceSpans[0];
		expect(rs.resource.attributes.find((a) => a.key === "service.name")?.value.stringValue).toBe("svc");
		const span = rs.scopeSpans[0].spans[0];
		expect(span.traceId).toBe(SPAN.traceId);
		expect(span.spanId).toBe(SPAN.spanId);
		expect(span.parentSpanId).toBe(SPAN.parentSpanId);
		expect(span.traceState).toBe("vendor=value");
		expect(span.name).toBe("subagent.run");
		expect(span.kind).toBe(1);
		expect(span.startTimeUnixNano).toBe("1700000000000000000");
		expect(span.endTimeUnixNano).toBe("1700000001500000000");
		expect(span.status).toEqual({ code: 2, message: "budget_exceeded" });
		const attrs = span.attributes as Array<{ key: string; value: Record<string, unknown> }>;
		expect(attrs.find((a) => a.key === "gen_ai.usage.input_tokens")?.value).toEqual({ intValue: "12" });
		expect(attrs.find((a) => a.key === "brl.budget.breached")?.value).toEqual({ boolValue: true });
		expect(attrs.find((a) => a.key === "brl.dlp.matches")?.value).toEqual({
			arrayValue: { values: [{ stringValue: "github-pat" }] },
		});
	});

	it("serializes ExportMetricsServiceRequest sums and histograms with matching attributes", () => {
		const histogram: OtelMetricPoint = {
			name: "gen_ai.client.operation.duration",
			unit: "s",
			kind: "histogram",
			value: 0.25,
			attributes: { "gen_ai.request.model": "claude-sonnet-4", "brl.subagent.status": "completed" },
			startTimeMs: 1700000000000,
			timeMs: 1700000000250,
		};
		const request = serializeMetricsRequest([METRIC, histogram], "svc") as {
			resourceMetrics: Array<{
				resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
				scopeMetrics: Array<{ metrics: Array<Record<string, unknown>> }>;
			}>;
		};
		const rm = request.resourceMetrics[0];
		expect(rm.resource.attributes.find((a) => a.key === "service.name")?.value.stringValue).toBe("svc");
		const metrics = rm.scopeMetrics[0].metrics;
		const token = metrics.find((m) => m.name === "gen_ai.client.token.usage") as {
			sum: { dataPoints: Array<Record<string, unknown>>; aggregationTemporality: number; isMonotonic: boolean };
		};
		expect(token.sum.isMonotonic).toBe(true);
		expect(token.sum.aggregationTemporality).toBe(2);
		expect(token.sum.dataPoints[0].asInt).toBe("12");
		const duration = metrics.find((m) => m.name === "gen_ai.client.operation.duration") as {
			histogram: { dataPoints: Array<Record<string, unknown>> };
		};
		expect(duration.histogram.dataPoints[0].count).toBe("1");
		expect(duration.histogram.dataPoints[0].sum).toBe(0.25);
	});
});

function baseConfig(filePath: string) {
	return resolveOtelConfig({ env: { [BRL_OTEL_FILE_ENV_KEY]: filePath, [OTEL_SERVICE_NAME_ENV_KEY]: "svc" } });
}

describe("file sink and delivery semantics", () => {
	it("writes pure OTLP JSONL at 0o600 and flushes bounded", async () => {
		const dir = tempDir();
		const file = join(dir, "otel.jsonl");
		const exporter = createOtelExporter(baseConfig(file))!;
		exporter.enqueueSpan(SPAN);
		exporter.enqueueMetric(METRIC);
		await exporter.flush(1000);
		const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toHaveProperty("resourceSpans");
		expect(lines[1]).toHaveProperty("resourceMetrics");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("refuses a symlink target with O_NOFOLLOW and fails soft", async () => {
		const dir = tempDir();
		const target = join(dir, "target.jsonl");
		const link = join(dir, "otel.jsonl");
		writeFileSync(target, "", "utf8");
		chmodSync(target, 0o600);
		symlinkSync(target, link);
		const warnings: string[] = [];
		const log: Logger = {
			debug: () => {},
			info: () => {},
			warn: (msg) => warnings.push(msg),
			error: () => {},
		};
		const exporter = createOtelExporter(baseConfig(link), { log })!;
		exporter.enqueueSpan(SPAN);
		await expect(exporter.flush(1000)).resolves.toBeUndefined();
		expect(readFileSync(target, "utf8")).toBe("");
		expect(warnings.some((w) => w.includes("file sink"))).toBe(true);
	});

	it("drops oldest entries on bounded queue overflow with a rate-limited warning", async () => {
		const dir = tempDir();
		const file = join(dir, "otel.jsonl");
		let now = 1000;
		const warnings: Array<{ msg: string; data?: unknown }> = [];
		const log: Logger = {
			debug: () => {},
			info: () => {},
			warn: (msg, data) => warnings.push({ msg, data }),
			error: () => {},
		};
		const exporter = createOtelExporter(baseConfig(file), {
			log,
			maxQueueSize: 2,
			warnIntervalMs: 1000,
			flushIntervalMs: 60_000,
			now: () => now,
		})!;
		exporter.enqueueSpan({ ...SPAN, name: "s1" });
		exporter.enqueueSpan({ ...SPAN, name: "s2" });
		exporter.enqueueSpan({ ...SPAN, name: "s3" });
		expect(exporter.stats()).toEqual({ queued: 2, dropped: 1 });
		expect(warnings.filter((w) => w.msg.includes("overflow"))).toHaveLength(1);
		now += 100;
		exporter.enqueueSpan({ ...SPAN, name: "s4" });
		expect(exporter.stats()).toEqual({ queued: 2, dropped: 2 });
		expect(warnings.filter((w) => w.msg.includes("overflow"))).toHaveLength(1);
		now += 2000;
		exporter.enqueueSpan({ ...SPAN, name: "s5" });
		expect(warnings.filter((w) => w.msg.includes("overflow"))).toHaveLength(2);
		await exporter.flush(1000);
		const names = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.flatMap((line) => JSON.parse(line).resourceSpans[0].scopeSpans[0].spans.map((s: { name: string }) => s.name));
		expect(names).toEqual(["s4", "s5"]);
	});

	it("sends OTLP/HTTP JSON with headers and never logs header values", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const logs: string[] = [];
		const log: Logger = {
			debug: () => {},
			info: () => {},
			warn: (msg, data) => logs.push(`${msg} ${JSON.stringify(data ?? {})}`),
			error: () => {},
		};
		const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response("", { status: 500 });
		});
		const config = resolveOtelConfig({
			env: {
				[OTEL_ENDPOINT_ENV_KEY]: "http://127.0.0.1:4318",
				[OTEL_HEADERS_ENV_KEY]: "authorization=Bearer%20super-secret-token",
			},
		});
		const exporter = createOtelExporter(config, { log, fetch: fetchImpl as typeof fetch })!;
		exporter.enqueueSpan(SPAN);
		exporter.enqueueMetric(METRIC);
		await exporter.flush(1000);
		expect(calls.map((c) => c.url).sort()).toEqual([
			"http://127.0.0.1:4318/v1/metrics",
			"http://127.0.0.1:4318/v1/traces",
		]);
		for (const call of calls) {
			expect((call.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
			expect((call.init.headers as Record<string, string>).authorization).toBe("Bearer super-secret-token");
			const body = JSON.parse(String(call.init.body));
			expect(body === undefined).toBe(false);
		}
		expect(logs.join("\n")).not.toContain("super-secret-token");
	});

	it("collector down/timeout never blocks flush or throws", async () => {
		const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
		let aborted = false;
		const hangingFetch = vi.fn((_url: string, init: RequestInit) => {
			return new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				});
			});
		});
		const config = resolveOtelConfig({ env: { [OTEL_ENDPOINT_ENV_KEY]: "http://127.0.0.1:9" } });
		const exporter = createOtelExporter(config, {
			log,
			fetch: hangingFetch as unknown as typeof fetch,
			requestTimeoutMs: 40,
			flushIntervalMs: 60_000,
		})!;
		exporter.enqueueSpan(SPAN);
		const start = Date.now();
		await expect(exporter.flush(120)).resolves.toBeUndefined();
		expect(Date.now() - start).toBeLessThan(1000);
		expect(aborted).toBe(true);

		const rejectingFetch = vi.fn(async () => {
			throw new Error("ECONNREFUSED");
		});
		const exporter2 = createOtelExporter(config, {
			log,
			fetch: rejectingFetch as unknown as typeof fetch,
			requestTimeoutMs: 40,
		})!;
		exporter2.enqueueSpan(SPAN);
		await expect(exporter2.flush(120)).resolves.toBeUndefined();
	});

	it("is dormant: no timers, no network, no files when unconfigured", async () => {
		const dir = tempDir("brl-otel-dormant-");
		const file = join(dir, "should-not-exist.jsonl");
		const config = resolveOtelConfig({ env: { [BRL_OTEL_FILE_ENV_KEY]: "" } });
		expect(config.enabled).toBe(false);
		expect(existsSync(file)).toBe(false);
		expect(createOtelExporter(config)).toBeUndefined();
	});
});
