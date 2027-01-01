/**
 * Issue #704 Milestone 1 Unit 2 — pre-spawn policy wiring and falsifier tests.
 *
 * Drives the REAL delegate_task handler through initExtension with the runner and
 * background spawn stubbed. Verifies the five epic falsifiers plus byte-identical
 * no-policy behavior.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveRetryParams } from "../history";
import { CUSTOM_ENTRY_TYPES, type SubagentRun } from "../types";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const h = vi.hoisted(() => ({
	runSubagent: vi.fn(),
	getPiInvocation: vi.fn(),
	spawnBackgroundSession: vi.fn(),
	spawnSeq: 0,
}));

vi.mock("../runner", () => ({
	usageGroupsFrom: vi.fn(() => []),
	usageGroupsFromSession: vi.fn(() => []),
	sumUsageGroups: vi.fn(() => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })),
	runSubagent: h.runSubagent,
	cleanupTempDirs: vi.fn(async () => 0),
	getPiInvocation: h.getPiInvocation,
	accumulateUsage: vi.fn(),
	parseSubagentLine: vi.fn(),
}));

vi.mock("../session-manager", async (importOriginal) => ({
	...(await importOriginal<typeof import("../session-manager")>()),
	spawnBackgroundSession: h.spawnBackgroundSession,
}));

vi.mock("../sandbox-os", async (importOriginal) => ({
	...(await importOriginal<typeof import("../sandbox-os")>()),
	probeOsSandbox: vi.fn(() => ({
		ok: true,
		tier: "os",
		binaryPath: "/usr/bin/bwrap",
		detail: "stub",
	})),
}));

vi.mock("../sandbox-docker", async (importOriginal) => ({
	...(await importOriginal<typeof import("../sandbox-docker")>()),
	probeDockerSandbox: vi.fn(() => ({
		ok: true,
		tier: "docker",
		binaryPath: "/usr/bin/docker",
		detail: "stub",
	})),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class DynamicBorder {}
	const getMarkdownTheme = () => ({});
	return { DynamicBorder, getMarkdownTheme };
});

vi.mock("@earendil-works/pi-tui", () => {
	class Container {}
	class SelectList {}
	class Spacer {}
	class Text {}
	class Markdown {}
	return { Container, SelectList, Spacer, Text, Markdown };
});

import initExtension from "../index";
import { probeDockerSandbox } from "../sandbox-docker";

const GLOBAL_MODEL = { provider: "test", id: "test-model" };
const MODEL_STR = `${GLOBAL_MODEL.provider}/${GLOBAL_MODEL.id}`;
const env = createTempEnv("brl-policy-wiring");
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

type Entry = { type: string; customType?: string; data?: unknown };
let entries: Entry[] = [];
let tool: ToolEntry;
let sessionStartHandler:
	| ((event: unknown, ctx: Record<string, unknown>) => Promise<void>)
	| undefined;

interface ToolEntry {
	name: string;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: unknown,
	) => Promise<{
		content: Array<{ type: string; text: string }>;
		details?: unknown;
		isError?: boolean;
	}>;
}

function makeResult() {
	return {
		messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], model: MODEL_STR }],
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001, contextTokens: 0, turns: 1 },
		exitCode: 0,
		stderr: "",
		model: MODEL_STR,
		stopReason: "end_turn",
		errorCategory: "unknown",
	};
}

function makeFakeAgent(p: { task?: string; description?: string; model?: string; thinkingLevel?: string }) {
	h.spawnSeq += 1;
	return {
		id: `bg-policy-${h.spawnSeq}`,
		sessionId: `sess-bg-policy-${h.spawnSeq}`,
		type: "general-purpose",
		description: p.description ?? "",
		status: "running",
		startedAt: 1_700_000_000_000 + h.spawnSeq,
		task: p.task ?? "",
		model: p.model ?? MODEL_STR,
		thinkingLevel: p.thinkingLevel ?? "medium",
	};
}

function setupExtension(): ToolEntry {
	const registeredTools = new Map<string, ToolEntry>();
	const mockPi = {
		registerTool: (t: ToolEntry) => registeredTools.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (event: string, handler: (_event: unknown, ctx: Record<string, unknown>) => Promise<void>) => {
			if (event === "session_start") sessionStartHandler = handler;
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
		},
		appendUsage: vi.fn(),
		sendMessage: () => {},
		ctx: { getState: () => undefined, setState: () => {} },
	};
	initExtension(mockPi as never);
	const toolEntry = registeredTools.get("delegate_task");
	if (!toolEntry) throw new Error("delegate_task tool not registered");
	return toolEntry;
}

function makeCtx() {
	return {
		cwd: env.testCwd,
		model: GLOBAL_MODEL,
		modelRegistry: {
			find: (provider: string, id: string) =>
				`${provider}/${id}` === MODEL_STR ? { provider, id } : undefined,
			hasConfiguredAuth: () => true,
		},
		getSystemPrompt: () => "You are a helpful assistant.",
		ui: {
			notify: () => {},
			setStatus: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: {
			getEntries: () => entries as unknown[],
			appendCustomEntry: (customType: string, data: unknown) => {
				entries.push({ type: "custom", customType, data });
			},
		},
		hasUI: false,
	};
}

type Ctx = ReturnType<typeof makeCtx>;

/** Seed session config through the real session_start restore path. */
async function startSession(config: Record<string, unknown>): Promise<void> {
	const ctx = makeCtx();
	const stateEntry = { type: "custom", customType: CUSTOM_ENTRY_TYPES.state, data: config };
	ctx.sessionManager.getEntries = () => [stateEntry, ...entries] as unknown[];
	ctx.sessionManager.appendCustomEntry = (customType: string, data: unknown) => {
		entries.push({ type: "custom", customType, data });
	};
	if (sessionStartHandler) await sessionStartHandler({}, ctx as never);
}

function textOf(result: { content: Array<{ type: string; text: string }> }): string {
	return result.content.map((c) => c.text).join("\n");
}

function execute(params: Record<string, unknown>, ctx: Ctx = makeCtx()) {
	return tool.execute("call-policy", params, undefined, undefined, ctx);
}

async function executeBg(params: Record<string, unknown>, ctx: Ctx = makeCtx()) {
	vi.useFakeTimers();
	try {
		return await execute(params, ctx);
	} finally {
		vi.clearAllTimers();
		vi.useRealTimers();
	}
}

function hostPolicyPath(): string {
	return join(env.baseDir, "agent", "brl-subagent", "policy.json");
}

function repoPolicyPath(): string {
	return join(env.testCwd, ".pi", "brl-subagent", "policy.json");
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
	chmodSync(path, 0o644);
}

function writePolicy(target: "host" | "repo", value: unknown): void {
	writeJson(target === "host" ? hostPolicyPath() : repoPolicyPath(), value);
}

const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "policy-wiring",
	GIT_AUTHOR_EMAIL: "policy-wiring@example.invalid",
	GIT_COMMITTER_NAME: "policy-wiring",
	GIT_COMMITTER_EMAIL: "policy-wiring@example.invalid",
};

/** One real git init+commit per file; each test gets a cheap copy of `.git`. */
let gitTemplateDir: string | undefined;

function initGitRepo(dir: string): void {
	if (gitTemplateDir === undefined) {
		gitTemplateDir = mkdtempSync(join(tmpdir(), "brl-policy-wiring-git-"));
		execFileSync("git", ["init", "-q", "-b", "main"], {
			cwd: gitTemplateDir,
			stdio: "ignore",
			env: GIT_ENV,
		});
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], {
			cwd: gitTemplateDir,
			stdio: "ignore",
			env: GIT_ENV,
		});
	}
	cpSync(join(gitTemplateDir, ".git"), join(dir, ".git"), { recursive: true });
}

function runs(): SubagentRun[] {
	return entries
		.filter((e) => e.type === "custom" && e.customType === CUSTOM_ENTRY_TYPES.run)
		.map((e) => e.data as SubagentRun);
}

function scratchRunCount(): number {
	const dir = join(env.scratchRoot, "runs");
	return existsSync(dir) ? readdirSync(dir).length : 0;
}

function seedFailedRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "retry-policy-source",
		task: "retry me",
		label: "retry",
		status: "failed",
		model: MODEL_STR,
		thinkingLevel: "medium",
		startedAt: "2026-12-25T00:00:00.000Z",
		finishedAt: "2026-12-25T00:00:01.000Z",
		originalParams: { background: false, model: MODEL_STR, timeout: 5000 },
		...overrides,
	};
}

beforeEach(() => {
	env.setUp();
	process.env.PI_CODING_AGENT_DIR = join(env.baseDir, "agent");
	entries = [];
	sessionStartHandler = undefined;
	h.spawnSeq = 0;
	h.runSubagent.mockReset();
	h.runSubagent.mockResolvedValue(makeResult());
	h.getPiInvocation.mockReset();
	h.getPiInvocation.mockReturnValue({ command: process.execPath, args: [] });
	h.spawnBackgroundSession.mockReset();
	h.spawnBackgroundSession.mockImplementation(async (_pi: unknown, _ctx: unknown, p: Parameters<typeof makeFakeAgent>[0]) =>
		makeFakeAgent(p),
	);
	tool = setupExtension();
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
});

afterAll(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	if (gitTemplateDir !== undefined) {
		rmSync(gitTemplateDir, { recursive: true, force: true });
		gitTemplateDir = undefined;
	}
	await env.tearDown();
});

describe("policy wiring falsifiers (#704 Unit 2)", () => {
	it("falsifier 1: repo policy cannot weaken any host ceiling", async () => {
		writePolicy("host", {
			version: 1,
			deniedTools: ["bash"],
			allowSandboxNetwork: false,
		});
		writePolicy("repo", {
			version: 1,
			allowedTools: ["read", "bash"],
			allowSandboxNetwork: true,
		});

		const toolDenied = await execute({
			task: "inspect the tree",
			background: false,
			tools: ["read", "bash"],
		});
		expect(toolDenied.isError).toBe(true);
		expect(textOf(toolDenied)).toContain("'deniedTools' (host)");
		expect(runs()).toHaveLength(0);
		expect(h.runSubagent).not.toHaveBeenCalled();

		const networkDenied = await execute({
			task: "inspect the tree",
			background: false,
			tools: ["read"],
			sandboxNetwork: true,
		});
		expect(networkDenied.isError).toBe(true);
		expect(textOf(networkDenied)).toContain("'allowSandboxNetwork' (host)");
		expect(runs()).toHaveLength(0);
		expect(scratchRunCount()).toBe(0);
	});

	it("falsifier 2: malformed or untrusted policy fails closed pre-spawn", async () => {
		mkdirSync(dirname(repoPolicyPath()), { recursive: true });
		writeFileSync(repoPolicyPath(), "{ not json");
		const malformed = await execute({ task: "do work", background: false });
		expect(malformed.isError).toBe(true);
		expect(textOf(malformed)).toContain("repo policy");
		expect(textOf(malformed)).toContain(repoPolicyPath());
		expect(runs()).toHaveLength(0);
		expect(scratchRunCount()).toBe(0);

		writePolicy("repo", { version: 1, minSandox: "os" });
		const unknownKey = await execute({ task: "do work", background: false });
		expect(unknownKey.isError).toBe(true);
		expect(textOf(unknownKey)).toContain("unknown top-level key");
		expect(textOf(unknownKey)).toContain("repo policy");

		rmSync(repoPolicyPath(), { force: true });
		writePolicy("host", { version: 3 });
		const badVersion = await execute({ task: "do work", background: false });
		expect(badVersion.isError).toBe(true);
		expect(textOf(badVersion)).toContain("host policy");
		expect(h.runSubagent).not.toHaveBeenCalled();
	});

	it("falsifier 3: explicit conflict refuses loudly with tier + rule and zero artifacts", async () => {
		writePolicy("repo", { version: 1, minSandboxForWrites: "os" });
		const refused = await execute({
			task: "write a file",
			background: false,
			tools: ["write"],
			sandbox: "none",
		});
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toContain("'minSandboxForWrites' (repo)");
		expect(textOf(refused)).toContain("explicitly requested 'none'");
		expect(runs()).toHaveLength(0);
		expect(scratchRunCount()).toBe(0);
		expect(h.runSubagent).not.toHaveBeenCalled();

		writePolicy("host", { version: 1, allowSandboxNetwork: false });
		const netRefused = await execute({
			task: "read only",
			background: false,
			tools: ["read"],
			sandboxNetwork: true,
		});
		expect(netRefused.isError).toBe(true);
		expect(textOf(netRefused)).toContain("'allowSandboxNetwork' (host)");
		expect(h.runSubagent).not.toHaveBeenCalled();
	});

	it("falsifier 4: minSandboxForWrites confines write-capable tasks and leaves read-only/stripped tasks unsandboxed", async () => {
		writePolicy("repo", { version: 1, minSandboxForWrites: "os" });

		const readOnly = await execute({
			task: "read the docs",
			background: false,
			tools: ["read", "grep", "find", "ls"],
		});
		expect(readOnly.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(h.runSubagent.mock.calls[0][16]).toBeUndefined();
		expect(runs()[0].sandbox).toBeUndefined();
		expect(runs()[0].policy?.effective.sandbox).toBe("none");

		h.runSubagent.mockClear();
		const writeCapable = await execute({
			task: "run the tests",
			background: false,
			tools: ["read", "bash"],
		});
		expect(writeCapable.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(h.runSubagent.mock.calls[0][16]).toMatchObject({ sandbox: "os" });
		const writeRun = runs().at(-1)!;
		expect(writeRun.sandbox).toBe("os");
		expect(writeRun.policy?.effective.sandbox).toBe("os");
		expect(textOf(writeCapable)).toContain("minSandboxForWrites (repo)");

		h.runSubagent.mockClear();
		writePolicy("repo", {
			version: 1,
			minSandboxForWrites: "os",
			deniedTools: ["write", "edit", "bash"],
		});
		const stripped = await execute({ task: "plain work", background: false });
		expect(stripped.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(h.runSubagent.mock.calls[0][16]).toBeUndefined();
	});

	it("allowedTools blocks a caller-supplied submit_output unless outputSchema registers the internal sink", async () => {
		writePolicy("repo", { version: 1, allowedTools: ["read"] });
		const schema = {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			additionalProperties: false,
		};
		const withoutSchema = await execute({
			task: "inspect the tree",
			background: false,
			tools: ["read", "submit_output"],
		});
		expect(withoutSchema.isError).toBe(true);
		expect(textOf(withoutSchema)).toContain("'allowedTools'");
		expect(textOf(withoutSchema)).toContain("'submit_output'");
		expect(h.runSubagent).not.toHaveBeenCalled();

		const foreground = await execute({
			task: "inspect the tree",
			background: false,
			tools: ["read", "submit_output"],
			outputSchema: schema,
		});
		expect(foreground.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);

		h.spawnBackgroundSession.mockClear();
		const background = await executeBg({
			task: "inspect the tree",
			background: true,
			tools: ["read", "submit_output"],
			outputSchema: schema,
		});
		expect(background.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);
	});

	it("exempts submit_output at the mode gate only from active per-unit schemas, keeping mixed/no-schema units refused", async () => {
		writePolicy("repo", { version: 1, allowedTools: ["read"] });
		const schema = {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			additionalProperties: false,
		};

		const chain = await execute({
			tools: ["read", "submit_output"],
			chain: [{ task: "step one", outputSchema: schema }],
		});
		expect(chain.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);

		h.runSubagent.mockClear();
		const graph = await execute({
			tools: ["read", "submit_output"],
			graph: [{ id: "n1", task: "node one", dependsOn: [], outputSchema: schema }],
		});
		expect(graph.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);

		h.spawnBackgroundSession.mockClear();
		const backgroundTasks = await executeBg({
			background: true,
			tools: ["read", "submit_output"],
			tasks: [{ task: "task one", outputSchema: schema }],
		});
		expect(backgroundTasks.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);

		h.runSubagent.mockClear();
		const noSchema = await execute({
			tools: ["read", "submit_output"],
			chain: [{ task: "step one" }],
		});
		expect(noSchema.isError).toBe(true);
		expect(textOf(noSchema)).toContain("'allowedTools'");
		expect(textOf(noSchema)).toContain("'submit_output'");
		expect(h.runSubagent).not.toHaveBeenCalled();

		const mixed = await execute({
			tools: ["read", "submit_output"],
			chain: [{ task: "step one", outputSchema: schema }, { task: "step two" }],
		});
		expect(mixed.isError).toBe(true);
		expect(textOf(mixed)).toContain('Step 2 ("step two")');
		expect(textOf(mixed)).toContain("'submit_output'");
		expect(h.runSubagent).not.toHaveBeenCalled();
	});

	it("falsifier 5: policy-refused background/batch leaves zero artifacts and retry re-evaluates live policy", async () => {
		writePolicy("repo", { version: 1, deniedModels: ["test/*"] });
		const bgRefused = await executeBg({ task: "audit", background: true });
		expect(bgRefused.isError).toBe(true);
		expect(textOf(bgRefused)).toContain("'deniedModels' (repo)");
		expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
		expect(runs()).toHaveLength(0);
		expect(scratchRunCount()).toBe(0);

		h.spawnBackgroundSession.mockClear();
		writePolicy("repo", { version: 1, deniedTools: ["bash"] });
		const fanOutRefused = await executeBg({
			background: true,
			tasks: [{ task: "run tests", tools: ["bash"] }],
		});
		expect(fanOutRefused.isError).toBe(true);
		expect(textOf(fanOutRefused)).toContain("'deniedTools'");
		expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
		expect(runs()).toHaveLength(0);

		// Retry re-evaluates live policy: strict ceiling refuses, then relaxing it
		// lets the retry run from the recorded declared params.
		entries = [{ type: "custom", customType: CUSTOM_ENTRY_TYPES.run, data: seedFailedRun() }];
		writePolicy("repo", { version: 1, maxTimeoutMs: 1000 });
		const retryRefused = await execute({ retryRunId: "retry-policy-source", background: false });
		expect(retryRefused.isError).toBe(true);
		expect(textOf(retryRefused)).toContain("'maxTimeoutMs' (repo)");
		expect(textOf(retryRefused)).toContain("5000ms");
		expect(runs()).toHaveLength(1);
		expect(h.runSubagent).not.toHaveBeenCalled();

		writePolicy("repo", { version: 1, maxTimeoutMs: 10000 });
		const retryAllowed = await execute({ retryRunId: "retry-policy-source", background: false });
		expect(retryAllowed.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(h.runSubagent.mock.calls[0][8]).toBe(5000);
		const retryRuns = runs().filter((r) => r.id !== "retry-policy-source");
		expect(retryRuns).toHaveLength(2);
		expect(retryRuns[0].policy?.effective.timeout).toBe(5000);
	});

	it("enforces maxCostUsd and maxDepth ceilings and routes requiredGitModeForWrites through worktree preflight", async () => {
		writePolicy("repo", { version: 1, maxDepth: 0 });
		const depthRefused = await execute({ task: "do work", background: false });
		expect(depthRefused.isError).toBe(true);
		expect(textOf(depthRefused)).toContain("Cannot delegate further");
		expect(h.runSubagent).not.toHaveBeenCalled();

		writePolicy("repo", { version: 1, maxCostUsd: 0.01 });
		const costRefused = await execute({ task: "do work", background: false });
		expect(costRefused.isError).toBe(true);
		expect(textOf(costRefused)).toContain("session cost limit reached");
		expect(textOf(costRefused)).toContain("$0.01 limit");
		expect(h.runSubagent).not.toHaveBeenCalled();

		writePolicy("repo", { version: 1, requiredGitModeForWrites: "worktree" });
		const worktreeRefused = await execute({
			task: "write a file",
			background: false,
			tools: ["write"],
		});
		expect(worktreeRefused.isError).toBe(true);
		expect(textOf(worktreeRefused)).toContain("requires a git repository");
		expect(h.runSubagent).not.toHaveBeenCalled();
		expect(runs()).toHaveLength(0);
	});

	it("noBuiltinTools cannot evade minSandboxForWrites or allowedTools narrowing", async () => {
		writePolicy("repo", { version: 1, minSandboxForWrites: "os" });
		const result = await execute({ task: "work with extensions", background: false, noBuiltinTools: true });
		expect(result.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(runs()[0].sandbox).toBe("os");
		expect(runs()[0].policy?.effective.sandbox).toBe("os");

		h.runSubagent.mockClear();
		writePolicy("repo", { version: 1, allowedTools: ["read"] });
		const narrowed = await execute({ task: "extension work", background: false, noBuiltinTools: true });
		expect(narrowed.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(runs().at(-1)?.policy?.effective.tools).toEqual([]);
	});

	it("refuses an explicit timeout >= 2^31 normalized to undefined instead of clamping it", async () => {
		writePolicy("repo", { version: 1, maxTimeoutMs: 600_000 });
		const result = await execute({
			task: "over-ceiling timeout",
			background: false,
			timeout: 2 ** 31,
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("'maxTimeoutMs' (repo)");
		expect(textOf(result)).toContain(`${2 ** 31}ms`);
		expect(h.runSubagent).not.toHaveBeenCalled();
		expect(runs()).toHaveLength(0);
	});

	it("background depth gate respects min(config.maxSubagentDepth, policy.maxDepth)", async () => {
		const previous = process.env.BRL_SUBAGENT_DEPTH;
		process.env.BRL_SUBAGENT_DEPTH = "1";
		try {
			await startSession({ maxSubagentDepth: 1 });
			writePolicy("repo", { version: 1, maxDepth: 5 });
			const single = await executeBg({ task: "bg work", background: true });
			expect(single.isError).toBe(true);
			expect(textOf(single)).toContain("Cannot delegate further");
			expect(h.spawnBackgroundSession).not.toHaveBeenCalled();

			const fanOut = await executeBg({
				background: true,
				tasks: [{ task: "fanout work", label: "one" }],
			});
			expect(fanOut.isError).toBe(true);
			expect(textOf(fanOut)).toContain("Cannot delegate further");
			expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete process.env.BRL_SUBAGENT_DEPTH;
			else process.env.BRL_SUBAGENT_DEPTH = previous;
		}
	});

	it("chain acquireSlot applies a unit repo's stricter maxConcurrency", async () => {
		await startSession({ maxParallel: 4, approvalMode: "writes" });
		const unitDir = join(env.testCwd, "unit-repo");
		mkdirSync(unitDir, { recursive: true });
		writeJson(join(unitDir, ".pi", "brl-subagent", "policy.json"), {
			version: 1,
			maxConcurrency: 1,
		});
		// Occupy the one allowed foreground slot with a live background run.
		const active = await executeBg({ task: "keep active", background: true });
		expect(active.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);

		const controller = new AbortController();
		const pending = tool.execute(
			"call-chain-policy",
			{ chain: [{ task: "step", cwd: unitDir }], background: false },
			controller.signal,
			undefined,
			makeCtx(),
		);
		await new Promise((resolve) => setTimeout(resolve, 25));
		controller.abort();
		const result = await pending;
		expect(textOf(result)).toContain("Chain cancelled while waiting for concurrency slot");
		expect(h.runSubagent).not.toHaveBeenCalled();
	});

	it("applies per-unit policy maxCostUsd to foreground multi-unit dispatches and background fan-out", async () => {
		await startSession({ maxParallel: 4, approvalMode: "writes", sessionCostLimit: 5 });
		const tightDir = join(env.testCwd, "unit-tight");
		const looseDir = join(env.testCwd, "unit-loose");
		mkdirSync(tightDir, { recursive: true });
		mkdirSync(looseDir, { recursive: true });
		writeJson(join(tightDir, ".pi", "brl-subagent", "policy.json"), {
			version: 1,
			maxCostUsd: 1,
		});
		const foregroundLimits = () =>
			h.runSubagent.mock.calls.map(
				(call) => (call[18] as { effectiveSessionLimit: number }).effectiveSessionLimit,
			);

		const parallel = await execute({
			background: false,
			tasks: [
				{ task: "tight unit", cwd: tightDir },
				{ task: "loose unit", cwd: looseDir },
			],
		});
		expect(parallel.isError).toBeFalsy();
		expect(foregroundLimits()).toEqual([1, 5]);
		h.runSubagent.mockClear();

		const chain = await execute({
			background: false,
			chain: [
				{ task: "tight unit", cwd: tightDir },
				{ task: "loose unit", cwd: looseDir },
			],
		});
		expect(chain.isError).toBeFalsy();
		expect(foregroundLimits()).toEqual([1, 5]);
		h.runSubagent.mockClear();

		const graph = await execute({
			background: false,
			graph: [
				{ id: "a", task: "tight unit", cwd: tightDir },
				{ id: "b", task: "loose unit", cwd: looseDir },
			],
		});
		expect(graph.isError).toBeFalsy();
		expect(foregroundLimits().sort((a, b) => a - b)).toEqual([1, 5]);

		h.spawnBackgroundSession.mockClear();
		const fanOut = await executeBg({
			background: true,
			tasks: [
				{ task: "tight unit", cwd: tightDir },
				{ task: "loose unit", cwd: looseDir },
			],
		});
		expect(fanOut.isError).toBeFalsy();
		const spawnLimits = h.spawnBackgroundSession.mock.calls.map(
			(call) => (call[2] as { effectiveSessionLimit?: number }).effectiveSessionLimit,
		);
		expect(spawnLimits).toEqual([1, 5]);
	});

	it("unit retry re-adopts a policy floor instead of restoring a config-derived sandbox as explicit", async () => {
		await startSession({ sandbox: "os", approvalMode: "writes" });
		writePolicy("repo", { version: 1, minSandbox: "docker" });
		const initial = await execute({
			background: false,
			tasks: [{ task: "unit work", label: "unit" }],
		});
		expect(initial.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		const unitRun = runs().at(-1)!;
		expect(unitRun.sandbox).toBe("docker");
		expect(unitRun.policy?.effective.sandbox).toBe("docker");
		expect(unitRun.originalParams?.sandbox).toBeUndefined();

		h.runSubagent.mockClear();
		const retried = await execute({ retryRunId: unitRun.id, background: false });
		expect(retried.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(runs().at(-1)?.sandbox).toBe("docker");
	});

	it("background fan-out retry snapshot preserves only an explicitly declared sandbox", async () => {
		await startSession({ sandbox: "os", approvalMode: "writes" });
		const derived = await executeBg({
			background: true,
			tasks: [{ task: "unit work", label: "unit" }],
		});
		expect(derived.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);
		const derivedSpawn = h.spawnBackgroundSession.mock.calls[0][2] as {
			originalParams?: Record<string, unknown>;
		};
		expect(derivedSpawn.originalParams?.sandbox).toBeUndefined();

		h.spawnBackgroundSession.mockClear();
		const explicit = await executeBg({
			background: true,
			sandbox: "os",
			tasks: [{ task: "unit work", label: "unit" }],
		});
		expect(explicit.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);
		const explicitSpawn = h.spawnBackgroundSession.mock.calls[0][2] as {
			originalParams?: Record<string, unknown>;
		};
		expect(explicitSpawn.originalParams?.sandbox).toBe("os");
	});

	it("keeps no-policy behavior byte-identical (no policy record or note)", async () => {
		const result = await execute({
			task: "read the docs",
			background: false,
			tools: ["read"],
			timeout: 5000,
		});
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).not.toContain("[policy applied]");
		expect(runs()[0].policy).toBeUndefined();
		expect(h.runSubagent.mock.calls[0][8]).toBe(5000);
	});

	it("keeps enforcing policy.maxTimeoutMs when a high-thinking foreground batch unit drops its timeout", async () => {
		writeFileSync(
			join(env.testCwd, "package.json"),
			JSON.stringify({ name: "process-checks-fixture", "brl-subagent": { processChecks: true } }),
		);
		writePolicy("repo", { version: 1, maxTimeoutMs: 60_000 });

		const parallel = await execute({
			background: false,
			tasks: [
				{
					task: "dispatch: probe\nparallel unit",
					label: "high-unit",
					thinkingLevel: "high",
					timeout: 5_000,
				},
			],
		});
		expect(parallel.isError).toBeFalsy();
		expect(h.runSubagent.mock.calls[0][8]).toBe(60_000);

		h.runSubagent.mockClear();
		const chain = await execute({
			background: false,
			chain: [
				{
					task: "dispatch: probe\nchain unit",
					thinkingLevel: "high",
					timeout: 5_000,
				},
			],
		});
		expect(chain.isError).toBeFalsy();
		expect(h.runSubagent.mock.calls[0][8]).toBe(60_000);

		h.runSubagent.mockClear();
		const graph = await execute({
			background: false,
			graph: [
				{
					id: "n1",
					task: "dispatch: probe\ngraph unit",
					thinkingLevel: "high",
					timeout: 5_000,
				},
			],
		});
		expect(graph.isError).toBeFalsy();
		expect(h.runSubagent.mock.calls[0][8]).toBe(60_000);
	});

	it("background fan-out adopts worktree under requiredGitModeForWrites branch", async () => {
		initGitRepo(env.testCwd);
		writePolicy("repo", { version: 1, requiredGitModeForWrites: "branch" });
		const result = await executeBg({
			background: true,
			tasks: [{ task: "unit work", label: "one" }],
		});
		expect(result.isError).toBeFalsy();
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(1);
		const spawn = h.spawnBackgroundSession.mock.calls[0][2] as { gitMode?: string };
		expect(spawn.gitMode).toBe("worktree");
	});

	it("wakes a queued foreground dispatch when a background run releases its slot", async () => {
		await startSession({ maxParallel: 4, approvalMode: "writes" });
		const unitDir = join(env.testCwd, "unit-repo-wake");
		mkdirSync(unitDir, { recursive: true });
		writeJson(join(unitDir, ".pi", "brl-subagent", "policy.json"), {
			version: 1,
			maxConcurrency: 1,
		});
		let bgAgent: Record<string, unknown> | undefined;
		h.spawnBackgroundSession.mockImplementation(async (_pi: unknown, _ctx: unknown, p: Parameters<typeof makeFakeAgent>[0]) => {
			bgAgent = {
				...makeFakeAgent(p),
				finalOutput: "done",
				_sessionRef: { messages: [], getSessionStats: () => ({ tokens: { input: 0, output: 0 } }) },
			};
			return bgAgent;
		});
		vi.useFakeTimers();
		const controller = new AbortController();
		try {
			const active = await tool.execute(
				"call-bg-wake",
				{ task: "keep active", background: true },
				undefined,
				undefined,
				makeCtx(),
			);
			expect(active.isError).toBeFalsy();
			const pending = tool.execute(
				"call-fg-wake",
				{ chain: [{ task: "step", cwd: unitDir }], background: false },
				controller.signal,
				undefined,
				makeCtx(),
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(h.runSubagent).not.toHaveBeenCalled();

			bgAgent!.completedAt = Date.now();
			bgAgent!.status = "completed";
			await vi.advanceTimersByTimeAsync(2_000);
			const result = await pending;
			expect(result.isError).toBeFalsy();
			expect(h.runSubagent).toHaveBeenCalledTimes(1);
		} finally {
			controller.abort();
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	});

	it("runs per-unit Docker preflight when a background fan-out unit cwd differs from the mode cwd", async () => {
		initGitRepo(env.testCwd);
		writeFileSync(
			join(env.testCwd, "package.json"),
			JSON.stringify({ name: "mode-root", "brl-subagent": { sandboxDockerImage: "fake:mode" } }),
		);
		writePolicy("repo", { version: 1, minSandbox: "docker" });
		const unitDir = join(env.testCwd, "unit-cwd");
		mkdirSync(unitDir, { recursive: true });
		const mockProbe = vi.mocked(probeDockerSandbox);
		const previousProbe = mockProbe.getMockImplementation();
		mockProbe.mockImplementation((deps?: { projectRoot?: string }) => {
			if (deps?.projectRoot === env.testCwd) {
				return { ok: true, tier: "docker", binaryPath: "/usr/bin/docker", detail: "stub" } as never;
			}
			return {
				ok: false,
				code: "image-config-missing",
				error: `no sandboxDockerImage for ${deps?.projectRoot ?? "unknown"}`,
			} as never;
		});
		try {
			const result = await executeBg({
				background: true,
				tasks: [{ task: "unit work", label: "one", cwd: unitDir }],
			});
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("Sandbox pre-flight failed (image-config-missing)");
			expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
		} finally {
			if (previousProbe) mockProbe.mockImplementation(previousProbe);
			else mockProbe.mockReset();
		}
	});

	it("retry params do not restore a policy-tightened sandbox as explicit", () => {
		const policyRun = {
			...seedFailedRun({ status: "done" }),
			sandbox: "os",
			originalParams: {},
			policy: {
				applied: [{ rule: "minSandboxForWrites", tier: "repo", value: "os" }],
				effective: { sandbox: "os" },
			},
		} as SubagentRun;
		expect(resolveRetryParams({}, policyRun).sandbox).toBeUndefined();

		const plainRun = { ...policyRun, policy: undefined } as SubagentRun;
		expect(resolveRetryParams({}, plainRun).sandbox).toBe("os");
	});

	it("Policy v2 ceilings, path denies, and DLP propagate through single/chain/parallel/graph/fan-out with snapshot fidelity", async () => {
		await startSession({ approvalMode: "writes", maxParallel: 4, sessionCostLimit: 5 });
		writePolicy("repo", {
			version: 2,
			maxRunCostUsd: 2,
			maxTokens: 500,
			deniedReadPaths: [".env"],
			dlp: { mode: "redact" },
		});

		// Single foreground: effective caps + runtime rules, snapshot keeps only declared.
		const single = await execute({ task: "read env", background: false });
		expect(single.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		const singleCall = h.runSubagent.mock.calls[0];
		expect(singleCall[16]).toMatchObject({ sandbox: "os" });
		expect(singleCall[18]).toMatchObject({ maxRunCostUsd: 2, maxTokens: 500 });
		expect(singleCall[19]).toMatchObject({
			deniedReadPaths: [".env"],
			dlp: { mode: "redact" },
		});
		const singleRun = runs().at(-1)!;
		expect(singleRun.originalParams?.maxRunCostUsd).toBeUndefined();
		expect(singleRun.originalParams?.maxTokens).toBeUndefined();
		expect(singleRun.policy?.effective.maxRunCostUsd).toBe(2);

		// Tightening policy later does not cause a false explicit conflict on retryRunId.
		writePolicy("repo", { version: 2, maxRunCostUsd: 1, maxTokens: 250 });
		h.runSubagent.mockClear();
		const retried = await execute({ retryRunId: singleRun.id, background: false });
		expect(retried.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(1);
		expect(h.runSubagent.mock.calls[0][18]).toMatchObject({ maxRunCostUsd: 1, maxTokens: 250 });

		// Per-unit v2 rules across chain, parallel, and graph.
		const tightDir = join(env.testCwd, "v2-tight");
		const looseDir = join(env.testCwd, "v2-loose");
		mkdirSync(tightDir, { recursive: true });
		mkdirSync(looseDir, { recursive: true });
		writeJson(join(tightDir, ".pi", "brl-subagent", "policy.json"), {
			version: 2,
			maxRunCostUsd: 1,
			maxTokens: 100,
			deniedReadPaths: [".env"],
			dlp: { mode: "block" },
		});
		writeJson(join(looseDir, ".pi", "brl-subagent", "policy.json"), {
			version: 2,
			maxRunCostUsd: 3,
			maxTokens: 300,
		});
		const perCall = () =>
			h.runSubagent.mock.calls.map((call) => ({
				budget: call[18] as { maxRunCostUsd?: number; maxTokens?: number },
				runtime: call[19] as { deniedReadPaths?: string[]; dlp?: { mode?: string } } | undefined,
				sandbox: (call[16] as { sandbox?: string } | undefined)?.sandbox,
			}));
		for (const dispatch of [
			{ background: false, chain: [{ task: "tight", cwd: tightDir }, { task: "loose", cwd: looseDir }] },
			{ background: false, tasks: [{ task: "tight", cwd: tightDir }, { task: "loose", cwd: looseDir }] },
			{ background: false, graph: [{ id: "a", task: "tight", cwd: tightDir }, { id: "b", task: "loose", cwd: looseDir }] },
		] as const) {
			h.runSubagent.mockClear();
			const res = await execute(dispatch as Record<string, unknown>);
			expect(res.isError).toBeFalsy();
			const calls = perCall();
			expect(calls).toHaveLength(2);
			const tight = calls.find((call) => call.budget.maxRunCostUsd === 1);
			const loose = calls.find((call) => call.budget.maxRunCostUsd === 3);
			expect(tight).toBeDefined();
			expect(loose).toBeDefined();
			expect(tight?.budget.maxTokens).toBe(100);
			expect(loose?.budget.maxTokens).toBe(300);
			expect(tight?.runtime?.deniedReadPaths).toEqual([".env"]);
			expect(tight?.runtime?.dlp?.mode).toBe("block");
			expect(tight?.sandbox).toBe("os");
			expect(loose?.runtime).toBeUndefined();
		}

		// Background fan-out propagates per-unit caps/runtime and keeps originalParams clean.
		h.spawnBackgroundSession.mockClear();
		const fanOut = await executeBg({
			background: true,
			tasks: [{ task: "tight bg", cwd: tightDir }, { task: "loose bg", cwd: looseDir }],
		});
		expect(fanOut.isError).toBeFalsy();
		const spawns = h.spawnBackgroundSession.mock.calls.map((call) => call[2] as Record<string, unknown>);
		expect(spawns).toHaveLength(2);
		const tightSpawn = spawns.find((spawn) => spawn.maxRunCostUsd === 1)!;
		const looseSpawn = spawns.find((spawn) => spawn.maxRunCostUsd === 3)!;
		expect(tightSpawn).toBeDefined();
		expect(looseSpawn).toBeDefined();
		expect(tightSpawn.maxTokens).toBe(100);
		expect(looseSpawn.maxTokens).toBe(300);
		expect((tightSpawn.policyRuntime as { deniedReadPaths?: string[] }).deniedReadPaths).toEqual([".env"]);
		expect(looseSpawn.policyRuntime).toBeUndefined();
		expect((tightSpawn.originalParams as Record<string, unknown>).maxRunCostUsd).toBeUndefined();
		expect((looseSpawn.originalParams as Record<string, unknown>).maxRunCostUsd).toBeUndefined();
	});
});
