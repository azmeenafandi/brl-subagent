import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as eventBus from "../event-bus";
import type { BatchGuardContext } from "../mode-runners";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import { readWorkflowRecord, writeWorkflowRecord } from "../workflow-store";
import { createWorkflowRunner, formatWorkflowResult } from "../workflow-runner";
import type { BackgroundAgent, BackgroundAgentSpawnResult, SubagentEvent } from "../types";

function fakePi() {
	return {
		sendMessage: vi.fn(),
		appendEntry: vi.fn(),
	};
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
		ui: {
			setStatus: vi.fn(),
			notify: vi.fn(),
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
	};
}

const defaultGuard: BatchGuardContext = {
	processChecks: false,
	dispatchDeclaredLevel: undefined,
	force: undefined,
	unitShape: "background",
	noticeEmitted: false,
};

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("waitFor timed out");
}

describe("workflow-runner (#705 M2 D1/D2/D5-D8)", () => {
	let root: string;
	let cwd: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "brl-wf-runner-"));
		cwd = mkdtempSync(join(tmpdir(), "brl-wf-cwd-"));
		__setScratchRoot(root);
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		rmSync(root, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	it("runs background chain end-to-end with dot-path interpolation and emits one terminal wake", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;

		const agents = new Map<string, BackgroundAgent>();
		const seenTasks: string[] = [];
		let seq = 0;

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async (id: string) => {
					const a = agents.get(id);
					if (a) a.status = "stopped";
					return a ?? null;
				}),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `agent-${++seq}`;
				seenTasks.push(spawn.task);
				const isFirst = seq === 1;
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "completed",
					startedAt: Date.now(),
					completedAt: Date.now(),
					task: spawn.task,
					model: spawn.model ?? "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					finalOutput: isFirst ? '{"verdict":"ship"}' : "done",
					result: {
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, contextTokens: 15, turns: 1 },
						structuredOutput: isFirst ? { verdict: "ship" } : { ok: true },
					},
				};
				agents.set(id, agent);
				setTimeout(() => {
					eventBus.emit({
						type: "subagent:completed",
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
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					chain: [
						{ task: "Review code" },
						{ task: "Act on {previous.verdict}" },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const match = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/);
			expect(match).toBeTruthy();
			const wfId = match![0];

			await waitFor(() => {
				const rec = readWorkflowRecord(wfId);
				return rec?.status === "completed" ? rec : undefined;
			});

			expect(seenTasks).toEqual(["Review code", "Act on ship"]);
			expect(pi.sendMessage).toHaveBeenCalledTimes(1);
			const wake = pi.sendMessage.mock.calls[0][0];
			expect(wake.customType).toBe("subagent-completion");
			expect(wake.details.workflowId).toBe(wfId);
			expect(wake.details.structuredOutput).toEqual({ ok: true });
			expect(formatWorkflowResult(readWorkflowRecord(wfId)!)).toContain("Status: completed");
		} finally {
			runner.release();
		}
	});

	it("skips dependent graph nodes on failure while allowing independent siblings to complete (D7)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 4;

		const agents = new Map<string, BackgroundAgent>();
		const started: string[] = [];

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `agent-${spawn.description}`;
				started.push(spawn.description ?? "");
				const fail = spawn.description === "graph:a";
				const agent: BackgroundAgent = {
					id,
					sessionId: id,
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
					finalOutput: fail ? "" : "ok",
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
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					graph: [
						{ id: "a", task: "Will fail" },
						{ id: "b", task: "Dependent on a", dependsOn: ["a"] },
						{ id: "c", task: "Independent sibling" },
					],
				},
				defaultGuard,
			);
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			const finalRec = await waitFor(() => {
				const rec = readWorkflowRecord(wfId);
				return rec?.status === "failed" ? rec : undefined;
			});

			expect(started).toContain("graph:a");
			expect(started).toContain("graph:c");
			expect(started).not.toContain("graph:b");
			expect(finalRec.nodes.find((n) => n.id === "a")?.status).toBe("failed");
			expect(finalRec.nodes.find((n) => n.id === "b")?.status).toBe("skipped");
			expect(finalRec.nodes.find((n) => n.id === "c")?.status).toBe("completed");
			expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		} finally {
			runner.release();
		}
	});

	it("resumes an interrupted workflow skipping already-completed node 1 (Falsifier #3)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;

		const now = new Date().toISOString();
		writeWorkflowRecord({
			version: 1,
			id: "wf-resumetest01",
			kind: "chain",
			status: "interrupted",
			owner: { pid: 999999, startToken: "dead" },
			createdAt: now,
			updatedAt: now,
			interruptedAt: now,
			dispatch: {
				cwd,
				gitMode: "none",
				gitModeExplicit: false,
				sandbox: "none",
				sandboxNetwork: false,
				completionNotify: "all",
				recoveryPosture: "offer",
			},
			nodes: [
				{
					id: "step-1",
					index: 0,
					dependsOn: [],
					taskTemplate: "Already done",
					unitParams: {},
					status: "completed",
					attempts: 1,
					finalOutput: "step1 text",
					structuredOutput: { token: "from-checkpoint" },
				},
				{
					id: "step-2",
					index: 1,
					dependsOn: ["step-1"],
					taskTemplate: "Use {previous.token}",
					unitParams: {},
					status: "interrupted",
					attempts: 1,
				},
			],
		});

		const agents = new Map<string, BackgroundAgent>();
		const seenTasks: string[] = [];

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `agent-resume-${seenTasks.length + 1}`;
				seenTasks.push(spawn.task);
				const agent: BackgroundAgent = {
					id,
					sessionId: id,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "completed",
					startedAt: Date.now(),
					completedAt: Date.now(),
					task: spawn.task,
					model: "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					finalOutput: "step2 done",
				};
				agents.set(id, agent);
				setTimeout(() => {
					eventBus.emit({ type: "subagent:completed", agentId: id, timestamp: Date.now() } as SubagentEvent);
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
			const res = await runner.resumeWorkflow(pi as never, ctx as never, "wf-resumetest01", {}, defaultGuard);
			expect(res.isError).toBeUndefined();
			const finalRec = await waitFor(() => {
				const rec = readWorkflowRecord("wf-resumetest01");
				return rec?.status === "completed" ? rec : undefined;
			});

			expect(seenTasks).toEqual(["Use from-checkpoint"]);
			expect(finalRec.nodes[0].attempts).toBe(1);
			expect(finalRec.nodes[1].attempts).toBe(2);
		} finally {
			runner.release();
		}
	});

	it("refuses start when activeSubagents already fills effective maxParallel (D8)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 1;
		rt.state.activeSubagents = 1;

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: () => null,
				stopAgent: async () => null,
			}),
			startBackgroundAgent: vi.fn(),
			resolveStepModel: (_ctx, _step, global) => global,
			applyUnitShapeGuard: () => {},
			getSession: () => ctx as never,
		});

		try {
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{ background: true, cwd, chain: [{ task: "blocked" }] },
				defaultGuard,
			);
			expect(res.isError).toBe(true);
			expect((res.content[0] as { text: string }).text).toContain("concurrency limit");
		} finally {
			runner.release();
		}
	});

	it("fails closed on ambiguous workflowId prefix in stopWorkflow (D2)", async () => {
		const pi = fakePi();
		const rt = createRuntime(pi as never);
		const now = new Date().toISOString();
		const base = {
			version: 1 as const,
			kind: "chain" as const,
			status: "running" as const,
			owner: { pid: process.pid, startToken: "1" },
			createdAt: now,
			updatedAt: now,
			dispatch: {
				cwd,
				gitMode: "none" as const,
				gitModeExplicit: false,
				sandbox: "none" as const,
				sandboxNetwork: false,
				completionNotify: "all" as const,
				recoveryPosture: "offer" as const,
			},
			nodes: [],
		};
		writeWorkflowRecord({ ...base, id: "wf-aaaa11110001" });
		writeWorkflowRecord({ ...base, id: "wf-aaaa11110002" });

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: () => null,
				stopAgent: async () => null,
			}),
			startBackgroundAgent: vi.fn(),
			resolveStepModel: (_ctx, _step, global) => global,
			applyUnitShapeGuard: () => {},
			getSession: () => undefined,
		});

		try {
			const stopRes = await runner.stopWorkflow("aaaa1111");
			expect(stopRes.isError).toBe(true);
			expect(stopRes.text).toContain("ambiguous");
		} finally {
			runner.release();
		}
	});
});
