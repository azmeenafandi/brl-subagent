/**
 * Issue #737 — live budget circuit breaker: background SDK session enforcement.
 *
 * Drives the real `spawnBackgroundSession` with a controllable fake SDK session
 * (subscribe listener, messages projection, session entries, prompt/abort).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	listeners: [] as Array<(event: Record<string, unknown>) => void>,
	entries: [] as unknown[],
	session: {
		sessionId: "budget-bg-session",
		setSessionName: vi.fn(),
		prompt: vi.fn(),
		abort: vi.fn(),
		steer: vi.fn(),
		subscribe: vi.fn((listener: (event: Record<string, unknown>) => void) => {
			mocks.listeners.push(listener);
			return () => {
				const i = mocks.listeners.indexOf(listener);
				if (i >= 0) mocks.listeners.splice(i, 1);
			};
		}),
		messages: [] as Array<Record<string, unknown>>,
		sessionManager: { getEntries: () => mocks.entries },
	},
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		options: Record<string, unknown>;
		reload = vi.fn().mockResolvedValue(undefined);
		getExtensions = () => ({ extensions: [], errors: [] });
		constructor(options: Record<string, unknown>) {
			this.options = options;
		}
	}
	return {
		getAgentDir: () => "/tmp/brl-test-agentdir",
		createAgentSession: mocks.createAgentSession,
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
	};
});

import { getAgent, spawnBackgroundSession } from "../session-manager";
import { SessionState } from "../state";
import { computeSLAMetrics } from "../metrics";
import * as eventBus from "../event-bus";
import { isAbortedRun, type SubagentEvent, type SubagentRun } from "../types";

const env = createTempEnv("brl-budget-bg", { withCwd: false });

interface SessionEntry {
	type: string;
	customType?: string;
	data?: Record<string, unknown>;
}

function makePi() {
	const sessionEntries: SessionEntry[] = [];
	const pi = {
		appendEntry: vi.fn((type: string, data: Record<string, unknown>) => {
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		}),
		appendUsage: vi.fn(),
	};
	return { pi, sessionEntries };
}

function makeCtx(sessionEntries: SessionEntry[]) {
	return {
		cwd: "/tmp/brl-test-cwd",
		modelRegistry: { find: vi.fn().mockReturnValue({ provider: "test", id: "model" }) },
		sessionManager: { getEntries: () => sessionEntries },
	} as never;
}

function hostUsage(total: number, tokens = 100, totalTokens?: number): Record<string, unknown> {
	return {
		input: Math.floor(tokens / 2),
		output: tokens - Math.floor(tokens / 2),
		cacheRead: 0,
		cacheWrite: 0,
		...(totalTokens !== undefined ? { totalTokens } : { totalTokens: tokens }),
		cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
	};
}

function assistant(provider: string, model: string, usage: Record<string, unknown>, stopReason = "stop") {
	return {
		role: "assistant",
		provider,
		model,
		content: [{ type: "text", text: "working" }],
		stopReason,
		usage,
	};
}

function toolResult(usage: Record<string, unknown>) {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [],
		isError: false,
		usage,
	};
}

function deferred() {
	let resolve!: () => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function emit(event: Record<string, unknown>): void {
	for (const listener of [...mocks.listeners]) listener(event);
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 2000): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const value = fn();
		if (value) return value;
		await tick();
	}
	throw new Error("waitFor timed out");
}

function terminalRunEntries(sessionEntries: SessionEntry[]): Array<Record<string, unknown>> {
	return sessionEntries
		.filter((e) => e.customType === "brl-subagent-run" && e.data?.status !== "running")
		.map((e) => e.data as Record<string, unknown>);
}

beforeEach(() => {
	env.setUp();
	mocks.createAgentSession.mockReset();
	mocks.listeners.length = 0;
	mocks.entries = [];
	Object.defineProperty(mocks.session, "messages", { configurable: true, writable: true, value: [] });
	mocks.session.sessionManager = { getEntries: () => mocks.entries };
	mocks.session.prompt.mockReset();
	mocks.session.abort.mockReset();
	mocks.session.abort.mockResolvedValue(undefined);
	mocks.session.subscribe.mockClear();
	mocks.createAgentSession.mockImplementation(async () => ({ session: mocks.session }));
});

afterAll(async () => {
	await env.tearDown();
});

describe("F5 — background per-run USD/token breach across all four sources", () => {
	it("crosses maxRunCostUsd with assistant+toolResult+usage+compaction, snapshots before abort, preserves budget_exceeded on settle", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "background budget",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.1,
		});
		expect(mocks.session.subscribe).toHaveBeenCalledTimes(1);
		expect(mocks.listeners).toHaveLength(1);

		const assistantMsg = assistant("test", "model", hostUsage(0.04));
		mocks.entries.push({ type: "message", message: assistantMsg });
		mocks.session.messages = [assistantMsg];
		emit({ type: "message_end", message: assistantMsg });
		expect(mocks.session.abort).not.toHaveBeenCalled();
		expect(state.getLiveBudget(agent.id)?.cost).toBeCloseTo(0.04, 10);

		const toolMsg = toolResult(hostUsage(0.03));
		mocks.entries.push({ type: "message", message: toolMsg });
		mocks.session.messages = [...mocks.session.messages, toolMsg];
		emit({ type: "message_end", message: toolMsg });
		expect(mocks.session.abort).not.toHaveBeenCalled();

		const usageEntry = {
			type: "usage",
			provider: "test",
			model: "model",
			usage: hostUsage(0.02),
		};
		mocks.entries.push(usageEntry);
		emit({ type: "entry_appended", entry: usageEntry });
		expect(mocks.session.abort).not.toHaveBeenCalled();

		const compaction = { type: "compaction", usage: hostUsage(0.02) };
		mocks.entries.push(compaction);
		emit({ type: "entry_appended", entry: compaction });
		// 0.04 + 0.03 + 0.02 + 0.02 = 0.11 > 0.10
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);

		const snapshots = terminalRunEntries(sessionEntries);
		expect(snapshots).toHaveLength(1);
		const snapshot = snapshots[0];
		expect(snapshot.status).toBe("failed");
		expect(snapshot.errorCategory).toBe("budget_exceeded");
		expect(snapshot.originalParams).toMatchObject({ errorCategory: "budget_exceeded" });
		expect(snapshot.cost).toBeCloseTo(0.11, 10);
		expect(String(snapshot.errorMessage)).toContain("maxRunCostUsd");
		expect(String(snapshot.errorMessage)).toContain("0.1100");
		expect(String(snapshot.errorMessage)).toContain("0.1000");
		// Snapshot succeeded -> live entry cleared; snapshot is the one representation.
		expect(state.getLiveBudget(agent.id)).toBeUndefined();

		// Late settle (SDK reports stopReason aborted) preserves budget_exceeded.
		const abortedMsg = assistant("test", "model", hostUsage(0.01), "aborted");
		mocks.entries.push({ type: "message", message: abortedMsg });
		mocks.session.messages = [...mocks.session.messages, abortedMsg];
		prompt.resolve();
		await tick();

		const finals = terminalRunEntries(sessionEntries);
		expect(finals.length).toBeGreaterThanOrEqual(2);
		const finalRun = finals[finals.length - 1] as unknown as SubagentRun;
		expect(finalRun.status).toBe("failed");
		expect(finalRun.errorCategory).toBe("budget_exceeded");
		expect(finalRun.originalParams?.errorCategory).toBe("budget_exceeded");
		expect(finalRun.stopReason).not.toBe("aborted");
		expect(finalRun.cost).toBeCloseTo(0.12, 10);
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		expect(isAbortedRun(finalRun)).toBe(false);
		const metrics = computeSLAMetrics([finalRun]);
		expect(metrics.failureRate).toBe(1);
		expect(metrics.errorCategoryBreakdown.budget_exceeded).toBe(1);
	});

	it("trips maxTokens on cumulative totalTokens across multiple turns/sources", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		mocks.session.prompt.mockReturnValue(deferred().promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "background tokens",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxTokens: 100,
		});

		const a1 = assistant("test", "model", hostUsage(0.01, 60));
		mocks.entries.push({ type: "message", message: a1 });
		mocks.session.messages = [a1];
		emit({ type: "message_end", message: a1 });
		expect(mocks.session.abort).not.toHaveBeenCalled();

		// usage entry with totalTokens absent: fallback input+output+cache sums 40.
		const usageEntry = {
			type: "usage",
			provider: "test",
			model: "model",
			usage: { input: 20, output: 15, cacheRead: 3, cacheWrite: 2, cost: { total: 0.01 } },
		};
		mocks.entries.push(usageEntry);
		emit({ type: "entry_appended", entry: usageEntry });
		// 60 + (20+15+3+2) = 100 exactly — not over.
		expect(mocks.session.abort).not.toHaveBeenCalled();

		const tr = toolResult(hostUsage(0.01, 1));
		mocks.entries.push({ type: "message", message: tr });
		mocks.session.messages = [...mocks.session.messages, tr];
		emit({ type: "message_end", message: tr });
		// 101 > 100
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		const snapshot = terminalRunEntries(sessionEntries)[0];
		expect(snapshot.errorCategory).toBe("budget_exceeded");
		expect(String(snapshot.errorMessage)).toContain("maxTokens");
		expect(String(snapshot.errorMessage)).toContain("101");
		expect(String(snapshot.errorMessage)).toContain("100");
		expect(agent.id).toBeTruthy();
	});
});

describe("F4 — compaction/raw-entry accounting", () => {
	it("counts pre-compaction raw message spend even when the projection dropped it", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		mocks.session.prompt.mockReturnValue(deferred().promise);

		const oldMsg = assistant("test", "model", hostUsage(0.03));
		const newMsg = assistant("test", "model", hostUsage(0.03));
		// Raw entries retain both messages; the projected session.messages dropped oldMsg.
		mocks.entries = [
			{ type: "message", message: oldMsg },
			{ type: "message", message: newMsg },
		];
		mocks.session.messages = [newMsg];

		await spawnBackgroundSession(pi as never, ctx, {
			task: "compaction accounting",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		// Projection-only would fold 0.03 (< 0.05); raw entries fold 0.06 (> 0.05).
		emit({ type: "message_end", message: newMsg });
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		const snapshot = terminalRunEntries(sessionEntries)[0];
		expect(snapshot.errorCategory).toBe("budget_exceeded");
		expect(snapshot.cost).toBeCloseTo(0.06, 10);
	});
});

describe("F6 — background participates in session-cap breach", () => {
	it("a session-cap broadcast aborts the background run with budget_exceeded", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		state.config.sessionCostLimit = 1;
		mocks.session.prompt.mockReturnValue(deferred().promise);

		await spawnBackgroundSession(pi as never, ctx, {
			task: "background sibling",
			budgetState: state,
			effectiveSessionLimit: 1,
		});
		state.broadcastBudgetBreach({ kind: "session_cost", observed: 1.2, limit: 1 });
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		const snapshot = terminalRunEntries(sessionEntries)[0];
		expect(snapshot.errorCategory).toBe("budget_exceeded");
		expect(String(snapshot.errorMessage)).toContain("session cost");
	});
});

describe("F9 — never-settling snapshot/settle amendment contributes once", () => {
	it("snapshot counts once if the session never settles; a settle amendment replaces the snapshot cost", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "single representation",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		const msg = assistant("test", "model", hostUsage(0.06));
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		// Live cleared after snapshot; shared total counts the snapshot once.
		expect(state.getLiveBudget(agent.id)).toBeUndefined();
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.06, 10);

		const later = assistant("test", "model", hostUsage(0.02), "aborted");
		mocks.entries.push({ type: "message", message: later });
		mocks.session.messages = [msg, later];
		prompt.resolve();
		await tick();
		// Amendment replaces (0.08), never adds snapshot+amendment (0.14).
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.08, 10);
	});
});

describe("F11 — persistence-failure containment", () => {
	it("still calls session.abort exactly once; sync abort throw contained; live entry frozen when snapshot write fails", async () => {
		const { pi } = makePi();
		const sessionEntries: SessionEntry[] = [];
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		mocks.session.prompt.mockReturnValue(deferred().promise);
		// Fail the terminal budget snapshot write (but not the spawn/acceptance entries).
		pi.appendEntry.mockImplementation((type: string, data: Record<string, unknown>) => {
			if (type === "brl-subagent-run" && data.status === "failed" && data.errorCategory === "budget_exceeded") {
				throw new Error("disk write failed");
			}
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		});
		mocks.session.abort.mockImplementation(() => {
			throw new Error("abort sync throw");
		});

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "persistence failure",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		const msg = assistant("test", "model", hostUsage(0.06));
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		expect(() => emit({ type: "message_end", message: msg })).not.toThrow();
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		const frozen = state.getLiveBudget(agent.id);
		expect(frozen).toBeDefined();
		expect(frozen?.frozen).toBe(true);
		expect(frozen?.cost).toBeCloseTo(0.06, 10);
		expect(terminalRunEntries(sessionEntries)).toHaveLength(0);
		// A frozen live entry keeps the breach fail-closed in the shared check.
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.06, 10);
	});

	it("contains a rejected abort promise and keeps the successful snapshot", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		mocks.session.prompt.mockReturnValue(deferred().promise);
		mocks.session.abort.mockReturnValue(Promise.reject(new Error("abort rejected")));

		await spawnBackgroundSession(pi as never, ctx, {
			task: "rejected abort",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxTokens: 10,
		});
		const msg = assistant("test", "model", hostUsage(0.01, 20));
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });
		await tick();
		expect(mocks.session.abort).toHaveBeenCalledTimes(1);
		const snapshot = terminalRunEntries(sessionEntries)[0];
		expect(snapshot.errorCategory).toBe("budget_exceeded");
	});

	it("records usage before emitting subagent:stopped on a budget breach", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		mocks.session.prompt.mockReturnValue(deferred().promise);
		const observed: Array<number | undefined> = [];
		const listener = (event: SubagentEvent) => {
			observed.push(getAgent(event.agentId)?.result?.usage?.cost);
		};
		eventBus.on("subagent:stopped", listener);
		try {
			await spawnBackgroundSession(pi as never, ctx, {
				task: "stale usage order",
				budgetState: state,
				effectiveSessionLimit: 0,
				maxRunCostUsd: 0.05,
			});
			const msg = assistant("test", "model", hostUsage(0.06));
			mocks.entries.push({ type: "message", message: msg });
			mocks.session.messages = [msg];
			emit({ type: "message_end", message: msg });
			expect(observed).toHaveLength(1);
			expect(observed[0]).toBeCloseTo(0.06, 10);
		} finally {
			eventBus.off("subagent:stopped", listener);
		}
	});

	it("cleans liveBudget, abort callback and subscription when pre-start finalization throws", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		pi.appendEntry.mockImplementation((type: string, data: Record<string, unknown>) => {
			if (type === "brl-subagent-run" && data.status === "failed") {
				throw new Error("pre-start terminal write failed");
			}
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		});
		mocks.session.prompt.mockImplementation(() => {
			throw new Error("sync prompt failure");
		});

		await expect(
			spawnBackgroundSession(pi as never, ctx, {
				task: "prestart failure",
				budgetState: state,
				effectiveSessionLimit: 0,
			}),
		).rejects.toThrow();
		expect(state.liveBudget.size).toBe(0);
		expect(mocks.listeners).toHaveLength(0);
		mocks.session.abort.mockClear();
		state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
		expect(mocks.session.abort).not.toHaveBeenCalled();
	});

	it("cleans liveBudget, abort callback and subscription when settleCancelledRetry finalization throws", async () => {
		const { armRetry, cancelArmedRetry } = await import("../retry-armed");
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		pi.appendEntry.mockImplementation((type: string, data: Record<string, unknown>) => {
			if (type === "brl-subagent-run" && data.status === "failed") {
				throw new Error("cancelled-retry terminal write failed");
			}
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		});
		const sourceId = "11111111-1111-4111-8111-111111111111";
		expect(armRetry({ parentId: sourceId, attempt: 2, armedAt: new Date().toISOString() })).toBe(true);
		expect(cancelArmedRetry(sourceId, 2)).toBe("cancelled");

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "cancelled retry",
			budgetState: state,
			effectiveSessionLimit: 0,
			resumeOf: sourceId,
			attempt: 2,
			retryCause: "transport",
		});
		expect(agent.status).toBe("stopped");
		expect(state.liveBudget.size).toBe(0);
		expect(mocks.listeners).toHaveLength(0);
		mocks.session.abort.mockClear();
		state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
		expect(mocks.session.abort).not.toHaveBeenCalled();
	});

	it("keeps liveBudget and subscription fail-closed after a deadline snapshot and reflects post-deadline spend once", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "deadline snapshot",
			budgetState: state,
			effectiveSessionLimit: 0,
			timeout: 40,
		});
		// Give the deadline snapshot a non-zero persisted cost so post-deadline
		// accounting can prove the snapshot and live entry never both count.
		const record = getAgent(agent.id);
		expect(record).not.toBeNull();
		record!.result = {
			messages: [],
			exitCode: 0,
			stderr: "",
			usage: {
				input: 50,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0.02,
				contextTokens: 100,
				turns: 1,
			},
		} as never;
		const timeoutSnap = await waitFor(() =>
			terminalRunEntries(sessionEntries).find((r) => r.errorCategory === "timeout"),
		);
		expect(timeoutSnap.cost).toBeCloseTo(0.02, 10);
		expect(state.getLiveBudget(agent.id)).toBeDefined();
		expect(mocks.listeners).toHaveLength(1);
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.02, 10);

		// Post-deadline spend updates the retained live entry and the shared total,
		// replacing (never adding to) the deadline snapshot's persisted cost.
		const msg = assistant("test", "model", hostUsage(0.04));
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });
		expect(state.getLiveBudget(agent.id)?.cost).toBeCloseTo(0.04, 10);
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.04, 10);

		const later = assistant("test", "model", hostUsage(0.03));
		mocks.entries.push({ type: "message", message: later });
		mocks.session.messages = [msg, later];
		emit({ type: "message_end", message: later });
		expect(state.getLiveBudget(agent.id)?.cost).toBeCloseTo(0.07, 10);
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.07, 10);

		prompt.resolve();
		await waitFor(() => state.getLiveBudget(agent.id) === undefined);
		expect(mocks.listeners).toHaveLength(0);
		// The settle amendment carries the corrected final cost, still counted once.
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(0.07, 10);
	});

	it("preserves budget_exceeded through markTerminalBestEffort when a settle step throws", async () => {
		const { pi, sessionEntries } = makePi();
		const ctx = makeCtx(sessionEntries);
		const state = new SessionState();
		const prompt = deferred();
		mocks.session.prompt.mockReturnValue(prompt.promise);
		let failBudgetSnapshot = true;
		let throwNextTerminalWrite = false;
		pi.appendEntry.mockImplementation((type: string, data: Record<string, unknown>) => {
			if (type === "brl-subagent-run") {
				if (failBudgetSnapshot && data.status === "failed" && data.errorCategory === "budget_exceeded") {
					failBudgetSnapshot = false;
					throw new Error("budget snapshot write failed");
				}
				if (throwNextTerminalWrite) {
					throwNextTerminalWrite = false;
					throw new Error("settle handler write failed");
				}
			}
			sessionEntries.push({ type: "custom", customType: type, data: { ...data } });
		});

		const agent = await spawnBackgroundSession(pi as never, ctx, {
			task: "best effort budget category",
			budgetState: state,
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		const msg = assistant("test", "model", hostUsage(0.06));
		mocks.entries.push({ type: "message", message: msg });
		mocks.session.messages = [msg];
		emit({ type: "message_end", message: msg });
		expect(state.getLiveBudget(agent.id)?.frozen).toBe(true);

		throwNextTerminalWrite = true;
		prompt.resolve();
		await tick();
		await tick();
		const finals = terminalRunEntries(sessionEntries);
		expect(finals.length).toBeGreaterThan(0);
		const last = finals[finals.length - 1] as { errorCategory?: string; originalParams?: Record<string, unknown> };
		expect(last.errorCategory).toBe("budget_exceeded");
		expect(last.originalParams?.errorCategory).toBe("budget_exceeded");
	});
});
