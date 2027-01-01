import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import type { Logger } from "../logging";
import {
	BRL_OTEL_FILE_ENV_KEY,
	OTEL_HEADERS_ENV_KEY,
	OTEL_SERVICE_NAME_ENV_KEY,
} from "../otel-exporter";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import { runSubagent } from "../runner";
import { flushOtel, resetOtelForTests, startSpan } from "../otel";
import { formatTraceparent, parseIncomingTraceContext } from "../otel-context";
import { getSafeEnv } from "../sanitize";

const env = createTempEnv("brl-otel-fg", { withCwd: false });
const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const files: string[] = [];

function signalProc() {
	const closeCbs: Array<(code: number | null, signal: string | null) => void> = [];
	const dataCbs: Array<(d: Buffer) => void> = [];
	let closed = false;
	const proc = {
		pid: 4242,
		stdout: {
			on: vi.fn((event: string, cb: (d: Buffer) => void) => {
				if (event === "data") dataCbs.push(cb);
				return proc;
			}),
		},
		stderr: { on: vi.fn(() => proc) },
		on: vi.fn((event: string, cb: (code?: number | null, signal?: string | null) => void) => {
			if (event === "close") closeCbs.push(cb as (code: number | null, signal: string | null) => void);
			return proc;
		}),
		kill: vi.fn((sig: string) => {
			if (!closed) {
				closed = true;
				for (const cb of closeCbs) cb(null, sig);
			}
		}),
		emitStdout(line: string) {
			for (const cb of dataCbs) cb(Buffer.from(line));
		},
		emitClose(code: number | null, signal: string | null = null) {
			if (closed) return;
			closed = true;
			for (const cb of closeCbs) cb(code, signal);
		},
	};
	return proc;
}

interface ParsedSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	attributes: Array<{ key: string; value: Record<string, unknown> }>;
}

function spansFrom(file: string): ParsedSpan[] {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => JSON.parse(line).resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []);
}

beforeEach(() => {
	env.setUp();
	mocks.spawn.mockReset();
	resetOtelForTests();
	delete process.env[OTEL_HEADERS_ENV_KEY];
	delete process.env[OTEL_SERVICE_NAME_ENV_KEY];
	delete process.env.TRACEPARENT;
	delete process.env.TRACESTATE;
});

afterEach(async () => {
	await flushOtel(50);
	resetOtelForTests();
	delete process.env[BRL_OTEL_FILE_ENV_KEY];
	delete process.env[OTEL_HEADERS_ENV_KEY];
	delete process.env[OTEL_SERVICE_NAME_ENV_KEY];
	delete process.env.TRACEPARENT;
	delete process.env.TRACESTATE;
	for (const dir of files.splice(0)) {
		try { rmSync(dir, { recursive: true, force: true }); } catch {}
	}
});

afterAll(async () => {
	await env.tearDown();
});

describe("foreground runner OTel wiring", () => {
	it("emits conductor → subagent.run → turn/tool spans and propagates a child traceparent via envOverrides only", async () => {
		const dir = mkdtempSync(join(tmpdir(), "brl-otel-fg-file-"));
		files.push(dir);
		const file = join(dir, "otel.jsonl");
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		process.env[OTEL_HEADERS_ENV_KEY] = "authorization=Bearer MUST_NOT_FORWARD";
		process.env[OTEL_SERVICE_NAME_ENV_KEY] = "svc-fg";
		process.env.TRACEPARENT = `00-${"f".repeat(32)}-${"e".repeat(16)}-01`;

		// getSafeEnv itself never widens with OTel propagation/secret keys.
		const safe = getSafeEnv();
		expect(safe[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();
		expect(safe[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(safe.TRACEPARENT).toBeUndefined();

		const root = startSpan("conductor.dispatch", { attributes: { "brl.dispatch.tool": "delegate_task" } });
		expect(root.context?.traceId).toBe("f".repeat(32));

		const proc = signalProc();
		mocks.spawn.mockReturnValue(proc as never);
		const runId = "otel-fg-run";
		const promise = runSubagent(
			"/tmp",
			"",
			{ provider: "test", id: "model" },
			"medium",
			"task",
			undefined,
			undefined,
			undefined,
			undefined,
			() => "final",
			log,
			undefined,
			undefined,
			undefined,
			undefined,
			runId,
			undefined,
			undefined,
			undefined,
			undefined,
			root.context,
		);
		proc.emitStdout(
			JSON.stringify({
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "bash",
				args: { command: "echo hi" },
			}) + "\n",
		);
		proc.emitStdout(
			JSON.stringify({
				type: "tool_execution_end",
				toolCallId: "call-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "hi" }], details: { exitCode: 0 } },
				isError: false,
				durationMs: 5,
			}) + "\n",
		);
		proc.emitStdout(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					model: "model",
					stopReason: "stop",
					usage: { input: 3, output: 4, cost: { total: 0.001 } },
					content: [{ type: "text", text: "done" }],
				},
			}) + "\n",
		);
		proc.emitClose(0, null);
		await promise;
		root.end();
		await flushOtel(1000);

		const spawnOptions = mocks.spawn.mock.calls[0][2] as { env: Record<string, string> };
		const childEnv = spawnOptions.env;
		const spans = spansFrom(file);
		const conductor = spans.find((s) => s.name === "conductor.dispatch")!;
		const run = spans.find((s) => s.name === "subagent.run")!;
		const tool = spans.find((s) => s.name === "gen_ai.tool.call")!;
		const turn = spans.find((s) => s.name === "gen_ai.turn")!;
		expect(run.parentSpanId).toBe(conductor.spanId);
		expect(tool.parentSpanId).toBe(run.spanId);
		expect(turn.parentSpanId).toBe(run.spanId);
		expect(new Set([conductor.traceId, run.traceId, tool.traceId, turn.traceId]).size).toBe(1);

		// Child env carries the child span's traceparent, plus non-secret export
		// targets only — never the headers secret.
		expect(childEnv.TRACEPARENT).toBe(formatTraceparent({ ...run, traceFlags: "01" }));
		expect(childEnv.TRACEPARENT).toBe(`00-${run.traceId}-${run.spanId}-01`);
		expect(childEnv[BRL_OTEL_FILE_ENV_KEY]).toBe(file);
		expect(childEnv[OTEL_SERVICE_NAME_ENV_KEY]).toBe("svc-fg");
		expect(childEnv[OTEL_HEADERS_ENV_KEY]).toBeUndefined();

		// A recursive grandchild parsing the child env links to the SAME trace.
		const grandchildParent = parseIncomingTraceContext(childEnv as NodeJS.ProcessEnv);
		expect(grandchildParent?.traceId).toBe(run.traceId);
		expect(grandchildParent?.spanId).toBe(run.spanId);
	});
});
