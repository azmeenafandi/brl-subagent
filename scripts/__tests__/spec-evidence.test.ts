/**
 * Tests for `scripts/spec-evidence.mjs` and `scripts/lib/spec-evidence.mjs` (issue #659).
 *
 * Covers the full T1–T11 matrix from `.development/investigations/issue-659-spec-evidence-spec-2026-12-12.md`:
 *   - Layer 1 static spec-lint: grep dialect pipes (`-E`/`-P`/`rg`/`-F`/BRE), GFM table escapes,
 *     bare `vitest -t` (#591), `grep | wc -l` (#504), unverified raw `git grep` counts + exemptions
 *   - Layer 2 declarative blocks: parser, strict flag/pathspec security allowlist, base negative
 *     control (`vacuous-base-control`), `control: preserve`, HEAD recompute, bucket sums
 *   - Real hermetic `mkdtemp` git repository CLI tests: `--emit`, `--plan`, `--check`, `--diff`,
 *     and exit-2 "cannot check" boundaries (unreadable file, unresolvable ref, broken git regex)
 *   - Dogfood check against this unit's own spec
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	BLOCK,
	CODES,
	EXIT,
	checkGrepDialect,
	checkSpec,
	compareBlock,
	formatGrepTokens,
	lintSpec,
	parseBlock,
	parseGrepCommand,
	parseGrepTokens,
	renderBlock,
	scanBlocks,
	tokenizeCommand,
	validatePathspec,
} from "../lib/spec-evidence.mjs";
import { ROOT, createGrepProbe, main, parseArgs } from "../spec-evidence.mjs";

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function gitIn(cwd: string, args: string[]): string {
	const res = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
	}
	return res.stdout.trim();
}

function makeTempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "spec-evidence-test-"));
	tempDirs.push(dir);
	gitIn(dir, ["init", "-q"]);
	gitIn(dir, ["config", "user.email", "test@example.com"]);
	gitIn(dir, ["config", "user.name", "Spec Test"]);
	return dir;
}

function commitFiles(repo: string, files: Record<string, string>, message: string): string {
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(repo, rel);
		mkdirSync(join(abs, ".."), { recursive: true });
		writeFileSync(abs, content, "utf8");
	}
	gitIn(repo, ["add", "-A"]);
	gitIn(repo, ["commit", "-q", "-m", message]);
	return gitIn(repo, ["rev-parse", "HEAD"]);
}

function runMain(argv: string[], io: Record<string, unknown> = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const code = main(argv, {
		...io,
		out: (line: string) => out.push(line),
		err: (line: string) => err.push(line),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

// ---------------------------------------------------------------------------
// T1: Layer 1 — grep-dialect-pipe matrix
// ---------------------------------------------------------------------------

describe("T1: grep-dialect-pipe matrix", () => {
	it("refuses -E with escaped pipe (#655 Defect #1), -P with \\|, rg with \\|, BRE with unescaped |, and -F with pipe", () => {
		expect(checkGrepDialect("git grep", "ere", ["noJev\\|dispatch-line\\|parseDispatchLine"])?.code).toBe(
			CODES.grepDialectPipe,
		);
		expect(checkGrepDialect("git grep", "pcre", ["a\\|b"])?.code).toBe(CODES.grepDialectPipe);
		expect(checkGrepDialect("rg", "ere", ["foo\\|bar"])?.code).toBe(CODES.grepDialectPipe);
		expect(checkGrepDialect("git grep", "bre", ["noJev|dispatch-line"])?.code).toBe(CODES.grepDialectPipe);
		expect(checkGrepDialect("grep", "bre", ["a|b"])?.code).toBe(CODES.grepDialectPipe);
		expect(checkGrepDialect("git grep", "fixed", ["a|b"])?.code).toBe(CODES.grepDialectPipe);
		expect(checkGrepDialect("git grep", "fixed", ["a\\|b"])?.code).toBe(CODES.grepDialectPipe);
	});

	it("accepts -E with unescaped | and GNU BRE with \\| (not vacuous on Linux)", () => {
		expect(checkGrepDialect("git grep", "ere", ["noJev|dispatch-line|parseDispatchLine"])).toBeNull();
		expect(checkGrepDialect("git grep", "bre", ["noJev\\|dispatch-line"])).toBeNull();
		expect(checkGrepDialect("grep", "bre", ["foo\\|bar"])).toBeNull();
		expect(checkGrepDialect("rg", "ere", ["foo|bar"])).toBeNull();
		expect(checkGrepDialect("git grep", "fixed", ["console.log("])).toBeNull();
	});

	it("catches dialect mismatches across inline code and fenced bash blocks via lintSpec", () => {
		const md = [
			"Check with `git grep -inE 'noJev\\|dispatch-line' -- src/`",
			"```bash",
			"git grep -in 'noJev|dispatch-line' -- src/",
			"rg 'foo\\|bar' src/",
			"git grep -inF 'a|b' -- src/",
			"# comment: git grep -inE 'a\\|b' -- src/",
			"```",
		].join("\n");
		const findings = lintSpec(md);
		const dialectLines = findings.filter((f) => f.code === CODES.grepDialectPipe).map((f) => f.line);
		expect(dialectLines).toEqual([1, 3, 4, 5]);
	});
});

// ---------------------------------------------------------------------------
// T2: Layer 1 — table-escaped-grep + non-false-positive control
// ---------------------------------------------------------------------------

describe("T2: table-escaped-grep and shell-pipe non-false-positive", () => {
	it("refuses an escaped pipe inside a grep pattern in a Markdown table row", () => {
		const md = "| U1 | noJev gone | `git grep -inE 'noJev\\|dispatch-line' -- src/` | 0 hits |";
		const findings = lintSpec(md);
		expect(findings.some((f) => f.code === CODES.tableEscapedGrep)).toBe(true);
		expect(findings.some((f) => f.code === CODES.grepDialectPipe)).toBe(true);
	});

	it("does NOT false-positive on a GFM-escaped shell pipe outside a grep pattern", () => {
		const md = [
			"| 1 | body lines | `nl -ba src/logging.ts \\| sed -n '155,161p'` | confirmed |",
			"| 2 | filtered grep | `grep -rn \"console\\.\" src \\| grep -v __tests__` | confirmed |",
		].join("\n");
		const findings = lintSpec(md);
		expect(findings).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// T3: Layer 1 — bare-vitest-filter (#591) & piped-grep-wc (#504)
// ---------------------------------------------------------------------------

describe("T3: bare-vitest-filter and piped-grep-wc", () => {
	it("refuses bare vitest -t/--testNamePattern and accepts require-executed.mjs wrapper", () => {
		const bad = [
			"Run `npx vitest run scripts/__tests__/spec-evidence.test.ts -t \"foo\"`",
			"```bash",
			"vitest run src/__tests__/a.test.ts --testNamePattern=bar",
			"```",
		].join("\n");
		const badFindings = lintSpec(bad).filter((f) => f.code === CODES.bareVitestFilter);
		expect(badFindings.map((f) => f.line)).toEqual([1, 3]);

		const good = [
			"Run `node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/spec-evidence.test.ts -t \"foo\"`",
			"Prose mentioning `vitest` and `-t` separately is fine.",
		].join("\n");
		expect(lintSpec(good).filter((f) => f.code === CODES.bareVitestFilter)).toEqual([]);
	});

	it("refuses raw grep piped to wc -l and accepts set -o pipefail or run.sh", () => {
		const bad = [
			"Count: `git grep -i noJev -- src/ | wc -l`",
			"```bash",
			"grep -rn foo src/ | wc -l",
			"```",
		].join("\n");
		expect(lintSpec(bad).filter((f) => f.code === CODES.pipedGrepWc).map((f) => f.line)).toEqual([1, 3]);

		const good = [
			"```bash",
			"set -euo pipefail",
			"git grep -i noJev -- src/ | wc -l",
			"```",
			"Or via `bash .pi/skills/worktree/run.sh --filter 'wc -l' -- git grep -i noJev -- src/`",
			"Prose shorthand `grep | wc -l` has no grep args and does not false-positive.",
		].join("\n");
		expect(lintSpec(good).filter((f) => f.code === CODES.pipedGrepWc)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// T4: Layer 1 — unverified-grep-count (#655 Defect #2) + exemptions
// ---------------------------------------------------------------------------

describe("T4: unverified-grep-count and exemptions", () => {
	it("refuses #655 DoD-5 raw count claim and raw 0-hits prose claim outside blocks", () => {
		const md = [
			"5. Proved by `git grep -inE 'jev|recheck|provenance-ledger' -- src/__tests__/ scripts/__tests__/` = 0 active Jev assertions.",
			"Also `git grep -i noJev -- src/` (0 hits).",
		].join("\n");
		const codes = lintSpec(md).filter((f) => f.code === CODES.unverifiedGrepCount);
		expect(codes.map((f) => f.line)).toEqual([1, 2]);
	});

	it("exempts blockquotes and diff fences so historical defect citations pass", () => {
		const md = [
			"> Historical: `git grep -inE 'jev|recheck|provenance-ledger' -- src/__tests__/` = 0 active Jev assertions.",
			"> Defect #1: `git grep -inE 'noJev\\|dispatch-line' -- src/` → 0 hits.",
			"```diff",
			"-5. `git grep -inE 'jev|recheck' -- src/__tests__/` = 0 active Jev assertions.",
			"```",
		].join("\n");
		expect(lintSpec(md)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// T5: Layer 2 — block parser & security allowlist
// ---------------------------------------------------------------------------

describe("T5: block scanner, parser, and security allowlist", () => {
	it("ignores illustrative blocks inside fenced code blocks and blockquotes", () => {
		const md = [
			"```markdown",
			BLOCK.begin,
			"id: example-only",
			"base: 0ac9f12",
			"grep: -inE 'foo|bar' -- src/",
			"base-hits: 5",
			"expect: 0",
			BLOCK.end,
			"```",
			`> ${BLOCK.begin}`,
			"> id: quoted-only",
			`> ${BLOCK.end}`,
		].join("\n");
		const scanned = scanBlocks(md.split("\n"));
		expect(scanned.unclosed).toBe(-1);
		expect(scanned.ranges).toEqual([]);
	});

	it("returns exit 2 on an unclosed block and flags duplicate block ids", () => {
		const unclosed = checkSpec(`${BLOCK.begin}\nid: a\n`, () => ({ baseHits: 1, headHits: 0 }));
		expect(unclosed.exit).toBe(EXIT.USAGE);
		expect(unclosed.findings[0].code).toBe(CODES.unclosedBlock);

		const dupBlock = renderBlock({
			id: "dup",
			base: "0ac9f12",
			grep: "-inE 'foo|bar' -- src/",
			baseHits: 2,
			expect: 0,
		});
		const dup = checkSpec(`${dupBlock}\n\n${dupBlock}\n`, () => ({ baseHits: 2, headHits: 0 }));
		expect(dup.exit).toBe(EXIT.FINDING);
		expect(dup.findings.some((f) => f.code === CODES.duplicateBlockId)).toBe(true);
	});

	it("rejects shell metacharacters, disallowed flags, and unsafe pathspecs", () => {
		expect(tokenizeCommand("-inE 'foo' -- src/; rm -rf /").ok).toBe(false);
		expect(tokenizeCommand("-inE 'foo' -- $(whoami)").ok).toBe(false);
		expect(tokenizeCommand("-inE 'foo' -- src/ | wc -l").ok).toBe(false);

		const noIndex = parseGrepCommand("--no-index 'foo' -- src/");
		expect(noIndex.ok).toBe(false);
		if (!noIndex.ok) expect(noIndex.code).toBe(CODES.disallowedFlag);

		const fileFlag = parseGrepCommand("-f /etc/passwd -- src/");
		expect(fileFlag.ok).toBe(false);
		if (!fileFlag.ok) expect(fileFlag.code).toBe(CODES.disallowedFlag);

		const openPager = parseGrepCommand("-O 'foo' -- src/");
		expect(openPager.ok).toBe(false);
		if (!openPager.ok) expect(openPager.code).toBe(CODES.disallowedFlag);

		const invert = parseGrepCommand("-v 'foo' -- src/");
		expect(invert.ok).toBe(false);
		if (!invert.ok) expect(invert.code).toBe(CODES.disallowedFlag);

		expect(validatePathspec("/etc/passwd").ok).toBe(false);
		expect(validatePathspec("../outside").ok).toBe(false);
		expect(validatePathspec(":!../outside").ok).toBe(false);
		expect(validatePathspec(":(glob)src/").ok).toBe(false);
		expect(validatePathspec(":!src/__tests__/").ok).toBe(true);
		expect(validatePathspec(":(exclude)src/__tests__/").ok).toBe(true);
	});

	it("builds safe non-shell git argv using -e per pattern and accepts repeatable -e", () => {
		const parsed = parseGrepCommand("-in -e 'noJev' -e 'dispatch-line' -- src/ ':!src/__tests__/'");
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.parsed.gitArgsFor("0ac9f12")).toEqual([
				"grep",
				"-in",
				"-e",
				"noJev",
				"-e",
				"dispatch-line",
				"0ac9f12",
				"--",
				"src/",
				":!src/__tests__/",
			]);
		}
	});
});

// ---------------------------------------------------------------------------
// T6 & T7: Layer 2 — base negative control, preserve, HEAD recompute & buckets
// ---------------------------------------------------------------------------

describe("T6 & T7: base negative control, preserve, HEAD recompute, and bucket sums", () => {
	it("T6: refuses expect=0 with base-hits=0 as vacuous-base-control unless control: preserve is declared", () => {
		const vacuous = renderBlock({
			id: "vacuous-removal",
			base: "0ac9f12",
			grep: "-inE 'typoNoJve' -- src/",
			baseHits: 0,
			expect: 0,
		});
		const res = checkSpec(vacuous, () => ({ baseHits: 0, headHits: 0 }));
		expect(res.exit).toBe(EXIT.FINDING);
		expect(res.findings.map((f) => f.code)).toEqual([CODES.vacuousBaseControl]);

		const preserved = renderBlock({
			id: "preserve-no-console",
			base: "0ac9f12",
			grep: "-nF 'console.log(' -- src/",
			baseHits: 0,
			expect: 0,
			preserve: "invariant already holds on base and guards against regression",
		});
		const okRes = checkSpec(preserved, () => ({ baseHits: 0, headHits: 0 }));
		expect(okRes.exit).toBe(EXIT.OK);

		// Even with control: preserve, dialect bugs are still refused unconditionally!
		const preservedBadDialect = renderBlock({
			id: "preserve-bad-dialect",
			base: "0ac9f12",
			grep: "-inE 'a\\|b' -- src/",
			baseHits: 0,
			expect: 0,
			preserve: "invariant already holds on base",
		});
		const badDialectRes = checkSpec(preservedBadDialect, () => ({ baseHits: 0, headHits: 0 }));
		expect(badDialectRes.exit).toBe(EXIT.FINDING);
		expect(badDialectRes.findings.some((f) => f.code === CODES.grepDialectPipe)).toBe(true);
	});

	it("T7: catches stale-head-hits (#655 Defect #2: claimed 0 vs actual 31), stale-base-hits, and bucket-sum-mismatch", () => {
		const dod5ClaimedZero = renderBlock({
			id: "dod-5-wrong",
			base: "0ac9f12",
			grep: "-inE 'jev|recheck|provenance-ledger' -- src/__tests__/",
			baseHits: 288,
			expect: 0,
		});
		const resZero = checkSpec(dod5ClaimedZero, () => ({ baseHits: 288, headHits: 31 }));
		expect(resZero.exit).toBe(EXIT.FINDING);
		expect(resZero.findings.map((f) => f.code)).toEqual([CODES.staleHeadHits]);
		expect(resZero.findings[0].detail).toContain("31");

		const staleBase = checkSpec(dod5ClaimedZero, () => ({ baseHits: 200, headHits: 0 }));
		expect(staleBase.findings.map((f) => f.code)).toEqual([CODES.staleBaseHits]);

		const badBuckets = renderBlock({
			id: "dod-5-bad-buckets",
			base: "0ac9f12",
			grep: "-inE 'jev|recheck|provenance-ledger' -- src/__tests__/",
			baseHits: 288,
			expect: 31,
			buckets: [
				{ label: "negative-controls", count: 6 },
				{ label: "fixtures-history", count: 13 },
				{ label: "deferred-u2", count: 10 },
			],
		});
		const resBadBuckets = checkSpec(badBuckets, () => ({ baseHits: 288, headHits: 31 }));
		expect(resBadBuckets.exit).toBe(EXIT.FINDING);
		expect(resBadBuckets.findings.map((f) => f.code)).toEqual([CODES.bucketSumMismatch]);

		const goodBuckets = renderBlock({
			id: "dod-5-reconciled",
			base: "0ac9f12",
			grep: "-inE 'jev|recheck|provenance-ledger' -- src/__tests__/",
			baseHits: 288,
			expect: 31,
			buckets: [
				{ label: "negative-controls", count: 6 },
				{ label: "fixtures-history", count: 13 },
				{ label: "deferred-u2", count: 12 },
			],
		});
		const resGood = checkSpec(goodBuckets, () => ({ baseHits: 288, headHits: 31 }));
		expect(resGood.exit).toBe(EXIT.OK);
	});

	it("compareBlock respects --plan deferral of HEAD while still checking base", () => {
		const lines = renderBlock({
			id: "plan-check",
			base: "0ac9f12",
			grep: "-inE 'noJev|dispatch-line' -- src/",
			baseHits: 12,
			expect: 0,
		}).split("\n");
		const parsed = parseBlock(lines, { begin: 0, end: lines.length - 1 });
		expect(parsed.block).not.toBeNull();
		expect(compareBlock(parsed.block!, { baseHits: 12, headHits: null }, { mode: "plan" })).toEqual([]);
		expect(compareBlock(parsed.block!, { baseHits: 12, headHits: 12 }, { mode: "check" }).map((f) => f.code)).toEqual([
			CODES.staleHeadHits,
		]);
	});
});

// ---------------------------------------------------------------------------
// T8, T9, T10: Real hermetic git repo CLI tests
// ---------------------------------------------------------------------------

describe("T8–T10: real hermetic git repo CLI (--emit, --plan, --check, --diff, exit 2)", () => {
	it("T8 & T9: --emit round-trips, --plan passes pre-impl and fails on vacuous base, --check enforces HEAD, --diff handles AM and deletes", () => {
		const repo = makeTempRepo();
		const baseSha = commitFiles(
			repo,
			{
				"src/old.ts": "export const noJev = true;\nexport function parseDispatchLine() {}\n",
				"src/keep.ts": "export const ok = 1;\n",
				".development/investigations/old-deleted-spec-2026-01-01.md": "Old `git grep -inE 'a\\|b' -- src/`\n",
			},
			"base commit",
		);
		gitIn(repo, ["branch", "-M", "dev"]);

		// 1. --emit on vacuous pattern (typo) refuses with vacuous-base-control
		const vacEmit = runMain(
			["--emit", "--id", "vac", "--base", "dev", "--expect", "0", "--", "-inE", "typoNoJve", "--", "src/"],
			{ root: repo },
		);
		expect(vacEmit.code).toBe(EXIT.FINDING);
		expect(vacEmit.err).toContain(CODES.vacuousBaseControl);

		// 2. --emit on valid pattern produces canonical block (2 hits on base)
		const emitRes = runMain(
			["--emit", "--id", "remove-jev", "--base", "dev", "--expect", "0", "--", "-inE", "noJev|parseDispatchLine", "--", "src/"],
			{ root: repo },
		);
		expect(emitRes.code).toBe(EXIT.OK);
		expect(emitRes.out).toContain(`base: ${baseSha}`);
		expect(emitRes.out).toContain("base-hits: 2");
		expect(emitRes.out).toContain("expect: 0");

		// 3. Stage 1 (pre-implementation): spec committed before code change
		const specPath = ".development/investigations/issue-999-demo-spec-2026-12-12.md";
		commitFiles(repo, { [specPath]: `# Demo spec\n\n${emitRes.out}\n` }, "add spec before impl");

		const planOk = runMain(["--plan", specPath], { root: repo });
		expect(planOk.code).toBe(EXIT.OK);
		expect(planOk.out).toContain("HEAD check deferred: --plan");

		const checkPreImpl = runMain(["--check", specPath], { root: repo });
		expect(checkPreImpl.code).toBe(EXIT.FINDING);
		expect(checkPreImpl.out).toContain(CODES.staleHeadHits);

		// 4. --plan MUST still fail if base has 0 hits (vacuous removal caught before coding!)
		const badPlanSpec = ".development/investigations/issue-998-vacuous-spec-2026-12-12.md";
		writeFileSync(
			join(repo, badPlanSpec),
			renderBlock({
				id: "vacuous-plan",
				base: baseSha,
				grep: "-inE 'neverExisted' -- src/",
				baseHits: 0,
				expect: 0,
			}) + "\n",
		);
		const planVacuous = runMain(["--plan", badPlanSpec], { root: repo });
		expect(planVacuous.code).toBe(EXIT.FINDING);
		expect(planVacuous.out).toContain(CODES.vacuousBaseControl);
		rmSync(join(repo, badPlanSpec));

		// 5. Stage 2 (post-implementation): delete the removed symbols + delete old spec
		rmSync(join(repo, ".development/investigations/old-deleted-spec-2026-01-01.md"));
		commitFiles(repo, { "src/old.ts": "export const clean = true;\n" }, "remove symbols and old spec");

		// --diff checks ONLY Added/Modified spec (ignores deleted old-deleted-spec!) and passes
		const diffCheck = runMain(["--check", "--diff", `${baseSha}...HEAD`], { root: repo });
		expect(diffCheck.code).toBe(EXIT.OK);
		expect(diffCheck.out).toContain("1 file(s), 1 block(s) verified");

		// --diff with 0 changed spec files passes cleanly
		const emptyDiff = runMain(["--check", "--diff", "HEAD...HEAD"], { root: repo });
		expect(emptyDiff.code).toBe(EXIT.OK);
		expect(emptyDiff.out).toContain("no spec files changed");
	});

	it("T10: exits 2 (never 0 or 1) on unreadable file, unresolvable ref, broken git regex, and bad CLI flags", () => {
		const repo = makeTempRepo();
		const baseSha = commitFiles(repo, { "src/a.ts": "export const x = 1;\n" }, "init");

		// Bad CLI usage
		expect(parseArgs([]).ok).toBe(false);
		expect(runMain(["--bogus"], { root: repo }).code).toBe(EXIT.USAGE);
		expect(runMain(["--check"], { root: repo }).code).toBe(EXIT.USAGE);

		// Unreadable spec file
		const missing = runMain(["--check", "does-not-exist.md"], { root: repo });
		expect(missing.code).toBe(EXIT.USAGE);
		expect(missing.err).toContain("cannot read");

		// Unresolvable base ref
		const badRefSpec = join(repo, "bad-ref.md");
		writeFileSync(
			badRefSpec,
			renderBlock({
				id: "bad-ref",
				base: "deadbeef1234567",
				grep: "-inE 'x' -- src/",
				baseHits: 1,
				expect: 1,
			}) + "\n",
		);
		const badRef = runMain(["--check", "bad-ref.md"], { root: repo });
		expect(badRef.code).toBe(EXIT.USAGE);
		expect(badRef.err).toContain("cannot resolve git ref");

		// Broken regex causes git grep exit >= 2 → CLI exit 2 (never conflated with 0 hits!)
		const badRegexSpec = join(repo, "bad-regex.md");
		writeFileSync(
			badRegexSpec,
			renderBlock({
				id: "bad-regex",
				base: baseSha,
				grep: "-inE '[unclosed' -- src/",
				baseHits: 0,
				expect: 0,
			}) + "\n",
		);
		const badRegex = runMain(["--check", "bad-regex.md"], { root: repo });
		expect(badRegex.code).toBe(EXIT.USAGE);
		expect(badRegex.err).toContain("git grep failed");

		// Direct probe check for git grep exit >= 2
		const probe = createGrepProbe(repo);
		const parsed = parseGrepTokens(["-inE", "[unclosed", "--", "src/"]);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(() => probe.countGrep(parsed.parsed.gitArgsFor(baseSha))).toThrow(/git grep failed/);
		}
	});

	it("formatGrepTokens preserves quoting deterministically for round-trip emit", () => {
		const raw = formatGrepTokens(["-inE", "noJev|dispatch-line", "--", "src/", ":!src/__tests__/"]);
		expect(raw).toBe("-inE 'noJev|dispatch-line' -- src/ ':!src/__tests__/'");
		const reparsed = parseGrepCommand(raw);
		expect(reparsed.ok).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// T11: Dogfood self-check on this unit's own spec
// ---------------------------------------------------------------------------

describe("T11: dogfood self-check on issue #659 spec", () => {
	it("passes spec-evidence --check on .development/investigations/issue-659-spec-evidence-spec-2026-12-12.md", () => {
		const res = runMain(["--check", ".development/investigations/issue-659-spec-evidence-spec-2026-12-12.md"], {
			root: ROOT,
		});
		expect(res.out).not.toContain("finding(s)");
		expect(res.code).toBe(EXIT.OK);
	});
});
