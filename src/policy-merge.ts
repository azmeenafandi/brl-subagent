// Purpose: Monotonic two-tier policy merge (host ceilings; repo may only tighten) with provenance.

import type { DlpCustomPattern, DlpMode, EffectiveDlpPolicy } from "./dlp";
import type { GitMode } from "./types";
import {
	GIT_MODE_RANK,
	SANDBOX_RANK,
	type EffectivePolicy,
	type EffectiveTelemetryPolicy,
	type PolicyDocument,
	type PolicyRule,
	type PolicyRuleKey,
	type PolicyTier,
} from "./policy-schema";

function dedupeBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const item of items) {
		const key = keyOf(item);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}

function mergeRuleMax<T>(
	host: PolicyRule<T> | undefined,
	repo: PolicyRule<T> | undefined,
	compare: (a: T, b: T) => number,
): PolicyRule<T> | undefined {
	if (!host && !repo) return undefined;
	if (!repo) return host;
	if (!host) return repo;
	const cmp = compare(host.value, repo.value);
	return cmp >= 0 ? host : repo;
}

function mergeRuleMin(
	host: PolicyRule<number> | undefined,
	repo: PolicyRule<number> | undefined,
): PolicyRule<number> | undefined {
	if (!host && !repo) return undefined;
	if (!repo) return host;
	if (!host) return repo;
	return host.value <= repo.value ? host : repo;
}

function mergeBoolAnd(
	host: PolicyRule<boolean> | undefined,
	repo: PolicyRule<boolean> | undefined,
): PolicyRule<boolean> | undefined {
	if (!host && !repo) return undefined;
	if (!repo) return host;
	if (!host) return repo;
	if (!host.value) return host;
	if (!repo.value) return repo;
	return host;
}

function mergeAllowlist<T extends string>(
	host: PolicyRule<T[]> | undefined,
	repo: PolicyRule<T[]> | undefined,
	keyOf: (item: T) => string = (item) => item,
): PolicyRule<T[]> | undefined {
	if (!host) return repo ? { value: dedupeBy(repo.value, keyOf), tier: "repo" } : undefined;
	if (!repo) return { value: dedupeBy(host.value, keyOf), tier: "host" };
	const hostUnique = dedupeBy(host.value, keyOf);
	const repoKeys = new Set(repo.value.map(keyOf));
	const intersection = hostUnique.filter((item) => repoKeys.has(keyOf(item)));
	const tier: PolicyTier = intersection.length < hostUnique.length ? "repo" : "host";
	return { value: intersection, tier };
}

function mergeDenylist<T extends string>(
	host: PolicyRule<T[]> | undefined,
	repo: PolicyRule<T[]> | undefined,
	keyOf: (item: T) => string = (item) => item,
): PolicyRule<T[]> | undefined {
	// An empty denylist is absent, never an active rule: `{ value: [], tier }`
	// must not shadow a non-empty sibling rule or trigger sandbox promotion.
	const hostRule = host && host.value.length > 0 ? host : undefined;
	const repoRule = repo && repo.value.length > 0 ? repo : undefined;
	if (!hostRule) return repoRule ? { value: dedupeBy(repoRule.value, keyOf), tier: "repo" } : undefined;
	if (!repoRule) return { value: dedupeBy(hostRule.value, keyOf), tier: "host" };
	const hostUnique = dedupeBy(hostRule.value, keyOf);
	const hostKeys = new Set(hostUnique.map(keyOf));
	const repoUnique = dedupeBy(repoRule.value, keyOf).filter((item) => !hostKeys.has(keyOf(item)));
	return {
		value: [...hostUnique, ...repoUnique],
		tier: repoUnique.length > 0 ? "repo" : "host",
	};
}

interface ParsedModelPattern {
	provider: string;
	model: string;
	wildcard: boolean;
}

function parseModelPattern(pattern: string): ParsedModelPattern {
	const normalized = pattern.trim().toLowerCase();
	const slash = normalized.indexOf("/");
	const provider = slash >= 0 ? normalized.slice(0, slash) : normalized;
	const model = slash >= 0 ? normalized.slice(slash + 1) : "";
	return { provider, model, wildcard: model === "*" };
}

/**
 * Intersect two model patterns: same provider only; a wildcard absorbs an exact
 * model of the same provider (preserving the exact pattern), while two exact
 * patterns intersect only when equal. Returns the pattern spelling to keep.
 */
function intersectModelPattern(hostPattern: string, repoPattern: string): string | undefined {
	const host = parseModelPattern(hostPattern);
	const repo = parseModelPattern(repoPattern);
	if (host.provider !== repo.provider) return undefined;
	if (host.wildcard && repo.wildcard) return hostPattern;
	if (host.wildcard) return repoPattern;
	if (repo.wildcard) return hostPattern;
	return host.model === repo.model ? hostPattern : undefined;
}

/**
 * Model allowlists need pattern-aware intersection: `provider/*` and
 * `provider/model` overlap even though their literal keys differ. Pairwise
 * intersect every host/repo pattern, dedupe by the case-insensitive model key,
 * and attribute the result to the repo only when it strictly narrowed host.
 */
function mergeModelAllowlist(
	host: PolicyRule<string[]> | undefined,
	repo: PolicyRule<string[]> | undefined,
): PolicyRule<string[]> | undefined {
	if (!host) return repo ? { value: dedupeBy(repo.value, modelKey), tier: "repo" } : undefined;
	if (!repo) return { value: dedupeBy(host.value, modelKey), tier: "host" };
	const hostUnique = dedupeBy(host.value, modelKey);
	const repoUnique = dedupeBy(repo.value, modelKey);
	const intersected: string[] = [];
	for (const hostPattern of hostUnique) {
		for (const repoPattern of repoUnique) {
			const pattern = intersectModelPattern(hostPattern, repoPattern);
			if (pattern !== undefined) intersected.push(pattern);
		}
	}
	const value = dedupeBy(intersected, modelKey);
	const resultKeys = new Set(value.map(modelKey));
	const narrowed = hostUnique.some((pattern) => !resultKeys.has(modelKey(pattern)));
	return { value, tier: narrowed ? "repo" : "host" };
}

function mergeGitModeListAllowlist(
	host: PolicyRule<GitMode[]> | undefined,
	repo: PolicyRule<GitMode[]> | undefined,
): PolicyRule<GitMode[]> | undefined {
	return mergeAllowlist(host, repo);
}

function mergeGitModeListDenylist(
	host: PolicyRule<GitMode[]> | undefined,
	repo: PolicyRule<GitMode[]> | undefined,
): PolicyRule<GitMode[]> | undefined {
	return mergeDenylist(host, repo);
}

function asRule<T>(value: T | undefined, tier: PolicyTier): PolicyRule<T> | undefined {
	return value === undefined ? undefined : { value, tier };
}

const DLP_MODE_RANK: Record<DlpMode, number> = { audit: 0, redact: 1, block: 2 };

type RawDlp = NonNullable<PolicyDocument["dlp"]>;

function normalizeDlp(dlp: RawDlp): EffectiveDlpPolicy {
	return {
		mode: dlp.mode,
		builtin: dlp.builtin !== false,
		customPatterns: dlp.customPatterns ?? [],
		allowlistPatterns: dlp.allowlistPatterns ?? [],
	};
}

/**
 * Monotonic DLP merge: mode takes the stricter tier (audit < redact < block);
 * builtin can only be turned ON by the repo (host default/true wins); custom
 * patterns union by id (host definition wins a duplicate); allowlistPatterns
 * are host-only (repo presence is rejected at load time).
 */
function mergeDlpPolicy(
	hostDoc: PolicyDocument | undefined,
	repoDoc: PolicyDocument | undefined,
): PolicyRule<EffectiveDlpPolicy> | undefined {
	const hostDlp = hostDoc?.dlp;
	const repoDlp = repoDoc?.dlp;
	if (!hostDlp && !repoDlp) return undefined;
	if (!hostDlp && repoDlp) return { value: normalizeDlp(repoDlp), tier: "repo" };
	if (hostDlp && !repoDlp) return { value: normalizeDlp(hostDlp), tier: "host" };
	if (!hostDlp || !repoDlp) return undefined;

	const hostNorm = normalizeDlp(hostDlp);
	const mode: DlpMode =
		DLP_MODE_RANK[repoDlp.mode] > DLP_MODE_RANK[hostNorm.mode] ? repoDlp.mode : hostNorm.mode;

	let builtin: boolean;
	if (hostDlp.builtin === undefined) builtin = true;
	else if (hostDlp.builtin === true) builtin = true;
	else builtin = repoDlp.builtin === true;

	const customPatterns: DlpCustomPattern[] = [...hostNorm.customPatterns];
	const hostIds = new Set(customPatterns.map((entry) => entry.id));
	for (const entry of repoDlp.customPatterns ?? []) {
		if (hostIds.has(entry.id)) continue;
		hostIds.add(entry.id);
		customPatterns.push(entry);
	}
	const merged: EffectiveDlpPolicy = {
		mode,
		builtin,
		customPatterns,
		allowlistPatterns: hostNorm.allowlistPatterns,
	};
	const changed = JSON.stringify(merged) !== JSON.stringify(hostNorm);
	return { value: merged, tier: changed ? "repo" : "host" };
}


function normalizeTelemetry(telemetry: EffectiveTelemetryPolicy): EffectiveTelemetryPolicy {
	return {
		...(telemetry.endpoint ? { endpoint: telemetry.endpoint } : {}),
		...(telemetry.tracesEndpoint ? { tracesEndpoint: telemetry.tracesEndpoint } : {}),
		...(telemetry.metricsEndpoint ? { metricsEndpoint: telemetry.metricsEndpoint } : {}),
		...(telemetry.serviceName ? { serviceName: telemetry.serviceName } : {}),
		...(telemetry.headers && Object.keys(telemetry.headers).length > 0
			? { headers: { ...telemetry.headers } }
			: {}),
	};
}

/**
 * Telemetry is host-tier only. A repo-tier document containing `telemetry` is
 * rejected at load time; this merge guards direct callers too by ignoring any
 * repo-tier telemetry so an untrusted repository can never contribute it.
 */
function mergeTelemetryPolicy(
	hostDoc: PolicyDocument | undefined,
): PolicyRule<EffectiveTelemetryPolicy> | undefined {
	if (!hostDoc?.telemetry) return undefined;
	return { value: normalizeTelemetry(hostDoc.telemetry), tier: "host" };
}

/** Model patterns match case-insensitively, so their allow/deny set keys do too. */
const modelKey = (item: string): string => item.trim().toLowerCase();

/**
 * Monotonically merge host and repo documents: the repo tier may tighten a
 * host ceiling/floor but can never loosen it. Every effective rule carries the
 * tier provenance that owns it.
 */
export function mergePolicies(
	hostDoc?: PolicyDocument | null,
	repoDoc?: PolicyDocument | null,
	meta: Partial<Pick<EffectivePolicy, "hostPath" | "repoPath" | "repoRoot" | "present">> = {},
): EffectivePolicy {
	const host = hostDoc ?? undefined;
	const repo = repoDoc ?? undefined;

	const minSandbox = mergeRuleMax(
		host && asRule(host.minSandbox, "host"),
		repo && asRule(repo.minSandbox, "repo"),
		(a, b) => SANDBOX_RANK[a] - SANDBOX_RANK[b],
	);
	const minSandboxForWrites = mergeRuleMax(
		host && asRule(host.minSandboxForWrites, "host"),
		repo && asRule(repo.minSandboxForWrites, "repo"),
		(a, b) => SANDBOX_RANK[a] - SANDBOX_RANK[b],
	);
	const allowSandboxNetwork = mergeBoolAnd(
		host && asRule(host.allowSandboxNetwork, "host"),
		repo && asRule(repo.allowSandboxNetwork, "repo"),
	);
	const requiredGitModeForWrites = mergeRuleMax(
		host && asRule(host.requiredGitModeForWrites, "host"),
		repo && asRule(repo.requiredGitModeForWrites, "repo"),
		(a, b) => GIT_MODE_RANK[a] - GIT_MODE_RANK[b],
	);
	const allowedGitModes = mergeGitModeListAllowlist(
		host && asRule(host.allowedGitModes, "host"),
		repo && asRule(repo.allowedGitModes, "repo"),
	);
	const deniedGitModes = mergeGitModeListDenylist(
		host && asRule(host.deniedGitModes, "host"),
		repo && asRule(repo.deniedGitModes, "repo"),
	);
	const allowedModels = mergeModelAllowlist(
		host && asRule(host.allowedModels, "host"),
		repo && asRule(repo.allowedModels, "repo"),
	);
	const deniedModels = mergeDenylist(
		host && asRule(host.deniedModels, "host"),
		repo && asRule(repo.deniedModels, "repo"),
		modelKey,
	);
	const allowedTools = mergeAllowlist(
		host && asRule(host.allowedTools, "host"),
		repo && asRule(repo.allowedTools, "repo"),
	);
	const deniedTools = mergeDenylist(
		host && asRule(host.deniedTools, "host"),
		repo && asRule(repo.deniedTools, "repo"),
	);
	const maxTimeoutMs = mergeRuleMin(
		host && asRule(host.maxTimeoutMs, "host"),
		repo && asRule(repo.maxTimeoutMs, "repo"),
	);
	const maxCostUsd = mergeRuleMin(
		host && asRule(host.maxCostUsd, "host"),
		repo && asRule(repo.maxCostUsd, "repo"),
	);
	const maxConcurrency = mergeRuleMin(
		host && asRule(host.maxConcurrency, "host"),
		repo && asRule(repo.maxConcurrency, "repo"),
	);
	const maxDepth = mergeRuleMin(
		host && asRule(host.maxDepth, "host"),
		repo && asRule(repo.maxDepth, "repo"),
	);
	const maxRunCostUsd = mergeRuleMin(
		host && asRule(host.maxRunCostUsd, "host"),
		repo && asRule(repo.maxRunCostUsd, "repo"),
	);
	const maxTokens = mergeRuleMin(
		host && asRule(host.maxTokens, "host"),
		repo && asRule(repo.maxTokens, "repo"),
	);
	const deniedReadPaths = mergeDenylist(
		host && asRule(host.deniedReadPaths, "host"),
		repo && asRule(repo.deniedReadPaths, "repo"),
	);
	const deniedWritePaths = mergeDenylist(
		host && asRule(host.deniedWritePaths, "host"),
		repo && asRule(repo.deniedWritePaths, "repo"),
	);
	const dlp = mergeDlpPolicy(host, repo);
	const telemetry = mergeTelemetryPolicy(host);

	const provenance: Partial<Record<PolicyRuleKey, PolicyTier>> = {};
	const rules: Array<[PolicyRuleKey, PolicyRule<unknown> | undefined]> = [
		["minSandbox", minSandbox],
		["minSandboxForWrites", minSandboxForWrites],
		["allowSandboxNetwork", allowSandboxNetwork],
		["requiredGitModeForWrites", requiredGitModeForWrites],
		["allowedGitModes", allowedGitModes],
		["deniedGitModes", deniedGitModes],
		["allowedModels", allowedModels],
		["deniedModels", deniedModels],
		["allowedTools", allowedTools],
		["deniedTools", deniedTools],
		["maxTimeoutMs", maxTimeoutMs],
		["maxCostUsd", maxCostUsd],
		["maxConcurrency", maxConcurrency],
		["maxDepth", maxDepth],
		["maxRunCostUsd", maxRunCostUsd],
		["maxTokens", maxTokens],
		["deniedReadPaths", deniedReadPaths],
		["deniedWritePaths", deniedWritePaths],
		["dlp", dlp],
		["telemetry", telemetry],
	];
	for (const [key, rule] of rules) {
		if (rule) provenance[key] = rule.tier;
	}

	return {
		hostPath: meta.hostPath ?? "",
		repoPath: meta.repoPath ?? "",
		repoRoot: meta.repoRoot ?? "",
		present: meta.present ?? { host: hostDoc !== undefined && hostDoc !== null, repo: repoDoc !== undefined && repoDoc !== null },
		active: rules.some(([, rule]) => rule !== undefined),
		provenance,
		...(minSandbox ? { minSandbox } : {}),
		...(minSandboxForWrites ? { minSandboxForWrites } : {}),
		...(allowSandboxNetwork ? { allowSandboxNetwork } : {}),
		...(requiredGitModeForWrites ? { requiredGitModeForWrites } : {}),
		...(allowedGitModes ? { allowedGitModes } : {}),
		...(deniedGitModes ? { deniedGitModes } : {}),
		...(allowedModels ? { allowedModels } : {}),
		...(deniedModels ? { deniedModels } : {}),
		...(allowedTools ? { allowedTools } : {}),
		...(deniedTools ? { deniedTools } : {}),
		...(maxTimeoutMs ? { maxTimeoutMs } : {}),
		...(maxCostUsd ? { maxCostUsd } : {}),
		...(maxConcurrency ? { maxConcurrency } : {}),
		...(maxDepth ? { maxDepth } : {}),
		...(maxRunCostUsd ? { maxRunCostUsd } : {}),
		...(maxTokens ? { maxTokens } : {}),
		...(deniedReadPaths ? { deniedReadPaths } : {}),
		...(deniedWritePaths ? { deniedWritePaths } : {}),
		...(dlp ? { dlp } : {}),
		...(telemetry ? { telemetry } : {}),
	};
}
