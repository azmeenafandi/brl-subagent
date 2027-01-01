// Purpose: Unit tests for the declarative policy core (#704 Milestone 1 Unit 1): schema, two-tier trust-checked loader, monotonic merge, and pure pre-spawn evaluator.
/**
 * Declarative policy-as-code core tests (issue #704, Milestone 1 Unit 1).
 *
 * These tests pin the policy engine without wiring dispatch paths: strict v1 schema,
 * two-tier monotonic merge with provenance, D1/D2 discovery + filesystem trust checks,
 * and the pure evaluateDispatchPolicy omitted-adoption / explicit-conflict split.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EffectivePolicy, EvaluateDispatchPolicyInput, PolicyDocument, PolicyExplicitFlags } from "../policy";
import {
	backgroundConcurrencyViolation,
	buildRunPolicySnapshot,
	checkPolicyModel,
	derivePolicyExplicitFlags,
	effectiveForegroundConcurrency,
	effectiveMaxDepth,
	effectiveSessionCostLimit,
	effectiveToolset,
	evaluateDispatchPolicy,
	formatPolicyApplicationNote,
	hasWriteCapability,
	loadEffectivePolicy,
	mergePolicies,
	OPAQUE_EXTENSION_TOOLS,
	resolveAgentDir,
	resolveEffectiveToolset,
	resolveHostPolicyPath,
	resolveRepoPolicyPath,
	tightestConcurrencyPolicy,
	validatePolicyDocument,
} from "../policy";
import { __setHostPolicyIsolation, __setRepoPolicyIsolation } from "../policy-isolation";
import { redirectPolicyIsolation } from "./fixtures/policy-isolation";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function doc(fields: Omit<Partial<PolicyDocument>, "version"> = {}): PolicyDocument {
	return { version: 1, ...fields };
}

function hostPolicyPath(agentDir: string): string {
	return join(agentDir, "brl-subagent", "policy.json");
}

function repoPolicyPath(repoRoot: string): string {
	return join(repoRoot, ".pi", "brl-subagent", "policy.json");
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const ALL_FALSE: PolicyExplicitFlags = {
	sandbox: false,
	sandboxNetwork: false,
	gitMode: false,
	timeout: false,
	tools: false,
	maxRunCostUsd: false,
	maxTokens: false,
};

function evalInput(
	overrides: Partial<EvaluateDispatchPolicyInput> & { explicit?: Partial<PolicyExplicitFlags> } = {},
): EvaluateDispatchPolicyInput {
	const { explicit, ...rest } = overrides;
	return {
		policy: mergePolicies(undefined, undefined),
		shape: "single",
		isBackground: false,
		sandbox: "none",
		sandboxNetwork: false,
		gitMode: "none",
		timeout: undefined,
		toolOptions: { tools: [...READ_ONLY_TOOLS] },
		model: "anthropic/claude-sonnet-4",
		explicit: { ...ALL_FALSE, tools: true, ...(explicit ?? {}) },
		...rest,
	};
}

// ---------------------------------------------------------------------------
// Schema v1 validation (D3)
// ---------------------------------------------------------------------------

describe("validatePolicyDocument (strict v1 schema)", () => {
	it("accepts a minimal and a fully populated v1 document", () => {
		expect(validatePolicyDocument({ version: 1 })).toEqual({ ok: true, doc: { version: 1 } });
		const full = doc({
			minSandbox: "os",
			minSandboxForWrites: "docker",
			allowSandboxNetwork: false,
			requiredGitModeForWrites: "worktree",
			allowedGitModes: ["branch", "worktree"],
			deniedGitModes: ["none"],
			allowedModels: ["anthropic/*", "openai/gpt-5"],
			deniedModels: ["google/*"],
			allowedTools: ["read", "grep"],
			deniedTools: ["bash"],
			maxTimeoutMs: 600_000,
			maxCostUsd: 2.5,
			maxConcurrency: 2,
			maxDepth: 0,
		});
		const result = validatePolicyDocument(full);
		expect(result.ok).toBe(true);
		expect(result.doc).toEqual(full);
	});

	it("fails closed on non-object documents and missing/wrong versions", () => {
		for (const raw of [null, [], "x", 1, true]) {
			const result = validatePolicyDocument(raw);
			expect(result.ok).toBe(false);
			expect(result.error).toContain("JSON object");
		}
		expect(validatePolicyDocument({}).error).toContain("version");
		expect(validatePolicyDocument({ version: 3 }).error).toContain("version must be 1 or 2");
		expect(validatePolicyDocument({ version: "1" }).error).toContain("version must be 1 or 2");
	});

	it("fails closed on any unknown top-level key (catches typos like minSandox)", () => {
		const result = validatePolicyDocument({ version: 1, minSandox: "docker" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain('unknown top-level key "minSandox"');
	});

	it("rejects invalid enums, booleans, arrays and numeric ranges", () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ minSandbox: "container" }, "minSandbox"],
			[{ minSandboxForWrites: "host" }, "minSandboxForWrites"],
			[{ allowSandboxNetwork: "false" }, "allowSandboxNetwork"],
			[{ requiredGitModeForWrites: "none" }, "requiredGitModeForWrites"],
			[{ allowedGitModes: ["none", "merge"] }, "allowedGitModes"],
			[{ deniedGitModes: "none" }, "deniedGitModes"],
			[{ allowedModels: ["no-slash"] }, "allowedModels"],
			[{ allowedModels: ["anthropic/*", "anthropic/claude-*"] }, "allowedModels"],
			[{ allowedModels: ["*/claude"] }, "allowedModels"],
			[{ deniedModels: [42] }, "deniedModels"],
			[{ allowedTools: [""] }, "allowedTools"],
			[{ deniedTools: [" bash"] }, "deniedTools"],
			[{ maxTimeoutMs: 0 }, "maxTimeoutMs"],
			[{ maxTimeoutMs: 1.5 }, "maxTimeoutMs"],
			[{ maxCostUsd: 0 }, "maxCostUsd"],
			[{ maxCostUsd: Number.POSITIVE_INFINITY }, "maxCostUsd"],
			[{ maxConcurrency: 0 }, "maxConcurrency"],
			[{ maxDepth: -1 }, "maxDepth"],
			[{ maxDepth: 1.2 }, "maxDepth"],
		];
		for (const [fields, key] of cases) {
			const result = validatePolicyDocument({ version: 1, ...fields });
			expect(result.ok, `${key} should reject ${JSON.stringify(fields)}`).toBe(false);
			expect(result.error).toContain(key);
		}
	});

	it("accepts model patterns exact provider/id and provider/* only", () => {
		expect(validatePolicyDocument({ version: 1, allowedModels: ["anthropic/*", "OpenAI/GPT-5.2", "openrouter/x/y"] }).ok).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Two-tier monotonic merge (D4)
// ---------------------------------------------------------------------------

describe("mergePolicies (monotonic host + repo merge)", () => {
	it("reports inactive with no rules when both tiers are absent", () => {
		const merged = mergePolicies(undefined, undefined);
		expect(merged.active).toBe(false);
		expect(merged.present).toEqual({ host: false, repo: false });
		expect(merged.provenance).toEqual({});
		expect(merged.minSandbox).toBeUndefined();
	});

	it("carries a host-only or repo-only rule with its owning tier", () => {
		const hostOnly = mergePolicies(doc({ minSandbox: "os" }), undefined);
		expect(hostOnly.minSandbox).toEqual({ value: "os", tier: "host" });
		expect(hostOnly.provenance.minSandbox).toBe("host");
		expect(hostOnly.present).toEqual({ host: true, repo: false });
		const repoOnly = mergePolicies(undefined, doc({ minSandbox: "docker" }));
		expect(repoOnly.minSandbox).toEqual({ value: "docker", tier: "repo" });
		expect(repoOnly.provenance.minSandbox).toBe("repo");
		expect(repoOnly.present).toEqual({ host: false, repo: true });
	});

	it("merges sandbox floors with max(none < os < docker) and keeps host on ties", () => {
		expect(mergePolicies(doc({ minSandbox: "os" }), doc({ minSandbox: "none" })).minSandbox).toEqual({
			value: "os",
			tier: "host",
		});
		expect(mergePolicies(doc({ minSandbox: "os" }), doc({ minSandbox: "docker" })).minSandbox).toEqual({
			value: "docker",
			tier: "repo",
		});
		expect(mergePolicies(doc({ minSandboxForWrites: "docker" }), doc({ minSandboxForWrites: "os" })).minSandboxForWrites).toEqual({
			value: "docker",
			tier: "host",
		});
		expect(mergePolicies(doc({ minSandboxForWrites: "none" }), doc({ minSandboxForWrites: "os" })).minSandboxForWrites).toEqual({
			value: "os",
			tier: "repo",
		});
	});

	it("merges allowSandboxNetwork as host && repo (false wins)", () => {
		const cases: Array<[boolean, boolean, boolean, "host" | "repo"]> = [
			[true, true, true, "host"],
			[true, false, false, "repo"],
			[false, true, false, "host"],
			[false, false, false, "host"],
		];
		for (const [host, repo, value, tier] of cases) {
			expect(
				mergePolicies(doc({ allowSandboxNetwork: host }), doc({ allowSandboxNetwork: repo })).allowSandboxNetwork,
			).toEqual({ value, tier });
		}
	});

	it("merges requiredGitModeForWrites with worktree stricter than branch", () => {
		expect(
			mergePolicies(doc({ requiredGitModeForWrites: "worktree" }), doc({ requiredGitModeForWrites: "branch" }))
				.requiredGitModeForWrites,
		).toEqual({ value: "worktree", tier: "host" });
		expect(
			mergePolicies(doc({ requiredGitModeForWrites: "branch" }), doc({ requiredGitModeForWrites: "worktree" }))
				.requiredGitModeForWrites,
		).toEqual({ value: "worktree", tier: "repo" });
	});

	it("merges numeric ceilings with min() and keeps host on ties", () => {
		const host = doc({ maxTimeoutMs: 1000, maxCostUsd: 1, maxConcurrency: 2, maxDepth: 2 });
		const repo = doc({ maxTimeoutMs: 500, maxCostUsd: 5, maxConcurrency: 1, maxDepth: 3 });
		const merged = mergePolicies(host, repo);
		expect(merged.maxTimeoutMs).toEqual({ value: 500, tier: "repo" });
		expect(merged.maxCostUsd).toEqual({ value: 1, tier: "host" });
		expect(merged.maxConcurrency).toEqual({ value: 1, tier: "repo" });
		expect(merged.maxDepth).toEqual({ value: 2, tier: "host" });
		const tie = mergePolicies(doc({ maxTimeoutMs: 1000 }), doc({ maxTimeoutMs: 1000 }));
		expect(tie.maxTimeoutMs).toEqual({ value: 1000, tier: "host" });
	});

	it("intersects allowedModels patterns in both wildcard directions", () => {
		const hostWildcardRepoExact = mergePolicies(
			doc({ allowedModels: ["anthropic/*"] }),
			doc({ allowedModels: ["anthropic/claude-sonnet-4-5"] }),
		);
		expect(hostWildcardRepoExact.allowedModels).toEqual({
			value: ["anthropic/claude-sonnet-4-5"],
			tier: "repo",
		});
		expect(checkPolicyModel(hostWildcardRepoExact, "anthropic/claude-sonnet-4-5")).toEqual({ ok: true });
		expect(checkPolicyModel(hostWildcardRepoExact, "anthropic/claude-opus-4").ok).toBe(false);

		const hostExactRepoWildcard = mergePolicies(
			doc({ allowedModels: ["anthropic/claude-sonnet-4-5"] }),
			doc({ allowedModels: ["anthropic/*"] }),
		);
		expect(hostExactRepoWildcard.allowedModels).toEqual({
			value: ["anthropic/claude-sonnet-4-5"],
			tier: "host",
		});
		expect(checkPolicyModel(hostExactRepoWildcard, "anthropic/claude-sonnet-4-5")).toEqual({ ok: true });
		expect(checkPolicyModel(hostExactRepoWildcard, "anthropic/claude-opus-4").ok).toBe(false);

		const wildcardNarrowedToExacts = mergePolicies(
			doc({ allowedModels: ["anthropic/*"] }),
			doc({ allowedModels: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-4-5"] }),
		);
		expect(wildcardNarrowedToExacts.allowedModels).toEqual({
			value: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-4-5"],
			tier: "repo",
		});
	});

	it("intersects allowlists, unions denylists, and attributes the tightening tier", () => {
		const host = doc({
			allowedModels: ["anthropic/*", "openai/*"],
			deniedModels: ["google/*"],
			allowedTools: ["read", "grep", "write"],
			deniedTools: ["bash"],
			allowedGitModes: ["branch", "worktree"],
			deniedGitModes: ["none"],
		});
		const repo = doc({
			allowedModels: ["anthropic/*"],
			deniedModels: ["meta/*"],
			allowedTools: ["read", "grep"],
			deniedTools: ["edit"],
			allowedGitModes: ["worktree", "none"],
			deniedGitModes: ["branch"],
		});
		const merged = mergePolicies(host, repo);
		expect(merged.allowedModels).toEqual({ value: ["anthropic/*"], tier: "repo" });
		expect(merged.deniedModels).toEqual({ value: ["google/*", "meta/*"], tier: "repo" });
		expect(merged.allowedTools).toEqual({ value: ["read", "grep"], tier: "repo" });
		expect(merged.deniedTools).toEqual({ value: ["bash", "edit"], tier: "repo" });
		expect(merged.allowedGitModes).toEqual({ value: ["worktree"], tier: "repo" });
		expect(merged.deniedGitModes).toEqual({ value: ["none", "branch"], tier: "repo" });
		expect(merged.provenance).toMatchObject({
			allowedModels: "repo",
			deniedModels: "repo",
			allowedTools: "repo",
			deniedTools: "repo",
			allowedGitModes: "repo",
			deniedGitModes: "repo",
		});
		expect(merged.active).toBe(true);
	});

	it("keeps host provenance when a repo list only repeats or subsets host constraints", () => {
		const merged = mergePolicies(
			doc({ allowedModels: ["anthropic/*"], deniedTools: ["bash", "edit"] }),
			doc({ allowedModels: ["anthropic/*"], deniedTools: ["bash"] }),
		);
		expect(merged.allowedModels).toEqual({ value: ["anthropic/*"], tier: "host" });
		expect(merged.deniedTools).toEqual({ value: ["bash", "edit"], tier: "host" });
	});

	it("intersects allowedModels case-insensitively while model matching is case-insensitive", () => {
		const same = mergePolicies(
			doc({ allowedModels: ["Anthropic/*"] }),
			doc({ allowedModels: ["anthropic/*"] }),
		);
		expect(same.allowedModels).toEqual({ value: ["Anthropic/*"], tier: "host" });
		expect(checkPolicyModel(same, "Anthropic/Claude-Sonnet-4")).toEqual({ ok: true });
		expect(checkPolicyModel(same, "openai/gpt-5").ok).toBe(false);

		const tightened = mergePolicies(
			doc({ allowedModels: ["Anthropic/*", "OpenAI/GPT-5"] }),
			doc({ allowedModels: ["anthropic/*"] }),
		);
		expect(tightened.allowedModels).toEqual({ value: ["Anthropic/*"], tier: "repo" });

		const denied = mergePolicies(
			doc({ deniedModels: ["OpenAI/GPT-5"] }),
			doc({ deniedModels: ["openai/gpt-5"] }),
		);
		expect(denied.deniedModels).toEqual({ value: ["OpenAI/GPT-5"], tier: "host" });
	});

	it("falsifier 1: a repo policy cannot loosen any host floor/ceiling", () => {
		const host = doc({
			minSandbox: "os",
			minSandboxForWrites: "os",
			allowSandboxNetwork: false,
			requiredGitModeForWrites: "worktree",
			allowedGitModes: ["branch", "worktree"],
			deniedGitModes: ["none"],
			allowedModels: ["anthropic/*"],
			deniedModels: ["openai/*"],
			allowedTools: ["read", "grep", "write"],
			deniedTools: ["bash"],
			maxTimeoutMs: 1000,
			maxCostUsd: 1,
			maxConcurrency: 2,
			maxDepth: 1,
		});
		const repo = doc({
			minSandbox: "none",
			minSandboxForWrites: "none",
			allowSandboxNetwork: true,
			requiredGitModeForWrites: "branch",
			allowedGitModes: ["none", "branch", "worktree"],
			deniedGitModes: [],
			allowedModels: ["openai/*"],
			deniedModels: [],
			allowedTools: ["read", "grep", "write", "edit"],
			deniedTools: [],
			maxTimeoutMs: 99_999,
			maxCostUsd: 99,
			maxConcurrency: 9,
			maxDepth: 9,
		});
		const merged = mergePolicies(host, repo);
		expect(merged.minSandbox).toEqual({ value: "os", tier: "host" });
		expect(merged.minSandboxForWrites).toEqual({ value: "os", tier: "host" });
		expect(merged.allowSandboxNetwork).toEqual({ value: false, tier: "host" });
		expect(merged.requiredGitModeForWrites).toEqual({ value: "worktree", tier: "host" });
		expect(merged.deniedGitModes).toEqual({ value: ["none"], tier: "host" });
		expect(merged.allowedModels).toEqual({ value: [], tier: "repo" });
		expect(merged.deniedModels).toEqual({ value: ["openai/*"], tier: "host" });
		expect(merged.allowedTools).toEqual({ value: ["read", "grep", "write"], tier: "host" });
		expect(merged.deniedTools).toEqual({ value: ["bash"], tier: "host" });
		expect(merged.maxTimeoutMs).toEqual({ value: 1000, tier: "host" });
		expect(merged.maxCostUsd).toEqual({ value: 1, tier: "host" });
		expect(merged.maxConcurrency).toEqual({ value: 2, tier: "host" });
		expect(merged.maxDepth).toEqual({ value: 1, tier: "host" });
		// A repo allowlist can only intersect; it can never inject a host-forbidden model.
		expect(merged.allowedModels?.value).not.toContain("openai/*");
	});
});

// ---------------------------------------------------------------------------
// Path discovery + two-tier loader with trust checks (D1/D2)
// ---------------------------------------------------------------------------

describe("policy path discovery (D1)", () => {
	it("resolves the host path under agentDir, respecting PI_CODING_AGENT_DIR", () => {
		const previous = process.env.PI_CODING_AGENT_DIR;
		try {
			delete process.env.PI_CODING_AGENT_DIR;
			expect(resolveAgentDir({ homeDir: "/home/tester" })).toBe("/home/tester/.pi/agent");
			expect(resolveHostPolicyPath({ homeDir: "/home/tester" })).toBe(
				"/home/tester/.pi/agent/brl-subagent/policy.json",
			);
			process.env.PI_CODING_AGENT_DIR = "/custom/agent";
			expect(resolveAgentDir({ homeDir: "/home/tester" })).toBe("/custom/agent");
			expect(resolveHostPolicyPath({ homeDir: "/home/tester" })).toBe("/custom/agent/brl-subagent/policy.json");
			process.env.PI_CODING_AGENT_DIR = "~/tilde-agent";
			expect(resolveAgentDir({ homeDir: "/home/tester" })).toBe("/home/tester/tilde-agent");
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("anchors the repo path at getRepoRoot(cwd) ?? cwd so a subdirectory cannot bypass it", () => {
		const root = "/repo";
		const subdir = "/repo/packages/app";
		expect(resolveRepoPolicyPath(subdir, () => root)).toEqual({
			repoRoot: root,
			path: "/repo/.pi/brl-subagent/policy.json",
		});
		expect(resolveRepoPolicyPath("/not-a-repo/dir", () => undefined)).toEqual({
			repoRoot: "/not-a-repo/dir",
			path: "/not-a-repo/dir/.pi/brl-subagent/policy.json",
		});
	});

	it("isolates a guarded live checkout root from its policy while leaving ordinary roots untouched", () => {
		const guarded = makeTempDir("brl-policy-guard-live-");
		const fallback = makeTempDir("brl-policy-guard-fallback-");
		const ordinary = makeTempDir("brl-policy-guard-ordinary-");
		const agentDir = makeTempDir("brl-policy-guard-agent-");
		writeJson(repoPolicyPath(guarded), { version: 1, maxTimeoutMs: 111 });
		writeJson(repoPolicyPath(fallback), { version: 1, maxTimeoutMs: 999 });
		writeJson(repoPolicyPath(ordinary), { version: 1, maxTimeoutMs: 222 });
		try {
			__setRepoPolicyIsolation({ roots: [guarded], fallbackRoot: fallback });
			const isolated = loadEffectivePolicy({
				cwd: join(guarded, "packages", "app"),
				agentDir,
				getRepoRoot: () => guarded,
			});
			expect(isolated.ok).toBe(true);
			if (!isolated.ok) return;
			expect(isolated.policy.repoRoot).toBe(fallback);
			expect(isolated.policy.maxTimeoutMs).toEqual({ value: 999, tier: "repo" });

			const normal = loadEffectivePolicy({ cwd: ordinary, agentDir, getRepoRoot: () => ordinary });
			expect(normal.ok).toBe(true);
			if (!normal.ok) return;
			expect(normal.policy.repoRoot).toBe(ordinary);
			expect(normal.policy.maxTimeoutMs).toEqual({ value: 222, tier: "repo" });

			const liveHostPath = join(agentDir, "brl-subagent", "policy.json");
			const fallbackHostPath = join(agentDir, "guarded", "brl-subagent", "policy.json");
			writeJson(liveHostPath, { version: 1, maxTimeoutMs: 111 });
			try {
				__setHostPolicyIsolation({ paths: [liveHostPath], fallbackPath: fallbackHostPath });
				expect(resolveHostPolicyPath({ agentDir })).toBe(fallbackHostPath);
				const hostGuarded = loadEffectivePolicy({ cwd: ordinary, agentDir, repoRoot: ordinary });
				expect(hostGuarded.ok).toBe(true);
				if (!hostGuarded.ok) return;
				expect(hostGuarded.policy.present.host).toBe(false);
				expect(hostGuarded.policy.maxTimeoutMs).toEqual({ value: 222, tier: "repo" });
			} finally {
				__setHostPolicyIsolation(undefined);
			}
		} finally {
			redirectPolicyIsolation();
		}
	});
});

describe("loadEffectivePolicy (fresh two-tier loader, fail closed)", () => {
	it("is unconstrained when both policy files are absent", () => {
		const root = makeTempDir("brl-policy-absent-");
		const agentDir = makeTempDir("brl-policy-agent-");
		const result = loadEffectivePolicy({ cwd: root, agentDir, repoRoot: root });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.policy.active).toBe(false);
		expect(result.policy.present).toEqual({ host: false, repo: false });
		expect(result.policy.hostPath).toBe(hostPolicyPath(agentDir));
		expect(result.policy.repoPath).toBe(repoPolicyPath(root));
	});

	it("loads and merges host and repo files with paths, repoRoot provenance, and env agentDir", () => {
		const repoRoot = makeTempDir("brl-policy-repo-");
		const subdir = join(repoRoot, "packages", "app");
		mkdirSync(subdir, { recursive: true });
		const agentDir = makeTempDir("brl-policy-env-agent-");
		writeJson(hostPolicyPath(agentDir), { version: 1, minSandbox: "os", maxTimeoutMs: 1000 });
		writeJson(repoPolicyPath(repoRoot), { version: 1, minSandbox: "docker", maxTimeoutMs: 5000 });
		const previous = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = agentDir;
			const result = loadEffectivePolicy({
				cwd: subdir,
				homeDir: makeTempDir("brl-policy-home-"),
				getRepoRoot: () => repoRoot,
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.policy.hostPath).toBe(hostPolicyPath(agentDir));
			expect(result.policy.repoPath).toBe(repoPolicyPath(repoRoot));
			expect(result.policy.repoRoot).toBe(repoRoot);
			expect(result.policy.present).toEqual({ host: true, repo: true });
			expect(result.policy.minSandbox).toEqual({ value: "docker", tier: "repo" });
			expect(result.policy.maxTimeoutMs).toEqual({ value: 1000, tier: "host" });
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("re-reads fresh on every load (no session cache)", () => {
		const root = makeTempDir("brl-policy-fresh-");
		const agentDir = makeTempDir("brl-policy-fresh-agent-");
		const options = { cwd: root, agentDir, repoRoot: root };
		const first = loadEffectivePolicy(options);
		expect(first.ok && first.policy.active).toBe(false);
		writeJson(repoPolicyPath(root), { version: 1, maxTimeoutMs: 1000 });
		const second = loadEffectivePolicy(options);
		expect(second.ok && second.policy.maxTimeoutMs).toEqual({ value: 1000, tier: "repo" });
		writeJson(repoPolicyPath(root), { version: 1, maxTimeoutMs: 250 });
		const third = loadEffectivePolicy(options);
		expect(third.ok && third.policy.maxTimeoutMs).toEqual({ value: 250, tier: "repo" });
	});

	it("falsifier 2a: malformed JSON in either tier fails closed naming tier + path", () => {
		for (const tier of ["host", "repo"] as const) {
			const root = makeTempDir(`brl-policy-badjson-${tier}-`);
			const agentDir = makeTempDir("brl-policy-badjson-agent-");
			const path = tier === "host" ? hostPolicyPath(agentDir) : repoPolicyPath(root);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, "{ not json");
			const result = loadEffectivePolicy({ cwd: root, agentDir, repoRoot: root });
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(result.tier).toBe(tier);
			expect(result.path).toBe(path);
			expect(result.error).toContain(tier);
			expect(result.error).toContain(path);
			expect(result.error).toContain("not valid JSON");
		}
	});

	it("falsifier 2b: unknown version, unknown key, and invalid fields fail closed with tier + path", () => {
		const invalidDocs: Array<Record<string, unknown>> = [
			{ version: 3 },
			{ version: 1, minSandox: "docker" },
			{ version: 1, maxTimeoutMs: -5 },
			{ version: 1, allowedModels: ["bad-pattern"] },
		];
		for (const raw of invalidDocs) {
			const root = makeTempDir("brl-policy-badshape-repo-");
			const agentDir = makeTempDir("brl-policy-badshape-agent-");
			writeJson(hostPolicyPath(agentDir), raw);
			const hostResult = loadEffectivePolicy({ cwd: root, agentDir, repoRoot: root });
			expect(hostResult.ok).toBe(false);
			if (!hostResult.ok) {
				expect(hostResult.tier).toBe("host");
				expect(hostResult.path).toBe(hostPolicyPath(agentDir));
				expect(hostResult.error).toContain("host policy");
				expect(hostResult.error).toContain(hostPolicyPath(agentDir));
			}
			const cleanAgent = makeTempDir("brl-policy-badshape-clean-agent-");
			writeJson(repoPolicyPath(root), raw);
			const repoResult = loadEffectivePolicy({ cwd: root, agentDir: cleanAgent, repoRoot: root });
			expect(repoResult.ok).toBe(false);
			if (!repoResult.ok) {
				expect(repoResult.tier).toBe("repo");
				expect(repoResult.path).toBe(repoPolicyPath(root));
				expect(repoResult.error).toContain("repo policy");
				expect(repoResult.error).toContain(repoPolicyPath(root));
			}
		}
	});

	it("repo tier allows a regular 0o644 policy file inside the repo", () => {
		const root = makeTempDir("brl-policy-repo-ok-");
		const agentDir = makeTempDir("brl-policy-repo-ok-agent-");
		const path = repoPolicyPath(root);
		writeJson(path, { version: 1, minSandbox: "os" });
		if (process.platform !== "win32") chmodSync(path, 0o644);
		const result = loadEffectivePolicy({ cwd: root, agentDir, repoRoot: root });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.policy.minSandbox).toEqual({ value: "os", tier: "repo" });
	});

	it("repo tier fails closed on a symlink policy file and on an escaping symlinked parent", () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("brl-policy-repo-symlink-");
		const agentDir = makeTempDir("brl-policy-repo-symlink-agent-");
		const target = join(root, "real.json");
		writeJson(target, { version: 1, minSandbox: "os" });
		const path = repoPolicyPath(root);
		mkdirSync(dirname(path), { recursive: true });
		symlinkSync(target, path);
		const symlinkFile = loadEffectivePolicy({ cwd: root, agentDir, repoRoot: root });
		expect(symlinkFile.ok).toBe(false);
		if (!symlinkFile.ok) {
			expect(symlinkFile.tier).toBe("repo");
			expect(symlinkFile.error).toContain("symlink");
		}

		const root2 = makeTempDir("brl-policy-repo-escape-");
		const outside = makeTempDir("brl-policy-outside-");
		writeJson(join(outside, "policy.json"), { version: 1, minSandbox: "os" });
		mkdirSync(join(root2, ".pi"), { recursive: true });
		symlinkSync(outside, join(root2, ".pi", "brl-subagent"));
		const escaped = loadEffectivePolicy({ cwd: root2, agentDir, repoRoot: root2 });
		expect(escaped.ok).toBe(false);
		if (!escaped.ok) {
			expect(escaped.tier).toBe("repo");
			expect(escaped.path).toBe(repoPolicyPath(root2));
			expect(escaped.error).toContain("outside repository root");
		}
	});

	it("host tier allows a dotfile symlink to a trusted regular target", () => {
		if (process.platform === "win32") return;
		const agentDir = makeTempDir("brl-policy-host-link-agent-");
		const target = join(makeTempDir("brl-policy-host-link-target-"), "policy.json");
		writeJson(target, { version: 1, minSandbox: "docker" });
		chmodSync(target, 0o644);
		const link = hostPolicyPath(agentDir);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(target, link);
		const result = loadEffectivePolicy({
			cwd: makeTempDir("brl-policy-host-link-repo-"),
			agentDir,
			repoRoot: makeTempDir("brl-policy-host-link-repo-root-"),
		});
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.policy.minSandbox).toEqual({ value: "docker", tier: "host" });
	});

	it("host tier fails closed on group/world-writable permissions, directories, and dangling symlinks", () => {
		if (process.platform === "win32") return;
		const repoRoot = makeTempDir("brl-policy-host-trust-repo-");
		const agentDir = makeTempDir("brl-policy-host-trust-agent-");
		const path = hostPolicyPath(agentDir);
		writeJson(path, { version: 1, minSandbox: "os" });
		chmodSync(path, 0o666);
		const writable = loadEffectivePolicy({ cwd: repoRoot, agentDir, repoRoot });
		expect(writable.ok).toBe(false);
		if (!writable.ok) {
			expect(writable.tier).toBe("host");
			expect(writable.path).toBe(path);
			expect(writable.error).toContain("group/world writable");
		}

		const dirAgent = makeTempDir("brl-policy-host-dir-agent-");
		mkdirSync(hostPolicyPath(dirAgent), { recursive: true });
		const dirResult = loadEffectivePolicy({ cwd: repoRoot, agentDir: dirAgent, repoRoot });
		expect(dirResult.ok).toBe(false);
		if (!dirResult.ok) expect(dirResult.error).toContain("regular file");

		const danglingAgent = makeTempDir("brl-policy-host-dangling-agent-");
		const danglingPath = hostPolicyPath(danglingAgent);
		mkdirSync(dirname(danglingPath), { recursive: true });
		symlinkSync(join(danglingAgent, "missing.json"), danglingPath);
		const dangling = loadEffectivePolicy({ cwd: repoRoot, agentDir: danglingAgent, repoRoot });
		expect(dangling.ok).toBe(false);
		if (!dangling.ok) expect(dangling.tier).toBe("host");
	});

	it("host tier fails closed on an unreadable file", () => {
		if (process.platform === "win32") return;
		const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
		if (uid === 0) return;
		const repoRoot = makeTempDir("brl-policy-host-unreadable-repo-");
		const agentDir = makeTempDir("brl-policy-host-unreadable-agent-");
		const path = hostPolicyPath(agentDir);
		writeJson(path, { version: 1, minSandbox: "os" });
		chmodSync(path, 0o000);
		const result = loadEffectivePolicy({ cwd: repoRoot, agentDir, repoRoot });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.tier).toBe("host");
			expect(result.error).toContain("unreadable");
		}
	});

	it("refuses a repo FIFO policy path and a host symlink to a FIFO without blocking", () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("brl-policy-repo-fifo-");
		const cleanAgent = makeTempDir("brl-policy-repo-fifo-agent-");
		const repoPath = repoPolicyPath(root);
		mkdirSync(dirname(repoPath), { recursive: true });
		if (spawnSync("mkfifo", [repoPath]).status !== 0) return;
		const repoResult = loadEffectivePolicy({ cwd: root, agentDir: cleanAgent, repoRoot: root });
		expect(repoResult.ok).toBe(false);
		if (!repoResult.ok) {
			expect(repoResult.tier).toBe("repo");
			expect(repoResult.error).toContain("regular file");
		}

		const agentDir = makeTempDir("brl-policy-host-fifo-agent-");
		const fifoTarget = join(makeTempDir("brl-policy-host-fifo-target-"), "policy.json");
		if (spawnSync("mkfifo", [fifoTarget]).status !== 0) return;
		chmodSync(fifoTarget, 0o644);
		const hostPath = hostPolicyPath(agentDir);
		mkdirSync(dirname(hostPath), { recursive: true });
		symlinkSync(fifoTarget, hostPath);
		const hostResult = loadEffectivePolicy({
			cwd: makeTempDir("brl-policy-host-fifo-repo-"),
			agentDir,
			repoRoot: makeTempDir("brl-policy-host-fifo-repo-root-"),
		});
		expect(hostResult.ok).toBe(false);
		if (!hostResult.ok) {
			expect(hostResult.tier).toBe("host");
			expect(hostResult.error).toContain("regular file");
		}
	});
});

// ---------------------------------------------------------------------------
// Pure pre-spawn evaluator (D5/D6/D7)
// ---------------------------------------------------------------------------

describe("evaluateDispatchPolicy (omitted adoption vs explicit conflict)", () => {
	it("leaves an explicit dispatch untouched when no policy rules exist", () => {
		const input = evalInput({
			sandbox: "none",
			sandboxNetwork: true,
			gitMode: "branch",
			timeout: 1234,
			explicit: { sandbox: true, sandboxNetwork: true, gitMode: true, timeout: true, tools: true },
		});
		const result = evaluateDispatchPolicy(input);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.effective.sandbox).toBe("none");
		expect(result.effective.sandboxNetwork).toBe(true);
		expect(result.effective.gitMode).toBe("branch");
		expect(result.effective.gitModeExplicit).toBe(true);
		expect(result.effective.timeout).toBe(1234);
		expect(result.effective.applied).toEqual([]);
		expect(result.effective.policy.active).toBe(false);
	});

	it("adopts minSandbox for omitted config defaults and refuses an explicit lower sandbox naming tier + rule", () => {
		const policy = mergePolicies(doc({ minSandbox: "os" }), doc({ minSandbox: "docker" }));
		const adopted = evaluateDispatchPolicy(evalInput({ policy, sandbox: "none", explicit: { sandbox: false } }));
		expect(adopted.ok).toBe(true);
		if (adopted.ok) {
			expect(adopted.effective.sandbox).toBe("docker");
			expect(adopted.effective.applied).toContainEqual({ rule: "minSandbox", tier: "repo", value: "docker" });
		}
		const refused = evaluateDispatchPolicy(
			evalInput({ policy, sandbox: "none", explicit: { sandbox: true } }),
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.tier).toBe("repo");
			expect(refused.rule).toBe("minSandbox");
			expect(refused.error).toContain("'minSandbox' (repo)");
			expect(refused.error).toContain("explicitly requested 'none'");
		}
	});

	it("minSandboxForWrites confines write-capable tools (write/edit/bash) only", () => {
		const policy = mergePolicies(doc({ minSandboxForWrites: "os" }), undefined);
		const readOnly = evaluateDispatchPolicy(evalInput({ policy, toolOptions: { tools: [...READ_ONLY_TOOLS] } }));
		expect(readOnly.ok).toBe(true);
		if (readOnly.ok) {
			expect(readOnly.effective.sandbox).toBe("none");
			expect(readOnly.effective.hasWriteCapability).toBe(false);
			expect(readOnly.effective.applied).toEqual([]);
		}
		for (const tool of ["write", "edit", "bash"]) {
			const result = evaluateDispatchPolicy(
				evalInput({ policy, toolOptions: { tools: ["read", tool] } }),
			);
			expect(result.ok, `${tool} should require the write sandbox floor`).toBe(true);
			if (result.ok) {
				expect(result.effective.sandbox).toBe("os");
				expect(result.effective.hasWriteCapability).toBe(true);
				expect(result.effective.applied).toContainEqual({
					rule: "minSandboxForWrites",
					tier: "host",
					value: "os",
				});
			}
		}
		const omittedTools = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: undefined, explicit: { tools: false } }),
		);
		expect(omittedTools.ok && omittedTools.effective.hasWriteCapability).toBe(true);
		expect(omittedTools.ok && omittedTools.effective.sandbox).toBe("os");
		const explicitConflict = evaluateDispatchPolicy(
			evalInput({
				policy,
				sandbox: "none",
				toolOptions: { tools: ["bash"] },
				explicit: { sandbox: true },
			}),
		);
		expect(explicitConflict.ok).toBe(false);
		if (!explicitConflict.ok) {
			expect(explicitConflict.tier).toBe("host");
			expect(explicitConflict.rule).toBe("minSandboxForWrites");
		}
	});

	it("falsifier 4: deniedTools-stripped tasks stay read-only and unsandboxed", () => {
		const policy = mergePolicies(
			doc({ minSandboxForWrites: "os", deniedTools: ["write", "edit", "bash"] }),
			undefined,
		);
		const result = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: undefined, sandbox: "none", explicit: { tools: false } }),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.effective.hasWriteCapability).toBe(false);
		expect(result.effective.sandbox).toBe("none");
		expect(result.effective.toolOptions?.tools).toEqual(READ_ONLY_TOOLS);
		expect(result.effective.applied.map((entry) => entry.rule)).toEqual(["deniedTools"]);
	});

	it("explicit tools requesting a denied or disallowed tool refuse pre-spawn", () => {
		const denied = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ deniedTools: ["bash"] }), undefined),
				toolOptions: { tools: ["read", "bash"] },
				explicit: { tools: true },
			}),
		);
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			expect(denied.tier).toBe("host");
			expect(denied.rule).toBe("deniedTools");
			expect(denied.error).toContain("'bash'");
		}
		const notAllowed = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(undefined, doc({ allowedTools: ["read", "grep"] })),
				toolOptions: { tools: ["read", "bash"] },
				explicit: { tools: true },
			}),
		);
		expect(notAllowed.ok).toBe(false);
		if (!notAllowed.ok) {
			expect(notAllowed.tier).toBe("repo");
			expect(notAllowed.rule).toBe("allowedTools");
			expect(notAllowed.error).toContain("'bash'");
		}
	});

	it("exempts submit_output from allowedTools only when an outputSchema activates the internal contract sink", () => {
		const policy = mergePolicies(undefined, doc({ allowedTools: ["read"] }));
		const withoutSchema = evaluateDispatchPolicy(
			evalInput({
				policy,
				toolOptions: { tools: ["read", "submit_output"] },
				explicit: { tools: true },
			}),
		);
		expect(withoutSchema.ok).toBe(false);
		if (!withoutSchema.ok) {
			expect(withoutSchema.rule).toBe("allowedTools");
			expect(withoutSchema.error).toContain("'submit_output'");
		}

		const withSchema = evaluateDispatchPolicy(
			evalInput({
				policy,
				toolOptions: { tools: ["read", "submit_output"] },
				outputSchema: { type: "object" },
				explicit: { tools: true },
			}),
		);
		expect(withSchema.ok).toBe(true);
		if (withSchema.ok) expect(withSchema.effective.toolOptions?.tools).toEqual(["read", "submit_output"]);

		const otherWithSchema = evaluateDispatchPolicy(
			evalInput({
				policy,
				toolOptions: { tools: ["read", "submit_other"] },
				outputSchema: { type: "object" },
				explicit: { tools: true },
			}),
		);
		expect(otherWithSchema.ok).toBe(false);
	});

	it("narrows omitted tools by allowedTools intersection and deniedTools, recording only the rule that removed tools", () => {
		const allowedOnly = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ allowedTools: ["read", "grep"] }), undefined),
				toolOptions: undefined,
				explicit: { tools: false },
			}),
		);
		expect(allowedOnly.ok).toBe(true);
		if (allowedOnly.ok) {
			expect(allowedOnly.effective.toolOptions?.tools).toEqual(["read", "grep"]);
			expect(allowedOnly.effective.applied).toEqual([
				{ rule: "allowedTools", tier: "host", value: ["read", "grep"] },
			]);
		}
		const deniedOnly = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ deniedTools: ["bash"] }), undefined),
				toolOptions: undefined,
				explicit: { tools: false },
			}),
		);
		expect(deniedOnly.ok).toBe(true);
		if (deniedOnly.ok) {
			expect(deniedOnly.effective.toolOptions?.tools).toEqual(["read", "edit", "write", "grep", "find", "ls"]);
			expect(deniedOnly.effective.applied).toEqual([
				{ rule: "deniedTools", tier: "host", value: ["bash"] },
			]);
		}
	});

	it("strips edit when omitted-tool narrowing leaves it without write", () => {
		const deniedWrite = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ deniedTools: ["write"] }), undefined),
				toolOptions: undefined,
				explicit: { tools: false },
			}),
		);
		expect(deniedWrite.ok).toBe(true);
		if (deniedWrite.ok) {
			expect(deniedWrite.effective.toolOptions?.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
			expect(deniedWrite.effective.toolOptions?.tools).not.toContain("edit");
			expect(deniedWrite.effective.toolOptions?.tools).not.toContain("write");
		}

		const allowedWithoutWrite = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ allowedTools: ["read", "edit"] }), undefined),
				toolOptions: undefined,
				explicit: { tools: false },
			}),
		);
		expect(allowedWithoutWrite.ok).toBe(true);
		if (allowedWithoutWrite.ok) {
			expect(allowedWithoutWrite.effective.toolOptions?.tools).toEqual(["read"]);
			expect(allowedWithoutWrite.effective.applied).toEqual([
				{ rule: "allowedTools", tier: "host", value: ["read", "edit"] },
			]);
		}
	});

	it("composes policy tool narrowing with excludeTools and noBuiltinTools", () => {
		const excluded = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ deniedTools: ["bash"] }), undefined),
				toolOptions: { tools: ["read", "bash"], excludeTools: ["read"] },
				explicit: { tools: false },
			}),
		);
		expect(excluded.ok).toBe(true);
		if (excluded.ok) {
			expect(excluded.effective.toolOptions?.tools).toEqual([]);
			expect(excluded.effective.hasWriteCapability).toBe(false);
		}
		const noBuiltins = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ minSandboxForWrites: "os", deniedTools: ["bash"] }), undefined),
				toolOptions: { noBuiltinTools: true },
				explicit: { tools: false },
			}),
		);
		expect(noBuiltins.ok && noBuiltins.effective.hasWriteCapability).toBe(false);
		expect(noBuiltins.ok && noBuiltins.effective.sandbox).toBe("none");
	});

	it("models noBuiltinTools extension tools as write-capable and enforces tool rules non-vacuously", () => {
		expect(resolveEffectiveToolset({ noBuiltinTools: true })).toEqual({
			builtins: [],
			extensionTools: true,
		});
		expect(effectiveToolset({ noBuiltinTools: true })).toEqual([OPAQUE_EXTENSION_TOOLS]);
		expect(hasWriteCapability({ noBuiltinTools: true })).toBe(true);
		expect(hasWriteCapability({ noBuiltinTools: true, tools: [] })).toBe(false);
		expect(resolveEffectiveToolset({ noBuiltinTools: true, tools: [] })).toEqual({
			builtins: [],
			extensionTools: false,
		});

		// Falsifier 4 without a tool rule: extension/custom tools may write, so the
		// write qualifier still applies instead of treating the toolset as empty.
		const writeFloor = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ minSandboxForWrites: "os" }), undefined),
				toolOptions: { noBuiltinTools: true },
				explicit: { tools: false },
			}),
		);
		expect(writeFloor.ok).toBe(true);
		if (writeFloor.ok) {
			expect(writeFloor.effective.hasWriteCapability).toBe(true);
			expect(writeFloor.effective.sandbox).toBe("os");
			expect(writeFloor.effective.applied).toContainEqual({
				rule: "minSandboxForWrites",
				tier: "host",
				value: "os",
			});
		}
		const gitFloor = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ requiredGitModeForWrites: "worktree" }), undefined),
				toolOptions: { noBuiltinTools: true },
				explicit: { tools: false, gitMode: false },
			}),
		);
		expect(gitFloor.ok).toBe(true);
		if (gitFloor.ok) expect(gitFloor.effective.gitMode).toBe("worktree");

		// Omitted tools under a tool rule cannot pretend the extension/custom set is
		// empty; the enforceable narrowing is zero tools (--no-tools).
		const allowedOpaque = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ allowedTools: ["read"] }), undefined),
				toolOptions: { noBuiltinTools: true },
				explicit: { tools: false },
			}),
		);
		expect(allowedOpaque.ok).toBe(true);
		if (allowedOpaque.ok) {
			expect(allowedOpaque.effective.toolOptions?.tools).toEqual([]);
			expect(allowedOpaque.effective.hasWriteCapability).toBe(false);
			expect(allowedOpaque.effective.applied).toContainEqual({
				rule: "allowedTools",
				tier: "host",
				value: ["read"],
			});
		}

		// Explicit tools plus noBuiltinTools keeps extension/custom tools that a
		// tool policy cannot verify, so it refuses rather than silently allowing them.
		const explicitOpaque = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(doc({ allowedTools: ["read"] }), undefined),
				toolOptions: { noBuiltinTools: true, tools: ["read"] },
				explicit: { tools: true },
			}),
		);
		expect(explicitOpaque.ok).toBe(false);
		if (!explicitOpaque.ok) {
			expect(explicitOpaque.rule).toBe("allowedTools");
			expect(explicitOpaque.error).toContain("noBuiltinTools");
		}

		// An explicit tools declaration with toolOptions.tools undefined must not
		// pass vacuously either: noBuiltinTools still retains extension/custom tools.
		for (const [rule, policy] of [
			["allowedTools", doc({ allowedTools: ["read"] })],
			["deniedTools", doc({ deniedTools: ["bash"] })],
		] as const) {
			const explicitUndefined = evaluateDispatchPolicy(
				evalInput({
					policy: mergePolicies(undefined, policy),
					toolOptions: { noBuiltinTools: true },
					explicit: { tools: true },
				}),
			);
			expect(explicitUndefined.ok, `${rule} must refuse explicit extension tools`).toBe(false);
			if (!explicitUndefined.ok) {
				expect(explicitUndefined.tier).toBe("repo");
				expect(explicitUndefined.rule).toBe(rule);
				expect(explicitUndefined.error).toContain("noBuiltinTools");
			}
		}

		// An explicit empty allowlist still disables extension tools, so it passes.
		const explicitDisabled = evaluateDispatchPolicy(
			evalInput({
				policy: mergePolicies(undefined, doc({ allowedTools: ["read"] })),
				toolOptions: { noBuiltinTools: true, tools: [] },
				explicit: { tools: true },
			}),
		);
		expect(explicitDisabled.ok).toBe(true);
	});

	it("refuses an explicit timeout that normalization dropped as over-ceiling", () => {
		const policy = mergePolicies(doc({ maxTimeoutMs: 600_000 }), undefined);
		const refused = evaluateDispatchPolicy(
			evalInput({
				policy,
				timeout: undefined,
				declaredTimeout: 2 ** 31,
				explicit: { timeout: true },
			}),
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.tier).toBe("host");
			expect(refused.rule).toBe("maxTimeoutMs");
			expect(refused.error).toContain(`${2 ** 31}ms`);
		}
		// Non-explicit dropped timeouts still adopt the ceiling on the background path.
		const adopted = evaluateDispatchPolicy(
			evalInput({
				policy,
				timeout: undefined,
				isBackground: true,
				explicit: { timeout: false },
			}),
		);
		expect(adopted.ok).toBe(true);
		if (adopted.ok) expect(adopted.effective.timeout).toBe(600_000);
	});

	it("allowSandboxNetwork false forbids explicit true and clamps a non-explicit true", () => {
		const policy = mergePolicies(doc({ allowSandboxNetwork: false }), undefined);
		const refused = evaluateDispatchPolicy(
			evalInput({ policy, sandboxNetwork: true, explicit: { sandboxNetwork: true } }),
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.tier).toBe("host");
			expect(refused.rule).toBe("allowSandboxNetwork");
		}
		const clamped = evaluateDispatchPolicy(
			evalInput({ policy, sandboxNetwork: true, explicit: { sandboxNetwork: false } }),
		);
		expect(clamped.ok).toBe(true);
		if (clamped.ok) {
			expect(clamped.effective.sandboxNetwork).toBe(false);
			expect(clamped.effective.applied).toContainEqual({
				rule: "allowSandboxNetwork",
				tier: "host",
				value: false,
			});
		}
	});

	it("requiredGitModeForWrites applies only to write-capable tasks and refuses explicit conflicts", () => {
		const policy = mergePolicies(doc({ requiredGitModeForWrites: "branch" }), undefined);
		const readOnly = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: { tools: [...READ_ONLY_TOOLS] }, explicit: { gitMode: true } }),
		);
		expect(readOnly.ok).toBe(true);
		if (readOnly.ok) expect(readOnly.effective.gitMode).toBe("none");
		const writeExplicitNone = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: { tools: ["bash"] }, gitMode: "none", explicit: { gitMode: true } }),
		);
		expect(writeExplicitNone.ok).toBe(false);
		if (!writeExplicitNone.ok) {
			expect(writeExplicitNone.tier).toBe("host");
			expect(writeExplicitNone.rule).toBe("requiredGitModeForWrites");
			expect(writeExplicitNone.error).toContain("'requiredGitModeForWrites' (host)");
		}
		const writeExplicitBranch = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: { tools: ["bash"] }, gitMode: "branch", explicit: { gitMode: true } }),
		);
		expect(writeExplicitBranch.ok).toBe(true);
		if (writeExplicitBranch.ok) expect(writeExplicitBranch.effective.applied).toEqual([]);
	});

	it("adopts the required git floor for session defaults and refuses required worktree in chain/graph", () => {
		const branchPolicy = mergePolicies(doc({ requiredGitModeForWrites: "branch" }), undefined);
		const adopted = evaluateDispatchPolicy(
			evalInput({ policy: branchPolicy, toolOptions: { tools: ["bash"] }, gitMode: "none", explicit: { gitMode: false } }),
		);
		expect(adopted.ok).toBe(true);
		if (adopted.ok) {
			expect(adopted.effective.gitMode).toBe("branch");
			expect(adopted.effective.gitModeExplicit).toBe(true);
			expect(adopted.effective.gitModeRule).toEqual({ rule: "requiredGitModeForWrites", tier: "host" });
			expect(adopted.effective.applied).toContainEqual({
				rule: "requiredGitModeForWrites",
				tier: "host",
				value: "branch",
			});
		}
		const worktreePolicy = mergePolicies(undefined, doc({ requiredGitModeForWrites: "worktree" }));
		const worktree = evaluateDispatchPolicy(
			evalInput({ policy: worktreePolicy, toolOptions: { tools: ["write"] }, gitMode: "none", explicit: { gitMode: false } }),
		);
		expect(worktree.ok).toBe(true);
		if (worktree.ok) expect(worktree.effective.gitMode).toBe("worktree");
		const chainAdopted = evaluateDispatchPolicy(
			evalInput({
				policy: worktreePolicy,
				shape: "chain",
				toolOptions: { tools: ["write"] },
				gitMode: "none",
				explicit: { gitMode: false },
			}),
		);
		expect(chainAdopted.ok).toBe(true);
		if (chainAdopted.ok) {
			expect(chainAdopted.effective.gitMode).toBe("worktree");
		}
	});

	it("background parallel fan-out adopts worktree when requiredGitModeForWrites is branch", () => {
		const policy = mergePolicies(undefined, doc({ requiredGitModeForWrites: "branch" }));
		const adopted = evaluateDispatchPolicy(
			evalInput({
				policy,
				shape: "parallel",
				isBackground: true,
				toolOptions: { tools: ["write"] },
				gitMode: "none",
				explicit: { gitMode: false },
			}),
		);
		expect(adopted.ok).toBe(true);
		if (adopted.ok) {
			expect(adopted.effective.gitMode).toBe("worktree");
			expect(adopted.effective.gitModeExplicit).toBe(true);
			expect(adopted.effective.gitModeRule).toEqual({
				rule: "requiredGitModeForWrites",
				tier: "repo",
			});
		}
	});

	it("allowed/denied git mode lists refuse explicit conflicts and tighten defaults to a permitted mode", () => {
		const policy = mergePolicies(undefined, doc({ deniedGitModes: ["none"], allowedGitModes: ["branch", "worktree"] }));
		const explicitDenied = evaluateDispatchPolicy(
			evalInput({ policy, gitMode: "none", explicit: { gitMode: true } }),
		);
		expect(explicitDenied.ok).toBe(false);
		if (!explicitDenied.ok) {
			expect(explicitDenied.tier).toBe("repo");
			expect(explicitDenied.rule).toBe("deniedGitModes");
		}
		const tightened = evaluateDispatchPolicy(
			evalInput({ policy, gitMode: "none", explicit: { gitMode: false } }),
		);
		expect(tightened.ok).toBe(true);
		if (tightened.ok) {
			expect(tightened.effective.gitMode).toBe("branch");
			expect(tightened.effective.gitModeExplicit).toBe(true);
			expect(tightened.effective.gitModeRule).toEqual({ rule: "deniedGitModes", tier: "repo" });
		}
		const allowedOnlyPolicy = mergePolicies(undefined, doc({ allowedGitModes: ["worktree"] }));
		const graphAllowed = evaluateDispatchPolicy(
			evalInput({ policy: allowedOnlyPolicy, shape: "graph", gitMode: "none", explicit: { gitMode: false } }),
		);
		expect(graphAllowed.ok).toBe(true);
		if (graphAllowed.ok) {
			expect(graphAllowed.effective.gitMode).toBe("worktree");
		}
		const explicitNotAllowed = evaluateDispatchPolicy(
			evalInput({ policy: allowedOnlyPolicy, gitMode: "branch", explicit: { gitMode: true } }),
		);
		expect(explicitNotAllowed.ok).toBe(false);
		if (!explicitNotAllowed.ok) expect(explicitNotAllowed.rule).toBe("allowedGitModes");
	});

	it("clamps omitted timeouts to maxTimeoutMs and refuses explicit over-ceiling timeouts", () => {
		const policy = mergePolicies(doc({ maxTimeoutMs: 1000 }), undefined);
		const refused = evaluateDispatchPolicy(
			evalInput({ policy, timeout: 5000, explicit: { timeout: true } }),
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.tier).toBe("host");
			expect(refused.rule).toBe("maxTimeoutMs");
			expect(refused.error).toContain("5000ms");
		}
		const explicitWithin = evaluateDispatchPolicy(
			evalInput({ policy, timeout: 500, explicit: { timeout: true } }),
		);
		expect(explicitWithin.ok && explicitWithin.effective.timeout).toBe(500);
		expect(explicitWithin.ok && explicitWithin.effective.applied).toEqual([]);
		const fgAdopt = evaluateDispatchPolicy(
			evalInput({ policy, timeout: undefined, isBackground: false, explicit: { timeout: false } }),
		);
		expect(fgAdopt.ok).toBe(true);
		if (fgAdopt.ok) {
			expect(fgAdopt.effective.timeout).toBe(1000);
			expect(fgAdopt.effective.applied).toContainEqual({ rule: "maxTimeoutMs", tier: "host", value: 1000 });
		}
		const bgAdopt = evaluateDispatchPolicy(
			evalInput({ policy, timeout: undefined, isBackground: true, explicit: { timeout: false } }),
		);
		expect(bgAdopt.ok && bgAdopt.effective.timeout).toBe(1000);
		const bgUnderDefaultCap = mergePolicies(doc({ maxTimeoutMs: 3_600_000 }), undefined);
		const bgKeepsDefault = evaluateDispatchPolicy(
			evalInput({ policy: bgUnderDefaultCap, timeout: undefined, isBackground: true, explicit: { timeout: false } }),
		);
		expect(bgKeepsDefault.ok).toBe(true);
		if (bgKeepsDefault.ok) {
			expect(bgKeepsDefault.effective.timeout).toBeUndefined();
			expect(bgKeepsDefault.effective.applied).toEqual([]);
		}
	});

	it("clamps a non-explicit timeout that exceeds the ceiling instead of refusing", () => {
		const policy = mergePolicies(doc({ maxTimeoutMs: 1000 }), undefined);
		const clamped = evaluateDispatchPolicy(
			evalInput({ policy, timeout: 5000, explicit: { timeout: false } }),
		);
		expect(clamped.ok).toBe(true);
		if (clamped.ok) {
			expect(clamped.effective.timeout).toBe(1000);
			expect(clamped.effective.applied).toContainEqual({ rule: "maxTimeoutMs", tier: "host", value: 1000 });
		}
	});

	it("enforces allowedModels/deniedModels case-insensitively (exact or provider/*)", () => {
		const policy = mergePolicies(
			doc({ allowedModels: ["anthropic/*", "openai/GPT-5"], deniedModels: ["google/*"] }),
			doc({ deniedModels: ["openai/gpt-5"] }),
		);
		expect(checkPolicyModel(policy, "Anthropic/Claude-Sonnet-4")).toEqual({ ok: true });
		expect(checkPolicyModel(policy, "openai/gpt-5").ok).toBe(false);
		expect(checkPolicyModel(policy, "Google/gemini-3").ok).toBe(false);
		expect(checkPolicyModel(policy, "meta/llama").ok).toBe(false);
		const denied = checkPolicyModel(policy, "google/gemini-3");
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			expect(denied.rule).toBe("deniedModels");
			// The merged denylist is owned by the tier that widened it (repo added openai/gpt-5).
			expect(denied.tier).toBe("repo");
		}
		const hostOnlyDenied = checkPolicyModel(
			mergePolicies(doc({ deniedModels: ["google/*"] }), undefined),
			"google/gemini-3",
		);
		expect(hostOnlyDenied.ok).toBe(false);
		if (!hostOnlyDenied.ok) expect(hostOnlyDenied.tier).toBe("host");
		const notAllowed = checkPolicyModel(policy, "meta/llama");
		expect(notAllowed.ok).toBe(false);
		if (!notAllowed.ok) expect(notAllowed.rule).toBe("allowedModels");
		const viaEvaluator = evaluateDispatchPolicy(evalInput({ policy, model: "meta/llama" }));
		expect(viaEvaluator.ok).toBe(false);
	});

	it("returns the effective policy snapshot, provenance, and limits for audit", () => {
		const policy = mergePolicies(
			doc({ maxCostUsd: 2, maxConcurrency: 3, maxDepth: 1 }),
			doc({ minSandbox: "os", deniedTools: ["bash"], maxTimeoutMs: 5000 }),
		);
		const evaluated = evaluateDispatchPolicy(
			evalInput({
				policy,
				model: "anthropic/claude-sonnet-4",
				toolOptions: undefined,
				explicit: { tools: false },
			}),
		);
		expect(evaluated.ok).toBe(true);
		if (!evaluated.ok) return;
		expect(evaluated.effective.sandbox).toBe("os");
		expect(evaluated.effective.timeout).toBe(5000);
		expect(evaluated.effective.provenance).toEqual({
			maxCostUsd: "host",
			maxConcurrency: "host",
			maxDepth: "host",
			minSandbox: "repo",
			deniedTools: "repo",
			maxTimeoutMs: "repo",
		});
		expect(evaluated.effective.limits.maxCostUsd).toEqual({ value: 2, tier: "host" });
		const snapshot = buildRunPolicySnapshot({ model: "anthropic/claude-sonnet-4", effective: evaluated.effective });
		expect(snapshot.effective).toMatchObject({
			sandbox: "os",
			sandboxNetwork: false,
			gitMode: "none",
			timeout: 5000,
			tools: ["read", "edit", "write", "grep", "find", "ls"],
			model: "anthropic/claude-sonnet-4",
			maxCostUsd: 2,
			maxConcurrency: 3,
			maxDepth: 1,
			maxTimeoutMs: 5000,
		});
		expect(snapshot.applied.length).toBe(evaluated.effective.applied.length);
		const note = formatPolicyApplicationNote(snapshot.applied);
		expect(note).toContain("- minSandbox (repo): os");
		expect(formatPolicyApplicationNote([])).toBe("");
	});
});

// ---------------------------------------------------------------------------
// Resource-cap helpers (D7/D8) and explicit-flag derivation (D5)
// ---------------------------------------------------------------------------

describe("resource-cap helpers and explicit flag derivation", () => {
	const policy = mergePolicies(
		doc({ maxConcurrency: 2, maxDepth: 1, maxCostUsd: 2.5 }),
		undefined,
	);

	it("effectiveForegroundConcurrency computes min(config, policy), treating 0 as unlimited", () => {
		expect(effectiveForegroundConcurrency(0, policy)).toEqual({
			value: 2,
			rule: { value: 2, tier: "host" },
		});
		expect(effectiveForegroundConcurrency(1, policy)).toEqual({ value: 1 });
		expect(effectiveForegroundConcurrency(4, policy)).toEqual({
			value: 2,
			rule: { value: 2, tier: "host" },
		});
		const unconstrained = mergePolicies(undefined, undefined);
		expect(effectiveForegroundConcurrency(4, unconstrained)).toEqual({ value: 4 });
	});

	it("backgroundConcurrencyViolation refuses only when active + batch exceeds maxConcurrency", () => {
		expect(backgroundConcurrencyViolation(0, 2, policy)).toBeUndefined();
		expect(backgroundConcurrencyViolation(1, 1, policy)).toBeUndefined();
		expect(backgroundConcurrencyViolation(1, 2, policy)).toEqual({ value: 2, tier: "host" });
		expect(backgroundConcurrencyViolation(5, 1, mergePolicies(undefined, undefined))).toBeUndefined();
	});

	it("effectiveMaxDepth and effectiveSessionCostLimit tighten config limits with policy provenance", () => {
		expect(effectiveMaxDepth(3, policy)).toEqual({
			value: 1,
			rule: { value: 1, tier: "host" },
		});
		expect(effectiveMaxDepth(0, policy)).toEqual({ value: 0 });
		expect(effectiveMaxDepth(1, policy)).toEqual({
			value: 1,
			rule: { value: 1, tier: "host" },
		});
		expect(effectiveSessionCostLimit(0, policy)).toEqual({
			value: 2.5,
			rule: { value: 2.5, tier: "host" },
		});
		expect(effectiveSessionCostLimit(5, policy)).toEqual({
			value: 2.5,
			rule: { value: 2.5, tier: "host" },
		});
		expect(effectiveSessionCostLimit(1, policy)).toEqual({ value: 1 });
		const unconstrained = mergePolicies(undefined, undefined);
		expect(effectiveMaxDepth(3, unconstrained)).toEqual({ value: 3 });
		expect(effectiveSessionCostLimit(0, unconstrained)).toEqual({ value: 0 });
	});

	it("derives explicit flags from call params, presets, and dryRun (session defaults are not explicit)", () => {
		expect(derivePolicyExplicitFlags({}, null)).toEqual({
			sandbox: false,
			sandboxNetwork: false,
			gitMode: false,
			timeout: false,
			tools: false,
			maxRunCostUsd: false,
			maxTokens: false,
		});
		expect(
			derivePolicyExplicitFlags(
				{ sandbox: "os", sandboxNetwork: false, gitMode: "branch", timeout: 100, tools: ["read"] },
				null,
			),
		).toEqual({ sandbox: true, sandboxNetwork: true, gitMode: true, timeout: true, tools: true, maxRunCostUsd: false, maxTokens: false });
		expect(
			derivePolicyExplicitFlags({}, { name: "branch", sandbox: "os", sandboxNetwork: true, timeout: 50, tools: ["read"] }),
		).toEqual({ sandbox: true, sandboxNetwork: true, gitMode: true, timeout: true, tools: true, maxRunCostUsd: false, maxTokens: false });
		expect(derivePolicyExplicitFlags({ dryRun: true }, null).gitMode).toBe(true);
		expect(derivePolicyExplicitFlags({}, null, true).gitMode).toBe(true);
	});

	it("computes effective toolsets and write capability from the resolved toolset", () => {
		expect(effectiveToolset(undefined)).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
		expect(effectiveToolset({ tools: ["read", "read", "bash"], excludeTools: ["bash"] })).toEqual(["read"]);
		expect(effectiveToolset({ tools: ["read", "bash"], noBuiltinTools: true })).toEqual([
			OPAQUE_EXTENSION_TOOLS,
		]);
		expect(effectiveToolset({ tools: [], noBuiltinTools: true })).toEqual([]);
		expect(hasWriteCapability({ tools: [...READ_ONLY_TOOLS] })).toBe(false);
		expect(hasWriteCapability({ tools: ["read", "edit"] })).toBe(true);
		expect(hasWriteCapability(undefined)).toBe(true);
		expect(hasWriteCapability({ noBuiltinTools: true })).toBe(true);
	});

	it("tightestConcurrencyPolicy picks the strictest unit policy for a shared chain slot", () => {
		const looser = mergePolicies(doc({ maxConcurrency: 4 }), undefined);
		const stricter = mergePolicies(doc({ maxConcurrency: 1 }), undefined);
		expect(tightestConcurrencyPolicy([looser, stricter])).toBe(stricter);
		expect(tightestConcurrencyPolicy([stricter, looser])).toBe(stricter);
		expect(tightestConcurrencyPolicy([looser, mergePolicies(undefined, undefined)])).toBe(looser);
		expect(tightestConcurrencyPolicy([mergePolicies(undefined, undefined), undefined])).toBeUndefined();
	});
});
