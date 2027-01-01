/**
 * Tests for `scripts/release-preflight.mjs` and `.pi/brl-subagent/templates/release-audit.md`
 * (issue #728).
 *
 * All subprocesses and filesystem reads in `runPreflight` / `main` flow through `io`, so unit
 * tests exercise every branch deterministically without network or real git/gh calls. The final
 * describe block also verifies the real tracked `release-audit.md` template end-to-end against
 * the template loader, `dispatch:` header validator, and `brief-usage-guard`.
 */
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CLI_SPEC,
	DEFAULT_COMMAND_TIMEOUT_MS,
	DEFAULT_ROOT,
	EXIT,
	RELEASE_AUDIT_TEMPLATE_REL,
	USAGE,
	checkAllCycleDispositions,
	checkOpenIssueStragglers,
	checkPrChangelogCoverage,
	checkVersionInventory,
	defaultRunCommand,
	extractClosingIssueRefs,
	main,
	parseArgs,
	parseMergedPrsFromGitLog,
	runPreflight,
} from "../release-preflight.mjs";
import { validateInvocation, validateSpecShape } from "../lib/brief-usage.mjs";
import { checkDelegateInput } from "../../.pi/extensions/brief-usage-guard/index.ts";
import { loadCustomTemplates, resolveTemplate } from "../../src/templates.ts";
import { parseDispatchHeader } from "../../src/dispatch-header.ts";

const SAMPLE_LEDGER = [
	"# Friction dispositions",
	"",
	"## Windows",
	"",
	"| cycle | from | to | opened | closed | provenance |",
	"|---|---|---|---|---|---|",
	"| proof-and-resume | 1 | 10 | 2026-11-30T13:37:23Z | 2026-12-05T14:37:41Z | seed |",
	"| jev-removal | 11 | 19 | 2026-12-05T22:29:40Z | 2026-12-05T23:55:21Z | second |",
	"| dispatch-proof | 20 | 28 | 2026-12-07T13:56:27Z | 2026-12-07T14:53:17Z | third |",
	"",
	"## Dispositions",
	"",
	"| cycle | class | rows | evidence | disposition | issue | fix |",
	"|---|---|---|---|---|---|---|",
	"| proof-and-resume | `process` | 1 | 1 occurrence | fixed 1234567 | — | mechanical |",
	"",
].join("\n");

const SAMPLE_CHANGELOG = [
	"# Changelog",
	"",
	"## Unreleased",
	"",
	"- **Added release smoke harness (issue #726, PR #730):** details.",
	"<!-- changelog-skip: #731 internal CI refactor with no user-facing delta -->",
	"",
	"## [3.1.1] - 2026-12-26",
	"",
	"- Hotfix.",
	"",
].join("\n");

const SAMPLE_README = [
	"# brl-subagent",
	"",
	"**Version:** 3.1.1 · **Author:** Azmeen Afandi",
	"",
	"Current line without version.",
	"",
].join("\n");

const SAMPLE_PKG = JSON.stringify({ name: "brl-subagent", version: "3.1.1" });
const SAMPLE_LOCK = JSON.stringify({
	name: "brl-subagent",
	version: "3.1.1",
	packages: { "": { name: "brl-subagent", version: "3.1.1" } },
});

function makeGitMergeLog(entries: Array<{ sha: string; subject: string; body?: string }>): string {
	return entries.map((e) => `${e.sha}\x1f${e.subject}\x1f${e.body ?? ""}\x1e`).join("");
}

describe("CLI_SPEC, USAGE parity, and parseArgs", () => {
	it("exports a valid CLI_SPEC whose flags match USAGE and refuses bogus flags", () => {
		expect(validateSpecShape(CLI_SPEC)).toEqual({ ok: true });
		expect(CLI_SPEC.name).toBe("release-preflight.mjs");
		expect(CLI_SPEC.usage).toBe(USAGE);

		for (const flag of ["--json", "--hotfix", "--no-network", "--root"]) {
			expect(USAGE).toContain(flag);
			expect(CLI_SPEC.modes[0].optional).toContain(flag);
		}

		const okInv = validateInvocation(
			{
				tool: "release-preflight.mjs",
				raw: "node scripts/release-preflight.mjs --json --hotfix --no-network --root /tmp/r",
				rawArgs: "--json --hotfix --no-network --root /tmp/r",
				line: 1,
			},
			CLI_SPEC,
		);
		expect(okInv.ok).toBe(true);

		const badInv = validateInvocation(
			{
				tool: "release-preflight.mjs",
				raw: "node scripts/release-preflight.mjs --unknown-flag",
				rawArgs: "--unknown-flag",
				line: 1,
			},
			CLI_SPEC,
		);
		expect(badInv.ok).toBe(false);
	});

	it("parses valid flags and rejects unknown flags, missing --root value, or positionals", () => {
		expect(parseArgs([])).toEqual({
			ok: true,
			options: { json: false, hotfix: false, noNetwork: false, root: DEFAULT_ROOT },
		});
		expect(parseArgs(["--json", "--hotfix", "--no-network", "--root", "/repo"])).toEqual({
			ok: true,
			options: { json: true, hotfix: true, noNetwork: true, root: resolve("/repo") },
		});
		expect(parseArgs(["--help"])).toMatchObject({ ok: false, help: true });
		expect(parseArgs(["--root"])).toMatchObject({ ok: false });
		expect(parseArgs(["--root", "--json"])).toMatchObject({ ok: false });
		expect(parseArgs(["--bogus"])).toMatchObject({ ok: false });
		expect(parseArgs(["extra-arg"])).toMatchObject({ ok: false });

		const errs: string[] = [];
		const outs: string[] = [];
		expect(main(["--bogus"], { out: (l: string) => outs.push(l), err: (l: string) => errs.push(l) })).toBe(EXIT.USAGE);
		expect(errs.join("\n")).toContain("unknown flag: --bogus");
		expect(main(["--help"], { out: (l: string) => outs.push(l), err: (l: string) => errs.push(l) })).toBe(EXIT.OK);
		expect(outs.join("\n")).toContain("release-preflight.mjs");
	});
});

describe("git merge log parsing and closing-keyword extraction", () => {
	it("extracts deduplicated PR numbers from merge commits and ignores non-PR merges", () => {
		const raw = makeGitMergeLog([
			{ sha: "aaa1111", subject: "Merge pull request #731 from user/feat/727", body: "feat: guards (#727)" },
			{ sha: "bbb2222", subject: "Merge branch 'dev' into feat/727", body: "" },
			{ sha: "ccc3333", subject: "Merge pull request #730 from user/feat/726", body: "Fixes #726" },
			{ sha: "ddd4444", subject: "Merge pull request #731 from duplicate/merge", body: "" },
		]);
		expect(parseMergedPrsFromGitLog(raw)).toEqual([
			{ pr: 731, sha: "aaa1111", subject: "Merge pull request #731 from user/feat/727", body: "feat: guards (#727)" },
			{ pr: 730, sha: "ccc3333", subject: "Merge pull request #730 from user/feat/726", body: "Fixes #726" },
		]);
	});

	it("extracts Fixes/Closes/Resolves issue refs while ignoring fenced code blocks", () => {
		const body = [
			"Summary line.",
			"```md",
			"Example: Fixes #999",
			"Closes #888",
			"```",
			"Fixes #726",
			"Closes: #727",
			"resolved #728",
			"Mentions #729 without a closing keyword.",
		].join("\n");
		expect(extractClosingIssueRefs(body)).toEqual([726, 727, 728]);
	});
});

describe("checkVersionInventory", () => {
	it("passes when package.json, package-lock.json, and README header align and inventories outgoing README lines", () => {
		const files = new Map<string, string>([
			[join("/repo", "package.json"), SAMPLE_PKG],
			[join("/repo", "package-lock.json"), SAMPLE_LOCK],
			[join("/repo", "README.md"), `${SAMPLE_README}\nSee also v3.1.1 notes.\n`],
		]);
		const res = checkVersionInventory({ root: "/repo", readFile: (p: string) => files.get(p)! });
		expect(res.status).toBe("pass");
		expect(res.data?.readmeVersionHits).toHaveLength(2);
		expect(res.detail).toContain("L3, L7");
	});

	it("fails when package-lock.json or README header drifts from package.json", () => {
		const files = new Map<string, string>([
			[join("/repo", "package.json"), JSON.stringify({ name: "pkg", version: "3.2.0" })],
			[join("/repo", "package-lock.json"), SAMPLE_LOCK],
			[join("/repo", "README.md"), SAMPLE_README],
		]);
		const res = checkVersionInventory({ root: "/repo", readFile: (p: string) => files.get(p)! });
		expect(res.status).toBe("fail");
		expect(res.detail).toContain("package-lock.json top-level version");
		expect(res.detail).toContain("packages[\"\"].version");
		expect(res.detail).toContain("README.md header **Version:** 3.1.1 != package.json 3.2.0");
	});
});

describe("checkPrChangelogCoverage (with skip markers and falsifier)", () => {
	const mergedPrs = [
		{ pr: 730, sha: "aaa", subject: "Merge pull request #730 from user/feat/726", body: "" },
		{ pr: 731, sha: "bbb", subject: "Merge pull request #731 from user/feat/727", body: "" },
	];

	it("passes when every PR is covered either in ## Unreleased prose or a valid changelog-skip comment", () => {
		const res = checkPrChangelogCoverage({
			sinceTag: "v3.1.1",
			mergedPrs,
			changelogText: SAMPLE_CHANGELOG,
		});
		expect(res.status).toBe("pass");
		expect(res.data?.coveredInChangelog).toEqual([730]);
		expect(res.data?.coveredBySkip).toHaveLength(1);
		expect(res.data?.coveredBySkip[0]).toMatchObject({ pr: 731, reason: "internal CI refactor with no user-facing delta" });
		expect(res.data?.uncoveredPrs).toEqual([]);
	});

	it("FALSIFIER: fails naming every uncovered PR when neither entry nor valid skip marker exists", () => {
		const changelog = "# Changelog\n\n## Unreleased\n\n- Only PR #730 here.\n\n## [3.1.1] - 2026-12-26\n\n- Old.\n";
		const res = checkPrChangelogCoverage({
			sinceTag: "v3.1.1",
			mergedPrs,
			changelogText: changelog,
		});
		expect(res.status).toBe("fail");
		expect(res.detail).toContain("PR #731");
		expect(res.data?.uncoveredPrs.map((p: { pr: number }) => p.pr)).toEqual([731]);
	});

	it("rejects backticked-only #N mentions in ## Unreleased prose as uncovered PRs", () => {
		const changelog = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"- Covered PR #730 with code example `#731`.",
			"",
			"## [3.1.1] - 2026-12-26",
			"",
			"- Old.",
		].join("\n");
		const res = checkPrChangelogCoverage({
			sinceTag: "v3.1.1",
			mergedPrs,
			changelogText: changelog,
		});
		expect(res.status).toBe("fail");
		expect(res.data?.uncoveredPrs.map((p: { pr: number }) => p.pr)).toEqual([731]);
	});

	it("rejects changelog-skip comments missing a reason and does not let the malformed comment satisfy prose coverage", () => {
		const changelog = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"- Covered PR #730.",
			"<!-- changelog-skip: #731 -->",
			"",
			"## [3.1.1] - 2026-12-26",
			"",
			"- Old.",
		].join("\n");
		const res = checkPrChangelogCoverage({
			sinceTag: "v3.1.1",
			mergedPrs,
			changelogText: changelog,
		});
		expect(res.status).toBe("fail");
		expect(res.detail).toContain("missing non-empty reason");
		expect(res.detail).toContain("PR #731");
		expect(res.data?.invalidSkips).toHaveLength(1);
		expect(res.data?.uncoveredPrs.map((p: { pr: number }) => p.pr)).toEqual([731]);
	});
});

describe("checkAllCycleDispositions (all-cycle fan-out + --no-network)", () => {
	it("enumerates every cycle in FRICTION_DISPOSITIONS.md and runs --check --cycle <name> for each", () => {
		const invoked: string[][] = [];
		const res = checkAllCycleDispositions({
			root: "/repo",
			readFile: () => SAMPLE_LEDGER,
			noNetwork: false,
			runCommand: (_cmd: string, args: string[]) => {
				invoked.push(args);
				return { status: 0, stdout: "✓ clean\n", stderr: "", error: null };
			},
		});
		expect(res.status).toBe("pass");
		expect(invoked.map((a) => a.slice(-3))).toEqual([
			["--check", "--cycle", "proof-and-resume"],
			["--check", "--cycle", "jev-removal"],
			["--check", "--cycle", "dispatch-proof"],
		]);
		expect(res.detail).toContain("3/3 cycles clean");
	});

	it("fails naming every failing cycle when any cycle check returns non-zero", () => {
		const res = checkAllCycleDispositions({
			root: "/repo",
			readFile: () => SAMPLE_LEDGER,
			noNetwork: false,
			runCommand: (_cmd: string, args: string[]) => {
				const cycle = args[args.length - 1];
				if (cycle === "jev-removal") {
					return { status: 1, stdout: "", stderr: "stale issue state #658", error: null };
				}
				return { status: 0, stdout: "✓ clean", stderr: "", error: null };
			},
		});
		expect(res.status).toBe("fail");
		expect(res.detail).toContain("1/3 cycle(s) failed");
		expect(res.detail).toContain("jev-removal");
		expect(res.detail).toContain("stale issue state #658");
	});

	it("reports loudly as skipped (never pass) under --no-network, naming every cycle", () => {
		let called = false;
		const res = checkAllCycleDispositions({
			root: "/repo",
			readFile: () => SAMPLE_LEDGER,
			noNetwork: true,
			runCommand: () => {
				called = true;
				return { status: 0, stdout: "", stderr: "", error: null };
			},
		});
		expect(called).toBe(false);
		expect(res.status).toBe("skip");
		expect(res.detail).toContain("--no-network");
		expect(res.detail).toContain("proof-and-resume, jev-removal, dispatch-proof");
	});
});

describe("checkOpenIssueStragglers", () => {
	const mergedPrs = [
		{ pr: 730, sha: "aaa", subject: "Merge pull request #730 from user/feat/726", body: "" },
		{ pr: 731, sha: "bbb", subject: "Merge pull request #731 from user/feat/727", body: "" },
	];

	it("flags still-OPEN issues claimed via Fixes/Closes on merged PRs and passes when all are CLOSED", () => {
		const makeRunner = (issueStates: Record<number, "OPEN" | "CLOSED">) => (cmd: string, args: string[]) => {
			if (cmd === "git") return { status: 0, stdout: "", stderr: "", error: null };
			if (cmd === "gh" && args[0] === "pr") {
				const pr = Number(args[2]);
				const body = pr === 730 ? "Summary\n\nFixes #726" : "Summary\n\nCloses #727";
				return { status: 0, stdout: JSON.stringify({ number: pr, title: `PR ${pr}`, body }), stderr: "", error: null };
			}
			if (cmd === "gh" && args[0] === "issue") {
				const issue = Number(args[2]);
				return {
					status: 0,
					stdout: JSON.stringify({ number: issue, state: issueStates[issue], title: `Issue ${issue}` }),
					stderr: "",
					error: null,
				};
			}
			return { status: 1, stdout: "", stderr: "unexpected command", error: null };
		};

		const openRes = checkOpenIssueStragglers({
			root: "/repo",
			sinceTag: "v3.1.1",
			mergedPrs,
			noNetwork: false,
			runCommand: makeRunner({ 726: "CLOSED", 727: "OPEN" }),
		});
		expect(openRes.status).toBe("fail");
		expect(openRes.detail).toContain("issue #727 is still OPEN");
		expect(openRes.detail).toContain("#731");
		expect(openRes.data?.stragglers).toHaveLength(1);

		const cleanRes = checkOpenIssueStragglers({
			root: "/repo",
			sinceTag: "v3.1.1",
			mergedPrs,
			noNetwork: false,
			runCommand: makeRunner({ 726: "CLOSED", 727: "CLOSED" }),
		});
		expect(cleanRes.status).toBe("pass");
		expect(cleanRes.detail).toContain("0 OPEN stragglers");
	});

	it("skips loudly under --no-network and fails closed on gh errors", () => {
		const skipped = checkOpenIssueStragglers({
			root: "/repo",
			sinceTag: "v3.1.1",
			mergedPrs,
			noNetwork: true,
			runCommand: () => {
				throw new Error("should not invoke subprocesses");
			},
		});
		expect(skipped.status).toBe("skip");
		expect(skipped.detail).toContain("--no-network");

		const failed = checkOpenIssueStragglers({
			root: "/repo",
			sinceTag: "v3.1.1",
			mergedPrs,
			noNetwork: false,
			runCommand: (cmd: string) =>
				cmd === "gh"
					? { status: 1, stdout: "", stderr: "gh auth required", error: null }
					: { status: 0, stdout: "", stderr: "", error: null },
		});
		expect(failed.status).toBe("fail");
		expect(failed.detail).toContain("gh auth required");
	});
});

describe("runPreflight / main end-to-end orchestration (mocked io)", () => {
	function makeMockIo(overrides: {
		branch?: string;
		hasCodegraph?: boolean;
		hasTemplate?: boolean;
		changelog?: string;
		issueStates?: Record<number, "OPEN" | "CLOSED">;
		failGuard?: string;
	} = {}) {
		const root = "/mock-repo";
		const branch = overrides.branch ?? "dev";
		const hasCodegraph = overrides.hasCodegraph ?? true;
		const hasTemplate = overrides.hasTemplate ?? true;
		const changelog = overrides.changelog ?? SAMPLE_CHANGELOG;
		const issueStates = overrides.issueStates ?? { 726: "CLOSED", 727: "CLOSED" };

		const files = new Map<string, string>([
			[join(root, "package.json"), SAMPLE_PKG],
			[join(root, "package-lock.json"), SAMPLE_LOCK],
			[join(root, "README.md"), SAMPLE_README],
			[join(root, "CHANGELOG.md"), changelog],
			[join(root, ".development", "FRICTION_DISPOSITIONS.md"), SAMPLE_LEDGER],
		]);

		const calls: string[] = [];
		const io = {
			exists: (p: string) => {
				if (p === join(root, ".codegraph", "codegraph.db") || p === join(root, ".codegraph")) {
					return hasCodegraph;
				}
				if (p === join(root, RELEASE_AUDIT_TEMPLATE_REL)) return hasTemplate;
				if (p === join(root, "node_modules", ".bin", "tsc")) return true;
				return files.has(p);
			},
			readFile: (p: string) => {
				const content = files.get(p);
				if (content === undefined) throw new Error(`ENOENT: ${p}`);
				return content;
			},
			runCommand: (cmd: string, args: string[]) => {
				calls.push(`${cmd} ${args.join(" ")}`);
				if (cmd === "git" && args.includes("--abbrev-ref")) {
					return { status: 0, stdout: `${branch}\n`, stderr: "", error: null };
				}
				if (cmd === "git" && args.includes("tag")) {
					return { status: 0, stdout: "v3.1.0\nv3.1.1\n", stderr: "", error: null };
				}
				if (cmd === "git" && args.includes("--merges")) {
					return {
						status: 0,
						stdout: makeGitMergeLog([
							{ sha: "aaa1111", subject: "Merge pull request #730 from user/feat/726", body: "" },
							{ sha: "bbb2222", subject: "Merge pull request #731 from user/feat/727", body: "" },
						]),
						stderr: "",
						error: null,
					};
				}
				if (cmd === "git" && args.includes("--format=%B")) {
					return { status: 0, stdout: "", stderr: "", error: null };
				}
				if (cmd === "gh" && args[0] === "pr") {
					const pr = Number(args[2]);
					const body = pr === 730 ? "Fixes #726" : "Closes #727";
					return { status: 0, stdout: JSON.stringify({ number: pr, title: `PR ${pr}`, body }), stderr: "", error: null };
				}
				if (cmd === "gh" && args[0] === "issue") {
					const issue = Number(args[2]);
					return {
						status: 0,
						stdout: JSON.stringify({ number: issue, state: issueStates[issue] ?? "CLOSED", title: `Issue ${issue}` }),
						stderr: "",
						error: null,
					};
				}
				if (overrides.failGuard && args.some((a) => a.includes(overrides.failGuard!))) {
					return { status: 1, stdout: "", stderr: `simulated failure in ${overrides.failGuard}`, error: null };
				}
				return { status: 0, stdout: "OK\n", stderr: "", error: null };
			},
		};
		return { root, io, calls };
	}

	it("runs every composed check in order on clean dev and emits structured --json report (exit 0)", () => {
		const { root, io } = makeMockIo();
		const out: string[] = [];
		const err: string[] = [];
		const code = main(["--root", root, "--json"], {
			...io,
			out: (l: string) => out.push(l),
			err: (l: string) => err.push(l),
		});
		expect(code).toBe(EXIT.OK);
		expect(err).toEqual([]);
		const report = JSON.parse(out.join("\n"));
		expect(report.ok).toBe(true);
		expect(report.hotfix).toBe(false);
		expect(report.noNetwork).toBe(false);
		expect(report.sinceTag).toBe("v3.1.1");
		expect(report.semanticAudit.required).toBe(true);
		expect(report.checks.map((c: { id: string }) => c.id)).toEqual([
			"cockpit-health",
			"typecheck",
			"check-imports",
			"check-vocabulary",
			"check-contract-tracking",
			"check-brief-usage",
			"audit-scratch-instructions",
			"check-changelog",
			"codegraph-check",
			"version-inventory",
			"pr-changelog-coverage",
			"friction-dispositions",
			"open-issue-stragglers",
			"smoke-artifact",
			"smoke-managed-install",
			"semantic-release-audit",
		]);
		expect(report.summary.failed).toBe(0);
		expect(report.summary.skipped).toBe(0);
	});

	it("--hotfix skips semantic release-audit explicitly (even if template is absent) while normal mode fails on missing template", () => {
		const { root, io } = makeMockIo();
		const report = runPreflight({ root, hotfix: true, noNetwork: false }, io);
		expect(report.ok).toBe(true);
		expect(report.semanticAudit).toMatchObject({ required: false, skipped: true });
		const auditCheck = report.checks.find((c) => c.id === "semantic-release-audit");
		expect(auditCheck?.status).toBe("skip");
		expect(auditCheck?.detail).toContain("--hotfix");
		// Deterministic checks still ran and passed
		expect(report.checks.find((c) => c.id === "pr-changelog-coverage")?.status).toBe("pass");
		expect(report.checks.find((c) => c.id === "smoke-managed-install")?.status).toBe("pass");

		// --hotfix with missing template stays skip/ok (no contradiction between skipped=true and status=fail)
		const missingHotfix = makeMockIo({ hasTemplate: false });
		const hotfixNoTemplate = runPreflight({ root: missingHotfix.root, hotfix: true, noNetwork: false }, missingHotfix.io);
		expect(hotfixNoTemplate.ok).toBe(true);
		expect(hotfixNoTemplate.checks.find((c) => c.id === "semantic-release-audit")?.status).toBe("skip");

		// Normal release with missing template fails closed
		const normalNoTemplate = runPreflight({ root: missingHotfix.root, hotfix: false, noNetwork: false }, missingHotfix.io);
		expect(normalNoTemplate.ok).toBe(false);
		expect(normalNoTemplate.checks.find((c) => c.id === "semantic-release-audit")?.status).toBe("fail");
	});

	it("defaultRunCommand bounds hung children via timeout and reports timeout clearly", () => {
		expect(DEFAULT_COMMAND_TIMEOUT_MS).toBeGreaterThan(0);
		const res = defaultRunCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
			cwd: DEFAULT_ROOT,
			timeoutMs: 100,
		});
		expect(res.status).toBeNull();
		expect(res.error).toContain("timed out after 100ms");
	});

	it("--no-network, non-dev branch, and absent .codegraph/ report explicit skips (never silently passing)", () => {
		const { root, io } = makeMockIo({ branch: "feat/728-release-preflight", hasCodegraph: false });
		const out: string[] = [];
		const code = main(["--root", root, "--no-network"], {
			...io,
			out: (l: string) => out.push(l),
			err: () => {},
		});
		expect(code).toBe(EXIT.OK);
		const text = out.join("\n");
		expect(text).toContain("[SKIP] cockpit-health: not on 'dev'");
		expect(text).toContain("[SKIP] codegraph-check: .codegraph/ absent");
		expect(text).toContain("[SKIP] friction-dispositions: skipped (--no-network)");
		expect(text).toContain("[SKIP] open-issue-stragglers: skipped (--no-network)");
		expect(text).toContain("coverage: merged PRs enumerated via git log v3.1.1..HEAD --merges");
		expect(text).toContain("--no-network was set");
	});

	it("returns exit 1 whenever any composed guard or straggler check fails", () => {
		const { root, io } = makeMockIo({ failGuard: "check-changelog.mjs", issueStates: { 726: "CLOSED", 727: "OPEN" } });
		const err: string[] = [];
		const code = main(["--root", root], {
			...io,
			out: () => {},
			err: (l: string) => err.push(l),
		});
		expect(code).toBe(EXIT.FAILED);
		const output = err.join("\n");
		expect(output).toContain("[FAIL] check-changelog:");
		expect(output).toContain("[FAIL] open-issue-stragglers:");
		expect(output).toContain("release-preflight: FAILED");
	});
});

describe("tracked .pi/brl-subagent/templates/release-audit.md contract (Falsifier #3)", () => {
	it("loads with dispatch: docs, preset: project-docs, valid outputSchema, and passes dispatch-header + brief-usage-guard", async () => {
		const templates = loadCustomTemplates(DEFAULT_ROOT);
		const audit = templates.find((t) => t.name === "release-audit");
		expect(audit).toBeDefined();
		expect(audit!.dispatch).toBe("docs");
		expect(audit!.preset).toBe("project-docs");
		expect(audit!.excludeTools).toEqual(expect.arrayContaining(["write", "edit"]));
		expect(audit!.outputSchema).toMatchObject({
			type: "object",
			required: expect.arrayContaining(["staleClaims", "missingChangelogPrs", "docTargets", "summary"]),
		});

		const rendered = resolveTemplate(audit!, {}, { cwd: DEFAULT_ROOT });
		expect(rendered.ok).toBe(true);
		if (!rendered.ok) return;

		// Dispatch header validator must accept the rendered task
		const headerVerdict = parseDispatchHeader(rendered.value.task);
		expect(headerVerdict.ok).toBe(true);
		if (headerVerdict.ok) {
			expect(headerVerdict.kind).toBe("docs");
		}

		// brief-usage-guard must accept dispatching the rendered template body
		const guardVerdict = await checkDelegateInput(
			{ template: "release-audit", task: rendered.value.task },
			DEFAULT_ROOT,
		);
		expect(guardVerdict).toBeUndefined();
	});
});
