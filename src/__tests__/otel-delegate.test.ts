import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDelegateHandler, type DelegateHandlerDeps } from "../delegate-handler";
import { SessionState } from "../state";
import { BRL_OTEL_FILE_ENV_KEY } from "../otel-exporter";
import { currentTraceContext, flushOtel, resetOtelForTests } from "../otel";

const dirs: string[] = [];
function tmp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

beforeEach(() => {
	resetOtelForTests();
	delete process.env[BRL_OTEL_FILE_ENV_KEY];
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

describe("delegate_task root span", () => {
	it("starts conductor.dispatch and propagates its trace context to the routed runner", async () => {
		const cwd = tmp("brl-otel-dlg-cwd-");
		const file = join(tmp("brl-otel-dlg-file-"), "otel.jsonl");
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
		const pi = { sendMessage: () => {}, appendEntry: () => {}, persistState: () => {} } as unknown as ExtensionAPI;
		const state = new SessionState(log as never);
		state.config.defaultModel = "test/test-model";
		let observedTrace: ReturnType<typeof currentTraceContext>;
		const deps = {
			runChainMode: async () => ({ content: [], details: undefined }),
			runParallelMode: async () => ({ content: [], details: undefined }),
			runGraphMode: async () => ({ content: [], details: undefined }),
			runBackgroundFanOut: async () => ({ content: [], details: undefined }),
			spawnBackgroundRun: async () => {
				observedTrace = currentTraceContext();
				return { content: [{ type: "text" as const, text: "started" }], details: undefined };
			},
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
			cwd,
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
		const result = await tool.execute("call-1", { task: "do it", background: true, cwd }, undefined, undefined, ctx);
		expect(result).toBeDefined();
		expect(observedTrace).toBeDefined();
		await flushOtel(1000);
		const spans = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => JSON.parse(line).resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []);
		const dispatch = spans.find((s: { name: string }) => s.name === "conductor.dispatch");
		expect(dispatch).toBeDefined();
		expect(observedTrace?.traceId).toBe(dispatch.traceId);
		expect(observedTrace?.spanId).toBe(dispatch.spanId);
	});
});
