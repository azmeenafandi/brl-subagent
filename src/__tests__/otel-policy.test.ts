import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildRunPolicySnapshot,
	derivePolicyExplicitFlags,
	evaluateDispatchPolicy,
	formatPolicyInspection,
	formatPolicySummaryLine,
	loadEffectivePolicy,
	mergePolicies,
	sanitizeTelemetryForOutput,
	validatePolicyDocument,
	type EvaluateDispatchPolicyInput,
	type PolicyExplicitFlags,
} from "../policy";
import { buildDockerRunArgs } from "../sandbox-docker";
import { resolveSandboxPolicy as resolvePolicy } from "../sandbox-policy";
import { buildSandboxedEnv } from "../sandbox-os";
import { createBackgroundEnvSpawnHook } from "../sandbox-extension";
import { createPolicyRuntimeBashSpawnHook } from "../policy-runtime-extension";
import otelEnvExtension, { createOtelEnvBashSpawnHook } from "../otel-env-extension";
import {
	BRL_OTEL_FILE_ENV_KEY,
	OTEL_HEADERS_ENV_KEY,
} from "../otel-exporter";

const dirs: string[] = [];
function temp(prefix = "brl-otel-policy-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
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

const HOST_TELEMETRY = {
	endpoint: "http://127.0.0.1:4318",
	serviceName: "host-service",
	headers: { authorization: "Bearer TOP_SECRET_OTLP_HEADER" },
};

describe("Policy v2 telemetry seam", () => {
	it("rejects telemetry in v1 documents and at the repo tier, accepts host v2", () => {
		const v1 = validatePolicyDocument({ version: 1, telemetry: HOST_TELEMETRY });
		expect(v1.ok).toBe(false);
		expect(v1.error).toContain("telemetry");

		const repo = validatePolicyDocument(
			{ version: 2, telemetry: HOST_TELEMETRY },
			{ tier: "repo" },
		);
		expect(repo.ok).toBe(false);
		expect(repo.error).toContain("telemetry is permitted at the host tier only");

		const host = validatePolicyDocument(
			{ version: 2, telemetry: HOST_TELEMETRY },
			{ tier: "host" },
		);
		expect(host.ok).toBe(true);
		expect(host.doc?.telemetry).toEqual(HOST_TELEMETRY);

		const bad = validatePolicyDocument({
			version: 2,
			telemetry: { endpoint: "not a url", headers: { "bad name": "x" } },
		});
		expect(bad.ok).toBe(false);
		expect(bad.error).toContain("telemetry.endpoint");
	});

	it("fails closed at load time for repo-tier telemetry and accepts host-only telemetry", () => {
		const repoRoot = temp();
		const home = temp();
		writeJson(join(repoRoot, ".pi", "brl-subagent", "policy.json"), {
			version: 2,
			telemetry: HOST_TELEMETRY,
		});
		const rejected = loadEffectivePolicy({ cwd: repoRoot, repoRoot, homeDir: home });
		expect(rejected.ok).toBe(false);
		if (!rejected.ok) {
			expect(rejected.tier).toBe("repo");
			expect(rejected.error).toContain("telemetry");
		}

		rmSync(join(repoRoot, ".pi"), { recursive: true, force: true });
		const hostDir = join(home, ".pi", "agent", "brl-subagent");
		mkdirSync(hostDir, { recursive: true });
		writeFileSync(join(hostDir, "policy.json"), JSON.stringify({ version: 2, telemetry: HOST_TELEMETRY }), {
			mode: 0o600,
		});
		const loaded = loadEffectivePolicy({ cwd: repoRoot, repoRoot, homeDir: home });
		expect(loaded.ok).toBe(true);
		if (loaded.ok) {
			expect(loaded.policy.telemetry?.value.headers?.authorization).toBe("Bearer TOP_SECRET_OTLP_HEADER");
			expect(loaded.policy.provenance.telemetry).toBe("host");
		}
	});

	it("merges telemetry from the host tier only", () => {
		const hostDoc = validatePolicyDocument({ version: 2, telemetry: HOST_TELEMETRY }).doc!;
		const repoDoc = validatePolicyDocument({
			version: 2,
			telemetry: { endpoint: "http://evil:4318" },
		}).doc!;
		const merged = mergePolicies(hostDoc, repoDoc);
		expect(merged.telemetry?.tier).toBe("host");
		expect(merged.telemetry?.value.endpoint).toBe("http://127.0.0.1:4318");
		const repoOnly = mergePolicies(undefined, repoDoc);
		expect(repoOnly.telemetry).toBeUndefined();
		expect(repoOnly.active).toBe(false);
	});

	it("never serializes raw telemetry header values into snapshots or inspection output", () => {
		const hostDoc = validatePolicyDocument({ version: 2, telemetry: HOST_TELEMETRY }).doc!;
		const policy = mergePolicies(hostDoc, undefined);
		const input: EvaluateDispatchPolicyInput = {
			policy,
			shape: "single",
			isBackground: false,
			sandbox: "none",
			sandboxNetwork: false,
			gitMode: "none",
			timeout: undefined,
			toolOptions: { tools: ["read"] },
			model: "anthropic/claude-sonnet-4",
			explicit: { ...ALL_FALSE, tools: true },
		};
		const evaluated = evaluateDispatchPolicy(input);
		expect(evaluated.ok).toBe(true);
		if (!evaluated.ok) return;
		const snapshot = buildRunPolicySnapshot({ model: "anthropic/claude-sonnet-4", effective: evaluated.effective });
		const snapshotJson = JSON.stringify(snapshot);
		expect(snapshotJson).not.toContain("TOP_SECRET_OTLP_HEADER");
		expect(snapshot.effective.telemetry?.headers?.authorization).toBe("[REDACTED]");

		const inspection = formatPolicyInspection(
			{ ok: true, policy },
			{ hostPath: "/host/policy.json", repoPath: "/repo/policy.json" },
		).join("\n");
		expect(inspection).not.toContain("TOP_SECRET_OTLP_HEADER");
		expect(inspection).toContain("authorization");
		expect(inspection).toContain("[REDACTED]");

		const note = formatPolicySummaryLine([
			{ rule: "telemetry", tier: "host", value: HOST_TELEMETRY },
		]);
		expect(note).not.toContain("TOP_SECRET_OTLP_HEADER");

		expect(JSON.stringify(sanitizeTelemetryForOutput(HOST_TELEMETRY))).not.toContain("TOP_SECRET_OTLP_HEADER");
	});
});

describe("child bash env strips OTel secrets", () => {
	it("strips OTEL headers and BRL_OTEL_FILE from the unsandboxed background/foreground hooks", () => {
		const hook = createBackgroundEnvSpawnHook("/tmp/scratch");
		const result = hook({
			command: "env",
			cwd: "/tmp",
			env: {
				[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
				[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
				PATH: "/usr/bin",
				BRL_SCRATCH: "/tmp/old",
			},
		});
		expect(result.env[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(result.env[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();
		expect(typeof result.env.PATH).toBe("string");

		const policyHook = createPolicyRuntimeBashSpawnHook();
		const policyResult = policyHook({
			command: "env",
			cwd: "/tmp",
			env: {
				[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
				[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
				PATH: "/usr/bin",
			},
		});
		expect(policyResult.env[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(policyResult.env[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();

		const plainHook = createOtelEnvBashSpawnHook();
		const plainResult = plainHook({
			command: "env",
			cwd: "/tmp",
			env: {
				[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
				[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
				PATH: "/usr/bin",
			},
		});
		expect(plainResult.env[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(plainResult.env[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();
		expect(plainResult.env.PATH).toBe("/usr/bin");
	});

	it("the plain foreground OTel extension registers a bash override with defaultActive false", async () => {
		const tools: Array<{ name: string; defaultActive?: boolean }> = [];
		await otelEnvExtension({
			registerTool: (tool: { name: string; defaultActive?: boolean }) => tools.push(tool),
		} as never);
		expect(tools).toHaveLength(1);
		expect(tools[0].name).toBe("bash");
		expect(tools[0].defaultActive).toBe(false);
	});

	it("sanitizes telemetry applied entries in run policy snapshots", () => {
		const hostDoc = validatePolicyDocument({ version: 2, telemetry: HOST_TELEMETRY }).doc!;
		const policy = mergePolicies(hostDoc, undefined);
		const input: EvaluateDispatchPolicyInput = {
			policy,
			shape: "single",
			isBackground: false,
			sandbox: "none",
			sandboxNetwork: false,
			gitMode: "none",
			timeout: undefined,
			toolOptions: { tools: ["read"] },
			model: "anthropic/claude-sonnet-4",
			explicit: { ...ALL_FALSE, tools: true },
		};
		const evaluated = evaluateDispatchPolicy(input);
		expect(evaluated.ok).toBe(true);
		if (!evaluated.ok) return;
		const snapshot = buildRunPolicySnapshot({
			model: "anthropic/claude-sonnet-4",
			effective: {
				...evaluated.effective,
				applied: [
					...evaluated.effective.applied,
					{ rule: "telemetry", tier: "host", value: HOST_TELEMETRY },
				],
			},
		});
		expect(JSON.stringify(snapshot)).not.toContain("TOP_SECRET_OTLP_HEADER");
		const appliedTelemetry = snapshot.applied.find((entry) => entry.rule === "telemetry");
		expect(appliedTelemetry).toBeDefined();
		expect(
			(appliedTelemetry!.value as { headers?: Record<string, string> }).headers?.authorization,
		).toBe("[REDACTED]");
	});

	it("strips OTel secrets from sandbox policy env, sandboxed env, and docker run args", () => {
		const cwd = temp("brl-sbx-cwd-");
		const scratch = temp("brl-sbx-scratch-");
		const resolved = resolvePolicy({
			runId: "run-1",
			tier: "os",
			cwd,
			runScratchDir: scratch,
			envOverrides: {
				[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
				[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
			},
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.policy.env[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(resolved.policy.env[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();

		resolved.policy.env[OTEL_HEADERS_ENV_KEY] = "authorization=injected";
		resolved.policy.env[BRL_OTEL_FILE_ENV_KEY] = "/tmp/injected.jsonl";
		const sandboxed = buildSandboxedEnv(resolved.policy, {
			[OTEL_HEADERS_ENV_KEY]: "authorization=override",
			[BRL_OTEL_FILE_ENV_KEY]: "/tmp/override.jsonl",
		});
		expect(sandboxed[OTEL_HEADERS_ENV_KEY]).toBeUndefined();
		expect(sandboxed[BRL_OTEL_FILE_ENV_KEY]).toBeUndefined();

		const docker = resolvePolicy({
			runId: "run-2",
			tier: "docker",
			cwd,
			runScratchDir: scratch,
			dockerImage: "brl-sandbox:test",
		});
		expect(docker.ok).toBe(true);
		if (!docker.ok) return;
		const args = buildDockerRunArgs(
			docker.policy,
			["/bin/true"],
			cwd,
			{
				[OTEL_HEADERS_ENV_KEY]: "authorization=secret",
				[BRL_OTEL_FILE_ENV_KEY]: "/tmp/otel.jsonl",
				PATH: "/usr/bin",
			},
		);
		expect(args.join(" ")).not.toContain(OTEL_HEADERS_ENV_KEY);
		expect(args.join(" ")).not.toContain(BRL_OTEL_FILE_ENV_KEY);
	});

	it("every named bash hook seam calls the shared OTel env stripper", () => {
		for (const file of [
			"sandbox-policy.ts",
			"sandbox-os.ts",
			"sandbox-docker.ts",
			"sandbox-extension.ts",
			"output-contract-extension.ts",
			"otel-env-extension.ts",
			"policy-runtime-extension.ts",
		]) {
			const source = readFileSync(join("src", file), "utf8");
			expect(source, file).toMatch(/stripSensitiveOtelEnv|OTEL_SENSITIVE_BASH_KEYS/);
		}
	});
	it("flushes OTel in session_shutdown after reapActiveChildren inside try/catch", () => {
		const source = readFileSync("src/index.ts", "utf8");
		const reap = source.indexOf("await reapActiveChildren(log)");
		const flush = source.indexOf("await flushOtel(2000)");
		expect(reap).toBeGreaterThanOrEqual(0);
		expect(flush).toBeGreaterThan(reap);
		expect(source.slice(Math.max(0, flush - 200), flush + 200)).toMatch(/try \{[\s\S]*flushOtel\(2000\)/);
	});

});
