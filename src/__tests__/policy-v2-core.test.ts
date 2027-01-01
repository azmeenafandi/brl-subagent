// Purpose: Policy v2 core tests — v1/v2 validation, monotonic merge, budget ceilings, path-deny sandbox promotion, glob matcher, DLP engine, and snapshot rendering.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildRunPolicySnapshot,
	derivePolicyExplicitFlags,
	evaluateDispatchPolicy,
	formatPolicyInspection,
	loadEffectivePolicy,
	mergePolicies,
	validatePolicyDocument,
	type EffectivePolicy,
	type EvaluateDispatchPolicyInput,
	type PolicyDocument,
	type PolicyExplicitFlags,
} from "../policy";
import {
	checkDeniedRepoPath,
	expandExistingRepoMatches,
	expandExistingRepoMatchesStrict,
	findDeniedPathUnderSearchRoot,
	globMatches,
	isCaseInsensitiveGlobPlatform,
	resolveRepoPath,
	searchRootTouchesDeniedReadPath,
	validateGlobPattern,
} from "../policy-glob";
import {
	dlpRedactorFor,
	redactDlpText,
	redactDlpValue,
	redactToolContentBlocks,
	resolveDlpPolicy,
	scanDlpText,
	scanDlpValue,
	validateDlpConfig,
	validateDlpPattern,
	wrapLoggerWithDlp,
} from "../dlp";
import type { Logger } from "../logging";

const dirs: string[] = [];
function temp(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ALL_FALSE: PolicyExplicitFlags = {
	sandbox: false,
	sandboxNetwork: false,
	gitMode: false,
	timeout: false,
	tools: false,
	maxRunCostUsd: false,
	maxTokens: false,
};

function v2(fields: Omit<Partial<PolicyDocument>, "version"> = {}): PolicyDocument {
	return { version: 2, ...fields } as PolicyDocument;
}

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
		toolOptions: { tools: ["read", "grep", "find", "ls"] },
		model: "anthropic/claude-sonnet-4",
		explicit: { ...ALL_FALSE, tools: true, ...(explicit ?? {}) },
		...rest,
	};
}

describe("Policy v2 schema validation", () => {
	it("accepts a fully populated v2 document and preserves v1 documents", () => {
		const full = v2({
			minSandbox: "os",
			maxCostUsd: 5,
			maxRunCostUsd: 2.5,
			maxTokens: 10_000,
			deniedReadPaths: [".env", ".env.*"],
			deniedWritePaths: ["config/secrets/**"],
			dlp: {
				mode: "redact",
				builtin: true,
				customPatterns: [{ id: "internal-token", pattern: "INT-[A-Z0-9]{16}" }],
				allowlistPatterns: ["EXAMPLE-"],
			},
		});
		const result = validatePolicyDocument(full);
		expect(result.ok).toBe(true);
		expect(result.doc).toEqual(full);
		const v1 = validatePolicyDocument({ version: 1, maxCostUsd: 1 });
		expect(v1).toEqual({ ok: true, doc: { version: 1, maxCostUsd: 1 } });
	});

	it("rejects v2-only keys in a v1 document and unknown keys in v2", () => {
		for (const key of ["maxRunCostUsd", "maxTokens", "deniedReadPaths", "deniedWritePaths", "dlp"]) {
			const sample = key === "maxRunCostUsd" ? 1 : key === "maxTokens" ? 10 : key === "deniedReadPaths" || key === "deniedWritePaths" ? [".env"] : { mode: "redact" };
			const result = validatePolicyDocument({ version: 1, [key]: sample });
			expect(result.ok, key).toBe(false);
			expect(result.error).toContain("unknown top-level key");
		}
		expect(validatePolicyDocument({ version: 2, extra: true }).error).toContain("unknown top-level key");
		expect(validatePolicyDocument({ version: 3 }).error).toContain("version must be 1 or 2");
	});

	it("rejects invalid v2 numeric, glob, and dlp fields fail-closed", () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ maxRunCostUsd: 0 }, "maxRunCostUsd"],
			[{ maxRunCostUsd: Number.POSITIVE_INFINITY }, "maxRunCostUsd"],
			[{ maxTokens: 0 }, "maxTokens"],
			[{ maxTokens: 1.5 }, "maxTokens"],
			[{ deniedReadPaths: ["../.env"] }, "deniedReadPaths"],
			[{ deniedReadPaths: ["/etc/passwd"] }, "deniedReadPaths"],
			[{ deniedWritePaths: [""] }, "deniedWritePaths"],
			[{ dlp: { mode: "nope" } }, "dlp.mode"],
			[{ dlp: { mode: "redact", builtin: "yes" } }, "dlp.builtin"],
			[{ dlp: { mode: "redact", customPatterns: [{ id: "x", pattern: "(a+)+" }] } }, "nested quantifiers"],
			[{ dlp: { mode: "redact", customPatterns: [{ id: "x", pattern: "(a)\\1" }] } }, "backreferences"],
			[{ dlp: { mode: "redact", customPatterns: [{ id: "x", pattern: "[" }] } }, "not a valid regular expression"],
			[{ dlp: { mode: "redact", customPatterns: [{ id: "x", pattern: "abc" }, { id: "x", pattern: "def" }] } }, "duplicated"],
			[{ dlp: { mode: "redact", unknown: true } }, "unknown key"],
		];
		for (const [fields, needle] of cases) {
			const result = validatePolicyDocument({ version: 2, ...fields });
			expect(result.ok, JSON.stringify(fields)).toBe(false);
			expect(result.error).toContain(needle);
		}
	});

	it("rejects dlp.allowlistPatterns in the repo tier at load time", () => {
		const repo = temp("brl-policy-v2-repo-");
		const agent = temp("brl-policy-v2-agent-");
		writeJson(join(repo, ".pi", "brl-subagent", "policy.json"), {
			version: 2,
			dlp: { mode: "redact", allowlistPatterns: ["AKIA"] },
		});
		const loaded = loadEffectivePolicy({ cwd: repo, agentDir: agent, repoRoot: repo });
		expect(loaded.ok).toBe(false);
		if (!loaded.ok) {
			expect(loaded.tier).toBe("repo");
			expect(loaded.error).toContain("allowlistPatterns");
			expect(loaded.error).toContain("host tier only");
		}
		// The same field is accepted at the host tier.
		const hostOnly = temp("brl-policy-v2-host-");
		writeJson(join(hostOnly, "brl-subagent", "policy.json"), {
			version: 2,
			dlp: { mode: "redact", allowlistPatterns: ["AKIA"] },
		});
		const hostLoad = loadEffectivePolicy({ cwd: temp("brl-policy-v2-clean-"), agentDir: hostOnly });
		expect(hostLoad.ok).toBe(true);
	});

	it("validateDlpConfig rejects repo allowlistPatterns and unsafe regexes", () => {
		expect(validateDlpConfig({ mode: "audit", allowlistPatterns: ["x"] }, { tier: "repo" }).ok).toBe(false);
		expect(validateDlpPattern("(a+)+")).toContain("nested");
		expect(validateDlpPattern("a**")).toContain("consecutive");
		expect(validateDlpPattern("ok-[A-Z]{4}")).toBeUndefined();
	});
});

describe("Policy v2 monotonic merge", () => {
	it("takes min for budget ceilings and union for denied paths", () => {
		const host = v2({
			maxRunCostUsd: 5,
			maxTokens: 10_000,
			deniedReadPaths: [".env"],
			deniedWritePaths: ["secret/**"],
		});
		const repo = v2({
			maxRunCostUsd: 2,
			maxTokens: 20_000,
			deniedReadPaths: [".env.*", ".env"],
			deniedWritePaths: ["keys/*.pem"],
		});
		const merged = mergePolicies(host, repo);
		expect(merged.maxRunCostUsd).toEqual({ value: 2, tier: "repo" });
		expect(merged.maxTokens).toEqual({ value: 10_000, tier: "host" });
		expect(merged.deniedReadPaths).toEqual({ value: [".env", ".env.*"], tier: "repo" });
		expect(merged.deniedWritePaths).toEqual({ value: ["secret/**", "keys/*.pem"], tier: "repo" });
		expect(merged.provenance).toMatchObject({
			maxRunCostUsd: "repo",
			maxTokens: "host",
			deniedReadPaths: "repo",
			deniedWritePaths: "repo",
		});
	});

	it("tightens dlp mode and unions custom patterns without repo disabling host builtins", () => {
		const host = v2({
			dlp: {
				mode: "audit",
				builtin: true,
				customPatterns: [{ id: "host-rule", pattern: "HOST-[0-9]{4}" }],
				allowlistPatterns: ["ALLOWED"],
			},
		});
		const repo = v2({
			dlp: {
				mode: "block",
				builtin: false,
				customPatterns: [
					{ id: "host-rule", pattern: "OVERRIDE" },
					{ id: "repo-rule", pattern: "REPO-[0-9]{4}" },
				],
			},
		});
		const merged = mergePolicies(host, repo);
		expect(merged.dlp?.tier).toBe("repo");
		expect(merged.dlp?.value.mode).toBe("block");
		expect(merged.dlp?.value.builtin).toBe(true);
		expect(merged.dlp?.value.customPatterns.map((entry) => entry.id)).toEqual([
			"host-rule",
			"repo-rule",
		]);
		expect(merged.dlp?.value.customPatterns[0].pattern).toBe("HOST-[0-9]{4}");
		expect(merged.dlp?.value.allowlistPatterns).toEqual(["ALLOWED"]);

		// Mode never loosens: host block + repo audit stays block.
		const hostBlock = mergePolicies(v2({ dlp: { mode: "block" } }), v2({ dlp: { mode: "audit" } }));
		expect(hostBlock.dlp?.value.mode).toBe("block");
		expect(hostBlock.dlp?.tier).toBe("host");
	});
});

describe("Policy v2 evaluator ceilings and path-deny sandbox promotion", () => {
	it("adopts omitted budget ceilings, keeps tighter explicit values, and refuses explicit overflow", () => {
		const policy = mergePolicies(undefined, v2({ maxRunCostUsd: 2, maxTokens: 500 }));
		const adopted = evaluateDispatchPolicy(evalInput({ policy }));
		expect(adopted.ok).toBe(true);
		if (!adopted.ok) return;
		expect(adopted.effective.maxRunCostUsd).toBe(2);
		expect(adopted.effective.maxTokens).toBe(500);
		expect(adopted.effective.applied).toEqual(
			expect.arrayContaining([
				{ rule: "maxRunCostUsd", tier: "repo", value: 2 },
				{ rule: "maxTokens", tier: "repo", value: 500 },
			]),
		);

		const tighter = evaluateDispatchPolicy(
			evalInput({
				policy,
				maxRunCostUsd: 1,
				maxTokens: 100,
				explicit: { maxRunCostUsd: true, maxTokens: true },
			}),
		);
		expect(tighter.ok && tighter.effective.maxRunCostUsd).toBe(1);
		expect(tighter.ok && tighter.effective.maxTokens).toBe(100);

		const costOver = evaluateDispatchPolicy(
			evalInput({ policy, maxRunCostUsd: 3, explicit: { maxRunCostUsd: true } }),
		);
		expect(costOver.ok).toBe(false);
		if (!costOver.ok) {
			expect(costOver.rule).toBe("maxRunCostUsd");
			expect(costOver.tier).toBe("repo");
			expect(costOver.error).toContain("explicitly requested 3");
		}
		const tokenOver = evaluateDispatchPolicy(
			evalInput({ policy, maxTokens: 900, explicit: { maxTokens: true } }),
		);
		expect(tokenOver.ok).toBe(false);
		if (!tokenOver.ok) expect(tokenOver.rule).toBe("maxTokens");
	});

	it("auto-promotes omitted sandbox to os when path denies + bash are active, and refuses explicit none", () => {
		const policy = mergePolicies(undefined, v2({ deniedReadPaths: [".env", ".env.*"] }));
		const promoted = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: undefined, sandbox: "none", explicit: { sandbox: false } }),
		);
		expect(promoted.ok).toBe(true);
		if (!promoted.ok) return;
		expect(promoted.effective.sandbox).toBe("os");
		expect(promoted.effective.applied).toEqual(
			expect.arrayContaining([{ rule: "deniedReadPaths", tier: "repo", value: "os" }]),
		);
		expect(promoted.effective.deniedReadPaths).toEqual([".env", ".env.*"]);

		const refused = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: undefined, sandbox: "none", explicit: { sandbox: true } }),
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok) {
			expect(refused.rule).toBe("deniedReadPaths");
			expect(refused.tier).toBe("repo");
			expect(refused.error).toContain("explicitly requested 'none'");
		}

		// Read-only tools without bash cannot bypass path denies via shell.
		const readOnly = evaluateDispatchPolicy(
			evalInput({
				policy,
				toolOptions: { tools: ["read", "grep", "find", "ls"] },
				sandbox: "none",
				explicit: { sandbox: false },
			}),
		);
		expect(readOnly.ok && readOnly.effective.sandbox).toBe("none");

		// deniedWritePaths behaves the same way for bash-enabled writes.
		const writePolicy = mergePolicies(undefined, v2({ deniedWritePaths: ["config/secrets/**"] }));
		const writeRefused = evaluateDispatchPolicy(
			evalInput({ policy: writePolicy, toolOptions: undefined, sandbox: "none", explicit: { sandbox: true } }),
		);
		expect(writeRefused.ok).toBe(false);
		if (!writeRefused.ok) expect(writeRefused.rule).toBe("deniedWritePaths");
	});

	it("exposes v2 rules in the policy snapshot and inspection output", () => {
		const policy = mergePolicies(
			v2({ maxRunCostUsd: 4, dlp: { mode: "audit" } }),
			v2({ maxRunCostUsd: 2, deniedReadPaths: [".env"], dlp: { mode: "redact" } }),
		);
		const evaluated = evaluateDispatchPolicy(
			evalInput({ policy, toolOptions: { tools: ["read"] }, explicit: { tools: true } }),
		);
		expect(evaluated.ok).toBe(true);
		if (!evaluated.ok) return;
		const snapshot = buildRunPolicySnapshot({ model: "anthropic/claude-sonnet-4", effective: evaluated.effective });
		expect(snapshot.effective.maxRunCostUsd).toBe(2);
		expect(snapshot.effective.deniedReadPaths).toEqual([".env"]);
		expect(snapshot.effective.dlp?.mode).toBe("redact");
		const inspection = formatPolicyInspection(
			{
				ok: true,
				policy,
			},
			{ hostPath: "/host/policy.json", repoPath: "/repo/policy.json" },
		);
		expect(inspection.join("\n")).toContain("maxRunCostUsd: 2 [repo]");
		expect(inspection.join("\n")).toContain("deniedReadPaths: .env [repo]");
		expect(inspection.join("\n")).toContain("dlp:");
	});

	it("derives explicit flags for budget caps from call params and presets", () => {
		expect(derivePolicyExplicitFlags({}, null)).toMatchObject({ maxRunCostUsd: false, maxTokens: false });
		expect(derivePolicyExplicitFlags({ maxRunCostUsd: 1, maxTokens: 10 }, null)).toMatchObject({
			maxRunCostUsd: true,
			maxTokens: true,
		});
		expect(
			derivePolicyExplicitFlags({}, { name: "default", maxRunCostUsd: 2, maxTokens: 20 }),
		).toMatchObject({ maxRunCostUsd: true, maxTokens: true });
	});
});

describe("Pure repo-relative glob matcher", () => {
	it("matches *, **, ?, and dotfiles deterministically", () => {
		expect(globMatches(".env", ".env")).toBe(true);
		expect(globMatches(".env", "sub/.env")).toBe(true);
		expect(globMatches(".env.*", ".env.local")).toBe(true);
		expect(globMatches("*.pem", "keys/server.pem")).toBe(true);
		expect(globMatches("*.pem", "keys/readme.txt")).toBe(false);
		expect(globMatches("config/secrets/**", "config/secrets/db/key.txt")).toBe(true);
		expect(globMatches("config/secrets/**", "config/secrets")).toBe(true);
		expect(globMatches("config/secrets/**", "config/other.txt")).toBe(false);
		expect(globMatches("src/?.ts", "src/a.ts")).toBe(true);
		expect(globMatches("src/?.ts", "src/ab.ts")).toBe(false);
		expect(globMatches("**/.env", "a/b/.env")).toBe(true);
		expect(validateGlobPattern("../x")).toBeDefined();
		expect(validateGlobPattern("/abs")).toBeDefined();
	});

	it("resolves canonical paths and rejects symlink escapes", () => {
		const root = temp("brl-glob-root-");
		const outside = temp("brl-glob-outside-");
		mkdirSync(join(root, "config", "secrets"), { recursive: true });
		writeFileSync(join(root, ".env"), "SECRET=1");
		writeFileSync(join(root, "config", "secrets", "db.txt"), "pw");
		writeFileSync(join(outside, "outside.txt"), "x");
		symlinkSync(join(root, ".env"), join(root, "link-to-env"));
		symlinkSync(join(outside, "outside.txt"), join(root, "escape-link"));

		expect(checkDeniedRepoPath(root, ".env", [".env"]).denied).toBe(true);
		expect(checkDeniedRepoPath(root, "link-to-env", [".env"]).denied).toBe(true);
		expect(checkDeniedRepoPath(root, "escape-link", ["*.txt"]).denied).toBe(true);
		expect(checkDeniedRepoPath(root, "config/secrets/db.txt", ["config/secrets/**"]).denied).toBe(true);
		expect(checkDeniedRepoPath(root, "README.md", ["config/secrets/**"]).denied).toBe(false);
	});

	it("expands existing matches and detects denied paths under search roots", () => {
		const root = temp("brl-glob-expand-");
		mkdirSync(join(root, "config", "secrets"), { recursive: true });
		writeFileSync(join(root, ".env"), "SECRET=1");
		writeFileSync(join(root, "config", "secrets", "db.txt"), "pw");
		const expanded = expandExistingRepoMatches(root, [".env", "config/secrets/**"]);
		expect(expanded.matched).toEqual([
			join(root, ".env"),
			join(root, "config", "secrets"),
		]);
		expect(searchRootTouchesDeniedReadPath(root, ".", [".env"])).toBe(true);
		expect(searchRootTouchesDeniedReadPath(root, "config", [".env"])).toBe(false);
		expect(searchRootTouchesDeniedReadPath(root, ".", [".env"], "*.ts")).toBe(false);
	});
});

describe("DLP engine", () => {
	it("detects curated built-ins and redacts deterministically with rule ids", () => {
		const dlp = resolveDlpPolicy({ mode: "redact", builtin: true, customPatterns: [], allowlistPatterns: [] });
		if (!dlp) throw new Error("expected resolved DLP");
		const text =
			"aws=AKIAABCDEFGHIJKLMNOP github=ghp_abcdefghijklmnopqrstuvwxyz012345 openai=sk-proj-abcdefghijklmnopqrstuvwxyz123456";
		const scan = scanDlpText(text, dlp);
		expect(scan.ruleIds).toEqual(
			expect.arrayContaining(["aws-access-key-id", "github-pat", "openai-api-key"]),
		);
		const redacted = redactDlpText(text, dlp);
		expect(redacted.changed).toBe(true);
		expect(redacted.text).toContain("[REDACTED:aws-access-key-id]");
		expect(redacted.text).toContain("[REDACTED:github-pat]");
		expect(redacted.text).toContain("[REDACTED:openai-api-key]");
		expect(redacted.text).not.toContain("AKIA");
		// Deterministic across repeated runs.
		expect(redactDlpText(text, dlp).text).toBe(redacted.text);

		const pem = resolveDlpPolicy({ mode: "audit", builtin: true, customPatterns: [], allowlistPatterns: [] })!;
		const pemText = "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
		expect(scanDlpText(pemText, pem).ruleIds).toContain("pem-private-key");
	});

	it("supports custom patterns, host allowlisting, and logger wrapping without global state", () => {
		const dlp = resolveDlpPolicy({
			mode: "redact",
			builtin: false,
			customPatterns: [{ id: "internal", pattern: "INT-[A-Z0-9]{8}" }],
			allowlistPatterns: ["INT-ALLOW"],
		})!;
		const text = "token INT-ABCDEFGH and allowlisted INT-ALLOWED9";
		const redacted = redactDlpText(text, dlp);
		expect(redacted.text).toContain("[REDACTED:internal]");
		expect(redacted.text).toContain("INT-ALLOWED9");
		expect(redacted.ruleIds).toEqual(["internal"]);

		const calls: Array<{ message: string; data?: Record<string, unknown> }> = [];
		const baseLog: Logger = {
			debug: () => {},
			info: (message, data) => calls.push({ message, data }),
			warn: (message, data) => calls.push({ message, data }),
			error: (message, data) => calls.push({ message, data }),
		};
		const wrapped = wrapLoggerWithDlp(baseLog, dlp);
		wrapped.info("hit INT-ABCDEFGH", { nested: { value: "INT-12345678" } });
		expect(calls[0].message).toContain("[REDACTED:internal]");
		expect(JSON.stringify(calls[0].data)).toContain("[REDACTED:internal]");
		expect(JSON.stringify(calls[0].data)).not.toContain("INT-12345678");
		// Base logger still receives unredacted data (no global mutation/shared redactor).
		baseLog.info("raw INT-ABCDEFGH");
		expect(calls[1].message).toBe("raw INT-ABCDEFGH");
		// Audit mode does not scrub logger data.
		const auditWrap = wrapLoggerWithDlp(baseLog, { ...dlp, mode: "audit" });
		expect(auditWrap).toBe(baseLog);
	});

	it("redacts text blocks and drops structured content signal via rule scan", () => {
		const dlp = resolveDlpPolicy({ mode: "redact", builtin: false, customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }], allowlistPatterns: [] })!;
		const blocks = [
			{ type: "text", text: "value TOK-123456 here" },
			{ type: "image", data: "abc" },
		];
		const result = redactToolContentBlocks(blocks, dlp);
		expect(result.changed).toBe(true);
		expect(result.ruleIds).toEqual(["tok"]);
		expect(result.content[0].text).toBe("value [REDACTED:tok] here");
		expect(result.content[1]).toEqual({ type: "image", data: "abc" });
		const redactor = dlpRedactorFor(dlp);
		expect(redactor?.("a TOK-999999 b")).toBe("a [REDACTED:tok] b");
	});
});


describe("Policy v2 review-round fixes", () => {
	it("validates DLP regexes with a token parser: accepts (?:abc)+, rejects nested/overlapping/duplicate", () => {
		expect(validateDlpPattern("(?:abc)+")).toBeUndefined();
		expect(validateDlpPattern("(?:foo|bar)+")).toBeUndefined();
		expect(validateDlpPattern("ok-[A-Z]{4}")).toBeUndefined();
		expect(validateDlpPattern("(?:a+)+")).toContain("nested");
		expect(validateDlpPattern("((a)+)+")).toContain("nested");
		expect(validateDlpPattern("(a|aa)+$")).toContain("overlapping");
		expect(validateDlpPattern("(a|a)")).toContain("duplicate");
		expect(validateDlpPattern("(a|)+")).toContain("overlapping");
		expect(validateDlpPattern("a**")).toContain("consecutive");
		expect(validateDlpPattern("a+?")).toBeUndefined();
		expect(validateDlpPattern("a??")).toBeUndefined();
		expect(validateDlpPattern("secret=.*?$")).toBeUndefined();
		expect(validateDlpPattern("token=[A-Za-z0-9]+?;")).toBeUndefined();
		// Invalid syntax is still rejected fail-closed.
		expect(validateDlpPattern("(")).toContain("not a valid");
	});

	it("rejects DLP overlap across classes, escapes, wrappers, and adjacent ambiguous quantifiers", () => {
		const unsafe = [
			"([a]|a)+$",
			"(a|[a])+$",
			"(a|\\u0061)+$",
			"([a-z]|[a-z0-9])+$",
			"(\\w|a)+$",
			"((a|aa))+$",
			"(?:(a|aa))+$",
			"a+a+",
			"\\w+\\w+",
		];
		for (const pattern of unsafe) {
			const defect = validateDlpPattern(pattern);
			expect(defect, pattern).toBeDefined();
			expect(defect, pattern).toMatch(/overlapping|duplicate|adjacent/);
		}
		for (const pattern of [
			"(?:abc)+",
			"(?:foo|bar)+",
			"(?:a|b)+",
			"(?:[a-z]|[0-9])+",
			"[A-Za-z0-9_-]{20,}",
			"\\d{4}-\\d{2}-\\d{2}",
		]) {
			expect(validateDlpPattern(pattern), pattern).toBeUndefined();
		}
	});

	it("rejects residual DLP ReDoS bypasses and benign lazy quantifiers fail closed", () => {
		const unsafe = [
			`${`a?`.repeat(20)}a+$`,
			`${`[a-z]?`.repeat(20)}[a-z]+$`,
			`${`a{1,2}`.repeat(15)}b`,
			`${`(a+)`.repeat(6)}$`,
			"a+b?a+$",
			"a+(?:x)?a+$",
			"a+b*a+$",
			"(\\n|\\cJ)+$",
			"(\\x01|\\cA)+$",
			"(?<a>a+)\\k<a>+$",
		];
		for (const pattern of unsafe) {
			const defect = validateDlpPattern(pattern);
			expect(defect, pattern).toBeDefined();
			expect(defect, pattern).toMatch(/adjacent|duplicate|overlapping|backreferences/);
		}
		for (const pattern of ["secret=.*?$", "token=[A-Za-z0-9]+?;", "a+?", "a??", "a{1,2}?"]) {
			expect(validateDlpPattern(pattern), pattern).toBeUndefined();
		}
	});

	it("rejects Annex-B legacy octal and invalid control escapes fail-closed", () => {
		const unsafe = [
			"(\\x01|\\01)+$",
			"(\\t|\\011)+$",
			"([\\x01]|[\\01])+$",
			"([\\x10]|[\\c0])+$",
			"([\\x1f]|[\\c_])+$",
		];
		for (const pattern of unsafe) {
			const defect = validateDlpPattern(pattern);
			expect(defect, pattern).toBeDefined();
			expect(defect, pattern).toMatch(/legacy octal|invalid control/);
		}
		// Benign escapes that are not Annex-B octal/control forms stay accepted.
		for (const pattern of ["(?:abc)+", "(?:foo|bar)+", "secret=.*?$", "token=[A-Za-z0-9]+?;", "\\0"]) {
			expect(validateDlpPattern(pattern), pattern).toBeUndefined();
		}
	});

	it("rejects unquantified variable-length alternation chains and terminates quickly", () => {
		const pattern = `${`(a|aa)`.repeat(25)}$`;
		const started = performance.now();
		const defect = validateDlpPattern(pattern);
		expect(defect, pattern).toBeDefined();
		expect(defect, pattern).toMatch(/adjacent|overlapping|duplicate/);
		expect(performance.now() - started).toBeLessThan(1000);
		// Fixed-length alternations remain benign when adjacent.
		expect(validateDlpPattern("(?:a|b)(?:a|b)")).toBeUndefined();
		expect(validateDlpPattern("(?:ab|cd)(?:ab|cd)")).toBeUndefined();
	});

	it("scrubs and scans arbitrarily deep and cyclic JSON values (no depth fail-open)", () => {
		const dlp = resolveDlpPolicy({
			mode: "redact",
			builtin: false,
			customPatterns: [{ id: "tok", pattern: "TOK-[0-9]{6}" }],
			allowlistPatterns: [],
		})!;
		const root: Record<string, unknown> = {};
		let cursor = root;
		for (let i = 0; i < 12; i++) {
			const next: Record<string, unknown> = { value: i === 11 ? "TOK-123456" : "safe" };
			cursor.next = next;
			cursor = next;
		}
		cursor.self = root;
		const redacted = redactDlpValue(root, dlp) as Record<string, unknown>;
		expect(JSON.stringify(redacted)).not.toContain("TOK-123456");
		expect(JSON.stringify(redacted)).toContain("[REDACTED:tok]");
		expect(JSON.stringify(redacted)).toContain("[Circular]");
		expect(scanDlpValue(root, dlp)).toEqual(["tok"]);
	});

	it("treats empty deniedReadPaths/deniedWritePaths as absent (no promotion, refusal, or rule shadowing)", () => {
		const loaded = validatePolicyDocument({
			version: 2,
			deniedReadPaths: [],
			deniedWritePaths: [],
		});
		expect(loaded.ok).toBe(true);
		if (loaded.ok) {
			expect(loaded.doc.deniedReadPaths).toBeUndefined();
			expect(loaded.doc.deniedWritePaths).toBeUndefined();
		}
		const mixed = mergePolicies(
			undefined,
			v2({ deniedReadPaths: [], deniedWritePaths: ["secret/**"] }),
		);
		expect(mixed.deniedReadPaths).toBeUndefined();
		expect(mixed.deniedWritePaths).toEqual({ value: ["secret/**"], tier: "repo" });

		const emptyPolicy = mergePolicies(undefined, v2({ deniedReadPaths: [], deniedWritePaths: [] }));
		const promoted = evaluateDispatchPolicy(
			evalInput({ policy: emptyPolicy, toolOptions: undefined, sandbox: "none", explicit: { sandbox: false } }),
		);
		expect(promoted.ok && promoted.effective.sandbox).toBe("none");
		const explicitNone = evaluateDispatchPolicy(
			evalInput({ policy: emptyPolicy, toolOptions: undefined, sandbox: "none", explicit: { sandbox: true } }),
		);
		expect(explicitNone.ok).toBe(true);

		const writeOnly = evaluateDispatchPolicy(
			evalInput({ policy: mixed, toolOptions: undefined, sandbox: "none", explicit: { sandbox: true } }),
		);
		expect(writeOnly.ok).toBe(false);
		if (!writeOnly.ok) expect(writeOnly.rule).toBe("deniedWritePaths");
	});

	it("matches case-insensitively when requested (darwin/win32 default) including Seatbelt semantics", () => {
		expect(isCaseInsensitiveGlobPlatform("darwin")).toBe(true);
		expect(isCaseInsensitiveGlobPlatform("win32")).toBe(true);
		expect(isCaseInsensitiveGlobPlatform("linux")).toBe(false);
		expect(globMatches(".env", ".ENV", { caseInsensitive: true })).toBe(true);
		expect(globMatches(".ENV.*", "sub/.env.local", { caseInsensitive: true })).toBe(true);
		expect(globMatches(".env", ".ENV", { caseInsensitive: false })).toBe(false);
		const root = temp("brl-glob-case-");
		writeFileSync(join(root, ".ENV"), "SECRET=1");
		expect(checkDeniedRepoPath(root, ".ENV", [".env"], { caseInsensitive: true }).denied).toBe(true);
	});

	it("prunes case-insensitively so CONFIG/secrets/key.txt expands and denies under CI", () => {
		const root = temp("brl-glob-ci-prefix-");
		mkdirSync(join(root, "CONFIG", "secrets"), { recursive: true });
		writeFileSync(join(root, "CONFIG", "secrets", "key.txt"), "SECRET=1");
		const expanded = expandExistingRepoMatches(root, ["config/secrets/**"], {
			caseInsensitive: true,
		});
		expect(expanded.truncated).toBe(false);
		expect(expanded.matched).toContain(join(root, "CONFIG", "secrets"));
		expect(
			expandExistingRepoMatches(root, ["config/secrets/key.txt"], { caseInsensitive: true }).matched,
		).toEqual([join(root, "CONFIG", "secrets", "key.txt")]);
		expect(
			findDeniedPathUnderSearchRoot(root, ".", ["config/secrets/**"], undefined, {
				caseInsensitive: true,
			}).denied,
		).toBe(true);
		expect(
			searchRootTouchesDeniedReadPath(root, "CONFIG", ["config/secrets/**"], undefined, {
				caseInsensitive: true,
			}),
		).toBe(true);
		expect(
			findDeniedPathUnderSearchRoot(root, "CONFIG/secrets/key.txt", ["config/secrets/**"], undefined, {
				caseInsensitive: true,
			}).denied,
		).toBe(true);
		// Case-sensitive hosts keep the exact-case contract.
		expect(expandExistingRepoMatches(root, ["config/secrets/**"], { caseInsensitive: false }).matched).toEqual([]);
		expect(
			findDeniedPathUnderSearchRoot(root, ".", ["config/secrets/**"], undefined, {
				caseInsensitive: false,
			}).denied,
		).toBe(false);
	});

	it("allows worktreeShare-style symlinks while still matching lexical paths/basenames, and does not deny unrelated escapes", () => {
		const root = temp("brl-glob-symlink-root-");
		const shared = temp("brl-glob-symlink-shared-");
		const outside = temp("brl-glob-symlink-outside-");
		mkdirSync(join(shared, "pkg"), { recursive: true });
		writeFileSync(join(shared, "pkg", "index.js"), "ok");
		writeFileSync(join(shared, ".env"), "SECRET=1");
		writeFileSync(join(outside, "hosts"), "hosts");
		writeFileSync(join(outside, ".env"), "SECRET=2");
		symlinkSync(shared, join(root, "node_modules"));
		symlinkSync(join(outside, "hosts"), join(root, "hosts-link"));
		symlinkSync(join(outside, ".env"), join(root, "target-link"));
		expect(checkDeniedRepoPath(root, "node_modules/pkg/index.js", [".env"]).denied).toBe(false);
		// Lexical repo-relative path still denies.
		expect(checkDeniedRepoPath(root, "node_modules/.env", [".env"]).denied).toBe(true);
		// Lexical symlink name matching a nested glob still denies.
		expect(checkDeniedRepoPath(root, "node_modules", ["node_modules"]).denied).toBe(true);
		// Outside target basename matching the denied glob still denies.
		expect(checkDeniedRepoPath(root, "target-link", [".env"]).denied).toBe(true);
		// Unrelated outside symlink is not pattern-independently denied.
		expect(checkDeniedRepoPath(root, "hosts-link", [".env"]).denied).toBe(false);
		// Empty/NUL path carries a reason, not a bogus rule attribution.
		const bad = checkDeniedRepoPath(root, "bad\0name", [".env"]);
		expect(bad.denied).toBe(true);
		expect(bad.rule).toBeUndefined();
		expect(bad.reason).toContain("NUL");
	});

	it("denies multi-segment globs through directory symlinks via canonical suffix matching", () => {
		const root = temp("brl-glob-multi-symlink-root-");
		const shared = temp("brl-glob-multi-symlink-shared-");
		mkdirSync(join(shared, "config", "secrets"), { recursive: true });
		mkdirSync(join(shared, "CONFIG", "secrets"), { recursive: true });
		mkdirSync(join(shared, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(shared, "config", "secrets", "key.txt"), "SECRET=1");
		writeFileSync(join(shared, "CONFIG", "secrets", "key.txt"), "SECRET=2");
		writeFileSync(join(shared, "node_modules", "pkg", "index.js"), "ok");
		writeFileSync(join(shared, "README.md"), "ok");
		symlinkSync(shared, join(root, "share"));
		symlinkSync(join(shared, "config", "secrets", "key.txt"), join(root, "key-link"));

		const denied = checkDeniedRepoPath(root, "share/config/secrets/key.txt", ["config/secrets/**"]);
		expect(denied.denied).toBe(true);
		expect(denied.rule).toBe("config/secrets/**");
		expect(checkDeniedRepoPath(root, "key-link", ["config/secrets/**"]).denied).toBe(true);
		expect(
			checkDeniedRepoPath(root, "share/CONFIG/secrets/key.txt", ["config/secrets/**"], {
				caseInsensitive: true,
			}).denied,
		).toBe(true);
		expect(
			checkDeniedRepoPath(root, "share/CONFIG/secrets/key.txt", ["config/secrets/**"], {
				caseInsensitive: false,
			}).denied,
		).toBe(false);

		// Allowed shared-root targets stay permitted.
		expect(checkDeniedRepoPath(root, "share/node_modules/pkg/index.js", ["config/secrets/**"]).denied).toBe(false);
		expect(checkDeniedRepoPath(root, "share/README.md", ["config/secrets/**"]).denied).toBe(false);

		// Search-root checks deny the lexical path through the symlink and the symlink entry itself.
		expect(findDeniedPathUnderSearchRoot(root, "share/config/secrets/key.txt", ["config/secrets/**"]).denied).toBe(true);
		expect(findDeniedPathUnderSearchRoot(root, ".", ["config/secrets/**"]).denied).toBe(true);
	});

	it("denies search roots at or under symlinked directories and symlinks in regular dirs", () => {
		const root = temp("brl-glob-search-symlink-root-");
		const shared = temp("brl-glob-search-symlink-shared-");
		mkdirSync(join(shared, "config", "secrets"), { recursive: true });
		mkdirSync(join(shared, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(shared, "config", "secrets", "key.txt"), "SECRET=1");
		writeFileSync(join(shared, "node_modules", "pkg", "index.js"), "ok");
		mkdirSync(join(root, "config", "secrets"), { recursive: true });
		mkdirSync(join(root, "other"), { recursive: true });
		mkdirSync(join(root, "envdir"), { recursive: true });
		writeFileSync(join(root, "config", "secrets", "internal.txt"), "SECRET=2");
		writeFileSync(join(root, "other", "plain.txt"), "ok");
		writeFileSync(join(root, ".env"), "SECRET=3");
		symlinkSync(shared, join(root, "share"));
		symlinkSync(join(root, "config", "secrets", "internal.txt"), join(root, "other", "alias.txt"));
		symlinkSync(join(root, ".env"), join(root, "envdir", "env-link"));

		const patterns = ["config/secrets/**"];
		// Search root is the directory symlink itself.
		expect(findDeniedPathUnderSearchRoot(root, "share", patterns).denied).toBe(true);
		// Search root is a directory under the symlink ancestor (lexical pruning unsound).
		expect(findDeniedPathUnderSearchRoot(root, "share/config", patterns).denied).toBe(true);
		// Search root is a regular directory containing a file symlink to a denied target.
		expect(findDeniedPathUnderSearchRoot(root, "other", patterns).denied).toBe(true);
		// Basename matching still covers symlinks after removing the redundant fallback.
		expect(findDeniedPathUnderSearchRoot(root, "envdir", [".env"]).denied).toBe(true);
		// Allowed shared-root subtrees stay permitted.
		expect(findDeniedPathUnderSearchRoot(root, "share/node_modules", patterns).denied).toBe(false);
	});

	it("documents the accepted boundary: symlinks nested under lexically pruned dirs are skipped by root walks", () => {
		const root = temp("brl-glob-nested-symlink-root-");
		const outside = temp("brl-glob-nested-symlink-outside-");
		mkdirSync(join(root, "x", "deep"), { recursive: true });
		mkdirSync(join(outside, "config", "secrets"), { recursive: true });
		writeFileSync(join(outside, "config", "secrets", "key.txt"), "SECRET=1");
		symlinkSync(join(outside, "config", "secrets", "key.txt"), join(root, "x", "deep", "link.txt"));
		const patterns = ["config/secrets/**"];
		// Direct reads resolve the symlink canonically and stay denied.
		expect(checkDeniedRepoPath(root, "x/deep/link.txt", patterns).denied).toBe(true);
		// Starting the walk inside the pruned directory reaches the symlink entry.
		expect(findDeniedPathUnderSearchRoot(root, "x/deep", patterns).denied).toBe(true);
		// Accepted tradeoff: a walk from x or . prunes the x subtree lexically before
		// the nested symlink is seen, avoiding full-tree walks across node_modules/.
		expect(findDeniedPathUnderSearchRoot(root, "x", patterns).denied).toBe(false);
		expect(findDeniedPathUnderSearchRoot(root, ".", patterns).denied).toBe(false);
	});

	it("resolves a cwd with a symlinked ancestor consistently (canonical root comparison)", () => {
		const real = temp("brl-glob-real-");
		const linkParent = temp("brl-glob-link-");
		const cwdReal = join(real, "proj");
		mkdirSync(cwdReal, { recursive: true });
		writeFileSync(join(cwdReal, ".env"), "SECRET=1");
		writeFileSync(join(cwdReal, "file.txt"), "ok");
		const cwdLink = join(linkParent, "proj");
		symlinkSync(cwdReal, cwdLink);
		const resolved = resolveRepoPath(cwdLink, "file.txt");
		expect(resolved.symlinkEscape).toBe(false);
		expect(resolved.canonicalRelative).toBe("file.txt");
		expect(checkDeniedRepoPath(cwdLink, join(cwdReal, ".env"), [".env"]).denied).toBe(true);
		expect(checkDeniedRepoPath(cwdLink, "file.txt", [".env"]).denied).toBe(false);
	});

	it("walks exhaustively past artificial entry/depth caps and prunes filtered large-repo searches", () => {
		const root = temp("brl-glob-walk-");
		mkdirSync(join(root, "many"));
		for (let i = 0; i < 4100; i++) {
			writeFileSync(join(root, "many", `f${i}.txt`), "x");
		}
		writeFileSync(join(root, "many", "readme.md"), "md");
		// Non-matching filter on a >4000-entry repo stays allowed.
		expect(searchRootTouchesDeniedReadPath(root, ".", [".env"], "*.md")).toBe(false);
		writeFileSync(join(root, "many", "deep.md"), "md");
		// A denied .env that the filter cannot surface stays allowed; a denied .md does not.
		writeFileSync(join(root, "many", ".env"), "SECRET=1");
		expect(searchRootTouchesDeniedReadPath(root, ".", [".env"], "*.md")).toBe(false);
		writeFileSync(join(root, "many", "leak.md"), "secret");
		expect(searchRootTouchesDeniedReadPath(root, ".", ["*.md"], "*.md")).toBe(true);

		// Depth > 12 is no longer truncated/missed.
		const deep = temp("brl-glob-deep-");
		let dir = deep;
		for (let i = 0; i < 15; i++) {
			dir = join(dir, `d${i}`);
			mkdirSync(dir);
		}
		writeFileSync(join(dir, ".env"), "SECRET=1");
		const expanded = expandExistingRepoMatches(deep, [".env"]);
		expect(expanded.truncated).toBe(false);
		expect(expanded.matched).toEqual([join(dir, ".env")]);
		expect(searchRootTouchesDeniedReadPath(deep, ".", [".env"])).toBe(true);

		// Explicit truncation is reported consistently and the strict helper fails closed.
		const limited = expandExistingRepoMatches(deep, [".env"], { maxEntries: 0 });
		expect(limited.truncated).toBe(true);
		expect(() => expandExistingRepoMatchesStrict(deep, [".env"], "test backend", { maxEntries: 0 })).toThrow(
			/truncated/,
		);
		expect(searchRootTouchesDeniedReadPath(deep, ".", [".env"], undefined, { maxDepth: 0 })).toBe(true);
	});
});
