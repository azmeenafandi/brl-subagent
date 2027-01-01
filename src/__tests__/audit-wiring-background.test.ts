/**
 * Issue #738 — background SDK session audit capture, decoupled from live budget
 * (`releaseLiveBudget`) and cleaned up on terminal/pre-start paths.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	listeners: [] as Array<(event: Record<string, unknown>) => void>,
	entries: [] as unknown[],
	session: {
		sessionId: "audit-bg-session",
		setSessionName: vi.fn(),
		prompt: vi.fn(),
		abort: vi.fn(),
		steer: vi.fn(),
		subscribe: vi.fn((listener: (event: Record<string, unknown>) => void) => {
			mocks.listeners.push(listener);
			return () => {
				const i = mocks.listeners.indexOf(listener);
				if (i >= 0) mocks.listeners.splice(i, 1);
			};
		}),
		messages: [] as Array<Record<string, unknown>>,
		sessionManager: { getEntries: () => mocks.entries },
	},
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		options: Record<string, unknown>;
		reload = vi.fn().mockResolvedValue(undefined);
		getExtensions = () => ({ extensions: [], errors: [] });
		constructor(options: Record<string, unknown>) {
			this.options = options;
		}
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
import { SessionState } from "../state";
import { readAuditLogFile } from "../audit-log";
import { resolveAuditLogPath } from "../scratch-spawn";

const env = createTempEnv("brl-audit-bg", { withCwd: false });

function makePi() {
	const sessionEntries: Array<{ type: string; customType?: string; data?: Record<string, unknown> }> = [];
	const pi = {
		appendEntry: vi.fn((type: string, data: Record<string, unknown>) => {
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		}),
		appendUsage: vi.fn(),
	};
	return { pi, sessionEntries };
}

function makeCtx(sessionEntries: unknown[]) {
	return {
		cwd: "/tmp/brl-test-cwd",
		modelRegistry: { find: vi.fn().mockReturnValue({ provider: "test", id: "model" }) },
		sessionManager: { getEntries: () => sessionEntries },
	} as never;
}

function deferred() {
	let resolve!: () => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function emit(event: Record<string, unknown>): void {
	for (const listener of [...mocks.listeners]) listener(event);
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 2000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = fn();
		if (value) return value;
		await tick();
	}
	throw new Error("waitFor timed out");
}

function auditEntries(runId: string) {
	const target = resolveAuditLogPath(runId);
	if (!target.ok) throw new Error(`no audit target: ${target.message}`);
	return readAuditLogFile(target.path) ?? [];
}

function assistantUsage(total: number) {
	return {
		role: "assistant",
		provider: "test",
		model: "model",
		content: [{ type: "text", text: "working" }],
		stopReason: "toolUse",
		usage: {
			input: 50,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100,
			cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
		},
	};
}

beforeEach(() => {
	env.setUp();
	mocks.createAgentSession.mockReset();
	mocks.listeners.length = 0;
	mocks.entries = [];
	Object.defineProperty(mocks.session, "messages", { configurable: true, writable: true, value: [] });
	mocks.session.sessionManager = { getEntries: () => mocks.entries };
	mocks.session.prompt.mockReset();
	mocks.session.abort.mockReset();
	mocks.session.abort.mockResolvedValue(undefined);
	mocks.session.subscribe.mockClear();
	mocks.createAgentSession.mockImplementation(async () => ({ session: mocks.session }));
});

afterAll(async () => {
	await env.tearDown();
});

describe("background audit capture", () => {
	it("attaches unconditionally (no budgetState) and records tool calls with parentToolCallId", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, { task: "audit without budget" });
		expect(mocks.session.subscribe).toHaveBeenCalledTimes(1);
		expect(mocks.listeners).toHaveLength(1);

		emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: ".env" } });
		emit({
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "read",
			result: { content: [{ text: "RAW_BG_OUTPUT" }], details: { exitCode: 0 } },
			isError: false,
			durationMs: 5,
		});
		emit({
			type: "tool_execution_start",
			toolCallId: "child-call",
			parentToolCallId: "call-1",
			toolName: "grep",
			args: { path: "secrets.yml", pattern: "token" },
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "child-call",
			toolName: "grep",
			parentToolCallId: "call-1",
			result: { content: [] },
			isError: false,
		});

		prompt.resolve();
		await waitFor(() => mocks.listeners.length === 0);
		expect(agent.status).not.toBe("running");

		const entries = auditEntries(agent.id);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			runId: agent.id,
			toolCallId: "call-1",
			toolName: "read",
			action: "read",
			paths: [".env"],
			exitCode: 0,
			durationMs: 5,
		});
		expect(entries[1]).toMatchObject({
			toolCallId: "child-call",
			parentToolCallId: "call-1",
			action: "search",
			paths: ["secrets.yml"],
		});
		expect(JSON.stringify(entries)).not.toContain("RAW_BG_OUTPUT");
	});

	it("keeps audit capture armed after a budget_exceeded releaseLiveBudget and records the finishing tool", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "budget audit completion",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		expect(mocks.listeners).toHaveLength(1);

		emit({ type: "tool_execution_start", toolCallId: "open-call", toolName: "bash", args: { command: "cat .env" } });
		const msg = assistantUsage(0.06);
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });

		// Budget snapshot ran and releaseLiveBudget cleared live budget; audit stays armed.
		expect(state.getLiveBudget(agent.id)).toBeUndefined();
		expect(mocks.listeners).toHaveLength(1);

		emit({
			type: "tool_execution_end",
			toolCallId: "open-call",
			toolName: "bash",
			result: { content: [{ text: "RAW_COMMAND_STDOUT" }], details: { exitCode: 0 } },
			isError: false,
		});
		prompt.resolve();
		await waitFor(() => mocks.listeners.length === 0);

		const entries = auditEntries(agent.id);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			toolCallId: "open-call",
			action: "exec",
			command: "cat .env",
			isError: false,
			exitCode: 0,
		});
		expect(entries[0].interrupted).toBeUndefined();
		expect(JSON.stringify(entries)).not.toContain("RAW_COMMAND_STDOUT");
	});

	it("flushes an unclosed tool call as interrupted when the budget-aborted session settles", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "budget audit interrupted",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		emit({ type: "tool_execution_start", toolCallId: "killed-call", toolName: "bash", args: { command: "sleep 60" } });
		const msg = assistantUsage(0.06);
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });
		expect(mocks.listeners).toHaveLength(1);

		prompt.resolve();
		await waitFor(() => mocks.listeners.length === 0);

		const entries = auditEntries(agent.id);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			toolCallId: "killed-call",
			action: "exec",
			command: "sleep 60",
			isError: true,
			interrupted: true,
		});
	});

	it("flushes and detaches audit capture on a pre-start synchronous prompt failure", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync prompt failure");
		});

		await expect(
			spawnBackgroundSession(pi as never, ctx, { task: "audit prestart failure" }),
		).rejects.toThrow();
		expect(mocks.listeners).toHaveLength(0);
	});
});
