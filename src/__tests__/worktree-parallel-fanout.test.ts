/**
 * Unit 3 & Milestone 1 falsifier proofs for Issue #684:
 *   - F1: concurrent background fan-out & foreground parallel `tasks` isolation
 *         (`gitMode: "worktree"` + relative `outputFile` against a dirty host repo)
 *   - F2: concurrent `worktreePolicy: "auto-merge"` sequential 3-way merge behind
 *         `worktreeMergeLocks`, per-task policy overrides, conflict & dirty fallback
 *   - Batch pre-pass validation (bad per-task `worktreePolicy`, explicit non-git `cwd`,
 *     global config fallback, `branch` fan-out & `chain`/`graph` rejection)
 *   - Observability surfaces (`buildCompletionMessage`, `get_subagent_result`, `tui`)
 */
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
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
		getExtensions = () => ({ extensions: [], errors: [] });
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
import { buildCompletionMessage, __resetTerminalClaims } from "../notify-completion";
import { __testResetGitBranchLocks, getAgent, readAgentRecordFromDisk, updateAgentWorktreeResult } from "../session-manager";
import { renderDelegateResult } from "../tui";
import { CUSTOM_ENTRY_TYPES, EMPTY_USAGE, type ParallelDetails, type SubagentResult } from "../types";
import { __testResetWorktreeMergeLocks } from "../worktree-lifecycle";

type ToolFn = (
	callId: string,
	params: Record<string, unknown>,
	signal?: AbortSignal,
	onUpdate?: unknown,
	ctx?: unknown,
) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;

const env = createTempEnv("brl-wt-parallel");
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

function makeHarness(cwd: string, persistedState?: Record<string, unknown>) {
	const tools = new Map<string, { name: string; execute: ToolFn }>();
	const messages: Array<{ customType?: string; content?: string; details?: Record<string, unknown> }> = [];
	let onStart: ((_e: unknown, ctx: unknown) => Promise<void>) | undefined;
	let onShutdown: (() => Promise<void>) | undefined;
	const entries = persistedState
		? [{ type: "custom", customType: CUSTOM_ENTRY_TYPES.state, data: persistedState }]
		: [];

	initExtension({
		registerTool: (t: { name: string; execute: ToolFn }) => tools.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (ev: string, fn: (...args: unknown[]) => Promise<void>) => {
			if (ev === "session_start") onStart = fn as never;
			if (ev === "session_shutdown") onShutdown = fn as never;
		},
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data: data as Record<string, unknown> });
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
		getResult: (agent_id: string) => tools.get("get_subagent_result")!.execute("res", { agent_id }),
		ctx,
		messages,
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

describe("F1: concurrent background fan-out & foreground parallel worktree isolation", () => {
	it("fans out 2 concurrent background tasks with re-anchored outputFile against a dirty host repo", async () => {
		const repo = await createTempGitRepo("brl-f1-bg-");
		extraDirs.push(repo);
		fs.writeFileSync(path.join(repo, "base.txt"), "host dirty edit\n");
		fs.writeFileSync(path.join(repo, "host-dirty.txt"), "keep untouched\n");
		const hostHeadBefore = gitRun(repo, ["rev-parse", "HEAD"]);

		const harness = makeHarness(repo);
		await harness.start();

		const observedCwds: string[] = [];
		const observedPrompts: string[] = [];
		let inFlight = 0;
		let maxConcurrent = 0;
		let releaseBarrier!: () => void;
		const bothStarted = new Promise<void>((r) => { releaseBarrier = r; });

		h.createAgentSession.mockImplementation(
			async (opts: { cwd: string; resourceLoader: { options: { appendSystemPrompt?: string[] } } }) => {
				const wtCwd = opts.cwd;
				observedCwds.push(wtCwd);
				observedPrompts.push((opts.resourceLoader.options.appendSystemPrompt ?? []).join("\n"));
				const idx = observedCwds.length;
				const expectedOut = path.join(wtCwd, `reports/t${idx}.md`);

				return {
					session: {
						sessionId: `sess-${idx}`,
						messages: [{ role: "assistant", content: [{ type: "text", text: `done ${idx}` }] }],
						setSessionName: vi.fn(),
						abort: vi.fn().mockResolvedValue(undefined),
						getSessionStats: () => ({ tokens: { input: 10, output: 5 } }),
						prompt: async () => {
							inFlight += 1;
							maxConcurrent = Math.max(maxConcurrent, inFlight);
							if (inFlight >= 2) releaseBarrier();
							await bothStarted;
							fs.writeFileSync(path.join(wtCwd, `task-${idx}.txt`), `from task ${idx}\n`);
							fs.mkdirSync(path.dirname(expectedOut), { recursive: true });
							fs.writeFileSync(expectedOut, `report ${idx}\n`);
							inFlight -= 1;
						},
					},
				};
			},
		);

		try {
			const res = await harness.run({
				background: true,
				gitMode: "worktree",
				tasks: [
					{ label: "bg-one", task: "Edit task one", outputFile: "reports/t1.md" },
					{ label: "bg-two", task: "Edit task two", outputFile: "reports/t2.md" },
				],
			});
			expect(res.isError).toBeFalsy();
			const ids = [...res.content[0].text.matchAll(/— ([a-f0-9-]+)/g)].map((m) => m[1]);
			expect(ids).toHaveLength(2);

			await waitFor(() => ids.every((id) => getAgent(id)?.status === "completed"));
			await waitFor(() => harness.messages.filter((m) => m.customType === "subagent-completion").length === 2);

			expect(maxConcurrent).toBe(2);
			expect(new Set([repo, ...observedCwds]).size).toBe(3);
			expect(observedPrompts[0]).toContain(path.join(observedCwds[0], "reports/t1.md"));
			expect(observedPrompts[1]).toContain(path.join(observedCwds[1], "reports/t2.md"));

			const [a1, a2] = [getAgent(ids[0])!, getAgent(ids[1])!];
			expect(a1.result?.gitBranch).toMatch(/^brl-subagent-/);
			expect(a2.result?.gitBranch).toMatch(/^brl-subagent-/);
			expect(a1.result?.gitBranch).not.toBe(a2.result?.gitBranch);
			expect(a1.result?.worktreeOutcome).toBe("kept-branch");
			expect(a2.result?.worktreeOutcome).toBe("kept-branch");

			expect(gitRun(repo, ["show", `${a1.result!.gitBranch}:task-1.txt`])).toBe("from task 1");
			expect(gitRun(repo, ["show", `${a1.result!.gitBranch}:reports/t1.md`])).toBe("report 1");
			expect(gitRun(repo, ["show", `${a2.result!.gitBranch}:task-2.txt`])).toBe("from task 2");
			expect(gitRun(repo, ["show", `${a2.result!.gitBranch}:reports/t2.md`])).toBe("report 2");

			expect(observedCwds.every((d) => !fs.existsSync(d))).toBe(true);
			expect(gitRun(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
			expect(gitRun(repo, ["rev-parse", "HEAD"])).toBe(hostHeadBefore);
			expect(fs.readFileSync(path.join(repo, "base.txt"), "utf-8")).toBe("host dirty edit\n");
			expect(fs.readFileSync(path.join(repo, "host-dirty.txt"), "utf-8")).toBe("keep untouched\n");
			expect(fs.existsSync(path.join(repo, "reports"))).toBe(false);

			const fetched = await harness.getResult(ids[0]);
			expect(fetched.content[0].text).toContain(`Git branch: ${a1.result!.gitBranch}`);
			expect(fetched.content[0].text).toContain("Worktree outcome: kept-branch");

			// updateAgentWorktreeResult persists updated outcome to memory & disk for get_subagent_result.
			updateAgentWorktreeResult(ids[0], { gitBranch: a1.result!.gitBranch, worktreeOutcome: "kept-branch (retry failed)" });
			expect(getAgent(ids[0])?.result?.worktreeOutcome).toBe("kept-branch (retry failed)");
			expect(readAgentRecordFromDisk(ids[0]).record?.result?.worktreeOutcome).toBe("kept-branch (retry failed)");

			const wake1 = harness.messages.find((m) => m.customType === "subagent-completion" && m.details?.id === ids[0])!;
			expect(wake1.details?.gitBranch).toBe(a1.result!.gitBranch);
			expect(wake1.details?.worktreeOutcome).toBe("kept-branch");
			expect(wake1.content).toContain(`Worktree branch: ${a1.result!.gitBranch} (kept-branch)`);
		} finally {
			await harness.shutdown();
		}
	});

	it("runs 2 concurrent foreground parallel tasks with isolated worktrees, outputFile, and failure/crash teardown", async () => {
		const repo = await createTempGitRepo("brl-f1-fg-");
		extraDirs.push(repo);
		fs.writeFileSync(path.join(repo, "base.txt"), "dirty host content\n");
		const hostHeadBefore = gitRun(repo, ["rev-parse", "HEAD"]);

		const harness = makeHarness(repo);
		await harness.start();

		const cwds: string[] = [];
		let inFlight = 0;
		let maxConcurrent = 0;
		let release!: () => void;
		const barrier = new Promise<void>((r) => { release = r; });

		h.runSubagent.mockImplementation(async (cwd: string, prompt: string, _m: unknown, _t: unknown, task: string) => {
			cwds.push(cwd);
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			if (inFlight >= 2) release();
			await barrier;
			try {
				if (task.includes("first")) {
					expect(prompt).toContain(path.join(cwd, "out/first.md"));
					fs.writeFileSync(path.join(cwd, "fg-1.txt"), "fg one\n");
					fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
					fs.writeFileSync(path.join(cwd, "out/first.md"), "first report\n");
					return makeResult("first done");
				}
				fs.writeFileSync(path.join(cwd, "fg-partial.txt"), "partial edit\n");
				return makeResult("failed", { exitCode: 1, errorMessage: "boom" });
			} finally {
				inFlight -= 1;
			}
		});

		try {
			const res = await harness.run({
				background: false,
				gitMode: "worktree",
				tasks: [
					{ label: "fg-ok", task: "Run first task", outputFile: "out/first.md" },
					{ label: "fg-fail", task: "Run second task" },
				],
			});
			expect(maxConcurrent).toBe(2);
			const details = res.details as ParallelDetails;
			expect([details.succeeded, details.failed]).toEqual([1, 1]);
			expect(details.results[0].worktreeOutcome).toBe("kept-branch");
			expect(details.results[1].worktreeOutcome).toBe("kept-branch");
			expect(details.results[1].worktreeState).toContain("Worktree teardown:");
			expect(details.results[1].worktreeState).toContain(details.results[1].gitBranch!);
			expect(res.content[0].text).toContain("[worktree outcomes]");

			expect(gitRun(repo, ["show", `${details.results[0].gitBranch}:out/first.md`])).toBe("first report");
			expect(gitRun(repo, ["show", `${details.results[1].gitBranch}:fg-partial.txt`])).toBe("partial edit");
			expect(cwds.every((d) => !fs.existsSync(d))).toBe(true);
			expect(gitRun(repo, ["rev-parse", "HEAD"])).toBe(hostHeadBefore);
			expect(fs.readFileSync(path.join(repo, "base.txt"), "utf-8")).toBe("dirty host content\n");
			expect(fs.existsSync(path.join(repo, "out"))).toBe(false);

			// Crash path settles worktree via settleWorktreeRunSync and preserves partial edits.
			h.runSubagent.mockImplementationOnce(async (cwd: string) => {
				fs.writeFileSync(path.join(cwd, "crash-partial.txt"), "crash data\n");
				throw new Error("runner exploded");
			});
			const crashRes = await harness.run({
				background: false,
				gitMode: "worktree",
				tasks: [{ label: "crasher", task: "Crash task" }],
			});
			const crashDetails = crashRes.details as ParallelDetails;
			expect(crashDetails.failed).toBe(1);
			expect(crashDetails.results[0].worktreeOutcome).toBe("kept-branch");
			expect(crashDetails.results[0].worktreeState).toContain("Worktree teardown:");
			expect(gitRun(repo, ["show", `${crashDetails.results[0].gitBranch}:crash-partial.txt`])).toBe("crash data");
			expect(gitRun(repo, ["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
		} finally {
			await harness.shutdown();
		}
	});
});

describe("F2: concurrent auto-merge sequential 3-way merge, per-task overrides, and conflict fallback", () => {
	it("merges 2 disjoint concurrent auto-merge tasks sequentially and falls back cleanly on conflict and dirty host", async () => {
		const repo = await createTempGitRepo("brl-f2-merge-");
		extraDirs.push(repo);
		fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/\n");
		gitRun(repo, ["add", ".gitignore"]);
		gitRun(repo, ["commit", "-q", "-m", "ignore .pi"]);
		const harness = makeHarness(repo);
		await harness.start();

		try {
			// (a) Disjoint parallel edits with auto-merge + per-task diff-and-discard override.
			h.runSubagent.mockImplementation(async (cwd: string, _p: string, _m: unknown, _t: unknown, task: string) => {
				const name = task.includes("alpha") ? "alpha.txt" : task.includes("beta") ? "beta.txt" : "discard.txt";
				fs.writeFileSync(path.join(cwd, name), `${name}\n`);
				return makeResult(`ok ${task}`);
			});
			const mergedRes = await harness.run({
				background: false,
				gitMode: "worktree",
				worktreePolicy: "auto-merge",
				tasks: [
					{ label: "alpha", task: "Write alpha" },
					{ label: "beta", task: "Write beta" },
					{ label: "scratch", task: "Write scratch", worktreePolicy: "diff-and-discard" },
				],
			});
			const md = mergedRes.details as ParallelDetails;
			expect(md.results.map((r) => r.worktreeOutcome)).toEqual(["merged", "merged", "discarded"]);
			expect(fs.readFileSync(path.join(repo, "alpha.txt"), "utf-8")).toBe("alpha.txt\n");
			expect(fs.readFileSync(path.join(repo, "beta.txt"), "utf-8")).toBe("beta.txt\n");
			expect(fs.existsSync(path.join(repo, "discard.txt"))).toBe(false);
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");

			// (b) Conflicting edits: one merges, sibling falls back cleanly with zero host conflict markers.
			h.runSubagent.mockImplementation(async (cwd: string, _p: string, _m: unknown, _t: unknown, task: string) => {
				fs.writeFileSync(path.join(cwd, "base.txt"), `conflicting ${task}\n`);
				return makeResult("edited base");
			});
			const conflictRes = await harness.run({
				background: false,
				gitMode: "worktree",
				worktreePolicy: "auto-merge",
				tasks: [{ label: "c1", task: "variant one" }, { label: "c2", task: "variant two" }],
			});
			const cd = conflictRes.details as ParallelDetails;
			expect(cd.results.map((r) => r.worktreeOutcome).sort()).toEqual(["kept-branch (merge conflict)", "merged"]);
			const kept = cd.results.find((r) => r.worktreeOutcome === "kept-branch (merge conflict)")!;
			expect(gitRun(repo, ["rev-parse", "--verify", kept.gitBranch!])).toMatch(/^[0-9a-f]{40}$/);
			expect(gitRun(repo, ["status", "--porcelain"])).toBe("");
			expect(fs.readFileSync(path.join(repo, "base.txt"), "utf-8")).not.toContain("<<<<<<<");

			// (c) Dirty host checkout falls back cleanly without mutating host edit.
			fs.writeFileSync(path.join(repo, "alpha.txt"), "host dirty\n");
			h.runSubagent.mockImplementationOnce(async (cwd: string) => {
				fs.writeFileSync(path.join(cwd, "gamma.txt"), "gamma\n");
				return makeResult("wrote gamma");
			});
			const dirtyRes = await harness.run({
				background: false,
				gitMode: "worktree",
				worktreePolicy: "auto-merge",
				tasks: [{ label: "gamma", task: "Write gamma" }],
			});
			expect((dirtyRes.details as ParallelDetails).results[0].worktreeOutcome).toBe("kept-branch (dirty host tree)");
			expect(fs.readFileSync(path.join(repo, "alpha.txt"), "utf-8")).toBe("host dirty\n");
			expect(fs.existsSync(path.join(repo, "gamma.txt"))).toBe(false);
		} finally {
			await harness.shutdown();
		}
	});

	it("auto-merges 2 parallel foreground tasks cleanly with NO .pi in .gitignore despite host and worktree runtime artifacts (#691)", async () => {
		const repo = await createTempGitRepo("brl-f2-691-");
		extraDirs.push(repo);
		expect(fs.existsSync(path.join(repo, ".gitignore"))).toBe(false);

		// Seed untracked conductor runtime artifacts in the host repo.
		fs.mkdirSync(path.join(repo, ".pi", "subagent-logs"), { recursive: true });
		fs.mkdirSync(path.join(repo, ".pi", "worktree-state"), { recursive: true });
		fs.writeFileSync(path.join(repo, ".pi", "subagent-logs", "brl-subagent.log"), "host log\n");
		fs.writeFileSync(path.join(repo, ".pi", "worktree-state", "x.json"), "{}\n");

		const harness = makeHarness(repo);
		await harness.start();
		try {
			h.runSubagent.mockImplementation(async (cwd: string, _p: string, _m: unknown, _t: unknown, task: string) => {
				const name = task.includes("one") ? "one.txt" : "two.txt";
				fs.writeFileSync(path.join(cwd, name), `${name}\n`);
				// Simulate child runtime log inside each worktree (defense-in-depth proof).
				fs.mkdirSync(path.join(cwd, ".pi", "subagent-logs"), { recursive: true });
				fs.writeFileSync(path.join(cwd, ".pi", "subagent-logs", "brl-subagent.log"), `log from ${name}\n`);
				return makeResult(`ok ${name}`);
			});
			const res = await harness.run({
				background: false,
				gitMode: "worktree",
				worktreePolicy: "auto-merge",
				tasks: [
					{ label: "one", task: "Write one" },
					{ label: "two", task: "Write two" },
				],
			});
			const pd = res.details as ParallelDetails;
			expect(pd.results.map((r) => r.worktreeOutcome)).toEqual(["merged", "merged"]);
			expect(fs.readFileSync(path.join(repo, "one.txt"), "utf-8")).toBe("one.txt\n");
			expect(fs.readFileSync(path.join(repo, "two.txt"), "utf-8")).toBe("two.txt\n");
			expect(gitRun(repo, ["ls-files", ".pi"])).toBe("");
			expect(gitRun(repo, ["log", "--all", "--name-only", "--format="])).not.toContain(".pi/");
		} finally {
			await harness.shutdown();
		}
	});
});

describe("Up-front batch validation, global fallback, and observability surfaces", () => {
	it("rejects bad per-task worktreePolicy or explicit non-git cwd with zero spawns, and falls back on global default", async () => {
		const repo = await createTempGitRepo("brl-f5-valid-");
		const nonGit = fs.mkdtempSync(path.join(env.testCwd, "non-git-"));
		extraDirs.push(repo, nonGit);

		const harness = makeHarness(repo);
		await harness.start();
		try {
			const badTasks = [
				{ label: "ok", task: "Task one" },
				{ label: "bad", task: "Task two", worktreePolicy: "bogus" as never },
			];
			const badBg = await harness.run({ background: true, gitMode: "worktree", tasks: badTasks });
			expect(badBg.isError).toBe(true);
			expect(badBg.content[0].text).toContain('Task 2 ("bad")');

			const badFg = await harness.run({ background: false, gitMode: "worktree", tasks: badTasks });
			expect(badFg.isError).toBe(true);
			expect(badFg.content[0].text).toContain('Task 2 ("bad")');

			const nonGitCtx = { ...harness.ctx, cwd: nonGit };
			expect((await harness.run({ background: true, gitMode: "worktree", tasks: [{ label: "ng", task: "T" }] }, nonGitCtx)).isError).toBe(true);
			expect((await harness.run({ background: false, gitMode: "worktree", tasks: [{ label: "ng", task: "T" }] }, nonGitCtx)).isError).toBe(true);
			const branchFanOut = await harness.run({ background: true, gitMode: "branch", tasks: [{ task: "One" }] });
			expect(branchFanOut.isError).toBe(true);
			expect(branchFanOut.content[0].text).toContain("gitMode 'worktree'");
			expect((await harness.run({ gitMode: "worktree", chain: [{ task: "Step 1" }] })).isError).toBe(true);
			expect((await harness.run({ gitMode: "worktree", graph: [{ id: "a", task: "Node a" }] })).isError).toBe(true);
			expect(h.createAgentSession).not.toHaveBeenCalled();
			expect(h.runSubagent).not.toHaveBeenCalled();
		} finally {
			await harness.shutdown();
		}

		// Global config default gitMode: "worktree" on a non-git dir warns & falls back to "none" BEFORE H1.
		const globalHarness = makeHarness(nonGit, { gitMode: "worktree" });
		await globalHarness.start();
		try {
			h.runSubagent.mockResolvedValueOnce(makeResult("fell back"));
			const res = await globalHarness.run({
				background: false,
				tasks: [{ label: "fb", task: "Create a git commit with the findings" }],
			});
			const pd = res.details as ParallelDetails;
			expect(pd.succeeded).toBe(1);
			expect(pd.results[0].worktreeOutcome).toBeUndefined();
			expect(res.content[0].text).toContain("gitMode is 'none'");
			expect(h.runSubagent.mock.calls[0][0]).toBe(nonGit);
		} finally {
			await globalHarness.shutdown();
		}
	});

	it("surfaces gitBranch & worktreeOutcome in buildCompletionMessage and TUI single/parallel views", () => {
		const baseAgent = {
			id: "a1", sessionId: "s1", type: "general-purpose", description: "wt-task",
			startedAt: 1000, task: "t", model: "test/m", thinkingLevel: "low",
		};
		// Non-worktree gitMode: "branch" agent (gitBranch without worktreeOutcome) stays byte-identical to plain agent.
		const plain = buildCompletionMessage({ ...baseAgent, status: "completed", finalOutput: "done" }, undefined);
		const branchOnly = buildCompletionMessage(
			{ ...baseAgent, status: "completed", finalOutput: "done", result: { gitBranch: "brl-subagent-deadbeef" } },
			undefined,
		);
		expect(branchOnly.content).toBe(plain.content);
		expect(branchOnly.details).toEqual(plain.details);
		expect(branchOnly.details.gitBranch).toBeUndefined();

		const completed = buildCompletionMessage(
			{ ...baseAgent, status: "completed", finalOutput: "done", result: { gitBranch: "brl-subagent-11223344", worktreeOutcome: "merged" } },
			undefined,
		);
		expect(completed.details.gitBranch).toBe("brl-subagent-11223344");
		expect(completed.details.worktreeOutcome).toBe("merged");
		expect(completed.content).toContain("Worktree branch: brl-subagent-11223344 (merged)");

		const failed = buildCompletionMessage(
			{ ...baseAgent, id: "a2", status: "failed", error: "boom", result: { gitBranch: "brl-subagent-55667788", worktreeOutcome: "kept-branch" } },
			undefined,
		);
		expect(failed.details.gitBranch).toBe("brl-subagent-55667788");
		expect(failed.details.worktreeOutcome).toBe("kept-branch");
		expect(failed.content).not.toContain("Worktree branch:");

		const singleCollapsed = renderDelegateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: makeResult("ok", { gitBranch: "brl-subagent-aa11bb22", worktreeOutcome: "kept-branch" }),
			},
			{ expanded: false, isPartial: false },
			plainTheme,
		);
		expect(singleCollapsed.render(120).join("\n")).toContain("branch brl-subagent-aa11bb22 (kept-branch)");

		const parallelExpanded = renderDelegateResult(
			{
				content: [{ type: "text", text: "{}" }],
				details: {
					mode: "parallel",
					results: [{
						task: "t1", label: "u1", exitCode: 0,
						messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
						stderr: "", usage: { ...EMPTY_USAGE },
						gitBranch: "brl-subagent-cc33dd44", worktreeOutcome: "merged",
					}],
					totalInput: 0, totalOutput: 0, totalCost: 0, totalTurns: 1, succeeded: 1, failed: 0,
				},
			},
			{ expanded: true, isPartial: false },
			plainTheme,
		);
		expect(parallelExpanded.render(120).join("\n")).toContain("branch brl-subagent-cc33dd44 (merged)");
	});
});
