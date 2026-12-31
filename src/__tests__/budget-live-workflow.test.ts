/**
 * Issue #737 F13 — durable background workflow halts remaining waves/nodes on a
 * session-cap breach (no node beyond the breach spawns).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as eventBus from "../event-bus";
import type { BatchGuardContext } from "../mode-runners";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import { readWorkflowRecord, writeWorkflowRecord } from "../workflow-store";
import { createWorkflowRunner } from "../workflow-runner";
import type { BackgroundAgent, BackgroundAgentSpawnResult, SubagentEvent } from "../types";

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => "/tmp/brl-test-agentdir",
	createAgentSession: vi.fn(),
	SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
	SettingsManager: { create: () => ({}) },
	DefaultResourceLoader: class {
		reload = vi.fn().mockResolvedValue(undefined);
		getExtensions = () => ({ extensions: [], errors: [] });
		constructor(_options: Record<string, unknown>) {}
	},
}));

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
		ui: {
			setStatus: vi.fn(),
			notify: vi.fn(),
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
	};
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("waitFor timed out");
}

describe("F13 — workflow wave halt on session-cap breach", () => {
	let root: string;
	let cwd: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "brl-wf-budget-"));
		cwd = mkdtempSync(join(tmpdir(), "brl-wf-budget-cwd-"));
		__setScratchRoot(root);
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		rmSync(root, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});

	it("stops launching remaining ready nodes after a session-cap breach trips", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		rt.state.config.sessionCostLimit = 1;

		const agents = new Map<string, BackgroundAgent>();
		const started: string[] = [];
		let seq = 0;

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
				started.push(spawn.description ?? "");
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "running",
					startedAt: Date.now(),
					task: spawn.task,
					model: spawn.model ?? "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					finalOutput: "done",
				};
				agents.set(id, agent);
				setTimeout(() => {
					// The first node finishes normally while a session-cap breach
					// (live cost $2 against the $1 limit) is in force.
					agent.status = "completed";
					agent.completedAt = Date.now();
					if (seq === 1) {
						rt.state.updateLiveBudget("breach-sibling", 2, 0, { effectiveSessionLimit: 1 });
					}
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
					graph: [
						{ id: "a", task: "first" },
						{ id: "b", task: "second", dependsOn: ["a"] },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			const rec = await waitFor(() => {
				const r = readWorkflowRecord(wfId);
				return r && r.status !== "running" ? r : undefined;
			});
			expect(started).toEqual(["graph:a"]);
			expect(rec.nodes.find((n) => n.id === "a")?.status).toBe("completed");
			expect(rec.nodes.find((n) => n.id === "b")?.status).toBe("stopped");
			expect(rec.status).toBe("stopped");
		} finally {
			runner.release();
		}
	});

	it("applies per-unit policy maxCostUsd to workflow node spawns", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		rt.state.config.sessionCostLimit = 5;
		const tightDir = join(cwd, "tight");
		const looseDir = join(cwd, "loose");
		mkdirSync(join(tightDir, ".pi", "brl-subagent"), { recursive: true });
		mkdirSync(looseDir, { recursive: true });
		writeFileSync(
			join(tightDir, ".pi", "brl-subagent", "policy.json"),
			JSON.stringify({ version: 1, maxCostUsd: 1 }),
		);
		const agents = new Map<string, BackgroundAgent>();
		const limits = new Map<string, number | undefined>();
		let seq = 0;
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `policy-node-${++seq}`;
				limits.set(spawn.cwd, spawn.effectiveSessionLimit);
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
					finalOutput: "ok",
					result: {
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 2, turns: 1 },
					},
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
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					graph: [
						{ id: "tight", task: "tight work", cwd: tightDir },
						{ id: "loose", task: "loose work", cwd: looseDir },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await waitFor(() => readWorkflowRecord(wfId)?.status === "completed");
			expect(limits.get(tightDir)).toBe(1);
			expect(limits.get(looseDir)).toBe(5);
		} finally {
			runner.release();
		}
	});

	it("persists dispatch caps, restores them on resume, and forwards resume overrides", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		const seen: Array<{ run?: number; tokens?: number }> = [];
		const agents = new Map<string, BackgroundAgent>();
		let seq = 0;
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				seen.push({ run: spawn.maxRunCostUsd, tokens: spawn.maxTokens });
				const id = `caps-node-${++seq}`;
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
					finalOutput: "ok",
					result: {
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 2, turns: 1 },
					},
				};
				agents.set(id, agent);
				return {
					identity: { id, description: agent.description, model: agent.model },
					monitoringDegraded: false,
				} as BackgroundAgentSpawnResult;
			},
			resolveStepModel: (_ctx, _step, global) => global,
			applyUnitShapeGuard: () => {},
			getSession: () => ctx as never,
		});
		const writeInterrupted = (id: string) => {
			const now = new Date().toISOString();
			writeWorkflowRecord({
				version: 1,
				id,
				kind: "graph",
				status: "interrupted",
				owner: { pid: 999999, startToken: "1" },
				createdAt: now,
				updatedAt: now,
				interruptedAt: now,
				dispatch: {
					cwd,
					gitMode: "none",
					gitModeExplicit: false,
					sandbox: "none",
					sandboxExplicit: false,
					sandboxNetwork: false,
					sandboxNetworkExplicit: false,
					completionNotify: "all",
					recoveryPosture: "offer",
					maxRunCostUsd: 2,
					maxTokens: 500,
				},
				nodes: [
					{
						id: "n1",
						index: 0,
						dependsOn: [],
						taskTemplate: "resume work",
						unitParams: {},
						status: "interrupted",
						attempts: 1,
					},
				],
			});
		};
		try {
			// New workflow snapshots its dispatch caps.
			const started = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					maxRunCostUsd: 2,
					maxTokens: 500,
					chain: [{ task: "fresh work" }],
				},
				defaultGuard,
			);
			expect(started.isError).toBeUndefined();
			const wfId = (started.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await waitFor(() => readWorkflowRecord(wfId)?.status === "completed");
			expect(seen[0]).toEqual({ run: 2, tokens: 500 });
			const record = readWorkflowRecord(wfId)!;
			expect(record.dispatch.maxRunCostUsd).toBe(2);
			expect(record.dispatch.maxTokens).toBe(500);
			await new Promise((r) => setTimeout(r, 20));

			// Resume restores the snapshot caps.
			writeInterrupted("wf-resumecaps1");
			const resumed = await runner.resumeWorkflow(pi as never, ctx as never, "wf-resumecaps1", {}, defaultGuard);
			expect(resumed.isError).toBeUndefined();
			await waitFor(() => readWorkflowRecord("wf-resumecaps1")?.status === "completed");
			expect(seen[1]).toEqual({ run: 2, tokens: 500 });
			await new Promise((r) => setTimeout(r, 20));

			// Resume overrides replace the restored caps.
			writeInterrupted("wf-resumecaps2");
			const overridden = await runner.resumeWorkflow(
				pi as never,
				ctx as never,
				"wf-resumecaps2",
				{ maxRunCostUsd: 3, maxTokens: 700 },
				defaultGuard,
			);
			expect(overridden.isError).toBeUndefined();
			await waitFor(() => readWorkflowRecord("wf-resumecaps2")?.status === "completed");
			expect(seen[2]).toEqual({ run: 3, tokens: 700 });
		} finally {
			runner.release();
		}
	});

	it("stops a node spawned during a mid-spawn session-cap breach", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		const stopAgent = vi.fn(async () => null);
		let resolveSpawn!: (v: BackgroundAgentSpawnResult) => void;
		let spawnStarted!: () => void;
		const spawnStartedPromise = new Promise<void>((r) => { spawnStarted = r; });
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: () => null,
				stopAgent,
			}),
			startBackgroundAgent: async (): Promise<BackgroundAgentSpawnResult> => {
				spawnStarted();
				return new Promise((r) => { resolveSpawn = r; });
			},
			resolveStepModel: (_ctx, _step, global) => global,
			applyUnitShapeGuard: () => {},
			getSession: () => ctx as never,
		});
		try {
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{ background: true, cwd, chain: [{ task: "Slow spawn" }] },
				defaultGuard,
			);
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await spawnStartedPromise;
			rt.state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
			resolveSpawn({
				identity: { id: "budget-midspawn-1", description: "step-1", model: "openai/gpt-4o" },
				monitoringDegraded: false,
			} as BackgroundAgentSpawnResult);
			await waitFor(() => stopAgent.mock.calls.length === 1);
			expect(stopAgent).toHaveBeenCalledWith("budget-midspawn-1");
			const rec = await waitFor(() => {
				const r = readWorkflowRecord(wfId);
				return r && r.status !== "running" ? r : undefined;
			});
			expect(rec.status).toBe("stopped");
			expect(rec.nodes[0].status).toBe("stopped");
		} finally {
			runner.release();
		}
	});

	it("wakes a workflow parked in waitForSlotOrStop on a session-cap breach", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		rt.state.config.sessionCostLimit = 100;
		const agents = new Map<string, BackgroundAgent>();
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = "slot-wait-a";
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "running",
					startedAt: Date.now(),
					task: spawn.task,
					model: spawn.model ?? "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
				};
				agents.set(id, agent);
				// Occupy both global slots while node a finishes, so b must wait in waitForSlotOrStop.
				rt.state.activeSubagents = 2;
				setTimeout(() => {
					agent.status = "completed";
					agent.completedAt = Date.now();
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
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					graph: [
						{ id: "a", task: "first" },
						{ id: "b", task: "second", dependsOn: ["a"] },
					],
				},
				defaultGuard,
			);
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await waitFor(() => readWorkflowRecord(wfId)?.nodes.find((n) => n.id === "a")?.status === "completed");
			await new Promise((r) => setTimeout(r, 30));
			rt.state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
			const rec = await waitFor(() => {
				const r = readWorkflowRecord(wfId);
				return r && r.status !== "running" ? r : undefined;
			});
			expect(rec.status).toBe("stopped");
			expect(rec.nodes.find((n) => n.id === "b")?.status).toBe("stopped");
		} finally {
			runner.release();
		}
	});

	it("records a per-run budget_exceeded node as failed with the record errorMessage", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		const agents = new Map<string, BackgroundAgent>();
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = "budget-node-1";
				const message = "Budget exceeded: maxRunCostUsd cap crossed (observed $0.1100 of $0.1000 limit).";
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "stopped",
					startedAt: Date.now(),
					completedAt: Date.now(),
					task: spawn.task,
					model: spawn.model ?? "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					error: message,
					errorCategory: "budget_exceeded",
					result: {
						exitCode: 1,
						messages: [],
						stderr: "",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.11, contextTokens: 2, turns: 1 },
						errorMessage: message,
						errorCategory: "budget_exceeded",
					},
				};
				agents.set(id, agent);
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
				{ background: true, cwd, chain: [{ task: "budget work" }] },
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			const rec = await waitFor(() => {
				const r = readWorkflowRecord(wfId);
				return r && r.status !== "running" ? r : undefined;
			});
			expect(rec.status).toBe("failed");
			expect(rec.errorMessage).toContain("Budget exceeded");
			expect(rec.nodes[0].status).toBe("failed");
			expect(rec.nodes[0].errorCategory).toBe("budget_exceeded");
		} finally {
			runner.release();
		}
	});
});
