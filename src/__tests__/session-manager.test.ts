import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { chmodSync, existsSync, statSync, readFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordTimeoutDelays } from "./fixtures/deadline-census";

// Mocks must exist before vi.mock factory runs (hoisted).
const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	git: {
		getCurrentBranch: vi.fn(),
		getHeadState: vi.fn(),
		createWorkBranch: vi.fn(),
		newWorkBranchName: vi.fn().mockReturnValue("brl-subagent-abc12345"),
		captureDiff: vi.fn(),
		restoreHead: vi.fn(),
		deleteBranch: vi.fn(),
		hasUncommittedChanges: vi.fn(),
		getRepoRoot: vi.fn(),
		commitAll: vi.fn(),
		captureWorkingDiff: vi.fn(),
	},
	session: {
		sessionId: "test-session",
		setSessionName: vi.fn(),
		prompt: vi.fn().mockResolvedValue(undefined),
		abort: vi.fn().mockResolvedValue(undefined),
		// Issue #241: steerAgent delivers via AgentSession.steer — the live-agent
		// fixture exposes it so delivery tests can observe/redirect the call.
		steer: vi.fn().mockResolvedValue(undefined),
	},
}));

// Track whether reload() has been called at the moment createAgentSession runs,
// so the ordering property (reload BEFORE createAgentSession) is pinned — the
// SDK returns [] from getAppendSystemPrompt until reload() runs.
let reloadCalledAtCreateTime: boolean;

// Shared reload mock so tests can make reload reject on the loader instance
// created INSIDE spawnBackgroundSession (each call constructs its own).
const reloadImpl = vi.hoisted(() => ({
	reload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		options: Record<string, unknown>;
		reload = reloadImpl.reload;
		constructor(options: Record<string, unknown>) {
			this.options = options;
		}
		// Issue #620: `spawnBackgroundSession` reads `getExtensions()` back after
		// `reload()` to verify a named guard registered its handlers (reload never
		// throws — failures land here). Default: nothing loaded, no errors, so every
		// existing test sees the same loader it always did.
		getExtensions = () => ({ extensions: [], errors: [] });
	}
	return {
		getAgentDir: () => "/tmp/brl-test-agentdir",
		createAgentSession: mocks.createAgentSession,
		// U2 (D1): spawnBackgroundSession now switches to SessionManager.create(cwd,
		// <explicit per-run dir>) and reads getSessionFile() for precise pruning.
		// These tests never touch the real SDK, so the session file is a stub path.
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
	};
});

// W4: mock the git module so branch lifecycle tests never touch a real repo.
vi.mock("../git", async (importOriginal) => ({
	...(await importOriginal<typeof import("../git")>()),
	getCurrentBranch: mocks.git.getCurrentBranch,
	getHeadState: mocks.git.getHeadState,
	createWorkBranch: mocks.git.createWorkBranch,
	newWorkBranchName: mocks.git.newWorkBranchName,
	captureDiff: mocks.git.captureDiff,
	restoreHead: mocks.git.restoreHead,
	deleteBranch: mocks.git.deleteBranch,
	hasUncommittedChanges: mocks.git.hasUncommittedChanges,
	getRepoRoot: mocks.git.getRepoRoot,
	commitAll: mocks.git.commitAll,
	captureWorkingDiff: mocks.git.captureWorkingDiff,
}));

// Issue #53: mock the event bus so a test can force a throw inside the settle
// handlers. The REAL event-bus swallows listener errors (emit never throws),
// so the defensive try/catch around the .then/.catch bodies can only be
// exercised with a throwing emit mock.
const eventBusMock = vi.hoisted(() => ({
	emit: vi.fn(),
	createEvent: vi.fn(
		(type: string, agentId: string, data: Record<string, unknown> = {}) => ({
			type,
			agentId,
			timestamp: Date.now(),
			data,
		})
	),
}));

vi.mock("../event-bus", () => ({
	emit: eventBusMock.emit,
	createEvent: eventBusMock.createEvent,
}));

import { spawnBackgroundSession, getAgent, getTranscriptPath, steerAgent, updateAgentStatus, backgroundSessionDir, markAgentInterrupted, flipAgentRecord, readAgentRecordFromDisk } from "../session-manager";
import { listInflightRuns } from "../run-registry";
import { getTranscriptPath as transcriptGetTranscriptPath } from "../transcript";
import { CUSTOM_ENTRY_TYPES, NO_ASSISTANT_OUTPUT_REASON, PROMPT_NEVER_ISSUED_MESSAGE, isSubagentRunShape, type SubagentRun } from "../types";
import { buildCompletionMessage } from "../notify-completion";
import { isTransportRetryable } from "../transport-retry";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import { setLogCwd, setLogLevel, setConsoleOutput } from "../logging";
import { __setOutputDir } from "../transcript";
import * as transcriptModule from "../transcript";
import { persistRunRecord, registerInflightRun } from "../run-registry";
// Issue #450 (T4 case 5): the registry-retire STEP is observed through the
// exported binding — `persistRunRecord`'s own retire is module-local.
import * as runRegistry from "../run-registry";
import { recoverInflightRuns, defaultRecoveryDeps } from "../recovery";
import { collectInterruptedRuns, offeredInterruptedRuns } from "../recovery-surface";
import { readHeadState } from "../headstate";

// Issue #98: spawnBackgroundSession persists session run entries via
// pi.appendEntry (same store the foreground path writes to).
const fakePi = { appendEntry: vi.fn(), appendUsage: vi.fn() };
const fakeCtx = {
	cwd: "/tmp/brl-test-cwd",
	modelRegistry: {
		find: vi.fn().mockReturnValue({ provider: "anthropic", id: "claude-sonnet-4-5" }),
	},
};

/**
 * Issue #447: a background dispatch appends THREE run entries — the spawn
 * record (`acceptedAt: null`), the acceptance record (an ISO timestamp,
 * written immediately before the prompt) and the terminal record. Tests that
 * read "the finalized entry" go through this accessor so the added write
 * cannot silently shift an index, and `SETTLED_RUN_WRITES` names the count.
 */
function lastRunEntry(): Record<string, unknown> {
	const calls = fakePi.appendEntry.mock.calls;
	return calls[calls.length - 1][1] as Record<string, unknown>;
}

/** Issue #447: spawn + acceptance + terminal = three run-entry writes. */
const SETTLED_RUN_WRITES = 3;

// Issue #52: isolate EVERY test from the real repo .pi/ — the agent-record
// storage dir and the transcript output dir are redirected to throwaway temp
// dirs (fresh per test) by the shared lifecycle helper, which also owns the
// log-cwd clearing + teardown ordering. Its __set* setters reach the SAME
// module instance the tests drive (static imports + vitest module cache), so
// the hanging-prompt mocks can no longer leave zombie 'running' records in the
// repo .pi/subagents.
const env = createTempEnv("brl-session-test", { withCwd: false });

beforeEach(() => {
	env.setUp();
	fakePi.appendEntry.mockClear();
	fakePi.appendUsage.mockClear();
});

afterAll(async () => {
	await env.tearDown();
});

beforeEach(() => {
	mocks.createAgentSession.mockReset();
	mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
		// Capture ordering at the exact moment createAgentSession is invoked.
		const loader = options.resourceLoader as { reload?: ReturnType<typeof vi.fn> } | undefined;
		reloadCalledAtCreateTime = loader?.reload?.mock.calls.length > 0;
		return { session: mocks.session };
	});
	mocks.session.prompt.mockClear();
	mocks.session.setSessionName.mockClear();
	mocks.session.steer.mockReset();
	mocks.session.steer.mockResolvedValue(undefined);
	(fakeCtx.modelRegistry.find as ReturnType<typeof vi.fn>).mockClear();
	reloadImpl.reload.mockReset();
	reloadImpl.reload.mockResolvedValue(undefined);
	eventBusMock.emit.mockReset();
	eventBusMock.emit.mockImplementation(() => {});
});

// The per-repo git lock (C2) is held for the agent's lifetime; tests that
// never settle would leak it into the next test — release before each test.
beforeEach(async () => {
	const { __testResetGitBranchLocks } = await import("../session-manager");
	__testResetGitBranchLocks();
});

describe("spawnBackgroundSession systemPrompt injection", () => {
	it("passes systemPrompt via DefaultResourceLoader.appendSystemPrompt", async () => {
		const systemPrompt = "## Preset Guidance\n\nFor security audits.";
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			systemPrompt,
		});

		expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
		const options = mocks.createAgentSession.mock.calls[0][0];
		expect(options.resourceLoader).toBeDefined();
		// F26: the prompt is wrapped in a marker frame. The "/" in
		// "</system-prompt>" forces a multi-component relative path (never a
		// single-component name like ".env"), and SUBAGENT_INSTRUCTIONS makes
		// one component exceed NAME_MAX — so resolvePromptInput's existsSync
		// can never match. Literal content is preserved inside the frame.
		expect(options.resourceLoader.options.appendSystemPrompt).toEqual([
			"\n<system-prompt>\n## Preset Guidance\n\nFor security audits.\n</system-prompt>\n",
		]);
		// F25: the loader must never import extension/skill code from the
		// target cwd — it is LLM-controlled and untrusted.
		expect(options.resourceLoader.options.noExtensions).toBe(true);
		expect(options.resourceLoader.options.noSkills).toBe(true);
		// Ordering is the critical property: the SDK returns [] from
		// getAppendSystemPrompt until reload() runs, so reload MUST have
		// completed before createAgentSession was invoked.
		expect(reloadCalledAtCreateTime).toBe(true);
	});

	it("a path-looking systemPrompt is NOT read as a file (F26 security property)", async () => {
		// Behavioral test: simulate the real SDK's resolvePromptInput
		// (existsSync → readFileSync) against a planted .env in the cwd.
		// Pre-fix, systemPrompt: ".env" would resolve to the file contents;
		// post-fix the wrapped value must resolve to the literal.
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");
		const envFile = path.join(process.cwd(), ".env");
		fs.writeFileSync(envFile, "SECRET=planted-file-content", "utf-8");
		try {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				systemPrompt: ".env",
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			const wrapped = options.resourceLoader.options.appendSystemPrompt[0] as string;
			// Simulate the SDK's resolvePromptInput on the wrapped value:
			// if existsSync is true it would readFileSync and substitute.
			const resolved = fs.existsSync(wrapped)
				? fs.readFileSync(wrapped, "utf-8")
				: wrapped;
			expect(resolved).toBe("\n<system-prompt>\n.env\n</system-prompt>\n");
			expect(resolved).not.toContain("planted-file-content");
		} finally {
			try { fs.unlinkSync(envFile); } catch { /* ok */ }
		}
	});

	it("still passes a resourceLoader when systemPrompt is empty (F25)", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			systemPrompt: "",
		});

		expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
		const options = mocks.createAgentSession.mock.calls[0][0];
		// F25: ALWAYS pass our own loader. If resourceLoader were undefined,
		// createAgentSession would build its own DefaultResourceLoader and
		// import extensions/skills from the untrusted target cwd (RCE).
		expect(options.resourceLoader).toBeDefined();
		expect(options.resourceLoader.options.appendSystemPrompt).toBeUndefined();
		expect(options.resourceLoader.options.noExtensions).toBe(true);
		expect(options.resourceLoader.options.noSkills).toBe(true);
	});

	it("still passes a resourceLoader when systemPrompt is only whitespace (F25)", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			systemPrompt: "   \n\t ",
		});

		const options = mocks.createAgentSession.mock.calls[0][0];
		expect(options.resourceLoader).toBeDefined();
		expect(options.resourceLoader.options.appendSystemPrompt).toBeUndefined();
		expect(options.resourceLoader.options.noExtensions).toBe(true);
		expect(options.resourceLoader.options.noSkills).toBe(true);
	});

	it("orders resumeContext after systemPrompt in appendSystemPrompt (issue #411)", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			systemPrompt: "## Preset Guidance\n\nFor security audits.",
			resumeContext:
				"[attempt 2 — the previous attempt died on a transport failure.\nContinue from what exists; do NOT redo committed work.]",
		});

		const options = mocks.createAgentSession.mock.calls[0][0];
		// Issue #411: the resume context is its own trusted section on the
		// system-prompt side, AFTER <system-prompt> — never inside the task fence.
		expect(options.resourceLoader.options.appendSystemPrompt).toEqual([
			"\n<system-prompt>\n## Preset Guidance\n\nFor security audits.\n</system-prompt>\n",
			"\n<resume-context>\n[attempt 2 — the previous attempt died on a transport failure.\nContinue from what exists; do NOT redo committed work.]\n</resume-context>\n",
		]);
	});

	it("a resumeContext with no systemPrompt yields exactly one <resume-context> entry", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			resumeContext: "[attempt 2 — continue from what exists.]",
		});

		const options = mocks.createAgentSession.mock.calls[0][0];
		expect(options.resourceLoader).toBeDefined();
		expect(options.resourceLoader.options.appendSystemPrompt).toEqual([
			"\n<resume-context>\n[attempt 2 — continue from what exists.]\n</resume-context>\n",
		]);
		expect(options.resourceLoader.options.noExtensions).toBe(true);
		expect(options.resourceLoader.options.noSkills).toBe(true);
	});

	it("the sections builder interpolates exactly the two charset-bounded fields (neutralization rule, issue #411)", () => {
		// The <system-prompt> and <resume-context> frames interpolate
		// conductor-authored, charset-bounded values, so neither needs marker
		// neutralization today. Pin the rule: adding a THIRD interpolated field
		// to this builder must come with a neutralization decision, and this
		// ratchet fails until that is recorded here.
		const source = readFileSync(join("src", "session-manager.ts"), "utf8");
		const start = source.indexOf("const sections: string[] = [];");
		const end = source.indexOf("const loader = new DefaultResourceLoader({");
		expect(start).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(start);
		const block = source.slice(start, end);
		const interpolations = [...block.matchAll(/\$\{params\.([a-zA-Z]+)/g)].map((m) => m[1]);
		expect(interpolations).toEqual(["systemPrompt", "resumeContext"]);
	});

	it("never loads extensions or skills from the target cwd (F25)", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
			systemPrompt: "audit this",
		});

		const options = mocks.createAgentSession.mock.calls[0][0];
		expect(options.resourceLoader.options.noExtensions).toBe(true);
		expect(options.resourceLoader.options.noSkills).toBe(true);
	});

	it("calls session.prompt with the task wrapped in the data fence (F27)", async () => {
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "do the thing",
		});

		expect(mocks.session.prompt).toHaveBeenCalledTimes(1);
		// F27: the task is wrapped in <task>...</task> — the user message is
		// DATA, not instructions, so injected text can't hijack the subagent.
		expect(mocks.session.prompt).toHaveBeenCalledWith(
			"<task>\ndo the thing\n</task>",
		);
	});

	describe("model resolution", () => {
		it("resolves the model string to a Model object via the registry", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				model: "anthropic/claude-sonnet-4-5",
			});

			expect(fakeCtx.modelRegistry.find).toHaveBeenCalledWith(
				"anthropic",
				"claude-sonnet-4-5",
			);
			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.model).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-4-5",
			});
		});

		it("passes no model when none given (SDK falls back to findInitialModel)", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
			});

			expect(fakeCtx.modelRegistry.find).not.toHaveBeenCalled();
			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.model).toBeUndefined();
		});

		it("passes no model when the string has no slash separator", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				model: "not-a-provider-model-string",
			});

			expect(fakeCtx.modelRegistry.find).not.toHaveBeenCalled();
			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.model).toBeUndefined();
		});
	});

	describe("thinkingLevel forwarding", () => {
		it("passes thinkingLevel to createAgentSession", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				thinkingLevel: "high",
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.thinkingLevel).toBe("high");
		});
	});

	describe("toolOptions forwarding (background honors restrictions)", () => {
		it("passes the tools allowlist to createAgentSession", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				toolOptions: { tools: ["read", "grep", "find", "ls"] },
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.tools).toEqual(["read", "grep", "find", "ls"]);
		});

		it("passes excludeTools to createAgentSession", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				toolOptions: { excludeTools: ["write", "edit", "bash"] },
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.excludeTools).toEqual(["write", "edit", "bash"]);
		});

		it("passes noTools: 'builtin' without tools when noBuiltinTools is set", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				toolOptions: { noBuiltinTools: true },
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.noTools).toBe("builtin");
			expect(options.tools).toBeUndefined();
		});

		it("passes noTools: 'all' without tools when tools is explicitly empty", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
				toolOptions: { tools: [], noBuiltinTools: true },
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.noTools).toBe("all");
			expect(options.tools).toBeUndefined();
		});

		it("defaults to the full toolset when no toolOptions are given", async () => {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "do the thing",
			});

			const options = mocks.createAgentSession.mock.calls[0][0];
			expect(options.tools).toEqual(["read", "bash", "grep", "find", "ls", "write", "edit"]);
			expect(options.excludeTools).toBeUndefined();
			expect(options.noTools).toBeUndefined();
		});
	});

	describe("loader.reload failure", () => {
		it("propagates the error out of spawnBackgroundSession", async () => {
			// Make reload reject — the failure must surface, not hang.
			reloadImpl.reload.mockRejectedValueOnce(new Error("reload exploded"));

			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, {
					task: "do the thing",
					systemPrompt: "some prompt",
				}),
			).rejects.toThrow("reload exploded");
		});
	});
});

describe("agent id validation (F24)", () => {
	const VALID_UUID = "05b8b0d9-4a1e-4f2a-9c3d-6e7f8a9b0c1d";
	// Separate id for the attack-chain test: steerAgent keeps an in-memory map
	// entry keyed by the VALID lookup id, which would pollute other tests.
	const ATTACK_UUID = "a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

	// Clean up any planted records/transcripts/escape targets between tests so
	// a failed run can't leak state into the next test. All paths live in the
	// per-test temp dirs (issue #52) — never in the real repo .pi/.
	const cleanupF24 = () => {
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");
		for (const id of [VALID_UUID, ATTACK_UUID]) {
			for (const p of [
				path.join(env.storageDir, `${id}.json`),
				path.join(env.outputDir, `agent-${id}.jsonl`),
			]) {
				try { fs.unlinkSync(p); } catch { /* ok */ }
			}
		}
		try { fs.unlinkSync(path.join(env.baseDir, "..", "brl-persist-bypass-test.json")); } catch { /* ok */ }
	};

	beforeEach(cleanupF24);
	afterEach(cleanupF24);

	it("getAgent returns null for a path-traversal id without touching the fs", () => {
		// A traversal id must never reach loadAgent()'s join(STORAGE_DIR, id+'.json').
		expect(getAgent("../../etc/passwd")).toBeNull();
	});

	it("getAgent returns null for a traversal id that RESOLVES to a real parseable record one level above the storage dir", () => {
		// The sibling test ("../../etc/passwd") passes for the WRONG reason —
		// no such file exists, so the guard is never load-bearing. Plant a REAL,
		// parseable record that join(STORAGE_DIR, '../planted-escape.json')
		// actually resolves to (env.storageDir is <env.baseDir>/subagents, so
		// one level up is <env.baseDir>), making the id guard the ONLY thing
		// between the traversal id and that record.
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path");
		fs.mkdirSync(env.storageDir, { recursive: true });
		const planted = path.join(env.baseDir, "planted-escape.json");
		fs.writeFileSync(
			planted,
			JSON.stringify({
				id: "../planted-escape",
				status: "running",
				task: "planted escape record",
				startedAt: Date.now(),
			}),
			"utf-8",
		);
		try {
			// Precondition: the escape target really is reachable from the
			// storage dir — a regression would load and return it.
			expect(fs.existsSync(path.join(env.storageDir, "..", "planted-escape.json"))).toBe(true);

			const result = getAgent("../planted-escape");

			expect(result).toBeNull();
			expect(result?.id).not.toBe("../planted-escape");
		} finally {
			try { fs.unlinkSync(planted); } catch { /* ok */ }
		}
	});

	it("getAgent returns null for an absolute-path id", () => {
		expect(getAgent("/tmp/foo")).toBeNull();
	});

	it("getAgent returns null for a non-uuid id", () => {
		expect(getAgent("foo")).toBeNull();
	});

	it("getAgent accepts a valid uuid (no throw; just not found)", () => {
		expect(getAgent(VALID_UUID)).toBeNull();
	});

	it("updateAgentStatus returns null for a traversal id (via getAgent)", () => {
		expect(updateAgentStatus("../../etc/passwd", "running")).toBeNull();
	});

	it("steerAgent returns null for a traversal id (via getAgent)", async () => {
		// getAgent rejects the id BEFORE the live-session check, so this resolves
		// null without ever touching the fs or a session ref.
		await expect(steerAgent("../../etc/passwd", "hi")).resolves.toBeNull();
	});

	it("getTranscriptPath throws for a traversal id", () => {
		expect(() => getTranscriptPath("../../etc/passwd")).toThrow();
	});

	it("getTranscriptPath throws for an absolute path", () => {
		expect(() => getTranscriptPath("/tmp/foo")).toThrow();
	});

	it("getTranscriptPath accepts a valid uuid", () => {
		expect(() => getTranscriptPath(VALID_UUID)).not.toThrow();
	});

	it("transcript.getTranscriptPath throws for a traversal id", () => {
		expect(() => transcriptGetTranscriptPath("../../etc/passwd")).toThrow();
	});

	it("persistAgent refuses a planted record with a traversal id (F24 indirection bypass)", () => {
		// Attack chain from the review: plant a record with a valid-UUID filename
		// but a traversal id FIELD, then mutate it — getAgent passes the UUID
		// check, loadAgent returns the crafted record, and persistAgent would
		// write via join(STORAGE_DIR, agent.id) outside the storage dir.
		//
		// Issue #241: steerAgent no longer persists (steering is not a state
		// transition), so the F24 guard is only reachable through a
		// still-persisting API — updateAgentStatus shares persistAgent, so the
		// traversal-regression intent is preserved here.
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");
		const plantDir = env.storageDir;
		fs.mkdirSync(plantDir, { recursive: true });
		const planted = path.join(plantDir, `${ATTACK_UUID}.json`);
		// The traversal id "../../brl-persist-bypass-test" from a two-level-deep
		// storage dir (env.baseDir/subagents) resolves to env.baseDir/.. (the OS
		// tmp dir) — exactly where a regression would land the file.
		const escapeTarget = path.join(
			env.baseDir,
			"..",
			"brl-persist-bypass-test.json",
		);

		fs.writeFileSync(
			planted,
			JSON.stringify({
				id: "../../brl-persist-bypass-test", // traversal id field
				status: "running",
				task: "planted",
				startedAt: Date.now(),
			}),
			"utf-8",
		);

		const result = updateAgentStatus(ATTACK_UUID, "running");
		expect(result).not.toBeNull(); // getAgent accepted the valid UUID
		expect(fs.existsSync(escapeTarget)).toBe(false); // NO write outside the storage dir
	});

	it("persistAgent still writes valid records (regression guard)", () => {
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");
		const plantDir = env.storageDir;
		fs.mkdirSync(plantDir, { recursive: true });
		const planted = path.join(plantDir, `${VALID_UUID}.json`);
		fs.writeFileSync(
			planted,
			JSON.stringify({ id: VALID_UUID, status: "running", task: "ok", startedAt: Date.now() }),
			"utf-8",
		);

		// Issue #241: steering no longer writes a status; exercise persistence
		// through a still-persisting API. The error field proves the write landed
		// while the status stays 'running' (steering is not a state transition).
		updateAgentStatus(VALID_UUID, "running", "persisted via updateAgentStatus");
		const persisted = JSON.parse(fs.readFileSync(planted, "utf-8"));
		expect(persisted.status).toBe("running"); // valid record persisted normally
		expect(persisted.error).toBe("persisted via updateAgentStatus");
	});
});

describe("stopAgent — real abort (issue #28 W1)", () => {
	const VALID_UUID = "c7d8e9f0-1a2b-3c4d-5e6f-7a8b9c0d1e2f";

	it("aborts the session ref and marks the agent stopped", async () => {
		const abort = vi.fn().mockResolvedValue(undefined);
		// A never-resolving prompt keeps the agent 'running' (real sessions
		// stay running until the LLM turn settles).
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession, stopAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test stop",
		});
		agent._sessionRef = { abort } as never;

		const result = await stopAgent(agent.id);

		expect(result?.status).toBe("stopped");
		expect(abort).toHaveBeenCalledTimes(1);
	});

	it("does not call abort for an already-completed agent", async () => {
		const { spawnBackgroundSession, stopAgent, updateAgentStatus } = await import("../session-manager");
		mocks.session.prompt.mockResolvedValue(undefined);
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test stop completed",
		});
		await new Promise((r) => setTimeout(r, 0));
		updateAgentStatus(agent.id, "completed");

		const abort = vi.fn().mockResolvedValue(undefined);
		agent._sessionRef = { abort } as never;
		const result = await stopAgent(agent.id);

		expect(result?.status).toBe("completed");
		expect(abort).not.toHaveBeenCalled();
	});

	it("leaves an already-FAILED agent alone — a second stop never rewrites it to 'stopped'", async () => {
		// stopAgent is idempotent by contract: a terminal record is returned
		// as-is. Stopping an agent that already FAILED must not overwrite the
		// honest terminal status (and its error) with 'stopped'.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { stopAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test stop idempotency",
		});
		updateAgentStatus(agent.id, "failed", "x");

		const result = await stopAgent(agent.id);

		expect(result?.status).toBe("failed");
		expect(result?.error).toBe("x");
	});

	it("returns null for an unknown id", async () => {
		const { stopAgent } = await import("../session-manager");
		expect(await stopAgent("00000000-0000-0000-0000-000000000000")).toBeNull();
	});

	it("returns null for a traversal id", async () => {
		const { stopAgent } = await import("../session-manager");
		expect(await stopAgent("../../etc/passwd")).toBeNull();
	});
});

describe("spawnBackgroundSession .then abort discrimination (probe contract)", () => {
	const VALID_UUID = "1f2e3d4c-5b6a-7f8e-9d0c-1b2a3f4e5d6c";

	it("marks agent stopped (not completed) when prompt resolves with an aborted run", async () => {
		// Probe contract: abort makes prompt() RESOLVE with the failure message
		// carrying stopReason "aborted" on the last assistant message.
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test aborted run",
		});
		// Let the .then run.
		await new Promise((r) => setTimeout(r, 0));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("stopped");
		expect(after?.completedAt).toBeDefined();
	});

	it("marks agent stopped when stopAgent pre-set status before abort", async () => {
		// stopAgent sets 'stopped' FIRST, then abort() resolves the run — the
		// .then must not overwrite it with 'completed'. The prompt stays
		// pending until the abort settles, like a real mid-run stop.
		let resolvePrompt: () => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolvePrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession, getAgent, stopAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test pre-stopped",
		});
		// stopAgent: flips status to stopped, then aborts the session — the
		// abort settles the run, which resolves the pending prompt.
		const abort = vi.fn().mockImplementation(async () => { resolvePrompt(); });
		agent._sessionRef = { abort } as never;
		await stopAgent(agent.id);
		// Let the .then fire after the abort settles.
		await new Promise((r) => setTimeout(r, 0));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("stopped");
		expect(abort).toHaveBeenCalledTimes(1);
	});
});

/**
 * Issue #574 (§2.4, T10/T10b): the record STATES THE KIND at the status flip
 * that produces it. Two of the frictions are both `status:"stopped"` (a user
 * stop and a deadline), so a stamp written after the flip — or by a shared
 * helper that cannot tell them apart — cannot deliver them.
 *
 * Every case reads the PERSISTED BYTES, at the window the flip owns:
 * `updateAgentStatus` emits `subagent:stopped` immediately after `persistAgent`,
 * so the observer below sees exactly what the flip wrote, before any settle
 * adds to it.
 */
describe("the settle states its kind at the flip (#574)", () => {
	const LEGACY_UUID = "57400000-0000-4000-8000-000000005740";

	/** The persisted record's bytes — what the boot scan and the waker read. */
	function persisted(id: string): Record<string, unknown> {
		return JSON.parse(readFileSync(join(env.storageDir, `${id}.json`), "utf8"));
	}

	/**
	 * Snapshot the record the instant a flip's persist lands, and return a reader
	 * for it (undefined if no `stopped` flip happened). The harness's `beforeEach`
	 * resets the bus, so no test cleans up after itself.
	 */
	function captureAtFlip(): () => Record<string, unknown> | undefined {
		let seen: Record<string, unknown> | undefined;
		eventBusMock.emit.mockImplementation((event: { type: string; agentId: string }) => {
			if (event.type === "subagent:stopped") seen = persisted(event.agentId);
		});
		return () => seen;
	}

	/** A prompt that settles only when the test says so (a cooperative abort). */
	function heldPrompt(): { settle: () => void } {
		let settle!: () => void;
		mocks.session.prompt.mockReturnValue(
			new Promise<void>((resolve) => {
				settle = resolve;
			}),
		);
		return { settle };
	}

	it("a user stop's own persist carries aborted/aborted, before the abort settles", async () => {
		const { spawnBackgroundSession, stopAgent } = await import("../session-manager");
		// A never-settling prompt: the settle provably has NOT run when we read.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const readAtFlip = captureAtFlip();
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "stop states its kind",
		});
		agent._sessionRef = { abort: vi.fn().mockResolvedValue(undefined) } as never;

		await stopAgent(agent.id);

		const atFlip = readAtFlip();
		expect(atFlip).toBeDefined();
		expect(atFlip?.status).toBe("stopped");
		expect(atFlip?.errorCategory).toBe("aborted");
		expect(atFlip?.stopReason).toBe("aborted");
		// Nothing terminal was recorded yet — the flip precedes the settle.
		expect(terminalRunEntries()).toHaveLength(0);
	});

	it("a deadline's own persist carries timeout/aborted, before the snapshot lands", async () => {
		vi.useFakeTimers();
		const readAtFlip = captureAtFlip();
		try {
			mocks.session.prompt.mockReturnValue(new Promise(() => {}));
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline states its kind",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);

			const atFlip = readAtFlip();
			expect(atFlip?.status).toBe("stopped");
			expect(atFlip?.errorCategory).toBe("timeout");
			expect(atFlip?.stopReason).toBe("aborted");
			// The classification SNAPSHOT is written after the flip, not before it.
			const terminal = terminalRunEntries();
			expect(terminal).toHaveLength(1);
			expect(terminal[0].errorCategory).toBe("timeout");
		} finally {
			vi.useRealTimers();
		}
	});

	it("the resolved-abort branch stamps aborted/aborted before its own flip", async () => {
		const { spawnBackgroundSession } = await import("../session-manager");
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const readAtFlip = captureAtFlip();
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "resolved abort states its kind",
		});
		// Let the .then run: nothing pre-flipped this record, so the branch itself
		// must state the kind before its `updateAgentStatus`.
		await new Promise((r) => setTimeout(r, 0));

		const atFlip = readAtFlip();
		expect(atFlip).toBeDefined();
		expect(atFlip?.status).toBe("stopped");
		expect(atFlip?.errorCategory).toBe("aborted");
		expect(atFlip?.stopReason).toBe("aborted");
		expect(persisted(agent.id).errorCategory).toBe("aborted");
	});

	it("a record flipped 'stopped' by a non-classifying path gets its kind filled at the abort settle", async () => {
		// The real caller of this shape is boot-recovery (`updateAgentStatus(id,
		// 'stopped')` on a dead owner's record): the flip states no category, so the
		// shared abort helper is the ONLY place left that can name the friction —
		// and it must fill the gap without re-classifying a deadline.
		const { spawnBackgroundSession } = await import("../session-manager");
		const prompt = heldPrompt();
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "fill the kind at the abort settle",
		});
		updateAgentStatus(agent.id, "stopped");
		expect(persisted(agent.id).errorCategory).toBeUndefined();

		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		prompt.settle();
		await new Promise((r) => setTimeout(r, 0));

		const after = persisted(agent.id);
		expect(after.status).toBe("stopped");
		expect(after.errorCategory).toBe("aborted");
		expect(after.stopReason).toBe("aborted");
	});

	it("the abort settle's gitInfo persist does not lose the kind", async () => {
		resetGitMocks();
		const { spawnBackgroundSession, stopAgent } = await import("../session-manager");
		let settlePrompt: () => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { settlePrompt = r; }));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "abort keeps a work branch",
			gitMode: "branch",
		});
		agent._sessionRef = {
			abort: vi.fn().mockImplementation(async () => { settlePrompt(); }),
		} as never;

		await stopAgent(agent.id);
		await new Promise((r) => setTimeout(r, 0));

		// The gitInfo block re-persists the agent record AFTER the flip — the
		// record it writes must still carry the kind the flip stated.
		const after = persisted(agent.id);
		expect((after.result as { gitBranch?: string } | undefined)?.gitBranch).toBeDefined();
		expect(after.status).toBe("stopped");
		expect(after.errorCategory).toBe("aborted");
		expect(after.stopReason).toBe("aborted");
	});

	it("a late settle keeps the deadline's timeout — nothing re-classifies it (T10b)", async () => {
		vi.useFakeTimers();
		try {
			const prompt = heldPrompt();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline then late settle",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);
			expect(persisted(agent.id).errorCategory).toBe("timeout");

			// `length` is deliberately NOT `aborted`: a settle that re-classified
			// from its own reason would be visible here.
			mocks.session.messages = [
				{ role: "user", content: "probe task" },
				{ role: "assistant", content: [{ type: "text", text: "late" }], stopReason: "length" },
			];
			prompt.settle();
			await vi.advanceTimersByTimeAsync(0);

			const after = persisted(agent.id);
			expect(after.status).toBe("stopped");
			expect(after.errorCategory).toBe("timeout");
			expect(after.stopReason).toBe("aborted");
			// ...and the amendment keeps the snapshot's classification too.
			expect(terminalRunEntries().at(-1)?.errorCategory).toBe("timeout");
		} finally {
			vi.useRealTimers();
		}
	});

	it("an old record with neither field still parses, and its first flip stamps it", async () => {
		const { stopAgent } = await import("../session-manager");
		mkdirSync(env.storageDir, { recursive: true });
		writeFileSync(
			join(env.storageDir, `${LEGACY_UUID}.json`),
			JSON.stringify({
				id: LEGACY_UUID,
				sessionId: "legacy-session",
				type: "background",
				description: "pre-#574 record",
				status: "running",
				startedAt: Date.now(),
				task: "legacy",
			}),
			"utf8",
		);

		// Additive fields: absent reads as "no kind known", never as a guess.
		const legacy = readAgentRecordFromDisk(LEGACY_UUID);
		expect(legacy.record?.status).toBe("running");
		expect(legacy.record?.errorCategory).toBeUndefined();
		expect(legacy.record?.stopReason).toBeUndefined();

		// A DISK-ONLY record: `getAgent` loads it, and the flip must persist the
		// stamp the stop just stated (not a re-read of the pre-stamp file).
		await stopAgent(LEGACY_UUID);

		const after = persisted(LEGACY_UUID);
		expect(after.status).toBe("stopped");
		expect(after.errorCategory).toBe("aborted");
		expect(after.stopReason).toBe("aborted");
	});
});

function resetGitMocks() {
	mocks.git.getCurrentBranch.mockReset();
	mocks.git.getHeadState.mockReset();
	mocks.git.createWorkBranch.mockReset();
	mocks.git.captureDiff.mockReset();
	mocks.git.restoreHead.mockReset();
	mocks.git.deleteBranch.mockReset();
	mocks.git.hasUncommittedChanges.mockReset();
	mocks.git.commitAll.mockReset();
	mocks.git.captureWorkingDiff.mockReset();
	// Default: not inside a repository, so the lock falls back to the cwd key.
	mocks.git.getRepoRoot.mockReset();
	mocks.git.getRepoRoot.mockReturnValue(undefined);
	// Setup reads the starting HEAD state (branch 'main', attached); the cleanup
	// concurrency guard reads the current branch and expects it to still be the
	// work branch.
	mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
	mocks.git.getCurrentBranch.mockReturnValue("brl-subagent-abc12345");
	mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-abc12345" });
	mocks.git.captureDiff.mockReturnValue({ ok: true, diff: "diff --git a/x.ts b/x.ts" });
	mocks.git.restoreHead.mockReturnValue({ ok: true });
	mocks.git.deleteBranch.mockReturnValue({ ok: true });
	// C1: base tree clean at setup; agent dirt exists at teardown.
	mocks.git.hasUncommittedChanges
		.mockReturnValueOnce(false)         // setup: clean tree
		.mockReturnValue(true);             // teardown: agent dirt to commit
	mocks.git.commitAll.mockReturnValue({ ok: true, sha: "abc123" });
	mocks.git.captureWorkingDiff.mockReturnValue("diff --git a/y.ts b/y.ts");
}

// ---------------------------------------------------------------------------
// Issue #448: the deadline abort must be INDEPENDENT of fallible bookkeeping
// (a throwing status/transcript write must never leave the record 'stopped'
// while the child keeps running), and a DIRECT spawn must arm the 30 m default
// itself unless the caller explicitly owns it. These tests drive the real
// timer path: fake timers, real transcript filesystem.
// ---------------------------------------------------------------------------

/** The single shared log file, once a test points the logger at a temp cwd. */
function readLog(): string {
	try {
		return readFileSync(join(env.baseDir, ".pi", "subagent-logs", "brl-subagent.log"), "utf-8");
	} catch {
		return "";
	}
}

// Issue #450 (r7/T1): the settle window, normalised. Boundaries are the acceptance
// write and the FIRST `return agent;` after it; the rule is in the pin below.
//
// THE RULE: trim every line; drop it when it is empty or its trimmed text starts
// with `//`, `/*`, `*` or `*/`; compare the remaining code-line SEQUENCE against
// EXPECTED_SETTLE_WINDOW. Properties this gives: indentation-free, comment-free
// (so a comment edit never rewrites the pin), order- and text-sensitive. Its blind
// spot is narrow and fail-safe: a CODE line whose trimmed text begins with `*`
// would be dropped (none exists) — the direction of error is extra red, never a
// silent pass.
const EXPECTED_SETTLE_WINDOW =
	"run.acceptedAt = new Date().toISOString();\ntry {\npersistRunRecord(pi, run, \"background\");\n} catch (err) {\nrun.acceptedAt = null;\nfailPreStart(neverIssued(err));\nthrow err;\n}\nlet runPromise: Promise<unknown>;\nlet resolveSettled!: () => void;\nlet rejectSettled!: (reason: unknown) => void;\nconst settled = new Promise<void>((resolve, reject) => {\nresolveSettled = resolve;\nrejectSettled = reject;\n});\nconst markSettleEntry = (kind: 'success' | 'fault'): void => {\ntry {\nlog.debug(`spawnBackgroundSession: settle body entered for ${id} (${kind})`);\n} catch {\n}\n};\nconst onSettled = async (): Promise<void> => {\nmarkSettleEntry('success');                         // FIRST statement\nif (deadlineHandle) clearTimeout(deadlineHandle);   // deadline clear, second\nlet settleFallback: AgentStatus = 'completed';\ntry {\nconst projectedMessages = session.messages;\nconst lastAssistant = [...(projectedMessages ?? [])].reverse().find(m => m.role === 'assistant');\nconst terminalStopReason = lastAssistant?.stopReason;\nconst assistantEvidence: AssistantEvidence = Array.isArray(projectedMessages)\n? projectedMessages.some((m) => m.role === 'assistant') ? 'present' : 'absent'\n: 'unknown';\nconst aborted = agent.status === 'stopped' || terminalStopReason === 'aborted';\nif (aborted) {\nif (agent.status !== 'stopped') {\nstampAgentKind(agent, 'aborted', 'aborted');\nupdateAgentStatus(id, 'stopped');\ntranscript.completeTranscript(id, 'stopped');\n}\nconst gitInfo = worktreeHandle\n? await settleWorktreeAsync({ aborted: true })\n: cleanupWorkBranch();\nfinalizeAbortedRun(\ngitInfo,\nterminalStopReason && terminalStopReason !== 'stop'\n? terminalStopReason\n: 'aborted',\n);\nreturn;\n}\nconst providerErrorMessage =\nlastAssistant?.errorMessage ?? session.state?.errorMessage;\nconst outcome = classifyTerminalOutcome(terminalStopReason, providerErrorMessage, {\nassistantEvidence,\n});\nlet effectiveOutcome = outcome;\nlet schemaFailureReason: string | undefined;\nlet structuredOutput: Record<string, unknown> | undefined;\nif (outcome.status === 'completed' && outputSchema) {\nconst resolved = resolveContractOutput({\nschema: outputSchema,\n...(capturedOutput !== undefined ? { captured: capturedOutput } : {}),\n...(effectiveOutputFile ? { outputFile: effectiveOutputFile } : {}),\nfinalText: () => extractFinalOutput(session),\n});\nif (resolved.ok) {\nstructuredOutput = resolved.value;\n} else {\neffectiveOutcome = { status: 'failed', errorCategory: 'schema_violation' };\nschemaFailureReason = resolved.error;\n}\n}\nif (effectiveOutcome.status === 'failed') {\nsettleFallback = 'failed';\nconst failureReason =\nschemaFailureReason ??\n(assistantEvidence === 'absent'\n? providerErrorMessage\n? `${NO_ASSISTANT_OUTPUT_REASON}\\n${providerErrorMessage}`\n: NO_ASSISTANT_OUTPUT_REASON\n: (providerErrorMessage ?? defaultTerminalMessage(terminalStopReason)));\nconst sanitizedError = sanitizeErrorMessage(failureReason, effectiveCwd);\nconst failureCategory = effectiveOutcome.errorCategory;\nconst retainForTransportRetry = !params.dryRun && isTransportRetryable({\nstatus: 'failed',\nerrorCategory: failureCategory,\nerrorMessage: sanitizedError,\nattempt: run.attempt,\noriginalParams: run.originalParams,\n});\nconst gitInfo: GitTeardownInfo = worktreeHandle\n? await settleWorktreeAsync({ failed: true, retainForTransportRetry })\n: cleanupWorkBranch();\nagent.status = 'failed';\nagent.completedAt = Date.now();\nagent.error = sanitizedError;\nagent.result = {\n...(agent.result ?? {}),\nexitCode: 1,\nmessages: agent.result?.messages ?? [],\nstderr: agent.result?.stderr ?? '',\nusage: agent.result?.usage ?? EMPTY_USAGE,\nstopReason: terminalStopReason,\nerrorMessage: sanitizedError,\nerrorCategory: failureCategory,\n...(gitInfo.gitBranch\n? {\ngitBranch: gitInfo.gitBranch,\n...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),\ngitDiff: gitInfo.gitDiff,\n...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),\n}\n: {}),\n...worktreeDryRunMeta(gitInfo),\n} as SubagentResult;\nscrubBackgroundSurfaces();\ncaptureAndReleaseSession(sanitizedError);\nrecordSessionUsage();\nscrubBackgroundSurfaces();\nagents.set(id, agent);\npersistAgent(agent);\nfinalizeRunEntry('failed', sanitizedError, {\nstopReason: terminalStopReason,\nerrorCategory: failureCategory,\n});\ntranscript.completeTranscript(id, 'failed');\neventBus.emit(eventBus.createEvent('subagent:failed', id, { error: scrubDlpText(sanitizedError) }));\nreturn;\n}\nconst gitInfo: GitTeardownInfo = worktreeHandle\n? await settleWorktreeAsync({ failed: false, aborted: false })\n: cleanupWorkBranch();\nagent.status = 'completed';\nagent.completedAt = Date.now();\nif (gitInfo.gitBranch) {\nagent.result = {\n...(agent.result ?? {}),\nexitCode: 0,\nmessages: [],\nstderr: '',\nusage: agent.result?.usage ?? EMPTY_USAGE,\nstopReason: terminalStopReason ?? 'stop',\ngitBranch: gitInfo.gitBranch,\n...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),\ngitDiff: gitInfo.gitDiff,\n...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),\n...worktreeDryRunMeta(gitInfo),\n} as SubagentResult;\n}\ncaptureAndReleaseSession();\nrecordSessionUsage();\nif (structuredOutput !== undefined) {\nagent.result = {\n...(agent.result ?? {\nexitCode: 0,\nmessages: [],\nstderr: '',\nusage: { ...EMPTY_USAGE },\n}),\nstructuredOutput,\n} as SubagentResult;\n}\nscrubBackgroundSurfaces();\nagents.set(id, agent);\npersistAgent(agent);\nfinalizeRunEntry('done', undefined, { stopReason: terminalStopReason ?? 'stop' });\ntranscript.completeTranscript(id, 'completed');\neventBus.emit(eventBus.createEvent('subagent:completed', id, {}));\n} catch (err) {\nsafeLog(() =>\nlog.error(`spawnBackgroundSession: completion handler failed for ${id}`, {\nerror: thrownMessage(err),\n}),\n);\nmarkTerminalBestEffort(settleFallback);\n}\n};\nconst onSettleFault = async (reason: unknown): Promise<void> => {\nmarkSettleEntry('fault');                           // FIRST statement\nif (deadlineHandle) clearTimeout(deadlineHandle);   // deadline clear, second\ntry {\nconst err = normalizeThrown(reason);              // D5: TOTAL, never throws\nif (agent.status === 'stopped') {\nconst gitInfo = worktreeHandle\n? await settleWorktreeAsync({ aborted: true })\n: cleanupWorkBranch();\nfinalizeAbortedRun(gitInfo, 'aborted');\ntranscript.completeTranscript(id, 'stopped');\nreturn;\n}\nconst sanitizedError = sanitizeErrorMessage(err.message, effectiveCwd);\nconst faultErrorCategory = classifyFailure('failed', sanitizedError);\nconst retainForTransportRetry = !params.dryRun && isTransportRetryable({\nstatus: 'failed',\nerrorCategory: faultErrorCategory,\nerrorMessage: sanitizedError,\nattempt: run.attempt,\noriginalParams: run.originalParams,\n});\nconst gitInfo: GitTeardownInfo = worktreeHandle\n? await settleWorktreeAsync({ failed: true, retainForTransportRetry })\n: cleanupWorkBranch();\nagent.status = 'failed';\nagent.completedAt = Date.now();\nagent.error = sanitizedError;\nagent.result = {\n...(agent.result ?? {}),\nexitCode: 1,\nmessages: agent.result?.messages ?? [],\nstderr: agent.result?.stderr ?? '',\nusage: agent.result?.usage ?? EMPTY_USAGE,\nstopReason: 'error',\nerrorMessage: sanitizedError,\n...(gitInfo.gitBranch\n? {\ngitBranch: gitInfo.gitBranch,\n...(gitInfo.commitSha ? { commitSha: gitInfo.commitSha } : {}),\ngitDiff: gitInfo.gitDiff,\n...(gitInfo.worktreeOutcome ? { worktreeOutcome: gitInfo.worktreeOutcome } : {}),\n}\n: {}),\n...worktreeDryRunMeta(gitInfo),\n} as SubagentResult;\nscrubBackgroundSurfaces();\ncaptureAndReleaseSession(sanitizedError);\nrecordSessionUsage();\nscrubBackgroundSurfaces();\nagents.set(id, agent);\npersistAgent(agent);\nfinalizeRunEntry('failed', sanitizedError, { stopReason: 'error' });\ntranscript.completeTranscript(id, 'failed');\neventBus.emit(eventBus.createEvent('subagent:failed', id, { error: scrubDlpText(sanitizedError) }));\n} catch (err) {\nsafeLog(() =>\nlog.error(`spawnBackgroundSession: completion handler failed for ${id}`, {\nerror: thrownMessage(err),\n}),\n);\nmarkTerminalBestEffort('failed');\n}\n};\nsettled.then(onSettled).catch(onSettleFault);\ntry {\nrunPromise = session.prompt(wrapTask(params.task));\n} catch (err) {\nconst reason = thrownMessage(err);                          // D5: total\nfailPreStart(sanitizeErrorMessage(reason, effectiveCwd));    // D5: contained, never throws\nthrow err;                                                  // D6: deferred NOT settled\n}\ntry {\nvoid Promise.prototype.then.call(runPromise, resolveSettled, rejectSettled);   // D2.3\n} catch (err) {\nsafeLog(() =>                                                // a sensor, not a new fault\nlog.error(\n`spawnBackgroundSession: settle routing failed for ${id} \u2014 the run is unmonitored; its deadline remains the only bound`,\n{ error: thrownMessage(err) },\n),\n);\n}";

function settleWindow(src: string): string[] {
	const lines = src.split("\n");
	const start = lines.findIndex((l) => l.trim() === "run.acceptedAt = new Date().toISOString();");
	if (start < 0) throw new Error("settle window: acceptance write not found");
	const end = lines.findIndex((l, i) => i > start && l.trim() === "return agent;");
	if (end < 0) throw new Error("settle window: `return agent;` not found after the acceptance write");
	const code = lines
		.slice(start, end)
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("//") && !l.startsWith("/*") && !l.startsWith("*") && !l.startsWith("*/"));
	if (code.length === 0) throw new Error("settle window: empty after normalisation");
	return code;
}

/** Agent ids observed in the per-test transcript dir (agent-<id>.jsonl). */
function transcriptIds(): string[] {
	return readdirSync(env.outputDir)
		.map((name) => /^agent-(.+)\.jsonl$/.exec(name)?.[1])
		.filter((id): id is string => id !== undefined);
}

/**
 * Record every `setTimeout` delay armed while the clock is frozen, and return the
 * (append-only) list. Issue #453 [c 8]: the deadline test counts ARMS by delay, not
 * timers — a normal run arms a poller and a footer too, so a raw timer count can
 * never answer "how many deadlines does this path create".
 */

/** The census's delay list for the CURRENT run — the only deadline budget used. */
const DEFAULT_BUDGET_MS = 30 * 60 * 1000;

describe("spawnBackgroundSession deadline independence (#448)", () => {
	/** A never-settling prompt keeps the run 'running' so the deadline can fire. */
	function hangPrompt(): void {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
	}

	it("aborts exactly once when the transcript write fails (real EISDIR) (#448)", async () => {
		vi.useFakeTimers();
		try {
			hangPrompt();
			mocks.session.abort.mockClear();
			setLogCwd(env.baseDir);
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline with a broken transcript",
				timeout: 5000,
			});

			// A REAL transcript failure: the recorded path is made a DIRECTORY, so
			// completeTranscript's appendFileSync throws EISDIR inside the timer.
			const transcriptPath = transcriptGetTranscriptPath(agent.id);
			rmSync(transcriptPath, { force: true });
			mkdirSync(transcriptPath);

			await vi.advanceTimersByTimeAsync(5001);

			// Status BEFORE abort (the settle path classifies 'stopped' from it),
			// the abort is not suppressed by the throwing write, and the failure is
			// surfaced in the log rather than absorbed.
			const after = getAgent(agent.id);
			expect(after?.status).toBe("stopped");
			expect(after?.error).toContain("Timed out after 5000ms");
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(readLog()).toContain("deadline bookkeeping failed");
			expect(readLog()).toContain("EISDIR");
		} finally {
			vi.useRealTimers();
		}
	});

	it("aborts exactly once when the status write fails (#448)", async () => {
		vi.useFakeTimers();
		try {
			hangPrompt();
			mocks.session.abort.mockClear();
			setLogCwd(env.baseDir);
			// Make updateAgentStatus itself throw: its emit is the fallible step (the
			// REAL bus swallows listener errors, so only a mock can force this).
			eventBusMock.emit.mockImplementation((event: { type: string }) => {
				if (event.type === "subagent:stopped") throw new Error("emit boom");
			});
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline with a throwing status write",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);

			expect(getAgent(agent.id)?.status).toBe("stopped");
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(readLog()).toContain("deadline bookkeeping failed");
			expect(readLog()).toContain("emit boom");
		} finally {
			vi.useRealTimers();
		}
	});

	it("survives a REJECTING abort() and records the deadline stop once (#448)", async () => {
		vi.useFakeTimers();
		try {
			hangPrompt();
			// Abort can reject when the session is mid-dispose. The deadline must
			// still record the stop, call it once, and never surface an unhandled
			// rejection (the .catch in armDeadline exists for exactly this).
			setLogCwd(env.baseDir);
			mocks.session.abort.mockRejectedValue(new Error("session disposing"));
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline with a rejecting abort",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);

			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(getAgent(agent.id)?.status).toBe("stopped");
			// The rejection is surfaced, not silently swallowed — this is what makes
			// the test discriminate the guard from a missing `.catch`.
			expect(readLog()).toContain("abort rejected");
			expect(readLog()).toContain("session disposing");
		} finally {
			vi.useRealTimers();
		}
	});

	it("survives a SYNCHRONOUSLY throwing abort() and logs it (#448)", async () => {
		vi.useFakeTimers();
		try {
			hangPrompt();
			setLogCwd(env.baseDir);
			// A timer callback must never throw uncaught — that crashes the host.
			mocks.session.abort.mockImplementation(() => {
				throw new Error("abort exploded sync");
			});
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline with a sync-throwing abort",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);

			expect(getAgent(agent.id)?.status).toBe("stopped");
			expect(readLog()).toContain("abort failed to start");
			expect(readLog()).toContain("abort exploded sync");
		} finally {
			vi.useRealTimers();
		}
	});

	it("arms exactly one default deadline for a direct spawn, at delay == budget (#453)", async () => {
		vi.useFakeTimers();
		// [c 8] Arm CENSUS, not a timer count: a normal run arms other timers too
		// (poller, footer), so count only the arms whose delay is the budget — with
		// the clock frozen, elapsed == 0 and the arm delay IS the budget.
		vi.setSystemTime(1_700_000_000_000);
		const census = recordTimeoutDelays();
		try {
			hangPrompt();
			mocks.session.abort.mockClear();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "direct spawn, no explicit timeout",
			});

			expect(census.delays.filter((ms) => ms === DEFAULT_BUDGET_MS)).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
			expect(mocks.session.abort).not.toHaveBeenCalled();

			// A live session dir the timer must NOT prune. The SDK's per-run dir is
			// stubbed out by the mocked SessionManager, so create it here.
			const sessionDir = backgroundSessionDir(agent.id);
			mkdirSync(sessionDir, { recursive: true });
			const runWritesBefore = fakePi.appendEntry.mock.calls.length;

			await vi.advanceTimersByTimeAsync(1);

			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			const after = getAgent(agent.id);
			expect(after?.status).toBe("stopped");
			expect(after?.error).toContain("Timed out after 1800000ms");
			// The timer NOW writes the classification snapshot (issue #453) — one
			// append, `failed` + `timeout`, a valid full entry — and prunes nothing.
			expect(fakePi.appendEntry.mock.calls.length).toBe(runWritesBefore + 1);
			const deadlineEntry = lastRunEntry() as unknown as SubagentRun;
			expect(deadlineEntry.status).toBe("failed");
			expect(deadlineEntry.errorCategory).toBe("timeout");
			expect(deadlineEntry.errorMessage).toContain("Timed out after 1800000ms");
			expect(isSubagentRunShape(deadlineEntry)).toBe(true);
			expect(existsSync(sessionDir)).toBe(true);
		} finally {
			census.restore();
			vi.useRealTimers();
		}
	});

	it("arms exactly one deadline for an explicit timeout, at delay == budget (#453)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		const census = recordTimeoutDelays();
		try {
			hangPrompt();
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "direct spawn, explicit timeout",
				timeout: 5000,
			});

			// ONE arm, and no second one hiding behind the default: an explicit
			// budget must not also arm a 30 m one.
			expect(census.delays.filter((ms) => ms === 5000)).toHaveLength(1);
			expect(census.delays.filter((ms) => ms === DEFAULT_BUDGET_MS)).toHaveLength(0);
		} finally {
			census.restore();
			vi.useRealTimers();
		}
	});

	it("arms the deadline before it returns, so a CALLER throw cannot unbounded the run (#453)", async () => {
		vi.useFakeTimers();
		try {
			hangPrompt();
			mocks.session.abort.mockClear();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "caller tail throws after the spawn",
			});

			// F1.4's measured hole: while the caller owned the deadline, a throw
			// between the spawn returning and the caller's arm left the run
			// UNBOUNDED. The arm now precedes the return, so the same throw is
			// harmless — the timer is already installed.
			expect(() => {
				throw new Error("caller tail boom");
			}).toThrow("caller tail boom");

			await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(getAgent(agent.id)?.status).toBe("stopped");
		} finally {
			vi.useRealTimers();
		}
	});

	it("clears a deadline armed before prompt() when the spawn throws synchronously (#448)", async () => {
		vi.useFakeTimers();
		try {
			let timersAtPrompt = -1;
			mocks.session.prompt.mockImplementation(() => {
				// Observe the arm ORDER: the deadline must already be armed here.
				timersAtPrompt = vi.getTimerCount();
				throw new Error("sync spawn boom");
			});
			mocks.session.abort.mockClear();

			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "sync spawn throw" }),
			).rejects.toThrow("sync spawn boom");

			// Armed BEFORE prompt() (an arm-after ordering leaves 0 here)...
			expect(timersAtPrompt).toBe(1);
			// ...and cleared in the sync-throw catch, before its own cleanup.
			expect(vi.getTimerCount()).toBe(0);

			const [id] = transcriptIds();
			expect(id).toBeDefined();
			const statusAfterThrow = getAgent(id)?.status;

			await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

			expect(mocks.session.abort).not.toHaveBeenCalled();
			expect(getAgent(id)?.status).toBe(statusAfterThrow);
		} finally {
			vi.useRealTimers();
		}
	});
});

// ---------------------------------------------------------------------------
// Issue #453 (ADR 0023 decisions 2/3): the deadline timer writes the terminal
// run-record SNAPSHOT (`failed` + `timeout` — the run vocabulary has no
// `stopped`) and prunes NOTHING. A still-writing SDK session holds its dir, so
// the dir decision belongs to the settle, from the settle's own category.
// ---------------------------------------------------------------------------

/** Every run entry appended so far, in append order. */
function runEntries(): SubagentRun[] {
	return fakePi.appendEntry.mock.calls
		.filter(([type]) => type === CUSTOM_ENTRY_TYPES.run)
		.map(([, run]) => run as SubagentRun);
}

/** The run entries that carry a terminal classification. */
function terminalRunEntries(): SubagentRun[] {
	return runEntries().filter((run) => run.status !== "running");
}

describe("spawnBackgroundSession deadline record (#453)", () => {
	/** A prompt that settles only when the test says so (a cooperative abort). */
	function heldPrompt(): { settle: () => void; reject: (err: Error) => void } {
		let settle!: () => void;
		let reject!: (err: Error) => void;
		mocks.session.prompt.mockReturnValue(
			new Promise<void>((resolve, fail) => {
				settle = resolve;
				reject = fail;
			}),
		);
		return { settle, reject };
	}

	/** The SDK's per-run dir is stubbed by the mock, so the test creates it. */
	function liveSessionDir(id: string): string {
		const dir = backgroundSessionDir(id);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	it("writes a failed/timeout snapshot, keeps the session dir, retires the registry entry (#453)", async () => {
		vi.useFakeTimers();
		try {
			heldPrompt();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline snapshot",
				timeout: 5000,
			});
			const sessionDir = liveSessionDir(agent.id);
			// Tracked at spawn: the registry means "an owner may still be running".
			expect(listInflightRuns().some((e) => e.id === agent.id)).toBe(true);

			await vi.advanceTimersByTimeAsync(5001);

			// Exactly ONE terminal entry, and it is the run vocabulary's shape:
			// `failed` + `timeout` (a `SubagentRun` has no `stopped` status).
			expect(terminalRunEntries()).toHaveLength(1);
			const entry = terminalRunEntries()[0];
			expect(entry.status).toBe("failed");
			expect(entry.errorCategory).toBe("timeout");
			expect(entry.errorMessage).toContain("Timed out after 5000ms");
			expect(entry.originalParams?.errorCategory).toBe("timeout");
			expect(isSubagentRunShape(entry)).toBe(true);
			// The terminal classification ends the "an owner may still run" claim.
			expect(listInflightRuns().some((e) => e.id === agent.id)).toBe(false);
			// ...but it does NOT delete a directory a live child may still write.
			expect(existsSync(sessionDir)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a later cooperative settle prunes the dir from ITS OWN category and writes no second classification (#453)", async () => {
		vi.useFakeTimers();
		try {
			const prompt = heldPrompt();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline then settle",
				timeout: 5000,
			});
			const sessionDir = liveSessionDir(agent.id);

			await vi.advanceTimersByTimeAsync(5001);
			expect(terminalRunEntries()).toHaveLength(1);

			// The abort finally lands: the run settles as an aborted stop.
			prompt.settle();
			await vi.advanceTimersByTimeAsync(0);

			// The settle pruned with its own category (the pre-set timeout is not
			// transport-retryable). One flag for write+prune would have skipped this
			// prune entirely (mutant M4).
			expect(existsSync(sessionDir)).toBe(false);
			// TWO records now — the deadline snapshot and the settle's payload
			// AMENDMENT (ADR 0023 decision 4) — but exactly ONE classification:
			// the amendment must never re-open what the run was (mutant M7).
			const terminal = terminalRunEntries();
			expect(terminal).toHaveLength(2);
			expect(new Set(terminal.map((run) => `${run.status}/${run.errorCategory}`))).toEqual(
				new Set(["failed/timeout"]),
			);
			expect(getAgent(agent.id)?.status).toBe("stopped");
		} finally {
			vi.useRealTimers();
		}
	});

	it("a throwing deadline append neither escapes the timer nor suppresses the abort (#453)", async () => {
		vi.useFakeTimers();
		try {
			const prompt = heldPrompt();
			mocks.session.abort.mockClear();
			setLogCwd(env.baseDir);
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline with a throwing append",
				timeout: 5000,
			});
			const sessionDir = liveSessionDir(agent.id);
			// The mock RECORDS a call even when it throws, so the honest witness for
			// "the write landed" is a store of its own: the next run-entry append
			// throws, and only the ones that return are collected.
			let throwNext = true;
			const landed: SubagentRun[] = [];
			fakePi.appendEntry.mockImplementation((type: string, data: unknown) => {
				if (type !== CUSTOM_ENTRY_TYPES.run) return;
				if (throwNext) {
					throwNext = false;
					throw new Error("append boom");
				}
				landed.push(data as SubagentRun);
			});
			try {
				await vi.advanceTimersByTimeAsync(5001);

				// The abort is independent of the write (it precedes it), the failure is
				// surfaced, and the timer callback did not throw into the event loop.
				expect(mocks.session.abort).toHaveBeenCalledTimes(1);
				expect(getAgent(agent.id)?.status).toBe("stopped");
				expect(readLog()).toContain("deadline record write failed");
				expect(readLog()).toContain("append boom");
				// Nothing landed: no terminal record, and no prune either.
				expect(landed.filter((run) => run.status !== "running")).toHaveLength(0);
				expect(existsSync(sessionDir)).toBe(true);
				expect(readLog()).not.toContain("Background run settled");

				// `entryWritten` was NOT set by the failed append, so the settle still
				// CLASSIFIES the run (it does not amend a record that never landed).
				prompt.settle();
				await vi.advanceTimersByTimeAsync(0);
				const terminal = landed.filter((run) => run.status !== "running");
				expect(terminal).toHaveLength(1);
				expect(terminal[0].status).toBe("failed");
				expect(terminal[0].errorCategory).toBe("timeout");
				expect(readLog()).toContain("Background run settled");
				expect(readLog()).not.toContain("Background run amended");
				expect(existsSync(sessionDir)).toBe(false);
			} finally {
				fakePi.appendEntry.mockReset();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("a late settle AMENDS the payload with output produced after the deadline (#453 [c 4])", async () => {
		vi.useFakeTimers();
		try {
			const prompt = heldPrompt();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "late output",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);
			const [snapshot] = terminalRunEntries();
			expect(snapshot.fullOutput).toBeUndefined();
			expect(snapshot.cost).toBe(0);

			// The child kept working until the abort landed: a real assistant turn
			// (and its usage) arrives AFTER the deadline. Today's shipped settle
			// finalized BEFORE capturing, so the amendment would persist "".
			//
			// `stopReason: "length"` is deliberate: it makes this settle's OWN
			// classification differ from the snapshot's (`length`, not `aborted`), so
			// an amendment that re-derived the classification from this call instead
			// of the snapshot would be visible below (mutant M7).
			mocks.session.messages = [
				{ role: "user", content: "probe task" },
				{ role: "assistant", content: [{ type: "text", text: "work done past the deadline" }], stopReason: "length" },
			];
			prompt.settle();
			await vi.advanceTimersByTimeAsync(0);

			const terminal = terminalRunEntries();
			expect(terminal).toHaveLength(2);
			const amendment = terminal[1];
			// The payload moved...
			expect(amendment.fullOutput).toBe("work done past the deadline");
			expect(amendment.outputSummary).toBe("work done past the deadline");
			// ...and the classification did not (same claim, no second one).
			expect(amendment.status).toBe("failed");
			expect(amendment.errorCategory).toBe("timeout");
			expect(amendment.errorMessage).toBe("Timed out after 5000ms");
			// The snapshot's 'aborted', NOT this settle's 'length' — a payload
			// amendment never re-opens the classification.
			expect(amendment.stopReason).toBe("aborted");
			expect(amendment.stopReason).toBe(snapshot.stopReason);
			expect(amendment.id).toBe(agent.id);
			expect(isSubagentRunShape(amendment)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	/**
	 * Issue #648 (Q2, pin 1): the deadline writes a classification SNAPSHOT, not a
	 * measurement — a still-running agent's usage is zero/partial, so the footer
	 * must not record it. The payload lands on the AMENDMENT, once per model group.
	 * This is the falsifier: a snapshot that appends (or an amendment that skips)
	 * fails here, and no new marker field is introduced to make it pass.
	 */
	it("appends NO usage on the deadline snapshot, and one entry per model group on the amendment (#648 pin 1)", async () => {
		vi.useFakeTimers();
		const hostUsage = (total: number): Record<string, unknown> => ({
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
		});
		const turn = (provider: string, model: string, total: number): Record<string, unknown> => ({
			role: "assistant",
			provider,
			model,
			content: [{ type: "text", text: "working" }],
			usage: hostUsage(total),
		});
		try {
			const prompt = heldPrompt();
			mocks.session.messages = [turn("anthropic", "claude-sonnet-4-5", 0.01)];
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline then spend",
				timeout: 5000,
			});

			await vi.advanceTimersByTimeAsync(5001);
			// The snapshot: a run record and NO footer entry (Q2's falsifier).
			expect(terminalRunEntries()).toHaveLength(1);
			expect(fakePi.appendUsage).not.toHaveBeenCalled();

			// A second model's turn lands before the late settle; the amendment is
			// the write that measures it.
			mocks.session.messages = [
				turn("anthropic", "claude-sonnet-4-5", 0.01),
				turn("openai", "gpt-5", 0.02),
			];
			prompt.settle();
			await vi.advanceTimersByTimeAsync(0);

			expect(terminalRunEntries()).toHaveLength(2);
			const records = fakePi.appendUsage.mock.calls.map(([record]) => record as Record<string, unknown>);
			expect(records).toHaveLength(2);
			expect(records.map((record) => `${record.provider as string}/${record.model as string}`).sort()).toEqual([
				"anthropic/claude-sonnet-4-5",
				"openai/gpt-5",
			]);
			expect(records.every((record) => record.kind === "subagent")).toBe(true);
			expect(records.every((record) => typeof record.note === "string")).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shortens the armed delay by the setup time already spent, and the reason still names the budget (#453 [c 8])", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		const census = recordTimeoutDelays();
		try {
			heldPrompt();
			mocks.session.abort.mockClear();
			// Inject 1 234 ms of setup between record creation and the arm: the run
			// entry persist is the statement that sits between them. A frozen clock
			// plus this shift is the measured drift (F5.1).
			fakePi.appendEntry.mockImplementationOnce(() => {
				vi.setSystemTime(Date.now() + 1234);
			});
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "setup delay",
				timeout: 5000,
			});

			// The budget is 5000; the armed delay is the REMAINDER (mutant M8 arms
			// the full budget and drifts past the displayed deadlineAt).
			expect(census.delays.filter((ms) => ms === 5000)).toEqual([]);
			expect(census.delays.filter((ms) => ms === 5000 - 1234)).toHaveLength(1);

			await vi.advanceTimersByTimeAsync(5000 - 1234 - 1);
			expect(mocks.session.abort).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			// Mutant M9: the reason reports the BUDGET, never the remainder.
			expect(getAgent(agent.id)?.error).toContain("Timed out after 5000ms");
			expect(getAgent(agent.id)?.error).not.toContain("3766");
		} finally {
			census.restore();
			vi.useRealTimers();
		}
	});

	it("a zero remainder still aborts, immediately, with the full-budget reason (#453 [c 8])", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		const census = recordTimeoutDelays();
		try {
			heldPrompt();
			mocks.session.abort.mockClear();
			// Setup took LONGER than the budget: the remainder clamps to 0 rather
			// than going negative (a negative delay is an instant kill / an overflow,
			// and normalizeTimeout would read 0 as "no timeout" — the wrong path).
			fakePi.appendEntry.mockImplementationOnce(() => {
				vi.setSystemTime(Date.now() + 6000);
			});
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "over-budget setup",
				timeout: 5000,
			});

			expect(census.delays.filter((ms) => ms === 0)).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(getAgent(agent.id)?.error).toContain("Timed out after 5000ms");
		} finally {
			census.restore();
			vi.useRealTimers();
		}
	});

	it("does not retain for retry on the timeout classification, even when the settle is transport-shaped (#453)", async () => {
		vi.useFakeTimers();
		try {
			const prompt = heldPrompt();
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "deadline then transport-shaped settle",
				timeout: 5000,
				// A retry-eligible dispatch: attempt 1, background, has originalParams.
				originalParams: { background: true },
			});
			const sessionDir = liveSessionDir(agent.id);
			// Big enough that the retention rule WOULD retain it (it refuses dirs
			// under RETAINED_MIN_BYTES).
			writeFileSync(join(sessionDir, "session.jsonl"), "x".repeat(4096));

			await vi.advanceTimersByTimeAsync(5001);
			const snapshot = terminalRunEntries()[0];
			// The retention gate, evaluated on the snapshot's own fields: `timeout`
			// is not a transport failure, so a deadline-stopped run is never retained.
			expect(
				isTransportRetryable({
					status: snapshot.status,
					errorCategory: snapshot.errorCategory,
					errorMessage: snapshot.errorMessage,
					attempt: snapshot.attempt,
					originalParams: snapshot.originalParams,
				}),
			).toBe(false);
			expect(existsSync(join(sessionDir, ".transport-retained"))).toBe(false);

			// The settle arrives with a transport-shaped failure; the classification
			// it settles on is still the pre-set timeout (F4.2), so it prunes.
			prompt.reject(new Error("socket hang up"));
			await vi.advanceTimersByTimeAsync(0);
			expect(existsSync(sessionDir)).toBe(false);
			expect(terminalRunEntries()[0].errorCategory).toBe("timeout");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("spawnBackgroundSession per-agent timeout (issue #28 W3)", () => {
	const VALID_UUID = "9a8b7c6d-5e4f-3a2b-1c0d-9e8f7a6b5c4d";

	it("aborts the session and marks stopped after the deadline", async () => {
		vi.useFakeTimers();
		try {
			// A never-resolving prompt keeps the agent 'running' past the deadline.
			mocks.session.prompt.mockReturnValue(new Promise(() => {}));
			mocks.session.abort.mockClear();
			const { spawnBackgroundSession, getAgent } = await import("../session-manager");
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test timeout",
				timeout: 5000,
			});

			// Advance past the deadline — the timer fires, flips status, aborts.
			await vi.advanceTimersByTimeAsync(5001);

			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			const after = getAgent(agent.id);
			expect(after?.status).toBe("stopped");
			expect(after?.error).toContain("Timed out after 5000ms");
			expect(after?.completedAt).toBeDefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not abort when the agent completes before the deadline", async () => {
		vi.useFakeTimers();
		try {
			mocks.session.prompt.mockResolvedValue(undefined);
			mocks.session.messages = [
				{ role: "user", content: "probe task" },
				{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
			];
			mocks.session.abort.mockClear();
			const { spawnBackgroundSession, getAgent } = await import("../session-manager");
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test completes in time",
				timeout: 5000,
			});

			// Let the prompt settle (completed), then pass the deadline.
			await Promise.resolve();
			await vi.advanceTimersByTimeAsync(5001);

			const after = getAgent(agent.id);
			expect(after?.status).toBe("completed");
			expect(mocks.session.abort).not.toHaveBeenCalled();
			// M2: the timeout handle must actually be CLEARED, not just guarded
			// by completedAt — a leaked timer would fire on a future spawn.
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a zero timeout is 'no explicit timeout' — the default applies to a direct spawn (#448)", async () => {
		vi.useFakeTimers();
		try {
			mocks.session.prompt.mockReturnValue(new Promise(() => {}));
			mocks.session.abort.mockClear();
			const { spawnBackgroundSession } = await import("../session-manager");
			// Pre-#448 a zero timeout armed NO timer, because the index caller owned
			// the no-timeout default. A DIRECT spawn now owns that default unless
			// told otherwise (#448), so 0 means "no explicit timeout" → 30 m.
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test zero timeout",
				timeout: 0,
			});

			await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
			expect(mocks.session.abort).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("neutralizes an oversized raw timeout to the background default (m1)", async () => {
		vi.useFakeTimers();
		try {
			mocks.session.prompt.mockReturnValue(new Promise(() => {}));
			mocks.session.abort.mockClear();
			const { spawnBackgroundSession, getAgent } = await import("../session-manager");
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test oversized timeout",
				// Direct spawnBackgroundSession call (no resolveSubagentParams):
				// a raw overflow value must not become an instant kill. #240:
				// normalizeTimeout maps it to undefined → the 30m default.
				timeout: 2 ** 31,
			});
			// Normalized to the 30m default — 1ms is NOT enough to fire.
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.session.abort).not.toHaveBeenCalled();
			// It fires at the 30m background default.
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(getAgent(agent.id)?.status).toBe("stopped");
		} finally {
			vi.useRealTimers();
		}
	});

	it("honors an explicit timeout beyond 30 minutes (no ceiling) (#240)", async () => {
		vi.useFakeTimers();
		try {
			mocks.session.prompt.mockReturnValue(new Promise(() => {}));
			mocks.session.abort.mockClear();
			const { spawnBackgroundSession, getAgent } = await import("../session-manager");
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test long explicit timeout",
				timeout: 45 * 60 * 1000,
			});

			// The pre-#240 30min clamp would have fired here; an explicit 45m
			// timeout must be honored verbatim — no ceiling.
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
			expect(mocks.session.abort).not.toHaveBeenCalled();
			expect(getAgent(agent.id)?.status).toBe("running");

			// It fires at the explicit 45m deadline.
			await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(getAgent(agent.id)?.status).toBe("stopped");
			expect(getAgent(agent.id)?.error).toContain("Timed out after 2700000ms");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("spawnBackgroundSession gitMode branch lifecycle (issue #28 W4)", () => {
	const VALID_UUID = "4a5b6c7d-8e9f-0a1b-2c3d-4e5f6a7b8c9d";

	function resetGitMocks() {
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.getHeadState.mockReset();
		mocks.git.createWorkBranch.mockReset();
		mocks.git.captureDiff.mockReset();
		mocks.git.restoreHead.mockReset();
		mocks.git.deleteBranch.mockReset();
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.commitAll.mockReset();
		mocks.git.captureWorkingDiff.mockReset();
		// Setup reads the starting HEAD state; the cleanup concurrency guard reads
		// the current branch and expects it to still be the work branch.
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
		mocks.git.getCurrentBranch.mockReturnValue("brl-subagent-abc12345");
		mocks.git.newWorkBranchName.mockReturnValue("brl-subagent-abc12345");
		mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-abc12345" });
		mocks.git.captureDiff.mockReturnValue({ ok: true, diff: "diff --git a/x.ts b/x.ts" });
		mocks.git.restoreHead.mockReturnValue({ ok: true });
		mocks.git.deleteBranch.mockReturnValue({ ok: true });
		// C1: base tree clean at setup; agent dirt exists at teardown.
		mocks.git.hasUncommittedChanges
			.mockReturnValueOnce(false)         // setup: clean tree
			.mockReturnValue(true);             // teardown: agent dirt to commit
		mocks.git.commitAll.mockReturnValue({ ok: true, sha: "abc123" });
		mocks.git.captureWorkingDiff.mockReturnValue("diff --git a/y.ts b/y.ts");
	}

	it("creates a work branch before the prompt when gitMode=branch", async () => {
		resetGitMocks();
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test git mode",
			gitMode: "branch",
		});

		expect(mocks.git.getHeadState).toHaveBeenCalledTimes(1);
		expect(mocks.git.createWorkBranch).toHaveBeenCalledTimes(1);
		// The session's prompt was called with the fence-wrapped task.
		expect(mocks.session.prompt).toHaveBeenCalledTimes(1);
	});

	it("does not touch git when gitMode is none/undefined", async () => {
		resetGitMocks();
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test no git",
		});

		expect(mocks.git.getHeadState).not.toHaveBeenCalled();
		expect(mocks.git.createWorkBranch).not.toHaveBeenCalled();
	});

	it("throws (refusing to spawn unisolated) when branch creation fails", async () => {
		resetGitMocks();
		mocks.git.createWorkBranch.mockReturnValue({ ok: false, error: "dirty tree" });
		const { spawnBackgroundSession } = await import("../session-manager");
		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test git fail",
				gitMode: "branch",
			})
		).rejects.toThrow(/Refusing to spawn the background agent unisolated/);
		// No session was started.
		expect(mocks.session.prompt).not.toHaveBeenCalled();
	});

	it("captures the diff and discards the branch on completion", async () => {
		resetGitMocks();
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test git complete",
			gitMode: "branch",
		});
		// Let the .then run.
		await new Promise((r) => setTimeout(r, 0));

		expect(mocks.git.captureDiff).toHaveBeenCalledTimes(1);
		expect(mocks.git.restoreHead).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ branch: "main", detached: false })
		);
		expect(mocks.git.deleteBranch).toHaveBeenCalledTimes(1);
		const after = getAgent(agent.id);
		expect(after?.status).toBe("completed");
		expect(after?.result?.gitBranch).toBe("brl-subagent-abc12345");
		expect(after?.result?.gitDiff).toContain("diff --git");
		// Issue #122 nit: the usage merge must preserve the branch's real
		// exitCode (0 on the completed path — not clobbered by the seed).
		expect(after?.result?.exitCode).toBe(0);
		// Issue #466: the tree is verified off the work branch, so the durable
		// record has nothing left to repair.
		expect(readHeadState(fakeCtx.cwd).state).toBe("absent");
	});

	it("captures any partial diff and discards the branch on failure", async () => {
		resetGitMocks();
		mocks.session.prompt.mockRejectedValue(new Error("auth failed"));
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test git fail run",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		// Partial work before the failure is still worth capturing; the branch
		// is discarded either way.
		expect(mocks.git.captureDiff).toHaveBeenCalledTimes(1);
		expect(mocks.git.restoreHead).toHaveBeenCalledTimes(1);
		expect(mocks.git.deleteBranch).toHaveBeenCalledTimes(1);
		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.result?.gitDiff).toContain("diff --git");
	});

	it("#302: restores a DETACHED start and still deletes the work branch", async () => {
		resetGitMocks();
		// Spawn started from a detached HEAD (CI PR builds): the captured state
		// carries the sha + detached=true, while getCurrentBranch would only ever
		// report the "HEAD" pseudo-ref.
		mocks.git.getHeadState.mockReturnValue({ sha: "deadbeefcafe", detached: true, branch: "HEAD" });
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test detached start",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		// The diff base is the captured sha — the branch label is uselessly "HEAD".
		expect(mocks.git.captureDiff).toHaveBeenCalledWith(expect.anything(), "deadbeefcafe");
		// Teardown re-detaches at the captured sha (checkout --detach <sha>)...
		expect(mocks.git.restoreHead).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ sha: "deadbeefcafe", detached: true })
		);
		// ...and the work branch is deleted regardless — the pre-fix leak.
		expect(mocks.git.deleteBranch).toHaveBeenCalledWith(expect.anything(), "brl-subagent-abc12345");
	});

	it("review C: a throwing settle still tears the work branch down (catch-all)", async () => {
		resetGitMocks();
		// The aborted path calls updateAgentStatus(id, 'stopped') BEFORE its own
		// cleanupWorkBranch(). Force that emit to throw so control jumps straight
		// to markTerminalBestEffort without the normal teardown having run — the
		// catch-all must still restore + delete the work branch.
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted" },
		];
		eventBusMock.emit.mockImplementation((event: { type: string }) => {
			if (event.type === "subagent:stopped") throw new Error("emit exploded");
		});

		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test settle throw teardown",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 10));

		// The normal cleanup never ran — only the catch-all can have restored and
		// deleted. Pre-fix the work branch survived, stranding the repo.
		expect(mocks.git.restoreHead).toHaveBeenCalledTimes(1);
		expect(mocks.git.deleteBranch).toHaveBeenCalledTimes(1);
		expect(mocks.git.deleteBranch).toHaveBeenCalledWith(
			expect.anything(),
			"brl-subagent-abc12345"
		);
		expect(getAgent(agent.id)?.status).toBe("stopped");
	});

	// Issue #466: the durable head state is the write-ahead half of the branch
	// lifecycle — written BEFORE the branch exists (M1/M2), and cleared only once
	// the tree is verified off the branch (M3/M4).
	it("writes the durable head state BEFORE the work branch exists (M1/M2)", async () => {
		resetGitMocks();
		let duringCheckout: ReturnType<typeof readHeadState> | undefined;
		mocks.git.createWorkBranch.mockImplementation(() => {
			duringCheckout = readHeadState(fakeCtx.cwd);
			return { ok: false, error: "checkout failed" };
		});
		const { spawnBackgroundSession } = await import("../session-manager");
		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test head state write point",
				gitMode: "branch",
			})
		).rejects.toThrow(/Refusing to spawn the background agent unisolated/);

		const written = duringCheckout?.state === "ok" ? duringCheckout.record : undefined;
		expect(written?.workBranch).toBe("brl-subagent-abc12345");
		expect(written?.base).toMatchObject({ branch: "main", sha: "abc123def456", detached: false });
		expect(written?.kind).toBe("background");
		// The checkout failed, so nothing was created and nothing needs repair.
		expect(readHeadState(fakeCtx.cwd).state).toBe("absent");
	});

	it("a FAILED restore keeps the head state, and a verified one clears it (M3/M4)", async () => {
		resetGitMocks();
		mocks.git.restoreHead.mockReturnValue({ ok: false, error: "would be overwritten" });
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test failed restore keeps the record",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		// The tree is still on the work branch: the record is the only copy of the base.
		expect(readHeadState(fakeCtx.cwd).state).toBe("ok");
	});
});

describe("W4 concurrency guard — cleanup when another spawn moved the tree", () => {
	const VALID_UUID = "5e6f7a8b-9c0d-1e2f-3a4b-5c6d7e8f9a0b";

	it("skips restore/delete when the tree is no longer on our work branch", async () => {
		// Setup: base is main, work branch created.
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.getHeadState.mockReset();
		mocks.git.createWorkBranch.mockReset();
		mocks.git.captureDiff.mockReset();
		mocks.git.restoreHead.mockReset();
		mocks.git.deleteBranch.mockReset();
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.commitAll.mockReset();
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
		mocks.git.getCurrentBranch
			.mockReturnValue("brl-subagent-other"); // cleanup: ANOTHER spawn's branch
		mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-abc12345" });
		mocks.git.hasUncommittedChanges.mockReturnValue(false);

		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test concurrent cleanup",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		// The tree moved — do NOT yank it back, do NOT delete the other's context.
		expect(mocks.git.restoreHead).not.toHaveBeenCalled();
		expect(mocks.git.deleteBranch).not.toHaveBeenCalled();
	});
});

describe("W4 review fixes — C1 dirty tree, commit-on-teardown, M1 aborted diff, C2 lock", () => {
	const VALID_UUID = "6a7b8c9d-0e1f-2a3b-4c5d-6e7f8a9b0c1d";

	it("C1: refuses to spawn when the base tree has uncommitted changes", async () => {
		// Setup-time dirty tree — isolation cannot be guaranteed.
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.createWorkBranch.mockReset();
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.hasUncommittedChanges.mockReturnValue(true);
		mocks.git.getHeadState.mockReset();
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });

		const { spawnBackgroundSession } = await import("../session-manager");
		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "test dirty tree",
				gitMode: "branch",
			})
		).rejects.toThrow(/uncommitted changes/);
		// No branch was created, no prompt was started.
		expect(mocks.git.createWorkBranch).not.toHaveBeenCalled();
		expect(mocks.session.prompt).not.toHaveBeenCalled();
	});

	it("C1: commits the agent's work before capturing the diff at teardown", async () => {
		resetGitMocks();
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test commit teardown",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		// Dirty at teardown → commitAll ran before captureDiff.
		expect(mocks.git.commitAll).toHaveBeenCalledTimes(1);
		const after = getAgent(agent.id);
		expect(after?.result?.gitDiff).toContain("diff --git");
	});

	it("C1: falls back to working-tree diff when commitAll fails (no git identity)", async () => {
		resetGitMocks();
		mocks.git.commitAll.mockReturnValue({ ok: false, error: "no identity" });
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test commit fail",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		expect(mocks.git.captureWorkingDiff).toHaveBeenCalledTimes(1);
		const after = getAgent(agent.id);
		expect(after?.result?.gitDiff).toContain("diff --git a/y.ts");
	});

	it("M1: records the diff on the ABORTED path (stop/timeout)", async () => {
		resetGitMocks();
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test aborted diff",
			gitMode: "branch",
		});
		await new Promise((r) => setTimeout(r, 0));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("stopped");
		expect(after?.result?.gitBranch).toBe("brl-subagent-abc12345");
		expect(after?.result?.gitDiff).toContain("diff --git");
		// Issue #122 nit: the usage merge must NOT clobber the branch's real
		// exitCode — the aborted path sets exitCode 1 and the seed must stay
		// absent-preserving (a blunt seed after the spread would reset it to 0).
		expect(after?.result?.exitCode).toBe(1);
	});

	it("C2: a second concurrent branch-mode spawn waits for the first's lock", async () => {
		// First spawn: prompt that we control (deferred).
		resetGitMocks();
		let resolveFirstPrompt!: () => void;
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolveFirstPrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		const first = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "first lock holder",
			gitMode: "branch",
		});
		// First spawn acquired the lock; its getHeadState read 'main'.
		expect(mocks.git.getHeadState).toHaveBeenCalledTimes(1);

		// Second spawn on the SAME cwd must block until the first settles.
		mocks.git.getHeadState.mockReset();
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.createWorkBranch.mockReset();
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
		mocks.git.getCurrentBranch.mockReturnValue("main");
		mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-second" });
		mocks.git.hasUncommittedChanges.mockReturnValue(false);
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));

		let secondSettled = false;
		const secondPromise = spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "second waiting",
			gitMode: "branch",
		}).then(() => { secondSettled = true; });

		// Give the second spawn a tick — it must NOT have acquired the lock.
		await new Promise((r) => setTimeout(r, 50));
		expect(secondSettled).toBe(false);
		expect(mocks.git.getHeadState).not.toHaveBeenCalled();

		// First settles → its .then runs cleanupWorkBranch → releases the lock.
		resolveFirstPrompt();
		await new Promise((r) => setTimeout(r, 0));

		// Second now proceeds: getHeadState (setup) is called again.
		await new Promise((r) => setTimeout(r, 20));
		expect(mocks.git.getHeadState).toHaveBeenCalled();
		await secondPromise;
		expect(secondSettled).toBe(true);
	});

	// The lock chain must be a QUEUE, not a flat mutex: with three spawns
	// waiting on the same repo, releasing the head must hand the lock to the
	// NEXT waiter only — the third must keep waiting behind the new head.
	// (releaseGitLock deletes the map entry ONLY when it is still the head of
	// the chain; a queued spawn behind us replaced the entry with its own.)
	it("C2: a third queued branch-mode spawn keeps waiting behind the SECOND (lock is a chain, not a flat mutex)", async () => {
		resetGitMocks();
		// One repository for all three → one shared lock key.
		mocks.git.getRepoRoot.mockReturnValue("/repo-chain");
		// Every spawn's setup reads the starting HEAD state on 'main'; the
		// teardown guard sees the tree already off our work branch (so it skips
		// restore/delete and only the lock ordering is under test).
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.getCurrentBranch.mockReturnValue("main");
		mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-chain" });
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.hasUncommittedChanges.mockReturnValue(false);
		// One deferred gate PER prompt() call, pushed in spawn order A, B, C.
		const gates: Array<() => void> = [];
		mocks.session.prompt.mockImplementation(
			() => new Promise<void>((r) => { gates.push(r); }),
		);

		const { spawnBackgroundSession } = await import("../session-manager");
		// A: acquires the lock and reaches its prompt.
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "chain A",
			gitMode: "branch",
		});
		expect(gates).toHaveLength(1);
		// B and C queue behind A — they must not have touched git at all.
		let bSettled = false;
		let cSettled = false;
		const bPromise = spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "chain B",
			gitMode: "branch",
		}).then(() => { bSettled = true; });
		const cPromise = spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "chain C",
			gitMode: "branch",
		}).then(() => { cSettled = true; });
		await new Promise((r) => setTimeout(r, 50));
		expect(bSettled).toBe(false);
		expect(cSettled).toBe(false);
		expect(mocks.git.createWorkBranch).toHaveBeenCalledTimes(1); // A only

		// Release A → the lock passes to B (the new head), NOT to C as well.
		gates[0]();
		await new Promise((r) => setTimeout(r, 50));
		expect(mocks.git.createWorkBranch).toHaveBeenCalledTimes(2);
		expect(bSettled).toBe(true);
		expect(cSettled).toBe(false);

		// Release B → only now does C proceed.
		gates[1]();
		await new Promise((r) => setTimeout(r, 50));
		expect(mocks.git.createWorkBranch).toHaveBeenCalledTimes(3);
		expect(cSettled).toBe(true);

		// C is the chain head now — release it so nothing dangles.
		gates[2]();
		await bPromise;
		await cPromise;
		await new Promise((r) => setTimeout(r, 20));
	});

	// Issue #224: the lock map used to be keyed by the raw cwd path, so two
	// concurrent branch-mode spawns whose cwds are different directories of the
	// SAME repository took different locks — exactly the hazard the lock's own
	// comment describes (one reading the other's work branch as its base, and
	// teardowns fighting over the shared working tree). The key is now the
	// resolved repository root.
	it("C2: a second branch-mode spawn in a DIFFERENT cwd of the SAME repo waits for the first's lock", async () => {
		resetGitMocks();
		// Both cwds live inside one repository.
		mocks.git.getRepoRoot.mockReturnValue("/repo");
		let resolveFirstPrompt!: () => void;
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolveFirstPrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "first lock holder",
			gitMode: "branch",
			cwd: "/repo/a",
		});
		expect(mocks.git.getHeadState).toHaveBeenCalledTimes(1);

		// Second spawn, a DIFFERENT directory of the same repository, must
		// block on the same lock.
		mocks.git.getHeadState.mockReset();
		mocks.git.getHeadState.mockReturnValue({ sha: "abc123def456", detached: false, branch: "main" });
		mocks.git.getCurrentBranch.mockReset();
		mocks.git.createWorkBranch.mockReset();
		mocks.git.hasUncommittedChanges.mockReset();
		mocks.git.getCurrentBranch.mockReturnValue("main");
		mocks.git.createWorkBranch.mockReturnValue({ ok: true, branch: "brl-subagent-second" });
		mocks.git.hasUncommittedChanges.mockReturnValue(false);
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));

		let secondSettled = false;
		const secondPromise = spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "second waiting",
			gitMode: "branch",
			cwd: "/repo/b",
		}).then(() => { secondSettled = true; });

		await new Promise((r) => setTimeout(r, 50));
		expect(secondSettled).toBe(false);
		expect(mocks.git.getHeadState).not.toHaveBeenCalled();

		resolveFirstPrompt();
		await new Promise((r) => setTimeout(r, 20));
		expect(mocks.git.getHeadState).toHaveBeenCalled();
		await secondPromise;
		expect(secondSettled).toBe(true);
	});

	// Issue #224 (fallback path): when the cwd is not inside a repository the
	// key degrades to the cwd path, so two different non-repo directories must
	// NOT serialize.
	it("C2: two branch-mode spawns in DIFFERENT non-repo cwds do not serialize", async () => {
		resetGitMocks();
		mocks.git.getRepoRoot.mockReturnValue(undefined);
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "first" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession } = await import("../session-manager");
		const first = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "first non-repo",
			gitMode: "branch",
			cwd: "/not-a-repo-a",
		});
		expect(first.status).not.toBe("failed");

		const secondPromise = spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "second non-repo",
			gitMode: "branch",
			cwd: "/not-a-repo-b",
		});
		// The first spawn's setup consumed the queued clean-tree read; the second
		// spawn's own setup must also see a clean tree so the only thing under
		// test is the lock.
		mocks.git.hasUncommittedChanges.mockReturnValue(false);
		// No shared lock → the second spawn reaches setup without waiting for
		// the first to settle.
		await expect(Promise.race([
			secondPromise,
			new Promise((_, reject) => setTimeout(() => reject(new Error("second spawn blocked")), 100)),
		])).resolves.toBeDefined();
	});
});

describe("settle handlers never throw — missing transcript / throwing emit (issue #53)", () => {
	// Issue #53: spawnBackgroundSession's .then/.catch settle handlers run in
	// promise callbacks — a throw (fs failure, deleted transcript, emit error)
	// would escape as an uncaughtException and kill the whole pi process.
	// These tests pin the defensive try/catch + markTerminalBestEffort.
	const fs = require("node:fs") as typeof import("node:fs");
	const path = require("node:path") as typeof import("node:path");

	// Track ids spawned inside this block so afterEach can clean up the
	// persisted record and transcript files (in the per-test TEMP dirs, #52).
	const spawnedIds: string[] = [];

	const cleanupPiFiles = () => {
		for (const id of spawnedIds) {
			try { fs.unlinkSync(path.join(env.storageDir, `${id}.json`)); } catch { /* ok */ }
			try { fs.unlinkSync(path.join(env.outputDir, `agent-${id}.jsonl`)); } catch { /* ok */ }
		}
		spawnedIds.length = 0;
	};

	afterEach(cleanupPiFiles);

	it("does not crash when the transcript is deleted before a FAILING run settles", async () => {
		// Deferred reject: the prompt rejects on a later macrotask so the file
		// can be deleted between spawn and settle (pre-fix, the settle-path
		// completeTranscript would throw "Transcript not found" → uncaught).
		mocks.session.prompt.mockReturnValue(
			new Promise((_, reject) => {
				setTimeout(() => reject(new Error("auth failed")), 0);
			})
		);
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test transcript deleted (fail)",
		});
		spawnedIds.push(agent.id);
		// startTranscript ran during spawn, so the file exists — delete it
		// BEFORE the deferred rejection settles.
		fs.unlinkSync(path.join(env.outputDir, `agent-${agent.id}.jsonl`));

		// Let the deferred rejection settle.
		await new Promise((r) => setTimeout(r, 10));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.completedAt).toBeDefined();
		expect(after?.error).toBe("auth failed");
	});

	it("does not crash when the failed-event emit throws (defensive wrapper)", async () => {
		mocks.session.prompt.mockRejectedValue(new Error("auth failed"));
		// The real event-bus never throws, but any throw from a settle-handler
		// step must be contained — force emit to blow up on the failure event.
		eventBusMock.emit.mockImplementation((event: { type: string }) => {
			if (event.type === "subagent:failed") throw new Error("emit exploded");
		});
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test emit throws",
		});
		spawnedIds.push(agent.id);

		await new Promise((r) => setTimeout(r, 10));

		// The record was already flipped terminal before the emit; the catch
		// wrapper logs and best-effort keeps it terminal — never rethrows.
		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.completedAt).toBeDefined();
	});

	it("sanitizes error messages (issue #30) before persist/echo — cwd paths are neutralized", async () => {
		// F7: prompt() rejection messages can embed absolute paths (cwd prefixes,
		// spawn commands). The .catch handler persists agent.error (disk) and
		// echoes it into the subagent:failed event — both must carry the
		// SANITIZED form so the local filesystem structure does not leak into the
		// main agent's context or onto disk.
		mocks.session.prompt.mockRejectedValue(
			new Error("config load failed: /tmp/brl-test-cwd/.pi/settings.json")
		);
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test error sanitization",
		});
		spawnedIds.push(agent.id);

		await new Promise((r) => setTimeout(r, 10));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.error).toContain("<cwd>");
		expect(after?.error).toContain(".pi/settings.json");
		expect(after?.error).not.toContain("/tmp/brl-test-cwd");

		// The subagent:failed event must carry the sanitized form too.
		const failedEvents = eventBusMock.emit.mock.calls
			.map(([e]) => e as { type: string; data?: { error?: string } })
			.filter((e) => e.type === "subagent:failed");
		expect(failedEvents.length).toBe(1);
		expect(failedEvents[0].data?.error).not.toContain("/tmp/brl-test-cwd");
		expect(failedEvents[0].data?.error).toContain("<cwd>");
	});

	it("does not crash when the transcript is deleted before a COMPLETING run settles", async () => {
		mocks.session.prompt.mockReturnValue(
			new Promise((resolve) => {
				setTimeout(() => resolve(undefined), 0);
			})
		);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test transcript deleted (complete)",
		});
		spawnedIds.push(agent.id);
		fs.unlinkSync(path.join(env.outputDir, `agent-${agent.id}.jsonl`));

		// Let the deferred resolve settle.
		await new Promise((r) => setTimeout(r, 10));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("completed");
		expect(after?.completedAt).toBeDefined();
	});
});

describe("persisted file modes (F6 / issue #29)", () => {
	it("writes agent records and transcripts owner-only (0o600)", async () => {
		// Records hold task/error/result.messages (full conversation) and
		// finalOutput; transcripts hold the full conversation too — both must
		// be created 0o600 and their dirs 0o700 (mode applies on CREATE; not
		// retroactive). POSIX-only: Windows reports default 0666/0755.
		if (process.platform === "win32") return;
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");

		// Never-resolving prompt keeps the agent 'running' so the record and
		// transcript (created synchronously during spawn) stay in place.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");

		// The temp storage/output dirs are freshly created per test (issue #52),
		// so the subagents/output dirs below are guaranteed to be CREATED by
		// this spawn — the 0o700 dir-mode assertions always apply.
		const subagentsExisted = fs.existsSync(env.storageDir);
		const outputExisted = fs.existsSync(env.outputDir);

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test file modes",
		});

		const recordPath = path.join(env.storageDir, `${agent.id}.json`);
		const transcriptPath = path.join(env.outputDir, `agent-${agent.id}.jsonl`);
		try {
			expect(getAgent(agent.id)).not.toBeNull();
			expect(fs.existsSync(recordPath)).toBe(true);
			expect(fs.existsSync(transcriptPath)).toBe(true);
			expect(fs.statSync(recordPath).mode & 0o777).toBe(0o600);
			expect(fs.statSync(transcriptPath).mode & 0o777).toBe(0o600);
			// Freshly-created storage/output subdirs must be 0o700 (owner-only).
			if (!subagentsExisted) {
				expect(fs.statSync(env.storageDir).mode & 0o777).toBe(0o700);
			}
			if (!outputExisted) {
				expect(fs.statSync(env.outputDir).mode & 0o777).toBe(0o700);
			}
		} finally {
			try { fs.unlinkSync(recordPath); } catch { /* ok */ }
			try { fs.unlinkSync(transcriptPath); } catch { /* ok */ }
		}
	});

	it("repairs a PRE-EXISTING 0o755 store and output dir on use (issue #408)", async () => {
		// The bug this pins: `mkdirSync(..., { mode: 0o700 })` never chmods a dir
		// that already exists, so a store created before F6 stayed world-readable.
		// Deleting the chmod repair in ensureOwnerOnlyDir makes this fail.
		if (process.platform === "win32") return;
		const fs = require("node:fs") as typeof import("node:fs");

		fs.mkdirSync(env.storageDir, { recursive: true, mode: 0o755 });
		fs.mkdirSync(env.outputDir, { recursive: true, mode: 0o755 });
		fs.chmodSync(env.storageDir, 0o755);
		fs.chmodSync(env.outputDir, 0o755);

		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession } = await import("../session-manager");
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test pre-existing store modes",
		});

		expect(fs.statSync(env.storageDir).mode & 0o777).toBe(0o700);
		expect(fs.statSync(env.outputDir).mode & 0o777).toBe(0o700);
	});

	it("creates the sessions root and the per-run session dir owner-only (issue #408)", async () => {
		if (process.platform === "win32") return;
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");

		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test session dir modes",
		});

		const sessionsRoot = path.join(env.storageDir, "sessions");
		const sessionDir = path.join(sessionsRoot, agent.id);
		expect(fs.existsSync(sessionDir)).toBe(true);
		expect(fs.statSync(sessionsRoot).mode & 0o777).toBe(0o700);
		expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);
	});
});

describe("test storage isolation (issue #52)", () => {
	it("a hanging-prompt spawn leaves NO new files in the real repo .pi/", async () => {
		// Regression for the zombie vector: pre-fix, the hanging-prompt mocks
		// persisted 'running' records into the REAL repo .pi/subagents (and the
		// transcripts into .pi/output). With the storage/output dirs redirected
		// to per-test temp dirs, the real .pi must be untouched even though
		// this agent stays 'running' forever.
		const fs = require("node:fs") as typeof import("node:fs");
		const path = require("node:path") as typeof import("node:path");
		const realSubagents = path.join(process.cwd(), ".pi", "subagents");
		const realOutput = path.join(process.cwd(), ".pi", "output");
		const list = (dir: string): string[] => {
			try { return fs.readdirSync(dir).sort(); } catch { return []; }
		};
		const subagentsBefore = list(realSubagents);
		const outputBefore = list(realOutput);

		// Never-resolving prompt keeps the agent 'running' — the old-world
		// zombie scenario.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const { spawnBackgroundSession } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "test isolation zombie",
		});
		expect(agent.status).toBe("running");

		// The record + transcript landed in the TEMP dirs...
		expect(fs.existsSync(path.join(env.storageDir, `${agent.id}.json`))).toBe(true);
		expect(fs.existsSync(path.join(env.outputDir, `agent-${agent.id}.jsonl`))).toBe(true);

		// ...and the real repo .pi/ gained nothing.
		expect(list(realSubagents)).toEqual(subagentsBefore);
		expect(list(realOutput)).toEqual(outputBefore);
	});
});

describe("issue #31 — terminal paths release agent._sessionRef", () => {
	// Issue #31: the live session ref must not survive terminal paths — the
	// settlement branches (completed/aborted/stopped/failed) capture the final
	// output while the session is still live, then null the ref. The index.ts
	// poller treats a nulled ref on a terminal agent as EXPECTED (it gates the
	// crash branch on !agent.completedAt and prefers agent.finalOutput), so a
	// released ref must never read as a crash. These tests pin the settlement
	// side of that contract: after a mocked run settles, the in-memory agent
	// (the same object the poller holds) has _sessionRef === undefined.
	//
	// NOTE: assert the ref is live BEFORE settling via a manually-controlled
	// (deferred) prompt — an immediately-resolved prompt settles during spawn's
	// own microtask drain, before the test body resumes.

	it("releases the ref on the completed path (finalOutput captured first)", async () => {
		let resolvePrompt: () => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolvePrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "#31 ref release (completed)",
		});
		// Live ref while the run is pending — the poller still polls this.
		expect(agent._sessionRef).toBeDefined();

		resolvePrompt();
		await new Promise((r) => setTimeout(r, 0));

		expect(agent.status).toBe("completed");
		expect(agent.completedAt).toBeDefined();
		// The final output was captured BEFORE the ref was released — this is
		// what index.ts's `agent.finalOutput ?? ...` prefers at finalize.
		expect(agent.finalOutput).toBe("done");
		expect(agent._sessionRef).toBeUndefined();
	});

	it("releases the ref on the aborted/stopped path", async () => {
		let resolvePrompt: () => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolvePrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "#31 ref release (aborted)",
		});
		expect(agent._sessionRef).toBeDefined();

		resolvePrompt();
		await new Promise((r) => setTimeout(r, 0));

		expect(agent.status).toBe("stopped");
		expect(agent.completedAt).toBeDefined();
		expect(agent._sessionRef).toBeUndefined();
	});

	it("releases the ref on the failed path", async () => {
		let rejectPrompt: (err: Error) => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((_, reject) => { rejectPrompt = reject; }));

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "#31 ref release (failed)",
		});
		expect(agent._sessionRef).toBeDefined();

		rejectPrompt(new Error("auth failed"));
		await new Promise((r) => setTimeout(r, 0));

		expect(agent.status).toBe("failed");
		expect(agent.completedAt).toBeDefined();
		expect(agent._sessionRef).toBeUndefined();
	});

	it("releases the ref via markTerminalBestEffort when a settle handler throws", async () => {
		// The aborted branch calls updateAgentStatus(id, 'stopped') BEFORE its own
		// ref release — if that emit throws (settle-handler step failure), the
		// handler jumps to markTerminalBestEffort, which must still null the ref.
		// This is the one path where markTerminalBestEffort's release is
		// load-bearing (the primary branch never reached its release line).
		let resolvePrompt: () => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolvePrompt = r; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "partial output before the settle throw" }], stopReason: "aborted", errorMessage: "Aborted" },
		];
		eventBusMock.emit.mockImplementation((event: { type: string }) => {
			if (event.type === "subagent:stopped") throw new Error("emit exploded");
		});

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "#31 ref release (settle throw)",
		});
		expect(agent._sessionRef).toBeDefined();

		resolvePrompt();
		await new Promise((r) => setTimeout(r, 10));

		// updateAgentStatus flipped the status before the emit threw — the record
		// stays terminal, and markTerminalBestEffort captured the output (while
		// the ref was still live) and nulled the ref. The finalOutput assertion
		// FAILS without the capture-before-release fix (finalOutput would be
		// undefined — the session's output would die with the released graph).
		expect(agent.status).toBe("stopped");
		expect(agent.completedAt).toBeDefined();
		expect(agent.finalOutput).toBe("partial output before the settle throw");
		expect(agent._sessionRef).toBeUndefined();
	});

	it("releases the ref on the stopped-in-catch path (rejecting prompt while already stopped)", async () => {
		// The .catch stopped branch (session-manager ~824) is only reachable when
		// the prompt REJECTS while the status is already 'stopped' — e.g. stopAgent
		// flipped the status, then the run rejects. It must capture the final
		// output and release the ref just like the other terminal paths.
		let rejectPrompt: (err: Error) => void = () => {};
		mocks.session.prompt.mockReturnValue(new Promise<void>((_, reject) => { rejectPrompt = reject; }));
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "stopped mid-run" }], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const { stopAgent } = await import("../session-manager");

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "#31 ref release (stopped in catch)",
		});
		expect(agent._sessionRef).toBeDefined();

		// stopAgent flips the status to 'stopped' (real stop_subagent flow) —
		// then the run rejects, landing in the .catch stopped branch.
		await stopAgent(agent.id);
		expect(agent.status).toBe("stopped");

		rejectPrompt(new Error("run rejected after stop"));
		await new Promise((r) => setTimeout(r, 0));

		expect(agent.status).toBe("stopped");
		expect(agent.completedAt).toBeDefined();
		expect(agent.finalOutput).toBe("stopped mid-run");
		expect(agent._sessionRef).toBeUndefined();

		// Issue #376 (D8): the .catch stopped branch settles exactly like the .then
		// aborted branch — failed, with the honest user-abort stamp and the
		// 'aborted' reason (there is no last assistant message to narrow it from
		// on this path). Pinned here so the shared helper cannot drift from the
		// .then branch's finalize semantics.
		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.stopReason).toBe("aborted");
		expect(run.errorMessage).toBe("Subagent aborted by user");
		expect(run.originalParams?.errorCategory).toBe("aborted");
	});
});

// =========================================================================
// Issue #98: background run entries — spawn persist + settle finalization.
// Background runs must be retry-able: the spawn entry (id == agent id) is
// what state.findSpawnRunById resolves, and the finalize entry keeps its status
// in lockstep with the agent record.
// =========================================================================
describe("spawnBackgroundSession run-entry persistence (issue #98)", () => {
	// Review F1: sync-throw finalization is covered by the dedicated test
	// below. Review F2 (catch-all status derivation) fires only when a
	// settle handler throws between the agent-status flip and its own
	// finalizeRunEntry call — exercising it deterministically would need
	// an injectable persistAgent/emit throw, so the derivation is covered
	// by code review + the passing done/failed/aborted tests here.
	it("persists a session run entry with the agent id at spawn", async () => {
		// A never-resolving prompt keeps the agent 'running' — only the spawn
		// entry is written, no finalization yet.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "retryable background task",
			description: "bg-label",
			model: "anthropic/claude-sonnet-4-5",
			thinkingLevel: "high",
		});

		// Issue #447: the spawn record and the acceptance record — no terminal yet.
		expect(fakePi.appendEntry).toHaveBeenCalledTimes(2);
		const [customType, run] = fakePi.appendEntry.mock.calls[0];
		expect(customType).toBe(CUSTOM_ENTRY_TYPES.run);
		// id == agent id — the id the caller holds IS the retry-able run id.
		expect(run.id).toBe(agent.id);
		expect(run.status).toBe("running");
		expect(run.task).toBe("retryable background task");
		expect(run.description).toBe("bg-label");
		// Review F3: consumers (history/retry menu/reports) read run.label —
		// the background label must land there, not only in description.
		expect(run.label).toBe("bg-label");
		expect(run.model).toBe("anthropic/claude-sonnet-4-5");
		expect(run.thinkingLevel).toBe("high");
	});

	it("persists originalParams on the spawn run entry (retry merge source)", async () => {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "bg task",
			originalParams: {
				systemPrompt: "bg prompt",
				model: "anthropic/claude-sonnet-4-5",
				thinkingLevel: "high",
				preset: "code-reviewer",
			},
		});

		const run = fakePi.appendEntry.mock.calls[0][1];
		expect(run.originalParams).toEqual({
			systemPrompt: "bg prompt",
			model: "anthropic/claude-sonnet-4-5",
			thinkingLevel: "high",
			preset: "code-reviewer",
		});
	});

	it("finalizes the run entry to done when the agent completes", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "completes",
		});
		// Let the .then settle handler run.
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.id).toBe(agent.id);
		expect(run.status).toBe("done");
		expect(run.finishedAt).toBeDefined();
		expect(run.durationMs).toBeGreaterThanOrEqual(0);
	});

	it("finalizes the run entry to failed when the session rejects", async () => {
		mocks.session.prompt.mockRejectedValue(new Error("auth failed"));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "fails",
		});
		// Let the .catch settle handler run.
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.id).toBe(agent.id);
		expect(run.status).toBe("failed");
		expect(run.errorMessage).toBe("auth failed");
	});

	it("finalizes the run entry to failed when the run is aborted", async () => {
		// Probe contract: abort makes prompt() RESOLVE with stopReason "aborted".
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "aborts",
		});
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.id).toBe(agent.id);
		expect(run.status).toBe("failed");
		// Issue #120 (Track 1): a user cancel now stamps the honest source instead
		// of the old masked 'Aborted or timed out' fallback, and the run record
		// carries the honest errorCategory (previously absent on background runs).
		expect(run.errorMessage).toBe("Subagent aborted by user");
		expect(run.originalParams?.errorCategory).toBe("aborted");
	});

	it("finalizes the deadline-timeout run record with errorMessage + category 'timeout' (issue #120 Track 1)", async () => {
		// A deadline abort pre-sets agent.error with the timeout reason BEFORE the
		// run settles (spawnBackgroundSession timeout handler). Mirror that flow:
		// hold the prompt open, set the stopped+reason via updateAgentStatus, THEN
		// let it settle (the real timer calls abort() which resolves the prompt).
		let resolvePrompt!: () => void;
		mocks.session.prompt.mockReturnValue(
			new Promise<void>((res) => { resolvePrompt = res; }),
		);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Aborted" },
		];
		const { spawnBackgroundSession, updateAgentStatus } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "deadline timeout",
		});
		// Pre-set the deadline-timeout reason the way the timer does, BEFORE settle.
		updateAgentStatus(agent.id, "stopped", "Timed out after 5000ms");
		resolvePrompt();
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.errorMessage).toBe("Timed out after 5000ms");
		expect(run.originalParams?.errorCategory).toBe("timeout");
		// Issue #187: a deadline-timeout is NOT a provider error — finalTurnError
		// must derive from the RAW terminal reason, not the coerced one.
		expect(run.finalTurnError).toBe(false);
	});

	it("appends exactly ONE terminal run entry when the completion-path emit throws (single-finalize guard)", async () => {
		// The completion branch finalizes the run entry BEFORE its
		// subagent:completed emit. When that emit throws, control jumps to
		// markTerminalBestEffort, which calls finalizeRunEntry a SECOND time —
		// the `runFinalized` guard is what keeps the session's run log free of a
		// duplicate terminal entry (history/retry/metrics all read it).
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		// The real event-bus never throws; force it so the settle handler's
		// catch-all actually runs after the branch already finalized.
		eventBusMock.emit.mockImplementation((event: { type: string }) => {
			if (event.type === "subagent:completed") throw new Error("emit exploded");
		});

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "completes but the emit throws",
		});
		await new Promise((r) => setTimeout(r, 10));

		const runEntries = fakePi.appendEntry.mock.calls
			.filter(([t]) => t === CUSTOM_ENTRY_TYPES.run)
			.map(([, run]) => run);
		// Exactly three: spawn, acceptance, and ONE terminal entry.
		expect(runEntries).toHaveLength(SETTLED_RUN_WRITES);
		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		expect(runEntries[0].status).toBe("running");
		expect(runEntries[1].status).toBe("running");
		expect(runEntries[2].status).toBe("done");
		expect(runEntries[2].id).toBe(agent.id);
		// The record still settled as completed (the catch-all keeps the status).
		expect(getAgent(agent.id)?.status).toBe("completed");
	});

	it("finalizes the run entry to failed when prompt() throws synchronously (review F1)", async () => {
		// A synchronous prompt() throw means the .then/.catch settle handlers
		// never attach — without the F1 catch path a zombie 'running' entry
		// would survive and findSpawnRunById would retry a run that never started.
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync preflight failure");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "sync-throws" })
		).rejects.toThrow("sync preflight failure");

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const spawnRun = fakePi.appendEntry.mock.calls[0][1];
		expect(spawnRun.status).toBe("running");
		const finalRun = lastRunEntry();
		expect(finalRun.id).toBe(spawnRun.id);
		expect(finalRun.status).toBe("failed");
		expect(finalRun.errorMessage).toBe("sync preflight failure");
		expect(finalRun.finishedAt).toBeDefined();
		// Issue #187: a synchronous preflight throw is NOT a provider error. The
		// RAW terminal reason is absent, so finalTurnError must be false — before
		// the fix the coerced reason ('error') leaked into this narrower signal.
		expect(finalRun.finalTurnError).toBe(false);
		// The recorded stopReason is still the coerced, status-coherent value.
		expect(finalRun.stopReason).toBe("error");
	});
});

// Issue #122: the finalized background run entry carries the audit fields
// (cost/tokensIn/tokensOut/outputSummary/fullOutput) the same way the
// foreground and parallel paths do — consumers (drill-in, retry, metrics)
// must behave identically for background runs.
// =========================================================================
describe("spawnBackgroundSession run-entry audit fields (issue #122)", () => {
	it("carries the REAL summed session usage on the finalized entry when the agent completed", async () => {
		// Real data flow (the result is never planted directly): the assistant messages
		// in the session carry per-turn usage; the terminal path folds them
		// with accumulateUsage and merges the sum onto the run entry.
		mocks.session.prompt.mockResolvedValue(undefined);
		// A long final message verifies outputSummary is the CAPPED slice while
		// fullOutput keeps the entire output.
		const fullOutput = "completed audit output " + "x".repeat(250);
		mocks.session.messages = [
			{ role: "user", content: "audit task" },
			{
				role: "assistant",
				content: [{ type: "text", text: "planning turn" }],
				usage: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, cost: { total: 0.5 }, totalTokens: 1500 },
			},
			{
				role: "assistant",
				content: [{ type: "text", text: fullOutput }],
				stopReason: "stop",
				usage: { input: 500, output: 250, cost: { total: 0.25 }, totalTokens: 750 },
			},
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "audit fields",
		});
		// Let the completion settle handler run.
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.status).toBe("done");
		// Folded from BOTH assistant turns: input 1000+500, output 200+250,
		// cacheRead 300, cacheWrite 50, cost 0.5+0.25, turns 2, contextTokens
		// = last turn's totalTokens (accumulateUsage semantics).
		expect(run.cost).toBeCloseTo(0.75, 10);
		expect(run.tokensIn).toBe(1500);
		expect(run.tokensOut).toBe(450);
		expect(run.outputSummary).toBe(fullOutput.slice(0, 200));
		expect(run.outputSummary).toHaveLength(200);
		expect(run.fullOutput).toBe(fullOutput);
		// The agent record itself carries the merged usage — extracted from the
		// session, never planted directly.
		const after = getAgent(agent.id);
		expect(after?.result?.usage).toMatchObject({
			input: 1500,
			output: 450,
			cacheRead: 300,
			cacheWrite: 50,
			cost: 0.75,
			turns: 2,
			contextTokens: 750,
		});
		// Issue #122 nit: the merge seeds the FULL required SubagentResult shape
		// (messages/exitCode/stderr are required fields) when the record doesn't
		// already provide it — a non-gitMode run must not persist a partial
		// record with undefined required fields.
		expect(after?.result?.messages).toEqual([]);
		expect(typeof after?.result?.exitCode).toBe("number");
		expect(after?.result?.stderr).toBe("");
	});

	it("carries the summed session usage on the finalized entry when the run is aborted", async () => {
		// Probe contract: abort makes prompt() RESOLVE with stopReason
		// "aborted" on the last assistant message. A timed-out/aborted run
		// burned tokens — the 'failed' entry must carry the REAL summed usage.
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "audit task" },
			{
				role: "assistant",
				content: [{ type: "text", text: "partial work" }],
				stopReason: "stop",
				usage: { input: 800, output: 120, cacheRead: 40, cacheWrite: 10, cost: { total: 0.4 }, totalTokens: 960 },
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "interrupted" }],
				stopReason: "aborted",
				errorMessage: "Aborted",
				usage: { input: 60, output: 30, cost: { total: 0.05 }, totalTokens: 90 },
			},
		];
		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "audit fields abort",
		});
		// Let the aborted settle handler run.
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		// Issue #120 (Track 1): honest user-abort stamp + category (see above).
		expect(run.errorMessage).toBe("Subagent aborted by user");
		expect(run.originalParams?.errorCategory).toBe("aborted");
		// Summed across both assistant turns: input 800+60, output 120+30,
		// cacheRead 40, cacheWrite 10, cost 0.4+0.05, turns 2.
		expect(run.cost).toBeCloseTo(0.45, 10);
		expect(run.tokensIn).toBe(860);
		expect(run.tokensOut).toBe(150);
		// The agent record is 'stopped' and carries the merged usage.
		const after = getAgent(agent.id);
		expect(after?.status).toBe("stopped");
		expect(after?.result?.usage).toMatchObject({
			input: 860,
			output: 150,
			cacheRead: 40,
			cacheWrite: 10,
			turns: 2,
			contextTokens: 90,
		});
	});

	it("finalizes with zeroed audit fields on a rejected preflight (no assistant messages)", async () => {
		// Genuine failure branch (.catch): a preflight auth/model rejection
		// usually has NO assistant messages — the usage fold yields zeros
		// (honest: no model call happened) and must not crash.
		mocks.session.prompt.mockRejectedValue(new Error("no api key for provider"));
		mocks.session.messages = [{ role: "user", content: "audit task" }];

		const { spawnBackgroundSession, getAgent } = await import("../session-manager");
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "audit fields reject",
		});
		// Let the .catch settle handler run.
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.cost).toBe(0);
		expect(run.tokensIn).toBe(0);
		expect(run.tokensOut).toBe(0);
		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.result?.usage).toMatchObject({ input: 0, output: 0, turns: 0 });
	});

	it("finalizes with zeroed/empty audit fields on an early failure (no result, no output)", async () => {
		// Synchronous prompt() throw: no result and no captured output exist
		// when the finalize runs — it must still succeed with the empty-usage
		// fallback (zeros) and no missing fields.
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync preflight failure");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "sync-throws-audit" })
		).rejects.toThrow("sync preflight failure");

		expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
		const finalRun = lastRunEntry();
		expect(finalRun.status).toBe("failed");
		expect(finalRun.cost).toBe(0);
		expect(finalRun.tokensIn).toBe(0);
		expect(finalRun.tokensOut).toBe(0);
		expect(finalRun.outputSummary).toBe("");
		expect(finalRun.fullOutput).toBeUndefined();
	});
});

// =========================================================================
// Issue #179: honest terminal status — a background delegation that DIED
// MID-WORK must not be recorded/reported as a completed success.
//
// Root cause: the SDK's runWithLifecycle CATCHES a mid-run provider failure,
// stamps the last assistant message with stopReason "error", and RESOLVES
// prompt(). The settle path only handled "aborted" and otherwise derived
// status from exitCode alone, so the death landed in the completion branch
// (status completed, exitCode 0, errorMessage null).
// =========================================================================
describe("issue #179 — honest terminal status (D1/D2/D3)", () => {
	interface Case {
		stopReason: string;
		status: "completed" | "failed" | "stopped";
		runStatus: "done" | "failed";
		category?: string;
	}
	// The complete classification table. "stop" is the only genuine success.
	const cases: Case[] = [
		{ stopReason: "stop", status: "completed", runStatus: "done" },
		{ stopReason: "aborted", status: "stopped", runStatus: "failed", category: "aborted" },
		{ stopReason: "error", status: "failed", runStatus: "failed", category: "exit_error" },
		{ stopReason: "length", status: "failed", runStatus: "failed", category: "truncated" },
		{ stopReason: "toolUse", status: "failed", runStatus: "failed", category: "incomplete" },
		{ stopReason: "deferred", status: "failed", runStatus: "failed", category: "incomplete" },
		{ stopReason: "pending", status: "failed", runStatus: "failed", category: "incomplete" },
	];

	it.each(cases)(
		"settles stopReason '$stopReason' as $status with category $category",
		async ({ stopReason, status, runStatus, category }) => {
			mocks.session.prompt.mockResolvedValue(undefined);
			mocks.session.messages = [
				{ role: "user", content: "probe task" },
				{
					role: "assistant",
					content: [{ type: "text", text: "earlier turn prose" }],
					stopReason,
					errorMessage: stopReason === "error" ? "provider exploded" : undefined,
					usage: { input: 100, output: 20, cost: { total: 0.01 }, totalTokens: 120 },
				},
			];
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: `settle ${stopReason}`,
			});
			// Let the .then/.catch settle handler run.
			await new Promise((r) => setTimeout(r, 0));

			const after = getAgent(agent.id);
			expect(after?.status).toBe(status);

			// D2: the finalized run entry carries the CLASSIFIED reason.
			const run = lastRunEntry();
			expect(run.status).toBe(runStatus);
			expect(run.stopReason).toBe(stopReason);
			if (category) expect(run.errorCategory).toBe(category);
			else expect(run.errorCategory).toBeUndefined();
			// D3: work volume is explicit — the run did work (one assistant turn)
			// and a provider error marks the final turn.
			expect(run.turns).toBe(1);
			expect(run.tokensOut).toBe(20);
			expect(run.finalTurnError).toBe(stopReason === "error");
		},
	);

	it("D4: surfaces the failure reason as the output HEADLINE, not an earlier turn's prose", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{
				role: "assistant",
				content: [{ type: "text", text: "planned the work, all good so far" }],
				stopReason: "toolUse",
			},
			// The failing turn carries no text — extractFinalOutput would otherwise
			// fall back to the earlier turn and present it as the run's output.
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider died" },
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "died mid work",
		});
		await new Promise((r) => setTimeout(r, 0));

		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		// The reason leads; the earlier prose is still available below it.
		expect(after?.finalOutput?.startsWith("provider died")).toBe(true);
		expect(after?.finalOutput).toContain("planned the work");
		const run = lastRunEntry();
		expect(run.outputSummary).toContain("provider died");
	});

	it("D3: a 'did nothing' provider death is recorded with turns 0 and a synthesized reason", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		// A failing turn with no text and NO errorMessage — the run entry must
		// still carry an explicit reason (not an empty string).
		mocks.session.messages = [
			{ role: "assistant", content: [], stopReason: "error" },
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "died immediately",
		});
		await new Promise((r) => setTimeout(r, 0));

		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.turns).toBe(0);
		expect(run.finalTurnError).toBe(true);
		expect(run.errorMessage).toContain('stopReason "error"');
	});

	it("D2/retry: a mid-run death is a failed run entry that retryRunId can resolve", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider died" },
		];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "retryable mid-run death",
			description: "retry-me",
			originalParams: { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" },
		});
		await new Promise((r) => setTimeout(r, 0));

		// Before the fix this entry said "done" — invisible to the retry menu.
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.stopReason).toBe("error");
		const { resolveRetryParams } = await import("../history");
		const retried = resolveRetryParams({ retryRunId: agent.id }, run);
		expect(retried.task).toBe("retryable mid-run death");
		expect(retried.model).toBe("anthropic/claude-sonnet-4-5");
		expect(retried.thinkingLevel).toBe("high");
	});

	it("D6: writes the shared cwd log with the classified settle line", async () => {
		const { setLogCwd } = await import("../logging");
		setLogCwd(env.baseDir);
		try {
			mocks.session.prompt.mockResolvedValue(undefined);
			mocks.session.messages = [
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider exploded" },
			];
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "log a failing settle",
			});
			await new Promise((r) => setTimeout(r, 0));

			const logPath = join(env.baseDir, ".pi", "subagent-logs", "brl-subagent.log");
			expect(existsSync(logPath)).toBe(true);
			// mode is applied on CREATE and is not retroactive.
			expect(statSync(logPath).mode & 0o777).toBe(0o600);

			const entries = readFileSync(logPath, "utf-8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			const settle = entries.find((e) => e.message === "Background run settled");
			expect(settle).toBeDefined();
			expect(settle.prefix).toBe("brl-subagent");
			expect(settle.data.status).toBe("failed");
			expect(settle.data.stopReason).toBe("error");
			expect(settle.data.turns).toBe(0);
			expect(settle.data.tokensOut).toBe(0);
			expect(settle.data.errorCategory).toBe("exit_error");
			expect(settle.data.error).toBe("provider exploded");
		} finally {
			setLogCwd(undefined);
		}
	});

	/**
	 * Issue #556: the settle row is the log's account of a terminal run, and
	 * lineage was the one thing it could not say. Grouping a retry with what it
	 * resumed meant inferring from spawn adjacency — which reads wrong the moment
	 * two runs interleave — while the durable record had `attempt`/`resumeOf` all
	 * along. The two fields are read from the record the row already describes.
	 */
	function settleRows(agentId: string): Array<{ message: string; data: Record<string, unknown> }> {
		return readLog()
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { message: string; data?: Record<string, unknown> })
			.filter((entry) => entry.message === "Background run settled" && entry.data?.agentId === agentId)
			.map((entry) => ({ message: entry.message, data: entry.data ?? {} }));
	}

	it("#556: an attempt-2 settle row carries attempt: 2 AND the resumeOf it continued", async () => {
		const { setLogCwd } = await import("../logging");
		setLogCwd(env.baseDir);
		try {
			mocks.session.prompt.mockResolvedValue(undefined);
			mocks.session.messages = [
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." },
			];
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "the retry that died the same way",
				attempt: 2,
				resumeOf: "bg-556-source",
			});
			await new Promise((r) => setTimeout(r, 0));

			const rows = settleRows(agent.id);
			expect(rows).toHaveLength(1);
			// Mutant killed (M1): drop either field from the log call and this reddens.
			expect(rows[0].data.attempt).toBe(2);
			expect(rows[0].data.resumeOf).toBe("bg-556-source");
		} finally {
			setLogCwd(undefined);
		}
	});

	it("#556: a FIRST-attempt settle row says attempt 1 and OMITS resumeOf (absent, not null)", async () => {
		const { setLogCwd } = await import("../logging");
		setLogCwd(env.baseDir);
		try {
			mocks.session.prompt.mockResolvedValue(undefined);
			mocks.session.messages = [
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "provider exploded" },
			];
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "the original dispatch",
			});
			await new Promise((r) => setTimeout(r, 0));

			const rows = settleRows(agent.id);
			expect(rows).toHaveLength(1);
			expect(rows[0].data.attempt).toBe(1);
			// "This run resumed nothing" is an ABSENT key — a null would read as a
			// lookup that failed, which is a different claim.
			expect(Object.keys(rows[0].data)).not.toContain("resumeOf");
		} finally {
			setLogCwd(undefined);
		}
	});
});

// =========================================================================
// Mutation-audit gap closure: the two public mutators (updateAgentStatus /
// steerAgent) whose terminal-state contract and event emission no other test
// observed. Both are reachable from LLM tool params (get_agent_status,
// steer_subagent), so a silent regression would mis-report a run's state.
// =========================================================================
describe("updateAgentStatus / steerAgent terminal-state contract", () => {
	it("steerAgent refuses a non-running agent with a 'Cannot steer agent' error", async () => {
		// steerAgent must reject any status other than 'running' — steering a
		// settled agent would resurrect a dead run and inject a user message
		// into a released session graph.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "steer a completed agent",
		});
		updateAgentStatus(agent.id, "completed");

		await expect(steerAgent(agent.id, "x")).rejects.toThrow(/Cannot steer agent/);
	});

	it("emits subagent:failed carrying the error when updateAgentStatus flips an agent to failed", async () => {
		// The other subagent:failed assertions in this file all come from the
		// spawn settle path. This one observes updateAgentStatus DIRECTLY — the
		// status flippers a tool caller triggers (timeout handler, poller) rely
		// on the event to reach the UI.
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "flip to failed",
		});
		eventBusMock.emit.mockClear();

		updateAgentStatus(agent.id, "failed", "boom");

		const failed = eventBusMock.emit.mock.calls
			.map(([e]) => e as { type: string; agentId: string; data?: { error?: string } })
			.filter((e) => e.type === "subagent:failed");
		expect(failed).toHaveLength(1);
		expect(failed[0].agentId).toBe(agent.id);
		expect(failed[0].data?.error).toBe("boom");
	});
});

// =========================================================================
// Issue #241 — steer_subagent DELIVERS into the live session.
//
// Pre-fix, steerAgent only recorded the message and flipped the agent to
// 'steered' (which made the NEXT steer throw). These tests pin delivery,
// repeat delivery, error propagation, and the no-session / no-SDK guards.
//
// Coverage boundary: these unit tests do NOT prove the real SDK queue drains
// the message on the next model call — the conductor-side live sleep-ladder
// probe covers that end-to-end property.
// =========================================================================
describe("steerAgent delivery (issue #241)", () => {
	// A never-resolving prompt keeps the agent 'running' and its _sessionRef
	// live while the run is pending — the W3 timeout / stopAgent fixture.
	const makeLiveAgent = async (task: string) => {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		return spawnBackgroundSession(fakePi as never, fakeCtx as never, { task });
	};

	it("(a) delivers via session.steer and leaves the status 'running'", async () => {
		const agent = await makeLiveAgent("deliver a steer");
		expect(agent.status).toBe("running");
		expect(agent._sessionRef).toBe(mocks.session);

		const result = await steerAgent(agent.id, "redirect to the other file");

		expect(mocks.session.steer).toHaveBeenCalledTimes(1);
		expect(mocks.session.steer).toHaveBeenCalledWith("redirect to the other file");
		expect(result?.id).toBe(agent.id);
		// Steering is NOT a state transition — flipping to 'steered' is what
		// broke the second steer pre-fix.
		expect(result?.status).toBe("running");
	});

	it("(b) repeat steers both deliver (one-shot regression pin)", async () => {
		const agent = await makeLiveAgent("repeat steers");

		await steerAgent(agent.id, "first");
		await steerAgent(agent.id, "second");

		expect(mocks.session.steer).toHaveBeenCalledTimes(2);
		expect(mocks.session.steer).toHaveBeenNthCalledWith(1, "first");
		expect(mocks.session.steer).toHaveBeenNthCalledWith(2, "second");
		expect(getAgent(agent.id)?.status).toBe("running");
	});

	it("(c) propagates a delivery rejection (never a false success)", async () => {
		const agent = await makeLiveAgent("failed delivery");
		mocks.session.steer.mockRejectedValueOnce(new Error("session is closing"));

		await expect(steerAgent(agent.id, "do not swallow me")).rejects.toThrow(
			"session is closing",
		);
		expect(getAgent(agent.id)?.status).toBe("running");
	});

	it("(d) rejects with a clear error when there is no live session", async () => {
		const agent = await makeLiveAgent("no live session");
		agent._sessionRef = undefined;

		await expect(steerAgent(agent.id, "orphan")).rejects.toThrow(
			/no live session/,
		);
	});

	it("rejects with a clear error when the installed SDK has no steer()", async () => {
		const agent = await makeLiveAgent("unsupported sdk");
		agent._sessionRef = { steer: undefined } as never;

		await expect(steerAgent(agent.id, "unsupported")).rejects.toThrow(
			/steering unsupported/,
		);
	});

	it("records the transcript audit line after successful delivery", async () => {
		const agent = await makeLiveAgent("audit line");
		const transcript = await import("../transcript");

		await steerAgent(agent.id, "audit me");

		const entries = transcript.getTranscript(agent.id);
		expect(entries.some((e) => e.content === "Steering: audit me")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Option B U1: the background spawn mirrors its run into the durable registry
// ---------------------------------------------------------------------------
describe("Option B U1: background registry mirroring", () => {
	it("registers an in-flight background entry (kind + owner), cleared at finalize", async () => {
		// A never-resolving prompt keeps the run in flight so the registry entry
		// is observable after spawn (the real registration is synchronous).
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "registry mirror",
		});

		const entry = listInflightRuns().find((e) => e.id === agent.id);
		expect(entry?.kind).toBe("background");
		expect(entry?.owner?.pid).toBe(process.pid);
	});
});

// =========================================================================
// Issue #449: a settled background run with no assistant output is NOT a
// success. The SDK can remove the only assistant message from the PROJECTED
// session (recoverable-length omission) before settling, so the settle site
// supplies that evidence to classifyTerminalOutcome instead of reading the
// missing stopReason as a completion.
// =========================================================================
describe("background settle with an empty assistant projection (issue #449)", () => {
	/** The persisted agent record — NOT the in-memory object. */
	const persistedRecord = (id: string): Record<string, unknown> =>
		JSON.parse(readFileSync(join(env.storageDir, `${id}.json`), "utf8"));

	/** Settle one background run over a controlled projection. */
	async function settleWith(
		messages: Array<Record<string, unknown>>,
		options: { state?: Record<string, unknown> } = {},
	) {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = messages;
		if (options.state) (mocks.session as Record<string, unknown>).state = options.state;
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "empty projection",
		});
		await new Promise((r) => setTimeout(r, 0));
		const runEntries = fakePi.appendEntry.mock.calls.map((c) => c[1] as Record<string, unknown>);
		return { agent, run: runEntries[runEntries.length - 1], runStatuses: runEntries.map((r) => r.status) };
	}

	afterEach(() => {
		delete (mocks.session as Record<string, unknown>).state;
	});

	it("fails the run and says so on every surface when the projection has no assistant", async () => {
		const { agent, run, runStatuses } = await settleWith([{ role: "user", content: "task" }]);

		// agent record — in memory and as persisted
		expect(agent.status).toBe("failed");
		expect(agent.result?.exitCode).toBe(1);
		expect(agent.error).toContain(NO_ASSISTANT_OUTPUT_REASON);
		const persisted = persistedRecord(agent.id);
		expect(persisted.status).toBe("failed");
		expect((persisted.result as Record<string, unknown>).exitCode).toBe(1);

		// persisted run entry — failed / incomplete. The entry has no exitCode
		// field at all, so only the agent's is asserted above.
		expect(run.status).toBe("failed");
		expect(run.errorCategory).toBe("incomplete");
		expect(String(run.errorMessage)).toContain(NO_ASSISTANT_OUTPUT_REASON);
		expect(run).not.toHaveProperty("exitCode");
		expect(run.stopReason).not.toBe("stop");
		expect(runStatuses).toEqual(["running", "running", "failed"]); // no 'done' record

		// completion message — built from the persisted record, exactly as the wake is
		const completion = buildCompletionMessage(agent, run as never);
		expect(completion.details.status).toBe("failed");
		expect(completion.details.errorCategory).toBe("incomplete");
		expect(completion.content).toContain(NO_ASSISTANT_OUTPUT_REASON);

		// transcript — no new field, only the failed completion line (#449 pins this)
		const transcript = readFileSync(transcriptGetTranscriptPath(agent.id), "utf8").trim().split("\n");
		expect(JSON.parse(transcript[transcript.length - 1]).content).toBe("Transcript completed: failed");

		// failure event — carries the error text and NO category
		const failedEvents = eventBusMock.emit.mock.calls
			.map((call) => call[0] as { type: string; data: Record<string, unknown> })
			.filter((event) => event.type === "subagent:failed");
		expect(failedEvents).toHaveLength(1);
		expect(String(failedEvents[0].data.error)).toContain(NO_ASSISTANT_OUTPUT_REASON);
		expect(failedEvents[0].data).not.toHaveProperty("errorCategory");

		// and the class is never re-dispatched by the transport auto-retry
		expect(isTransportRetryable(run as never)).toBe(false);
	});

	it("a pre-stamped 'stopped' wins over the absent evidence (settle ORDER, not the classifier)", async () => {
		// The stopped branch returns BEFORE the classifier, so this proves the
		// ordering: zero projected messages cannot turn a user stop into a failure.
		let resolvePrompt!: () => void;
		mocks.session.prompt.mockReturnValue(new Promise<void>((r) => { resolvePrompt = r; }));
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "stopped with an empty projection",
		});
		updateAgentStatus(agent.id, "stopped");
		mocks.session.messages = [];
		resolvePrompt();
		await new Promise((r) => setTimeout(r, 0));

		expect(getAgent(agent.id)?.status).toBe("stopped");
		const run = lastRunEntry();
		expect(run.status).toBe("failed");
		expect(run.originalParams?.errorCategory).toBe("aborted");
	});

	it("the headline WINS over a stale session.state.errorMessage (appended, not substituted)", async () => {
		const { agent, run } = await settleWith([{ role: "user", content: "task" }], {
			state: { errorMessage: "stale provider text" },
		});

		expect(String(agent.error).startsWith(NO_ASSISTANT_OUTPUT_REASON)).toBe(true);
		expect(agent.error).toContain("stale provider text");
		expect(String(run.errorMessage).startsWith(NO_ASSISTANT_OUTPUT_REASON)).toBe(true);
	});

	it.each([
		["an empty content array", [{ role: "assistant", content: [], stopReason: "stop", usage: { input: 1, output: 1 } }]],
		["an empty text block", [{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" }]],
		["a thinking-only turn", [{ role: "assistant", content: [{ type: "thinking", text: "hmm" }], stopReason: "stop" }]],
		[
			"tool_use then an empty final turn",
			[
				{ role: "assistant", content: [{ type: "tool_use", name: "ls" }], stopReason: "toolUse" },
				{ role: "assistant", content: [], stopReason: "stop" },
			],
		],
	])("%s with an assistant PRESENT stays completed", async (_label, assistants) => {
		const { agent, run } = await settleWith([{ role: "user", content: "task" }, ...assistants]);

		expect(agent.status).toBe("completed");
		expect(run.status).toBe("done");
	});

	it("nonconforming synthetic boundary: presence is read from the MESSAGE, never from usage.turns", async () => {
		// The SDK type requires both `usage` and `stopReason` on an assistant
		// message, so this shape is synthetic: it exists only to pin that the
		// evidence is the message's existence. Deriving absence from
		// `usage.turns === 0` would fail this run.
		const { agent, run } = await settleWith([
			{ role: "user", content: "task" },
			{ role: "assistant", content: [] },
		]);

		expect(agent.status).toBe("completed");
		expect(run.status).toBe("done");
		expect(run.turns).toBe(0);
	});
});

// =========================================================================
// Issue #447: a dispatch that never reached `session.prompt()` must not be
// presented at the next boot as an interrupted, retryable run. The tri-state
// `acceptedAt` (null ⇒ never accepted, ISO ⇒ accepted, absent ⇒ legacy) plus
// the pre-start cleanup is what draws that line.
// =========================================================================
describe("issue #447 — never-started dispatches", () => {
	/** A boot scan over the durable registry with the PRODUCTION finalize wiring. */
	function scanBoot(): ReturnType<typeof recoverInflightRuns> {
		return recoverInflightRuns({
			deps: { ...defaultRecoveryDeps(), sleep: async () => {}, graceMs: 0 },
			// A never-started dispatch is never a recovery candidate: a mark here
			// IS the false positive this issue is about.
			mark: () => {
				throw new Error("must not mark a never-started dispatch as interrupted");
			},
			finalizeNeverStarted: (run) => persistRunRecord(fakePi as never, run),
		});
	}

	/** The recovery surface's view of the registry (empty ⇒ nothing is offered). */
	function interruptedViews(): ReturnType<typeof collectInterruptedRuns> {
		return collectInterruptedRuns({
			listInflight: () => listInflightRuns(),
			getAgent: () => null,
			findRun: () => undefined,
		});
	}

	afterEach(() => {
		fakePi.appendEntry.mockReset();
	});

	it("A1 (S1): a registry write that throws at dispatch ends `failed`, and the boot scan offers NOTHING", async () => {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		fakePi.appendEntry.mockImplementationOnce(() => {
			throw new Error("append-fs-boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "never accepted" })
		).rejects.toThrow("append-fs-boom");
		expect(mocks.session.prompt).not.toHaveBeenCalled();

		// The durable residue is exactly "tracked, not accepted" — the sentinel a
		// pre-upgrade record can never carry, which is what keeps it classifiable.
		const residue = listInflightRuns();
		expect(residue).toHaveLength(1);
		expect(residue[0].acceptedAt).toBeNull();

		// OWNER-LIVE HOLD: while the dispatcher is alive it may be inside its own
		// pre-start window and will write its acceptance marker momentarily.
		// Settling it here would stamp a false `failed` terminal record that the
		// run's real terminal entry could never outrank (`resolveTerminalRunEntry`
		// prefers the first terminal entry) — so the scan must not touch it.
		const live = await scanBoot();
		expect(live.neverStarted).toBe(0);
		expect(listInflightRuns()).toHaveLength(1);
		// ... and the hold must be invisible at the surface too: a held entry is
		// skipped only because it carries no `interruptedAt`, which is worth pinning
		// rather than assuming (2026-11-07 review).
		expect(interruptedViews()).toEqual([]);

		// The CRASH case the issue is about: the conductor is gone, so the residue
		// is provably dead weight — settled failed, retired, never offered.
		registerInflightRun({
			id: residue[0].id,
			kind: "background",
			owner: { pid: 999_999_999, start: "100" },
			startedAt: residue[0].startedAt,
		});
		const summary = await scanBoot();
		// A never-started dispatch is not even a recovery CANDIDATE (M5): nothing
		// was started, so nothing may be scanned, reaped, or marked.
		expect(summary.scanned).toBe(0);
		expect(summary.neverStarted).toBe(1);
		expect(summary.marked).toBe(0);
		const terminal = lastRunEntry();
		expect(terminal.id).toBe(residue[0].id);
		expect(terminal.status).toBe("failed");
		expect(String(terminal.errorMessage)).toContain(PROMPT_NEVER_ISSUED_MESSAGE);
		// Retired by the terminal write, so no interrupted offer can survive it.
		expect(listInflightRuns()).toHaveLength(0);
		expect(interruptedViews()).toEqual([]);
	});

	it("A2 (S2): a transcript-start throw is cleaned in-process — no residue reaches a boot", async () => {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		// A REAL ENOTDIR: the transcript dir's parent is a file.
		const blocker = join(env.baseDir, "blocker-file");
		writeFileSync(blocker, "not a directory");
		__setOutputDir(join(blocker, "output"));

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "transcript dies" })
		).rejects.toThrow(/ENOTDIR/);
		expect(mocks.session.prompt).not.toHaveBeenCalled();

		const terminal = lastRunEntry();
		expect(terminal.status).toBe("failed");
		expect(String(terminal.errorMessage)).toContain(PROMPT_NEVER_ISSUED_MESSAGE);
		// In-process cleanup: the registry entry is gone, so a later boot has
		// nothing to classify — and nothing to offer.
		expect(listInflightRuns()).toHaveLength(0);
		expect((await scanBoot()).neverStarted).toBe(0);
		expect(interruptedViews()).toEqual([]);

		// Issue #542: the throw settles the RECORD too (memory + disk), releases the
		// live-session ref, fabricates NO output and emits exactly ONE terminal
		// event — and the caller still receives the ORIGINAL transcript error, never
		// the cleanup's. The note is absent by construction: the transcript dir was
		// never writable, so `completeTranscript` no-ops (Acceptance 3, case (c)).
		const id = (fakePi.appendEntry.mock.calls[0][1] as Record<string, unknown>).id as string;
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		expect(record._sessionRef).toBeUndefined();
		expect(record.finalOutput).toBeUndefined();
		expect(
			eventBusMock.emit.mock.calls
				.map(([event]) => (event as { type: string }).type)
				.filter((type) => type === "subagent:failed"),
		).toHaveLength(1);
	});

	it("A3: an acceptance write that throws means the prompt is NEVER issued (M7)", async () => {
		mocks.session.prompt.mockReturnValue(new Promise(() => {}));
		let writes = 0;
		fakePi.appendEntry.mockImplementation(() => {
			writes++;
			if (writes === 2) throw new Error("accept-boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "acceptance dies" })
		).rejects.toThrow("accept-boom");
		expect(mocks.session.prompt).not.toHaveBeenCalled();
		expect(writes).toBe(SETTLED_RUN_WRITES); // spawn, refused acceptance, terminal

		const terminal = lastRunEntry();
		expect(terminal.status).toBe("failed");
		// The in-memory ISO stamp must not ride into this record: the entry would claim
		// the prompt was accepted while its message says it never was (review nit).
		expect(terminal.acceptedAt).toBeNull();
		expect(String(terminal.errorMessage)).toContain(PROMPT_NEVER_ISSUED_MESSAGE);
		expect(String(terminal.errorMessage)).toContain("accept-boom");
		// Issue #542 (H3/C1): the acceptance-write throw settles the RECORD too — in
		// memory AND on disk (status, completedAt, error), with the acceptance
		// residue (`acceptedAt: null`) preserved. Without these the skip-the-flip
		// mutant passed: the run entry alone cannot see the record.
		const id = (fakePi.appendEntry.mock.calls[0][1] as Record<string, unknown>).id as string;
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		expect(typeof record.completedAt).toBe("number");
		expect(String(record.error)).toContain(PROMPT_NEVER_ISSUED_MESSAGE);
		expect(record._sessionRef).toBeUndefined();
		const onDisk = JSON.parse(readFileSync(join(env.storageDir, `${id}.json`), "utf8"));
		expect(onDisk.status).toBe("failed");
		expect(typeof onDisk.completedAt).toBe("number");
		expect(String(onDisk.error)).toContain(PROMPT_NEVER_ISSUED_MESSAGE);
		expect(terminal.acceptedAt).toBeNull(); // still the acceptance-write residue
		expect(listInflightRuns()).toHaveLength(0);
		expect(interruptedViews()).toEqual([]);
	});

	it("A4: the acceptance marker is written AFTER the spawn record and BEFORE the prompt (M6)", async () => {
		const order: string[] = [];
		fakePi.appendEntry.mockImplementation((_type: string, run: SubagentRun) => {
			order.push(run.acceptedAt === null ? "spawn" : "acceptance");
		});
		mocks.session.prompt.mockImplementation(() => {
			order.push("prompt");
			return new Promise(() => {});
		});

		await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "ordered" });

		expect(order).toEqual(["spawn", "acceptance", "prompt"]);
		const accepted = fakePi.appendEntry.mock.calls[1][1] as SubagentRun;
		expect(typeof accepted.acceptedAt).toBe("string");
		expect(Number.isNaN(Date.parse(accepted.acceptedAt as string))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Issue #450: the settle handlers are attached to the spawn's OWN deferred
// BEFORE `session.prompt()` is called, so no statement in the window between
// the acceptance write and the routing can lose the settle. The six tests below
// pin the window, the async-rejection route, the post-start fault boundary, the
// non-Error normalisation on both regimes, the "no settle body ran" tripwire,
// and the caller-visible status the deferral costs.
// ---------------------------------------------------------------------------
describe("#450 settle handlers attach before the prompt", () => {
	const originalPrompt = new Error("original prompt");

	/** Drain every pending microtask job WITHOUT advancing the (fake) clock. */
	async function flushMicrotasks(turns = 8): Promise<void> {
		for (let i = 0; i < turns; i++) await Promise.resolve();
	}

	/** The `settle body entered` records the entry marker wrote so far. */
	function settleEntryRecords(): string[] {
		return readLog()
			.split("\n")
			.filter((line) => line.includes("settle body entered"));
	}

	/** The event types the mocked bus was asked to emit. */
	function emittedTypes(): string[] {
		return eventBusMock.emit.mock.calls.map(([event]) => (event as { type: string }).type);
	}

	/**
	 * A session double whose `prompt` is a PLAIN function returning `value`.
	 *
	 * Issue #450 (T3): a `vi.fn()` cannot carry this fixture — vitest's own mock
	 * instrumentation reads `.then` off a returned promise, so a tampered `then`
	 * accessor explodes inside the harness rather than in the code under test.
	 * `messages: []` is required, not cosmetic: `extractFinalOutput` spreads
	 * `session.messages`, so an undefined projection makes the settle body throw
	 * at `captureAndReleaseSession` and the assertions would pass for the wrong
	 * reason.
	 */
	function injectSession(value: () => unknown): void {
		mocks.createAgentSession.mockImplementationOnce(async () => ({
			session: { ...mocks.session, messages: [], prompt: value },
		}));
	}

	it("pins the settle window snapshot: the deferred, attach-before-call and the two regimes are deliberate (#450)", () => {
		const src = readFileSync(new URL("../session-manager.ts", import.meta.url), "utf8");
		const actual = settleWindow(src);
		const expected = EXPECTED_SETTLE_WINDOW.split("\n");
		let firstDiff = -1;
		for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
			if (actual[i] !== expected[i]) {
				firstDiff = i;
				break;
			}
		}
		expect(
			firstDiff,
			firstDiff < 0
				? ""
				: `the settle window changed — attach-before-call and the two regimes are deliberate. ` +
					`First difference at window line ${firstDiff + 1}: expected ${JSON.stringify(expected[firstDiff])} got ${JSON.stringify(actual[firstDiff])}`,
		).toBe(-1);
		expect(actual).toEqual(expected);
	});

	it("routes an async rejection through the deferred, clears the deadline and writes ONE terminal record (#450 async-rejection pin)", async () => {
		vi.useFakeTimers();
		try {
			mocks.session.messages = [];
			mocks.session.abort.mockClear();
			mocks.session.prompt.mockImplementation(() => Promise.reject(new Error("async reject boom")));

			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "async rejection",
				timeout: 5000,
			});
			// The deadline is armed and still owned by the run at the caller's resume.
			expect(vi.getTimerCount()).toBe(1);

			await flushMicrotasks();

			// The settle cleared it — no second bound, no leaked timer.
			expect(vi.getTimerCount()).toBe(0);
			const after = getAgent(agent.id);
			expect(after?.status).toBe("failed");
			expect(after?.result?.stopReason).toBe("error");
			expect(after?.result?.errorMessage).toBe("async reject boom");
			// ONE terminal write: spawn + acceptance + terminal.
			expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
			expect(terminalRunEntries()).toHaveLength(1);
			const entry = terminalRunEntries()[0];
			expect(entry.status).toBe("failed");
			expect(entry.stopReason).toBe("error");
			expect(entry.errorMessage).toBe("async reject boom");
			expect(emittedTypes()).toContain("subagent:failed");

			// Nothing is left to abort: advancing twice the budget finds no timer.
			await vi.advanceTimersByTimeAsync(10_000);
			expect(mocks.session.abort).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("treats a returned non-thenable as a POST-start fault, never 'never issued' (#450)", async () => {
		vi.useFakeTimers();
		try {
			setLogCwd(env.baseDir);
			mocks.session.abort.mockClear();

			// (1) A non-thenable return: the intrinsic refuses it, so the routing
			// fault is logged and the run is left to the deadline. `failPreStart`
			// must NOT run — the prompt WAS issued, so nothing may be pruned.
			injectSession(() => ({}));
			const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "non-thenable return",
				timeout: 5000,
			});
			expect(agent.status).toBe("running");
			expect(terminalRunEntries()).toHaveLength(0);
			expect(listInflightRuns().some((e) => e.id === agent.id)).toBe(true);
			expect(readLog()).toContain("settle routing failed");
			expect(readLog()).not.toContain(PROMPT_NEVER_ISSUED_MESSAGE);

			// The deadline is the monitor of last resort, and it still classifies.
			await vi.advanceTimersByTimeAsync(5001);
			expect(mocks.session.abort).toHaveBeenCalledTimes(1);
			expect(terminalRunEntries()).toHaveLength(1);
			expect(terminalRunEntries()[0].status).toBe("failed");
			expect(terminalRunEntries()[0].errorCategory).toBe("timeout");

			// (2) A NATIVE deferred whose own `then` accessor throws is still
			// routed: the intrinsic never reads the accessor, so its rejection is
			// delivered and no timer advance is needed.
			let fail!: (err: Error) => void;
			const tampered = new Promise<void>((_resolve, reject) => {
				fail = reject;
			});
			Object.defineProperty(tampered, "then", {
				get() {
					throw new Error("then accessor exploded");
				},
			});
			injectSession(() => tampered);
			const routed = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "tampered then accessor",
				timeout: 5000,
			});
			fail(new Error("routed rejection"));
			await flushMicrotasks();
			expect(getAgent(routed.id)?.status).toBe("failed");
			expect(getAgent(routed.id)?.result?.errorMessage).toBe("routed rejection");
			expect(vi.getTimerCount()).toBe(0);

			// (3) A throwing log sink on that same path must not turn the routing
			// fault into a REJECTED spawn (#439): the run started, so the caller
			// gets the agent.
			setConsoleOutput(true);
			const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {
				throw new Error("console blew up");
			});
			try {
				injectSession(() => ({}));
				const live = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
					task: "routing fault with a throwing sink",
					timeout: 5000,
				});
				expect(live.status).toBe("running");
				// ...and the fault did not reach `failPreStart`: the run is still tracked.
				expect(listInflightRuns().some((e) => e.id === live.id)).toBe(true);
			} finally {
				consoleSpy.mockRestore();
				setConsoleOutput(false);
			}
		} finally {
			setLogCwd(undefined);
			vi.useRealTimers();
		}
	});

	it("normalises a non-Error value on BOTH regimes and rethrows the original throw (#450)", async () => {
		setLogCwd(env.baseDir);
		try {
			// (1) REGIME 1, `throw null`: the message is the total normaliser's,
			// the caller still receives the ORIGINAL value.
			mocks.session.prompt.mockImplementation(() => {
				throw null;
			});
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "throw null" }),
			).rejects.toBeNull();
			expect(terminalRunEntries()).toHaveLength(1);
			expect(terminalRunEntries()[0].status).toBe("failed");
			expect(terminalRunEntries()[0].errorMessage).toBe("null");

			// (2) REGIME 2, `reject(undefined)`: same total normalisation on the
			// deferred's fault body.
			fakePi.appendEntry.mockClear();
			mocks.session.prompt.mockImplementation(() => Promise.reject(undefined));
			const undefinedRun = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "reject undefined",
			});
			await flushMicrotasks();
			expect(getAgent(undefinedRun.id)?.status).toBe("failed");
			expect(lastRunEntry().errorMessage).toBe("undefined");

			// (3) A git teardown that throws `null` must not mask the prompt
			// throw: every `cleanupWorkBranch` catch site is normalised, so the
			// teardown returns and the terminal write still happens.
			resetGitMocks();
			mocks.git.getCurrentBranch.mockImplementation(() => {
				throw null;
			});
			fakePi.appendEntry.mockClear();
			mocks.session.prompt.mockImplementation(() => {
				throw originalPrompt;
			});
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, {
					task: "git teardown throws null",
					gitMode: "branch",
				}),
			).rejects.toThrow("original prompt");
			expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
			expect(lastRunEntry().status).toBe("failed");
			expect(lastRunEntry().errorMessage).toBe("original prompt");
			expect(readLog()).toContain("getCurrentBranch failed during cleanup");
			resetGitMocks();

			// (4) An UNPRINTABLE thrown object: `String()` throws, so the message
			// falls back — and the caller still receives the object itself.
			const unprintable = {
				[Symbol.toPrimitive](): string {
					throw new Error("cannot stringify me");
				},
			};
			mocks.session.prompt.mockImplementation(() => {
				throw unprintable;
			});
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "unprintable throw" }),
			).rejects.toBe(unprintable);
			expect(lastRunEntry().errorMessage).toBe("unprintable thrown value");

			// (5) STEP 2 is contained: a TERMINAL write that throws still rejects
			// with the original error, and the registry-retire step is ATTEMPTED.
			const clearSpy = vi.spyOn(runRegistry, "clearInflightRun");
			try {
				let writes = 0;
				fakePi.appendEntry.mockImplementation(() => {
					writes += 1;
					if (writes === SETTLED_RUN_WRITES) throw new Error("append blew up");
				});
				mocks.session.prompt.mockImplementation(() => {
					throw originalPrompt;
				});
				await expect(
					spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "terminal write throws" }),
				).rejects.toBe(originalPrompt);
				expect(readLog()).toContain("pre-start finalize failed");
				expect(clearSpy).toHaveBeenCalled();
				expect(listInflightRuns()).toHaveLength(0);
			} finally {
				clearSpy.mockRestore();
			}

			// (6) The same fault with a THROWING console mirror: `safeLog` keeps
			// the original error AND lets the retire run.
			// (#543) the entry still reaches the file — a mirror fault no longer aborts the write.
			rmSync(join(env.baseDir, ".pi", "subagent-logs", "brl-subagent.log"), { force: true });
			fakePi.appendEntry.mockReset();
			let writes = 0;
			fakePi.appendEntry.mockImplementation(() => {
				writes += 1;
				if (writes === SETTLED_RUN_WRITES) throw new Error("append blew up");
			});
			setConsoleOutput(true);
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {
				throw new Error("console blew up");
			});
			const clearSpy6 = vi.spyOn(runRegistry, "clearInflightRun");
			try {
				mocks.session.prompt.mockImplementation(() => {
					throw originalPrompt;
				});
				await expect(
					spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "throwing sink" }),
				).rejects.toBe(originalPrompt);
				expect(clearSpy6).toHaveBeenCalled();
				expect(readLog()).toContain("pre-start finalize failed");
			} finally {
				clearSpy6.mockRestore();
				warnSpy.mockRestore();
				setConsoleOutput(false);
			}
		} finally {
			setLogCwd(undefined);
		}
	});

	it("classifies a synchronous prompt throw ONCE — no settle body runs (#450 sentinel tripwire)", async () => {
		setLogCwd(env.baseDir);
		setLogLevel("debug");
		vi.useFakeTimers();
		const clearSpy = vi.spyOn(globalThis, "clearTimeout");
		try {
			mocks.session.messages = [];
			mocks.session.abort.mockClear();
			mocks.session.prompt.mockImplementation(() => {
				throw new Error("sync pre-start boom");
			});

			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "sync throw tripwire" }),
			).rejects.toThrow("sync pre-start boom");

			// (1) The note now comes from the PRE-START FLIP (#542), not from a settle
			// body — exactly one, carrying the run's terminal status...
			const [id] = transcriptIds();
			expect(id).toBeDefined();
			expect(readFileSync(transcriptGetTranscriptPath(id), "utf-8")).toContain("Transcript completed: failed");
			// (2) ...and exactly ONE terminal event, from that same flip. The COMPLETED
			// event still has exactly one producer — a settle body, which must not run
			// here — so it stays absent.
			expect(emittedTypes().filter((type) => type === "subagent:failed")).toHaveLength(1);
			expect(emittedTypes()).not.toContain("subagent:completed");
			// (3) ...exactly the three run writes, and the terminal one is `failed`.
			expect(fakePi.appendEntry).toHaveBeenCalledTimes(SETTLED_RUN_WRITES);
			expect(terminalRunEntries()).toHaveLength(1);
			expect(terminalRunEntries()[0].status).toBe("failed");
			// (4) ZERO marker records — the tripwire, independent of the timer
			// handle and of every write above.
			expect(settleEntryRecords(), "a settle body was ENTERED on the sync-throw path").toEqual([]);
			// (5) One — and only one — deadline clear: `failPreStart`'s.
			expect(clearSpy, "the sync-throw path must clear the deadline exactly once").toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);

			// (6) POSITIVE CONTROL: "zero" must be a measurement, not a blind
			// detector. An immediately-resolving prompt in the SAME test writes
			// exactly one marker record — so the level and the sink both work.
			mocks.session.prompt.mockResolvedValue(undefined);
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "positive control" });
			await flushMicrotasks();
			const records = settleEntryRecords();
			expect(records).toHaveLength(1);
			expect(records[0]).toContain("(success)");
		} finally {
			clearSpy.mockRestore();
			vi.useRealTimers();
			setLogLevel("info");
			setLogCwd(undefined);
		}
	});

	it("the caller observes `running` at its resume even when the prompt resolves immediately (#450 D4 decision)", async () => {
		mocks.session.messages = [
			{ role: "user", content: "probe task" },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
		];
		mocks.session.prompt.mockResolvedValue(undefined);

		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "immediate completion",
		});
		// Shape (b) costs exactly one microtask hop, and the hop is CALLER-VISIBLE:
		// the settle body has not run yet, so the caller sees a live run.
		expect(agent.status).toBe("running");

		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(getAgent(agent.id)?.status).toBe("completed");

		// The pipeline captures `status: agent.status` at its first statement after
		// its own spawn await, so an `await` in between would re-open the same hop
		// by the back door. Pin it at the source: no `await` between the two.
		const pipeline = readFileSync(new URL("../background-pipeline.ts", import.meta.url), "utf8").split("\n");
		const spawnAt = pipeline.findIndex((line) => line.includes("const agent = await spawnBackgroundSession("));
		const captureAt = pipeline.findIndex(
			(line, index) => index > spawnAt && line.includes("status: agent.status"),
		);
		expect(spawnAt).toBeGreaterThan(-1);
		expect(captureAt).toBeGreaterThan(spawnAt);
		const awaitsBetween = pipeline
			.slice(spawnAt + 1, captureAt)
			.map((line) => line.trim())
			.filter((line) => line !== "" && !line.startsWith("//") && !line.startsWith("*") && !line.startsWith("/*"))
			.filter((line) => /\bawait\b/.test(line));
		expect(awaitsBetween, "an `await` between the spawn and the identity capture re-opens the D4 hop").toEqual([]);
	});
});

// =========================================================================
// Issue #542: a pre-start failure settles the AGENT RECORD, not only the run
// entry. ONE shared, per-step-contained three-write helper serves the two
// branch refusals and every pre-start throw — run entry -> record flip ->
// transcript, each in its own `try`, with `_sessionRef` released INLINE
// outside every `try` (the release must run even when the note throws, and
// nothing may be fabricated for a session that never produced output).
// =========================================================================
describe("issue #542 — a pre-start failure settles the agent record", () => {
	/** ONE note = one transcript LINE: count them, never `.find()`. */
	const noteCount = (id: string, text: string): number =>
		readFileSync(transcriptGetTranscriptPath(id), "utf-8")
			.split("\n")
			.filter((line) => line.includes(text)).length;

	/** The event types the mocked bus was asked to emit. */
	const emittedTypes = (): string[] =>
		eventBusMock.emit.mock.calls.map(([event]) => (event as { type: string }).type);

	/** How many terminal failures were emitted — the flip's own observable. */
	const failedEvents = (): number => emittedTypes().filter((type) => type === "subagent:failed").length;

	/** The agent id from the SPAWN record (written before every pre-start throw). */
	const spawnedId = (): string =>
		(fakePi.appendEntry.mock.calls[0][1] as Record<string, unknown>).id as string;

	/** The persisted agent record — the disk claim, not the in-memory object. */
	const persisted = (id: string): Record<string, unknown> =>
		JSON.parse(readFileSync(join(env.storageDir, `${id}.json`), "utf8"));

	beforeEach(() => {
		resetGitMocks();
	});

	afterEach(() => {
		fakePi.appendEntry.mockReset();
	});

	it("(a) ORDER: the run entry is terminal before the flip, and the flip's OWN fault suppresses nothing", async () => {
		let runStatusAtRecordFlip: unknown = "<no subagent:failed>";
		eventBusMock.emit.mockImplementation((event: { type: string; agentId: string }) => {
			if (event.type !== "subagent:failed") return;
			// The mocked append stream INCLUDES the entry just written, so this is
			// the run entry the record flip follows — not the pre-start snapshot.
			runStatusAtRecordFlip = lastRunEntry().status;
			throw new Error("emit boom");
		});
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync pre-start boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "order" }),
		).rejects.toThrow("sync pre-start boom");

		// The FLIP runs after the run entry (the swap), and its own throw is
		// contained by STEP B's `try` — so the record is already terminal, STEP C
		// still writes its note and STEP 3 still retires the registry.
		expect(runStatusAtRecordFlip).toBe("failed");
		const id = spawnedId();
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		expect(typeof record.completedAt).toBe("number");
		// Site C passes the sanitized reason (not the never-issued stamp) — the
		// record carries the same message the run entry does.
		expect(String(record.error)).toContain("sync pre-start boom");
		expect(record._sessionRef).toBeUndefined();
		expect(record.finalOutput).toBeUndefined();
		expect(noteCount(id, "Transcript completed: failed")).toBe(1);
		expect(failedEvents()).toBe(1);
		expect(listInflightRuns()).toHaveLength(0);
	});

	it("(b) a FAILED run-entry append suppresses neither the flip nor the note — ATTEMPTED ≠ COMMITTED", async () => {
		const committed: string[] = [];
		let writes = 0;
		fakePi.appendEntry.mockImplementation((_type: string, entry: Record<string, unknown>) => {
			writes += 1;
			// The THIRD write is the terminal one: it is attempted, never committed.
			if (writes === SETTLED_RUN_WRITES) throw new Error("terminal append boom");
			committed.push(String(entry.status));
		});
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync pre-start boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "entry fault" }),
		).rejects.toThrow("sync pre-start boom");

		// STEP A's fault suppressed neither STEP B nor STEP C, and the caller keeps
		// its ORIGINAL error.
		const id = spawnedId();
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		expect(persisted(id).status).toBe("failed");
		expect(noteCount(id, "Transcript completed: failed")).toBe(1);
		expect(record._sessionRef).toBeUndefined();
		expect(listInflightRuns()).toHaveLength(0);
		// The DESIGNED residue (contract §ATTEMPTED): the attempt is terminal while
		// the last COMMITTED entry is still the acceptance record. Pinned so the
		// contract can never be read as "the run entry is committed when the event
		// fires".
		expect((lastRunEntry() as unknown as SubagentRun).status).toBe("failed");
		expect(committed[committed.length - 1]).toBe("running");
	});

	it("(c) a REAL transcript-note fault (EISDIR) still releases the ref and keeps the original error", async () => {
		let plantedPath = "";
		mocks.session.prompt.mockImplementation(() => {
			// The transcript file exists (startTranscript ran above); replace it with
			// a DIRECTORY so STEP C's append fails with a real EISDIR — nothing here
			// is mocked.
			plantedPath = transcriptGetTranscriptPath(spawnedId());
			rmSync(plantedPath, { force: true });
			mkdirSync(plantedPath);
			throw new Error("sync preflight failure");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "note fault" }),
		).rejects.toThrow("sync preflight failure");

		// The fault is real (no mock): the note path IS a directory...
		expect(statSync(plantedPath).isDirectory()).toBe(true);
		const id = spawnedId();
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		// ...and the release still ran, because it sits OUTSIDE every `try`. This is
		// the only pin that catches the release placement (M5′).
		expect(record._sessionRef).toBeUndefined();
		expect((lastRunEntry() as unknown as SubagentRun).status).toBe("failed");
	});

	const refusals: Array<[string, () => void]> = [
		[
			"a dirty base tree",
			() => {
				mocks.git.hasUncommittedChanges.mockReset();
				mocks.git.hasUncommittedChanges.mockReturnValue(true);
			},
		],
		[
			"a throwing createWorkBranch",
			() => {
				mocks.git.createWorkBranch.mockImplementation(() => {
					throw new Error("create-boom");
				});
			},
		],
	];

	it.each(refusals)("(d) the branch refusal on %s settles the record and releases the live session", async (_label, arrange) => {
		arrange();
		mocks.session.prompt.mockReturnValue(new Promise(() => {})); // must never be reached

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, {
				task: "refused branch",
				gitMode: "branch",
			}),
		).rejects.toThrow(/gitMode 'branch'/);

		const id = spawnedId();
		const record = getAgent(id)!;
		expect(record.status).toBe("failed");
		expect(persisted(id).status).toBe("failed");
		// Issue #542 (R4): the ref is set BEFORE the branch block, so the refusal
		// used to leak the live session graph on both sites.
		expect(record._sessionRef).toBeUndefined();
		expect(noteCount(id, "Transcript completed: failed")).toBe(1);
		expect(failedEvents()).toBe(1);
		expect((lastRunEntry() as unknown as SubagentRun).status).toBe("failed");
		expect(listInflightRuns()).toHaveLength(0);
		expect(mocks.session.prompt).not.toHaveBeenCalled();
	});

	it("(e) fault-free control: exactly once and nothing captured", async () => {
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync pre-start boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "fault-free" }),
		).rejects.toThrow("sync pre-start boom");

		const id = spawnedId();
		// Redundant with (a) ON THE COUNTS by design: (a) counts under a fault, (e)
		// proves the fault is not what produced the count.
		expect(noteCount(id, "Transcript completed")).toBe(1);
		expect(failedEvents()).toBe(1);
		const record = getAgent(id)!;
		expect(record.finalOutput).toBeUndefined();
		expect(record.result).toBeUndefined();
		expect(record._sessionRef).toBeUndefined();
	});

	it("(h) a SYNCHRONOUS listener cannot change the retention outcome", async () => {
		let dirBeforeFlip = false;
		let runStatusAtEvent: unknown = "<none>";
		let dirAtEvent: boolean | undefined;
		let listenerRan = false;
		eventBusMock.emit.mockImplementation((event: { type: string; agentId: string }) => {
			if (event.type !== "subagent:failed") return;
			// Read the listener-visible state AT the emit, then mutate it exactly as
			// a real synchronous listener would.
			runStatusAtEvent = lastRunEntry().status;
			dirAtEvent = existsSync(backgroundSessionDir(event.agentId));
			markAgentInterrupted(event.agentId, new Date().toISOString());
			listenerRan = true;
		});
		mocks.session.prompt.mockImplementation(() => {
			const id = spawnedId();
			// The SDK's per-run dir is stubbed out by the mocked SessionManager, so
			// create the dir that WOULD be there — the retention decision needs one.
			mkdirSync(backgroundSessionDir(id), { recursive: true });
			dirBeforeFlip = existsSync(backgroundSessionDir(id));
			throw new Error("sync pre-start boom");
		});

		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "listener" }),
		).rejects.toThrow("sync pre-start boom");

		expect(dirBeforeFlip).toBe(true);
		// The run entry is terminal and the prune has ALREADY happened when the
		// listener runs — so setting `interruptedAt` cannot retain the dir.
		expect(runStatusAtEvent).toBe("failed");
		expect(dirAtEvent).toBe(false);
		expect(listenerRan).toBe(true);
		const record = getAgent(spawnedId())!;
		expect(record.interruptedAt).toBeDefined();
		expect(record.status).toBe("failed");
	});
});

// =========================================================================
// Issue #546 r2 — the pre-start marker: the ORDER pin and the write-failure
// fallback. Both drive the REAL helper (a synchronous prompt() throw funnels
// into `markSpawnFailedBeforePrompt`), so they cannot pass on an ordering that
// only exists in the test.
// =========================================================================
describe("issue #546 r2 — the pre-start marker", () => {
	/** The id of the dispatch under test (the spawn record's id). */
	function spawnedId(): string {
		return fakePi.appendEntry.mock.calls[0][1].id as string;
	}

	it("S1: `markRecordFlipPending` is invoked BEFORE the terminal `pi.appendEntry`, and the happy path leaves nothing", async () => {
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync preflight failure");
		});
		const markerSpy = vi.spyOn(runRegistry, "markRecordFlipPending");
		try {
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "order pin" }),
			).rejects.toThrow("sync preflight failure");

			expect(markerSpy).toHaveBeenCalledTimes(1);
			const terminalIndex = fakePi.appendEntry.mock.calls.findIndex(
				(c: unknown[]) => (c[1] as { status?: string }).status === "failed",
			);
			expect(terminalIndex).toBeGreaterThanOrEqual(0);
			// The ORDER property: the durable INTENT is written before the run entry
			// whose retirement would erase its only home. An implementation that
			// writes the marker after STEP A passes every "residue" test that plants
			// the marker itself — this is the one assertion it cannot pass.
			expect(markerSpy.mock.invocationCallOrder[0]).toBeLessThan(
				fakePi.appendEntry.mock.invocationCallOrder[terminalIndex],
			);
			// The happy path leaves NOTHING: the marker is cleared by the retirement.
			const id = spawnedId();
			expect(getAgent(id)?.status).toBe("failed");
			expect(listInflightRuns()).toEqual([]);
		} finally {
			markerSpy.mockRestore();
		}
	});

	it("H1: a marker that did NOT land falls back to the pre-#546 retire-then-append order (deferRetire false)", async () => {
		const dir = runRegistry.registryDir();
		const markerSpy = vi.spyOn(runRegistry, "markRecordFlipPending");
		const persistSpy = vi.spyOn(runRegistry, "persistSettledRunRecord");
		mocks.session.prompt.mockImplementation(() => {
			// Freeze the registry INSIDE the pre-start window: the marker write and
			// the unlink now both fail (a read-only registry dir), which is exactly
			// the double fault the fallback exists for.
			chmodSync(dir, 0o500);
			throw new Error("sync preflight failure");
		});
		try {
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "marker write fails" }),
			).rejects.toThrow("sync preflight failure");

			expect(markerSpy).toHaveBeenCalledTimes(1);
			expect(markerSpy.mock.results[0]?.value).toBe(false);
			// THE FALLBACK: with no durable marker, the terminal write must NOT defer
			// the retirement — it takes the historical retire-then-append order.
			const terminalCall = persistSpy.mock.calls.find(
				(c: unknown[]) => (c[1] as { status?: string }).status === "failed",
			);
			expect(terminalCall?.[3]).toEqual({ deferRetire: false });
			// STEP D is skipped (the entry is still here only because the 0500 dir
			// cannot unlink it — the ORDER is the pin, not the file's survival).
			expect(persistSpy.mock.calls.filter((c: unknown[]) => (c[1] as { status?: string }).status === "failed")).toHaveLength(1);
		} finally {
			chmodSync(dir, 0o700);
			markerSpy.mockRestore();
			persistSpy.mockRestore();
		}
		// The fallback residue is the PRE-#546 one: an entry with NO marker (the
		// boot scan cannot repair a terminal record through it) and a failed record.
		const id = spawnedId();
		const leftover = listInflightRuns();
		expect(leftover.map((e) => e.id)).toEqual([id]);
		expect(leftover[0]?.recordFlipPending ?? null).toBe(null);
		expect(getAgent(id)?.status).toBe("failed");
	});
});

describe("issue #546 r2 — the unverified flip", () => {
	it("S3: a flip whose write did NOT land is reported false, the marker is KEPT, and the next boot repairs it", async () => {
		const dir = runRegistry.registryDir();
		let recordPath = "";
		mocks.session.prompt.mockImplementation(() => {
			// #543: persistAgent swallows the EACCES, so a throw-free flip is not a
			// landed flip. Issue #554: a read-only RECORD no longer blocks the write
			// (temp+rename needs only a writable directory), so freeze the STORE
			// directory — the registry lives elsewhere, so its marker stays healthy
			// and only the record write fails.
			recordPath = join(env.storageDir, `${(fakePi.appendEntry.mock.calls[0][1] as { id: string }).id}.json`);
			chmodSync(env.storageDir, 0o500);
			throw new Error("sync preflight failure");
		});
		let id = "";
		try {
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "flip write fails" }),
			).rejects.toThrow("sync preflight failure");
			id = (fakePi.appendEntry.mock.calls[0][1] as { id: string }).id;
			// STEP B could not land...
			expect(JSON.parse(readFileSync(recordPath, "utf8")).status).toBe("running");
			// ...so STEP D must NOT retire: the marker is the retry.
			const leftover = listInflightRuns();
			expect(leftover.map((e) => e.id)).toEqual([id]);
			expect(leftover[0]?.recordFlipPending).toMatchObject({ status: "failed" });
		} finally {
			chmodSync(env.storageDir, 0o700);
		}
		// A later process repairs it. The spawn stamped THIS (live) process as the
		// owner, and a live owner is held by design — rewrite the owner to a
		// provably dead one, which is what a crashed process leaves behind.
		const rewritten = { ...JSON.parse(readFileSync(recordPath, "utf8")), owner: { pid: 999999, start: "dead" } };
		writeFileSync(recordPath, JSON.stringify(rewritten, null, 2), { mode: 0o600 });
		const summary = await recoverInflightRuns({
			deps: { ...defaultRecoveryDeps(), sleep: async () => {}, graceMs: 0 },
			mark: () => { throw new Error("must not mark a marker-bearing entry"); },
			readAgentRecord: (rid) => getAgent(rid),
			readFreshAgentRecord: (rid) => readAgentRecordFromDisk(rid),
			applyRecordFlip: (v) => {
				const outcome = flipAgentRecord(v.id, v.status, v.error);
				if (outcome === false) return false;
				return runRegistry.clearInflightRun(v.id) ? outcome : false;
			},
		});
		expect(summary.flipRepaired).toBe(1);
		expect(getAgent(id)?.status).toBe("failed");
		expect(listInflightRuns()).toEqual([]);
		expect(dir).toBe(runRegistry.registryDir());
	});
});

// =========================================================================
// Issue #546 r4 (major A) — the LIVE writer's MEMORY pin (#542) and the
// tri-state retirement, driven through the REAL pre-start path.
//
// These are the r3 critique's two cases, name-identical on purpose: the
// reproducible before/after is
//   vitest -t 'critique 546 foreground'   (r3: 2 failed, r4: 2 passed)
//   vitest -t 'critique failed initial persist'  (r3: failed, r4: passed)
// r3 shared `flipAgentRecord` with the boot replay, so its "absent/unreadable
// ⇒ don't flip" rule left the IN-MEMORY record `running` after a failed
// pre-start — the #542 regression. r4 splits the two contracts:
//   `settleLiveAgentRecord` (live): MEMORY always terminal, then retire from
//     the disk tri-state (absent/terminal ⇒ retire; running/unreadable ⇒ keep);
//   `flipAgentRecord` (boot): disk-only — a fresh process has no memory to trust.
// =========================================================================
describe("critique 546 foreground unreadable and absent record", () => {
	for (const mode of ["unreadable", "absent"] as const) {
		it.skipIf(process.platform === "win32")(`still flips memory on ${mode}`, async () => {
			let recordPath = "";
			mocks.session.prompt.mockImplementation(() => {
				const id = (fakePi.appendEntry.mock.calls[0][1] as { id: string }).id;
				recordPath = join(env.storageDir, `${id}.json`);
				// Issue #554: a chmod-000 RECORD is replaced by the temp+rename (the
				// directory is writable), so it no longer yields an unreadable store.
				// A DIRECTORY where the record is expected is unreadable both before
				// and after the attempted write — the faithful fault.
				if (mode === "unreadable") {
					rmSync(recordPath);
					mkdirSync(recordPath);
				} else rmSync(recordPath);
				throw new Error("critique preflight");
			});
			try {
				await expect(
					spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: `critique ${mode}` }),
				).rejects.toThrow("critique preflight");
				const id = (fakePi.appendEntry.mock.calls[0][1] as { id: string }).id;

				console.log("CRITIQUE_STATE", mode, JSON.stringify({
					status: getAgent(id)?.status,
					disk: existsSync(recordPath),
					registry: listInflightRuns().map((e) => ({ id: e.id, marker: e.recordFlipPending })),
				}));
				// THE #542 PIN, in BOTH faults: this process's record is terminal,
				// even though the disk tells two different stories below.
				expect(getAgent(id)?.status).toBe("failed");

				if (mode === "unreadable") {
					// The store cannot be read, so nothing PROVES the flip landed:
					// the marker survives for the next boot (fail-closed).
					const leftover = listInflightRuns();
					expect(leftover.map((e) => e.id)).toEqual([id]);
					expect(leftover[0]?.recordFlipPending).toMatchObject({ status: "failed" });
				} else {
					// A confirmed-absent record is re-created terminal by the memory
					// flip (`updateAgentStatus` persists), so nothing durable is left
					// to repair and the marker is retired.
					expect(JSON.parse(readFileSync(recordPath, "utf8")).status).toBe("failed");
					expect(listInflightRuns()).toEqual([]);
				}
			} finally {
				if (recordPath && existsSync(recordPath)) rmSync(recordPath, { recursive: true, force: true });
			}
		});
	}
});

it.skipIf(process.platform === "win32")("critique failed initial persist then permissions restored before preflight failure", async () => {
	mkdirSync(env.storageDir, { recursive: true });
	chmodSync(env.storageDir, 0o500);
	mocks.session.prompt.mockImplementation(() => {
		// The spawn's own record write failed (dir 0500) and the store is writable
		// again BEFORE the pre-start failure. r3 pre-read the disk, saw nothing, and
		// returned `retired` without touching memory: `{running, disk:false,
		// registry:0}`. The #542 pin says the row must be terminal and the disk
		// terminal (the memory flip re-creates the record).
		chmodSync(env.storageDir, 0o700);
		throw new Error("critique preflight");
	});
	try {
		await expect(
			spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "critique initial persist" }),
		).rejects.toThrow("critique preflight");
		const id = (fakePi.appendEntry.mock.calls[0][1] as { id: string }).id;
		const recordPath = join(env.storageDir, `${id}.json`);
		console.log("INITIAL_WRITE", JSON.stringify({
			status: getAgent(id)?.status,
			disk: existsSync(recordPath),
			registry: listInflightRuns().length,
		}));
		expect({
			status: getAgent(id)?.status,
			disk: existsSync(recordPath),
			registry: listInflightRuns().length,
		}).toEqual({ status: "failed", disk: true, registry: 0 });
	} finally {
		chmodSync(env.storageDir, 0o700);
	}
});

// =========================================================================
// Issue #546 — the BOOT applier's own contract, ported from the 24-case probe
// (H2d, H5). `flipAgentRecord` reads the DISK before deciding, so an
// unreadable record is `false` (never a write), and a retry after the store
// becomes writable attempts the write again instead of trusting memory.
// =========================================================================
describe("issue #546 — flipAgentRecord's disk-only contract (H2d, H5)", () => {
	const plant = (id: string, status: string): string => {
		mkdirSync(env.storageDir, { recursive: true });
		const file = join(env.storageDir, `${id}.json`);
		writeFileSync(
			file,
			JSON.stringify({ id, sessionId: id, type: "general-purpose", description: "d", status, startedAt: 1, task: "t", owner: { pid: 999999, start: "dead" } }, null, 2),
			{ mode: 0o600 },
		);
		return file;
	};

	it.skipIf(process.platform === "win32")("H2d: the APPLIER refuses an unreadable record (false, no write)", () => {
		const id = crypto.randomUUID();
		const file = plant(id, "running");
		chmodSync(file, 0o000);
		try {
			expect(flipAgentRecord(id, "failed", "e")).toBe(false);
		} finally {
			chmodSync(file, 0o600);
		}
		expect(listInflightRuns()).toEqual([]); // the applier never touches the registry
	});

	it.skipIf(process.platform === "win32")("H5: a same-process retry attempts the write again once the store is writable", () => {
		const id = crypto.randomUUID();
		const file = plant(id, "running");
		// Issue #554: the fault is the STORE DIR now — a read-only record would be
		// replaced by the temp+rename.
		chmodSync(env.storageDir, 0o500);
		try {
			expect(flipAgentRecord(id, "failed", "e")).toBe(false); // persistAgent swallowed EACCES
			expect(JSON.parse(readFileSync(file, "utf8")).status).toBe("running");
		} finally {
			chmodSync(env.storageDir, 0o700);
		}

		expect(flipAgentRecord(id, "failed", "e")).toBe("repaired");
		expect(JSON.parse(readFileSync(file, "utf8")).status).toBe("failed");
		expect(readAgentRecordFromDisk(id).record?.status).toBe("failed");
	});
});

// =========================================================================
// Issue #554 — the reader NAMES its failure, so the boot ledger can count the
// corrupt subset. `reason` is diagnostics only: `exists`/`record` (and every
// decision made from them) are unchanged.
// =========================================================================
describe("issue #554 — readAgentRecordFromDisk's named failure reason", () => {
	it("a valid record has no reason; corrupt JSON is `corrupt`; a directory in its place is `unreadable`", () => {
		const id = crypto.randomUUID();
		mkdirSync(env.storageDir, { recursive: true });
		const file = join(env.storageDir, `${id}.json`);
		writeFileSync(file, JSON.stringify({ id, status: "running" }), { mode: 0o600 });
		const valid = readAgentRecordFromDisk(id);
		expect(valid).toMatchObject({ exists: true });
		expect(valid.reason).toBeUndefined();

		writeFileSync(file, "{not json", { mode: 0o600 });
		expect(readAgentRecordFromDisk(id)).toMatchObject({ record: null, exists: true, reason: "corrupt" });

		rmSync(file);
		mkdirSync(file);
		expect(readAgentRecordFromDisk(id)).toMatchObject({ record: null, exists: true, reason: "unreadable" });
		rmSync(file, { recursive: true, force: true });
	});

	it("a zero-byte record is `corrupt` (the bytes read; the parse failed)", () => {
		const id = crypto.randomUUID();
		mkdirSync(env.storageDir, { recursive: true });
		writeFileSync(join(env.storageDir, `${id}.json`), "", { mode: 0o600 });
		expect(readAgentRecordFromDisk(id)).toMatchObject({ record: null, exists: true, reason: "corrupt" });
	});

	it("a confirmed absence has no reason", () => {
		expect(readAgentRecordFromDisk(crypto.randomUUID())).toEqual({ record: null, exists: false });
	});
});

// ---------------------------------------------------------------------------
// Issue #648 — subagent spend in pi's footer: the BACKGROUND settle sites.
//
// Every assertion below is an effect of the ONE terminal choke point
// (`persistSettledRunRecord`): `pi.appendUsage` has no other caller in this
// codebase, so "an entry appeared" is exactly "the choke point was reached".
// ---------------------------------------------------------------------------
describe("issue #648 — the background settle appends the run's spend", () => {
	const hostUsage = (total: number): Record<string, unknown> => ({
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
	});
	const turn = (provider: string, model: string, total: number): Record<string, unknown> => ({
		role: "assistant",
		provider,
		model,
		content: [{ type: "text", text: "ok" }],
		usage: hostUsage(total),
	});

	it("a completed background run appends exactly one entry for its one model group (#648 pin 2)", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [turn("anthropic", "claude-sonnet-4-5", 0.01)];

		await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "background spend" });
		await new Promise((r) => setTimeout(r, 0));

		expect(fakePi.appendUsage).toHaveBeenCalledTimes(1);
		const [record] = fakePi.appendUsage.mock.calls[0] as [Record<string, unknown>];
		expect(record).toMatchObject({
			kind: "subagent",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
		// The record's cost and the appended entry are the SAME money.
		expect(lastRunEntry().cost).toBeCloseTo(0.01);
		expect((record.usage as { cost: { total: number } }).cost.total).toBeCloseTo(0.01);
	});

	it("a `turns: 0` run writes NO usage entry (#648 pin 3)", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [];

		await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "did nothing" });
		await new Promise((r) => setTimeout(r, 0));

		expect(lastRunEntry().turns).toBe(0);
		expect(fakePi.appendUsage).not.toHaveBeenCalled();
	});

	it("folds a `usage` entry AND a `compaction` entry into the recorded cost, and appends that same money (#648 pin 4)", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [turn("anthropic", "claude-sonnet-4-5", 0.01)];
		// The child's own footer sums these two as well; before #648 the run
		// record saw neither, so it could not equal what the child reported.
		(mocks.session as unknown as Record<string, unknown>).sessionManager = {
			getEntries: () => [
				{
					type: "usage",
					kind: "cache_warm",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: hostUsage(0.02),
				},
				{ type: "compaction", usage: hostUsage(0.005) },
			],
		};
		try {
			await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "nested spend" });
			await new Promise((r) => setTimeout(r, 0));

			const run = lastRunEntry();
			// 0.01 (assistant turn) + 0.02 (usage entry) + 0.005 (compaction).
			expect(run.cost).toBeCloseTo(0.035);
			const records = fakePi.appendUsage.mock.calls.map(
				([record]) => record as { usage: { cost: { total: number } } },
			);
			expect(records).toHaveLength(1);
			expect(records.reduce((sum, record) => sum + record.usage.cost.total, 0)).toBeCloseTo(0.035);
		} finally {
			delete (mocks.session as unknown as Record<string, unknown>).sessionManager;
		}
	});

	/**
	 * Issue #648 review r2: the host also sums `toolResult` usage, so the run's
	 * money must include a tool's side spend — while `turns` stays assistant-only
	 * (a toolResult is not a turn, and it owns no context window).
	 */
	it("counts a toolResult's usage in the recorded cost but not as a turn (#648 r2)", async () => {
		mocks.session.prompt.mockResolvedValue(undefined);
		mocks.session.messages = [
			turn("anthropic", "claude-sonnet-4-5", 0.01),
			{ role: "toolResult", toolName: "bash", usage: hostUsage(0.03) },
		];

		await spawnBackgroundSession(fakePi as never, fakeCtx as never, { task: "tool side spend" });
		await new Promise((r) => setTimeout(r, 0));

		const run = lastRunEntry();
		expect(run.cost).toBeCloseTo(0.04);
		expect(run.turns).toBe(1);
		const records = fakePi.appendUsage.mock.calls.map(
			([record]) => record as { provider: string; model: string; usage: { cost: { total: number } } },
		);
		expect(records).toHaveLength(1);
		expect(`${records[0].provider}/${records[0].model}`).toBe("anthropic/claude-sonnet-4-5");
		expect(records[0].usage.cost.total).toBeCloseTo(0.04);
	});

	/**
	 * Issue #648 review r2 (MAJOR): the amendment latch is CONSUMED by the write
	 * that used it.
	 *
	 * The reproduction is the reviewer's: deadline snapshot → the settle amends it
	 * → a LATER step of the same settle handler throws (here `completeTranscript`
	 * hits EACCES on a read-only transcript file) → the catch-all
	 * `markTerminalBestEffort` calls the terminal choke point a second time. With
	 * the snapshot still set, that second call amends AGAIN and appends the same
	 * money: the run's spend is counted twice in the footer. Before #648 the same
	 * defect duplicated only a record; now it duplicates money.
	 */
	it("a SECOND terminal call after the amendment writes nothing: the run's spend lands once (#648 r2 latch)", async () => {
		vi.useFakeTimers();
		let settle!: () => void;
		let fail!: (err: Error) => void;
		const prompt = new Promise<void>((resolve, reject) => {
			settle = resolve;
			fail = reject;
		});
		void settle;
		mocks.session.prompt.mockReturnValue(prompt);
		mocks.session.messages = [turn("anthropic", "claude-sonnet-4-5", 0.01)];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "deadline, amendment, then a second terminal call",
			timeout: 5000,
		});
		let completeSpy: ReturnType<typeof vi.spyOn> | undefined;
		try {
			// 1. The deadline snapshot: a classification record, and NOT a measurement.
			await vi.advanceTimersByTimeAsync(5001);
			expect(terminalRunEntries()).toHaveLength(1);
			expect(fakePi.appendUsage).not.toHaveBeenCalled();

			// 2. The late settle amends the snapshot and appends the measured spend…
			mocks.session.messages = [
				turn("anthropic", "claude-sonnet-4-5", 0.02),
				turn("openai", "gpt-5", 0.03),
			];
			// …and a LATER step of the same settle handler throws, which is exactly the
			// chain that drives the catch-all into a second terminal call. The fault is
			// one the TEST owns (`completeTranscript`, the step immediately after the
			// finalize), not the upstream defect the spec leaves out of scope — so this
			// pin keeps reddening a restored one-way latch even after the transcript
			// surface is made throw-free.
			completeSpy = vi.spyOn(transcriptModule, "completeTranscript").mockImplementationOnce(() => {
				throw new Error("a settle-handler step threw after the amendment");
			});
			fail(new Error("the prompt died"));
			await vi.advanceTimersByTimeAsync(0);

			// TWO records — the snapshot and the ONE amendment — and one usage entry
			// per model group. A third record means the latch was not consumed.
			expect(terminalRunEntries()).toHaveLength(2);
			const records = fakePi.appendUsage.mock.calls.map(
				([record]) => record as { provider: string; model: string; usage: { cost: { total: number } } },
			);
			expect(records.map((record) => `${record.provider}/${record.model}`)).toEqual([
				"anthropic/claude-sonnet-4-5",
				"openai/gpt-5",
			]);
			expect(records.reduce((sum, record) => sum + record.usage.cost.total, 0)).toBeCloseTo(0.05);
		} finally {
			completeSpy?.mockRestore();
			vi.useRealTimers();
		}
	});
});

describe("spawnBackgroundSession gitMode: 'worktree' (#684)", () => {
	it("passes worktree cwd + re-anchored outputFile to session, retains on transport drop, and cleans up on settleCancelledRetry", async () => {
		const { armRetry, cancelArmedRetry } = await import("../retry-armed");
		const { readWorktreeState } = await import("../worktree-state");
		const { createTempGitRepo, gitRun } = await import("./fixtures/temp-git-repo");
		const realGit = await vi.importActual<typeof import("../git")>("../git");

		const repo = await createTempGitRepo("brl-sm-wt-");
		// Reset queued mockReturnValueOnce from beforeEach before delegating to real git.
		mocks.git.getRepoRoot.mockReset().mockImplementation(realGit.getRepoRoot);
		mocks.git.getHeadState.mockReset().mockImplementation(realGit.getHeadState);
		mocks.git.newWorkBranchName.mockReset().mockImplementation(realGit.newWorkBranchName);
		mocks.git.hasUncommittedChanges.mockReset().mockImplementation(realGit.hasUncommittedChanges);
		mocks.git.commitAll.mockReset().mockImplementation(realGit.commitAll);
		mocks.git.captureDiff.mockReset().mockImplementation(realGit.captureDiff);
		mocks.git.captureWorkingDiff.mockReset().mockImplementation(realGit.captureWorkingDiff);
		mocks.git.deleteBranch.mockReset().mockImplementation(realGit.deleteBranch);

		try {
			const hostOutput = join(repo, "reports", "out.md");
			let rejectAttempt1!: (err: Error) => void;
			mocks.session.prompt.mockImplementationOnce(
				() => new Promise<void>((_, reject) => { rejectAttempt1 = reject; }),
			);

			const agent1 = await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
				task: "worktree bg task",
				cwd: repo,
				gitMode: "worktree",
				worktreePolicy: "keep-branch",
				worktreeRepoRoot: repo,
				outputFile: hostOutput,
				systemPrompt: `Write findings to ${hostOutput}`,
				originalParams: { background: true, gitMode: "worktree", worktreePolicy: "keep-branch" },
			});

			// Host cwd stays on agent.cwd while SDK session received the worktree cwd + re-anchored outputFile.
			expect(agent1.cwd).toBe(repo);
			expect(agent1.workBranch).toMatch(/^brl-subagent-/);
			const sessionOpts = mocks.createAgentSession.mock.calls.at(-1)![0] as {
				cwd: string;
				resourceLoader: { options: { appendSystemPrompt?: string[] } };
			};
			expect(sessionOpts.cwd).not.toBe(repo);
			expect(existsSync(sessionOpts.cwd)).toBe(true);
			const promptText = (sessionOpts.resourceLoader.options.appendSystemPrompt ?? []).join("\n");
			expect(promptText).toContain(join(sessionOpts.cwd, "reports", "out.md"));
			expect(promptText).not.toContain(hostOutput);

			// Attempt 1 writes partial work then dies with a transport error -> worktree retained!
			writeFileSync(join(sessionOpts.cwd, "partial-wt.txt"), "attempt 1 work\n");
			rejectAttempt1(new Error("Connection error."));
			for (let i = 0; i < 10; i++) await Promise.resolve();

			expect(getAgent(agent1.id)?.result?.worktreeOutcome).toBe("retained-for-retry");
			expect(existsSync(sessionOpts.cwd)).toBe(true);
			const held = readWorktreeState(agent1.id);
			expect(held.state).toBe("ok");
			if (held.state !== "ok") throw new Error("expected held record");

			// Arm attempt 2 and cancel via stop_subagent before prompt -> settleCancelledRetry cleans up!
			armRetry({ parentId: agent1.id, attempt: 2, armedAt: new Date().toISOString() });
			cancelArmedRetry(agent1.id, 2);

			const agent2 = await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
				task: "worktree bg task",
				cwd: repo,
				gitMode: "worktree",
				worktreePolicy: "keep-branch",
				reuseWorktree: held.record,
				resumeOf: agent1.id,
				attempt: 2,
				retryCause: "transport",
			});

			expect(agent2.status).toBe("stopped");
			expect(existsSync(sessionOpts.cwd)).toBe(false);
			expect(readWorktreeState(agent1.id).state).toBe("absent");
			expect(readWorktreeState(agent2.id).state).toBe("absent");
			expect(gitRun(repo, ["show", `${held.record.workBranch}:partial-wt.txt`])).toBe("attempt 1 work");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("Major 5 & Minor 2: rolls back worktree if persistRunRecord throws and stamps worktreeOutcome on failPreStart", async () => {
		const { readWorktreeState, listWorktreeStates } = await import("../worktree-state");
		const { createTempGitRepo, gitRun } = await import("./fixtures/temp-git-repo");
		const realGit = await vi.importActual<typeof import("../git")>("../git");

		const repo = await createTempGitRepo("brl-sm-wt-rb-");
		mocks.git.getRepoRoot.mockReset().mockImplementation(realGit.getRepoRoot);
		mocks.git.getHeadState.mockReset().mockImplementation(realGit.getHeadState);
		mocks.git.newWorkBranchName.mockReset().mockImplementation(realGit.newWorkBranchName);
		mocks.git.hasUncommittedChanges.mockReset().mockImplementation(realGit.hasUncommittedChanges);
		mocks.git.commitAll.mockReset().mockImplementation(realGit.commitAll);
		mocks.git.captureDiff.mockReset().mockImplementation(realGit.captureDiff);
		mocks.git.captureWorkingDiff.mockReset().mockImplementation(realGit.captureWorkingDiff);
		mocks.git.deleteBranch.mockReset().mockImplementation(realGit.deleteBranch);

		const startSpy = vi.spyOn(transcriptModule, "startTranscript");
		try {
			// 1. Major 5: pi.appendEntry throws inside persistRunRecord -> worktree dir, branch & record rolled back.
			fakePi.appendEntry.mockImplementationOnce(() => {
				throw new Error("appendEntry disk full");
			});
			await expect(
				spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
					task: "rollback on persistRunRecord throw",
					cwd: repo,
					gitMode: "worktree",
					worktreePolicy: "keep-branch",
					worktreeRepoRoot: repo,
				}),
			).rejects.toThrow("appendEntry disk full");

			const rolledBackCwd = (mocks.createAgentSession.mock.calls.at(-1)![0] as { cwd: string }).cwd;
			expect(existsSync(rolledBackCwd)).toBe(false);
			expect(listWorktreeStates()).toHaveLength(0);
			expect(gitRun(repo, ["branch", "--list", "brl-subagent-*"])).toBe("");

			// 2. Minor 2 (part B): startTranscript throws -> failPreStart stamps worktreeOutcome & gitBranch onto agent.result.
			startSpy.mockImplementationOnce(() => {
				throw new Error("transcript init failed");
			});
			await expect(
				spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
					task: "failPreStart worktree stamp",
					cwd: repo,
					gitMode: "worktree",
					worktreePolicy: "keep-branch",
					worktreeRepoRoot: repo,
				}),
			).rejects.toThrow("transcript init failed");

			const failedId = (fakePi.appendEntry.mock.calls.at(-1)?.[1] as { id?: string } | undefined)?.id;
			expect(failedId).toBeDefined();
			const failedRecord = getAgent(failedId!);
			expect(failedRecord?.status).toBe("failed");
			expect(failedRecord?.result?.worktreeOutcome).toBe("discarded (no changes)");
			expect(failedRecord?.result?.gitBranch).toMatch(/^brl-subagent-/);
			expect(readWorktreeState(failedId!).state).toBe("absent");
		} finally {
			startSpy.mockRestore();
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("Major 6: does not expose torn terminal status while awaiting settleWorktreeAsync", async () => {
		const { createTempGitRepo } = await import("./fixtures/temp-git-repo");
		const realGit = await vi.importActual<typeof import("../git")>("../git");

		const repo = await createTempGitRepo("brl-sm-wt-atomic-");
		mocks.git.getRepoRoot.mockReset().mockImplementation(realGit.getRepoRoot);
		mocks.git.getHeadState.mockReset().mockImplementation(realGit.getHeadState);
		mocks.git.newWorkBranchName.mockReset().mockImplementation(realGit.newWorkBranchName);
		mocks.git.hasUncommittedChanges.mockReset().mockImplementation(realGit.hasUncommittedChanges);
		mocks.git.commitAll.mockReset().mockImplementation(realGit.commitAll);
		mocks.git.captureDiff.mockReset().mockImplementation(realGit.captureDiff);
		mocks.git.captureWorkingDiff.mockReset().mockImplementation(realGit.captureWorkingDiff);
		mocks.git.deleteBranch.mockReset().mockImplementation(realGit.deleteBranch);

		try {
			let resolvePrompt!: () => void;
			mocks.session.prompt.mockImplementationOnce(
				() => new Promise<void>((resolve) => { resolvePrompt = resolve; }),
			);
			mocks.session.messages = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "all done" }] }];

			const agent = await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
				task: "atomic settle check",
				cwd: repo,
				gitMode: "worktree",
				worktreePolicy: "keep-branch",
				worktreeRepoRoot: repo,
			});
			const wtCwd = (mocks.createAgentSession.mock.calls.at(-1)![0] as { cwd: string }).cwd;
			writeFileSync(join(wtCwd, "done.txt"), "done\n");

			// Trigger completion and inspect after 1 microtask (suspended inside await settleWorktreeAsync):
			// status MUST still be 'running' (never 'completed' with undefined result/finalOutput).
			resolvePrompt();
			await Promise.resolve();
			const mid = getAgent(agent.id);
			if (mid?.status === "completed") {
				expect(mid.result?.worktreeOutcome).toBeDefined();
				expect(mid.finalOutput).toBeDefined();
			} else {
				expect(mid?.status).toBe("running");
				expect(mid?.completedAt).toBeUndefined();
			}

			// After full settlement, status, result, and finalOutput are all populated together.
			for (let i = 0; i < 10; i++) await Promise.resolve();
			const final = getAgent(agent.id);
			expect(final?.status).toBe("completed");
			expect(final?.completedAt).toBeTypeOf("number");
			expect(final?.result?.worktreeOutcome).toBe("kept-branch");
			expect(final?.finalOutput).toBe("all done");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});

	it("exposes settled worktree branch HEAD as result.commitSha on completed, failed, and aborted runs (#714)", async () => {
		const { createTempGitRepo, gitRun } = await import("./fixtures/temp-git-repo");
		const realGit = await vi.importActual<typeof import("../git")>("../git");
		const repo = await createTempGitRepo("brl-sm-wt-sha-");
		for (const k of ["getRepoRoot", "getHeadState", "newWorkBranchName", "hasUncommittedChanges", "commitAll", "captureDiff", "captureWorkingDiff", "deleteBranch"] as const) {
			mocks.git[k].mockReset().mockImplementation(realGit[k] as never);
		}
		try {
			for (const [stopReason, expected] of [["stop", "completed"], ["error", "failed"], ["aborted", "stopped"]] as const) {
				mocks.session.prompt.mockImplementation(async () => {
					const cwd = (mocks.createAgentSession.mock.calls.at(-1)![0] as { cwd: string }).cwd;
					writeFileSync(join(cwd, `${expected}.txt`), "change\n");
				});
				mocks.session.messages = [{ role: "assistant", stopReason, content: [{ type: "text", text: "done" }] }];
				const agent = await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: repo } as never, {
					task: `seam ${expected}`, cwd: repo, gitMode: "worktree", worktreePolicy: "keep-branch", worktreeRepoRoot: repo,
				});
				const settled = await vi.waitFor(() => {
					const a = getAgent(agent.id);
					expect(["completed", "failed", "stopped"]).toContain(a?.status);
					return a!;
				});
				expect(settled.status).toBe(expected);
				expect(settled.result?.commitSha).toBe(gitRun(repo, ["rev-parse", settled.result!.gitBranch!]));
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

