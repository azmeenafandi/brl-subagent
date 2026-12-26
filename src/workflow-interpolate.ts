// Purpose: Structured output and fail-closed dot-path interpolation for chain and graph workflow task templates.

/** Upstream node output carried into downstream workflow prompt interpolation. */
export interface UpstreamOutput {
	finalOutput: string;
	structuredOutput?: Record<string, unknown>;
}

export type DotPathResult =
	| { ok: true; value: string }
	| { ok: false; reason: string; availableKeys: string[] };

export type InterpolateResult =
	| { ok: true; task: string }
	| { ok: false; error: string };

const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

/** Matches `{previous}` or `{previous.some.0.path}`. */
const CHAIN_PLACEHOLDER_RE = /\{previous(?:\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*))?\}/g;

/** Matches `{nodeId}` or `{nodeId.some.0.path}` where nodeId is word characters. */
const GRAPH_PLACEHOLDER_RE = /\{(\w+)(?:\.([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*))?\}/g;

/**
 * Format a bare `{previous}` or `{<id>}` substitution:
 * pretty-printed `structuredOutput` JSON when present, otherwise raw `finalOutput`.
 */
export function formatBareOutput(upstream: UpstreamOutput): string {
	if (upstream.structuredOutput !== undefined) {
		return JSON.stringify(upstream.structuredOutput, null, 2);
	}
	return upstream.finalOutput;
}

function renderValue(value: unknown): string {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return JSON.stringify(value, null, 2);
}

function topLevelKeys(root: unknown): string[] {
	if (typeof root === "object" && root !== null && !Array.isArray(root)) {
		return Object.keys(root).sort();
	}
	return [];
}

/**
 * Resolve a dot-separated path (object keys and non-negative integer array indices)
 * against a structured output root. Fails closed when any segment is missing or
 * traversal hits a primitive/null, reporting available top-level keys.
 */
export function resolveDotPath(root: unknown, dotPath: string): DotPathResult {
	const availableKeys = topLevelKeys(root);
	if (typeof root !== "object" || root === null) {
		return {
			ok: false,
			reason: `structuredOutput is absent or not an object while resolving ".${dotPath}"`,
			availableKeys,
		};
	}

	const segments = dotPath.split(".");
	let current: unknown = root;
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];
		const traversed = segments.slice(0, i + 1).join(".");
		if (current === null || typeof current !== "object") {
			return {
				ok: false,
				reason: `cannot traverse segment "${segment}" in ".${traversed}" (value is ${current === null ? "null" : typeof current})`,
				availableKeys,
			};
		}
		if (Array.isArray(current)) {
			if (!ARRAY_INDEX_RE.test(segment)) {
				return {
					ok: false,
					reason: `expected non-negative array index at "${segment}" in ".${traversed}"`,
					availableKeys,
				};
			}
			const idx = Number(segment);
			if (idx < 0 || idx >= current.length) {
				return {
					ok: false,
					reason: `array index ${idx} out of bounds (length ${current.length}) at ".${traversed}"`,
					availableKeys,
				};
			}
			current = current[idx];
		} else {
			const obj = current as Record<string, unknown>;
			if (!Object.prototype.hasOwnProperty.call(obj, segment) || obj[segment] === undefined) {
				return {
					ok: false,
					reason: `missing path ".${traversed}"`,
					availableKeys,
				};
			}
			current = obj[segment];
		}
	}

	return { ok: true, value: renderValue(current) };
}

function formatDotPathError(placeholder: string, result: Extract<DotPathResult, { ok: false }>): string {
	const keysText =
		result.availableKeys.length > 0
			? ` Available top-level keys: ${result.availableKeys.join(", ")}.`
			: " No top-level structuredOutput keys are available.";
	return `Failed to interpolate ${placeholder}: ${result.reason}.${keysText}`;
}

/**
 * Interpolate `{previous}` and `{previous.<dot.path>}` placeholders in a chain step template.
 * Dot-path lookups fail closed if `previous` or `structuredOutput` or the requested path is missing.
 */
export function interpolateChainTask(
	template: string,
	previous: UpstreamOutput | undefined,
): InterpolateResult {
	let firstError: string | undefined;
	const task = template.replace(CHAIN_PLACEHOLDER_RE, (match, dotPath: string | undefined) => {
		if (firstError) return match;
		if (dotPath === undefined) {
			return previous ? formatBareOutput(previous) : "";
		}
		if (!previous) {
			firstError = `Failed to interpolate ${match}: no previous step output is available.`;
			return match;
		}
		const resolved = resolveDotPath(previous.structuredOutput, dotPath);
		if (!resolved.ok) {
			firstError = formatDotPathError(match, resolved);
			return match;
		}
		return resolved.value;
	});
	if (firstError) return { ok: false, error: firstError };
	return { ok: true, task };
}

/**
 * Interpolate `{<id>}` and `{<id>.<dot.path>}` placeholders in a graph node template.
 * - Unknown node ids (not in `knownNodeIds`) are left literal so prose braces are preserved.
 * - Bare `{<id>}` substitutes pretty-printed `structuredOutput` JSON when present, else `finalOutput`.
 * - Dot-path `{<id>.<path>}` on a known node fails closed when upstream output or the path is missing.
 */
export function interpolateGraphTask(
	template: string,
	upstreams: ReadonlyMap<string, UpstreamOutput>,
	knownNodeIds: ReadonlySet<string>,
): InterpolateResult {
	let firstError: string | undefined;
	const task = template.replace(GRAPH_PLACEHOLDER_RE, (match, id: string, dotPath: string | undefined) => {
		if (firstError) return match;
		if (!knownNodeIds.has(id)) return match;
		const upstream = upstreams.get(id);
		if (dotPath === undefined) {
			return upstream ? formatBareOutput(upstream) : match;
		}
		if (!upstream) {
			firstError = `Failed to interpolate ${match}: upstream node "${id}" has no completed output.`;
			return match;
		}
		const resolved = resolveDotPath(upstream.structuredOutput, dotPath);
		if (!resolved.ok) {
			firstError = formatDotPathError(match, resolved);
			return match;
		}
		return resolved.value;
	});
	if (firstError) return { ok: false, error: firstError };
	return { ok: true, task };
}
