// Purpose: Live budget accounting primitives — unified usage fold, cap validation, and breach evaluation/formatting.
/**
 * brl-subagent — Budget accounting (issue #737)
 *
 * One module owns the shared pieces the live circuit breaker and the existing
 * settled accounting both need:
 *   - the unified usage fold (assistant, toolResult, usage entries,
 *     compaction/branch-summary) with raw-entry precedence and cumulative
 *     totalTokens;
 *   - fail-closed validation for the per-run caps;
 *   - the live-budget entry shape and breach evaluation (per-run and session).
 *
 * Pure apart from optional logger warnings: no SDK, no state, no I/O.
 */
import type { Logger } from "./logging";
import type { SubagentUsageGroup } from "./types";
import type { Usage } from "@earendil-works/pi-ai";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function isPositiveFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Validate the two per-run caps; returns an error naming the field, or undefined. */
export function validateBudgetCaps(
	caps: { maxRunCostUsd?: unknown; maxTokens?: unknown },
	prefix?: string,
): string | undefined {
	if (caps.maxRunCostUsd !== undefined && !isPositiveFiniteNumber(caps.maxRunCostUsd)) {
		const name = prefix ? `${prefix}: ` : "";
		return `${name}Invalid maxRunCostUsd: must be a positive finite number, got ${String(caps.maxRunCostUsd)}.`;
	}
	if (caps.maxTokens !== undefined && !isPositiveInteger(caps.maxTokens)) {
		const name = prefix ? `${prefix}: ` : "";
		return `${name}Invalid maxTokens: must be a positive integer, got ${String(caps.maxTokens)}.`;
	}
	return undefined;
}

/**
 * Parse a preset frontmatter string into a number for the new caps. Returns the
 * raw value unchanged when it is not a string so `validatePreset` can name it.
 */
export function parseCapsFrontmatter(value: unknown, kind: "usd" | "tokens"): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	if (kind === "tokens") return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
	return /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

// ---------------------------------------------------------------------------
// Unified usage fold
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function emptyHostUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function finiteNonNegative(value: unknown, field: string, log?: Logger): number {
	if (value === undefined) return 0;
	if (typeof value !== "number") {
		log?.warn("Ignoring non-numeric usage component", { field, value });
		return 0;
	}
	if (!Number.isFinite(value) || value < 0) {
		log?.warn("Ignoring invalid usage component", { field, value });
		return 0;
	}
	return value;
}

/** Add one host `Usage` onto an accumulated group. Invalid components contribute 0. */
function addHostUsage(target: Usage, src: Record<string, unknown>, log?: Logger): void {
	const cost = isRecord(src.cost) ? src.cost : {};
	const input = finiteNonNegative(src.input, "input", log);
	const output = finiteNonNegative(src.output, "output", log);
	const cacheRead = finiteNonNegative(src.cacheRead, "cacheRead", log);
	const cacheWrite = finiteNonNegative(src.cacheWrite, "cacheWrite", log);
	const totalTokens = finiteNonNegative(src.totalTokens, "totalTokens", log);
	const costTotal = finiteNonNegative(cost.total, "cost.total", log);
	const costInput = finiteNonNegative(cost.input, "cost.input", log);
	const costOutput = finiteNonNegative(cost.output, "cost.output", log);
	const costCacheRead = finiteNonNegative(cost.cacheRead, "cost.cacheRead", log);
	const costCacheWrite = finiteNonNegative(cost.cacheWrite, "cost.cacheWrite", log);
	target.input += input;
	target.output += output;
	target.cacheRead += cacheRead;
	target.cacheWrite += cacheWrite;
	// Cumulative token counter: provider totalTokens when valid, else the sum of
	// its token components. `contextTokens` stays the last-turn size elsewhere.
	target.totalTokens +=
		typeof src.totalTokens === "number" && Number.isFinite(src.totalTokens) && src.totalTokens >= 0
			? totalTokens
			: input + output + cacheRead + cacheWrite;
	target.cost.input += costInput;
	target.cost.output += costOutput;
	target.cost.cacheRead += costCacheRead;
	target.cost.cacheWrite += costCacheWrite;
	target.cost.total += costTotal;
}

/** "entirely zero" = every token bucket AND every cost component is 0 (the drop rule). */
function isZeroHostUsage(usage: Usage): boolean {
	return (
		usage.input === 0 &&
		usage.output === 0 &&
		usage.cacheRead === 0 &&
		usage.cacheWrite === 0 &&
		usage.totalTokens === 0 &&
		usage.cost.input === 0 &&
		usage.cost.output === 0 &&
		usage.cost.cacheRead === 0 &&
		usage.cost.cacheWrite === 0 &&
		usage.cost.total === 0
	);
}

interface GroupSlot {
	provider: string;
	model: string;
	usage: Usage;
}

function groupKey(provider: string, model: string): string {
	return `${provider}\u0000${model}`;
}

function foldUsage(
	groups: Map<string, GroupSlot>,
	provider: string,
	model: string,
	usage: unknown,
	log?: Logger,
): void {
	if (!isRecord(usage)) return;
	const key = groupKey(provider, model);
	let group = groups.get(key);
	if (!group) {
		group = { provider, model, usage: emptyHostUsage() };
		groups.set(key, group);
	}
	addHostUsage(group.usage, usage, log);
}

function messageModel(msg: Record<string, unknown>): { provider: string; model: string } {
	return {
		provider: nonEmptyString(msg.provider) ?? "unknown",
		model: nonEmptyString(msg.responseModel) ?? nonEmptyString(msg.model) ?? "unknown",
	};
}

function lastAssistantModel(
	messages: ReadonlyArray<unknown> | undefined,
): { provider: string; model: string } | undefined {
	const list = messages ?? [];
	for (let index = list.length - 1; index >= 0; index--) {
		const msg = list[index];
		if (isRecord(msg) && msg.role === "assistant") return messageModel(msg);
	}
	return undefined;
}

function parseModelString(model: string | undefined): { provider: string; model: string } | undefined {
	if (!model) return undefined;
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) return undefined;
	return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

function finalizeGroups(groups: Map<string, GroupSlot>): SubagentUsageGroup[] {
	return [...groups.values()].filter((group) => !isZeroHostUsage(group.usage));
}

function provenanceAttribution(
	messages: ReadonlyArray<unknown> | undefined,
	fallbackModel?: string,
): { provider: string; model: string } {
	return (
		lastAssistantModel(messages) ??
		parseModelString(fallbackModel) ??
		{ provider: "unknown", model: "unknown" }
	);
}

/** Raw message entries from a session entry list (type "message"). */
function messageEntries(entries: ReadonlyArray<unknown> | undefined): unknown[] {
	const out: unknown[] = [];
	for (const entry of entries ?? []) {
		if (isRecord(entry) && entry.type === "message" && isRecord(entry.message)) {
			out.push(entry.message);
		}
	}
	return out;
}

function foldMessageUsage(
	groups: Map<string, GroupSlot>,
	messages: ReadonlyArray<unknown> | undefined,
	attribution: { provider: string; model: string },
	log?: Logger,
): void {
	for (const msg of messages ?? []) {
		if (!isRecord(msg)) continue;
		if (msg.role === "assistant") {
			const { provider, model } = messageModel(msg);
			foldUsage(groups, provider, model, msg.usage, log);
		} else if (msg.role === "toolResult" && msg.usage) {
			foldUsage(groups, attribution.provider, attribution.model, msg.usage, log);
		}
	}
}

/** Stable turn identity for a message when it carries one (used to dedupe raw vs projected). */
function messageIdentity(msg: Record<string, unknown>): string | undefined {
	const role = nonEmptyString(msg.role);
	if (!role) return undefined;
	if (typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
		return `${role}\u0000${msg.timestamp}\u0000${nonEmptyString(msg.toolCallId) ?? ""}`;
	}
	return undefined;
}

/**
 * Fold source messages: raw session message entries plus any projected messages
 * they do not already represent (object identity or turn identity). A live
 * `message_end` turn may not have its `entry_appended` record yet, so selecting
 * raw entries exclusively would silently drop it.
 */
function resolveMessageSource(
	messages: ReadonlyArray<unknown> | undefined,
	entries: ReadonlyArray<unknown> | undefined,
): unknown[] {
	const rawMessages = messageEntries(entries);
	if (rawMessages.length === 0) return [...(messages ?? [])];
	if (!messages || messages.length === 0) return rawMessages;
	const combined: unknown[] = [...rawMessages];
	const rawObjects = new Set<unknown>(rawMessages);
	const rawIdentityCounts = new Map<string, number>();
	for (const raw of rawMessages) {
		if (!isRecord(raw)) continue;
		const identity = messageIdentity(raw);
		if (identity) rawIdentityCounts.set(identity, (rawIdentityCounts.get(identity) ?? 0) + 1);
	}
	for (const msg of messages) {
		if (rawObjects.has(msg)) {
			if (isRecord(msg)) {
				const identity = messageIdentity(msg);
				if (identity) {
					rawIdentityCounts.set(identity, Math.max(0, (rawIdentityCounts.get(identity) ?? 0) - 1));
				}
			}
			continue;
		}
		if (isRecord(msg)) {
			const identity = messageIdentity(msg);
			if (identity) {
				const remaining = rawIdentityCounts.get(identity) ?? 0;
				if (remaining > 0) {
					rawIdentityCounts.set(identity, remaining - 1);
					continue;
				}
			}
		}
		combined.push(msg);
	}
	return combined;
}

/** Fold a unified source list: raw message entries plus unmatched projected messages. */
function foldSources(
	messages: ReadonlyArray<unknown> | undefined,
	entries: ReadonlyArray<unknown> | undefined,
	fallbackModel: string | undefined,
	log?: Logger,
): Map<string, GroupSlot> {
	const groups = new Map<string, GroupSlot>();
	const messageSource = resolveMessageSource(messages, entries);
	const attribution = provenanceAttribution(messageSource, fallbackModel);
	foldMessageUsage(groups, messageSource, attribution, log);
	for (const entry of entries ?? []) {
		if (!isRecord(entry)) continue;
		if (entry.type === "usage") {
			foldUsage(
				groups,
				nonEmptyString(entry.provider) ?? attribution.provider,
				nonEmptyString(entry.model) ?? attribution.model,
				entry.usage,
				log,
			);
		} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
			foldUsage(groups, attribution.provider, attribution.model, entry.usage, log);
		}
	}
	return groups;
}

export function usageGroupsFrom(
	messages: ReadonlyArray<unknown> | undefined,
	log?: Logger,
): SubagentUsageGroup[] {
	return finalizeGroups(foldSources(messages, undefined, undefined, log));
}

export function usageGroupsFromSession(
	messages: ReadonlyArray<unknown> | undefined,
	entries: ReadonlyArray<unknown> | undefined,
	fallbackModel?: string,
	log?: Logger,
): SubagentUsageGroup[] {
	return finalizeGroups(foldSources(messages, entries, fallbackModel, log));
}

/** Full unified totals used by live accounting and settled records. */
export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	tokens: number;
	turns: number;
	contextTokens: number;
	groups: SubagentUsageGroup[];
}

export function usageTotalsFrom(
	messages: ReadonlyArray<unknown> | undefined,
	entries: ReadonlyArray<unknown> | undefined,
	fallbackModel?: string,
	log?: Logger,
): UsageTotals {
	const groups = finalizeGroups(foldSources(messages, entries, fallbackModel, log));
	const totals: UsageTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		tokens: 0,
		turns: 0,
		contextTokens: 0,
		groups,
	};
	for (const group of groups) {
		totals.input += group.usage.input;
		totals.output += group.usage.output;
		totals.cacheRead += group.usage.cacheRead;
		totals.cacheWrite += group.usage.cacheWrite;
		totals.cost += group.usage.cost.total;
		totals.tokens += group.usage.totalTokens;
	}
	const messageSource = resolveMessageSource(messages, entries);
	for (const msg of messageSource) {
		if (!isRecord(msg) || msg.role !== "assistant" || !msg.usage) continue;
		totals.turns++;
		const totalTokens = (msg.usage as { totalTokens?: number } | undefined)?.totalTokens;
		if (totalTokens) totals.contextTokens = totalTokens;
	}
	return totals;
}

export interface UsageGroupTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	tokens: number;
}

export function sumUsageGroups(groups: ReadonlyArray<SubagentUsageGroup>): UsageGroupTotals {
	const totals: UsageGroupTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, tokens: 0 };
	for (const group of groups) {
		totals.input += group.usage.input;
		totals.output += group.usage.output;
		totals.cacheRead += group.usage.cacheRead;
		totals.cacheWrite += group.usage.cacheWrite;
		totals.cost += group.usage.cost.total;
		totals.tokens += group.usage.totalTokens;
	}
	return totals;
}

export function isEmptyUsageGroups(groups: ReadonlyArray<SubagentUsageGroup>): boolean {
	return groups.length === 0;
}

/** Sum multiple group lists by (provider, model) — used to carry usage across timeout retries. */
export function mergeUsageGroups(
	...lists: ReadonlyArray<ReadonlyArray<SubagentUsageGroup>>
): SubagentUsageGroup[] {
	const groups = new Map<string, GroupSlot>();
	for (const list of lists) {
		for (const group of list) {
			if (!isRecord(group)) continue;
			foldUsage(
				groups,
				nonEmptyString(group.provider) ?? "unknown",
				nonEmptyString(group.model) ?? "unknown",
				group.usage,
			);
		}
	}
	return finalizeGroups(groups);
}

// ---------------------------------------------------------------------------
// Live budget entries and breaches
// ---------------------------------------------------------------------------

export interface LiveBudgetUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	turns: number;
	groups: SubagentUsageGroup[];
}

export interface LiveBudgetEntry {
	cost: number;
	tokens: number;
	/** Effective session cap recorded for reconciliation (0 = unlimited). */
	effectiveSessionLimit: number;
	maxRunCostUsd?: number;
	maxTokens?: number;
	/** Frozen after a failed snapshot write — fail-closed until settle/reset. */
	frozen?: boolean;
	/** Foreground usage carry for a same-runId timeout retry. */
	usage?: LiveBudgetUsage;
}

export type BudgetBreachKind = "run_cost" | "run_tokens" | "session_cost";

export interface BudgetBreach {
	kind: BudgetBreachKind;
	runId?: string;
	observed: number;
	limit: number;
}

export type BudgetAbortCallback = (breach: BudgetBreach) => void;

export function formatBudgetBreach(breach: BudgetBreach): string {
	const observed = breach.kind === "run_tokens" ? `${Math.round(breach.observed)} tokens` : `$${breach.observed.toFixed(4)}`;
	const limit = breach.kind === "run_tokens" ? `${breach.limit} tokens` : `$${breach.limit.toFixed(4)}`;
	switch (breach.kind) {
		case "run_cost":
			return `Budget exceeded: maxRunCostUsd cap crossed (observed ${observed} of ${limit} limit).`;
		case "run_tokens":
			return `Budget exceeded: maxTokens cap crossed (observed ${observed} of ${limit} limit).`;
		case "session_cost":
			return `Budget exceeded: session cost cap crossed (observed ${observed} of ${limit} limit).`;
	}
}

export function checkRunBudget(
	runId: string,
	entry: Pick<LiveBudgetEntry, "cost" | "tokens" | "maxRunCostUsd" | "maxTokens">,
): BudgetBreach | undefined {
	if (typeof entry.maxRunCostUsd === "number" && entry.maxRunCostUsd > 0 && entry.cost > entry.maxRunCostUsd) {
		return { kind: "run_cost", runId, observed: entry.cost, limit: entry.maxRunCostUsd };
	}
	if (typeof entry.maxTokens === "number" && entry.maxTokens > 0 && entry.tokens > entry.maxTokens) {
		return { kind: "run_tokens", runId, observed: entry.tokens, limit: entry.maxTokens };
	}
	return undefined;
}

/** Minimum of the finite positive limits; 0 means "no finite limit in force". */
export function tightestSessionLimit(limits: ReadonlyArray<number | undefined>): number {
	let tightest = 0;
	for (const limit of limits) {
		if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
			if (tightest === 0 || limit < tightest) tightest = limit;
		}
	}
	return tightest;
}
