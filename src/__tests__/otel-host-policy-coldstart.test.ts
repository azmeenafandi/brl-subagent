// Purpose: Issue #745 regression — host-policy-only telemetry must enable the OTel runtime before the first conductor.dispatch root span.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import type { Logger } from "../logging";
import { BRL_OTEL_FILE_ENV_KEY } from "../otel-exporter";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import { createDelegateHandler, type DelegateHandlerDeps } from "../delegate-handler";
import { SessionState } from "../state";
import { flushOtel, isOtelEnabled, resetOtelForTests, startRootSpan } from "../otel";
import { primeHostTelemetryPolicy } from "../prelude";

const env = createTempEnv("brl-otel-host-coldstart", { withCwd: true });
const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function fakeSuccessProc() {
	const closeCbs: Array<(code: number | null, signal: string | null) => void> = [];
	const dataCbs: Array<(d: Buffer) => void> = [];
	let closed = false;
	const proc = {
		pid: 4343,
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
	};
	// Let the runner attach its stdout/close listeners before the child settles.
	queueMicrotask(() => {
		const line =
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					model: "model",
					stopReason: "stop",
					usage: { input: 3, output: 4, cost: { total: 0.001 } },
					content: [{ type: "text", text: "done" }],
				},
			}) + "\n";
		for (const cb of dataCbs) cb(Buffer.from(line));
		if (!closed) {
			closed = true;
			for (const cb of closeCbs) cb(0, null);
		}
	});
	return proc;
}

function writeHostTelemetryPolicy(agentDir: string, endpoint: string): void {
	const dir = join(agentDir, "brl-subagent");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(dir, "policy.json"),
		JSON.stringify({
			version: 2,
			telemetry: { endpoint, serviceName: "host-policy-svc" },
		}),
		{ mode: 0o600 },
	);
}

beforeEach(() => {
	env.setUp();
	resetOtelForTests();
	mocks.spawn.mockReset();
	mocks.spawn.mockImplementation(() => fakeSuccessProc() as never);
	for (const key of [
		BRL_OTEL_FILE_ENV_KEY,
		"OTEL_EXPORTER_OTLP_ENDPOINT",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
		"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
		"OTEL_EXPORTER_OTLP_HEADERS",
		"OTEL_SERVICE_NAME",
		"TRACEPARENT",
		"TRACESTATE",
	]) {
		delete process.env[key];
	}
	const agentDir = join(env.baseDir, "agent");
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
	await flushOtel(50);
	resetOtelForTests();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	delete process.env[BRL_OTEL_FILE_ENV_KEY];
	vi.restoreAllMocks();
});

afterAll(async () => {
	await env.tearDown();
});

describe("host-policy cold-start dispatch (#745)", () => {
	it("emits conductor.dispatch as root with subagent.run parented on the first host-policy-only dispatch", async () => {
		const agentDir = join(env.baseDir, "agent");
		writeHostTelemetryPolicy(agentDir, "http://127.0.0.1:4318");

		const requests: Array<Record<string, unknown>> = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			if (typeof init?.body === "string") requests.push(JSON.parse(init.body) as Record<string, unknown>);
			return { ok: true, status: 200 } as Response;
		});

		const pi = {
			sendMessage: () => {},
			appendEntry: () => {},
			persistState: () => {},
		} as unknown as ExtensionAPI;
		const state = new SessionState(log as never);
		state.config.defaultModel = "test/test-model";
		const deps = {
			runChainMode: async () => ({ content: [], details: undefined }),
			runParallelMode: async () => ({ content: [], details: undefined }),
			runGraphMode: async () => ({ content: [], details: undefined }),
			runBackgroundFanOut: async () => ({ content: [], details: undefined }),
			spawnBackgroundRun: async () => ({ content: [], details: undefined }),
			visibleRunsFor: () => [],
		} as unknown as DelegateHandlerDeps;
		const tool = createDelegateHandler({ pi, log: log as never, state }, deps) as unknown as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: ExtensionContext,
			) => Promise<unknown>;
		};
		const ctx = {
			cwd: env.testCwd,
			model: { provider: "test", id: "test-model" },
			modelRegistry: {
				find: (provider: string, id: string) => ({ provider, id }),
				hasConfiguredAuth: () => true,
			},
			getSystemPrompt: () => "SYSTEM",
			ui: {
				notify: () => {},
				setStatus: () => {},
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
			sessionManager: { getEntries: () => [], appendCustomEntry: () => {} },
			hasUI: false,
		} as unknown as ExtensionContext;

		await tool.execute("call-1", { task: "do it", background: false, cwd: env.testCwd }, undefined, undefined, ctx);
		await flushOtel(1000);

		expect(fetchSpy).toHaveBeenCalled();
		const spans = requests.flatMap(
			(request) =>
				(request.resourceSpans as
					| Array<{ scopeSpans?: Array<{ spans?: Array<Record<string, unknown>> }> }>
					| undefined)?.[0]?.scopeSpans?.[0]?.spans ?? [],
		);
		const dispatch = spans.find((span) => span.name === "conductor.dispatch");
		const run = spans.find((span) => span.name === "subagent.run");
		expect(dispatch).toBeDefined();
		expect(run).toBeDefined();
		expect(dispatch!.parentSpanId).toBeUndefined();
		expect(run!.parentSpanId).toBe(dispatch!.spanId);
		expect(run!.traceId).toBe(dispatch!.traceId);
	});

	it("keeps the runtime dormant when no endpoint, file sink, or host telemetry policy exists", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
		const timerSpy = vi.spyOn(globalThis, "setTimeout");
		try {
			primeHostTelemetryPolicy();
			expect(isOtelEnabled()).toBe(false);
			const span = startRootSpan("conductor.dispatch");
			expect(span.recording).toBe(false);
			span.end();
			await flushOtel(50);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(timerSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
			timerSpy.mockRestore();
		}
	});
});
