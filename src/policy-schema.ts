// Purpose: Policy schema types, constants, and strict v1/v2 document validation.

import { isGitMode, isSandboxMode, type GitMode, type SandboxMode, type SubagentToolOptions } from "./types";
import { validateDlpConfig, type EffectiveDlpPolicy, type DlpCustomPattern } from "./dlp";
import { validateGlobPattern } from "./policy-glob";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export const POLICY_VERSION_V1 = 1 as const;
export const POLICY_VERSION_V2 = 2 as const;
/** The newest supported policy document version. */
export const POLICY_VERSION = POLICY_VERSION_V2;
export type PolicyVersion = 1 | 2;

export type PolicyTier = "host" | "repo";

export interface TelemetryPolicy {
	endpoint?: string;
	tracesEndpoint?: string;
	metricsEndpoint?: string;
	serviceName?: string;
	headers?: Record<string, string>;
}

/** Merged, serializable effective telemetry policy carried on EffectivePolicy. */
export type EffectiveTelemetryPolicy = TelemetryPolicy;

export type PolicyRuleKey =
	| "minSandbox"
	| "minSandboxForWrites"
	| "allowSandboxNetwork"
	| "requiredGitModeForWrites"
	| "allowedGitModes"
	| "deniedGitModes"
	| "allowedModels"
	| "deniedModels"
	| "allowedTools"
	| "deniedTools"
	| "maxTimeoutMs"
	| "maxCostUsd"
	| "maxConcurrency"
	| "maxDepth"
	| "maxRunCostUsd"
	| "maxTokens"
	| "deniedReadPaths"
	| "deniedWritePaths"
	| "dlp"
	| "telemetry";

export interface PolicyDocument {
	version: PolicyVersion;
	// v1 keys
	minSandbox?: SandboxMode;
	minSandboxForWrites?: SandboxMode;
	allowSandboxNetwork?: boolean;
	requiredGitModeForWrites?: "branch" | "worktree";
	allowedGitModes?: GitMode[];
	deniedGitModes?: GitMode[];
	allowedModels?: string[];
	deniedModels?: string[];
	allowedTools?: string[];
	deniedTools?: string[];
	maxTimeoutMs?: number;
	maxCostUsd?: number;
	maxConcurrency?: number;
	maxDepth?: number;
	// v2 keys
	maxRunCostUsd?: number;
	maxTokens?: number;
	deniedReadPaths?: string[];
	deniedWritePaths?: string[];
	dlp?: {
		mode: "audit" | "redact" | "block";
		builtin?: boolean;
		customPatterns?: DlpCustomPattern[];
		allowlistPatterns?: string[];
	};
	telemetry?: TelemetryPolicy;
}

export interface PolicyRule<T> {
	value: T;
	tier: PolicyTier;
}

export interface EffectivePolicy {
	hostPath: string;
	repoPath: string;
	repoRoot: string;
	present: { host: boolean; repo: boolean };
	active: boolean;
	provenance: Partial<Record<PolicyRuleKey, PolicyTier>>;
	minSandbox?: PolicyRule<SandboxMode>;
	minSandboxForWrites?: PolicyRule<SandboxMode>;
	allowSandboxNetwork?: PolicyRule<boolean>;
	requiredGitModeForWrites?: PolicyRule<"branch" | "worktree">;
	allowedGitModes?: PolicyRule<GitMode[]>;
	deniedGitModes?: PolicyRule<GitMode[]>;
	allowedModels?: PolicyRule<string[]>;
	deniedModels?: PolicyRule<string[]>;
	allowedTools?: PolicyRule<string[]>;
	deniedTools?: PolicyRule<string[]>;
	maxTimeoutMs?: PolicyRule<number>;
	maxCostUsd?: PolicyRule<number>;
	maxConcurrency?: PolicyRule<number>;
	maxDepth?: PolicyRule<number>;
	maxRunCostUsd?: PolicyRule<number>;
	maxTokens?: PolicyRule<number>;
	deniedReadPaths?: PolicyRule<string[]>;
	deniedWritePaths?: PolicyRule<string[]>;
	dlp?: PolicyRule<EffectiveDlpPolicy>;
	telemetry?: PolicyRule<EffectiveTelemetryPolicy>;
}

export interface PolicyExplicitFlags {
	sandbox: boolean;
	sandboxNetwork: boolean;
	gitMode: boolean;
	timeout: boolean;
	tools: boolean;
	maxRunCostUsd: boolean;
	maxTokens: boolean;
}

export interface PolicyApplication {
	rule: PolicyRuleKey;
	tier: PolicyTier;
	value: unknown;
}

export interface RunPolicySnapshot {
	applied: PolicyApplication[];
	effective: {
		sandbox?: SandboxMode;
		sandboxNetwork?: boolean;
		gitMode?: GitMode;
		timeout?: number;
		tools?: string[];
		model?: string;
		maxCostUsd?: number;
		maxConcurrency?: number;
		maxDepth?: number;
		maxTimeoutMs?: number;
		maxRunCostUsd?: number;
		maxTokens?: number;
		deniedReadPaths?: string[];
		deniedWritePaths?: string[];
		dlp?: EffectiveDlpPolicy;
		telemetry?: EffectiveTelemetryPolicy;
	};
}

export interface EvaluatedDispatch {
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	gitModeExplicit: boolean;
	timeout: number | undefined;
	toolOptions: SubagentToolOptions | undefined;
	hasWriteCapability: boolean;
	applied: PolicyApplication[];
	provenance: Partial<Record<PolicyRuleKey, PolicyTier>>;
	limits: {
		maxCostUsd?: PolicyRule<number>;
		maxConcurrency?: PolicyRule<number>;
		maxDepth?: PolicyRule<number>;
		maxTimeoutMs?: PolicyRule<number>;
		maxRunCostUsd?: PolicyRule<number>;
		maxTokens?: PolicyRule<number>;
	};
	/** Effective per-run budget ceilings (explicit caller value or policy-adopted). */
	maxRunCostUsd?: number;
	maxTokens?: number;
	/** Effective Policy v2 runtime rules (host/repo merged). */
	deniedReadPaths?: string[];
	deniedWritePaths?: string[];
	dlp?: EffectiveDlpPolicy;
	telemetry?: EffectiveTelemetryPolicy;
	/** Set when policy chose the effective gitMode (not merely accepted an explicit one). */
	gitModeRule?: { rule: PolicyRuleKey; tier: PolicyTier };
	/** Policy attribution retained so callers can record/format the result. */
	policy: EffectivePolicy;
}

export type PolicyEvaluationResult =
	| { ok: true; effective: EvaluatedDispatch }
	| { ok: false; error: string; tier: PolicyTier; rule: PolicyRuleKey };

export interface ValidatePolicyResult {
	ok: boolean;
	doc?: PolicyDocument;
	error?: string;
}

export const DEFAULT_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
export const WRITE_CAPABILITY_TOOLS = ["write", "edit", "bash"] as const;
export const BUILTIN_TOOL_SET = new Set<string>(DEFAULT_BUILTIN_TOOLS);
/** Sentinel member added by effectiveToolset when noBuiltinTools leaves unenumerable extension/custom tools. */
export const OPAQUE_EXTENSION_TOOLS = "*" as const;

export const SANDBOX_RANK: Record<SandboxMode, number> = { none: 0, os: 1, docker: 2 };
export const GIT_MODE_RANK: Record<GitMode, number> = { none: 0, branch: 1, worktree: 2 };

const V1_POLICY_KEYS = new Set<string>([
	"version",
	"minSandbox",
	"minSandboxForWrites",
	"allowSandboxNetwork",
	"requiredGitModeForWrites",
	"allowedGitModes",
	"deniedGitModes",
	"allowedModels",
	"deniedModels",
	"allowedTools",
	"deniedTools",
	"maxTimeoutMs",
	"maxCostUsd",
	"maxConcurrency",
	"maxDepth",
]);

const V2_ONLY_POLICY_KEYS = new Set<string>([
	"maxRunCostUsd",
	"maxTokens",
	"deniedReadPaths",
	"deniedWritePaths",
	"dlp",
	"telemetry",
]);

const POLICY_KEYS = new Set<string>([...V1_POLICY_KEYS, ...V2_ONLY_POLICY_KEYS]);

// ---------------------------------------------------------------------------
// Schema validation (strict v1/v2)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringArrayField(
	raw: Record<string, unknown>,
	key: string,
	errors: string[],
	check: (item: string, index: number) => string | undefined,
): string[] | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		errors.push(`${key} must be an array of strings`);
		return undefined;
	}
	const out: string[] = [];
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (typeof item !== "string") {
			errors.push(`${key}[${i}] must be a string`);
			continue;
		}
		const defect = check(item, i);
		if (defect) {
			errors.push(`${key}[${i}] ${defect}`);
			continue;
		}
		out.push(item);
	}
	return out;
}

function validateEnumField<T extends string>(
	raw: Record<string, unknown>,
	key: string,
	allowed: readonly T[],
	errors: string[],
): T | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
		errors.push(`${key} must be one of: ${allowed.join(", ")}`);
		return undefined;
	}
	return value as T;
}

function isValidModelPattern(pattern: string): boolean {
	if (pattern.length === 0 || /\s/.test(pattern)) return false;
	const idx = pattern.indexOf("/");
	if (idx <= 0 || idx === pattern.length - 1) return false;
	const provider = pattern.slice(0, idx);
	const model = pattern.slice(idx + 1);
	if (provider.length === 0 || model.length === 0) return false;
	if (provider.includes("*")) return false;
	if (model !== "*" && model.includes("*")) return false;
	return true;
}

function validateBooleanField(
	raw: Record<string, unknown>,
	key: string,
	errors: string[],
): boolean | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		errors.push(`${key} must be a boolean`);
		return undefined;
	}
	return value;
}

function validatePositiveIntegerField(
	raw: Record<string, unknown>,
	key: string,
	errors: string[],
	allowZero: boolean,
): number | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	const min = allowZero ? 0 : 1;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		errors.push(`${key} must be a ${allowZero ? "non-negative" : "positive"} integer`);
		return undefined;
	}
	return value;
}

function validatePositiveNumberField(
	raw: Record<string, unknown>,
	key: string,
	errors: string[],
): number | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		errors.push(`${key} must be a positive finite number`);
		return undefined;
	}
	return value;
}

const TELEMETRY_KEYS = new Set<string>([
	"endpoint",
	"tracesEndpoint",
	"metricsEndpoint",
	"serviceName",
	"headers",
]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function validateTelemetryUrlField(
	raw: Record<string, unknown>,
	key: string,
	errors: string[],
): string | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		errors.push(`telemetry.${key} must be a non-empty URL string`);
		return undefined;
	}
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			errors.push(`telemetry.${key} must use http or https`);
			return undefined;
		}
	} catch {
		errors.push(`telemetry.${key} must be a valid absolute URL`);
		return undefined;
	}
	return value;
}

function validateTelemetryConfig(
	raw: unknown,
	errors: string[],
): EffectiveTelemetryPolicy | undefined {
	if (!isPlainObject(raw)) {
		errors.push("telemetry must be an object");
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!TELEMETRY_KEYS.has(key)) errors.push(`telemetry has unknown key \"${key}\"`);
	}
	const before = errors.length;
	const endpoint = validateTelemetryUrlField(raw, "endpoint", errors);
	const tracesEndpoint = validateTelemetryUrlField(raw, "tracesEndpoint", errors);
	const metricsEndpoint = validateTelemetryUrlField(raw, "metricsEndpoint", errors);
	let serviceName: string | undefined;
	if (raw.serviceName !== undefined) {
		if (typeof raw.serviceName !== "string" || raw.serviceName.trim().length === 0) {
			errors.push("telemetry.serviceName must be a non-empty string");
		} else if (/[\u0000-\u001f\u007f]/.test(raw.serviceName)) {
			errors.push("telemetry.serviceName must not contain control characters");
		} else {
			serviceName = raw.serviceName;
		}
	}
	let headers: Record<string, string> | undefined;
	if (raw.headers !== undefined) {
		if (!isPlainObject(raw.headers)) {
			errors.push("telemetry.headers must be an object of string values");
		} else {
			const out: Record<string, string> = {};
			for (const [key, value] of Object.entries(raw.headers)) {
				if (!HEADER_NAME_RE.test(key)) {
					errors.push(`telemetry.headers has invalid header name \"${key}\"`);
					continue;
				}
				if (typeof value !== "string" || /[\r\n\u0000]/.test(value)) {
					errors.push(`telemetry.headers.${key} must be a single-line string value`);
					continue;
				}
				out[key] = value;
			}
			if (Object.keys(out).length > 0) headers = out;
		}
	}
	if (errors.length > before) return undefined;
	return {
		...(endpoint ? { endpoint } : {}),
		...(tracesEndpoint ? { tracesEndpoint } : {}),
		...(metricsEndpoint ? { metricsEndpoint } : {}),
		...(serviceName ? { serviceName } : {}),
		...(headers ? { headers } : {}),
	};
}

/**
 * Validate a parsed policy document against schema v1 or v2. Unknown top-level
 * keys, v2-only keys in a v1 document, a missing/wrong version, and any
 * type/range defect are errors (fail closed). Repo-tier `dlp.allowlistPatterns`
 * and `telemetry` are rejected at load time so an untrusted repository cannot
 * suppress redaction or redirect telemetry to an attacker-controlled collector.
 */
export function validatePolicyDocument(
	raw: unknown,
	options: { tier?: PolicyTier } = {},
): ValidatePolicyResult {
	if (!isPlainObject(raw)) {
		return { ok: false, error: "policy document must be a JSON object" };
	}
	const errors: string[] = [];
	const version = raw.version;
	const versionValid = version === POLICY_VERSION_V1 || version === POLICY_VERSION_V2;
	if (!versionValid) {
		errors.push(`version must be 1 or 2 (got ${JSON.stringify(raw.version)})`);
	}
	const allowedKeys = version === POLICY_VERSION_V1 ? V1_POLICY_KEYS : POLICY_KEYS;
	for (const key of Object.keys(raw)) {
		if (!allowedKeys.has(key)) {
			if (version === POLICY_VERSION_V1 && V2_ONLY_POLICY_KEYS.has(key)) {
				errors.push(`unknown top-level key "${key}" in policy version 1 (requires version 2)`);
			} else {
				errors.push(`unknown top-level key "${key}"`);
			}
		}
	}
	if (options.tier === "repo" && Object.prototype.hasOwnProperty.call(raw, "telemetry")) {
		errors.push("telemetry is permitted at the host tier only");
	}

	const minSandbox = validateEnumField(raw, "minSandbox", ["none", "os", "docker"] as const, errors);
	const minSandboxForWrites = validateEnumField(raw, "minSandboxForWrites", ["none", "os", "docker"] as const, errors);
	const allowSandboxNetwork = validateBooleanField(raw, "allowSandboxNetwork", errors);
	const requiredGitModeForWrites = validateEnumField(
		raw,
		"requiredGitModeForWrites",
		["branch", "worktree"] as const,
		errors,
	);
	const allowedGitModes = validateStringArrayField(raw, "allowedGitModes", errors, (item) =>
		isGitMode(item) ? undefined : "must be one of: none, branch, worktree",
	) as GitMode[] | undefined;
	const deniedGitModes = validateStringArrayField(raw, "deniedGitModes", errors, (item) =>
		isGitMode(item) ? undefined : "must be one of: none, branch, worktree",
	) as GitMode[] | undefined;
	const allowedModels = validateStringArrayField(raw, "allowedModels", errors, (item) =>
		isValidModelPattern(item) ? undefined : 'must be "provider/id" or "provider/*"',
	);
	const deniedModels = validateStringArrayField(raw, "deniedModels", errors, (item) =>
		isValidModelPattern(item) ? undefined : 'must be "provider/id" or "provider/*"',
	);
	const allowedTools = validateStringArrayField(raw, "allowedTools", errors, (item) =>
		item.trim().length > 0 && item.trim() === item ? undefined : "must be a non-empty tool name",
	);
	const deniedTools = validateStringArrayField(raw, "deniedTools", errors, (item) =>
		item.trim().length > 0 && item.trim() === item ? undefined : "must be a non-empty tool name",
	);
	const maxTimeoutMs = validatePositiveIntegerField(raw, "maxTimeoutMs", errors, false);
	const maxCostUsd = validatePositiveNumberField(raw, "maxCostUsd", errors);
	const maxConcurrency = validatePositiveIntegerField(raw, "maxConcurrency", errors, false);
	const maxDepth = validatePositiveIntegerField(raw, "maxDepth", errors, true);

	const isV2 = version === POLICY_VERSION_V2;
	let maxRunCostUsd: number | undefined;
	let maxTokens: number | undefined;
	let deniedReadPaths: string[] | undefined;
	let deniedWritePaths: string[] | undefined;
	let dlp: PolicyDocument["dlp"];
	let telemetry: PolicyDocument["telemetry"];
	if (isV2) {
		maxRunCostUsd = validatePositiveNumberField(raw, "maxRunCostUsd", errors);
		maxTokens = validatePositiveIntegerField(raw, "maxTokens", errors, false);
		deniedReadPaths = validateStringArrayField(raw, "deniedReadPaths", errors, (item) =>
			validateGlobPattern(item),
		);
		if (deniedReadPaths && deniedReadPaths.length === 0) deniedReadPaths = undefined;
		deniedWritePaths = validateStringArrayField(raw, "deniedWritePaths", errors, (item) =>
			validateGlobPattern(item),
		);
		if (deniedWritePaths && deniedWritePaths.length === 0) deniedWritePaths = undefined;
		if (raw.dlp !== undefined) {
			const validated = validateDlpConfig(raw.dlp, { ...(options.tier ? { tier: options.tier } : {}) });
			if (!validated.ok || !validated.value) {
				errors.push(validated.error ?? "dlp is invalid");
			} else {
				dlp = validated.value;
			}
		}
		if (raw.telemetry !== undefined) {
			telemetry = validateTelemetryConfig(raw.telemetry, errors);
		}
	}

	if (errors.length > 0) return { ok: false, error: errors.join("; ") };
	const doc: PolicyDocument = {
		version: version as PolicyVersion,
		...(minSandbox !== undefined ? { minSandbox } : {}),
		...(minSandboxForWrites !== undefined ? { minSandboxForWrites } : {}),
		...(allowSandboxNetwork !== undefined ? { allowSandboxNetwork } : {}),
		...(requiredGitModeForWrites !== undefined ? { requiredGitModeForWrites } : {}),
		...(allowedGitModes !== undefined ? { allowedGitModes } : {}),
		...(deniedGitModes !== undefined ? { deniedGitModes } : {}),
		...(allowedModels !== undefined ? { allowedModels } : {}),
		...(deniedModels !== undefined ? { deniedModels } : {}),
		...(allowedTools !== undefined ? { allowedTools } : {}),
		...(deniedTools !== undefined ? { deniedTools } : {}),
		...(maxTimeoutMs !== undefined ? { maxTimeoutMs } : {}),
		...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
		...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
		...(maxDepth !== undefined ? { maxDepth } : {}),
		...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
		...(maxTokens !== undefined ? { maxTokens } : {}),
		...(deniedReadPaths !== undefined ? { deniedReadPaths } : {}),
		...(deniedWritePaths !== undefined ? { deniedWritePaths } : {}),
		...(dlp !== undefined ? { dlp } : {}),
		...(telemetry !== undefined ? { telemetry } : {}),
	};
	return { ok: true, doc };
}
