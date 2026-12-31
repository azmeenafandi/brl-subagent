/**
 * Issue #737 — live budget circuit breaker: foreground/state/validation/fidelity.
 *
 * Behavioral tests driving the real runSubagent / state / gate / preset seams
 * with a controllable fake child process (no live model or provider).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SessionState } from "../state";
import { runSubagent, usageTotalsFrom } from "../runner";
import {
	checkRunBudget,
	formatBudgetBreach,
	mergeUsageGroups,
	parseCapsFrontmatter,
	sumUsageGroups,
	validateBudgetCaps,
	usageGroupsFromSession,
	usageTotalsFrom as budgetUsageTotalsFrom,
} from "../budget";
import { gateSessionCost, invalidBudgetCapsRejection, validateUnitPrePass } from "../prelude";
import { loadBuiltinPresets, validatePreset } from "../presets";
import { runModePrologue } from "../mode-prologue";
import { cleanupSessionState } from "../index";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeRunRecord, resolveRetryParams } from "../history";
import { isAbortedRun, isSubagentError, type SubagentResult, type SubagentRun } from "../types";
import { computeSLAMetrics } from "../metrics";
import { snapshotOriginalParams } from "../params";
import { finalizeUnitRun } from "../unit-run";
import { isTransportFailure, isTransportRetryable } from "../transport-retry";
import type { Logger } from "../logging";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

const log: Logger = {
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
};

interface RunEntry {
	type: string;
	customType: string;
	data: SubagentRun;
}
let entries: RunEntry[] = [];

function ctxWith(entriesRef: RunEntry[] = entries): ExtensionContext {
	return {
		cwd: "/tmp",
		sessionManager: {
			getEntries: () => entriesRef,
		},
	} as unknown as ExtensionContext;
}

function makeRun(id: string, cost: number, status: "done" | "failed" | "running" = "done"): SubagentRun {
	return {
		id,
		task: `task-${id}`,
		status,
		model: "test/model",
		thinkingLevel: "medium",
		startedAt: new Date().toISOString(),
		cost,
	};
}

function signalProc() {
	const closeCbs: Array<(code: number | null, signal: string | null) => void> = [];
	const dataCbs: Array<(d: Buffer) => void> = [];
	let closed = false;
	const proc = {
		stdout: {
			on: vi.fn((event: string, cb: (d: Buffer) => void) => {
				if (event === "data") dataCbs.push(cb);
				return proc;
			}),
		},
		stderr: { on: vi.fn() },
		on: vi.fn((event: string, cb: (code?: number | null, signal?: string | null) => void) => {
			if (event === "close") closeCbs.push(cb as (code: number | null, signal: string | null) => void);
			return proc;
		}),
		kill: vi.fn((sig: string) => {
			if (!closed) {
				closed = true;
				for (const cb of closeCbs) cb(null, sig);
			}
		}),
		emitStdout(line: string) {
			for (const cb of dataCbs) cb(Buffer.from(line));
		},
		emitClose(code: number | null, signal: string | null = null) {
			if (closed) return;
			closed = true;
			for (const cb of closeCbs) cb(code, signal);
		},
	};
	return proc;
}

function assistantEnd(usage: Record<string, unknown>, stopReason = "stop"): string {
	return JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			provider: "test",
			model: "model",
			content: [{ type: "text", text: "working" }],
			stopReason,
			usage,
		},
	}) + "\n";
}

function toolResultEnd(usage: Record<string, unknown>): string {
	return JSON.stringify({
		type: "message_end",
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [],
			isError: false,
			usage,
		},
	}) + "\n";
}

function hostUsage(total: number, tokens = 100): Record<string, unknown> {
	return {
		input: Math.floor(tokens / 2),
		output: tokens - Math.floor(tokens / 2),
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
	};
}

async function runFg(
	state: SessionState,
	ctx: ExtensionContext,
	runId: string,
	budget?: {
		effectiveSessionLimit: number;
		maxRunCostUsd?: number;
		maxTokens?: number;
	},
	extra?: {
		signal?: AbortSignal;
		timeout?: number;
		onUpdate?: (partial: unknown) => void;
	},
): Promise<{ proc: ReturnType<typeof signalProc>; promise: Promise<SubagentResult> }> {
	const proc = signalProc();
	mocks.spawn.mockReturnValue(proc as never);
	const promise = runSubagent(
		"/tmp",
		"",
		{ provider: "test", id: "model" },
		"medium",
		"task",
		extra?.signal,
		extra?.onUpdate as never,
		undefined,
		extra?.timeout,
		() => "final",
		log,
		undefined,
		undefined,
		undefined,
		undefined,
		runId,
		undefined,
		undefined,
		budget ? { state, ctx, ...budget } : undefined,
	);
	return { proc, promise };
}

beforeEach(() => {
	mocks.spawn.mockReset();
	entries = [];
});

afterEach(() => {
	vi.clearAllMocks();
});

describe("F1 — foreground per-run USD breach", () => {
	it("aborts immediately after the crossing message_end and settles budget_exceeded with accurate cost", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const { proc, promise } = await runFg(state, ctx, "run-usd", {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.1,
		});
		proc.emitStdout(assistantEnd(hostUsage(0.04)));
		expect(proc.kill).not.toHaveBeenCalled();
		proc.emitStdout(assistantEnd(hostUsage(0.07)));
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

		const result = await promise;
		expect(result.errorCategory).toBe("budget_exceeded");
		expect(result.errorMessage).toContain("maxRunCostUsd");
		expect(result.errorMessage).toContain("0.1100");
		expect(result.errorMessage).toContain("0.1000");
		expect(result.usage.cost).toBeCloseTo(0.11, 10);
		expect(isSubagentError(result)).toBe(true);
		expect(isAbortedRun({ stopReason: result.stopReason, errorCategory: result.errorCategory })).toBe(false);
		// Settled record derives cost from the unified fold.
		const run = makeRun("run-usd", 0);
		finalizeRunRecord(run, result, "final", Date.now());
		expect(run.status).toBe("failed");
		expect(run.cost).toBeCloseTo(0.11, 10);
		expect(run.stopReason).not.toBe("aborted");
	});
});

describe("F2 — foreground per-run cumulative token breach", () => {
	it("trips on cumulative totalTokens across turns even when each turn is below the cap", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const { proc, promise } = await runFg(state, ctx, "run-tokens", {
			effectiveSessionLimit: 0,
			maxTokens: 100,
		});
		proc.emitStdout(assistantEnd(hostUsage(0.01, 60)));
		expect(proc.kill).not.toHaveBeenCalled();
		proc.emitStdout(assistantEnd(hostUsage(0.01, 60)));
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

		const result = await promise;
		expect(result.errorCategory).toBe("budget_exceeded");
		expect(result.errorMessage).toContain("maxTokens");
		expect(result.errorMessage).toContain("120");
		expect(result.errorMessage).toContain("100");
	});
});

describe("F3 — toolResult message_end breach", () => {
	it("trips immediately on a usage-bearing toolResult message_end with no subsequent assistant turn", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const { proc, promise } = await runFg(state, ctx, "run-tool", {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.08,
		});
		proc.emitStdout(assistantEnd(hostUsage(0.04)));
		expect(proc.kill).not.toHaveBeenCalled();
		proc.emitStdout(toolResultEnd(hostUsage(0.05)));
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

		const result = await promise;
		expect(result.errorCategory).toBe("budget_exceeded");
		expect(result.usage.cost).toBeCloseTo(0.09, 10);
	});

	it("checks on tool_result_end as well", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const { proc, promise } = await runFg(state, ctx, "run-tool-end", {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 0.05,
		});
		proc.emitStdout(JSON.stringify({
			type: "tool_result_end",
			message: { role: "toolResult", toolName: "bash", content: [], usage: hostUsage(0.06) },
		}) + "\n");
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
		const result = await promise;
		expect(result.errorCategory).toBe("budget_exceeded");
	});
});

describe("F8/F6/F12 — per-run isolation, concurrent session cap, policy reconciliation", () => {
	it("per-run breach aborts only the triggering run; sibling continues and settles normally", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const a = await runFg(state, ctx, "run-a", { effectiveSessionLimit: 0, maxRunCostUsd: 0.05 });
		const b = await runFg(state, ctx, "run-b", { effectiveSessionLimit: 0 });

		a.proc.emitStdout(assistantEnd(hostUsage(0.06)));
		expect(a.proc.kill).toHaveBeenCalledWith("SIGTERM");
		expect(b.proc.kill).not.toHaveBeenCalled();

		b.proc.emitStdout(assistantEnd(hostUsage(0.02)));
		expect(b.proc.kill).not.toHaveBeenCalled();
		b.proc.emitClose(0, null);
		const bResult = await b.promise;
		a.proc.emitClose(1, null);
		const aResult = await a.promise;
		expect(aResult.errorCategory).toBe("budget_exceeded");
		expect(bResult.errorCategory).not.toBe("budget_exceeded");
		expect(bResult.exitCode).toBe(0);
	});

	it("two in-flight runs crossing the session cap abort BOTH with budget_exceeded and reject new spawns", async () => {
		const state = new SessionState();
		state.config.sessionCostLimit = 1;
		const ctx = ctxWith();
		const a = await runFg(state, ctx, "sess-a", { effectiveSessionLimit: 1 });
		const b = await runFg(state, ctx, "sess-b", { effectiveSessionLimit: 1 });

		a.proc.emitStdout(assistantEnd(hostUsage(0.6)));
		expect(a.proc.kill).not.toHaveBeenCalled();
		expect(b.proc.kill).not.toHaveBeenCalled();

		b.proc.emitStdout(assistantEnd(hostUsage(0.6)));
		expect(a.proc.kill).toHaveBeenCalledWith("SIGTERM");
		expect(b.proc.kill).toHaveBeenCalledWith("SIGTERM");

		const rejection = gateSessionCost({ state, ctx, log, units: 1, label: "Test" });
		expect(rejection?.isError).toBe(true);
		expect(rejection?.content[0].text).toContain("session cost limit reached");

		a.proc.emitClose(1, null);
		b.proc.emitClose(1, null);
		const [aRes, bRes] = await Promise.all([a.promise, b.promise]);
		expect(aRes.errorCategory).toBe("budget_exceeded");
		expect(bRes.errorCategory).toBe("budget_exceeded");
		expect(aRes.errorMessage).toContain("session cost");
		expect(bRes.errorMessage).toContain("session cost");
	});

	it("reconciles the tightest active effective limit even when the looser-policy run emits the crossing event", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const tight = await runFg(state, ctx, "tight", { effectiveSessionLimit: 1 });
		const loose = await runFg(state, ctx, "loose", { effectiveSessionLimit: 10 });

		tight.proc.emitStdout(assistantEnd(hostUsage(0.4)));
		expect(loose.proc.kill).not.toHaveBeenCalled();
		// Emitted by the LOOSER ($10) run, but the reconciled limit is the $1 active run.
		loose.proc.emitStdout(assistantEnd(hostUsage(0.7)));
		expect(loose.proc.kill).toHaveBeenCalledWith("SIGTERM");
		expect(tight.proc.kill).toHaveBeenCalledWith("SIGTERM");
		tight.proc.emitClose(1, null);
		loose.proc.emitClose(1, null);
		const [tRes, lRes] = await Promise.all([tight.promise, loose.promise]);
		expect(tRes.errorCategory).toBe("budget_exceeded");
		expect(lRes.errorCategory).toBe("budget_exceeded");

		// Once the tighter run drops out, the reconciled limit relaxes to the remaining $10.
		state.clearLiveBudget("tight");
		const relaxed = state.updateLiveBudget("loose", 1.5, 0, { effectiveSessionLimit: 10 });
		expect(relaxed.cost).toBe(1.5);
		expect(state.checkSessionBudget({ ctx, effectiveSessionLimit: 10 })).toBeUndefined();
	});

	it("seeds liveBudget at foreground spawn before turn 1 so policy reconciliation sees its ceiling", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const tight = await runFg(state, ctx, "seed-tight", { effectiveSessionLimit: 1 });
		expect(state.getLiveBudget("seed-tight")).toMatchObject({
			cost: 0,
			tokens: 0,
			effectiveSessionLimit: 1,
		});
		const loose = await runFg(state, ctx, "seed-loose", { effectiveSessionLimit: 10 });
		expect(state.getLiveBudget("seed-loose")).toMatchObject({
			cost: 0,
			tokens: 0,
			effectiveSessionLimit: 10,
		});

		// The looser run emits above the tighter run's $1 ceiling while the tighter
		// run has emitted no usage at all yet.
		loose.proc.emitStdout(assistantEnd(hostUsage(1.1)));
		expect(loose.proc.kill).toHaveBeenCalledWith("SIGTERM");
		expect(tight.proc.kill).toHaveBeenCalledWith("SIGTERM");
		tight.proc.emitClose(1, null);
		loose.proc.emitClose(1, null);
		const [tRes, lRes] = await Promise.all([tight.promise, loose.promise]);
		expect(tRes.errorCategory).toBe("budget_exceeded");
		expect(lRes.errorCategory).toBe("budget_exceeded");
		expect(lRes.errorMessage).toContain("session cost");
	});
});

describe("F7/F15 — uncapped settled accounting and latch lifecycle", () => {
	it("counts history-pruned settled runs against the session cap (uncapped settled accounting)", () => {
		const state = new SessionState();
		state.config.maxHistoryEntries = 2;
		state.config.sessionCostLimit = 2.5;
		const ctx = ctxWith([
			{ type: "custom", customType: "brl-subagent-run", data: makeRun("r1", 1) },
			{ type: "custom", customType: "brl-subagent-run", data: makeRun("r2", 1) },
			{ type: "custom", customType: "brl-subagent-run", data: makeRun("r3", 1) },
		]);
		// Capped display read sees only $2; uncapped accounting sees $3.
		expect(state.getSessionTotalCost(ctx)).toBeCloseTo(2, 10);
		expect(state.getSharedSessionCost(ctx)).toBeCloseTo(3, 10);
		const rejected = gateSessionCost({ state, ctx, log, units: 1, label: "Test" });
		expect(rejected?.isError).toBe(true);
		expect(rejected?.content[0].text).toContain("session cost limit reached");
	});

	it("while a breach holds new spawns reject; raising the limit above settled spend recovers; reset/cleanup clears live state", () => {
		const state = new SessionState();
		state.config.sessionCostLimit = 1;
		const ctx = ctxWith([
			{ type: "custom", customType: "brl-subagent-run", data: makeRun("settled", 0.9) },
		]);
		const cb = vi.fn();
		state.registerBudgetAbort("live-1", cb);
		state.updateLiveBudget("live-1", 0.2, 0, { effectiveSessionLimit: 1 });
		// Shared settled + live = 1.1 > 1; new spawn estimate also rejects.
		expect(state.checkSessionBudget({ ctx, effectiveSessionLimit: 1 })).toMatchObject({
			kind: "session_cost",
		});
		expect(gateSessionCost({ state, ctx, log, units: 1, label: "Test" })?.isError).toBe(true);

		// Settle the live run (persisted wins) and raise the limit above settled spend.
		state.clearLiveBudget("live-1");
		state.config.sessionCostLimit = 2;
		expect(state.checkSessionBudget({ ctx, effectiveSessionLimit: 2 })).toBeUndefined();
		expect(gateSessionCost({ state, ctx, log, units: 1, label: "Test" })).toBeUndefined();

		// Reset clears map + registry.
		state.updateLiveBudget("live-2", 0.1, 0, { effectiveSessionLimit: 2 });
		state.registerBudgetAbort("live-2", cb);
		state.reset();
		expect(state.liveBudget.size).toBe(0);
		expect(state.checkSessionBudget({ ctx, effectiveSessionLimit: 2 })).toBeUndefined();

		// Session cleanup clears both too: a stale registry callback must not fire.
		const cleanupCb = vi.fn();
		state.updateLiveBudget("live-3", 0.1, 0, { effectiveSessionLimit: 2 });
		state.registerBudgetAbort("live-3", cleanupCb);
		cleanupSessionState(state);
		expect(state.liveBudget.size).toBe(0);
		state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
		expect(cleanupCb).not.toHaveBeenCalled();
	});

	it("broadcasts a session breach to every registered callback and isolates a per-run check", () => {
		const state = new SessionState();
		const a = vi.fn();
		const b = vi.fn();
		const c = vi.fn();
		state.registerBudgetAbort("a", a);
		state.registerBudgetAbort("b", b);
		state.registerBudgetAbort("c", c);
		// Idempotent registration replaces the callback for the same run id.
		const a2 = vi.fn();
		state.registerBudgetAbort("a", a2);
		state.broadcastBudgetBreach({ kind: "session_cost", observed: 2, limit: 1 });
		expect(a).not.toHaveBeenCalled();
		expect(a2).toHaveBeenCalledTimes(1);
		expect(b).toHaveBeenCalledTimes(1);
		expect(c).toHaveBeenCalledTimes(1);

		// Per-run check is local: checkRunBudget alone has no broadcast.
		const entry = state.updateLiveBudget("only", 0.5, 10, {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 1,
			maxTokens: 100,
		});
		expect(checkRunBudget("only", entry)).toBeUndefined();
		entry.cost = 2;
		expect(checkRunBudget("only", entry)).toMatchObject({ kind: "run_cost", runId: "only" });
	});
});

describe("F9 — settlement continuity and single contribution", () => {
	it("live entry counts during the run; terminal persisted record takes over and clear keeps one contribution", () => {
		const state = new SessionState();
		const liveCtx = ctxWith();
		state.updateLiveBudget("run-x", 0.05, 10, { effectiveSessionLimit: 0 });
		expect(state.getSharedSessionCost(liveCtx)).toBeCloseTo(0.05);
		// Add persisted terminal record for the SAME id (settlement) while live still exists.
		const settledCtx = ctxWith([
			{ type: "custom", customType: "brl-subagent-run", data: makeRun("run-x", 0.05) },
		]);
		// One representation: persisted wins, live for the same id is ignored.
		expect(state.getSharedSessionCost(settledCtx)).toBeCloseTo(0.05);
		state.clearLiveBudget("run-x");
		expect(state.getSharedSessionCost(settledCtx)).toBeCloseTo(0.05);
	});

	it("foreground settled cost includes toolResult/entry/compaction spend via the unified fold", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const { proc, promise } = await runFg(state, ctx, "run-fold", { effectiveSessionLimit: 0 });
		proc.emitStdout(assistantEnd(hostUsage(0.02), "toolUse"));
		proc.emitStdout(toolResultEnd(hostUsage(0.03)));
		proc.emitStdout(JSON.stringify({
			type: "entry_appended",
			entry: { type: "usage", provider: "test", model: "model", usage: hostUsage(0.01) },
		}) + "\n");
		proc.emitStdout(JSON.stringify({
			type: "entry_appended",
			entry: { type: "compaction", usage: hostUsage(0.02) },
		}) + "\n");
		proc.emitClose(0, null);
		const result = await promise;
		expect(result.usage.cost).toBeCloseTo(0.08, 10);
		const run = makeRun("run-fold", 0);
		finalizeRunRecord(run, result, "final", Date.now());
		expect(run.cost).toBeCloseTo(0.08, 10);

		// The settled footer groups forwarded through finalizeUnitRun include the
		// raw-entry sources too (usage/compaction), agreeing with run.cost.
		const footerGroups: Array<{ usage: { cost: { total: number }; input: number; output: number; totalTokens: number } }> = [];
		const pi = {
			appendEntry: vi.fn(),
			appendUsage: vi.fn((entry: (typeof footerGroups)[number]) => footerGroups.push(entry)),
		};
		const unitRun = makeRun("run-fold-settled", 0, "running");
		finalizeUnitRun(state, pi as never, ctx, unitRun, result, log);
		expect(unitRun.cost).toBeCloseTo(0.08, 10);
		expect(footerGroups.reduce((sum, g) => sum + g.usage.cost.total, 0)).toBeCloseTo(0.08, 10);
	});

	it("unified fold counts raw message entries after compaction without double-counting projected messages", () => {
		const oldMsg = { role: "assistant", provider: "p", model: "m", usage: hostUsage(0.03) };
		const newMsg = { role: "assistant", provider: "p", model: "m", usage: hostUsage(0.04) };
		const entries = [
			{ type: "message", message: oldMsg },
			{ type: "message", message: newMsg },
		];
		// Projection dropped the old message; raw entries retain it.
		const totals = budgetUsageTotalsFrom([newMsg], entries, "p/m");
		expect(totals.cost).toBeCloseTo(0.07, 10);
		// Fallback to projection only when no raw message entries exist.
		expect(budgetUsageTotalsFrom([oldMsg, newMsg], [], "p/m").cost).toBeCloseTo(0.07, 10);
		// The runner re-export is the same implementation.
		expect(usageTotalsFrom([newMsg], entries, "p/m").cost).toBeCloseTo(0.07, 10);
	});

	it("folds raw message entries plus unmatched live messages, deduping by identity and turn identity", () => {
		const raw = { role: "assistant", provider: "p", model: "m", timestamp: 100, usage: hostUsage(0.03) };
		const clone = { ...raw, content: [{ type: "text", text: "edited" }] };
		const live = { role: "assistant", provider: "p", model: "m", timestamp: 200, usage: hostUsage(0.05) };
		const entries = [{ type: "message", message: raw }];

		// A projected clone of the raw turn (turn identity) is not double-counted,
		// while the live message_end turn with no raw entry yet IS counted.
		const totals = budgetUsageTotalsFrom([clone, live], entries, "p/m");
		expect(totals.cost).toBeCloseTo(0.08, 10);
		expect(totals.turns).toBe(2);

		// Same-object identity dedupe.
		expect(budgetUsageTotalsFrom([raw, live], entries, "p/m").cost).toBeCloseTo(0.08, 10);
		// The footer groups agree with the unified fold.
		expect(sumUsageGroups(usageGroupsFromSession([clone, live], entries, "p/m")).cost).toBeCloseTo(0.08, 10);

		// Merge helper sums carried + current groups by provider/model.
		const merged = mergeUsageGroups(
			usageGroupsFromSession([raw], entries, "p/m"),
			usageGroupsFromSession([live], [], "p/m"),
		);
		expect(sumUsageGroups(merged).cost).toBeCloseTo(0.08, 10);
	});

	it("dedupe probes A/B/C: ref+clone, identity-less clone, and distinct same-timestamp turns", () => {
		const raw = { role: "assistant", provider: "p", model: "m", timestamp: 100, usage: hostUsage(0.03) };
		const entries = [{ type: "message", message: raw }];

		// Probe A: the same turn appears both as the raw reference and as a clone.
		const clone = { ...raw, content: [{ type: "text", text: "cloned" }] };
		expect(budgetUsageTotalsFrom([raw, clone], entries, "p/m").cost).toBeCloseTo(0.03, 10);
		expect(budgetUsageTotalsFrom([clone, clone], entries, "p/m").cost).toBeCloseTo(0.03, 10);

		// Probe B: an identity-less (timestamp-free) duplicate is not added again.
		const identitylessClone = { role: "assistant", provider: "p", model: "m", usage: hostUsage(0.03) };
		expect(budgetUsageTotalsFrom([identitylessClone], entries, "p/m").cost).toBeCloseTo(0.03, 10);
		const identitylessRaw = { role: "assistant", provider: "p", model: "m", usage: hostUsage(0.03) };
		const identitylessEntries = [{ type: "message", message: identitylessRaw }];
		expect(
			budgetUsageTotalsFrom([{ ...identitylessRaw }], identitylessEntries, "p/m").cost,
		).toBeCloseTo(0.03, 10);

		// Probe C: distinct turns sharing a timestamp remain distinct (.03 + .05 = .08).
		const sameTimestampDistinct = {
			role: "assistant",
			provider: "p",
			model: "m",
			timestamp: 100,
			usage: hostUsage(0.05),
		};
		expect(budgetUsageTotalsFrom([raw, sameTimestampDistinct], entries, "p/m").cost).toBeCloseTo(0.08, 10);
		const sameTimestampEntries = [
			{ type: "message", message: raw },
			{ type: "message", message: sameTimestampDistinct },
		];
		expect(
			budgetUsageTotalsFrom([{ ...raw }, { ...sameTimestampDistinct }], sameTimestampEntries, "p/m").cost,
		).toBeCloseTo(0.08, 10);
	});
});

describe("F10 — timeout-retry carryover (same run ID)", () => {
	it("carries attempt-1 spend into attempt 2 so cumulative spend trips the cap and settles both attempts", async () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const first = await runFg(state, ctx, "retry-run", {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 1,
		});
		first.proc.emitStdout(assistantEnd(hostUsage(0.7, 100)));
		first.proc.emitClose(0, null);
		const firstResult = await first.promise;
		expect(firstResult.errorCategory).not.toBe("budget_exceeded");
		// Live entry persists after attempt 1's return with full usage carry.
		expect(state.getLiveBudget("retry-run")?.cost).toBeCloseTo(0.7, 10);
		expect(state.getLiveBudget("retry-run")?.usage).toMatchObject({ input: 50, output: 50, turns: 1 });

		const second = await runFg(state, ctx, "retry-run", {
			effectiveSessionLimit: 0,
			maxRunCostUsd: 1,
		});
		second.proc.emitStdout(assistantEnd(hostUsage(0.7, 60)));
		expect(second.proc.kill).toHaveBeenCalledWith("SIGTERM");
		const secondResult = await second.promise;
		expect(secondResult.errorCategory).toBe("budget_exceeded");
		expect(secondResult.errorMessage).toContain("maxRunCostUsd");
		expect(secondResult.usage.cost).toBeCloseTo(1.4, 10);
		expect(secondResult.usage.input).toBe(80);
		expect(secondResult.usage.output).toBe(80);
		expect(secondResult.usage.turns).toBe(2);
		expect(sumUsageGroups(secondResult.usageGroups ?? [])).toMatchObject({ cost: 1.4, input: 80, output: 80, tokens: 160 });
		expect(state.getLiveBudget("retry-run")?.cost).toBeCloseTo(1.4, 10);

		// The terminal footer groups include both attempts and agree with run.cost.
		const footerGroups: Array<{ usage: { cost: { total: number } } }> = [];
		const pi = {
			appendEntry: vi.fn(),
			appendUsage: vi.fn((entry: (typeof footerGroups)[number]) => footerGroups.push(entry)),
		};
		const run = makeRun("retry-run", 0, "running");
		finalizeUnitRun(state, pi as never, ctx, run, secondResult, log);
		expect(run.cost).toBeCloseTo(1.4, 10);
		expect(footerGroups.reduce((sum, g) => sum + g.usage.cost.total, 0)).toBeCloseTo(1.4, 10);
	});
});

describe("F14 — validation fail-closed", () => {
	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"])(
		"rejects invalid maxRunCostUsd=%s naming the field",
		(value) => {
			const err = invalidBudgetCapsRejection({ maxRunCostUsd: value });
			expect(err?.isError).toBe(true);
			expect(err?.content[0].text).toContain("maxRunCostUsd");
			expect(validateBudgetCaps({ maxRunCostUsd: value })).toContain("maxRunCostUsd");
		},
	);

	it.each([0, -1, 1.5, Number.NaN, "10"])(
		"rejects invalid maxTokens=%s naming the field",
		(value) => {
			const err = invalidBudgetCapsRejection({ maxTokens: value });
			expect(err?.isError).toBe(true);
			expect(err?.content[0].text).toContain("maxTokens");
			expect(validateBudgetCaps({ maxTokens: value })).toContain("maxTokens");
		},
	);

	it("prefixed per-unit budget validation error carries the prefix exactly once", () => {
		const err = invalidBudgetCapsRejection({ maxRunCostUsd: 0 }, 'Task 1 ("foo")');
		expect(err?.isError).toBe(true);
		const text = err?.content[0].text ?? "";
		expect(text).toContain('Task 1 ("foo"): Invalid maxRunCostUsd');
		expect(text.match(/Task 1/g) ?? []).toHaveLength(1);
	});

	it("rejects invalid preset frontmatter caps at load-time validation", () => {
		expect(validatePreset({ name: "p", maxRunCostUsd: "0" }, "p.md").join(" ")).toContain("maxRunCostUsd");
		expect(validatePreset({ name: "p", maxRunCostUsd: "nope" }, "p.md").join(" ")).toContain("maxRunCostUsd");
		expect(validatePreset({ name: "p", maxTokens: "1.5" }, "p.md").join(" ")).toContain("maxTokens");
		expect(validatePreset({ name: "p", maxTokens: "-2" }, "p.md").join(" ")).toContain("maxTokens");
		expect(validatePreset({ name: "p", maxRunCostUsd: "1.25", maxTokens: "500" }, "p.md")).toEqual([]);
		expect(parseCapsFrontmatter("1.25", "usd")).toBe(1.25);
		expect(parseCapsFrontmatter("500", "tokens")).toBe(500);
	});

	it("rejects invalid per-unit caps in the real unit pre-pass", () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const outcome = validateUnitPrePass({
			units: [{ task: "unit", maxTokens: 0 }],
			merge: (u) => ({
				task: u.task,
				effectiveCwd: "/tmp",
				thinkingLevel: "off" as const,
				toolOptions: undefined,
				timeout: undefined,
				maxTokens: u.maxTokens,
			}),
			describe: () => ({ prefix: 'Task 1 ("unit")', logContext: {} }),
			label: "Parallel",
			gitMode: "none",
			ctx,
			log,
			declaredThinkingLevel: () => undefined,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.error.content[0].text).toContain("maxTokens");
		}
	});

	it("rejects invalid call-level caps in the real mode prologue before any spawn", () => {
		const state = new SessionState();
		const ctx = ctxWith();
		const outcome = runModePrologue({
			params: { task: "t", maxRunCostUsd: 0 },
			state,
			ctx,
			log,
			label: "Parallel",
			units: 1,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.error.content[0].text).toContain("maxRunCostUsd");
		}
	});

	it("a preset file with an invalid cap is refused at load (not silently ignored)", () => {
		const dir = mkdtempSync(join(tmpdir(), "brl-budget-preset-"));
		try {
			writeFileSync(
				join(dir, "bad.md"),
				["---", "name: bad-budget", "maxTokens: 1.5", "---", "body"].join("\n"),
			);
			writeFileSync(
				join(dir, "good.md"),
				["---", "name: good-budget", "maxRunCostUsd: 1.5", "maxTokens: 500", "---", "body"].join("\n"),
			);
			const loaded = loadBuiltinPresets(dir);
			expect(loaded.map((p) => p.name)).toEqual(["good-budget"]);
			expect(loaded[0].maxRunCostUsd).toBe(1.5);
			expect(loaded[0].maxTokens).toBe(500);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("F16 + retry rule — fidelity and no transport auto-retry", () => {
	it("originalParams records declared caps; an explicit manual retry restores them; omitted stays omitted", () => {
		const snap = snapshotOriginalParams({ task: "x" } as never);
		expect(snap).toEqual({});
		const withCaps = snapshotOriginalParams({
			systemPrompt: "s",
			maxRunCostUsd: 1.5,
			maxTokens: 2000,
			timeout: 10,
		} as never);
		expect(withCaps.maxRunCostUsd).toBe(1.5);
		expect(withCaps.maxTokens).toBe(2000);

		const run: SubagentRun = {
			...makeRun("retry-fidelity", 0, "failed"),
			originalParams: withCaps as SubagentRun["originalParams"],
		};
		const restored = resolveRetryParams({}, run);
		expect(restored.maxRunCostUsd).toBe(1.5);
		expect(restored.maxTokens).toBe(2000);
		const overridden = resolveRetryParams({ maxTokens: 500 }, run);
		expect(overridden.maxRunCostUsd).toBe(1.5);
		expect(overridden.maxTokens).toBe(500);
	});

	it("never auto-retries budget_exceeded even with a transport signature and attempt 1", () => {
		const run = {
			status: "failed" as const,
			errorCategory: "budget_exceeded" as const,
			errorMessage: "Connection error: budget exceeded maxRunCostUsd",
			attempt: 1,
			originalParams: { background: true, errorCategory: "budget_exceeded" as const },
		};
		expect(isTransportFailure(run)).toBe(false);
		expect(isTransportRetryable(run)).toBe(false);
	});

	it("SLA metrics count budget_exceeded as a failure and in the breakdown", () => {
		const run: SubagentRun = {
			...makeRun("budget-run", 0.2, "failed"),
			errorCategory: "budget_exceeded",
			stopReason: "error",
			originalParams: { errorCategory: "budget_exceeded" },
		};
		expect(isAbortedRun(run)).toBe(false);
		const metrics = computeSLAMetrics([run]);
		expect(metrics.failureRate).toBe(1);
		expect(metrics.errorCategoryBreakdown.budget_exceeded).toBe(1);
	});

	it("formatBudgetBreach names the cap, observed, and limit", () => {
		expect(formatBudgetBreach({ kind: "run_cost", observed: 1.4, limit: 1 })).toContain("maxRunCostUsd");
		expect(formatBudgetBreach({ kind: "run_tokens", observed: 120, limit: 100 })).toContain("maxTokens");
		expect(formatBudgetBreach({ kind: "session_cost", observed: 1.2, limit: 1 })).toContain("session cost");
	});
});
