/**
 * Tests for `scripts/lib/changelog.mjs` and `scripts/check-changelog.mjs` (issue #663).
 *
 * Table-driven over all six release-format rules (each with a failing control) plus real
 * subprocess CLI invocations covering exit 0 (clean), exit 1 (rule failure), and exit 2
 * (usage / unreadable input / unanswerable branch).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	checkChangelog,
	checkReleasedImmutability,
	compareSemver,
	parseChangelogSkipMarkers,
	parseSections,
	parseUnreleasedChangelogCoverage,
	selectNewestReleaseTag,
} from "../lib/changelog.mjs";
import { main, parseArgs } from "../check-changelog.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = join(ROOT, "scripts", "check-changelog.mjs");

const DEV_VALID = [
	"# Changelog",
	"",
	"## Unreleased",
	"",
	"- Pending change.",
	"",
	"## [2.9.2] - 2026-12-02",
	"",
	"- Shipped change.",
	"",
	"## [2.9.1] - 2026-11-21",
	"",
	"- Earlier shipped change.",
	"",
].join("\n");

const V292_MAIN_SHAPE = [
	"# Changelog",
	"",
	"## Unreleased",
	"",
	"## [2.9.2] - 2026-12-02",
	"",
	"- Shipped change.",
	"",
].join("\n");

const MAIN_VALID = [
	"# Changelog",
	"",
	"## [2.9.2] - 2026-12-02",
	"",
	"- Shipped change.",
	"",
	"## [2.9.1] - 2026-11-21",
	"",
	"- Earlier shipped change.",
	"",
].join("\n");

describe("parseSections & compareSemver", () => {
	it("extracts pi-parsable versions and maps ## Unreleased to version: null", () => {
		const sections = parseSections(DEV_VALID);
		expect(sections.map((s) => ({ title: s.title, version: s.version, startLine: s.startLine }))).toEqual([
			{ title: "Unreleased", version: null, startLine: 3 },
			{ title: "[2.9.2] - 2026-12-02", version: "2.9.2", startLine: 7 },
			{ title: "[2.9.1] - 2026-11-21", version: "2.9.1", startLine: 11 },
		]);
		expect(compareSemver("2.10.0", "2.9.2")).toBeGreaterThan(0);
	});

	it("treats column-0 ## lines inside a fence as real headings (matching pi's plain line scan)", () => {
		const withFence = [
			"# Changelog",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"```md",
			"## Notes inside a fence",
			"### v0.0.1 inside a fence",
			"```",
			"",
		].join("\n");
		// pi's parseChangelog checks `line.startsWith("## ")` with no fence state, so line 6 resets
		// pi's collector and must fail rule 2 rather than being skipped.
		expect(parseSections(withFence).map((s) => ({ title: s.title, startLine: s.startLine }))).toEqual([
			{ title: "[2.9.2] - 2026-12-02", startLine: 3 },
			{ title: "Notes inside a fence", startLine: 6 },
		]);
		const { problems } = checkChangelog(withFence, { version: "2.9.2", branch: "main" });
		expect(problems.map((p) => p.code)).toEqual(["unknown-h2-heading", "legacy-version-heading"]);
		expect(problems[0].message).toContain("line 6");
		expect(problems[0].message).toContain("indent");
		expect(problems[1].message).toContain("line 7");
	});

	it("pins the review receipt: a fenced column-0 ## 1.0.0 creates a duplicate entry matching pi, while indented '  ## 1.0.0' stays clean", () => {
		const fencedReceipt = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"- Pending.",
			"",
			"## [1.2.0] - 2026-01-01",
			"",
			"- Latest.",
			"",
			"## [1.1.0] - 2025-12-01",
			"",
			"Example of the old format:",
			"",
			"```",
			"## 1.0.0",
			"- legacy note",
			"```",
			"",
			"- something else real",
			"",
			"## [1.0.0] - 2025-11-01",
			"",
			"- Initial release.",
			"",
		].join("\n");

		// Matches pi 1.8.0's `parseChangelog` verbatim: `1.2.0, 1.1.0, 1.0.0, 1.0.0`.
		expect(parseSections(fencedReceipt).map((s) => s.version).filter(Boolean)).toEqual([
			"1.2.0",
			"1.1.0",
			"1.0.0",
			"1.0.0",
		]);
		const fencedResult = checkChangelog(fencedReceipt, { version: "1.2.0", branch: "dev" });
		expect(fencedResult.problems.map((p) => p.code)).toEqual(["duplicate-version"]);
		expect(fencedResult.problems[0].message).toContain("1.0.0");

		// Indented control: `  ## 1.0.0` does not start at column 0, so pi ignores it and the check is clean.
		const indentedControl = fencedReceipt.replace("## 1.0.0", "  ## 1.0.0");
		expect(parseSections(indentedControl).map((s) => s.version).filter(Boolean)).toEqual([
			"1.2.0",
			"1.1.0",
			"1.0.0",
		]);
		expect(checkChangelog(indentedControl, { version: "1.2.0", branch: "dev" }).problems).toEqual([]);
	});
});

describe("checkChangelog — rules 1–6 (table-driven)", () => {
	const cases: Array<{
		name: string;
		text: string;
		version: string;
		branch?: string;
		expectCodes: string[];
		expectSubstrings?: string[];
	}> = [
		{
			name: "correct dev changelog (Unreleased first, descending, newest == version)",
			text: DEV_VALID,
			version: "2.9.2",
			branch: "dev",
			expectCodes: [],
		},
		{
			name: "actual v2.9.2 main shape (empty Unreleased above 2.9.2) fails rule 6 for main",
			text: V292_MAIN_SHAPE,
			version: "2.9.2",
			branch: "main",
			expectCodes: ["unreleased-on-main"],
		},
		{
			name: "actual v2.9.2 main shape (empty Unreleased above 2.9.2) passes for dev",
			text: V292_MAIN_SHAPE,
			version: "2.9.2",
			branch: "dev",
			expectCodes: [],
		},
		{
			name: "main text with no Unreleased is clean for main",
			text: MAIN_VALID,
			version: "2.9.2",
			branch: "main",
			expectCodes: [],
		},
		{
			name: "dev text with no Unreleased fails rule 6 for dev",
			text: MAIN_VALID,
			version: "2.9.2",
			branch: "dev",
			expectCodes: ["missing-unreleased-on-dev"],
		},
		{
			name: "other branch names apply rules 1–5 with no branch rule",
			text: MAIN_VALID,
			version: "2.9.2",
			branch: "fix/663-changelog-check",
			expectCodes: [],
		},
		{
			name: "rule 1: duplicate ## Unreleased fails",
			text: "# Changelog\n\n## Unreleased\n\n## Unreleased\n\n## [2.9.2] - 2026-12-02\n\n- Entry.\n",
			version: "2.9.2",
			branch: "dev",
			expectCodes: ["duplicate-unreleased"],
		},
		{
			name: "rule 1: ## Unreleased below a release fails",
			text: "# Changelog\n\n## [2.9.2] - 2026-12-02\n\n- Entry.\n\n## Unreleased\n\n- Late.\n",
			version: "2.9.2",
			branch: "dev",
			expectCodes: ["unreleased-not-first"],
		},
		{
			name: "rule 2: legacy ### vX.Y.Z heading fails",
			text: "# Changelog\n\n## [2.9.2] - 2026-12-02\n\n- Entry.\n\n### v2.9.1\n\n- Old.\n",
			version: "2.9.2",
			branch: "main",
			expectCodes: ["legacy-version-heading"],
			expectSubstrings: ["### v2.9.1"],
		},
		{
			name: "rule 2: non-version ## Notes heading between versions fails",
			text: "# Changelog\n\n## [2.9.2] - 2026-12-02\n\n- Entry.\n\n## Notes\n\n- Breaks pi.\n\n## [2.9.1] - 2026-11-21\n\n- Older.\n",
			version: "2.9.2",
			branch: "main",
			expectCodes: ["unknown-h2-heading"],
			expectSubstrings: ["## Notes"],
		},
		{
			name: "rule 3: versions out of order fail (including numeric 2.10.0 vs 2.9.2)",
			text: "# Changelog\n\n## [2.9.2] - 2026-12-02\n\n- A.\n\n## [2.10.0] - 2026-12-03\n\n- B.\n",
			version: "2.9.2",
			branch: "main",
			expectCodes: ["versions-not-descending"],
		},
		{
			name: "rule 3: duplicate version fails",
			text: "# Changelog\n\n## [2.9.2] - 2026-12-02\n\n- A.\n\n## [2.9.2] - 2026-12-01\n\n- B.\n",
			version: "2.9.2",
			branch: "main",
			expectCodes: ["duplicate-version"],
		},
		{
			name: "rule 4: newest heading != package.json version fails naming both",
			text: MAIN_VALID,
			version: "2.9.3",
			branch: "main",
			expectCodes: ["version-mismatch"],
			expectSubstrings: ["2.9.2", "2.9.3"],
		},
		{
			name: "rule 5: released section with whitespace-only body fails",
			text: "# Changelog\n\n## [1.0.0] - 2026-01-01\n   \n\t\n",
			version: "1.0.0",
			branch: "main",
			expectCodes: ["empty-release-body"],
			expectSubstrings: ["1.0.0"],
		},
	];

	for (const c of cases) {
		it(c.name, () => {
			const { problems } = checkChangelog(c.text, { version: c.version, branch: c.branch });
			expect(problems.map((p) => p.code)).toEqual(c.expectCodes);
			if (c.expectSubstrings) {
				const combined = problems.map((p) => p.message).join("\n");
				for (const needle of c.expectSubstrings) {
					expect(combined).toContain(needle);
				}
			}
		});
	}
});

describe("check-changelog CLI (subprocess + direct main)", () => {
	let dir: string;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "check-changelog-"));
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pkg", version: "2.9.2" }));
		writeFileSync(join(dir, "dev-changelog.md"), DEV_VALID);
		writeFileSync(join(dir, "main-changelog.md"), MAIN_VALID);
		writeFileSync(join(dir, "bad-pkg.json"), "{not json");
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function runCli(args: string[]) {
		return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
	}

	it("exits 0 on a valid file with --branch omitted and prints branch: unchecked", () => {
		const res = runCli(["--changelog", "dev-changelog.md", "--package", "package.json"]);
		expect(res.status).toBe(0);
		expect(res.stdout).toContain("3 sections, 2 versions — clean");
		expect(res.stdout).toContain("branch: unchecked");
	});

	it("exits 0 on clean dev and main runs, and exits 1 on branch mismatch", () => {
		const okDev = runCli(["--branch", "dev", "--changelog", "dev-changelog.md"]);
		expect(okDev.status).toBe(0);
		expect(okDev.stdout).toContain("(branch dev)");

		const okMain = runCli(["--branch", "main", "--changelog", "main-changelog.md"]);
		expect(okMain.status).toBe(0);
		expect(okMain.stdout).toContain("(branch main)");

		const badMain = runCli(["--branch", "main", "--changelog", "dev-changelog.md"]);
		expect(badMain.status).toBe(1);
		expect(badMain.stderr).toContain("unreleased-on-main");
	});

	it("exits 2 on missing CHANGELOG.md (naming the path), bad package.json, and bad CLI args", () => {
		const missing = runCli(["--changelog", "no-such-changelog.md"]);
		expect(missing.status).toBe(2);
		expect(missing.stderr).toContain("no-such-changelog.md");

		const badPkg = runCli(["--changelog", "dev-changelog.md", "--package", "bad-pkg.json"]);
		expect(badPkg.status).toBe(2);
		expect(badPkg.stderr).toContain("bad-pkg.json");

		const emptyBranch = runCli(["--branch", "", "--changelog", "dev-changelog.md"]);
		expect(emptyBranch.status).toBe(2);
		expect(emptyBranch.stderr).toContain("--branch");

		expect(parseArgs(["--unknown"]).ok).toBe(false);
		expect(parseArgs(["--since-tag", "v2.9.2", "--no-immutability"]).ok).toBe(false);
		expect(parseArgs(["--since-tag", ""]).ok).toBe(false);
		const errs: string[] = [];
		expect(main(["--unknown"], { root: dir, log: () => {}, error: (m) => errs.push(m) })).toBe(2);
		expect(errs.join("\n")).toContain("unknown flag");
	});
});

describe("released-changelog immutability guard (#727)", () => {
	it("selectNewestReleaseTag orders numeric semver and ignores prereleases/non-version tags", () => {
		expect(selectNewestReleaseTag(["v2.9.2", "v2.10.0", "v3.0.0-rc.1", "not-a-tag", "v2.9.10"])).toBe("v2.10.0");
		expect(selectNewestReleaseTag(["v1.0.0-beta.1", "latest"])).toBeNull();
		expect(selectNewestReleaseTag([])).toBeNull();
	});

	it("allows unchanged history (with ## Unreleased edits) and new release sections above the latest tag", () => {
		expect(checkReleasedImmutability(DEV_VALID, MAIN_VALID, { tag: "v2.9.2" }).problems).toEqual([]);

		const withNewRelease = [
			"# Changelog",
			"",
			"## [2.10.0] - 2026-12-27",
			"",
			"- Brand new release.",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Shipped change.",
			"",
			"## [2.9.1] - 2026-11-21",
			"",
			"- Earlier shipped change.",
			"",
		].join("\n");
		expect(checkReleasedImmutability(withNewRelease, MAIN_VALID, { tag: "v2.9.2" }).problems).toEqual([]);
	});

	it("rejects single-line edits, appended bullets, or deleted anchor sections in already-released history", () => {
		const mutatedOlder = DEV_VALID.replace("- Earlier shipped change.", "- Quietly rewritten history.");
		const mutatedRes = checkReleasedImmutability(mutatedOlder, MAIN_VALID, { tag: "v2.9.2" });
		expect(mutatedRes.problems.map((p) => p.code)).toEqual(["released-section-mutated"]);
		expect(mutatedRes.problems[0].message).toContain("v2.9.2");
		expect(mutatedRes.problems[0].message).toContain("## [2.9.1] - 2026-11-21");

		const appended = DEV_VALID.replace("- Shipped change.\n", "- Shipped change.\n- Snuck into 2.9.2.\n");
		const appendedRes = checkReleasedImmutability(appended, MAIN_VALID, { tag: "v2.9.2" });
		expect(appendedRes.problems.map((p) => p.code)).toEqual(["released-section-mutated"]);
		expect(appendedRes.problems[0].message).toContain("## [2.9.2] - 2026-12-02");

		const missingAnchor = DEV_VALID.replace("## [2.9.2] - 2026-12-02", "## [2.9.3] - 2026-12-02");
		const missingRes = checkReleasedImmutability(missingAnchor, MAIN_VALID, { tag: "v2.9.2" });
		expect(missingRes.problems.map((p) => p.code)).toEqual(["released-section-missing"]);
		expect(missingRes.problems[0].message).toContain("2.9.2");
	});

	it("enforces immutability against real git tags in a scratch repo and fails closed on tag read errors", () => {
		const repo = mkdtempSync(join(tmpdir(), "check-changelog-git-"));
		const git = (...args: string[]) =>
			spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
				encoding: "utf8",
			});
		try {
			expect(git("init", "-q", "-b", "main").status).toBe(0);
			writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pkg", version: "2.9.2" }));
			writeFileSync(join(repo, "CHANGELOG.md"), MAIN_VALID);
			expect(git("add", ".").status).toBe(0);
			expect(git("commit", "-q", "-m", "release v2.9.2").status).toBe(0);
			expect(git("tag", "v2.9.2").status).toBe(0);

			// Unchanged history with Unreleased section on dev -> exit 0.
			writeFileSync(join(repo, "CHANGELOG.md"), DEV_VALID);
			const okDev = spawnSync(process.execPath, [CLI, "--branch", "dev"], { cwd: repo, encoding: "utf8" });
			expect(okDev.status).toBe(0);
			expect(okDev.stdout).toContain("immutable since v2.9.2");

			// Cutting a new release section above latest tag v2.9.2 -> exit 0.
			const releaseCut = [
				"# Changelog",
				"",
				"## [2.9.3] - 2026-12-27",
				"",
				"- Next release.",
				"",
				"## [2.9.2] - 2026-12-02",
				"",
				"- Shipped change.",
				"",
				"## [2.9.1] - 2026-11-21",
				"",
				"- Earlier shipped change.",
				"",
			].join("\n");
			writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "pkg", version: "2.9.3" }));
			writeFileSync(join(repo, "CHANGELOG.md"), releaseCut);
			const okCut = spawnSync(process.execPath, [CLI, "--branch", "main"], { cwd: repo, encoding: "utf8" });
			expect(okCut.status).toBe(0);
			expect(okCut.stdout).toContain("immutable since v2.9.2");

			// Mutating a single line inside an already-released section -> exit 1.
			writeFileSync(join(repo, "CHANGELOG.md"), releaseCut.replace("- Earlier shipped change.", "- Edited past entry."));
			const mutated = spawnSync(process.execPath, [CLI, "--branch", "main"], { cwd: repo, encoding: "utf8" });
			expect(mutated.status).toBe(1);
			expect(mutated.stderr).toContain("released-section-mutated");
			expect(mutated.stderr).toContain("v2.9.2");

			// Explicit --no-immutability skips the tag comparison; explicit bogus --since-tag fails closed (exit 2).
			const skipped = spawnSync(process.execPath, [CLI, "--branch", "main", "--no-immutability"], {
				cwd: repo,
				encoding: "utf8",
			});
			expect(skipped.status).toBe(0);
			expect(skipped.stdout).toContain("immutability: skipped");

			const badTag = spawnSync(process.execPath, [CLI, "--branch", "main", "--since-tag", "v9.9.9"], {
				cwd: repo,
				encoding: "utf8",
			});
			expect(badTag.status).toBe(2);
			expect(badTag.stderr).toContain("v9.9.9");

			// Injectable gitProbe failure fails closed (exit 2).
			const probeErrs: string[] = [];
			const rc = main(["--branch", "main"], {
				root: repo,
				log: () => {},
				error: (m) => probeErrs.push(m),
				gitProbe: {
					isGitRepo: () => true,
					listReleaseTags: () => {
						throw new Error("corrupt refs");
					},
					readFileAtTag: () => "",
				},
			});
			expect(rc).toBe(2);
			expect(probeErrs.join("\n")).toContain("corrupt refs");
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	});
});

describe("changelog-skip HTML comment policy (#728)", () => {
	it("permits valid <!-- changelog-skip: #N reason --> under ## Unreleased on dev", () => {
		const text = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"- Real entry (PR #730).",
			"<!-- changelog-skip: #731 internal tooling cleanup -->",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Shipped change.",
			"",
		].join("\n");
		expect(checkChangelog(text, { version: "2.9.2", branch: "dev" }).problems).toEqual([]);
		const cov = parseUnreleasedChangelogCoverage(text);
		expect(cov.hasUnreleased).toBe(true);
		expect([...cov.mentionedPrs]).toEqual([730]);
		expect(cov.validSkips.get(731)).toMatchObject({ pr: 731, reason: "internal tooling cleanup" });
		expect(cov.invalidSkips).toEqual([]);
	});

	it("FALSIFIER: rejects any <!-- changelog-skip: ... --> comment left on main (both checkChangelog and CLI --branch main)", () => {
		const leakedOnMain = [
			"# Changelog",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Shipped change.",
			"<!-- changelog-skip: #731 forgot to strip before cut -->",
			"",
		].join("\n");
		const res = checkChangelog(leakedOnMain, { version: "2.9.2", branch: "main" });
		expect(res.problems.map((p) => p.code)).toEqual(["changelog-skip-on-main"]);
		expect(res.problems[0].message).toContain("line 6");

		const dir = mkdtempSync(join(tmpdir(), "check-changelog-skip-main-"));
		try {
			writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pkg", version: "2.9.2" }));
			writeFileSync(join(dir, "CHANGELOG.md"), leakedOnMain);
			const cliRes = spawnSync(process.execPath, [CLI, "--branch", "main", "--no-immutability"], {
				cwd: dir,
				encoding: "utf8",
			});
			expect(cliRes.status).toBe(1);
			expect(cliRes.stderr).toContain("changelog-skip-on-main");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects malformed skip comments (missing reason / missing #N / unclosed) and skip comments outside ## Unreleased on dev", () => {
		const badOnDev = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"<!-- changelog-skip: #731 -->",
			"<!-- changelog-skip: 732 missing hash -->",
			"<!-- changelog-skip: #733 unclosed",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Shipped change.",
			"<!-- changelog-skip: #700 misplaced in released section -->",
			"",
		].join("\n");
		const res = checkChangelog(badOnDev, { version: "2.9.2", branch: "dev" });
		expect(res.problems.map((p) => p.code)).toEqual([
			"invalid-changelog-skip",
			"invalid-changelog-skip",
			"invalid-changelog-skip",
			"changelog-skip-outside-unreleased",
		]);
		expect(parseChangelogSkipMarkers(badOnDev)).toHaveLength(4);
	});

	it("ignores inline backticked documentation examples on main so release notes describing the feature pass", () => {
		const documentedOnMain = [
			"# Changelog",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Supports `<!-- changelog-skip: #N reason -->` comments under `## Unreleased`.",
			"",
		].join("\n");
		expect(checkChangelog(documentedOnMain, { version: "2.9.2", branch: "main" }).problems).toEqual([]);
	});

	it("does not count backticked-only #N tokens in ## Unreleased prose as PR coverage", () => {
		const backtickedOnly = [
			"# Changelog",
			"",
			"## Unreleased",
			"",
			"- Real entry (PR #730) mentioning example `#999` and `PR #998` inside code spans.",
			"",
			"## [2.9.2] - 2026-12-02",
			"",
			"- Shipped change.",
			"",
		].join("\n");
		const cov = parseUnreleasedChangelogCoverage(backtickedOnly);
		expect([...cov.mentionedPrs]).toEqual([730]);
	});
});
