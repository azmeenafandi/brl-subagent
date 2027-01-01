// Purpose: Policy application audit snapshots, inspection formatting, and result-note formatting.

import type { LoadPolicyResult } from "./policy-loader";
import type {
	EffectivePolicy,
	EffectiveTelemetryPolicy,
	EvaluatedDispatch,
	PolicyApplication,
	PolicyRule,
	PolicyRuleKey,
	RunPolicySnapshot,
} from "./policy-schema";

/** Redact host-policy telemetry header values before any snapshot/inspection output. */
export function sanitizeTelemetryForOutput(telemetry: EffectiveTelemetryPolicy): EffectiveTelemetryPolicy {
	const { headers, ...rest } = telemetry;
	if (!headers || Object.keys(headers).length === 0) return { ...rest };
	const redacted: Record<string, string> = {};
	for (const key of Object.keys(headers).sort()) redacted[key] = "[REDACTED]";
	return { ...rest, headers: redacted };
}

function formatRuleValue(value: unknown): string {
	if (Array.isArray(value)) return value.join(", ");
	if (typeof value === "object" && value !== null) return JSON.stringify(value);
	return String(value);
}

function activeRuleLines(policy: EffectivePolicy): string[] {
	const entries: Array<[PolicyRuleKey, PolicyRule<unknown> | undefined]> = [
		["minSandbox", policy.minSandbox],
		["minSandboxForWrites", policy.minSandboxForWrites],
		["allowSandboxNetwork", policy.allowSandboxNetwork],
		["requiredGitModeForWrites", policy.requiredGitModeForWrites],
		["allowedGitModes", policy.allowedGitModes],
		["deniedGitModes", policy.deniedGitModes],
		["allowedModels", policy.allowedModels],
		["deniedModels", policy.deniedModels],
		["allowedTools", policy.allowedTools],
		["deniedTools", policy.deniedTools],
		["maxTimeoutMs", policy.maxTimeoutMs],
		["maxCostUsd", policy.maxCostUsd],
		["maxConcurrency", policy.maxConcurrency],
		["maxDepth", policy.maxDepth],
		["maxRunCostUsd", policy.maxRunCostUsd],
		["maxTokens", policy.maxTokens],
		["deniedReadPaths", policy.deniedReadPaths],
		["deniedWritePaths", policy.deniedWritePaths],
		["dlp", policy.dlp],
		["telemetry", policy.telemetry],
	];
	const lines: string[] = [];
	for (const [key, rule] of entries) {
		if (!rule) continue;
		const value = key === "telemetry" ? sanitizeTelemetryForOutput(rule.value as EffectiveTelemetryPolicy) : rule.value;
		lines.push(`  ${key}: ${formatRuleValue(value)} [${rule.tier}]`);
	}
	return lines;
}

/** Build the additive audit snapshot recorded on a SubagentRun. */
export function buildRunPolicySnapshot(input: {
	model?: string;
	effective: EvaluatedDispatch;
}): RunPolicySnapshot {
	const { effective } = input;
	return {
		applied: effective.applied.map((entry) => ({
			...entry,
			...(entry.rule === "telemetry"
				? { value: sanitizeTelemetryForOutput(entry.value as EffectiveTelemetryPolicy) }
				: {}),
		})),
		effective: {
			sandbox: effective.sandbox,
			sandboxNetwork: effective.sandboxNetwork,
			gitMode: effective.gitMode,
			...(effective.timeout !== undefined ? { timeout: effective.timeout } : {}),
			...(effective.toolOptions?.tools !== undefined
				? { tools: [...effective.toolOptions.tools] }
				: {}),
			...(input.model ? { model: input.model } : {}),
			...(effective.limits.maxCostUsd ? { maxCostUsd: effective.limits.maxCostUsd.value } : {}),
			...(effective.limits.maxConcurrency
				? { maxConcurrency: effective.limits.maxConcurrency.value }
				: {}),
			...(effective.limits.maxDepth ? { maxDepth: effective.limits.maxDepth.value } : {}),
			...(effective.limits.maxTimeoutMs ? { maxTimeoutMs: effective.limits.maxTimeoutMs.value } : {}),
			...(effective.limits.maxRunCostUsd
				? { maxRunCostUsd: effective.maxRunCostUsd ?? effective.limits.maxRunCostUsd.value }
				: effective.maxRunCostUsd !== undefined
					? { maxRunCostUsd: effective.maxRunCostUsd }
					: {}),
			...(effective.limits.maxTokens
				? { maxTokens: effective.maxTokens ?? effective.limits.maxTokens.value }
				: effective.maxTokens !== undefined
					? { maxTokens: effective.maxTokens }
					: {}),
			...(effective.deniedReadPaths ? { deniedReadPaths: [...effective.deniedReadPaths] } : {}),
			...(effective.deniedWritePaths ? { deniedWritePaths: [...effective.deniedWritePaths] } : {}),
			...(effective.dlp ? { dlp: effective.dlp } : {}),
			...(effective.telemetry ? { telemetry: sanitizeTelemetryForOutput(effective.telemetry) } : {}),
		},
	};
}

function formatAppliedEntry(entry: PolicyApplication): string {
	const value =
		entry.rule === "telemetry"
			? sanitizeTelemetryForOutput(entry.value as EffectiveTelemetryPolicy)
			: entry.value;
	return `${entry.rule} (${entry.tier}): ${formatRuleValue(value)}`;
}

/** Format adopted policy entries for result surfacing (empty when nothing was adopted). */
export function formatPolicyApplicationNote(applied: readonly PolicyApplication[]): string {
	if (applied.length === 0) return "";
	const lines = applied.map((entry) => `- ${formatAppliedEntry(entry)}`);
	return `\n\n[policy applied]\n${lines.join("\n")}`;
}

/** One-line summary of applied policy rules, or "" when none were applied. */
export function formatPolicySummaryLine(applied: readonly PolicyApplication[]): string {
	if (applied.length === 0) return "";
	return `Policy applied: ${applied.map(formatAppliedEntry).join("; ")}`;
}

/** Compact live token for the config-menu row: None | Active (N rules) | Invalid. */
export function formatPolicyMenuSummary(result: LoadPolicyResult): string {
	if (!result.ok) return "Invalid";
	const count = activeRuleLines(result.policy).length;
	if (count === 0) return "None";
	return `Active (${count} ${count === 1 ? "rule" : "rules"})`;
}

export interface PolicyInspectionPaths {
	hostPath: string;
	repoPath: string;
}

function tierPathLines(
	present: { host: boolean; repo: boolean },
	paths: PolicyInspectionPaths,
): string[] {
	return [
		`Host policy: ${paths.hostPath} (${present.host ? "present" : "absent"})`,
		`Repo policy: ${paths.repoPath} (${present.repo ? "present" : "absent"})`,
	];
}

/** Render the /brl-subagent policy modal lines for one fresh load result. */
export function formatPolicyInspection(
	result: LoadPolicyResult,
	paths: PolicyInspectionPaths,
): string[] {
	if (!result.ok) {
		return [
			...tierPathLines(result.present, paths),
			"",
			`Policy invalid — failed closed at the ${result.tier} tier`,
			`Tier: ${result.tier}`,
			`Path: ${result.path}`,
			`Error: ${result.error}`,
		];
	}
	const policy = result.policy;
	const lines = [...tierPathLines(policy.present, paths), ""];
	const rules = activeRuleLines(policy);
	if (rules.length === 0) {
		lines.push("Effective policy: unconstrained (no active rules)");
	} else {
		const label = rules.length === 1 ? "rule" : "rules";
		lines.push(`Effective policy (${rules.length} active ${label}):`, ...rules);
	}
	return lines;
}
