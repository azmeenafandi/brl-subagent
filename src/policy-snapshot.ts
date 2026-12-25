// Purpose: Policy application audit snapshots and result-note formatting.

import type { EvaluatedDispatch, PolicyApplication, RunPolicySnapshot } from "./policy-schema";

/** Build the additive audit snapshot recorded on a SubagentRun. */
export function buildRunPolicySnapshot(input: {
	model?: string;
	effective: EvaluatedDispatch;
}): RunPolicySnapshot {
	const { effective } = input;
	return {
		applied: effective.applied.map((entry) => ({ ...entry })),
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
		},
	};
}

/** Format adopted policy entries for result surfacing (empty when nothing was adopted). */
export function formatPolicyApplicationNote(applied: readonly PolicyApplication[]): string {
	if (applied.length === 0) return "";
	const lines = applied.map((entry) => {
		const value = Array.isArray(entry.value)
			? entry.value.join(", ")
			: typeof entry.value === "string"
				? entry.value
				: String(entry.value);
		return `- ${entry.rule} (${entry.tier}): ${value}`;
	});
	return `\n\n[policy applied]\n${lines.join("\n")}`;
}
