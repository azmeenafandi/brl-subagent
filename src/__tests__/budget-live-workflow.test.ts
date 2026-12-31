/**
 * Issue #737 F13 — durable background workflow halts remaining waves/nodes on a
 * session-cap breach (no node beyond the breach spawns).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as eventBus from "../event-bus";
import type { BatchGuardContext } from "../mode-runners";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import { readWorkflowRecord } from "../workflow-store";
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
});
