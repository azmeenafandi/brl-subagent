/**
 * Tests for `scripts/smoke-managed-install.mjs` (issue #726):
 * CLI parsing, `CLI_SPEC` parity, structured reporting, isolation helpers,
 * and the real `typebox/schema` negative control in an isolated `/tmp` managed install.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateInvocation, validateSpecShape } from "../lib/brief-usage.mjs";
import {
	CLI_SPEC,
	DEFAULT_REPO_ROOT,
	DEFAULT_TIMEOUT_MS,
	EXIT,
	UNMAPPED_SPECIFIER,
	USAGE,
	buildNpmEnv,
	buildPiEnv,
	isInsideDir,
	main,
	parseArgs,
	parseJsonLines,
	prepareScratchLayout,
	readPersistedSubagentRuns,
	renderReport,
	runSelftest,
	runSmoke,
} from "../smoke-managed-install.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix = "brl-726-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("smoke-managed-install CLI parsing and CLI_SPEC parity", () => {
	it("parses defaults and all supported flags", () => {
		const def = parseArgs([]);
		expect(def).toEqual({
			ok: true,
			options: {
				selftest: false,
				json: false,
				repoRoot: DEFAULT_REPO_ROOT,
				piBin: undefined,
				timeoutMs: DEFAULT_TIMEOUT_MS,
			},
		});

		const custom = parseArgs([
			"--selftest",
			"--json",
			"--pi-bin",
			"/custom/bin/pi",
			"--repo",
			"/custom/repo",
			"--timeout-ms",
			"15000",
		]);
		expect(custom).toEqual({
			ok: true,
			options: {
				selftest: true,
				json: true,
				repoRoot: "/custom/repo",
				piBin: "/custom/bin/pi",
				timeoutMs: 15000,
			},
		});
	});

	it("returns help on --help / -h and exits 0 in main", async () => {
		expect(parseArgs(["--help"])).toEqual({ ok: false, message: "", help: true });
		expect(parseArgs(["-h"])).toEqual({ ok: false, message: "", help: true });

		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await main(["--help"], {
			out: (line: string) => stdout.push(line),
			err: (line: string) => stderr.push(line),
		});
		expect(code).toBe(EXIT.OK);
		expect(stdout.join("\n")).toContain("usage: smoke-managed-install.mjs");
		expect(stderr).toEqual([]);
	});

	it("rejects unknown flags, missing flag values, invalid timeouts, and unexpected positionals", async () => {
		const badCases: [string[], string][] = [
			[["--unknown"], "unknown flag: --unknown"],
			[["--pi-bin"], "--pi-bin requires a value"],
			[["--pi-bin", "--json"], "--pi-bin requires a value"],
			[["--repo"], "--repo requires a value"],
			[["--timeout-ms"], "--timeout-ms requires a value"],
			[["--timeout-ms", "0"], "positive integer"],
			[["--timeout-ms", "-10"], "positive integer"],
			[["--timeout-ms", "abc"], "positive integer"],
			[["extra-arg"], "unexpected argument: extra-arg"],
		];
		for (const [argv, expected] of badCases) {
			const parsed = parseArgs(argv);
			expect(parsed.ok, `expected failure for ${JSON.stringify(argv)}`).toBe(false);
			if (!parsed.ok) expect(parsed.message).toContain(expected);
		}

		const stderr: string[] = [];
		const code = await main(["--bogus"], {
			out: () => {},
			err: (line: string) => stderr.push(line),
		});
		expect(code).toBe(EXIT.USAGE);
		expect(stderr.join("\n")).toContain("unknown flag: --bogus");
	});

	it("exports a valid CLI_SPEC whose modes match USAGE and reject bogus flags", () => {
		expect(validateSpecShape(CLI_SPEC)).toEqual({ ok: true });
		expect(CLI_SPEC.name).toBe("smoke-managed-install.mjs");
		expect(CLI_SPEC.usage).toBe(USAGE);

		const validInvocations = [
			"node scripts/smoke-managed-install.mjs",
			"node scripts/smoke-managed-install.mjs --json --timeout-ms 30000",
			"node scripts/smoke-managed-install.mjs --selftest --pi-bin /usr/bin/pi --repo /repo --json",
		];
		for (const raw of validInvocations) {
			const rawArgs = raw.replace(/^node scripts\/smoke-managed-install\.mjs\s*/, "");
			const res = validateInvocation({ tool: "smoke-managed-install.mjs", raw, rawArgs, line: 1 }, CLI_SPEC);
			expect(res.ok, `expected valid: ${raw} (${res.reasons?.join("; ") ?? ""})`).toBe(true);
		}

		const bogus = validateInvocation(
			{
				tool: "smoke-managed-install.mjs",
				raw: "node scripts/smoke-managed-install.mjs --bogus-flag",
				rawArgs: "--bogus-flag",
				line: 1,
			},
			CLI_SPEC,
		);
		expect(bogus.ok).toBe(false);
	});
});

describe("structured reporting and main() dispatch", () => {
	it("renders human-readable pass and fail reports and routes JSON output cleanly", async () => {
		const passReport = {
			ok: true,
			mode: "smoke",
			exit: EXIT.OK,
			checks: [
				{ ok: true, name: "npm-pack", detail: "brl-subagent-3.1.1.tgz" },
				{ ok: true, name: "pi-extension-load", detail: "zero load warnings; delegate_task registered" },
			],
		};
		const failReport = {
			ok: false,
			mode: "selftest",
			exit: EXIT.FAILED,
			checks: [
				{ ok: true, name: "isolated-temp-root", detail: "/tmp/x" },
				{ ok: false, name: "negative-control-load-failure", detail: "leaked node_modules" },
			],
		};

		const passText = renderReport(passReport).join("\n");
		expect(passText).toContain("smoke-managed-install: OK — 2 check(s) passed");
		expect(passText).toContain("✓ npm-pack — brl-subagent-3.1.1.tgz");

		const failText = renderReport(failReport).join("\n");
		expect(failText).toContain("smoke-managed-install (--selftest): FAILED — 1 check(s) failed");
		expect(failText).toContain("✗ negative-control-load-failure");
		expect(failText).toContain("leaked node_modules");

		const jsonOut: string[] = [];
		const jsonErr: string[] = [];
		const passCode = await main(["--json"], {
			out: (line: string) => jsonOut.push(line),
			err: (line: string) => jsonErr.push(line),
			runSmoke: async () => passReport,
		});
		expect(passCode).toBe(EXIT.OK);
		expect(jsonErr).toEqual([]);
		expect(JSON.parse(jsonOut.join("\n"))).toEqual(passReport);

		const failOut: string[] = [];
		const failErr: string[] = [];
		const failCode = await main(["--selftest"], {
			out: (line: string) => failOut.push(line),
			err: (line: string) => failErr.push(line),
			runSelftest: async () => failReport,
		});
		expect(failCode).toBe(EXIT.FAILED);
		expect(failOut).toEqual([]);
		expect(failErr.join("\n")).toContain("FAILED — 1 check(s) failed");
	});

	it("fails closed with a clear check when --pi-bin does not exist", async () => {
		const missingBin = join(makeTempDir(), "no-such-pi");
		const smokeRes = await runSmoke({ repoRoot: DEFAULT_REPO_ROOT, piBin: missingBin });
		expect(smokeRes.ok).toBe(false);
		expect(smokeRes.exit).toBe(EXIT.FAILED);
		expect(smokeRes.checks[0]?.name).toBe("pi-host-binary");
		expect(smokeRes.checks[0]?.ok).toBe(false);

		const selftestRes = await runSelftest({ repoRoot: DEFAULT_REPO_ROOT, piBin: missingBin });
		expect(selftestRes.ok).toBe(false);
		expect(selftestRes.exit).toBe(EXIT.FAILED);
		expect(selftestRes.checks[0]?.name).toBe("pi-host-binary");
	});
});

describe("isolation helpers and session parsing", () => {
	it("checks directory containment accurately", () => {
		expect(isInsideDir("/repo", "/repo")).toBe(true);
		expect(isInsideDir("/repo/sub/dir", "/repo")).toBe(true);
		expect(isInsideDir("/repo/..foo", "/repo")).toBe(true);
		expect(isInsideDir("/repo-other", "/repo")).toBe(false);
		expect(isInsideDir("/tmp/brl-smoke-123", "/repo")).toBe(false);
	});

	it("builds isolated npm and Pi environments without NODE_PATH or nested-conductor leakage", () => {
		const prevNodePath = process.env.NODE_PATH;
		const prevDepth = process.env.BRL_SUBAGENT_DEPTH;
		const prevApiKey = process.env.OPENAI_API_KEY;
		process.env.NODE_PATH = "/leaked/node_modules";
		process.env.BRL_SUBAGENT_DEPTH = "3";
		process.env.OPENAI_API_KEY = "sk-should-not-leak";
		try {
			const npmEnv = buildNpmEnv({ homeDir: "/t/home", npmCacheDir: "/t/cache", tempRoot: "/t" });
			expect(npmEnv.HOME).toBe("/t/home");
			expect(npmEnv.npm_config_cache).toBe("/t/cache");
			expect("NODE_PATH" in npmEnv).toBe(false);

			const piEnv = buildPiEnv({ homeDir: "/t/home", agentDir: "/t/agent", tempRoot: "/t" });
			expect(piEnv.HOME).toBe("/t/home");
			expect(piEnv.PI_CODING_AGENT_DIR).toBe("/t/agent");
			expect(piEnv.PI_OFFLINE).toBe("1");
			expect("NODE_PATH" in piEnv).toBe(false);
			expect("BRL_SUBAGENT_DEPTH" in piEnv).toBe(false);
			expect("OPENAI_API_KEY" in piEnv).toBe(false);
		} finally {
			if (prevNodePath === undefined) delete process.env.NODE_PATH;
			else process.env.NODE_PATH = prevNodePath;
			if (prevDepth === undefined) delete process.env.BRL_SUBAGENT_DEPTH;
			else process.env.BRL_SUBAGENT_DEPTH = prevDepth;
			if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
			else process.env.OPENAI_API_KEY = prevApiKey;
		}
	});

	it("prepares isolated scratch HOME + PI_CODING_AGENT_DIR and clean user project without processChecks", () => {
		const root = makeTempDir();
		const layout = prepareScratchLayout(root, "http://127.0.0.1:43210/v1");

		const projectPkg = JSON.parse(readFileSync(join(layout.projectDir, "package.json"), "utf8"));
		expect(projectPkg["brl-subagent"]).toBeUndefined();

		for (const dir of [layout.homeAgentDir, layout.agentDir]) {
			expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({});
			const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(models.providers["smoke-provider"].baseUrl).toBe("http://127.0.0.1:43210/v1");
			const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
			expect(auth["smoke-provider"].type).toBe("api_key");
		}
	});

	it("parses JSONL events and extracts brl-subagent-run custom records", () => {
		const root = makeTempDir();
		const sessionFile = join(root, "session.jsonl");
		writeFileSync(
			sessionFile,
			[
				"not json",
				JSON.stringify({ type: "session", id: "s1" }),
				JSON.stringify({
					type: "custom",
					customType: "brl-subagent-run",
					data: { id: "r1", task: "hello", originalParams: { background: false, timeout: 45000 } },
				}),
				JSON.stringify({ type: "custom", customType: "brl-subagent-state", data: {} }),
			].join("\n"),
			"utf8",
		);
		expect(parseJsonLines('{"a":1}\nbad\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
		const runs = readPersistedSubagentRuns(sessionFile);
		expect(runs).toHaveLength(1);
		expect(runs[0].originalParams).toEqual({ background: false, timeout: 45000 });
	});
});

describe("negative control — unmapped typebox/schema fails in isolated /tmp managed install", () => {
	it(
		"fails extension load with module-not-found for typebox/schema and cleans up its temp directory",
		async () => {
			const report = await runSelftest({ repoRoot: DEFAULT_REPO_ROOT });
			expect(report.mode).toBe("selftest");
			expect(report.ok, JSON.stringify(report.checks, null, 2)).toBe(true);
			expect(report.exit).toBe(EXIT.OK);

			const loadCheck = report.checks.find((c) => c.name === "negative-control-load-failure");
			expect(loadCheck?.ok).toBe(true);
			expect(loadCheck?.detail).toContain(UNMAPPED_SPECIFIER);

			const turnCheck = report.checks.find((c) => c.name === "negative-control-no-session-turn");
			expect(turnCheck?.ok).toBe(true);

			// Unconditional cleanup: the isolated temp dir reported must already be removed.
			const tempCheck = report.checks.find((c) => c.name === "isolated-temp-root");
			expect(tempCheck?.detail).toBeTruthy();
			expect(existsSync(tempCheck!.detail!)).toBe(false);
		},
		60_000,
	);
});
