import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import { BRL_OTEL_FILE_ENV_KEY } from "../otel-exporter";
import { flushOtel, resetOtelForTests } from "../otel";

interface SessionMock {
	sessionId: string;
	setSessionName: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn>;
	abort: ReturnType<typeof vi.fn>;
	steer: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	messages: Array<Record<string, unknown>>;
	sessionManager: { getEntries: () => unknown[] };
	listeners: Array<(event: Record<string, unknown>) => void>;
	resolvePrompt: () => void;
}

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	sessions: [] as SessionMock[],
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		reload = vi.fn().mockResolvedValue(undefined);
		getExtensions = () => ({ extensions: [], errors: [] });
		constructor(_options: Record<string, unknown>) {}
	}
	return {
		getAgentDir: () => "/tmp/brl-test-agentdir",
		createAgentSession: mocks.createAgentSession,
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
	};
});

import { spawnBackgroundSession } from "../session-manager";

const env = createTempEnv("brl-otel-bg", { withCwd: false });
const dirs: string[] = [];

function makeSession(sessionId: string): SessionMock {
	const listeners: Array<(event: Record<string, unknown>) => void> = [];
	let resolvePrompt!: () => void;
	const session: SessionMock = {
		sessionId,
		setSessionName: vi.fn(),
		prompt: vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolvePrompt = resolve;
				}),
		),
		abort: vi.fn(async () => {
			resolvePrompt?.();
		}),
		steer: vi.fn(),
		listeners,
		subscribe: vi.fn((listener: (event: Record<string, unknown>) => void) => {
			listeners.push(listener);
			return () => {
				const i = listeners.indexOf(listener);
				if (i >= 0) listeners.splice(i, 1);
			};
		}),
		messages: [],
		sessionManager: { getEntries: () => [] },
		resolvePrompt: () => resolvePrompt?.(),
	};
	return session;
}

function makePi() {
	return { appendEntry: vi.fn(), appendUsage: vi.fn() };
}

function makeCtx() {
	return {
		cwd: "/tmp/brl-test-cwd",
		modelRegistry: { find: vi.fn().mockReturnValue({ provider: "test", id: "model" }) },
		sessionManager: { getEntries: () => [] },
	} as never;
}

function emit(session: SessionMock, event: Record<string, unknown>): void {
	for (const listener of [...session.listeners]) listener(event);
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = fn();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("waitFor timed out");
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

function attr(spans: ParsedSpan[], span: ParsedSpan, key: string): unknown {
	const found = span.attributes.find((a) => a.key === key);
	return found?.value.stringValue ?? found?.value.intValue;
}

beforeEach(() => {
	env.setUp();
	resetOtelForTests();
	mocks.sessions.length = 0;
	mocks.createAgentSession.mockReset();
	mocks.createAgentSession.mockImplementation(async () => {
		const session = makeSession(`session-${mocks.sessions.length + 1}`);
		mocks.sessions.push(session);
		return { session };
	});
	delete process.env.TRACEPARENT;
	delete process.env.TRACESTATE;
});

afterEach(async () => {
	await flushOtel(50);
	resetOtelForTests();
	delete process.env[BRL_OTEL_FILE_ENV_KEY];
	delete process.env.TRACEPARENT;
	delete process.env.TRACESTATE;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
	await env.tearDown();
});

describe("background OTel instrumentation", () => {
	it("keeps concurrent background trace contexts isolated and never mutates process.env.TRACEPARENT", async () => {
		const dir = mkdtempSync(join(tmpdir(), "brl-otel-bg-file-"));
		dirs.push(dir);
		const file = join(dir, "otel.jsonl");
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		process.env.TRACEPARENT = "sentinel-do-not-mutate";

		const parentA = { traceId: "1".repeat(32), spanId: "1".repeat(16), traceFlags: "01" };
		const parentB = { traceId: "2".repeat(32), spanId: "2".repeat(16), traceFlags: "01" };
		const [agentA, agentB] = await Promise.all([
			spawnBackgroundSession(makePi() as never, makeCtx(), {
				task: "task A",
				model: "test/model",
				traceContext: parentA,
			}),
			spawnBackgroundSession(makePi() as never, makeCtx(), {
				task: "task B",
				model: "test/model",
				traceContext: parentB,
			}),
		]);
		const sessionA = mocks.sessions.find((s) => s.sessionId === agentA.sessionId)!;
		const sessionB = mocks.sessions.find((s) => s.sessionId === agentB.sessionId)!;

		emit(sessionA, { type: "tool_execution_start", toolCallId: "a1", toolName: "read", args: { path: "a" } });
		emit(sessionB, { type: "tool_execution_start", toolCallId: "b1", toolName: "read", args: { path: "b" } });
		emit(sessionA, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				usage: { input: 1, output: 2, cost: { total: 0.01 } },
				content: [{ type: "text", text: "A" }],
			},
		});
		emit(sessionB, {
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				usage: { input: 3, output: 4, cost: { total: 0.02 } },
				content: [{ type: "text", text: "B" }],
			},
		});
		emit(sessionA, {
			type: "tool_execution_end",
			toolCallId: "a1",
			toolName: "read",
			result: { content: [], details: { exitCode: 0 } },
			isError: false,
			durationMs: 3,
		});
		emit(sessionB, {
			type: "tool_execution_end",
			toolCallId: "b1",
			toolName: "read",
			result: { content: [], details: { exitCode: 0 } },
			isError: false,
			durationMs: 4,
		});
		sessionA.messages.push({
			role: "assistant",
			stopReason: "stop",
			usage: { input: 1, output: 2, cost: { total: 0.01 } },
		});
		sessionB.messages.push({
			role: "assistant",
			stopReason: "stop",
			usage: { input: 3, output: 4, cost: { total: 0.02 } },
		});
		sessionA.resolvePrompt();
		sessionB.resolvePrompt();
		await waitFor(() => agentA.status !== "running" && agentB.status !== "running");
		await flushOtel(1000);
		expect(process.env.TRACEPARENT).toBe("sentinel-do-not-mutate");

		const spans = spansFrom(file);
		const runA = spans.find((s) => s.name === "subagent.run" && s.traceId === parentA.traceId)!;
		const runB = spans.find((s) => s.name === "subagent.run" && s.traceId === parentB.traceId)!;
		expect(runA.parentSpanId).toBe(parentA.spanId);
		expect(runB.parentSpanId).toBe(parentB.spanId);
		expect(runA.spanId).not.toBe(runB.spanId);

		const toolA = spans.find(
			(s) => s.name === "gen_ai.tool.call" && attr(spans, s, "gen_ai.tool.call.id") === "a1",
		)!;
		const toolB = spans.find(
			(s) => s.name === "gen_ai.tool.call" && attr(spans, s, "gen_ai.tool.call.id") === "b1",
		)!;
		expect(toolA.traceId).toBe(parentA.traceId);
		expect(toolA.parentSpanId).toBe(runA.spanId);
		expect(toolB.traceId).toBe(parentB.traceId);
		expect(toolB.parentSpanId).toBe(runB.spanId);

		const turnsA = spans.filter((s) => s.name === "gen_ai.turn" && s.traceId === parentA.traceId);
		const turnsB = spans.filter((s) => s.name === "gen_ai.turn" && s.traceId === parentB.traceId);
		expect(turnsA).toHaveLength(1);
		expect(turnsB).toHaveLength(1);
		expect(turnsA[0].parentSpanId).toBe(runA.spanId);
		expect(turnsB[0].parentSpanId).toBe(runB.spanId);
	});
});
