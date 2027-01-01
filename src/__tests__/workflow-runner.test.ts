import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentTools } from "../agent-tools";
import * as eventBus from "../event-bus";
import type { BatchGuardContext } from "../mode-runners";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import { spawnBackgroundSession } from "../session-manager";
import { readWorkflowRecord, writeWorkflowRecord } from "../workflow-store";
import { createWorkflowRunner, formatWorkflowResult } from "../workflow-runner";
import type { BackgroundAgent, BackgroundAgentSpawnResult, SubagentEvent } from "../types";
import { createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const sdkMocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));
vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => "/tmp/brl-test-agentdir",
	createAgentSession: sdkMocks.createAgentSession,
	SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
	SettingsManager: { create: () => ({}) },
	DefaultResourceLoader: class {
		reload = vi.fn().mockResolvedValue(undefined);
		getExtensions = () => ({ extensions: [], errors: [] });
		constructor(_options: Record<string, unknown>) {}
	},
}));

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

	it("enforces global maxConcurrency across external agents and wakes on external settlement (P1-1)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		// Simulate 1 external background agent already occupying a slot.
		rt.state.activeSubagents = 1;

		const agents = new Map<string, BackgroundAgent>();
		const started: string[] = [];
		let seq = 0;

		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: async () => null,
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = `p1-1-${++seq}`;
				started.push(spawn.description ?? id);
				rt.state.activeSubagents += 1;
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
						{ id: "a", task: "Leaf A" },
						{ id: "b", task: "Leaf B" },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];

			await waitFor(() => started.length === 1);
			await new Promise((r) => setTimeout(r, 40));
			// With 1 external agent + 1 workflow node running, maxParallel=2 must block node 2.
			expect(started).toHaveLength(1);
			expect(rt.state.activeSubagents).toBe(2);

			// Free the external agent slot — workflow must wake and launch node 2.
			rt.state.activeSubagents -= 1;
			eventBus.emit({ type: "subagent:completed", agentId: "ext-agent", timestamp: Date.now() } as SubagentEvent);
			await waitFor(() => started.length === 2);

			for (const [id, agent] of agents) {
				agent.status = "completed";
				agent.completedAt = Date.now();
				agent.result = {
					exitCode: 0,
					messages: [],
					stderr: "",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 2, turns: 1 },
				};
				rt.state.activeSubagents = Math.max(0, rt.state.activeSubagents - 1);
				eventBus.emit({ type: "subagent:completed", agentId: id, timestamp: Date.now() } as SubagentEvent);
			}
			await waitFor(() => readWorkflowRecord(wfId)?.status === "completed");
		} finally {
			runner.release();
		}
	});

	it("skips completed nodes from policy validation and preserves chain step priority on resume (P1-2)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;

		// Repo policy forbids bash (used by already-completed step 1).
		const policyDir = join(cwd, ".pi", "brl-subagent");
		mkdirSync(policyDir, { recursive: true });
		writeFileSync(
			join(policyDir, "policy.json"),
			JSON.stringify({ version: 1, deniedTools: ["bash"] }),
		);

		const now = new Date().toISOString();
		writeWorkflowRecord({
			version: 1,
			id: "wf-resumepolicy1",
			kind: "chain",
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
			},
			nodes: [
				{
					id: "step-1",
					index: 0,
					dependsOn: [],
					taskTemplate: "Already finished with bash",
					unitParams: { tools: ["bash"] },
					status: "completed",
					attempts: 1,
					finalOutput: "step-1 done",
				},
				{
					id: "step-2",
					index: 1,
					dependsOn: ["step-1"],
					taskTemplate: "Read-only follow-up",
					unitParams: { tools: ["read"], priority: "high" as never },
					status: "interrupted",
					attempts: 1,
				},
			],
		});

		const agents = new Map<string, BackgroundAgent>();
		const seenPriorities: Array<string | undefined> = [];
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: async () => null,
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const id = "p1-2-step2";
				seenPriorities.push(spawn.priority);
				const agent: BackgroundAgent = {
					id,
					sessionId: "s-step2",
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
			const res = await runner.resumeWorkflow(pi as never, ctx as never, "wf-resumepolicy1", {}, defaultGuard);
			expect(res.isError).toBeUndefined();
			await waitFor(() => readWorkflowRecord("wf-resumepolicy1")?.status === "completed");
			expect(seenPriorities).toEqual(["high"]);
		} finally {
			runner.release();
		}
	});

	it("stops a newly spawned agent if stopWorkflow raced mid-spawn (P1-4)", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;

		let resolveSpawn!: (v: BackgroundAgentSpawnResult) => void;
		const stopAgent = vi.fn(async () => null);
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

			// Stop while startBackgroundAgent is still pending.
			const stopRes = await runner.stopWorkflow(wfId);
			expect(stopRes.isError).toBeUndefined();
			expect(stopAgent).not.toHaveBeenCalled();

			// Spawn now resolves — launchNode must immediately stop the child to prevent orphan.
			resolveSpawn({
				identity: { id: "orphan-check-1", description: "step-1", model: "openai/gpt-4o" },
				monitoringDegraded: false,
			} as BackgroundAgentSpawnResult);

			await waitFor(() => stopAgent.mock.calls.length === 1);
			expect(stopAgent).toHaveBeenCalledWith("orphan-check-1");
			await waitFor(() => readWorkflowRecord(wfId)?.status === "stopped");
		} finally {
			runner.release();
		}
	});

	it("surfaces all terminal leaves in multi-leaf dryRun graph wakes (P2-1)", async () => {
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
				stopAgent: async () => null,
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				const isA = spawn.description?.includes("left");
				const id = isA ? "leaf-a" : "leaf-b";
				const agent: BackgroundAgent = {
					id,
					sessionId: `s-${id}`,
					type: "workflow-node",
					description: spawn.description ?? id,
					status: "completed",
					startedAt: Date.now(),
					completedAt: Date.now(),
					task: spawn.task,
					model: "openai/gpt-4o",
					thinkingLevel: "medium",
					workflowId: spawn.workflowId,
					finalOutput: isA ? "left-out" : "right-out",
					result: {
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 2, turns: 1 },
						structuredOutput: isA ? { side: "left" } : { side: "right" },
						diffFiles: [{ path: isA ? "a.ts" : "b.ts", additions: 2, deletions: 0 }],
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

		execFileSync("git", ["init", "-b", "main"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd });
		writeFileSync(join(cwd, "init.txt"), "init\n");
		execFileSync("git", ["add", "init.txt"], { cwd });
		execFileSync("git", ["commit", "-m", "init"], { cwd });

		try {
			const res = await runner.startBackgroundWorkflow(
				pi as never,
				ctx as never,
				{
					background: true,
					cwd,
					dryRun: true,
					graph: [
						{ id: "left", task: "Do left" },
						{ id: "right", task: "Do right" },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			await waitFor(() => readWorkflowRecord(wfId)?.status === "completed");
			const wake = pi.sendMessage.mock.calls[0][0];
			expect(wake.content).toContain("left");
			expect(wake.content).toContain("right");
			expect(wake.content).toContain("a.ts");
			expect(wake.content).toContain("b.ts");
			expect(wake.details.diffFiles.map((d: { path: string }) => d.path).sort()).toEqual(["a.ts", "b.ts"]);
			expect(wake.details.workflowNodes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: "left", structuredOutput: { side: "left" } }),
					expect.objectContaining({ id: "right", structuredOutput: { side: "right" } }),
				]),
			);
		} finally {
			runner.release();
		}
	});

	it("accepts wf-* IDs via agent_id in get_subagent_result and stop_subagent (P1-5)", async () => {
		const now = new Date().toISOString();
		writeWorkflowRecord({
			version: 1,
			id: "wf-agentidalias1",
			kind: "chain",
			status: "completed",
			owner: { pid: process.pid, startToken: "1" },
			createdAt: now,
			updatedAt: now,
			dispatch: {
				cwd,
				gitMode: "none",
				gitModeExplicit: false,
				sandbox: "none",
				sandboxNetwork: false,
				completionNotify: "all",
				recoveryPosture: "offer",
			},
			nodes: [],
		});
		const stopWorkflow = vi.fn(async (id: string) => ({ text: `stopped ${id}` }));
		const tools = createAgentTools({ stopWorkflow });
		const getResTool = tools.find((t) => t.name === "get_subagent_result")!;
		const stopTool = tools.find((t) => t.name === "stop_subagent")!;

		const got = await getResTool.execute("c1", { agent_id: "wf-agentidalias1" }, undefined, undefined, {} as never);
		expect(got.isError).toBeUndefined();
		expect((got.content[0] as { text: string }).text).toContain("wf-agentidalias1");

		const stopped = await stopTool.execute("c2", { agent_id: "wf-agentidalias1" }, undefined, undefined, {} as never);
		expect(stopped.isError).toBeUndefined();
		expect(stopWorkflow).toHaveBeenCalledWith("wf-agentidalias1");
		expect((stopped.content[0] as { text: string }).text).toContain("stopped wf-agentidalias1");
	});

	it("propagates background worktree commitSha into downstream graph baseRef and parent refs (#714)", async () => {
		const env = createTempEnv("brl-wf-714", { withCwd: false });
		env.setUp();
		const repo = await createTempGitRepo("brl-wf-714-repo-");
		try {
			const pi = fakePi();
			const ctx = fakeCtx(repo);
			const seen: { a: string | null; b: string | null } = { a: null, b: null };
			sdkMocks.createAgentSession.mockImplementation(async (options: { cwd: string }) => ({
				session: {
					sessionId: "s",
					setSessionName: vi.fn(),
					prompt: vi.fn(async (text: string) => {
						if (text.includes("NODE_A")) writeFileSync(join(options.cwd, "a.txt"), "alpha\n");
						else if (text.includes("NODE_B")) writeFileSync(join(options.cwd, "b.txt"), "beta\n");
						else {
							seen.a = existsSync(join(options.cwd, "a.txt")) ? readFileSync(join(options.cwd, "a.txt"), "utf8") : null;
							seen.b = existsSync(join(options.cwd, "b.txt")) ? readFileSync(join(options.cwd, "b.txt"), "utf8") : null;
							writeFileSync(join(options.cwd, "join.txt"), `${seen.a ?? ""}${seen.b ?? ""}`);
						}
					}),
					abort: vi.fn(async () => {}),
					messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }],
				},
			}));
			const rt = createRuntime(pi as never);
			rt.state.config.defaultModel = "openai/gpt-4o";
			rt.state.config.maxParallel = 4;
			const spawns: Array<{ description?: string; worktreeBaseRef?: string; worktreeAdditionalParents?: { id: string; ref: string }[] }> = [];
			const runner = createWorkflowRunner(rt, {
				loadSessionManager: () => import("../session-manager"),
				startBackgroundAgent: async (_pi, _ctx, spawn) => {
					spawns.push(spawn);
					const agent = await spawnBackgroundSession(pi as never, ctx as never, { ...spawn });
					return {
						agent,
						identity: { id: agent.id, label: spawn.description, description: agent.description, task: agent.task, status: agent.status, model: agent.model },
						tailFailures: [],
					} as BackgroundAgentSpawnResult;
				},
				resolveStepModel: (_ctx, _step, global) => global,
				applyUnitShapeGuard: () => {},
				getSession: () => ctx as never,
			});
			try {
				const res = await runner.startBackgroundWorkflow(pi as never, ctx as never, {
					background: true, cwd: repo, gitMode: "worktree", worktreePolicy: "keep-branch",
					graph: [
						{ id: "a", task: "NODE_A write alpha" },
						{ id: "b", task: "NODE_B write beta" },
						{ id: "join", task: "NODE_JOIN read both", dependsOn: ["a", "b"] },
					],
				}, defaultGuard);
				expect(res.isError).toBeUndefined();
				const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
				const rec = await waitFor(() => {
					const r = readWorkflowRecord(wfId);
					return r?.status === "completed" ? r : undefined;
				});
				const nodeA = rec.nodes.find((n) => n.id === "a")!;
				const nodeB = rec.nodes.find((n) => n.id === "b")!;
				const nodeJoin = rec.nodes.find((n) => n.id === "join")!;
				expect(nodeA.commitSha).toBeTruthy();
				expect(nodeB.commitSha).toBeTruthy();
				const joinSpawn = spawns.find((s) => s.description === "graph:join")!;
				expect(joinSpawn.worktreeBaseRef).toBe(nodeA.commitSha);
				expect(joinSpawn.worktreeAdditionalParents).toEqual([{ id: "b", ref: nodeB.commitSha }]);
				expect(seen).toEqual({ a: "alpha\n", b: "beta\n" });
				expect(gitRun(repo, ["show", `${nodeJoin.workBranch}:join.txt`])).toBe("alpha\nbeta");
			} finally {
				runner.release();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			await env.tearDown();
		}
	});

	it("Policy v2 per-unit caps/runtime propagate and policy-adopted caps stay out of WorkflowDispatchSnapshot", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;

		const writePolicy = (dir: string, policy: unknown) => {
			mkdirSync(join(dir, ".pi", "brl-subagent"), { recursive: true });
			writeFileSync(join(dir, ".pi", "brl-subagent", "policy.json"), JSON.stringify(policy));
		};
		writePolicy(cwd, {
			version: 2,
			maxRunCostUsd: 2,
			maxTokens: 500,
			deniedReadPaths: [".env"],
			dlp: { mode: "redact" },
		});
		const tightDir = join(cwd, "tight-unit");
		const looseDir = join(cwd, "loose-unit");
		mkdirSync(tightDir, { recursive: true });
		mkdirSync(looseDir, { recursive: true });
		writePolicy(tightDir, {
			version: 2,
			maxRunCostUsd: 1,
			deniedWritePaths: ["secret/**"],
			dlp: { mode: "redact" },
		});
		writePolicy(looseDir, { version: 2, maxRunCostUsd: 3 });

		const agents = new Map<string, BackgroundAgent>();
		const spawns: Array<Record<string, unknown>> = [];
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
				spawns.push({
					maxRunCostUsd: spawn.maxRunCostUsd,
					maxTokens: spawn.maxTokens,
					policyRuntime: spawn.policyRuntime,
					sandbox: spawn.sandbox,
				});
				const id = `agent-v2-${++seq}`;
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
					finalOutput: "done",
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
					chain: [
						{ task: "tight work", cwd: tightDir, tools: ["read", "grep", "find", "ls"] },
						{ task: "loose work", cwd: looseDir, tools: ["read", "grep", "find", "ls"] },
					],
				},
				defaultGuard,
			);
			expect(res.isError).toBeUndefined();
			const wfId = (res.content[0] as { text: string }).text.match(/wf-[a-f0-9]+/)![0];
			const record = await waitFor(() => {
				const rec = readWorkflowRecord(wfId);
				return rec?.status === "completed" ? rec : undefined;
			});
			expect(record.dispatch.maxRunCostUsd).toBeUndefined();
			expect(record.dispatch.maxTokens).toBeUndefined();
			expect(record.nodes.every((node) => (node.unitParams as Record<string, unknown>).maxRunCostUsd === undefined)).toBe(true);
			expect(spawns).toHaveLength(2);
			expect(spawns.find((spawn) => spawn.maxRunCostUsd === 1)).toBeDefined();
			expect(spawns.find((spawn) => spawn.maxRunCostUsd === 3)).toBeDefined();
			const tightSpawn = spawns.find((spawn) => spawn.maxRunCostUsd === 1)!;
			expect((tightSpawn.policyRuntime as { deniedWritePaths?: string[] }).deniedWritePaths).toEqual(["secret/**"]);
			expect((tightSpawn.policyRuntime as { dlp?: { mode?: string } }).dlp?.mode).toBe("redact");
			expect(tightSpawn.sandbox).toBe("none");
		} finally {
			runner.release();
		}
	});

	it("resumes an interrupted workflow after policy budget tightening without an explicit-cap conflict", async () => {
		const pi = fakePi();
		const ctx = fakeCtx(cwd);
		const rt = createRuntime(pi as never);
		rt.state.config.defaultModel = "openai/gpt-4o";
		rt.state.config.maxParallel = 2;
		mkdirSync(join(cwd, ".pi", "brl-subagent"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "brl-subagent", "policy.json"),
			JSON.stringify({ version: 2, maxRunCostUsd: 1, maxTokens: 100 }),
		);
		const now = new Date().toISOString();
		writeWorkflowRecord({
			version: 1,
			id: "wf-policyresume01",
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
					taskTemplate: "do work",
					unitParams: { tools: ["read", "grep", "find", "ls"] },
					status: "interrupted",
					attempts: 1,
				},
			],
		});

		const agents = new Map<string, BackgroundAgent>();
		const seenSpawns: Array<{ maxRunCostUsd?: number; maxTokens?: number; policyRuntime?: unknown }> = [];
		const runner = createWorkflowRunner(rt, {
			loadSessionManager: async () => ({
				spawnBackgroundSession: vi.fn(),
				setAgentFinalOutput: vi.fn(),
				extractFinalOutput: () => "",
				getAgent: (id: string) => agents.get(id) ?? null,
				stopAgent: vi.fn(async () => null),
			}),
			startBackgroundAgent: async (_pi, _ctx, spawn): Promise<BackgroundAgentSpawnResult> => {
				seenSpawns.push({
					maxRunCostUsd: spawn.maxRunCostUsd,
					maxTokens: spawn.maxTokens,
					policyRuntime: spawn.policyRuntime,
				});
				const id = `agent-resume-v2-${seenSpawns.length}`;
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
					finalOutput: "resumed ok",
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
			const res = await runner.resumeWorkflow(pi as never, ctx as never, "wf-policyresume01", {}, defaultGuard);
			expect(res.isError).toBeUndefined();
			await waitFor(() => readWorkflowRecord("wf-policyresume01")?.status === "completed");
			expect(seenSpawns).toEqual([
				expect.objectContaining({ maxRunCostUsd: 1, maxTokens: 100 }),
			]);
		} finally {
			runner.release();
		}
	});
});
