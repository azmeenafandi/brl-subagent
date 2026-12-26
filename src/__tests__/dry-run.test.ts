/**
 * Milestone 3 (#684) — dryRun preview mode: worktree forcing, conflict
 * rejection, structured diff capture, and unconditional discard across
 * foreground single, foreground parallel, and background runs.
 */
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { createTempGitRepo, gitRun } from "./fixtures/temp-git-repo";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const h = vi.hoisted(() => ({
	runSubagent: vi.fn(),
	createAgentSession: vi.fn(),
	reload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../runner", () => ({
	usageGroupsFrom: vi.fn(() => []),
	usageGroupsFromSession: vi.fn(() => []),
	sumUsageGroups: vi.fn(() => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })),
	runSubagent: h.runSubagent,
	cleanupTempDirs: vi.fn().mockResolvedValue(0),
	getPiInvocation: vi.fn(() => ({ command: process.execPath, args: [] })),
	accumulateUsage: vi.fn(),
	parseSubagentLine: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		options: Record<string, unknown>;
		reload = h.reload;
		constructor(options: Record<string, unknown>) { this.options = options; }
		getExtensions = () => {
			const factories =
				(this.options.extensionFactories as Array<{ name?: string }> | undefined) ?? [];
			return {
				extensions: factories.map((factory) => {
					const name = factory?.name ?? "inline";
					return {
						path: `<inline:${name}>`,
						handlers: new Map([["tool_call", [() => {}]]]),
						tools: new Map(["read", "write", "edit", "ls", "find", "grep", "bash"].map((tool) => [tool, {}])),
					};
				}),
				errors: [],
			};
		};
	}
	return {
		getAgentDir: () => "/tmp/brl-test-agentdir",
		createAgentSession: h.createAgentSession,
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
		DynamicBorder: class {},
		getMarkdownTheme: () => ({}),
	};
});

vi.mock("@earendil-works/pi-tui", () => {
	class Container {
		children: Array<{ render?: (w: number) => string[] }> = [];
		addChild(c: { render?: (w: number) => string[] }) { this.children.push(c); }
		render(w: number) { return this.children.flatMap((c) => (c.render ? c.render(w) : [])); }
		invalidate() {}
	}
	class Text {
		constructor(public text: string) {}
		render() { return this.text.split("\n"); }
	}
	return {
		Container,
		Text,
		Markdown: Text,
		Spacer: class { render() { return [""]; } },
		SelectList: class {},
	};
});

import initExtension from "../index";
import { __resetTerminalClaims } from "../notify-completion";
import { __testResetGitBranchLocks, getAgent } from "../session-manager";
import { resolveSubagentParams, snapshotOriginalParams } from "../params";
import { resolveRetryParams } from "../history";
import { invalidDryRunRejection } from "../prelude";
import { resolveSandboxPolicy } from "../sandbox-policy";
import { SessionState } from "../state";
import { createLogger } from "../logging";
import { listWorktrees } from "../git";
import { __testResetWorktreeMergeLocks, defaultWorktreeCleanupDeps, prepareWorktreeRun } from "../worktree-lifecycle";
import { cleanupRecordedWorktree, readWorktreeState } from "../worktree-state";
import { CUSTOM_ENTRY_TYPES, EMPTY_USAGE, type ParallelDetails, type SubagentResult, type SubagentRun } from "../types";

type ToolFn = (
	callId: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
	onUpdate?: unknown,
	ctx?: unknown,
) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;

const env = createTempEnv("brl-dry-run");
const extraDirs: string[] = [];
const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as unknown as Theme;

function makeResult(text: string, overrides: Partial<SubagentResult> = {}): SubagentResult {
	return {
		exitCode: 0,
		messages: [{ role: "assistant", content: [{ type: "text", text }] }],
		stderr: "",
		usage: { ...EMPTY_USAGE, turns: 1 },
		model: "test/model",
		...overrides,
	};
}

function makeHarness(cwd: string) {
	const tools = new Map<string, { name: string; execute: ToolFn }>();
	const messages: Array<{ customType?: string; content?: string; details?: Record<string, unknown> }> = [];
	let onStart: ((_e: unknown, ctx: unknown) => Promise<void>) | undefined;
	let onShutdown: (() => Promise<void>) | undefined;
	const entries: unknown[] = [];

	initExtension({
		registerTool: (t: { name: string; execute: ToolFn }) => tools.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (ev: string, fn: (...args: unknown[]) => Promise<void>) => {
			if (ev === "session_start") onStart = fn as never;
			if (ev === "session_shutdown") onShutdown = fn as never;
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
		},
		sendMessage: (msg: { customType?: string; content?: string; details?: Record<string, unknown> }) => {
			messages.push(msg);
		},
		ctx: { getState: () => undefined, setState: () => {} },
	} as never);

	const ctx = {
		cwd,
		hasUI: false,
		model: { provider: "test", id: "model" },
		modelRegistry: {
			getAvailable: () => [{ provider: "test", id: "model" }],
			find: (provider: string, id: string) => ({ provider, id }),
		},
		getSystemPrompt: () => "base system prompt",
		ui: { setStatus: () => {}, notify: () => {}, theme: plainTheme },
		sessionManager: { getEntries: () => entries },
	};

	const delegate = tools.get("delegate_task")!.execute;
	return {
		run: (params: Record<string, unknown>, customCtx = ctx) =>
			delegate("call", params, undefined, undefined, customCtx),
		ctx,
		messages,
		entries,
		start: () => onStart?.({}, ctx),
		shutdown: () => onShutdown?.(),
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 15));
	}
}

async function makeRepo(name: string): Promise<string> {
	const repo = await createTempGitRepo(name);
	extraDirs.push(repo);
	fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/\n");
	gitRun(repo, ["add", ".gitignore"]);
	gitRun(repo, ["commit", "-q", "-m", "ignore runtime state"]);
	return repo;
}

beforeEach(() => {
	env.setUp();
	__testResetGitBranchLocks();
	__testResetWorktreeMergeLocks();
	__resetTerminalClaims();
	h.runSubagent.mockReset();
	h.createAgentSession.mockReset();
});

afterEach(async () => {
	for (const d of extraDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

afterAll(async () => {
	await env.tearDown();
});

describe("dryRun parameter resolution and pre-spawn rejection", () => {
	it("forces worktree + diff-and-discard, overrides config/preset gitMode, and survives retries", () => {
		const state = new SessionState();
		state.config.gitMode = "branch";
		const ctx = { cwd: "/project" } as never;
		const params = resolveSubagentParams(
			{ task: "preview", dryRun: true, worktreePolicy: "auto-merge", preset: "branch" },
			state,
			ctx,
			createLogger("test"),
		);
		expect(params.resolvedDryRun).toBe(true);
		expect(params.resolvedGitMode).toBe("worktree");
		expect(params.gitModeExplicit).toBe(true);
		expect(params.resolvedWorktreePolicy).toBe("diff-and-discard");

		const snap = snapshotOriginalParams({ dryRun: true, worktreePolicy: "auto-merge" });
		expect(snap.dryRun).toBe(true);
		const retried = resolveRetryParams({}, { id: "r1", task: "preview", originalParams: snap } as never);
		expect(retried.dryRun).toBe(true);
	});

	it("rejects explicit gitMode none/branch while allowing chain/graph shapes (M2)", () => {
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "none", shape: "single" })?.isError).toBe(true);
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "branch", shape: "single" })?.isError).toBe(true);
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "none", shape: "chain" })?.isError).toBe(true);
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "branch", shape: "graph" })?.isError).toBe(true);
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "worktree", shape: "chain" })).toBeUndefined();
		expect(invalidDryRunRejection({ dryRun: true, gitMode: undefined, shape: "graph" })).toBeUndefined();
		expect(invalidDryRunRejection({ dryRun: true, gitMode: "worktree", shape: "single" })).toBeUndefined();
		expect(invalidDryRunRejection({ dryRun: false, gitMode: "none", shape: "chain" })).toBeUndefined();
	});

	it("rejects conflicting dispatch params at the handler before any run/worktree starts", async () => {
		const repo = await makeRepo("brl-dry-reject-");
		const headBefore = gitRun(repo, ["rev-parse", "HEAD"]);
		const harness = makeHarness(repo);
		await harness.start();
		try {
			for (const params of [
				{ task: "preview", dryRun: true, gitMode: "none" },
				{ task: "preview", dryRun: true, gitMode: "branch" },
				{ dryRun: true, gitMode: "none", chain: [{ task: "one" }, { task: "two" }] },
				{ dryRun: true, gitMode: "branch", graph: [{ id: "a", task: "a" }] },
			]) {
				const res = await harness.run(params);
				expect(res.isError).toBe(true);
				expect(res.content[0].text).toMatch(/dryRun/i);
			}
			expect(h.runSubagent).not.toHaveBeenCalled();
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
		} finally {
			await harness.shutdown();
		}
	});
});

describe("dryRun worktree lifecycle: structured diff and unconditional discard", () => {
	it("foreground single success captures structured diff and leaves repo/branches/worktrees clean", async () => {
		const repo = await makeRepo("brl-dry-fg-ok-");
		fs.writeFileSync(path.join(repo, "host-dirty.txt"), "keep me\n");
		const headBefore = gitRun(repo, ["rev-parse", "HEAD"]);
		const harness = makeHarness(repo);
		await harness.start();
		h.runSubagent.mockImplementation(async (cwd: string) => {
			fs.writeFileSync(path.join(cwd, "added.txt"), "new line\n");
			return makeResult("preview complete");
		});
		try {
			const res = await harness.run({ task: "preview change", dryRun: true, background: false });
			expect(res.isError).toBeFalsy();
			expect(res.content[0].text).toContain("Dry-run diff (1 file):");
			expect(res.content[0].text).toContain("- added.txt (+1/-0)");
			const details = res.details as SubagentResult;
			expect(details.dryRun).toBe(true);
			expect(details.worktreeOutcome).toBe("discarded");
			expect(details.diffFiles).toEqual([
				expect.objectContaining({ path: "added.txt", additions: 1, deletions: 0 }),
			]);
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("?? host-dirty.txt");
			expect(gitRun(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
			expect(fs.existsSync(path.join(repo, "added.txt"))).toBe(false);
		} finally {
			await harness.shutdown();
		}
	});

	it("foreground single failure still captures the partial diff and discards the branch", async () => {
		const repo = await makeRepo("brl-dry-fg-fail-");
		const harness = makeHarness(repo);
		await harness.start();
		h.runSubagent.mockImplementation(async (cwd: string) => {
			fs.writeFileSync(path.join(cwd, "partial.txt"), "half done\n");
			return makeResult("failed", { exitCode: 1, errorMessage: "boom" });
		});
		try {
			const res = await harness.run({ task: "preview fail", dryRun: true, background: false });
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toContain("Dry-run diff (1 file):");
			expect(res.content[0].text).toContain("partial.txt");
			const details = res.details as SubagentResult;
			expect(details.dryRun).toBe(true);
			expect(details.diffFiles?.[0].path).toBe("partial.txt");
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
		} finally {
			await harness.shutdown();
		}
	});

	it("foreground parallel tasks each capture a structured diff and discard even with auto-merge requested", async () => {
		const repo = await makeRepo("brl-dry-par-");
		const harness = makeHarness(repo);
		await harness.start();
		h.runSubagent.mockImplementation(async (cwd: string, _p: string, _m: unknown, _t: unknown, task: string) => {
			fs.writeFileSync(path.join(cwd, `${task.split(" ")[0]}.txt`), `${task}\n`);
			return makeResult(`ok ${task}`);
		});
		try {
			const res = await harness.run({
				dryRun: true,
				background: false,
				worktreePolicy: "auto-merge",
				tasks: [
					{ label: "alpha", task: "alpha change" },
					{ label: "beta", task: "beta change" },
				],
			});
			expect(res.isError).toBeFalsy();
			const details = res.details as ParallelDetails;
			expect(details.results.map((r) => r.dryRun)).toEqual([true, true]);
			expect(details.results.map((r) => r.worktreeOutcome)).toEqual([
				"discarded",
				"discarded",
			]);
			expect(details.results.map((r) => r.diffFiles?.[0].path).sort()).toEqual(["alpha.txt", "beta.txt"]);
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
			expect(fs.existsSync(path.join(repo, "alpha.txt"))).toBe(false);
			expect(fs.existsSync(path.join(repo, "beta.txt"))).toBe(false);
		} finally {
			await harness.shutdown();
		}
	});

	it("foreground parallel dryRun with sandbox none persists dryRun, omits sandbox metadata, and restores dryRun on retry", async () => {
		const repo = await makeRepo("brl-dry-par-none-");
		const harness = makeHarness(repo);
		await harness.start();
		h.runSubagent.mockImplementation(async (cwd: string, _p: string, _m: unknown, _t: unknown, task: string) => {
			fs.writeFileSync(path.join(cwd, `${task.split(" ")[0]}.txt`), `${task}\n`);
			return makeResult(`ok ${task}`);
		});
		try {
			const res = await harness.run({
				dryRun: true,
				background: false,
				sandbox: "none",
				tasks: [
					{ label: "alpha", task: "alpha change" },
					{ label: "beta", task: "beta change" },
				],
			});
			expect(res.isError).toBeFalsy();
			const runRecords = harness.entries
				.filter((entry) => (entry as { customType?: string }).customType === CUSTOM_ENTRY_TYPES.run)
				.map((entry) => (entry as { data: SubagentRun }).data);
			for (const label of ["alpha", "beta"]) {
				// The settled write is the last record persisted for the unit.
				const unit = runRecords.filter((run) => run.label === label).at(-1)!;
				expect(unit.dryRun).toBe(true);
				expect(unit.originalParams?.dryRun).toBe(true);
				expect(unit.sandbox).toBeUndefined();
				expect(unit.originalParams?.sandbox).toBeUndefined();
				expect(unit.originalParams?.sandboxNetwork).toBeUndefined();
				expect(unit.originalParams?.sandboxReadOnlyPaths).toBeUndefined();
				const retried = resolveRetryParams({}, unit);
				expect(retried.dryRun).toBe(true);
			}
		} finally {
			await harness.shutdown();
		}
	});

	it("background single dryRun captures structured diff in the agent result and completion wake, then discards", async () => {
		const repo = await makeRepo("brl-dry-bg-");
		const harness = makeHarness(repo);
		await harness.start();
		h.createAgentSession.mockImplementation(async (opts: { cwd: string }) => ({
			session: {
				sessionId: "sess-dry",
				messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
				setSessionName: vi.fn(),
				abort: vi.fn().mockResolvedValue(undefined),
				getSessionStats: () => ({ tokens: { input: 5, output: 2 } }),
				prompt: async () => {
					fs.writeFileSync(path.join(opts.cwd, "bg-added.txt"), "background preview\n");
				},
			},
		}));
		try {
			const res = await harness.run({ task: "preview background", dryRun: true, background: true });
			expect(res.isError).toBeFalsy();
			const id = /Background agent started: ([a-f0-9-]+)/.exec(res.content[0].text)?.[1];
			expect(id).toBeTruthy();
			await waitFor(() => getAgent(id!)?.status === "completed");
			await waitFor(() => harness.messages.some((m) => m.customType === "subagent-completion"));
			const agent = getAgent(id!)!;
			expect(agent.dryRun).toBe(true);
			expect(agent.result?.dryRun).toBe(true);
			expect(agent.result?.worktreeOutcome).toBe("discarded");
			expect(agent.result?.diffFiles).toEqual([
				expect.objectContaining({ path: "bg-added.txt", additions: 1, deletions: 0 }),
			]);
			const wake = harness.messages.find((m) => m.customType === "subagent-completion")!;
			expect(wake.details?.dryRun).toBe(true);
			expect(Array.isArray(wake.details?.diffFiles)).toBe(true);
			expect(wake.content).toContain("Dry-run: true");
			expect(wake.content).toContain("Dry-run diff (1 file):");
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
		} finally {
			await harness.shutdown();
		}
	});

	it("dryRun transport auto-retry prepares a fresh worktree on attempt 2 because attempt 1 discarded record+branch", async () => {
		const repo = await makeRepo("brl-dry-retry-");
		const harness = makeHarness(repo);
		await harness.start();
		const seenCwds: string[] = [];
		let attempt = 0;
		h.createAgentSession.mockImplementation(async (opts: { cwd: string }) => {
			attempt += 1;
			const current = attempt;
			seenCwds.push(opts.cwd);
			if (current === 1) {
				return {
					session: {
						sessionId: "sess-dry-retry-1",
						messages: [],
						setSessionName: vi.fn(),
						abort: vi.fn().mockResolvedValue(undefined),
						getSessionStats: () => ({ tokens: { input: 3, output: 0 } }),
						prompt: async () => {
							fs.writeFileSync(path.join(opts.cwd, "attempt1.txt"), "attempt 1\n");
							throw new Error("Connection error.");
						},
					},
				};
			}
			return {
				session: {
					sessionId: "sess-dry-retry-2",
					messages: [{ role: "assistant", content: [{ type: "text", text: "retry done" }] }],
					setSessionName: vi.fn(),
					abort: vi.fn().mockResolvedValue(undefined),
					getSessionStats: () => ({ tokens: { input: 4, output: 2 } }),
					prompt: async () => {
						// Attempt 1's worktree, branch, and durable record must already be gone.
						expect(opts.cwd).not.toBe(seenCwds[0]);
						expect(fs.existsSync(seenCwds[0])).toBe(false);
						expect(fs.existsSync(path.join(opts.cwd, "attempt1.txt"))).toBe(false);
						expect(readWorktreeState(firstId).state).toBe("absent");
						expect(gitRun(repo, ["branch", "--list", firstBranch])).toBe("");
						fs.writeFileSync(path.join(opts.cwd, "attempt2.txt"), "attempt 2\n");
					},
				},
			};
		});
		let firstId = "";
		let firstBranch = "";
		try {
			const res = await harness.run({ task: "preview retry", dryRun: true, background: true });
			expect(res.isError).toBeFalsy();
			firstId = /Background agent started: ([a-f0-9-]+)/.exec(res.content[0].text)?.[1] ?? "";
			expect(firstId).not.toBe("");
			firstBranch = getAgent(firstId)?.workBranch ?? "";
			expect(firstBranch).not.toBe("");

			const runRecords = (): SubagentRun[] =>
				harness.entries
					.filter((entry) => entry.customType === CUSTOM_ENTRY_TYPES.run)
					.map((entry) => entry.data as SubagentRun);
			await waitFor(() =>
				runRecords().some((run) => run.id !== firstId && run.status === "done"),
			);
			await waitFor(() => harness.messages.some((m) => m.customType === "subagent-completion"));

			expect(seenCwds).toHaveLength(2);
			expect(seenCwds[1]).not.toBe(seenCwds[0]);
			const retry = runRecords().find((run) => run.id !== firstId && run.status === "done")!;
			expect(retry.dryRun).toBe(true);
			expect(retry.attempt).toBe(2);
			expect(retry.resumeOf).toBe(firstId);
			expect(retry.retryCause).toBe("transport");
			const retryAgent = getAgent(retry.id)!;
			expect(retryAgent.dryRun).toBe(true);
			expect(retryAgent.result?.dryRun).toBe(true);
			expect(retryAgent.result?.worktreeOutcome).toBe("discarded");
			expect(retryAgent.result?.diffFiles).toEqual([
				expect.objectContaining({ path: "attempt2.txt", additions: 1, deletions: 0 }),
			]);
			expect(readWorktreeState(firstId).state).toBe("absent");
			expect(readWorktreeState(retry.id).state).toBe("absent");
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
		} finally {
			await harness.shutdown();
		}
	});

	it("composes dryRun with sandbox docker: docker preflight, backend wiring, structured diff, unconditional discard", async () => {
		const repo = await makeRepo("brl-dry-docker-");
		fs.writeFileSync(
			path.join(repo, "package.json"),
			JSON.stringify({ "brl-subagent": { sandboxDockerImage: "fake:dry-run" } }),
		);
		gitRun(repo, ["add", "package.json"]);
		gitRun(repo, ["commit", "-q", "-m", "configure docker image"]);
		const binDir = fs.mkdtempSync(path.join(tmpdir(), "brl-dry-docker-bin-"));
		extraDirs.push(binDir);
		const logFile = path.join(binDir, "docker-calls.log");
		fs.writeFileSync(
			path.join(binDir, "docker"),
			`#!/bin/sh
printf '%s\n' "$*" >> "${logFile}"
if [ "$1" = "info" ]; then echo "27.0.0"; exit 0; fi
if [ "$1" = "image" ]; then echo "sha256:fake"; exit 0; fi
exit 0
`,
			{ mode: 0o755 },
		);
		const prevPath = process.env.PATH;
		process.env.PATH = `${binDir}:${prevPath ?? ""}`;
		const harness = makeHarness(repo);
		try {
			await harness.start();
			h.createAgentSession.mockImplementation(async (opts: { cwd: string }) => ({
				session: {
					sessionId: "sess-dry-docker",
					messages: [{ role: "assistant", content: [{ type: "text", text: "docker preview" }] }],
					setSessionName: vi.fn(),
					abort: vi.fn().mockResolvedValue(undefined),
					getSessionStats: () => ({ tokens: { input: 5, output: 2 } }),
					prompt: async () => {
						fs.writeFileSync(path.join(opts.cwd, "docker-added.txt"), "sandboxed preview\n");
					},
				},
			}));
			const res = await harness.run({
				task: "preview in docker",
				dryRun: true,
				background: true,
				sandbox: "docker",
			});
			expect(res.isError).toBeFalsy();
			const id = /Background agent started: ([a-f0-9-]+)/.exec(res.content[0].text)?.[1];
			expect(id).toBeTruthy();
			await waitFor(() => getAgent(id!)?.status === "completed");
			const agent = getAgent(id!)!;
			expect(agent.dryRun).toBe(true);
			expect(agent.sandbox).toBe("docker");
			expect(agent.result?.dryRun).toBe(true);
			expect(agent.result?.worktreeOutcome).toBe("discarded");
			expect(agent.result?.diffFiles).toEqual([
				expect.objectContaining({ path: "docker-added.txt", additions: 1, deletions: 0 }),
			]);
			// The background loader received the sandbox extension factory, and Docker
			// preflight actually ran against the configured image.
			const sessionOpts = h.createAgentSession.mock.calls[0][0] as {
				resourceLoader?: { options?: { extensionFactories?: Array<{ name?: string }> } };
			};
			expect(sessionOpts.resourceLoader?.options?.extensionFactories?.[0]?.name).toBe("brl-subagent-sandbox");
			const dockerCalls = fs.readFileSync(logFile, "utf8");
			expect(dockerCalls).toContain("info --format");
			expect(dockerCalls).toContain("image inspect fake:dry-run");
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");
			expect(listWorktrees(repo)).toHaveLength(1);
		} finally {
			process.env.PATH = prevPath;
			await harness.shutdown();
		}
	});

	it("crash-record cleanup for a dryRun worktree deletes the recorded branch too", async () => {
		const repo = await makeRepo("brl-dry-crash-");
		const handle = prepareWorktreeRun({
			runId: "dry-crash-1",
			repoRoot: repo,
			hostCwd: repo,
			kind: "background",
			worktreePolicy: "diff-and-discard",
			dryRun: true,
			owner: { pid: process.pid, start: "" },
			log: createLogger("test"),
		});
		fs.writeFileSync(path.join(handle.effectiveCwd, "partial.txt"), "partial\n");
		expect(gitRun(repo, ["branch", "--list", handle.workBranch])).toContain(handle.workBranch);
		const cleaned = cleanupRecordedWorktree(handle.runId, defaultWorktreeCleanupDeps());
		expect(cleaned.status).toBe("cleaned");
		expect(fs.existsSync(handle.worktreePath)).toBe(false);
		expect(gitRun(repo, ["branch", "--list", handle.workBranch])).toBe("");
		expect(listWorktrees(repo)).toHaveLength(1);
		expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
	});
});
