// Purpose: Declarative policy-as-code: strict v1 schema validation, two-tier loader, monotonic merger, and pre-spawn evaluator.
/**
 * Declarative policy-as-code (issue #704, Milestone 1).
 *
 * Two canonical JSON tiers are loaded fresh on every dispatch (no session cache):
 *   - host/operator: <agentDir>/brl-subagent/policy.json (PI_CODING_AGENT_DIR aware)
 *   - repo:          <repoRoot>/.pi/brl-subagent/policy.json
 *
 * Absent files are unconstrained for that tier. A present file that is unreadable,
 * untrusted, symlink-escaping, schema-invalid, or has an unknown top-level key
 * fails closed before any run/worktree/scratch artifact is created.
 */

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getRepoRoot } from "./git";
import { isPathInsideOrEqual } from "./sandbox-policy";
import { isGitMode, isSandboxMode, type GitMode, type SandboxMode, type SubagentPreset, type SubagentToolOptions } from "./types";
import { DEFAULT_BACKGROUND_DEADLINE_MS } from "./validate";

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

export interface LoadPolicyOptions {
	cwd: string;
	agentDir?: string;
	homeDir?: string;
	repoRoot?: string;
	getRepoRoot?: (cwd: string) => string | undefined;
}

export type LoadPolicyResult =
	| { ok: true; policy: EffectivePolicy }
	| { ok: false; error: string; tier: PolicyTier; path: string };

export const DEFAULT_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
export const WRITE_CAPABILITY_TOOLS = ["write", "edit", "bash"] as const;
const BUILTIN_TOOL_SET = new Set<string>(DEFAULT_BUILTIN_TOOLS);

const SANDBOX_RANK: Record<SandboxMode, number> = { none: 0, os: 1, docker: 2 };
const GIT_MODE_RANK: Record<GitMode, number> = { none: 0, branch: 1, worktree: 2 };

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


// ---------------------------------------------------------------------------
// Two-tier monotonic merge
// ---------------------------------------------------------------------------

function dedupe<T>(items: readonly T[]): T[] {
	const seen = new Set<T>();
	const out: T[] = [];
	for (const item of items) {
		if (seen.has(item)) continue;
		seen.add(item);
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

function mergeAllowlist(
	host: PolicyRule<string[]> | undefined,
	repo: PolicyRule<string[]> | undefined,
): PolicyRule<string[]> | undefined {
	if (!host) return repo ? { value: dedupe(repo.value), tier: "repo" } : undefined;
	if (!repo) return { value: dedupe(host.value), tier: "host" };
	const repoSet = new Set(repo.value);
	const intersection = dedupe(host.value).filter((item) => repoSet.has(item));
	const tier: PolicyTier = intersection.length < dedupe(host.value).length ? "repo" : "host";
	return { value: intersection, tier };
}

function mergeDenylist(
	host: PolicyRule<string[]> | undefined,
	repo: PolicyRule<string[]> | undefined,
): PolicyRule<string[]> | undefined {
	if (!host) return repo ? { value: dedupe(repo.value), tier: "repo" } : undefined;
	if (!repo) return { value: dedupe(host.value), tier: "host" };
	const hostSet = new Set(host.value);
	const added = dedupe(repo.value).some((item) => !hostSet.has(item));
	const tier: PolicyTier = added ? "repo" : "host";
	return { value: dedupe([...host.value, ...repo.value]), tier };
}

function mergeGitModeListAllowlist(
	host: PolicyRule<GitMode[]> | undefined,
	repo: PolicyRule<GitMode[]> | undefined,
): PolicyRule<GitMode[]> | undefined {
	const merged = mergeAllowlist(
		host ? { value: host.value, tier: "host" } : undefined,
		repo ? { value: repo.value, tier: "repo" } : undefined,
	);
	return merged ? { value: merged.value as GitMode[], tier: merged.tier } : undefined;
}

function mergeGitModeListDenylist(
	host: PolicyRule<GitMode[]> | undefined,
	repo: PolicyRule<GitMode[]> | undefined,
): PolicyRule<GitMode[]> | undefined {
	const merged = mergeDenylist(
		host ? { value: host.value, tier: "host" } : undefined,
		repo ? { value: repo.value, tier: "repo" } : undefined,
	);
	return merged ? { value: merged.value as GitMode[], tier: merged.tier } : undefined;
}

function asRule<T>(value: T | undefined, tier: PolicyTier): PolicyRule<T> | undefined {
	return value === undefined ? undefined : { value, tier };
}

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
	const allowedModels = mergeAllowlist(
		host && asRule(host.allowedModels, "host"),
		repo && asRule(repo.allowedModels, "repo"),
	);
	const deniedModels = mergeDenylist(
		host && asRule(host.deniedModels, "host"),
		repo && asRule(repo.deniedModels, "repo"),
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
	};
}

// ---------------------------------------------------------------------------
// Two-tier loader with filesystem trust checks
// ---------------------------------------------------------------------------

function expandTilde(input: string, home: string): string {
	if (input === "~") return home;
	if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2));
	return input;
}

/** Resolve the host/operator agent dir, mirroring Pi's getAgentDir(). */
export function resolveAgentDir(input: { agentDir?: string; homeDir?: string } = {}): string {
	const home = input.homeDir ?? homedir();
	if (input.agentDir !== undefined && input.agentDir !== "") {
		return expandTilde(input.agentDir, home);
	}
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim() !== "") return expandTilde(envDir, home);
	return join(home, ".pi", "agent");
}

export function resolveHostPolicyPath(input: { agentDir?: string; homeDir?: string } = {}): string {
	return join(resolveAgentDir(input), "brl-subagent", "policy.json");
}

export function resolveRepoPolicyPath(
	cwd: string,
	getRoot: (cwd: string) => string | undefined = getRepoRoot,
): { repoRoot: string; path: string } {
	const target = resolve(cwd);
	const root = getRoot(target) ?? target;
	return { repoRoot: root, path: join(root, ".pi", "brl-subagent", "policy.json") };
}

type TierFileResult =
	| { kind: "absent" }
	| { kind: "ok"; text: string }
	| { kind: "rejected"; reason: string };

function errnoCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException | undefined)?.code;
}

function readHostPolicyFile(filePath: string): TierFileResult {
	// Host policy may be a dotfile symlink (Nix/Stow); its resolved target must
	// be a regular file owned by the current user or root with no group/world write bits.
	let lst;
	try {
		lst = lstatSync(filePath);
	} catch (err) {
		if (errnoCode(err) === "ENOENT" || errnoCode(err) === "ENOTDIR") return { kind: "absent" };
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	}
	if (!lst.isSymbolicLink() && !lst.isFile()) {
		return { kind: "rejected", reason: "must be a regular file" };
	}
	let fd: number | undefined;
	try {
		fd = openSync(filePath, fsConstants.O_RDONLY);
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return { kind: "rejected", reason: "resolved target must be a regular file" };
		}
		if (process.platform !== "win32") {
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
				return { kind: "rejected", reason: `untrusted owner uid ${st.uid} (must be current user or root)` };
			}
			if ((st.mode & 0o022) !== 0) {
				return { kind: "rejected", reason: `untrusted permissions 0${(st.mode & 0o777).toString(8)} (group/world writable)` };
			}
		}
		return { kind: "ok", text: readFileSync(fd, "utf8") };
	} catch (err) {
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best-effort close
			}
		}
	}
}

function readRepoPolicyFile(filePath: string, repoRoot: string): TierFileResult {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) return { kind: "rejected", reason: "must be a regular file" };
		let canonicalRoot: string;
		let canonicalFile: string;
		try {
			canonicalRoot = realpathSync(repoRoot);
			canonicalFile = realpathSync(filePath);
		} catch (err) {
			return { kind: "rejected", reason: `cannot resolve policy path inside repository (${err instanceof Error ? err.message : String(err)})` };
		}
		if (!isPathInsideOrEqual(canonicalRoot, canonicalFile)) {
			return { kind: "rejected", reason: `resolves outside repository root "${canonicalRoot}"` };
		}
		return { kind: "ok", text: readFileSync(fd, "utf8") };
	} catch (err) {
		const code = errnoCode(err);
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
		if (code === "ELOOP") return { kind: "rejected", reason: "is a symlink (O_NOFOLLOW)" };
		return { kind: "rejected", reason: `unreadable (${err instanceof Error ? err.message : String(err)})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best-effort close
			}
		}
	}
}

function parseAndValidate(
	tier: PolicyTier,
	path: string,
	text: string,
): { ok: true; doc: PolicyDocument } | { ok: false; error: string; tier: PolicyTier; path: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		return {
			ok: false,
			error: `${tier} policy at "${path}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
			tier,
			path,
		};
	}
	const validated = validatePolicyDocument(parsed);
	if (!validated.ok || !validated.doc) {
		return {
			ok: false,
			error: `${tier} policy at "${path}" is invalid: ${validated.error ?? "schema validation failed"}`,
			tier,
			path,
		};
	}
	return { ok: true, doc: validated.doc };
}

/**
 * Load both policy tiers fresh (no cache) and merge them monotonically.
 * Absent files are unconstrained; present invalid/untrusted files fail closed.
 */
export function loadEffectivePolicy(options: LoadPolicyOptions): LoadPolicyResult {
	const home = options.homeDir ?? homedir();
	const hostPath = resolveHostPolicyPath({ agentDir: options.agentDir, homeDir: home });
	const repo = options.repoRoot
		? { repoRoot: options.repoRoot, path: join(options.repoRoot, ".pi", "brl-subagent", "policy.json") }
		: resolveRepoPolicyPath(options.cwd, options.getRepoRoot ?? getRepoRoot);
	const repoPath = repo.path;

	const hostRead = readHostPolicyFile(hostPath);
	if (hostRead.kind === "rejected") {
		return { ok: false, error: `host policy at "${hostPath}" failed trust check: ${hostRead.reason}`, tier: "host", path: hostPath };
	}
	const repoRead = readRepoPolicyFile(repoPath, repo.repoRoot);
	if (repoRead.kind === "rejected") {
		return { ok: false, error: `repo policy at "${repoPath}" failed trust check: ${repoRead.reason}`, tier: "repo", path: repoPath };
	}

	let hostDoc: PolicyDocument | undefined;
	if (hostRead.kind === "ok") {
		const parsed = parseAndValidate("host", hostPath, hostRead.text);
		if (!parsed.ok) return parsed;
		hostDoc = parsed.doc;
	}
	let repoDoc: PolicyDocument | undefined;
	if (repoRead.kind === "ok") {
		const parsed = parseAndValidate("repo", repoPath, repoRead.text);
		if (!parsed.ok) return parsed;
		repoDoc = parsed.doc;
	}

	const policy = mergePolicies(hostDoc, repoDoc, {
		hostPath,
		repoPath,
		repoRoot: repo.repoRoot,
		present: { host: hostRead.kind === "ok", repo: repoRead.kind === "ok" },
	});
	return { ok: true, policy };
}


// ---------------------------------------------------------------------------
// Pure evaluator
// ---------------------------------------------------------------------------

export function derivePolicyExplicitFlags(
	params: {
		sandbox?: unknown;
		sandboxNetwork?: unknown;
		gitMode?: unknown;
		timeout?: unknown;
		tools?: unknown;
		dryRun?: unknown;
	},
	preset?: Pick<SubagentPreset, "name" | "sandbox" | "sandboxNetwork" | "timeout" | "tools"> | null,
	resolvedDryRun = false,
): PolicyExplicitFlags {
	return {
		sandbox: isSandboxMode(params.sandbox) || preset?.sandbox !== undefined,
		sandboxNetwork: params.sandboxNetwork !== undefined || preset?.sandboxNetwork !== undefined,
		gitMode:
			isGitMode(params.gitMode) ||
			preset?.name === "branch" ||
			preset?.name === "none" ||
			params.dryRun === true ||
			resolvedDryRun,
		timeout: params.timeout !== undefined || preset?.timeout !== undefined,
		tools: params.tools !== undefined || preset?.tools !== undefined,
	};
}

export function effectiveToolset(toolOptions?: SubagentToolOptions): string[] {
	const excluded = new Set(toolOptions?.excludeTools ?? []);
	const noBuiltins = toolOptions?.noBuiltinTools === true;
	const base = toolOptions?.tools !== undefined ? toolOptions.tools : [...DEFAULT_BUILTIN_TOOLS];
	return dedupe(base).filter(
		(tool) => !excluded.has(tool) && !(noBuiltins && BUILTIN_TOOL_SET.has(tool)),
	);
}

export function hasWriteCapability(toolOptions?: SubagentToolOptions): boolean {
	const tools = effectiveToolset(toolOptions);
	return WRITE_CAPABILITY_TOOLS.some((name) => tools.includes(name));
}

function modelPatternMatches(model: string, pattern: string): boolean {
	const modelNorm = model.trim().toLowerCase();
	const patternNorm = pattern.trim().toLowerCase();
	if (patternNorm.endsWith("/*")) {
		const provider = patternNorm.slice(0, -2);
		const modelProvider = modelNorm.split("/")[0] ?? "";
		return modelProvider === provider;
	}
	return modelNorm === patternNorm;
}

function policyViolation(tier: PolicyTier, rule: PolicyRuleKey, detail: string): PolicyEvaluationResult {
	return {
		ok: false,
		error: `Cannot delegate: policy rule '${rule}' (${tier}) ${detail}`,
		tier,
		rule,
	};
}

export function checkPolicyModel(
	policy: EffectivePolicy,
	model: string | undefined,
): { ok: true } | { ok: false; error: string; tier: PolicyTier; rule: PolicyRuleKey } {
	if (!model) return { ok: true };
	if (policy.deniedModels && policy.deniedModels.value.some((pattern) => modelPatternMatches(model, pattern))) {
		const tier = policy.deniedModels.tier;
		return {
			ok: false,
			error: `Cannot delegate: policy rule 'deniedModels' (${tier}) denies model '${model}'`,
			tier,
			rule: "deniedModels",
		};
	}
	if (
		policy.allowedModels &&
		!policy.allowedModels.value.some((pattern) => modelPatternMatches(model, pattern))
	) {
		const tier = policy.allowedModels.tier;
		return {
			ok: false,
			error: `Cannot delegate: policy rule 'allowedModels' (${tier}) does not allow model '${model}'`,
			tier,
			rule: "allowedModels",
		};
	}
	return { ok: true };
}

export interface EvaluateDispatchPolicyInput {
	policy: EffectivePolicy;
	shape?: "single" | "parallel" | "chain" | "graph";
	isBackground?: boolean;
	sandbox: SandboxMode;
	sandboxNetwork: boolean;
	gitMode: GitMode;
	timeout: number | undefined;
	toolOptions?: SubagentToolOptions;
	model?: string;
	explicit: PolicyExplicitFlags;
	/**
	 * Batch dispatches evaluate write-qualified rules per unit against the unit's
	 * own effective toolset, never against the dispatch-level default toolset.
	 * The mode-level pass sets this so its global rules apply without inventing a
	 * write floor for read-only units.
	 */
	skipWriteQualifiers?: boolean;
}

function recordApplication(
	applied: PolicyApplication[],
	rule: PolicyRuleKey,
	tier: PolicyTier,
	value: unknown,
): void {
	if (!applied.some((entry) => entry.rule === rule && entry.tier === tier)) {
		applied.push({ rule, tier, value });
	}
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
	const sa = new Set(a);
	const sb = new Set(b);
	if (sa.size !== sb.size) return false;
	for (const item of sa) if (!sb.has(item)) return false;
	return true;
}

/**
 * Pure pre-spawn evaluator. It narrows tools first, computes write capability
 * from the resolved effective toolset, then applies sandbox/git qualifiers, model
 * ceilings, and timeout bounds. Explicit call/preset conflicts refuse; omitted
 * or session-default values adopt the effective floor/ceiling transparently.
 */
export function evaluateDispatchPolicy(input: EvaluateDispatchPolicyInput): PolicyEvaluationResult {
	const { policy } = input;
	const applied: PolicyApplication[] = [];
	const explicit = input.explicit;

	// 1. Tools: explicit requests for disallowed tools refuse; omitted tools are narrowed.
	let toolOptions = input.toolOptions;
	const requestedTools = toolOptions?.tools;
	if (explicit.tools && requestedTools !== undefined) {
		for (const tool of requestedTools) {
			if (policy.deniedTools?.value.includes(tool)) {
				return policyViolation(
					policy.deniedTools.tier,
					"deniedTools",
					`denies tool '${tool}' (explicitly requested)`,
				);
			}
			if (policy.allowedTools && !policy.allowedTools.value.includes(tool)) {
				return policyViolation(
					policy.allowedTools.tier,
					"allowedTools",
					`does not allow tool '${tool}' (explicitly requested)`,
				);
			}
		}
	} else if (!explicit.tools && (policy.allowedTools || policy.deniedTools)) {
		const base = toolOptions?.tools !== undefined ? dedupe(toolOptions.tools) : [...DEFAULT_BUILTIN_TOOLS];
		const excluded = new Set(toolOptions?.excludeTools ?? []);
		const noBuiltins = toolOptions?.noBuiltinTools === true;
		const beforePolicy = base.filter((tool) => {
			if (excluded.has(tool)) return false;
			if (noBuiltins && BUILTIN_TOOL_SET.has(tool)) return false;
			return true;
		});
		const narrowed = beforePolicy.filter((tool) => {
			if (policy.deniedTools?.value.includes(tool)) return false;
			if (policy.allowedTools && !policy.allowedTools.value.includes(tool)) return false;
			return true;
		});
		const originalEffective = effectiveToolset(toolOptions);
		if (!sameStringSet(narrowed, originalEffective)) {
			toolOptions = { ...(toolOptions ?? {}), tools: narrowed };
			const deniedRemoved = policy.deniedTools
				? beforePolicy.some((tool) => policy.deniedTools?.value.includes(tool))
				: false;
			const allowedRemoved = policy.allowedTools
				? beforePolicy.some((tool) => !policy.allowedTools?.value.includes(tool))
				: false;
			if (policy.allowedTools && allowedRemoved) {
				recordApplication(applied, "allowedTools", policy.allowedTools.tier, policy.allowedTools.value);
			}
			if (policy.deniedTools && deniedRemoved) {
				recordApplication(applied, "deniedTools", policy.deniedTools.tier, policy.deniedTools.value);
			}
		}
	}
	const writeCapability = hasWriteCapability(toolOptions);
	const writeQualified = writeCapability && input.skipWriteQualifiers !== true;

	// 2. Sandbox floors (global floor always; write-qualified only for write-capable tasks).
	let sandbox = input.sandbox;
	const applySandboxFloor = (rule: PolicyRuleKey, entry: PolicyRule<SandboxMode> | undefined): PolicyEvaluationResult | undefined => {
		if (!entry) return undefined;
		if (SANDBOX_RANK[sandbox] >= SANDBOX_RANK[entry.value]) return undefined;
		if (explicit.sandbox) {
			return policyViolation(
				entry.tier,
				rule,
				`requires sandbox '${entry.value}' or stronger; caller explicitly requested '${sandbox}'`,
			);
		}
		sandbox = entry.value;
		recordApplication(applied, rule, entry.tier, entry.value);
		return undefined;
	};
	const globalFloorError = applySandboxFloor("minSandbox", policy.minSandbox);
	if (globalFloorError) return globalFloorError;
	if (writeQualified) {
		const writeFloorError = applySandboxFloor("minSandboxForWrites", policy.minSandboxForWrites);
		if (writeFloorError) return writeFloorError;
	}

	// 3. Sandbox network (allowSandboxNetwork: false wins).
	let sandboxNetwork = input.sandboxNetwork;
	if (policy.allowSandboxNetwork?.value === false && sandboxNetwork === true) {
		if (explicit.sandboxNetwork) {
			return policyViolation(
				policy.allowSandboxNetwork.tier,
				"allowSandboxNetwork",
				"forbids sandboxNetwork true; caller explicitly requested true",
			);
		}
		sandboxNetwork = false;
		recordApplication(applied, "allowSandboxNetwork", policy.allowSandboxNetwork.tier, false);
	}

	// 4. Git mode: write floor + allowed/denied lists.
	let gitMode = input.gitMode;
	let gitModeExplicit = explicit.gitMode;
	let gitModeRule: { rule: PolicyRuleKey; tier: PolicyTier } | undefined;
	const requiredRule = writeQualified ? policy.requiredGitModeForWrites : undefined;
	const hasGitRules = Boolean(requiredRule || policy.allowedGitModes || policy.deniedGitModes);
	const satisfiesRequired = (mode: GitMode): boolean =>
		requiredRule ? GIT_MODE_RANK[mode] >= GIT_MODE_RANK[requiredRule.value] : true;
	const satisfiesLists = (mode: GitMode): boolean =>
		!(policy.deniedGitModes?.value.includes(mode)) &&
		(!policy.allowedGitModes || policy.allowedGitModes.value.includes(mode));
	const shapeAllows = (mode: GitMode): boolean =>
		!(mode === "worktree" && (input.shape === "chain" || input.shape === "graph"));
	const shapeLabel = input.shape ?? "this";

	if (gitModeExplicit) {
		if (requiredRule && !satisfiesRequired(gitMode)) {
			return policyViolation(
				requiredRule.tier,
				"requiredGitModeForWrites",
				`requires gitMode '${requiredRule.value}' or stricter for write-capable dispatches; caller explicitly requested '${gitMode}'`,
			);
		}
		if (policy.deniedGitModes?.value.includes(gitMode)) {
			return policyViolation(
				policy.deniedGitModes.tier,
				"deniedGitModes",
				`denies gitMode '${gitMode}' (explicitly requested)`,
			);
		}
		if (policy.allowedGitModes && !policy.allowedGitModes.value.includes(gitMode)) {
			return policyViolation(
				policy.allowedGitModes.tier,
				"allowedGitModes",
				`does not allow gitMode '${gitMode}' (explicitly requested)`,
			);
		}
	} else if (hasGitRules) {
		const satisfiesAll = (mode: GitMode): boolean =>
			satisfiesRequired(mode) && satisfiesLists(mode) && shapeAllows(mode);
		if (!satisfiesAll(gitMode)) {
			const candidates: readonly GitMode[] = ["none", "branch", "worktree"];
			const chosen = candidates.find((mode) => satisfiesAll(mode));
			if (!chosen) {
				if (requiredRule && !shapeAllows(requiredRule.value)) {
					return policyViolation(
						requiredRule.tier,
						"requiredGitModeForWrites",
						`requires gitMode '${requiredRule.value}' for write-capable dispatches, which is not supported with ${shapeLabel} mode`,
					);
				}
				if (requiredRule && policy.deniedGitModes?.value.includes(requiredRule.value)) {
					return policyViolation(
						policy.deniedGitModes.tier,
						"deniedGitModes",
						`denies gitMode '${requiredRule.value}' required by requiredGitModeForWrites`,
					);
				}
				if (
					requiredRule &&
					policy.allowedGitModes &&
					!policy.allowedGitModes.value.includes(requiredRule.value)
				) {
					return policyViolation(
						policy.allowedGitModes.tier,
						"allowedGitModes",
						`does not allow gitMode '${requiredRule.value}' required by requiredGitModeForWrites`,
					);
				}
				if (policy.deniedGitModes && candidates.every((mode) => policy.deniedGitModes?.value.includes(mode))) {
					return policyViolation(
						policy.deniedGitModes.tier,
						"deniedGitModes",
						"leaves no permitted gitMode for this dispatch",
					);
				}
				if (policy.allowedGitModes) {
					return policyViolation(
						policy.allowedGitModes.tier,
						"allowedGitModes",
						"leaves no permitted gitMode for this dispatch",
					);
				}
				if (requiredRule) {
					return policyViolation(
						requiredRule.tier,
						"requiredGitModeForWrites",
						"leaves no permitted gitMode for this dispatch",
					);
				}
				return policyViolation("host", "allowedGitModes", "leaves no permitted gitMode for this dispatch");
			}
			const previous = gitMode;
			gitMode = chosen;
			gitModeExplicit = true;
			if (requiredRule && !satisfiesRequired(previous)) {
				recordApplication(applied, "requiredGitModeForWrites", requiredRule.tier, requiredRule.value);
				gitModeRule = { rule: "requiredGitModeForWrites", tier: requiredRule.tier };
			}
			if (policy.deniedGitModes?.value.includes(previous)) {
				recordApplication(applied, "deniedGitModes", policy.deniedGitModes.tier, policy.deniedGitModes.value);
				gitModeRule ??= { rule: "deniedGitModes", tier: policy.deniedGitModes.tier };
			}
			if (policy.allowedGitModes && !policy.allowedGitModes.value.includes(previous)) {
				recordApplication(applied, "allowedGitModes", policy.allowedGitModes.tier, policy.allowedGitModes.value);
				gitModeRule ??= { rule: "allowedGitModes", tier: policy.allowedGitModes.tier };
			}
		} else if (requiredRule && gitMode === "worktree") {
			// Policy mandates a write-capable git floor and the session default already
			// provides 'worktree': mark it explicit so worktree preflight fails closed
			// (non-git / unborn HEAD) instead of silently falling back to 'none'.
			gitModeExplicit = true;
			gitModeRule = { rule: "requiredGitModeForWrites", tier: requiredRule.tier };
		}
	}

	// 5. Timeout ceiling.
	let timeout = input.timeout;
	if (policy.maxTimeoutMs) {
		const rule = policy.maxTimeoutMs;
		if (timeout !== undefined) {
			if (timeout > rule.value) {
				if (explicit.timeout) {
					return policyViolation(
						rule.tier,
						"maxTimeoutMs",
						`caps timeout at ${rule.value}ms; caller explicitly requested ${timeout}ms`,
					);
				}
				timeout = rule.value;
				recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
			}
		} else if (input.isBackground) {
			const effectiveDefault = Math.min(DEFAULT_BACKGROUND_DEADLINE_MS, rule.value);
			if (effectiveDefault < DEFAULT_BACKGROUND_DEADLINE_MS) {
				timeout = effectiveDefault;
				recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
			}
		} else {
			timeout = rule.value;
			recordApplication(applied, "maxTimeoutMs", rule.tier, rule.value);
		}
	}

	// 6. Model ceilings (always refuse on mismatch).
	const modelCheck = checkPolicyModel(policy, input.model);
	if (!modelCheck.ok) return modelCheck;

	const effective: EvaluatedDispatch = {
		sandbox,
		sandboxNetwork,
		gitMode,
		gitModeExplicit,
		timeout,
		toolOptions,
		hasWriteCapability: writeCapability,
		applied,
		provenance: { ...policy.provenance },
		limits: {
			...(policy.maxCostUsd ? { maxCostUsd: policy.maxCostUsd } : {}),
			...(policy.maxConcurrency ? { maxConcurrency: policy.maxConcurrency } : {}),
			...(policy.maxDepth ? { maxDepth: policy.maxDepth } : {}),
			...(policy.maxTimeoutMs ? { maxTimeoutMs: policy.maxTimeoutMs } : {}),
		},
		...(gitModeRule ? { gitModeRule } : {}),
		policy,
	};
	return { ok: true, effective };
}

// ---------------------------------------------------------------------------
// Resource-cap helpers
// ---------------------------------------------------------------------------

/** Effective foreground concurrency limit: min(config, policy), treating config 0 as unlimited. */
export function effectiveForegroundConcurrency(
	configMaxParallel: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxConcurrency) return { value: configMaxParallel };
	const rule = policy.maxConcurrency;
	if (configMaxParallel === 0 || rule.value <= configMaxParallel) {
		return { value: rule.value, rule };
	}
	return { value: configMaxParallel };
}

/** Background runs cannot queue: returns the binding concurrency rule when a batch would exceed it. */
export function backgroundConcurrencyViolation(
	activeBackground: number,
	batchSize: number,
	policy: EffectivePolicy,
): PolicyRule<number> | undefined {
	if (!policy.maxConcurrency) return undefined;
	return activeBackground + batchSize > policy.maxConcurrency.value ? policy.maxConcurrency : undefined;
}

export function effectiveMaxDepth(
	configMaxDepth: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxDepth) return { value: configMaxDepth };
	return policy.maxDepth.value <= configMaxDepth
		? { value: policy.maxDepth.value, rule: policy.maxDepth }
		: { value: configMaxDepth };
}

/** Effective session cost limit: min(config, policy), treating config 0 as unlimited. */
export function effectiveSessionCostLimit(
	configLimit: number,
	policy: EffectivePolicy,
): { value: number; rule?: PolicyRule<number> } {
	if (!policy.maxCostUsd) return { value: configLimit };
	if (configLimit === 0 || policy.maxCostUsd.value <= configLimit) {
		return { value: policy.maxCostUsd.value, rule: policy.maxCostUsd };
	}
	return { value: configLimit };
}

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

