/**
 * Unit and contract tests for `scripts/release.mjs`, `.pi/skills/release/SKILL.md`,
 * issue-closure doc alignment, and `sprint-metrics.py` slug hardening (issue #729).
 *
 * All git/npm/gh/filesystem effects in `main` flow through `io`, so every branch is exercised
 * deterministically without mutating the repo or hitting the network.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CLI_SPEC,
	DEFAULT_ROOT,
	EXIT,
	RELEASE_FILES,
	USAGE,
	buildReleasePrBody,
	isStrictSemver,
	main,
	parseArgs,
	promoteChangelog,
	reopenUnreleasedChangelog,
	scaffoldReleaseNotes,
	updateReadmeVersion,
} from "../release.mjs";
import { validateInvocation, validateSpecShape } from "../lib/brief-usage.mjs";

const REPO_ROOT = DEFAULT_ROOT;

const DEV_SHA = "1111111111111111111111111111111111111111";
const BUMP_SHA = "2222222222222222222222222222222222222222";
const MERGE_SHA = "3333333333333333333333333333333333333333";
const MAIN_PARENT_SHA = "0000000000000000000000000000000000000000";
const REOPEN_SHA = "4444444444444444444444444444444444444444";
const LATER_MAIN_MERGE_SHA = "5555555555555555555555555555555555555555";

const SAMPLE_PKG = JSON.stringify({ name: "brl-subagent", version: "3.1.1" });
const SAMPLE_README = [
	"# brl-subagent",
	"",
	"**Version:** 3.1.1 · **Author:** Azmeen Afandi",
	"",
	"Pinned by a 4000+ test suite.",
	"",
].join("\n");

const SAMPLE_UNRELEASED_CHANGELOG = [
	"# Changelog",
	"",
	"Release history for brl-subagent. Newest first.",
	"",
	"## Unreleased",
	"",
	"- **Added standalone release CLI (issue #729, PR #733):** adds `scripts/release.mjs` supporting `<!-- changelog-skip: #N reason -->` docs mentions.",
	"<!-- changelog-skip: #734 internal CI tweak with no user-facing delta -->",
	"- **Fixed stale project slug in sprint metrics (#729):** derives Pi session project slug dynamically from checkout path.",
	"",
	"## [3.1.1] - 2026-12-26",
	"",
	"- **Compatibility — v3.1.1 hotfix: removed unsupported `typebox/schema` import.** Fixed managed install loading.",
	"",
].join("\n");

const SAMPLE_RELEASED_MAIN_CHANGELOG = promoteChangelog(
	SAMPLE_UNRELEASED_CHANGELOG,
	"3.2.0",
	"2026-12-27",
).text;

const SAMPLE_PR_EVIDENCE = [
	"<!-- pr-evidence:begin -->",
	`head: ${BUMP_SHA} ← git rev-parse HEAD`,
	"changed-files: 12 ← git diff --name-only main...HEAD | wc -l",
	"src-diff-lines: 0 ← git diff --numstat main...HEAD -- src | awk '{s+=$1+$2} END {print s+0}'",
	"suite: 196 files / 4100 tests ← node scripts/suite-report.mjs --capture",
	"budget: src 1.58 · scripts 0.75 · skills 0.27 ← node scripts/check-test-budget.mjs --report vitest-report.json",
	"<!-- pr-evidence:end -->",
].join("\n");

interface CmdCall {
	cmd: string;
	args: string[];
	input?: string;
}

describe("CLI_SPEC parity, USAGE, and parseArgs", () => {
	it("exports a valid CLI_SPEC whose flags match USAGE and validates all four subcommands", () => {
		expect(validateSpecShape(CLI_SPEC)).toEqual({ ok: true });
		expect(CLI_SPEC.name).toBe("release.mjs");
		expect(CLI_SPEC.usage).toBe(USAGE);

		const validCommands = [
			"preflight --hotfix --json --no-network --root /tmp/repo",
			"cut 3.2.0 --hotfix --dry-run --audit-confirmed --no-network --report r.json --fixes 723 --root /tmp/repo",
			"post-merge 3.2.0 --notes-file notes.md --dry-run --root /tmp/repo",
			"notes 3.1.1 --out notes.md --root /tmp/repo",
		];
		for (const rawArgs of validCommands) {
			const res = validateInvocation(
				{ tool: "release.mjs", raw: `node scripts/release.mjs ${rawArgs}`, rawArgs, line: 1 },
				CLI_SPEC,
			);
			expect(res.ok, rawArgs).toBe(true);
		}

		const bad = validateInvocation(
			{ tool: "release.mjs", raw: "node scripts/release.mjs cut 3.2.0 --unknown", rawArgs: "cut 3.2.0 --unknown", line: 1 },
			CLI_SPEC,
		);
		expect(bad.ok).toBe(false);
	});

	it("parses valid subcommands and rejects missing/unknown subcommands, bad versions, and bad flags", () => {
		expect(isStrictSemver("3.2.0")).toBe(true);
		expect(isStrictSemver("v3.2.0")).toBe(false);
		expect(isStrictSemver("3.2")).toBe(false);

		expect(parseArgs(["preflight", "--hotfix", "--json"])).toMatchObject({
			ok: true,
			options: { subcommand: "preflight", hotfix: true, json: true },
		});
		expect(parseArgs(["cut", "3.2.0", "--dry-run", "--fixes", "#723", "--fixes", "729"])).toMatchObject({
			ok: true,
			options: { subcommand: "cut", version: "3.2.0", dryRun: true, fixes: [723, 729] },
		});
		expect(parseArgs(["post-merge", "3.2.0", "--notes-file", "n.md"])).toMatchObject({
			ok: true,
			options: { subcommand: "post-merge", version: "3.2.0", notesFile: "n.md" },
		});
		expect(parseArgs(["notes", "3.1.1", "--out", "out.md"])).toMatchObject({
			ok: true,
			options: { subcommand: "notes", version: "3.1.1", outFile: "out.md" },
		});

		expect(parseArgs([])).toMatchObject({ ok: false });
		expect(parseArgs(["bogus"])).toMatchObject({ ok: false });
		expect(parseArgs(["cut"])).toMatchObject({ ok: false });
		expect(parseArgs(["cut", "v3.2.0"])).toMatchObject({ ok: false });
		expect(parseArgs(["cut", "3.2.0", "--fixes", "abc"])).toMatchObject({ ok: false });
		expect(parseArgs(["notes", "3.1.1", "--hotfix"])).toMatchObject({ ok: false });
		expect(parseArgs(["--help"])).toMatchObject({ ok: false, help: true });

		const outs: string[] = [];
		const errs: string[] = [];
		expect(main(["--help"], { out: (l: string) => outs.push(l), err: (l: string) => errs.push(l) })).toBe(EXIT.OK);
		expect(outs.join("\n")).toContain("release.mjs");
		expect(main(["unknown-cmd"], { out: (l: string) => outs.push(l), err: (l: string) => errs.push(l) })).toBe(EXIT.USAGE);
	});
});

describe("preflight subcommand delegation", () => {
	it("forwards flags to release-preflight main and returns its exit code", () => {
		let receivedArgv: string[] = [];
		const code = main(["preflight", "--hotfix", "--json", "--no-network", "--root", "/repo"], {
			runPreflightMain: (argv: string[]) => {
				receivedArgv = argv;
				return EXIT.OK;
			},
		});
		expect(code).toBe(EXIT.OK);
		expect(receivedArgv).toEqual(["--hotfix", "--json", "--no-network", "--root", resolve("/repo")]);
	});
});

describe("CHANGELOG promotion, skip-comment stripping, reopen, and README version bump (Falsifier #2)", () => {
	it("renames ## Unreleased in-place, strips changelog-skip comments, and preserves backticked examples", () => {
		const promoted = promoteChangelog(SAMPLE_UNRELEASED_CHANGELOG, "3.2.0", "2026-12-27");
		expect(promoted.heading).toBe("## [3.2.0] - 2026-12-27");
		expect(promoted.strippedSkipCount).toBe(1);
		expect(promoted.text).not.toContain("## Unreleased");
		expect(promoted.text).not.toContain("changelog-skip: #734");
		// Inline backticked documentation mention survives cleanly.
		expect(promoted.text).toContain("`<!-- changelog-skip: #N reason -->`");
		expect(promoted.text).toContain("## [3.2.0] - 2026-12-27");
	});

	it("FALSIFIER: refuses promoting an empty ## Unreleased (including skip-comments-only) or missing section", () => {
		const skipOnly = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"<!-- changelog-skip: #734 internal only -->",
			"",
			"## [3.1.1] - 2026-12-26",
			"",
			"- Old.",
			"",
		].join("\n");
		expect(() => promoteChangelog(skipOnly, "3.2.0", "2026-12-27")).toThrow(/empty release body/);
		expect(() => promoteChangelog("# Changelog\n\n## [3.1.1] - 2026-12-26\n\n- Old.\n", "3.2.0", "2026-12-27")).toThrow(
			/missing a leading "## Unreleased"/,
		);
	});

	it("reopenUnreleasedChangelog inserts ## Unreleased once and is idempotent on repeat", () => {
		const first = reopenUnreleasedChangelog(SAMPLE_RELEASED_MAIN_CHANGELOG);
		expect(first.changed).toBe(true);
		expect(first.text).toContain("## Unreleased\n\n## [3.2.0] - 2026-12-27");

		const second = reopenUnreleasedChangelog(first.text);
		expect(second.changed).toBe(false);
		expect(second.text).toBe(first.text);
	});

	it("updateReadmeVersion updates **Version:** header and fails closed on mismatch or absence", () => {
		const updated = updateReadmeVersion(SAMPLE_README, "3.1.1", "3.2.0");
		expect(updated.text).toContain("**Version:** 3.2.0");
		expect(() => updateReadmeVersion(SAMPLE_README, "3.1.0", "3.2.0")).toThrow(/does not match/);
		expect(() => updateReadmeVersion("# No header\n", "3.1.1", "3.2.0")).toThrow(/missing/);
	});
});

describe("cut subcommand preconditions, --dry-run, and live execution", () => {
	function makeCutHarness(overrides: {
		branch?: string;
		dirty?: string;
		devSha?: string;
		originDevSha?: string;
		remoteOriginDevSha?: string;
		pkgVersion?: string;
		changelog?: string;
		localBranchExists?: boolean;
		remoteBranchExists?: boolean;
		preflightOk?: boolean;
		stagedFiles?: string[];
		issueStates?: Record<number, "OPEN" | "CLOSED">;
	} = {}) {
		const root = "/mock-repo";
		const files = new Map<string, string>([
			[join(root, "package.json"), JSON.stringify({ name: "brl-subagent", version: overrides.pkgVersion ?? "3.1.1" })],
			[join(root, "README.md"), SAMPLE_README],
			[join(root, "CHANGELOG.md"), overrides.changelog ?? SAMPLE_UNRELEASED_CHANGELOG],
			[join(root, "report.json"), "{}"],
		]);
		const written = new Map<string, string>();
		const calls: CmdCall[] = [];
		const outs: string[] = [];
		const errs: string[] = [];

		const io = {
			out: (l: string) => outs.push(l),
			err: (l: string) => errs.push(l),
			now: () => new Date("2026-12-27T08:00:00Z"),
			exists: (p: string) => files.has(p) || written.has(p),
			readFile: (p: string) => {
				if (written.has(p)) return written.get(p)!;
				if (files.has(p)) return files.get(p)!;
				throw new Error(`ENOENT: ${p}`);
			},
			writeFile: (p: string, content: string) => {
				written.set(p, content);
			},
			resolveSuiteReport: () => ({ path: join(root, "report.json"), files: 196, tests: 4100 }),
			runPreflight: () =>
				overrides.preflightOk === false
					? {
							ok: false,
							checks: [{ id: "pr-changelog-coverage", status: "fail", detail: "PR #733 uncovered" }],
						}
					: { ok: true, checks: [] },
			runCommand: (cmd: string, args: string[], opts: { input?: string } = {}) => {
				calls.push({ cmd, args, input: opts.input });
				const key = `${cmd} ${args.join(" ")}`;

				if (cmd === "git") {
					const gitArgs = args[0] === "-C" ? args.slice(2) : args;
					const sub = gitArgs.join(" ");
					if (sub === "rev-parse --abbrev-ref HEAD") {
						return { status: 0, stdout: `${overrides.branch ?? "dev"}\n`, stderr: "", error: null };
					}
					if (sub === "status --porcelain") {
						return { status: 0, stdout: overrides.dirty ?? "", stderr: "", error: null };
					}
					if (sub === "fetch origin dev") {
						return { status: 0, stdout: "", stderr: "", error: null };
					}
					if (sub === "ls-remote origin refs/heads/dev") {
						const remoteSha = overrides.remoteOriginDevSha ?? overrides.originDevSha ?? DEV_SHA;
						return { status: 0, stdout: `${remoteSha}\trefs/heads/dev\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse --verify HEAD^{commit}") {
						return { status: 0, stdout: `${overrides.devSha ?? DEV_SHA}\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse --verify origin/dev^{commit}") {
						return { status: 0, stdout: `${overrides.originDevSha ?? DEV_SHA}\n`, stderr: "", error: null };
					}
					if (sub.startsWith("rev-parse --verify --quiet refs/heads/release/")) {
						return { status: overrides.localBranchExists ? 0 : 1, stdout: "", stderr: "", error: null };
					}
					if (sub.startsWith("rev-parse --verify --quiet refs/remotes/origin/release/")) {
						return { status: overrides.remoteBranchExists ? 0 : 1, stdout: "", stderr: "", error: null };
					}
					if (sub === "diff --cached --name-only") {
						const staged = overrides.stagedFiles ?? [...RELEASE_FILES];
						return { status: 0, stdout: `${staged.join("\n")}\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse HEAD") {
						return { status: 0, stdout: `${BUMP_SHA}\n`, stderr: "", error: null };
					}
					return { status: 0, stdout: "", stderr: "", error: null };
				}

				if (cmd === "npm" && args[0] === "version") {
					return { status: 0, stdout: `v${args[1]}\n`, stderr: "", error: null };
				}

				if (cmd === process.execPath && key.includes("pr-evidence.mjs")) {
					return { status: 0, stdout: SAMPLE_PR_EVIDENCE, stderr: "", error: null };
				}
				if (cmd === process.execPath) {
					return { status: 0, stdout: "OK\n", stderr: "", error: null };
				}

				if (cmd === "gh" && args[0] === "issue" && args[1] === "view") {
					const num = Number(args[2]);
					const state = overrides.issueStates?.[num] ?? "OPEN";
					return { status: 0, stdout: JSON.stringify({ number: num, state }), stderr: "", error: null };
				}
				if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
					return { status: 0, stdout: "https://github.com/azmeenafandi/brl-subagent/pull/999\n", stderr: "", error: null };
				}

				return { status: 0, stdout: "", stderr: "", error: null };
			},
		};

		return { root, io, calls, written, outs, errs };
	}

	it("fails closed before any mutation on non-dev branch, dirty tree, unsynced dev, non-increasing semver, red preflight, or missing audit confirmation", () => {
		const cases = [
			{ label: "non-dev branch", opts: { branch: "feat/x" }, argv: ["cut", "3.2.0", "--dry-run"], match: 'must be on "dev"' },
			{ label: "dirty tree", opts: { dirty: " M README.md\n" }, argv: ["cut", "3.2.0", "--dry-run"], match: "working tree is dirty" },
			{ label: "unsynced dev", opts: { originDevSha: BUMP_SHA }, argv: ["cut", "3.2.0", "--dry-run"], match: "not synced with origin/dev" },
			{ label: "semver <= current", opts: {}, argv: ["cut", "3.1.1", "--dry-run"], match: "strictly greater" },
			{ label: "existing release branch", opts: { localBranchExists: true }, argv: ["cut", "3.2.0", "--dry-run"], match: "already exists" },
			{ label: "red preflight", opts: { preflightOk: false }, argv: ["cut", "3.2.0", "--dry-run"], match: "release-preflight failed" },
			{ label: "live cut without --audit-confirmed", opts: {}, argv: ["cut", "3.2.0"], match: "semantic release-audit not confirmed" },
		];

		for (const c of cases) {
			const h = makeCutHarness(c.opts);
			const code = main([...c.argv, "--root", h.root], h.io);
			expect(code, c.label).toBe(EXIT.FAILED);
			expect(h.errs.join("\n"), c.label).toContain(c.match);
			expect(h.written.size, `${c.label} must not write files`).toBe(0);
			expect(
				h.calls.some((call) => call.cmd === "npm" || call.args.includes("checkout") || call.args.includes("push")),
				`${c.label} must not mutate git/npm`,
			).toBe(false);
		}
	});

	it("--dry-run validates preconditions via read-only ls-remote and plans steps without mutating files or running checkout/commit/push", () => {
		const h = makeCutHarness();
		const code = main(["cut", "3.2.0", "--dry-run", "--root", h.root], h.io);
		expect(code).toBe(EXIT.OK);
		expect(h.written.size).toBe(0);
		expect(h.outs.join("\n")).toContain("release cut [dry-run]: preconditions PASSED");
		expect(h.outs.join("\n")).toContain('rename "## Unreleased" -> "## [3.2.0] - 2026-12-27"');
		expect(h.outs.join("\n")).toContain("strip 1 changelog-skip comment(s)");
		expect(h.calls.some((c) => c.cmd === "git" && c.args.join(" ").includes("ls-remote origin refs/heads/dev"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === "git" && c.args.includes("fetch"))).toBe(false);
		expect(h.calls.some((c) => c.cmd === "npm" || c.cmd === "gh")).toBe(false);
	});

	it("--dry-run catches stale local origin/dev when remote origin has advanced (without mutating refs)", () => {
		const h = makeCutHarness({ devSha: DEV_SHA, originDevSha: DEV_SHA, remoteOriginDevSha: BUMP_SHA });
		const code = main(["cut", "3.2.0", "--dry-run", "--root", h.root], h.io);
		expect(code).toBe(EXIT.FAILED);
		expect(h.errs.join("\n")).toContain(`not synced with origin/dev (${BUMP_SHA.slice(0, 7)})`);
		expect(h.calls.some((c) => c.cmd === "git" && c.args.includes("fetch"))).toBe(false);

		// With --no-network, dry-run skips ls-remote and explicitly notes the offline check.
		const offline = makeCutHarness({ devSha: DEV_SHA, originDevSha: DEV_SHA, remoteOriginDevSha: BUMP_SHA });
		expect(main(["cut", "3.2.0", "--dry-run", "--no-network", "--root", offline.root], offline.io)).toBe(EXIT.OK);
		expect(offline.outs.join("\n")).toContain("--no-network set");
		expect(offline.calls.some((c) => c.cmd === "git" && c.args.includes("ls-remote"))).toBe(false);
	});

	it("live cut bumps only the 4 release files, strips skip comments, emits pr-evidence --base main, filters Fixes to OPEN issues only, and stops before merge", () => {
		const h = makeCutHarness({ issueStates: { 723: "OPEN", 726: "CLOSED" } });
		const code = main(
			["cut", "3.2.0", "--audit-confirmed", "--fixes", "723", "--fixes", "726", "--root", h.root],
			h.io,
		);
		expect(code).toBe(EXIT.OK);

		// Promoted CHANGELOG has no ## Unreleased and no changelog-skip comment.
		const writtenChangelog = h.written.get(join(h.root, "CHANGELOG.md"))!;
		expect(writtenChangelog).not.toContain("## Unreleased");
		expect(writtenChangelog).not.toContain("changelog-skip: #734");
		expect(writtenChangelog).toContain("## [3.2.0] - 2026-12-27");

		// README version header updated.
		expect(h.written.get(join(h.root, "README.md"))).toContain("**Version:** 3.2.0");

		// Exact command sequence checks.
		expect(h.calls.some((c) => c.cmd === "git" && c.args.join(" ").includes("checkout -b release/v3.2.0 dev"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === "npm" && c.args.join(" ") === "version 3.2.0 --no-git-tag-version")).toBe(true);
		expect(h.calls.some((c) => c.cmd === process.execPath && c.args.includes("--bump"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === process.execPath && c.args.includes("--strict"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === process.execPath && c.args.includes("--branch") && c.args.includes("main"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === "git" && c.args.includes("chore: bump version to 3.2.0"))).toBe(true);
		expect(h.calls.some((c) => c.cmd === "git" && c.args.includes("--force"))).toBe(false);

		// PR created targeting main with pr-evidence and ONLY OPEN issue #723 (not CLOSED #726).
		const prCreate = h.calls.find((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "create");
		expect(prCreate).toBeDefined();
		expect(prCreate!.args).toContain("--base");
		expect(prCreate!.args).toContain("main");
		expect(prCreate!.input).toContain("<!-- pr-evidence:begin -->");
		expect(prCreate!.input).toContain("Fixes #723");
		expect(prCreate!.input).not.toContain("Fixes #726");

		// Never auto-merges.
		expect(h.calls.some((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "merge")).toBe(false);
	});

	it("allows live cut with --hotfix without requiring --audit-confirmed", () => {
		const h = makeCutHarness();
		const code = main(["cut", "3.2.0", "--hotfix", "--root", h.root], h.io);
		expect(code).toBe(EXIT.OK);
		const prCreate = h.calls.find((c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "create");
		expect(prCreate!.input).toContain("(hotfix)");
		expect(prCreate!.input).toContain("None — all cycle issues were closed on `dev` merge.");
	});

	it("refuses to commit if git index contains a file outside the 4 release files", () => {
		const h = makeCutHarness({ stagedFiles: [...RELEASE_FILES, ".development/HANDOFF.md"] });
		const code = main(["cut", "3.2.0", "--hotfix", "--root", h.root], h.io);
		expect(code).toBe(EXIT.FAILED);
		expect(h.errs.join("\n")).toContain("unexpected staged file(s): .development/HANDOFF.md");
	});
});

describe("post-merge subcommand: merge-commit guard, --draft enforcement, and resumability (Falsifier #1)", () => {
	function makePostMergeHarness(opts: {
		branch?: string;
		dirty?: string;
		mergeSha?: string;
		mergeParents?: string[];
		firstParentHistory?: string[];
		remoteMainSha?: string;
		localOriginMainSha?: string;
		mergedPrs?: Array<{
			number: number;
			headRefName: string;
			baseRefName: string;
			headRefOid: string;
			mergeCommit: { oid: string } | null;
		}>;
		mainVersion?: string;
		parent0Version?: string;
		parent1Version?: string;
		devHead?: string;
		originDevHead?: string;
		mergeIsAncestorOfDev?: boolean;
		devIsAncestorOfMerge?: boolean;
		devChangelog?: string;
		localTagSha?: string | null;
		remoteTagSha?: string | null;
		existingRelease?: { isDraft: boolean; targetCommitish: string; url: string } | null;
		notesFileContent?: string;
	} = {}) {
		const root = "/mock-repo";
		const targetMergeSha = opts.mergeSha ?? MERGE_SHA;
		let currentDevHead = opts.devHead ?? DEV_SHA;
		const mergeParents = opts.mergeParents ?? [MAIN_PARENT_SHA, BUMP_SHA];
		const firstParentHistory = opts.firstParentHistory ?? [targetMergeSha, MAIN_PARENT_SHA];
		const mergedPrs = opts.mergedPrs ?? [
			{
				number: 740,
				headRefName: "release/v3.2.0",
				baseRefName: "main",
				headRefOid: BUMP_SHA,
				mergeCommit: { oid: targetMergeSha },
			},
		];
		const written = new Map<string, string>();
		const files = new Map<string, string>([
			[join(root, "CHANGELOG.md"), opts.devChangelog ?? SAMPLE_RELEASED_MAIN_CHANGELOG],
		]);
		if (opts.notesFileContent !== undefined) {
			files.set(join(root, "custom-notes.md"), opts.notesFileContent);
		}
		const calls: CmdCall[] = [];
		const outs: string[] = [];
		const errs: string[] = [];

		const io = {
			out: (l: string) => outs.push(l),
			err: (l: string) => errs.push(l),
			exists: (p: string) => files.has(p) || written.has(p),
			readFile: (p: string) => {
				if (written.has(p)) return written.get(p)!;
				if (files.has(p)) return files.get(p)!;
				throw new Error(`ENOENT: ${p}`);
			},
			writeFile: (p: string, content: string) => {
				written.set(p, content);
			},
			runCommand: (cmd: string, args: string[], runOpts: { input?: string } = {}) => {
				calls.push({ cmd, args, input: runOpts.input });

				if (cmd === "git") {
					const gitArgs = args[0] === "-C" ? args.slice(2) : args;
					const sub = gitArgs.join(" ");
					if (sub === "rev-parse --abbrev-ref HEAD") {
						return { status: 0, stdout: `${opts.branch ?? "dev"}\n`, stderr: "", error: null };
					}
					if (sub === "status --porcelain") {
						return { status: 0, stdout: opts.dirty ?? "", stderr: "", error: null };
					}
					if (sub === "ls-remote origin refs/heads/main") {
						const sha = opts.remoteMainSha ?? firstParentHistory[0];
						return { status: 0, stdout: `${sha}\trefs/heads/main\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse --verify origin/main^{commit}") {
						const sha = opts.localOriginMainSha ?? firstParentHistory[0];
						return { status: 0, stdout: `${sha}\n`, stderr: "", error: null };
					}
					if (sub === "rev-list --first-parent origin/main") {
						return { status: 0, stdout: `${firstParentHistory.join("\n")}\n`, stderr: "", error: null };
					}
					if (sub === `rev-list --parents -n 1 ${targetMergeSha}`) {
						return { status: 0, stdout: `${[targetMergeSha, ...mergeParents].join(" ")}\n`, stderr: "", error: null };
					}
					if (sub === `show ${targetMergeSha}:package.json`) {
						return {
							status: 0,
							stdout: JSON.stringify({ name: "brl-subagent", version: opts.mainVersion ?? "3.2.0" }),
							stderr: "",
							error: null,
						};
					}
					if (mergeParents[0] && sub === `show ${mergeParents[0]}:package.json`) {
						return {
							status: 0,
							stdout: JSON.stringify({ name: "brl-subagent", version: opts.parent0Version ?? "3.1.1" }),
							stderr: "",
							error: null,
						};
					}
					if (mergeParents[1] && sub === `show ${mergeParents[1]}:package.json`) {
						return {
							status: 0,
							stdout: JSON.stringify({ name: "brl-subagent", version: opts.parent1Version ?? "3.2.0" }),
							stderr: "",
							error: null,
						};
					}
					if (sub === `show ${targetMergeSha}:CHANGELOG.md`) {
						return { status: 0, stdout: SAMPLE_RELEASED_MAIN_CHANGELOG, stderr: "", error: null };
					}
					if (sub === "rev-parse HEAD") {
						return { status: 0, stdout: `${currentDevHead}\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse --verify origin/dev^{commit}") {
						return { status: 0, stdout: `${opts.originDevHead ?? currentDevHead}\n`, stderr: "", error: null };
					}
					if (sub === `merge-base --is-ancestor ${targetMergeSha} HEAD`) {
						return { status: opts.mergeIsAncestorOfDev ? 0 : 1, stdout: "", stderr: "", error: null };
					}
					if (sub === `merge-base --is-ancestor HEAD ${targetMergeSha}`) {
						return { status: (opts.devIsAncestorOfMerge ?? !opts.mergeIsAncestorOfDev) ? 0 : 1, stdout: "", stderr: "", error: null };
					}
					if (sub.startsWith("merge-base --is-ancestor ")) {
						return { status: 1, stdout: "", stderr: "", error: null };
					}
					if (sub === `merge --ff-only ${targetMergeSha}`) {
						currentDevHead = targetMergeSha;
						return { status: 0, stdout: "Fast-forward\n", stderr: "", error: null };
					}
					if (sub.startsWith("commit -m ")) {
						currentDevHead = REOPEN_SHA;
						return { status: 0, stdout: "", stderr: "", error: null };
					}
					if (sub.startsWith(`log ${targetMergeSha}..HEAD`)) {
						return { status: 0, stdout: `${REOPEN_SHA}\n`, stderr: "", error: null };
					}
					if (sub === "rev-parse --verify --quiet refs/tags/v3.2.0^{commit}") {
						return opts.localTagSha
							? { status: 0, stdout: `${opts.localTagSha}\n`, stderr: "", error: null }
							: { status: 1, stdout: "", stderr: "", error: null };
					}
					if (sub.startsWith("ls-remote --tags origin refs/tags/v3.2.0")) {
						return opts.remoteTagSha
							? { status: 0, stdout: `${opts.remoteTagSha}\trefs/tags/v3.2.0\n`, stderr: "", error: null }
							: { status: 0, stdout: "", stderr: "", error: null };
					}
					return { status: 0, stdout: "", stderr: "", error: null };
				}

				if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
					return { status: 0, stdout: JSON.stringify(mergedPrs), stderr: "", error: null };
				}
				if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
					if (opts.existingRelease) {
						return {
							status: 0,
							stdout: JSON.stringify({ tagName: "v3.2.0", ...opts.existingRelease }),
							stderr: "",
							error: null,
						};
					}
					return { status: 1, stdout: "", stderr: "release not found", error: null };
				}
				if (cmd === "gh" && args[0] === "release" && args[1] === "create") {
					return { status: 0, stdout: "https://github.com/azmeenafandi/brl-subagent/releases/tag/untagged-draft\n", stderr: "", error: null };
				}
				return { status: 0, stdout: "OK\n", stderr: "", error: null };
			},
		};

		return { root, io, calls, written, outs, errs };
	}

	it("FALSIFIER: refuses a non-merge (1-parent squash/bump) commit for the release PR before mutating anything", () => {
		const h = makePostMergeHarness({ mergeParents: [MAIN_PARENT_SHA] });
		const code = main(["post-merge", "3.2.0", "--root", h.root], h.io);
		expect(code).toBe(EXIT.FAILED);
		expect(h.errs.join("\n")).toContain("refusing non-merge commit");
		expect(h.calls.some((c) => c.args.includes("tag") || (c.cmd === "gh" && c.args[0] === "release"))).toBe(false);
		expect(h.written.size).toBe(0);
	});

	it("FALSIFIER (P5): tags the release PR merge commit, NOT a later unrelated merge commit when origin/main has advanced", () => {
		const h = makePostMergeHarness({
			mergeSha: MERGE_SHA,
			firstParentHistory: [LATER_MAIN_MERGE_SHA, MERGE_SHA, MAIN_PARENT_SHA],
			remoteMainSha: LATER_MAIN_MERGE_SHA,
			localOriginMainSha: LATER_MAIN_MERGE_SHA,
		});
		const code = main(["post-merge", "3.2.0", "--root", h.root], h.io);
		expect(code).toBe(EXIT.OK);

		const tagCall = h.calls.find((c) => c.cmd === "git" && c.args.includes("tag") && c.args.includes("v3.2.0"));
		expect(tagCall).toBeDefined();
		expect(tagCall!.args).toContain(MERGE_SHA);
		expect(tagCall!.args).not.toContain(LATER_MAIN_MERGE_SHA);

		const releaseCreate = h.calls.find((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "create");
		expect(releaseCreate).toBeDefined();
		expect(releaseCreate!.args).toContain(MERGE_SHA);
		expect(releaseCreate!.args).not.toContain(LATER_MAIN_MERGE_SHA);
	});

	it("FALSIFIER (P5): refuses when no merged release/vX.Y.Z PR exists, headRefOid mismatches, or parent[0] already carried X.Y.Z", () => {
		const noPr = makePostMergeHarness({ mergedPrs: [] });
		expect(main(["post-merge", "3.2.0", "--root", noPr.root], noPr.io)).toBe(EXIT.FAILED);
		expect(noPr.errs.join("\n")).toContain("no merged release PR found");

		const badSecondParent = makePostMergeHarness({ mergeParents: [MAIN_PARENT_SHA, LATER_MAIN_MERGE_SHA] });
		expect(main(["post-merge", "3.2.0", "--root", badSecondParent.root], badSecondParent.io)).toBe(EXIT.FAILED);
		expect(badSecondParent.errs.join("\n")).toContain("does not match release PR #740 head");

		const nonTransition = makePostMergeHarness({ parent0Version: "3.2.0" });
		expect(main(["post-merge", "3.2.0", "--root", nonTransition.root], nonTransition.io)).toBe(EXIT.FAILED);
		expect(nonTransition.errs.join("\n")).toContain("refusing to tag a non-release merge");

		const staleDryRun = makePostMergeHarness({
			localOriginMainSha: MAIN_PARENT_SHA,
			remoteMainSha: MERGE_SHA,
		});
		expect(main(["post-merge", "3.2.0", "--dry-run", "--root", staleDryRun.root], staleDryRun.io)).toBe(EXIT.FAILED);
		expect(staleDryRun.errs.join("\n")).toContain("is stale compared to remote origin/main");
	});

	it("FALSIFIER: fails closed if tag vX.Y.Z already points to a non-merge (bump) commit", () => {
		const localBad = makePostMergeHarness({ localTagSha: BUMP_SHA });
		expect(main(["post-merge", "3.2.0", "--root", localBad.root], localBad.io)).toBe(EXIT.FAILED);
		expect(localBad.errs.join("\n")).toContain(`already points to ${BUMP_SHA}`);

		const remoteBad = makePostMergeHarness({ remoteTagSha: BUMP_SHA });
		expect(main(["post-merge", "3.2.0", "--root", remoteBad.root], remoteBad.io)).toBe(EXIT.FAILED);
		expect(remoteBad.errs.join("\n")).toContain(`remote tag v3.2.0 on origin points to ${BUMP_SHA}`);
	});

	it("FALSIFIER: fails closed if an existing GitHub release is published (non-draft) or targets another commit", () => {
		const published = makePostMergeHarness({
			existingRelease: { isDraft: false, targetCommitish: MERGE_SHA, url: "https://example/r" },
		});
		expect(main(["post-merge", "3.2.0", "--root", published.root], published.io)).toBe(EXIT.FAILED);
		expect(published.errs.join("\n")).toContain("NOT a draft");

		const wrongTarget = makePostMergeHarness({
			existingRelease: { isDraft: true, targetCommitish: BUMP_SHA, url: "https://example/r" },
		});
		expect(main(["post-merge", "3.2.0", "--root", wrongTarget.root], wrongTarget.io)).toBe(EXIT.FAILED);
		expect(wrongTarget.errs.join("\n")).toContain(`expected merge commit ${MERGE_SHA}`);
	});

	it("executes all post-merge steps cleanly: ff dev, reopen ## Unreleased, tag <merge>, --draft GitHub release, print SHAs, never touch HANDOFF.md", () => {
		const h = makePostMergeHarness();
		const code = main(["post-merge", "3.2.0", "--root", h.root], h.io);
		expect(code).toBe(EXIT.OK);

		expect(h.calls.some((c) => c.cmd === "git" && c.args.includes("merge") && c.args.includes("--ff-only"))).toBe(true);
		expect(h.written.get(join(h.root, "CHANGELOG.md"))).toContain("## Unreleased\n\n## [3.2.0] - 2026-12-27");
		expect(h.written.has(join(h.root, ".development", "HANDOFF.md"))).toBe(false);

		// Tag pinned to <merge>, never bump commit.
		const tagCall = h.calls.find((c) => c.cmd === "git" && c.args.includes("tag") && c.args.includes("v3.2.0"));
		expect(tagCall).toBeDefined();
		expect(tagCall!.args).toContain(MERGE_SHA);
		expect(tagCall!.args).not.toContain(BUMP_SHA);

		// GitHub release MUST pass --draft and --target <merge> with v3.0.0-structured notes.
		const releaseCreate = h.calls.find((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "create");
		expect(releaseCreate).toBeDefined();
		expect(releaseCreate!.args).toContain("--draft");
		expect(releaseCreate!.args).toContain("--target");
		expect(releaseCreate!.args).toContain(MERGE_SHA);
		expect(releaseCreate!.input).toContain("## v3.2.0 — ");
		expect(releaseCreate!.input).toContain("### Added");
		expect(releaseCreate!.input).toContain("### Changed");
		expect(releaseCreate!.input).toContain("### Fixed");
		expect(releaseCreate!.input).toContain("### Upgrading");

		// Prints exact <merge> and <reopen> SHAs.
		const out = h.outs.join("\n");
		expect(out).toContain(MERGE_SHA);
		expect(out).toContain(REOPEN_SHA);
		expect(out).toContain("HANDOFF.md was NOT modified");
	});

	it("FALSIFIER: resumes cleanly and idempotently after mid-step interruptions (dev already ff'd, reopened, tag on <merge>, draft on <merge>)", () => {
		const reopenedChangelog = reopenUnreleasedChangelog(SAMPLE_RELEASED_MAIN_CHANGELOG).text;

		// Interrupted after local tag creation, before remote tag push and draft creation.
		const mid = makePostMergeHarness({
			devHead: REOPEN_SHA,
			originDevHead: REOPEN_SHA,
			mergeIsAncestorOfDev: true,
			devChangelog: reopenedChangelog,
			localTagSha: MERGE_SHA,
			remoteTagSha: null,
			existingRelease: null,
		});
		expect(main(["post-merge", "3.2.0", "--root", mid.root], mid.io)).toBe(EXIT.OK);
		expect(mid.calls.some((c) => c.cmd === "git" && c.args.includes("merge"))).toBe(false);
		expect(mid.calls.some((c) => c.cmd === "git" && c.args.includes("commit"))).toBe(false);
		expect(mid.calls.some((c) => c.cmd === "git" && c.args.includes("tag") && c.args.includes(MERGE_SHA))).toBe(false);
		expect(mid.calls.some((c) => c.cmd === "git" && c.args.includes("refs/tags/v3.2.0") && c.args.includes("push"))).toBe(true);
		expect(mid.calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "create")).toBe(true);

		// Already completely finished — full idempotent no-op.
		const done = makePostMergeHarness({
			devHead: REOPEN_SHA,
			originDevHead: REOPEN_SHA,
			mergeIsAncestorOfDev: true,
			devChangelog: reopenedChangelog,
			localTagSha: MERGE_SHA,
			remoteTagSha: MERGE_SHA,
			existingRelease: { isDraft: true, targetCommitish: MERGE_SHA, url: "https://github.com/x/y/releases/draft" },
		});
		expect(main(["post-merge", "3.2.0", "--root", done.root], done.io)).toBe(EXIT.OK);
		expect(done.written.size).toBe(0);
		expect(done.calls.some((c) => c.cmd === "git" && (c.args.includes("merge") || c.args.includes("commit") || c.args.includes("push")))).toBe(false);
		expect(done.calls.some((c) => c.cmd === "gh" && c.args[0] === "release" && c.args[1] === "create")).toBe(false);
	});

	it("uses explicit --notes-file when provided and supports --dry-run without mutating", () => {
		const h = makePostMergeHarness({ notesFileContent: "## v3.2.0 — Custom\n\nCustom body.\n" });
		expect(main(["post-merge", "3.2.0", "--notes-file", "custom-notes.md", "--dry-run", "--root", h.root], h.io)).toBe(EXIT.OK);
		expect(h.written.size).toBe(0);
		expect(h.calls.some((c) => c.cmd === "gh" && c.args[1] === "create")).toBe(false);

		const live = makePostMergeHarness({ notesFileContent: "## v3.2.0 — Custom\n\nCustom body.\n" });
		expect(main(["post-merge", "3.2.0", "--notes-file", "custom-notes.md", "--root", live.root], live.io)).toBe(EXIT.OK);
		const createCall = live.calls.find((c) => c.cmd === "gh" && c.args[1] === "create");
		expect(createCall!.input).toBe("## v3.2.0 — Custom\n\nCustom body.\n");
	});
});

describe("notes subcommand and v3.0.0 release-notes structure contract", () => {
	it("scaffolds v3.0.0 structure from CHANGELOG.md without mutating when --out is omitted, and writes when --out is given", () => {
		const notes = scaffoldReleaseNotes(SAMPLE_RELEASED_MAIN_CHANGELOG, "3.2.0");
		expect(notes).toContain("## v3.2.0 — <short release title>");
		expect(notes).toContain("### Added");
		expect(notes).toContain("### Changed");
		expect(notes).toContain("### Fixed");
		expect(notes).toContain("### Upgrading");
		expect(notes).toContain("`pi update --extensions`.");

		const outs: string[] = [];
		const written = new Map<string, string>();
		const codeStdout = main(["notes", "3.2.0", "--root", "/repo"], {
			out: (l: string) => outs.push(l),
			readFile: () => SAMPLE_RELEASED_MAIN_CHANGELOG,
			writeFile: (p: string, c: string) => written.set(p, c),
		});
		expect(codeStdout).toBe(EXIT.OK);
		expect(written.size).toBe(0);
		expect(outs.join("\n")).toContain("## v3.2.0 — ");

		const codeFile = main(["notes", "3.2.0", "--out", "notes.md", "--root", "/repo"], {
			out: () => {},
			readFile: () => SAMPLE_RELEASED_MAIN_CHANGELOG,
			writeFile: (p: string, c: string) => written.set(p, c),
		});
		expect(codeFile).toBe(EXIT.OK);
		expect(written.get(join("/repo", "notes.md"))).toContain("### Upgrading");

		const errs: string[] = [];
		expect(
			main(["notes", "9.9.9", "--root", "/repo"], {
				err: (l: string) => errs.push(l),
				readFile: () => SAMPLE_RELEASED_MAIN_CHANGELOG,
			}),
		).toBe(EXIT.FAILED);
		expect(errs.join("\n")).toContain('has no "## [9.9.9]" section');
	});

	it("buildReleasePrBody emits one Fixes #N per line and omits Fixes when none are open", () => {
		const withFixes = buildReleasePrBody({
			version: "3.2.0",
			hotfix: false,
			prEvidenceBlock: SAMPLE_PR_EVIDENCE,
			openIssues: [723, 729],
		});
		expect(withFixes).toContain("Fixes #723\nFixes #729");

		const noFixes = buildReleasePrBody({
			version: "3.2.0",
			hotfix: true,
			prEvidenceBlock: SAMPLE_PR_EVIDENCE,
			openIssues: [],
		});
		expect(noFixes).not.toContain("Fixes #");
	});
});

describe("tracked release skill, retired release-ritual.md, issue-closure alignment, and sprint-metrics slug (Falsifiers #3 & #4)", () => {
	it("standalone .pi/skills/release/SKILL.md sets disable-model-invocation: true and worktree/references/release-ritual.md is retired", () => {
		const releaseSkillPath = join(REPO_ROOT, ".pi", "skills", "release", "SKILL.md");
		const retiredPath = join(REPO_ROOT, ".pi", "skills", "worktree", "references", "release-ritual.md");
		const worktreeSkillPath = join(REPO_ROOT, ".pi", "skills", "worktree", "SKILL.md");

		expect(existsSync(releaseSkillPath)).toBe(true);
		expect(existsSync(retiredPath)).toBe(false);

		const releaseSkill = readFileSync(releaseSkillPath, "utf8");
		expect(releaseSkill).toMatch(/^---\n[\s\S]*?disable-model-invocation:\s*true\b[\s\S]*?\n---/);
		expect(releaseSkill).toContain("### Added");
		expect(releaseSkill).toContain("### Changed");
		expect(releaseSkill).toContain("### Fixed");
		expect(releaseSkill).toContain("### Upgrading");
		expect(releaseSkill).toContain("scripts/release.mjs");

		const worktreeSkill = readFileSync(worktreeSkillPath, "utf8");
		expect(worktreeSkill).toContain("../release/SKILL.md");
		expect(worktreeSkill).not.toContain("references/release-ritual.md");
	});

	it("pr/SKILL.md, CONTRIBUTING.md, and release/SKILL.md all state the canonical dev-merge issue-closure policy", () => {
		const prSkill = readFileSync(join(REPO_ROOT, ".pi", "skills", "pr", "SKILL.md"), "utf8");
		const contributing = readFileSync(join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");
		const releaseSkill = readFileSync(join(REPO_ROOT, ".pi", "skills", "release", "SKILL.md"), "utf8");

		for (const [name, content] of [
			["pr/SKILL.md", prSkill],
			["CONTRIBUTING.md", contributing],
			["release/SKILL.md", releaseSkill],
		] as const) {
			expect(content.toLowerCase(), `${name} must state dev-merge closure`).toContain("close issues on `dev` merge");
			expect(content.toLowerCase(), `${name} must mention preflight stragglers`).toContain("stragglers");
			expect(content, `${name} must restrict release PR Fixes #N to still-open cycle issues`).toMatch(
				/only(?:\*\*)?\s+for\s+genuinely\s+still-open\s+cycle\s+issues/i,
			);
		}
		expect(prSkill).not.toContain("references/release-ritual.md");
	});

	it("sprint-metrics.py no longer hardcodes public_projects-brl-subagent_workspace", () => {
		const metricsPy = readFileSync(join(REPO_ROOT, ".pi", "skills", "worktree", "sprint-metrics.py"), "utf8");
		expect(metricsPy).not.toContain("public_projects-brl-subagent_workspace");
		expect(metricsPy).toContain("derive_project_slug");
		expect(metricsPy).toContain("--project");
	});
});
