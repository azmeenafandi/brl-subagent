import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as eventBus from "../event-bus";
import type { BatchGuardContext } from "../mode-runners";
import { flushOtel, resetOtelForTests, runWithTraceContext, startSpan } from "../otel";
import { BRL_OTEL_FILE_ENV_KEY } from "../otel-exporter";
import { formatTraceparent } from "../otel-context";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import type { BackgroundAgent, BackgroundAgentSpawnResult, SubagentEvent } from "../types";
import { readWorkflowRecord, writeWorkflowRecord } from "../workflow-store";
import { createWorkflowRunner } from "../workflow-runner";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const env = createTempEnv("brl-otel-wf", { withCwd: true });
const dirs: string[] = [];

const defaultGuard: BatchGuardContext = {
	processChecks: false,
	dispatchDeclaredLevel: undefined,
	force: undefined,
	unitShape: "background",
	noticeEmitted: false,
};

function fakePi() {
	return { sendMessage: vi.fn(), appendEntry: vi.fn() };
}

function fakeCtx(cwd: string) {
	return {
		cwd,
		getSystemPrompt: () => "base",
		model: { provider: "openai", id: "gpt-4o" },
		modelRegistry: {
			find: () => ({ provider: "openai", id: "gpt-4o" }),
			getAll: () => [{ provider: "openai", id: "gpt-4o" }],
			getApiKeyForProvider: async () => "key",
			getAvailable: () => [{ provider: "openai", id: "gpt-4o" }],
		},
		sessionManager: { getEntries: () => [] },
		ui: { setStatus: vi.fn(), notify: vi.fn(), theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
	};
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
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

describe("durable workflow trace continuity", () => {
	it("persists optional traceparent/tracestate on v1 WorkflowRecord without touching dispatch snapshot", () => {
		const root = mkdtempSync(join(tmpdir(), "brl-otel-wf-store-"));
		dirs.push(root);
		__setScratchRoot(root);
		try {
			const record = {
				version: 1 as const,
				id: "wf-1234567890ab",
				kind: "chain" as const,
				status: "running" as const,
				owner: { pid: process.pid, startToken: "x" },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
				tracestate: "vendor=value",
				dispatch: {
					cwd: "/tmp",
					gitMode: "none" as const,
					gitModeExplicit: false,
					sandbox: "none" as const,
					sandboxNetwork: false,
					completionNotify: "auto" as const,
					recoveryPosture: "offer" as const,
				},
				nodes: [],
			};
			expect(writeWorkflowRecord(record)).toBe(true);
			const read = readWorkflowRecord(record.id)!;
			expect(read.version).toBe(1);
			expect(read.traceparent).toBe(record.traceparent);
			expect(read.tracestate).toBe("vendor=value");
			expect("traceparent" in read.dispatch).toBe(false);
		} finally {
			__setScratchRoot(undefined);
		}
	});

	it("resumeWorkflowId continues under the persisted root trace and emits workflow.wave children", async () => {
		const root = mkdtempSync(join(tmpdir(), "brl-otel-wf-run-"));
		dirs.push(root);
		__setScratchRoot(root);
		const file = join(root, "otel.jsonl");
		process.env[BRL_OTEL_FILE_ENV_KEY] = file;
		const cwd = env.testCwd;

		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		const agents = new Map<string, BackgroundAgent>();
		const spawnedParents: Array<{ traceId: string; spanId: string } | undefined> = [];
		let seq = 0;
		let shouldFail = true;

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `agent-${++seq}`;
				spawnedParents.push(spawn.traceContext);
				const fail = shouldFail;
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: fail ? "failed" : "completed",
					startedAt: Date.now(),
					completedAt: Date.now(),
					task: spawn.task,
					model: "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					error: fail ? "boom" : undefined,
					finalOutput: fail ? "" : "done",
				};
				agents.set(id, agent);
				setTimeout(() => {
					eventBus.emit({
						type: fail ? "subagent:failed" : "subagent:completed",
						agentId: id,
						timestamp: Date.now(),
					} as SubagentEvent);
				}, 5);
				return {
					identity: { id, description: agent.description, model: agent.model },
					monitoringDegraded: false,
				} as BackgroundAgentSpawnResult;
			},
			resolveStepModel: (_ctx, _step, global) => global,
			applyUnitShapeGuard: () => {},
			getSession: () => ctx as never,
		});

		try {
			const incomingParent = {
				traceId: "c".repeat(32),
				spanId: "d".repeat(16),
				traceFlags: "01",
				tracestate: "vendor=root",
			};
			const dispatch = startSpan("conductor.dispatch", {
				parent: incomingParent,
				attributes: { "brl.dispatch.tool": "delegate_task" },
			});
			const dispatchContext = dispatch.context!;
			const res = await runWithTraceContext(dispatch, () =>
				runner.startBackgroundWorkflow(
					pi as never,
					ctx as never,
					{ background: true, cwd, chain: [{ task: "only step" }] },
					defaultGuard,
				),
			);
			dispatch.end();
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await waitFor(() => {
				const rec = readWorkflowRecord(wfId);
				return rec?.status === "failed" ? rec : undefined;
			});
			expect(spawnedParents[0]).toMatchObject({
				traceId: dispatchContext.traceId,
			});

			// Create a separate root trace and resume OUTSIDE the original dispatch
			// context: the resumed wave must continue under the ORIGINAL root trace.
			const unrelated = startSpan("conductor.dispatch", {
				parent: { traceId: "9".repeat(32), spanId: "9".repeat(16), traceFlags: "01" },
			});
			unrelated.end();
			shouldFail = false;
			const resume = await runner.resumeWorkflow(pi as never, ctx as never, wfId, { background: true }, defaultGuard);
			expect(resume.isError).toBeUndefined();
			const rec = await waitFor(() => {
				const r = readWorkflowRecord(wfId);
				return r?.status === "completed" ? r : undefined;
			});
			expect(rec.traceparent).toBe(formatTraceparent(dispatchContext));
			expect(rec.tracestate).toBe("vendor=root");
			await flushOtel(1000);

			const spans = spansFrom(file);
			const waves = spans.filter((s) => s.name === "workflow.wave");
			expect(waves).toHaveLength(2);
			for (const wave of waves) {
				expect(wave.traceId).toBe(dispatchContext.traceId);
				expect(wave.parentSpanId).toBe(dispatchContext.spanId);
			}
			expect(waves[0].spanId).not.toBe(waves[1].spanId);
			// Each spawn received the corresponding wave span's context.
			expect(spawnedParents[0]?.traceId).toBe(dispatchContext.traceId);
			expect(spawnedParents[1]?.traceId).toBe(dispatchContext.traceId);
			expect(spawnedParents[0]?.spanId).toBe(waves[0].spanId);
			expect(spawnedParents[1]?.spanId).toBe(waves[1].spanId);
		} finally {
			runner.release();
			__setScratchRoot(undefined);
		}
	});
});
