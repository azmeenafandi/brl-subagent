// Purpose: Policy schema types, constants, and strict v1 document validation.

import { isGitMode, isSandboxMode, type GitMode, type SandboxMode, type SubagentToolOptions } from "./types";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export const POLICY_VERSION = 1 as const;

export type PolicyTier = "host" | "repo";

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
	| "maxDepth";

export interface PolicyDocument {
	version: typeof POLICY_VERSION;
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
}

export interface PolicyExplicitFlags {
	sandbox: boolean;
	sandboxNetwork: boolean;
	gitMode: boolean;
	timeout: boolean;
	tools: boolean;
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
	};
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

const POLICY_KEYS = new Set<string>([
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

// ---------------------------------------------------------------------------
// Schema validation (v1, strict)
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

/**
 * Validate a parsed policy document against schema v1. Unknown top-level keys,
 * a missing/wrong version, and any type/range defect are errors (fail closed).
 */
export function validatePolicyDocument(raw: unknown): ValidatePolicyResult {
	if (!isPlainObject(raw)) {
		return { ok: false, error: "policy document must be a JSON object" };
	}
	const errors: string[] = [];
	for (const key of Object.keys(raw)) {
		if (!POLICY_KEYS.has(key)) errors.push(`unknown top-level key "${key}"`);
	}
	if (raw.version !== POLICY_VERSION) {
		errors.push(`version must be ${POLICY_VERSION} (got ${JSON.stringify(raw.version)})`);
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

	if (errors.length > 0) return { ok: false, error: errors.join("; ") };
	const doc: PolicyDocument = {
		version: POLICY_VERSION,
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
	};
	return { ok: true, doc };
}
