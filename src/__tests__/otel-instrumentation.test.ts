import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging";
import {
	BRL_OTEL_FILE_ENV_KEY,
	OTEL_HEADERS_ENV_KEY,
} from "../otel-exporter";
import { flushOtel, resetOtelForTests, startSpan } from "../otel";
import { createRunTelemetry } from "../otel-instrumentation";
import { formatTraceparent } from "../otel-context";

const dirs: string[] = [];
function makeFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "brl-otel-instr-"));
	dirs.push(dir);
	return join(dir, "otel.jsonl");
}

const envBackup = { ...process.env };
beforeEach(() => {
	resetOtelForTests();
	for (const key of [
		BRL_OTEL_FILE_ENV_KEY,
		OTEL_HEADERS_ENV_KEY,
		"OTEL_EXPORTER_OTLP_ENDPOINT",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
		"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
		"OTEL_SERVICE_NAME",
		"OTEL_GENAI_CAPTURE_CONTENT",
		"BRL_OTEL_CAPTURE_CONTENT",
		"TRACEPARENT",
		"TRACESTATE",
	]) {
		delete process.env[key];
	}
});
afterEach(async () => {
	await flushOtel(50);
	resetOtelForTests();
	process.env = { ...envBackup };
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface ParsedSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	attributes: Record<string, unknown>;
	status: { code: number; message?: string };
}

function attrMap(attributes: Array<{ key: string; value: Record<string, unknown> }>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const { key, value } of attributes) {
		if ("stringValue" in value) out[key] = value.stringValue;
		else if ("intValue" in value) out[key] = Number(value.intValue);
		else if ("doubleValue" in value) out[key] = value.doubleValue;
		else if ("boolValue" in value) out[key] = value.boolValue;
		else if ("arrayValue" in value) {
			const values = (value.arrayValue as { values: Array<Record<string, unknown>> }).values;
			out[key] = values.map((v) =>
				"stringValue" in v ? v.stringValue : "intValue" in v ? Number(v.intValue) : v,
			);
		}
	}
	return out;
}

function readOtlp(file: string): { spans: ParsedSpan[]; metrics: Array<Record<string, unknown>> } {
	const spans: ParsedSpan[] = [];
	const metrics: Array<Record<string, unknown>> = [];
	for (const line of readFileSync(file, "utf8").trim().split("\n").filter(Boolean)) {
		const parsed = JSON.parse(line);
		if (parsed.resourceSpans) {
			for (const span of parsed.resourceSpans[0].scopeSpans[0].spans) {
				spans.push({ ...span, attributes: attrMap(span.attributes) });
			}
		}
		if (parsed.resourceMetrics) {
			for (const metric of parsed.resourceMetrics[0].scopeMetrics[0].metrics) {
				const points = metric.sum?.dataPoints ?? metric.histogram?.dataPoints ?? [];
				for (const dp of points) {
					metrics.push({
						name: metric.name,
						unit: metric.unit,
						attributes: attrMap(dp.attributes ?? []),
						value: dp.asInt !== undefined ? Number(dp.asInt) : dp.asDouble ?? dp.sum,
					});
				}
			}
		}
	}
	return { spans, metrics };
}

function noopLog(): Logger {
	return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

describe("subagent telemetry spans and metrics", () => {
	it("emits the full hierarchy, metadata attributes, and metrics; default is metadata-only", async () => {
		const file = makeFile();
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		const root = startSpan("conductor.dispatch", {
			attributes: { "brl.dispatch.tool": "delegate_task" },
		});
		const tracker = createRunTelemetry({
			runId: "run-1",
			mode: "foreground",
			sandbox: "os",
			model: "anthropic/claude-sonnet-4",
			parentContext: root.context,
			task: "TOP_SECRET_TASK_TEXT",
			startTimeMs: 1000,
		});
		expect(tracker.spanContext).toBeDefined();
		tracker.onToolExecutionStart({
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: "echo TOOL_ARG_SECRET" },
		});
		tracker.onPolicyEvent({
			kind: "tool_call_deny",
			toolCallId: "call-1",
			toolName: "bash",
			policyDecision: "deny",
		});
		tracker.onPolicyEvent({
			kind: "dlp",
			toolCallId: "call-1",
			toolName: "bash",
			dlpAction: "redact",
			dlpMatches: ["github-pat"],
		});
		tracker.onToolExecutionEnd({
			toolCallId: "call-1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "TOOL_RESULT_SECRET" }], details: { exitCode: 2 } },
			isError: true,
			durationMs: 25,
		});
		tracker.onMessageEnd({
			role: "assistant",
			model: "claude-sonnet-4",
			stopReason: "stop",
			usage: { input: 10, output: 20, cost: { total: 0.003 } },
			content: [{ type: "text", text: "ASSISTANT_SECRET_TEXT" }],
		});
		tracker.finish({
			errorCategory: "budget_exceeded",
			stopReason: "stop",
			usage: { input: 10, output: 20, cost: 0.003 },
			model: "anthropic/claude-sonnet-4",
		});
		root.end();
		await flushOtel(1000);
		const raw = readFileSync(file, "utf8");
		expect(raw).not.toContain("TOP_SECRET_TASK_TEXT");
		expect(raw).not.toContain("TOOL_ARG_SECRET");
		expect(raw).not.toContain("TOOL_RESULT_SECRET");
		expect(raw).not.toContain("ASSISTANT_SECRET_TEXT");

		const { spans, metrics } = readOtlp(file);
		const conductor = spans.find((s) => s.name === "conductor.dispatch")!;
		const run = spans.find((s) => s.name === "subagent.run")!;
		const tool = spans.find((s) => s.name === "gen_ai.tool.call")!;
		const turn = spans.find((s) => s.name === "gen_ai.turn")!;
		expect(new Set([conductor.traceId, run.traceId, tool.traceId, turn.traceId]).size).toBe(1);
		expect(run.parentSpanId).toBe(conductor.spanId);
		expect(tool.parentSpanId).toBe(run.spanId);
		expect(turn.parentSpanId).toBe(run.spanId);

		expect(run.attributes).toMatchObject({
			"gen_ai.system": "anthropic",
			"gen_ai.provider.name": "anthropic",
			"gen_ai.request.model": "claude-sonnet-4",
			"gen_ai.usage.input_tokens": 10,
			"gen_ai.usage.output_tokens": 20,
			"gen_ai.response.finish_reasons": ["stop"],
			"brl.subagent.run_id": "run-1",
			"brl.subagent.mode": "foreground",
			"brl.subagent.sandbox": "os",
			"brl.subagent.cost_usd": 0.003,
			"brl.subagent.error_category": "budget_exceeded",
			"brl.budget.breached": true,
			"brl.policy.deny_count": 1,
			"brl.dlp.match_count": 1,
		});
		expect(run.attributes["gen_ai.content.prompt"]).toBeUndefined();
		expect(tool.attributes).toMatchObject({
			"gen_ai.tool.name": "bash",
			"gen_ai.tool.call.id": "call-1",
			"brl.tool.exit_code": 2,
			"brl.policy.decision": "deny",
			"brl.dlp.action": "redact",
			"brl.dlp.matches": ["github-pat"],
		});
		expect(tool.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
		expect(tool.attributes["gen_ai.tool.call.result"]).toBeUndefined();
		expect(turn.attributes).toMatchObject({
			"gen_ai.usage.input_tokens": 10,
			"gen_ai.usage.output_tokens": 20,
			"gen_ai.response.finish_reasons": ["stop"],
		});
		expect(turn.attributes["gen_ai.content.completion"]).toBeUndefined();

		expect(metrics.map((m) => m.name).sort()).toEqual([
			"brl.subagent.cost.usd",
			"gen_ai.client.operation.duration",
			"gen_ai.client.token.usage",
			"gen_ai.client.token.usage",
		]);
		for (const metric of metrics) {
			expect(metric.attributes).toMatchObject({
				"gen_ai.provider.name": "anthropic",
				"gen_ai.request.model": "claude-sonnet-4",
				"brl.subagent.status": "budget_exceeded",
			});
		}
		const tokenMetrics = metrics.filter((m) => m.name === "gen_ai.client.token.usage");
		expect(tokenMetrics.map((m) => m.attributes["gen_ai.token.type"]).sort()).toEqual(["input", "output"]);
	});

	it("applies DLP redact/block/audit to opted-in captured content", async () => {
		const secret = "ghp_" + "a".repeat(36);
		for (const mode of ["redact", "block", "audit"] as const) {
			const file = makeFile();
			process.env[BRL_OTEL_FILE_ENV_KEY] = file;
			process.env.OTEL_GENAI_CAPTURE_CONTENT = "true";
			const tracker = createRunTelemetry({
				runId: `run-${mode}`,
				mode: "foreground",
				model: "test/model",
				dlp: { mode, builtin: true, customPatterns: [], allowlistPatterns: [] },
				task: `task ${secret}`,
			});
			tracker.onToolExecutionStart({
				toolCallId: "c1",
				toolName: "bash",
				args: { command: `echo ${secret}` },
			});
			tracker.onToolExecutionEnd({
				toolCallId: "c1",
				toolName: "bash",
				result: { content: [{ type: "text", text: secret }] },
				isError: false,
				durationMs: 10,
			});
			tracker.onMessageEnd({
				role: "assistant",
				stopReason: "stop",
				usage: { input: 1, output: 2, cost: { total: 0 } },
				content: [{ type: "text", text: `reply ${secret}` }],
			});
			tracker.finish({ usage: { input: 1, output: 2, cost: 0 } });
			await flushOtel(1000);
			const raw = readFileSync(file, "utf8");
			const { spans } = readOtlp(file);
			const run = spans.find((s) => s.name === "subagent.run")!;
			const tool = spans.find((s) => s.name === "gen_ai.tool.call")!;
			const turn = spans.find((s) => s.name === "gen_ai.turn")!;
			if (mode === "redact") {
				expect(raw).not.toContain(secret);
				expect(run.attributes["gen_ai.content.prompt"]).toContain("[REDACTED:github-pat]");
				expect(String(tool.attributes["gen_ai.tool.call.arguments"])).toContain("[REDACTED:github-pat]");
				expect(String(tool.attributes["gen_ai.tool.call.result"])).toContain("[REDACTED:github-pat]");
				expect(String(turn.attributes["gen_ai.content.completion"])).toContain("[REDACTED:github-pat]");
				expect(tool.attributes["brl.dlp.action"]).toBe("redact");
				expect(tool.attributes["brl.dlp.matches"]).toEqual(["github-pat"]);
			} else if (mode === "block") {
				expect(raw).not.toContain(secret);
				expect(run.attributes["gen_ai.content.prompt"]).toBe("[BLOCKED_BY_DLP]");
				expect(tool.attributes["gen_ai.tool.call.arguments"]).toBe("[BLOCKED_BY_DLP]");
				expect(tool.attributes["gen_ai.tool.call.result"]).toBe("[BLOCKED_BY_DLP]");
				expect(turn.attributes["gen_ai.content.completion"]).toBe("[BLOCKED_BY_DLP]");
				expect(tool.attributes["brl.dlp.action"]).toBe("block");
				expect(tool.attributes["brl.dlp.matches"]).toEqual(["github-pat"]);
				expect(tool.status.code).toBe(2);
			} else {
				// audit mode emits rule IDs without mutating the opted-in text.
				expect(run.attributes["gen_ai.content.prompt"]).toBe(`task ${secret}`);
				expect(tool.attributes["brl.dlp.action"]).toBe("audit");
				expect(tool.attributes["brl.dlp.matches"]).toEqual(["github-pat"]);
				expect(JSON.stringify(tool.attributes["brl.dlp.matches"])).not.toContain(secret);
			}
			await flushOtel(50);
			resetOtelForTests();
		}
	});

	it("isolates concurrent trackers with distinct trace contexts", async () => {
		const file = makeFile();
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		const parentA = { traceId: "a".repeat(32), spanId: "a".repeat(16), traceFlags: "01" };
		const parentB = { traceId: "b".repeat(32), spanId: "b".repeat(16), traceFlags: "01" };
		const a = createRunTelemetry({ runId: "run-a", mode: "background", model: "p/m", parentContext: parentA });
		const b = createRunTelemetry({ runId: "run-b", mode: "background", model: "p/m", parentContext: parentB });
		a.onToolExecutionStart({ toolCallId: "a-tool", toolName: "read", args: {} });
		b.onToolExecutionStart({ toolCallId: "b-tool", toolName: "read", args: {} });
		a.onMessageEnd({ role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 }, content: [] });
		b.onMessageEnd({ role: "assistant", stopReason: "stop", usage: { input: 2, output: 2 }, content: [] });
		a.onToolExecutionEnd({ toolCallId: "a-tool", toolName: "read", result: {}, isError: false });
		b.onToolExecutionEnd({ toolCallId: "b-tool", toolName: "read", result: {}, isError: false });
		a.finish({ usage: { input: 1, output: 1, cost: 0.1 } });
		b.finish({ usage: { input: 2, output: 2, cost: 0.2 } });
		await flushOtel(1000);
		expect(process.env.TRACEPARENT).toBeUndefined();
		const { spans } = readOtlp(file);
		const runA = spans.find((s) => s.name === "subagent.run" && s.traceId === parentA.traceId)!;
		const runB = spans.find((s) => s.name === "subagent.run" && s.traceId === parentB.traceId)!;
		expect(runA.parentSpanId).toBe(parentA.spanId);
		expect(runB.parentSpanId).toBe(parentB.spanId);
		expect(runA.spanId).not.toBe(runB.spanId);
		for (const span of spans) {
			if (span === runA || span === runB) continue;
			if (span.traceId === parentA.traceId) expect(span.parentSpanId).toBe(runA.spanId);
			if (span.traceId === parentB.traceId) expect(span.parentSpanId).toBe(runB.spanId);
			if (span.name === "gen_ai.tool.call") {
				const id = span.attributes["gen_ai.tool.call.id"];
				if (id === "a-tool") expect(span.traceId).toBe(parentA.traceId);
				if (id === "b-tool") expect(span.traceId).toBe(parentB.traceId);
			}
		}
	});
	it("is completely dormant with no endpoint/file/policy: zero timers, fetch calls, or files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "brl-otel-dormant-"));
		dirs.push(dir);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
		const timerSpy = vi.spyOn(globalThis, "setTimeout");
		try {
			const tracker = createRunTelemetry({ runId: "dormant", mode: "foreground", model: "p/m" });
			expect(tracker.spanContext).toBeUndefined();
			tracker.onToolExecutionStart({ toolCallId: "c1", toolName: "bash", args: { command: "echo hi" } });
			tracker.onToolExecutionEnd({ toolCallId: "c1", toolName: "bash", result: { content: [] }, isError: false });
			tracker.onMessageEnd({
				role: "assistant",
				stopReason: "stop",
				usage: { input: 1, output: 1 },
				content: [{ type: "text", text: "hi" }],
			});
			tracker.finish({ usage: { input: 1, output: 1, cost: 0 } });
			await flushOtel(50);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(timerSpy).not.toHaveBeenCalled();
			expect(readdirSync(dir)).toEqual([]);
		} finally {
			fetchSpy.mockRestore();
			timerSpy.mockRestore();
		}
	});

});
