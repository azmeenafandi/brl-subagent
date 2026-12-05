/**
 * Issue #648 — subagent spend in pi's footer: the choke point and its pins.
 *
 * The settle sites live in their own suites (`session-manager.test.ts` drives
 * the deadline snapshot/amendment and the background fold; `s6-seams.test.ts`
 * drives the foreground single run and its same-id timeout re-entry). THIS file
 * pins the seam all of them share, plus the two pure grouping helpers:
 *
 *   - the record is appended FIRST and the usage entries after it, one per
 *     model group, with the Q8 note (`<label> (<run id, 8>)`);
 *   - an empty/all-zero group list appends NOTHING (a `turns: 0` run is silent);
 *   - a host without `appendUsage` writes the record, logs ONCE, and throws
 *     nothing (Q5);
 *   - the entry scanners (`getRunEntries`, `getLogicalRunEntries`,
 *     `getSessionTotalCost`, `restoreFromSession`) ignore `type: "usage"`, and
 *     `pruneSessionRuns` cannot even see one (Q7 — usage is never pruned);
 *   - a FOUR-source corpus (assistant messages, `toolResult` usage, `usage`
 *     entries, compaction) matches the INSTALLED host totals function at every
 *     step — the parity pin the C2 review's probe asked for (r2).
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionState } from "../state";
import { pruneSessionRuns } from "../history";
import { setLogCwd } from "../logging";
import { __resetAppendUsageWarning, persistSettledRunRecord } from "../run-registry";
import { sumUsageGroups, usageGroupsFrom, usageGroupsFromSession } from "../runner";
import { CUSTOM_ENTRY_TYPES, type SubagentRun, type SubagentUsageGroup } from "../types";
import { createTempEnv } from "./fixtures/temp-lifecycle";

const env = createTempEnv("brl-usage-648", { withCwd: false });

beforeEach(() => {
	env.setUp();
	// The once-per-session warning is a module flag; each test observes its own.
	setLogCwd(env.baseDir);
	__resetAppendUsageWarning();
});

afterAll(async () => {
	await env.tearDown();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ISO = "2026-12-05T10:00:00.000Z";

function makeRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "abcdef12-3456-7890-abcd-ef1234567890",
		task: "measure the thing",
		status: "done",
		model: "anthropic/claude-sonnet-4-5",
		thinkingLevel: "off",
		startedAt: ISO,
		finishedAt: ISO,
		turns: 2,
		...overrides,
	};
}

/** The host `Usage` shape the footer sums. */
function hostUsage(total: number, tokens = { input: 10, output: 5 }): Usage {
	return {
		input: tokens.input,
		output: tokens.output,
		cacheRead: 1,
		cacheWrite: 2,
		totalTokens: tokens.input + tokens.output + 3,
		cost: { input: total / 2, output: total / 2, cacheRead: 0, cacheWrite: 0, total },
	};
}

function assistant(
	provider: string,
	model: string,
	usage: Usage | undefined,
	responseModel?: string,
): Record<string, unknown> {
	return {
		role: "assistant",
		provider,
		model,
		...(responseModel ? { responseModel } : {}),
		...(usage ? { usage } : {}),
	};
}

function group(provider: string, model: string, total: number): SubagentUsageGroup {
	return { provider, model, usage: hostUsage(total) };
}

/**
 * The INSTALLED host's own cost breakdown — `getUsageCostBreakdown` from
 * `dist/core/usage-totals.js`, the function the host footer's per-model panel and
 * `getSessionStats` share (F10). Imported by file URL: the package's `exports`
 * map publishes only its root, and the point of the parity pin is to compare
 * against the SHIPPED implementation, not against a copy of its rules.
 */
async function hostCostBreakdown(
	entries: Array<Record<string, unknown>>,
): Promise<Array<{ key: string; cost: number }>> {
	const hostFile = path.join(
		fileURLToPath(new URL("../../", import.meta.url)),
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
		"dist",
		"core",
		"usage-totals.js",
	);
	const host = (await import(pathToFileURL(hostFile).href)) as {
		getUsageCostBreakdown: (list: Array<Record<string, unknown>>) => Array<{ key: string; cost: number }>;
	};
	return host.getUsageCostBreakdown(entries);
}

function totalOf(breakdown: Array<{ cost: number }>): number {
	return breakdown.reduce((sum, row) => sum + row.cost, 0);
}

/** A `pi` that records the two writes in order — the write-order witness. */
function recordingPi(): {
	pi: ExtensionAPI;
	writes: string[];
	records: Array<Record<string, unknown>>;
} {
	const writes: string[] = [];
	const records: Array<Record<string, unknown>> = [];
	const pi = {
		appendEntry: (type: string) => {
			writes.push(`entry:${type}`);
		},
		appendUsage: (record: Record<string, unknown>) => {
			writes.push(`usage:${String(record.provider)}/${String(record.model)}`);
			records.push(record);
		},
	} as unknown as ExtensionAPI;
	return { pi, writes, records };
}

function readLog(): string {
	try {
		return fs.readFileSync(
			path.join(env.baseDir, ".pi", "subagent-logs", "brl-subagent.log"),
			"utf-8",
		);
	} catch {
		return "";
	}
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

// ---------------------------------------------------------------------------
// The choke point: write order, granularity, note, silence
// ---------------------------------------------------------------------------

describe("issue #648 — the terminal write carries the run's spend", () => {
	it("appends the record FIRST, then exactly one usage entry per model group", () => {
		const { pi, writes, records } = recordingPi();
		persistSettledRunRecord(pi, makeRun(), [group("anthropic", "claude-sonnet-4-5", 0.01), group("openai", "gpt-5", 0.02)]);

		expect(writes).toEqual([
			`entry:${CUSTOM_ENTRY_TYPES.run}`,
			"usage:anthropic/claude-sonnet-4-5",
			"usage:openai/gpt-5",
		]);
		expect(records).toHaveLength(2);
		expect(records.every((record) => record.kind === "subagent")).toBe(true);
		expect(records.map((record) => (record.usage as Usage).cost.total)).toEqual([0.01, 0.02]);
	});

	it("notes every entry with <label> (<run id, 8>) — a display pointer to the run, not a retry value (Q8)", () => {
		const { pi, records } = recordingPi();
		persistSettledRunRecord(pi, makeRun({ id: "0123456789abcdef", label: "scout" }), [group("p", "m", 0.5)]);
		expect(records[0].note).toBe("scout (01234567)");
	});

	it("falls back to description, then to the literal `run`", () => {
		const withDescription = recordingPi();
		persistSettledRunRecord(withDescription.pi, makeRun({ label: undefined, description: "bg unit" }), [group("p", "m", 0.5)]);
		expect(withDescription.records[0].note).toBe("bg unit (abcdef12)");

		const bare = recordingPi();
		persistSettledRunRecord(bare.pi, makeRun({ id: "fedcba9876543210", label: undefined }), [group("p", "m", 0.5)]);
		expect(bare.records[0].note).toBe("run (fedcba98)");
	});

	it("an empty group list appends the record and NOTHING else (a `turns: 0` run is silent)", () => {
		const { pi, writes, records } = recordingPi();
		persistSettledRunRecord(pi, makeRun({ turns: 0 }), []);
		expect(writes).toEqual([`entry:${CUSTOM_ENTRY_TYPES.run}`]);
		expect(records).toHaveLength(0);
	});

	it("clamps the note's run id to 8 characters even when the id is shorter", () => {
		const { pi, records } = recordingPi();
		persistSettledRunRecord(pi, makeRun({ id: "abc" }), [group("p", "m", 0.5)]);
		expect(records[0].note).toBe("run (abc)");
	});
});

// ---------------------------------------------------------------------------
// Pin 5 — the entry scanners stay blind to `type: "usage"`
// ---------------------------------------------------------------------------

describe("issue #648 — history/state scanners ignore usage entries (pin 5)", () => {
	function ctxOf(entries: Array<Record<string, unknown>>) {
		return {
			sessionManager: {
				getEntries: () => entries,
				appendCustomEntry: vi.fn(),
			},
		} as unknown as Parameters<SessionState["getRunEntries"]>[0];
	}

	const runEntry = {
		type: "custom",
		customType: CUSTOM_ENTRY_TYPES.run,
		data: { ...makeRun({ id: "run-1", cost: 0.25 }) },
	};
	const usageEntry = {
		type: "usage",
		kind: "subagent",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: hostUsage(9.75),
		note: "scout (run-1)",
	};

	it("a usage entry is not a run entry and not part of the session cost", () => {
		const ctx = ctxOf([runEntry, usageEntry]);
		const state = new SessionState();
		expect(state.getRunEntries(ctx)).toHaveLength(1);
		expect(state.getLogicalRunEntries(ctx)).toHaveLength(1);
		// Only the run record's cost — the usage entry's 9.75 is the footer's money.
		expect(state.getSessionTotalCost(ctx)).toBeCloseTo(0.25);
	});

	it("restoreFromSession ignores it too (a session with only a usage entry restores nothing)", () => {
		const state = new SessionState();
		expect(state.restoreFromSession(ctxOf([usageEntry]))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Q7 — usage entries are never pruned
// ---------------------------------------------------------------------------

describe("issue #648 — run-history pruning cannot reach a usage entry (Q7)", () => {
	it("prunes only run entries, and never deletes the usage entry", () => {
		const runEntries = [1, 2].map((n) => ({
			type: "custom",
			customType: CUSTOM_ENTRY_TYPES.run,
			data: { ...makeRun({ id: `run-${n}`, startedAt: `2026-12-05T10:00:0${n}.000Z` }) },
		}));
		const usageEntry = {
			type: "usage",
			kind: "subagent",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: hostUsage(0.5),
		};
		const entries = [...runEntries, usageEntry];
		const ctx = {
			sessionManager: { getEntries: () => entries, appendCustomEntry: vi.fn() },
		} as unknown as Parameters<typeof pruneSessionRuns>[0];

		// maxEntries 1 with TWO run entries: exactly one run is retired. A scanner
		// that counted the usage entry would report 2 (or drop money from it).
		expect(pruneSessionRuns(ctx, 1)).toBe(1);
		// Append-only: pruning writes a marker and filters at read time. The usage
		// entry is still physically present, so the footer total cannot drop.
		expect(entries).toHaveLength(3);
		expect(entries[2]).toBe(usageEntry);
	});
});

// ---------------------------------------------------------------------------
// Pin 6 — a host without appendUsage
// ---------------------------------------------------------------------------

describe("issue #648 — host compatibility (pin 6, Q5)", () => {
	it("logs ONCE per session, throws nothing, and still writes the run record", () => {
		const pi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;

		expect(() =>
			persistSettledRunRecord(pi, makeRun(), [group("anthropic", "claude-sonnet-4-5", 0.01)]),
		).not.toThrow();
		expect(() =>
			persistSettledRunRecord(pi, makeRun({ id: "second-run" }), [group("openai", "gpt-5", 0.02)]),
		).not.toThrow();

		// The durable claim lands twice; only the footer nicety is skipped.
		expect(pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(
			countOccurrences(readLog(), "footer subagent usage unavailable: host pi lacks appendUsage"),
		).toBe(1);
	});

	it("says nothing at all when there is no spend to append", () => {
		const pi = { appendEntry: vi.fn() } as unknown as ExtensionAPI;
		persistSettledRunRecord(pi, makeRun({ turns: 0 }), []);
		expect(pi.appendEntry).toHaveBeenCalledTimes(1);
		expect(countOccurrences(readLog(), "lacks appendUsage")).toBe(0);
	});

	it("survives a THROWING appendUsage without losing the record", () => {
		const pi = {
			appendEntry: vi.fn(),
			appendUsage: vi.fn(() => {
				throw new Error("footer boom");
			}),
		} as unknown as ExtensionAPI;
		expect(() => persistSettledRunRecord(pi, makeRun(), [group("p", "m", 0.01)])).not.toThrow();
		expect(pi.appendEntry).toHaveBeenCalledTimes(1);
	});
});

// ---------------------------------------------------------------------------
// The group builder (Q3) — the host's per-model breakdown key
// ---------------------------------------------------------------------------

describe("issue #648 — usageGroupsFrom groups by provider + (responseModel ?? model)", () => {
	it("sums each model's usage and keeps first-appearance order", () => {
		const groups = usageGroupsFrom([
			assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01)),
			assistant("openai", "gpt-5", hostUsage(0.02)),
			assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.03)),
			{ role: "user", content: "ignored" },
		]);
		expect(groups.map((g) => `${g.provider}/${g.model}`)).toEqual([
			"anthropic/claude-sonnet-4-5",
			"openai/gpt-5",
		]);
		expect(groups[0].usage.cost.total).toBeCloseTo(0.04);
		expect(groups[0].usage.input).toBe(20);
		expect(groups[1].usage.cost.total).toBeCloseTo(0.02);
	});

	it("folds a toolResult's own usage into the last assistant message's group (#648 r2)", () => {
		// The host's `getSessionStats` sums `toolResult.usage`; a run that ignored
		// it could not equal what the child's own footer reported. A toolResult
		// message names no model, so it joins the run's last assistant model — the
		// same attribution the spec accepts for compaction.
		const groups = usageGroupsFrom([
			assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01)),
			{ role: "user", content: "run this" },
			{ role: "toolResult", toolName: "bash", usage: hostUsage(0.03) },
		]);
		expect(groups).toHaveLength(1);
		expect(`${groups[0].provider}/${groups[0].model}`).toBe("anthropic/claude-sonnet-4-5");
		expect(groups[0].usage.cost.total).toBeCloseTo(0.04);
	});

	it("folds a toolResult with no assistant message at all under `unknown` rather than dropping the money", () => {
		const groups = usageGroupsFrom([{ role: "toolResult", toolName: "bash", usage: hostUsage(0.03) }]);
		expect(groups).toHaveLength(1);
		expect(`${groups[0].provider}/${groups[0].model}`).toBe("unknown/unknown");
		expect(groups[0].usage.cost.total).toBeCloseTo(0.03);
	});

	it("uses responseModel as the model half of the key (the host's own rule)", () => {
		const groups = usageGroupsFrom([
			assistant("anthropic", "requested-alias", hostUsage(0.01), "claude-sonnet-4-5"),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0].model).toBe("claude-sonnet-4-5");
	});

	it("drops a group whose usage is entirely zero", () => {
		const zero: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		expect(usageGroupsFrom([assistant("p", "m", zero)])).toEqual([]);
		// ...and one real group survives beside it.
		expect(usageGroupsFrom([assistant("p", "m", zero), assistant("q", "n", hostUsage(0.01))])).toHaveLength(1);
	});

	it("a message with no usage contributes no group", () => {
		expect(usageGroupsFrom([assistant("p", "m", undefined)])).toEqual([]);
	});
});

describe("issue #648 — usageGroupsFromSession folds all four footer sources (pins 1/4, Q4/C)", () => {
	const compaction = { type: "compaction", usage: hostUsage(0.005) };
	const branchSummary = { type: "branch_summary", usage: hostUsage(0.002) };
	const usageEntry = {
		type: "usage",
		kind: "cache_warm",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: hostUsage(0.02),
	};

	it("messages + usage entry + compaction/branch-summary all reach the groups", () => {
		const groups = usageGroupsFromSession(
			[assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01))],
			[usageEntry, compaction, branchSummary],
			"anthropic/claude-sonnet-4-5",
		);
		expect(groups).toHaveLength(1);
		// 0.01 (message) + 0.02 (usage entry) + 0.005 + 0.002 — nothing missed.
		expect(sumUsageGroups(groups).cost).toBeCloseTo(0.037);
	});

	it("a usage entry keeps its OWN provider/model (the host's breakdown key)", () => {
		const groups = usageGroupsFromSession(
			[assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01))],
			[{ ...usageEntry, provider: "openai", model: "gpt-5" }],
		);
		expect(groups.map((g) => `${g.provider}/${g.model}`).sort()).toEqual([
			"anthropic/claude-sonnet-4-5",
			"openai/gpt-5",
		]);
	});

	it("a compaction entry (no provider/model of its own) goes to the last assistant message's model", () => {
		const groups = usageGroupsFromSession(
			[assistant("anthropic", "older", hostUsage(0.01)), assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01))],
			[compaction],
			"anthropic/fallback-model",
		);
		const compactionModel = groups.find((g) => g.model === "claude-sonnet-4-5");
		expect(compactionModel?.usage.cost.total).toBeCloseTo(0.015);
	});

	it("with no assistant message it falls back to the run record's folded model string", () => {
		const groups = usageGroupsFromSession([], [compaction], "openai/gpt-5");
		expect(groups).toEqual([
			expect.objectContaining({ provider: "openai", model: "gpt-5" }),
		]);
	});

	it("an empty child session produces no group at all", () => {
		expect(usageGroupsFromSession([], [], "p/m")).toEqual([]);
		expect(usageGroupsFromSession(undefined, undefined)).toEqual([]);
	});

	describe("the four-source corpus matches the installed host's own totals", () => {
		// ONE corpus, grown one source at a time, exactly as the host's
		// `getSessionStats` sees it: `type: "message"` entries carry the messages,
		// everything else is a session entry. Numbers are the review's parity table.
		const compactionUsage = hostUsage(0.005);
		const toolResultUsage = hostUsage(0.035);
		const toolResult = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [],
			isError: false,
			timestamp: 0,
			usage: toolResultUsage,
		};
		const assistantMessages = [
			assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.02)),
			assistant("anthropic", "claude-sonnet-4-5", hostUsage(0.01)),
		];
		const usageEntry = {
			type: "usage",
			kind: "cache_warm",
			provider: "openai",
			model: "gpt-5",
			usage: hostUsage(0.01),
		};
		const compaction = { type: "compaction", usage: compactionUsage };

		it("accumulates the same total as the host at every step: 0.03 → 0.04 → 0.045 → 0.08", async () => {
			const steps: Array<{
				label: string;
				messages: Array<Record<string, unknown>>;
				entries: Array<Record<string, unknown>>;
				expected: number;
			}> = [
				{
					label: "assistant messages",
					messages: assistantMessages,
					entries: [],
					expected: 0.03,
				},
				{
					label: "+ a usage entry",
					messages: assistantMessages,
					entries: [usageEntry],
					expected: 0.04,
				},
				{
					label: "+ a compaction entry",
					messages: assistantMessages,
					entries: [usageEntry, compaction],
					expected: 0.045,
				},
				{
					label: "+ toolResult usage",
					messages: [...assistantMessages, toolResult],
					entries: [usageEntry, compaction],
					expected: 0.08,
				},
			];

			for (const step of steps) {
				const hostMessages = step.messages.map((message) => ({ type: "message", message }));
				const hostTotal = totalOf(await hostCostBreakdown([...hostMessages, ...step.entries]));
				const ours = sumUsageGroups(
					usageGroupsFromSession(step.messages, step.entries, "anthropic/claude-sonnet-4-5"),
				).cost;
				expect(hostTotal).toBeCloseTo(step.expected, 10);
				expect(ours).toBeCloseTo(hostTotal, 10);
			}
		});

		it("puts toolResult spend where the host does: the `Tools/summaries` bucket", async () => {
			const breakdown = await hostCostBreakdown([
				{ type: "message", message: toolResult },
				compaction,
			]);
			const summaries = breakdown.find((row) => row.key === "Tools/summaries");
			expect(summaries?.cost).toBeCloseTo(0.04);
			// Ours files it under the run's model instead (a group must name a model),
			// but the MONEY is identical — which is what the footer reports.
			const ours = usageGroupsFromSession([toolResult], [compaction], "anthropic/claude-sonnet-4-5");
			expect(sumUsageGroups(ours).cost).toBeCloseTo(totalOf(breakdown));
			expect(ours.map((entry) => `${entry.provider}/${entry.model}`)).toEqual([
				"anthropic/claude-sonnet-4-5",
			]);
		});
	});
});
