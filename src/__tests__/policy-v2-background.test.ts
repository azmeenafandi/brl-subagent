// Purpose: Policy v2 background session wiring — hidden extension factory verification, in-memory policy audit callback, and DLP output/audit scrubbing.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	listeners: [] as Array<(event: Record<string, unknown>) => void>,
	entries: [] as unknown[],
	extensionHandlers: new Map<string, Array<(event: unknown) => unknown>>(),
	extensionTools: new Map<string, Map<string, unknown>>(),
	loaderOptions: undefined as { extensionFactories?: Array<{ name?: string; factory?: (pi: unknown) => Promise<void> }> } | undefined,
	session: {
		sessionId: "policy-bg-session",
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
		options: { extensionFactories?: Array<{ name?: string; factory?: (pi: unknown) => Promise<void> }> };
		constructor(options: { extensionFactories?: Array<{ name?: string; factory?: (pi: unknown) => Promise<void> }> }) {
			this.options = options;
			mocks.loaderOptions = options;
		}
		async reload() {
			for (const ext of this.options.extensionFactories ?? []) {
				if (typeof ext?.factory !== "function") continue;
				const tracked =
					ext.name === "brl-subagent-policy-runtime" ||
					ext.name === "brl-subagent-output-contract";
				if (!tracked) continue;
				const tools = new Map<string, unknown>();
				const fakePi = {
					on: (event: string, handler: (payload: unknown) => unknown) => {
						const list = mocks.extensionHandlers.get(event) ?? [];
						list.push(handler);
						mocks.extensionHandlers.set(event, list);
						return () => {};
					},
					registerTool: (tool: { name?: string }) => {
						if (typeof tool?.name === "string") tools.set(tool.name, tool);
					},
				};
				await ext.factory(fakePi as never);
				mocks.extensionTools.set(ext.name ?? "unknown", tools);
			}
		}
		getExtensions() {
			const extensions = (this.options.extensionFactories ?? []).map((ext) => ({
				path: `<inline:${ext?.name ?? "unknown"}>`,
				handlers: new Map(mocks.extensionHandlers),
				tools: mocks.extensionTools.get(ext?.name ?? "unknown") ?? new Map(),
			}));
			return { extensions, errors: [] };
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

import { getAgent, readAgentRecordFromDisk, spawnBackgroundSession } from "../session-manager";
import { readAuditLogFile } from "../audit-log";
import { resolveAuditLogPath } from "../scratch-spawn";
import { CUSTOM_ENTRY_TYPES, EMPTY_USAGE, type SubagentRun } from "../types";

const env = createTempEnv("brl-policy-bg", { withCwd: false });

function makePi() {
	const sessionEntries: Array<{ type: string; customType?: string; data?: Record<string, unknown> }> = [];
	return {
		sessionEntries,
		pi: {
			appendEntry: vi.fn((type: string, data: Record<string, unknown>) => {
				sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
			}),
			appendUsage: vi.fn(),
		},
	};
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
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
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
function invokeExtension(event: string, payload: unknown): unknown {
	for (const handler of mocks.extensionHandlers.get(event) ?? []) {
		const result = handler(payload);
		if (result !== undefined) return result;
	}
	return undefined;
}
function auditEntries(runId: string) {
	const target = resolveAuditLogPath(runId);
	if (!target.ok) throw new Error(`no audit target: ${target.message}`);
	return readAuditLogFile(target.path) ?? [];
}

beforeEach(() => {
	env.setUp();
	mocks.createAgentSession.mockReset();
	mocks.listeners.length = 0;
	mocks.entries = [];
	mocks.extensionHandlers.clear();
	mocks.extensionTools.clear();
	mocks.loaderOptions = undefined;
	Object.defineProperty(mocks.session, "messages", { configurable: true, writable: true, value: [] });
	mocks.session.sessionManager = { getEntries: () => mocks.entries };
	mocks.session.prompt.mockReset();
	mocks.session.abort.mockReset();
	mocks.session.abort.mockResolvedValue(undefined);
	mocks.createAgentSession.mockImplementation(async () => ({ session: mocks.session }));
});

afterAll(async () => {
	await env.tearDown();
});

describe("Policy v2 background session wiring", () => {
	it("verifies the hidden extension, records deny/DLP events via the parent AuditSession, and scrubs persisted output", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "inspect env safely",
			policyRuntime: {
				deniedReadPaths: [".env"],
				dlp: {
					mode: "redact",
					builtin: false,
					customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
					allowlistPatterns: [],
				},
			},
		});

		// The hidden policy runtime extension was part of the loader factories and verified.
		expect(
			(mocks.loaderOptions?.extensionFactories ?? []).some((ext) => ext?.name === "brl-subagent-policy-runtime"),
		).toBe(true);

		const denied = invokeExtension("tool_call", {
			type: "tool_call",
			toolCallId: "bg-deny",
			toolName: "read",
			input: { path: ".env" },
		}) as { block?: boolean };
		expect(denied.block).toBe(true);

		const redacted = invokeExtension("tool_result", {
			type: "tool_result",
			toolCallId: "bg-dlp",
			toolName: "read",
			input: { path: "src.ts" },
			content: [{ type: "text", text: "value TOK-123456" }],
			structuredContent: { secret: "TOK-123456" },
			isError: false,
		}) as { content: Array<{ text?: string }>; structuredContent?: unknown };
		expect(redacted.content[0].text).toBe("value [REDACTED:tok]");
		expect(redacted.structuredContent).toBeUndefined();

		emit({ type: "tool_execution_start", toolCallId: "bg-bash", toolName: "bash", args: { command: "echo TOK-123456" } });
		emit({
			type: "tool_execution_end",
			toolCallId: "bg-bash",
			toolName: "bash",
			result: { content: [{ text: "TOK-123456" }], details: { exitCode: 0 } },
			isError: false,
		});

		const assistant = {
			role: "assistant",
			provider: "test",
			model: "model",
			content: [{ type: "text", text: "final TOK-123456" }],
			stopReason: "stop",
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		mocks.entries.push({ type: "message", message: assistant });
		mocks.session.messages = [assistant];
		emit({ type: "message_end", message: assistant });

		prompt.resolve();
		await waitFor(() => mocks.listeners.length === 0);
		expect(agent.status).not.toBe("running");

		const run = sessionEntries
			.filter((entry) => entry.type === "custom" && entry.customType === CUSTOM_ENTRY_TYPES.run)
			.map((entry) => entry.data as SubagentRun)
			.at(-1)!;
		expect(run.status).toBe("done");
		expect(run.fullOutput).toBe("final [REDACTED:tok]");
		expect(run.outputSummary).toBe("final [REDACTED:tok]");
		expect(JSON.stringify(run)).not.toContain("TOK-123456");

		const entries = auditEntries(agent.id);
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ toolCallId: "bg-deny", policyDecision: "deny", isError: true }),
				expect.objectContaining({ toolCallId: "bg-dlp", dlpAction: "redact", dlpMatches: ["tok"] }),
			]),
		);
		const bash = entries.find((entry) => entry.toolCallId === "bg-bash");
		expect(bash?.command).toBe("echo [REDACTED:tok]");
		expect(JSON.stringify(entries)).not.toContain("TOK-123456");
	});

  it("scrubs structuredOutput and failure surfaces in redact mode (foreground parity)", async () => {
    const dlp = {
      mode: "redact" as const,
      builtin: false,
      customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
      allowlistPatterns: [],
    };

    // Success path: structuredOutput + finalOutput are scrubbed before persist.
    {
      const { pi, sessionEntries } = makePi();
      const ctx = makeCtx(sessionEntries);
      mocks.session.prompt.mockResolvedValue(undefined);
      const assistant = {
        role: "assistant",
        provider: "test",
        model: "model",
        content: [{ type: "text", text: JSON.stringify({ value: "TOK-123456" }) }],
        stopReason: "stop",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      mocks.entries.push({ type: "message", message: assistant });
      mocks.session.messages = [assistant];
      const agent = await spawnBackgroundSession(pi as never, ctx, {
        task: "structured output scrub",
        outputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
        policyRuntime: { dlp },
      });
      await waitFor(() => mocks.listeners.length === 0);
      expect(agent.status).toBe("completed");
      expect(JSON.stringify(agent.result?.structuredOutput)).not.toContain("TOK-123456");
      expect(JSON.stringify(agent.result?.structuredOutput)).toContain("[REDACTED:tok]");
      expect(agent.finalOutput).not.toContain("TOK-123456");
      const run = sessionEntries
        .filter((entry) => entry.type === "custom" && entry.customType === CUSTOM_ENTRY_TYPES.run)
        .map((entry) => entry.data as SubagentRun)
        .at(-1)!;
      expect(JSON.stringify(run)).not.toContain("TOK-123456");
    }

    // Failure path: errorMessage / agent.error / fullOutput are scrubbed.
    {
      const { pi, sessionEntries } = makePi();
      const ctx = makeCtx(sessionEntries);
      mocks.session.prompt.mockRejectedValue(new Error("provider leaked TOK-123456"));
      const agent = await spawnBackgroundSession(pi as never, ctx, {
        task: "error scrub",
        policyRuntime: { dlp },
      });
      await waitFor(() => mocks.listeners.length === 0);
      expect(agent.status).toBe("failed");
      expect(agent.error).not.toContain("TOK-123456");
      expect(agent.result?.errorMessage).not.toContain("TOK-123456");
      expect(agent.finalOutput ?? "").not.toContain("TOK-123456");
      expect(JSON.stringify(getAgent(agent.id))).not.toContain("TOK-123456");
      const run = sessionEntries
        .filter((entry) => entry.type === "custom" && entry.customType === CUSTOM_ENTRY_TYPES.run)
        .map((entry) => entry.data as SubagentRun)
        .at(-1)!;
      expect(JSON.stringify(run)).not.toContain("TOK-123456");
    }
  });

  it("scrubs result.messages and gitDiff in redact and block modes on persisted background results", async () => {
    for (const mode of ["redact", "block"] as const) {
      const { pi, sessionEntries } = makePi();
      const ctx = makeCtx(sessionEntries);
      const prompt = deferred();
      mocks.session.prompt.mockReturnValue(prompt.promise);
      const agent = await spawnBackgroundSession(pi as never, ctx, {
        task: `git diff scrub ${mode}`,
        policyRuntime: {
          dlp: {
            mode,
            builtin: false,
            customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
            allowlistPatterns: [],
          },
        },
      });
      const assistant = {
        role: "assistant",
        provider: "test",
        model: "model",
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      mocks.entries.push({ type: "message", message: assistant });
      mocks.session.messages = [assistant];
      emit({ type: "message_end", message: assistant });
      agent.result = {
        exitCode: 0,
        stderr: "stderr leaked TOK-123456",
        usage: { ...EMPTY_USAGE },
        messages: [{ role: "assistant", content: [{ type: "text", text: "message TOK-123456" }] }],
        gitDiff: "diff --git a/x b/x\n+TOK-123456\n",
      };
      prompt.resolve();
      await waitFor(() => mocks.listeners.length === 0);

      expect(agent.status).toBe("completed");
      expect(agent.result?.gitDiff).not.toContain("TOK-123456");
      expect(agent.result?.gitDiff).toContain("[REDACTED:tok]");
      expect(JSON.stringify(agent.result?.messages)).not.toContain("TOK-123456");
      expect(JSON.stringify(agent.result?.messages)).toContain("[REDACTED:tok]");
      expect(agent.result?.stderr).not.toContain("TOK-123456");
      expect(JSON.stringify(getAgent(agent.id))).not.toContain("TOK-123456");

      const persisted = readAgentRecordFromDisk(agent.id);
      expect(persisted.exists).toBe(true);
      expect(persisted.record?.result?.gitDiff).not.toContain("TOK-123456");
      expect(persisted.record?.result?.gitDiff).toContain("[REDACTED:tok]");
      expect(JSON.stringify(persisted.record?.result?.messages)).not.toContain("TOK-123456");
      expect(JSON.stringify(persisted.record?.result?.messages)).toContain("[REDACTED:tok]");
      expect(JSON.stringify(persisted.record)).not.toContain("TOK-123456");

      const run = sessionEntries
        .filter((entry) => entry.type === "custom" && entry.customType === CUSTOM_ENTRY_TYPES.run)
        .map((entry) => entry.data as SubagentRun)
        .at(-1)!;
      expect(JSON.stringify(run)).not.toContain("TOK-123456");
    }
  });
});
