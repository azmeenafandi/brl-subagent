/**
 * Direct unit tests for the completion-push builder helpers in
 * src/notify-completion.ts (issue #147): buildCompletionMessage, resolveDelivery,
 * markTerminalSeen and the completionNotify config default.
 *
 * These exercise the helpers in isolation — no pi SDK mock, no runner mock.
 * The thin sendCompletionNotification sender is intentionally NOT unit-tested
 * (it is a one-line pi.sendMessage delegate; covered by the live probe per the
 * issue's D6 test plan).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createSessionState } from "../state";
import type { Logger } from "../logging";
import type {
	BackgroundAgent,
	SubagentRun,
	CompletionNotifyMode,
} from "../types";
import { DEFAULT_COMPLETION_NOTIFY, CUSTOM_ENTRY_TYPES } from "../types";
import {
	buildCompletionMessage,
	formatBudgetLine,
	isTimeoutEvidence,
	resolveDelivery,
	markTerminalSeen,
	claimTerminalNotice,
	__resetTerminalClaims,
	normalizeCompletionStatus,
	resolveRunEntry,
	withWorktreeState,
	buildRepeatTransportAdvisory,
} from "../notify-completion";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeLog(): Logger {
	return {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	};
}

function makeAgent(overrides: Partial<BackgroundAgent> = {}): BackgroundAgent {
	return {
		id: "run-123",
		sessionId: "sess-1",
		type: "general-purpose",
		description: "review-the-docs",
		status: "completed",
		startedAt: 1_000,
		task: "review the docs",
		model: "provider/model",
		thinkingLevel: "medium",
		finalOutput: [
			"line01", "line02", "line03", "line04", "line05", "line06", "line07",
			"line08", "line09", "line10", "line11", "line12", "line13", "line14",
			"line15", "line16", "line17",
		].join("\n"),
		...overrides,
	};
}

function makeRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "run-123",
		task: "review the docs",
		description: "review-the-docs",
		label: "review-the-docs",
		status: "done",
		model: "provider/model",
		thinkingLevel: "medium",
		startedAt: "2026-01-01T00:00:00.000Z",
		durationMs: 42_000,
		cost: 0.02,
		tokensIn: 1_000,
		tokensOut: 500,
		...overrides,
	};
}

/**
 * The SPAWN-shaped production entry: created by createUnitRun / the background
 * spawn path (index.ts) BEFORE finalization. status "running", no
 * cost/tokens/duration, no originalParams.errorCategory yet.
 */
function makeSpawnRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "run-123",
		task: "review the docs",
		description: "review-the-docs",
		status: "running",
		model: "provider/model",
		thinkingLevel: "medium",
		startedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

/**
 * The FINALIZED-shaped production entry: stamped by finalizeRunRecord — status
 * done/failed, durationMs/cost/tokens filled, errorCategory on originalParams.
 * Shares id + startedAt with the spawn entry (the two-entry per-run shape).
 */
function makeFinalRun(status: "done" | "failed", overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "run-123",
		task: "review the docs",
		description: "review-the-docs",
		status,
		model: "provider/model",
		thinkingLevel: "medium",
		startedAt: "2026-01-01T00:00:00.000Z",
		durationMs: 42_000,
		cost: 0.02,
		tokensIn: 1_000,
		tokensOut: 500,
		errorMessage: "boom",
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// buildCompletionMessage
// ---------------------------------------------------------------------------

describe("buildCompletionMessage", () => {
	it("builds the summary line from description, id, status, duration, cost, category", () => {
		const agent = makeAgent({ status: "completed" });
		const run = makeRun({ durationMs: 42_000, cost: 0.02 });
		const msg = buildCompletionMessage(agent, run);

		expect(msg.customType).toBe("subagent-completion");
		expect(msg.display).toBe(true);
		expect(msg.content).toContain(
			'Background agent "review-the-docs" (run-123) — completed in 42.0s · $0.02 · category: success',
		);
	});

	it("appends the soft directive paragraph", () => {
		const msg = buildCompletionMessage(makeAgent({ status: "failed" }), makeRun());
		expect(msg.content).toContain("Process this completion silently");
		expect(msg.content).toContain("confirming the cause with the user");
	});

	it("truncates the output tail via truncateTail with the marker", () => {
		// 17 lines: last 15 kept, first 2 dropped, marker prepended.
		const msg = buildCompletionMessage(makeAgent(), makeRun());
		expect(msg.content).toContain("… (truncated)");
		expect(msg.content).toContain("line17");
		expect(msg.content).not.toContain("line01");
	});

	it("keeps a failure headline that was prepended to the stored output (issue #179)", () => {
		// The stored output carries the failure headline PREPENDED, followed by 20
		// lines of earlier-turn prose. `truncateTail` keeps the LAST 15 lines, so a
		// headline that were still part of the truncated body would be dropped —
		// which is exactly how a died run reported plausible-looking progress.
		const headline = 'Run ended with a provider error (stopReason "error")';
		const prose = Array.from(
			{ length: 20 },
			(_, i) => `line${String(i + 1).padStart(2, "0")}`,
		).join("\n");

		const agent = makeAgent({
			status: "failed",
			finalOutput: `${headline}\n${prose}`,
			error: headline,
		});
		const msg = buildCompletionMessage(agent, makeRun({ status: "failed", errorMessage: headline }));

		expect(msg.content).toContain(headline); // the reason survived
		expect(msg.content).toContain("line20"); // the tail kept the end
		expect(msg.content).not.toContain("line01"); // and still truncated the start
	});

	it("maps cost/tokens/duration/errorCategory from the run entry into details", () => {
		const agent = makeAgent({ status: "failed" });
		const run = makeRun({
			status: "failed",
			durationMs: 42_000,
			cost: 0.02,
			tokensIn: 1_000,
			tokensOut: 500,
			errorMessage: "boom",
			originalParams: { errorCategory: "timeout" },
		});
		const msg = buildCompletionMessage(agent, run);

		expect(msg.details).toEqual({
			id: "run-123",
			status: "failed",
			errorCategory: "timeout",
			errorMessage: "boom",
			costUsd: 0.02,
			tokensIn: 1_000,
			tokensOut: 500,
			durationMs: 42_000,
			label: "review-the-docs",
		});
	});

	it("classifies a completed run with category 'success' and no errorMessage", () => {
		const msg = buildCompletionMessage(
			makeAgent({ status: "completed" }),
			makeRun({ errorMessage: "stale" }),
		);
		expect(msg.details.errorCategory).toBe("success");
		expect(msg.details.errorMessage).toBeUndefined();
	});

	// Issue #179 (D2): the notification must NEVER default to success merely
	// because the agent record says "completed" — the finalized run entry is the
	// authoritative classified reason.
	it("does NOT default to success when the run entry records a mid-run failure", () => {
		const agent = makeAgent({ status: "completed" });
		const run = makeRun({
			status: "failed",
			stopReason: "error",
			errorCategory: "exit_error",
			errorMessage: "provider died",
		});
		const msg = buildCompletionMessage(agent, run);

		expect(msg.details.status).toBe("failed");
		expect(msg.details.errorCategory).toBe("exit_error");
		expect(msg.details.stopReason).toBe("error");
		expect(msg.content).toContain("\u2014 failed");
		expect(msg.content).not.toContain("category: success");
	});

	it("downgrades a completed agent whose run entry is failed even with no stopReason", () => {
		const agent = makeAgent({ status: "completed" });
		const run = makeRun({ status: "failed", originalParams: { errorCategory: "timeout" } });
		const msg = buildCompletionMessage(agent, run);

		expect(msg.details.status).toBe("failed");
		expect(msg.details.errorCategory).toBe("timeout");
	});

	it("carries stopReason and the additive categories from the finalized run entry", () => {
		const agent = makeAgent({ status: "failed" });
		const run = makeRun({ status: "failed", stopReason: "length", errorCategory: "truncated" });
		const msg = buildCompletionMessage(agent, run);

		expect(msg.details.status).toBe("failed");
		expect(msg.details.errorCategory).toBe("truncated");
		expect(msg.details.stopReason).toBe("length");
	});

	it("degrades gracefully when the run entry is absent (cost fields omitted, never throws)", () => {
		const agent = makeAgent({ status: "completed", finalOutput: "done" });
		const msg = buildCompletionMessage(agent, undefined);

		expect(msg.details.costUsd).toBeUndefined();
		expect(msg.details.tokensIn).toBeUndefined();
		expect(msg.details.tokensOut).toBeUndefined();
		expect(msg.details.durationMs).toBeUndefined();
		expect(msg.details.errorCategory).toBe("success");
		// Summary tail omits the cost/duration segments.
		expect(msg.content).toContain('Background agent "review-the-docs" (run-123) — completed');
		expect(msg.content).not.toContain("$0.02");
		expect(msg.content).not.toContain(" in 42");
	});

	// Honest stopped-run shape (review #1, #2): the run entry passed in is the
	// PRE-finalize spawn entry — status "running", no cost/tokens/duration, no
	// errorCategory. The agent status is still terminal (failed) because the
	// subscriber only fires on terminal events; the builder must omit every
	// unstamped field and never throw.
	it("degrades gracefully on the real spawn shape (status running, no cost/tokens/duration/category)", () => {
		const agent = makeAgent({ status: "failed" });
		const run = makeSpawnRun(); // status "running" — the honest stopped-run shape
		const msg = buildCompletionMessage(agent, run);

		expect(msg.customType).toBe("subagent-completion");
		expect(msg.details.status).toBe("failed");
		expect(msg.details.errorCategory).toBe("unknown");
		expect(msg.details.costUsd).toBeUndefined();
		expect(msg.details.tokensIn).toBeUndefined();
		expect(msg.details.tokensOut).toBeUndefined();
		expect(msg.details.durationMs).toBeUndefined();
		// Summary omits the cost/duration segments.
		expect(msg.content).toContain('Background agent "review-the-docs" (run-123) — failed');
		expect(msg.content).not.toContain("$0.02");
		expect(msg.content).not.toContain(" in 42");
	});

	it("reads cost/tokens/duration/errorCategory from the finalized-shape run entry", () => {
		const agent = makeAgent({ status: "failed" });
		const run = makeFinalRun("failed", { originalParams: { errorCategory: "timeout" } });
		const msg = buildCompletionMessage(agent, run);

		expect(msg.details.status).toBe("failed");
		expect(msg.details.errorCategory).toBe("timeout");
		expect(msg.details.costUsd).toBe(0.02);
		expect(msg.details.tokensIn).toBe(1_000);
		expect(msg.details.tokensOut).toBe(500);
		expect(msg.details.durationMs).toBe(42_000);
		expect(msg.content).toContain("$0.02");
	});
});

// ---------------------------------------------------------------------------
// resolveRunEntry — terminal-entry preference against the REAL entry order
// ---------------------------------------------------------------------------

describe("resolveRunEntry", () => {
	it("prefers the terminal entry when spawn+final share id+startedAt with spawn FIRST", () => {
		const spawn = makeSpawnRun();
		const final = makeFinalRun("failed", { originalParams: { errorCategory: "timeout" } });
		// The raw getEntries order (verified empirically): spawn appended first.
		const entries = [spawn, final];

		const resolved = resolveRunEntry(entries, "run-123");

		expect(resolved).toBe(final);
		expect(resolved?.status).toBe("failed");
		expect(resolved?.durationMs).toBe(42_000);
		expect(resolved?.originalParams?.errorCategory).toBe("timeout");
	});

	it("falls back to the lone spawn entry (pre-finalize stopped-run shape)", () => {
		const spawn = makeSpawnRun();
		const resolved = resolveRunEntry([spawn], "run-123");

		expect(resolved).toBe(spawn);
		expect(resolved?.status).toBe("running");
		expect(resolved?.cost).toBeUndefined();
	});

	it("returns undefined when no entry matches the id", () => {
		expect(resolveRunEntry([makeSpawnRun()], "missing")).toBeUndefined();
		expect(resolveRunEntry([], "missing")).toBeUndefined();
	});

	it("resolves only the right id among interleaved runs", () => {
		const aSpawn = makeSpawnRun({ id: "run-a" });
		const bSpawn = makeSpawnRun({ id: "run-b" });
		const bFinal = makeFinalRun("done", { id: "run-b" });
		const aFinal = makeFinalRun("failed", { id: "run-a", originalParams: { errorCategory: "timeout" } });
		const entries = [aSpawn, bSpawn, bFinal, aFinal];

		expect(resolveRunEntry(entries, "run-a")).toBe(aFinal);
		expect(resolveRunEntry(entries, "run-b")).toBe(bFinal);
	});
});

// ---------------------------------------------------------------------------
// normalizeCompletionStatus
// ---------------------------------------------------------------------------

describe("normalizeCompletionStatus", () => {
	it("maps terminal agent statuses through unchanged", () => {
		expect(normalizeCompletionStatus("completed")).toBe("completed");
		expect(normalizeCompletionStatus("failed")).toBe("failed");
		expect(normalizeCompletionStatus("stopped")).toBe("stopped");
	});

	it("maps a non-terminal status to 'completed' rather than throwing", () => {
		expect(normalizeCompletionStatus("running")).toBe("completed");
		expect(normalizeCompletionStatus("pending")).toBe("completed");
		expect(normalizeCompletionStatus("steered")).toBe("completed");
	});
});

// ---------------------------------------------------------------------------
// resolveDelivery — the D1 + D2 matrix
// ---------------------------------------------------------------------------

describe("resolveDelivery", () => {
	const matrix: Array<["completed" | "failed" | "stopped", CompletionNotifyMode, "steer" | "followUp" | "nextTurn", boolean]> = [
		// status       knob        deliverAs     triggerTurn
		["completed", "all", "followUp", true],
		["completed", "failed", "nextTurn", false],
		["completed", "off", "nextTurn", false],
		["failed", "all", "steer", true],
		["failed", "failed", "steer", true],
		["failed", "off", "nextTurn", false],
		["stopped", "all", "steer", true],
		["stopped", "failed", "steer", true],
		["stopped", "off", "nextTurn", false],
	];

	it.each(matrix)(
		"status %s with knob %s → deliverAs %s, triggerTurn %s",
		(status, knob, deliverAs, triggerTurn) => {
			const delivery = resolveDelivery(status, knob);
			expect(delivery.deliverAs).toBe(deliverAs);
			expect(delivery.triggerTurn).toBe(triggerTurn);
		},
	);
});

// ---------------------------------------------------------------------------
// markTerminalSeen — dedupe
// ---------------------------------------------------------------------------

describe("markTerminalSeen", () => {
	it("delivers on the first terminal event per id and dedupes repeats", () => {
		const seen = new Set<string>();
		expect(markTerminalSeen(seen, "run-1")).toBe(true);
		expect(markTerminalSeen(seen, "run-1")).toBe(false); // duplicate → skipped
		expect(markTerminalSeen(seen, "run-2")).toBe(true); // new id → delivered
	});

	it.each([0, 1])("keeps the claim just made when cap is %i", (cap) => {
		const seen = new Set<string>();
		expect(markTerminalSeen(seen, "run-1", cap)).toBe(true);
		expect(markTerminalSeen(seen, "run-1", cap)).toBe(false);
		expect(seen.size).toBe(1);
	});

	it("caps the set by evicting the oldest claim when it exceeds the default cap", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) seen.add(`id-${i}`);
		// Adding one more crosses the 200 cap → the oldest entry goes, still returns true.
		expect(markTerminalSeen(seen, "new-id")).toBe(true);
		expect(seen.size).toBe(200); // bounded at the cap — one eviction, not a wipe
		expect(seen.has("id-0")).toBe(false); // the oldest was the victim
		expect(seen.has("new-id")).toBe(true); // the claim just made survives (#440)
	});
});

// ---------------------------------------------------------------------------
// claimTerminalNotice — the shared (module-level) claim surface (#315)
// ---------------------------------------------------------------------------

describe("claimTerminalNotice", () => {
	afterEach(() => {
		__resetTerminalClaims();
	});

	it("claims the first terminal notice per id and rejects every repeat", () => {
		__resetTerminalClaims();
		expect(claimTerminalNotice("run-1")).toBe(true);
		expect(claimTerminalNotice("run-1")).toBe(false); // crash after wake → suppressed
		expect(claimTerminalNotice("run-2")).toBe(true);
	});

	it("shares one claim set across callers (wake and crash sites)", () => {
		__resetTerminalClaims();
		// The event-bus wake claims the id; a subsequent crash-notice claim for the
		// same id must lose, so exactly one terminal notice is ever delivered.
		const wake = claimTerminalNotice("run-shared");
		const crash = claimTerminalNotice("run-shared");
		expect(wake).toBe(true);
		expect(crash).toBe(false);
	});

	it("keeps the claim it just made when the overflow evicts", () => {
		__resetTerminalClaims();
		for (let i = 0; i < 200; i++) expect(claimTerminalNotice(`id-${i}`)).toBe(true);
		expect(claimTerminalNotice("id-overflow")).toBe(true);
		// #440: the overflowing claim is retained, so its immediate duplicate loses.
		expect(claimTerminalNotice("id-overflow")).toBe(false);
	});

	it("caps the shared set by evicting the oldest claim when it exceeds the default cap", () => {
		__resetTerminalClaims();
		for (let i = 0; i < 200; i++) expect(claimTerminalNotice(`id-${i}`)).toBe(true);
		// The 201st id crosses the cap → the OLDEST claim is evicted, still claims.
		expect(claimTerminalNotice("id-overflow")).toBe(true);
		// A recent claim survives the overflow (oldest-first, one eviction per call).
		expect(claimTerminalNotice("id-199")).toBe(false);
		// The oldest was evicted, so it claims again — eviction is real.
		expect(claimTerminalNotice("id-0")).toBe(true);
		// Re-claiming a forgotten id evicts exactly one more: the next oldest.
		expect(claimTerminalNotice("id-1")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Config default
// ---------------------------------------------------------------------------

describe("completionNotify config default", () => {
	it("defaults the knob to 'all'", () => {
		expect(DEFAULT_COMPLETION_NOTIFY).toBe("all");
		const state = createSessionState(makeLog());
		expect(state.config.completionNotify).toBe("all");
	});

	it("restores a persisted knob and falls back to 'all' on an invalid value", () => {
		const restoreCtx = (data: unknown): ExtensionContext =>
			({
				sessionManager: {
					getEntries: () => [
						{ type: "custom", customType: CUSTOM_ENTRY_TYPES.state, data },
					],
				},
			} as unknown as ExtensionContext);

		const s1 = createSessionState(makeLog());
		expect(s1.restoreFromSession(restoreCtx({ completionNotify: "failed" }))).toBe(true);
		expect(s1.config.completionNotify).toBe("failed");

		const s2 = createSessionState(makeLog());
		// An invalid value makes the whole state shape invalid → restore rejected.
		expect(s2.restoreFromSession(restoreCtx({ completionNotify: "bogus" }))).toBe(false);
		expect(s2.config.completionNotify).toBe("all");
	});
});

// ---------------------------------------------------------------------------
// Issue #423 — the budget line (wake) and its ONE timeout predicate
// ---------------------------------------------------------------------------

describe("isTimeoutEvidence (issue #423)", () => {
	it("fires on the classified category, on the run or on its snapshot", () => {
		expect(isTimeoutEvidence(makeAgent(), makeRun({ errorCategory: "timeout" }))).toBe(true);
		expect(
			isTimeoutEvidence(makeAgent(), makeRun({ originalParams: { errorCategory: "timeout" } })),
		).toBe(true);
	});

	it("fires on the agent's own `Timed out` stamp (the result path's only evidence)", () => {
		expect(isTimeoutEvidence(makeAgent({ error: "Timed out after 1800000ms" }))).toBe(true);
		expect(isTimeoutEvidence(makeAgent({ error: "Timed out (1800000ms deadline)" }))).toBe(true);
	});

	it("does not fire on an abort, an ordinary failure, or nothing at all", () => {
		expect(isTimeoutEvidence(makeAgent({ error: "Aborted by user" }))).toBe(false);
		expect(isTimeoutEvidence(makeAgent({ error: "provider died" }), makeRun({ errorCategory: "exit_error" }))).toBe(false);
		expect(isTimeoutEvidence(makeAgent(), makeRun())).toBe(false);
	});
});

describe("formatBudgetLine (issue #423)", () => {
	const budget = 30 * 60_000;

	/** A failed/stopped run 4m 12s into a 30m budget. */
	function agentAt(overrides: Partial<BackgroundAgent> = {}): BackgroundAgent {
		return makeAgent({
			status: "failed",
			startedAt: 1_000,
			completedAt: 253_000, // 252_000 ms = 4m 12s after start
			timeoutMs: budget,
			...overrides,
		});
	}

	it("states used and left, anchored on completedAt", () => {
		expect(formatBudgetLine(agentAt(), "failed", undefined)).toBe(
			"Budget: 30m — 4m 12s used, 25m 48s left",
		);
	});

	it("states exhaustion on timeout evidence", () => {
		const agent = agentAt({ status: "stopped", error: "Timed out after 1800000ms" });
		expect(formatBudgetLine(agent, "stopped", makeRun({ errorCategory: "timeout" }))).toBe(
			"Budget: 30m (exhausted)",
		);
		expect(formatBudgetLine(agent, "stopped", undefined)).toBe("Budget: 30m (exhausted)");
	});

	it("does NOT claim exhaustion for a user abort, even when the budget is nearly gone", () => {
		const agent = agentAt({ status: "stopped", error: "Aborted by user" });
		expect(formatBudgetLine(agent, "stopped", undefined)).toBe(
			"Budget: 30m — 4m 12s used, 25m 48s left",
		);
	});

	it("does not claim exhaustion for a run classified completed", () => {
		const agent = agentAt({ status: "completed", error: "Timed out after 1800000ms" });
		expect(formatBudgetLine(agent, "completed", undefined)).toBe(
			"Budget: 30m — 4m 12s used, 25m 48s left",
		);
	});

	it("falls back to `now` while the run is unsettled", () => {
		const agent = agentAt({ completedAt: undefined });
		expect(formatBudgetLine(agent, undefined, undefined, 253_000)).toBe(
			"Budget: 30m — 4m 12s used, 25m 48s left",
		);
	});

	it("clamps an overrun to 0 left instead of going negative", () => {
		const agent = agentAt({ completedAt: 1_000 + budget + 60_000 });
		expect(formatBudgetLine(agent, "failed", undefined)).toBe(
			"Budget: 30m — 31m used, 0s left",
		);
	});

	it("returns nothing when the record carries no budget (an old record)", () => {
		expect(formatBudgetLine(agentAt({ timeoutMs: undefined }), "failed", undefined)).toBeUndefined();
	});
});

describe("buildCompletionMessage — the budget part (issue #423)", () => {
	it("appends the budget as its own paragraph on a stopped timeout wake", () => {
		const agent = makeAgent({
			status: "stopped",
			startedAt: 1_000,
			completedAt: 253_000,
			timeoutMs: 30 * 60_000,
			error: "Timed out after 1800000ms",
			finalOutput: "partial work",
		});

		const msg = buildCompletionMessage(agent, makeRun({ status: "failed", errorCategory: "timeout" }));

		expect(msg.content).toContain("\n\nBudget: 30m (exhausted)\n\n");
		expect(msg.details.status).toBe("stopped");
	});

	it("appends used/left on a non-timeout failure", () => {
		const agent = makeAgent({
			status: "failed",
			startedAt: 1_000,
			completedAt: 253_000,
			timeoutMs: 30 * 60_000,
			error: "provider died",
		});

		const msg = buildCompletionMessage(agent, makeRun({ status: "failed", errorCategory: "exit_error" }));

		expect(msg.content).toContain("Budget: 30m — 4m 12s used, 25m 48s left");
		expect(msg.content).not.toContain("(exhausted)");
	});

	it("leaves a completed wake unchanged (no budget part)", () => {
		const agent = makeAgent({
			status: "completed",
			startedAt: 1_000,
			completedAt: 253_000,
			timeoutMs: 30 * 60_000,
		});

		const msg = buildCompletionMessage(agent, makeRun());

		expect(msg.content).not.toContain("Budget:");
	});

	it("leaves an old record's wake unchanged (no timeoutMs, no budget part)", () => {
		const agent = makeAgent({ status: "failed", startedAt: 1_000, completedAt: 253_000 });

		expect(buildCompletionMessage(agent, makeRun({ status: "failed" })).content).not.toContain("Budget:");
	});
});

// ---------------------------------------------------------------------------
// Issue #474: the worktree block in the wake
// ---------------------------------------------------------------------------

/** The directive a built message closes with (derived, never re-spelled here). */
function directiveOf(message: { content: string }): string {
	return message.content.slice(message.content.lastIndexOf("\n\n") + 2);
}

const BLOCK = [
	"Worktree state (git, at failure):",
	"  branch: fix/474-failure-worktree-state",
	"  dirty:  2 files (+41/−0)",
	"  staged: 0",
	"  — uncommitted work may be a partially applied edit or a mutant; inspect before reusing.",
].join("\n");

describe("withWorktreeState (issue #474)", () => {
	it("inserts the block BEFORE the closing directive, not after it", () => {
		const base = buildCompletionMessage(
			makeAgent({ status: "failed", error: "provider died" }),
			makeRun({ status: "failed", errorCategory: "exit_error" }),
		);
		const directive = directiveOf(base);
		expect(directive.startsWith("Process this completion silently")).toBe(true);

		const msg = withWorktreeState(base, BLOCK);

		// Mutant killed: appending after the directive would put the block past
		// the conductor's instruction — `endsWith` makes the position exact.
		expect(msg.content.endsWith(`${BLOCK}\n\n${directive}`)).toBe(true);
		expect(msg.content).toBe(`${base.content.slice(0, -(directive.length + 2))}\n\n${BLOCK}\n\n${directive}`);
		// Everything else is preserved verbatim, directive count included.
		expect(msg.content.split(directive)).toHaveLength(2);
		expect(msg.details).toEqual(base.details);
	});

	it("splits only at the FINAL directive — a tail that CARRIES it is not a split point", () => {
		// An agent's own tail can contain the WHOLE directive (it may have read it
		// from an earlier wake). Mutant killed: `indexOf` (the first occurrence)
		// inserts the block mid-tail, after which the content no longer ends with
		// the block + directive pair.
		const directive = directiveOf(
			buildCompletionMessage(makeAgent({ status: "failed", error: "provider died" }), makeRun({ status: "failed" })),
		);
		const base = buildCompletionMessage(
			makeAgent({ status: "failed", error: "provider died", finalOutput: `notes\n${directive}\n` }),
			makeRun({ status: "failed", errorCategory: "exit_error" }),
		);
		// The quoted copy is really in the wake body: two occurrences, one tail + one closing.
		expect(base.content.split(directive)).toHaveLength(3);

		const msg = withWorktreeState(base, BLOCK);

		expect(msg.content.endsWith(`${BLOCK}\n\n${directive}`)).toBe(true);
		expect(msg.content.split(directive)).toHaveLength(3);
		// The tail's copy survived ahead of the block, unchanged.
		expect(msg.content.indexOf(directive)).toBeLessThan(msg.content.indexOf(BLOCK));
	});

	it("returns the message untouched when there is no block", () => {
		const base = buildCompletionMessage(makeAgent({ status: "completed" }), makeRun());
		expect(withWorktreeState(base, "")).toBe(base);
	});

	it("keeps the block when the content does not end with the directive", () => {
		const base = buildCompletionMessage(makeAgent({ status: "completed" }), makeRun());
		const reshaped = { ...base, content: `${base.content}\ntrailing note` };

		const msg = withWorktreeState(reshaped, BLOCK);

		// A missing report is the one outcome this must never produce.
		expect(msg.content.endsWith(`${BLOCK}`)).toBe(true);
		expect(msg.content).toContain("trailing note");
	});
});

// ---------------------------------------------------------------------------
// buildRepeatTransportAdvisory (issue #556)
// ---------------------------------------------------------------------------

/**
 * A settled record shaped like the durable run entry the builder reads: the
 * attempt-2 transport death of a run that resumed `bg-556-source`.
 */
function makeSettledRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "bg-556-retry",
		task: "review the docs",
		label: "review-docs",
		status: "failed",
		model: "provider/model",
		thinkingLevel: "medium",
		startedAt: "2026-11-20T00:00:00.000Z",
		errorCategory: "exit_error",
		errorMessage: "Connection error.",
		attempt: 2,
		resumeOf: "bg-556-source",
		originalParams: { background: true },
		...overrides,
	};
}

/** The source record the retry resumed — a transport failure of its own. */
const TRANSPORT_SOURCE = {
	status: "failed",
	errorCategory: "exit_error",
	errorMessage: "ECONNRESET",
	originalParams: { background: true },
} as const;

describe("buildRepeatTransportAdvisory — the repeat transport death advisory (issue #556)", () => {
	it("stays silent on a FIRST attempt — one death is the retried class, not a repeat", () => {
		expect(buildRepeatTransportAdvisory(makeSettledRun({ attempt: 1 }), TRANSPORT_SOURCE)).toBe("");
		// The documented default: a record with no attempt field is attempt 1.
		expect(buildRepeatTransportAdvisory(makeSettledRun({ attempt: undefined }), TRANSPORT_SOURCE)).toBe("");
	});

	it("stays silent when the SOURCE died of something else — the lineage is not proven", () => {
		// Mutant killed (M2): dropping the source-transport requirement makes this
		// row return a paragraph claiming a repeat the records do not show.
		expect(
			buildRepeatTransportAdvisory(makeSettledRun(), {
				...TRANSPORT_SOURCE,
				errorCategory: "tool_error",
				errorMessage: "Pre-flight validation failed",
			}),
		).toBe("");
	});

	it("stays silent when the source record is missing — never claim a lineage you cannot read", () => {
		expect(buildRepeatTransportAdvisory(makeSettledRun(), undefined)).toBe("");
	});

	it("stays silent when THIS attempt is not a transport failure", () => {
		expect(
			buildRepeatTransportAdvisory(
				makeSettledRun({ errorCategory: "tool_error", errorMessage: "Pre-flight validation failed" }),
				TRANSPORT_SOURCE,
			),
		).toBe("");
	});

	it("names the label, both attempts and the change-shape rule when both died on transport", () => {
		const advisory = buildRepeatTransportAdvisory(makeSettledRun(), TRANSPORT_SOURCE, "review-docs");
		expect(advisory).toContain('Two transport deaths on "review-docs"');
		expect(advisory).toContain("attempts 1 and 2");
		expect(advisory).toContain("not retried again");
		expect(advisory).toContain("Change the shape");
		expect(advisory).toContain("references/autonomous-run.md");
	});

	it("omits the label when there is none — the prose still holds together", () => {
		const advisory = buildRepeatTransportAdvisory(makeSettledRun(), TRANSPORT_SOURCE);
		expect(advisory.startsWith("Two transport deaths: attempts 1 and 2")).toBe(true);
		expect(advisory).toContain("references/autonomous-run.md");
	});

	it("counts the real attempt — an attempt-3 death names the source attempt, never attempt 1", () => {
		// attempt 3 is reachable (`>= 2`): a manual retry of a failed auto-retry.
		// Attempt 1 is NOT the lineage here — the resumed record is.
		expect(
			buildRepeatTransportAdvisory(makeSettledRun({ attempt: 3 }), {
				...TRANSPORT_SOURCE,
				attempt: 2,
			}),
		).toContain("attempts 2 and 3");
	});

	it("names the source's recorded attempt, not this attempt minus one", () => {
		// A record without `attempt` cannot name its own number; the fallback is
		// `attempt - 1`, which is the ordinary auto-retry lineage.
		expect(buildRepeatTransportAdvisory(makeSettledRun({ attempt: 3 }), TRANSPORT_SOURCE)).toContain(
			"attempts 2 and 3",
		);
		// A source that carries one wins, even when it is not `attempt - 1`.
		expect(
			buildRepeatTransportAdvisory(makeSettledRun({ attempt: 3 }), {
				...TRANSPORT_SOURCE,
				attempt: 1,
			}),
		).toContain("attempts 1 and 3");
	});
});

// ---------------------------------------------------------------------------
// Issue #704 M2 — applied policy rules surfacing
// ---------------------------------------------------------------------------

describe("buildCompletionMessage — applied policy rules (#704 M2)", () => {
	const applied = [
		{ rule: "minSandboxForWrites" as const, tier: "repo" as const, value: "os" },
		{ rule: "deniedTools" as const, tier: "host" as const, value: ["bash"] },
	];

	it("surfaces applied rules in content and additive details when present", () => {
		const msg = buildCompletionMessage(
			makeAgent(),
			makeRun({ policy: { applied, effective: { sandbox: "os" } } }),
		);

		expect(msg.content).toContain(
			"Policy applied: minSandboxForWrites (repo): os; deniedTools (host): bash",
		);
		expect(msg.details.policyApplied).toEqual(applied);
	});

	it("falls back to the agent policy mirror when the run snapshot is unresolved", () => {
		const msg = buildCompletionMessage(
			makeAgent({ policy: { applied, effective: { sandbox: "os" } } }),
			undefined,
		);

		expect(msg.content).toContain(
			"Policy applied: minSandboxForWrites (repo): os; deniedTools (host): bash",
		);
		expect(msg.details.policyApplied).toEqual(applied);
	});

	it("keeps no-policy and un-tightened payloads byte-identical", () => {
		const plain = buildCompletionMessage(makeAgent(), makeRun());
		const unTightened = buildCompletionMessage(
			makeAgent(),
			makeRun({ policy: { applied: [], effective: { sandbox: "os" } } }),
		);
		const unTightenedAgent = buildCompletionMessage(
			makeAgent({ policy: { applied: [], effective: { sandbox: "os" } } }),
			makeRun(),
		);

		expect(plain.content).not.toContain("Policy applied");
		expect(plain.details).not.toHaveProperty("policyApplied");
		expect(unTightened.content).toBe(plain.content);
		expect(unTightened.details).toEqual(plain.details);
		expect(unTightenedAgent.content).toBe(plain.content);
		expect(unTightenedAgent.details).toEqual(plain.details);
	});
});
