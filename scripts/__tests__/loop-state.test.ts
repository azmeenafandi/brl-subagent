/**
 * Tests for `scripts/loop-state.mjs` (issue #552) — the read-only resume-state reader.
 *
 * The command exists because a dropped run leaves three sources that disagree by construction: the
 * handoff's declared `In flight:` / `Next action:`, the repository/worktree state, and the artifacts in
 * the private scratch root. So every fixture here is a REAL throwaway git repository with real
 * worktrees (one of them with a space in its path), a real ledger, real bank/review files, and a stub
 * `gh` on `PATH` — the CLI is executed as a subprocess exactly as an operator would run it, and the
 * assertions compare the printed report to the fixture's own facts.
 *
 * THREE NAMED SCENARIOS, so `require-executed` can run each one alone (and prove it ran something):
 *
 *   • `six-section fixture`     all six sections against one fixture, including a PR past GitHub CLI's
 *                               default limit of 30, a dirty worktree whose path holds a space, and
 *                               bank/review files on BOTH sides of a controlled handoff commit.
 *   • `partial source failures` every unavailable source is named, the exit is 2, and the sections that
 *                               could be read still print — including an unreadable worktree and a
 *                               missing `gh`. Positive emptiness ("older bank (0): none") is asserted to
 *                               differ from an unavailable source.
 *   • `simulated drop`          a separately spawned synthetic conductor process writes a ledger row, a
 *                               bank note and a PR, then SIGKILLs itself between stages. The reader is
 *                               run afterwards and must show the STALE declared next action beside the
 *                               CONTRARY durable PR/worktree facts. This is a synthetic conductor
 *                               process, NOT a real Pi session — the test name says so and the report
 *                               must not be read as a real-harness drop.
 *
 * Scope stated rather than implied: the stub `gh` returns JSON, so the GitHub-side parsing is pinned but
 * a live `gh` response shape is not (its fields are the ones `gh pr list --json` documents). The
 * `mergeable`/check `UNKNOWN` conversion is unit-tested below; a live UNKNOWN during a real recovery is
 * a state this command names incomplete, never a green.
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { PR_LIMIT, parseArgs, parseWorktrees, summarizeChecks } from "../loop-state.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "loop-state.mjs");

/** The controlled handoff boundary: both commits are created with these fixed committer dates. */
const BASE_ISO = "2026-11-30T08:00:00.000Z";
const HANDOFF_ISO = "2026-11-30T10:00:00.000Z";
const HANDOFF_MS = Date.parse(HANDOFF_ISO);
const VERIFIED = "1111111";
const LEDGER_HEADER = "# jev-lines provenance — cutoff 2026-11-01T00:00:00.000Z";

/** Content sentinels: the reader may print PATHS from the scratch root, never bytes. */
const BANK_SENTINEL = "BANK-CONTENT-MUST-NOT-BE-PRINTED";
const REVIEW_SENTINEL = "REVIEW-CONTENT-MUST-NOT-BE-PRINTED";

const scratchDirs: string[] = [];
afterAll(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
}

function exec(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`);
	}
	return result.stdout;
}

function git(repo: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
	return exec("git", ["-C", repo, ...args], { env: { ...process.env, ...env } });
}

/** One commit, dated explicitly so the handoff boundary is a fact the test controls, not a race. */
function commit(repo: string, message: string, iso: string): string {
	git(repo, ["add", "-A"]);
	exec("git", ["-C", repo, "commit", "-q", "-m", message], {
		env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
	});
	return git(repo, ["rev-parse", "HEAD"]).trim();
}

type Pr = {
	number: number;
	headRefOid: string;
	mergeable: string;
	isDraft?: boolean;
	statusCheckRollup: unknown[];
};

/** A deterministic 40-hex head per PR, so the assertion can name the exact SHA the report must show. */
const headOf = (n: number): string => n.toString(16).padStart(40, "0");

function makePrs(count: number, overrides: Partial<Pr> = {}): Pr[] {
	return Array.from({ length: count }, (_, index) => ({
		number: index + 1,
		headRefOid: headOf(index + 1),
		mergeable: "MERGEABLE",
		isDraft: false,
		statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: `ci-${index + 1}` }],
		...overrides,
	}));
}

type IndexOptions = { inFlight?: string; nextAction?: string };

function handoffIndex({ inFlight = "#552 implementation", nextAction = "implement #552" }: IndexOptions = {}): string {
	return `# Handoff

> Read §STATE → run the resume commands → open the pages you need.

## STATE
Verified: ${VERIFIED} (2026-11-30)
In flight: ${inFlight}
Next action: ${nextAction}
Index: verify \`node scripts/handoff-verify.mjs\` (0 drift) before acting
Cycle: fixture-cycle open 2026-11-30T08:00:00Z

## Invariants
- one invariant

## Pointers
| Page | Holds |
|---|---|
| [state](handoff/state.md) | the mechanical snapshot |

## Resume protocol
node scripts/handoff-verify.mjs
git status --short
`;
}

function ledgerText(rows: string[]): string {
	return `${LEDGER_HEADER}\n${rows.join("\n")}${rows.length === 0 ? "" : "\n"}`;
}

const LEDGER_ROWS = [
	"2026-11-30T09:00:00.000Z\timpl-552\tjev: high (0.78) · C1 · worktree y",
	"2026-11-30T09:30:00.000Z\treview-552\tjev: high (0.70) · C1 · worktree y",
	"2026-11-30T09:45:00.000Z\trecheck-552\tjev: medium (0.50) · C2 · worktree y",
];

type FixtureOptions = {
	prs?: Pr[];
	ledger?: string;
	index?: string;
	/** `none` leaves the scratch root with an empty bank directory and no review directories. */
	artifacts?: "default" | "none";
	/**
	 * `untracked` writes a VALID handoff index but never commits it, so no commit touches the handoff
	 * paths: the boundary is genuinely unavailable even though the index and the artifacts are readable.
	 */
	handoff?: "committed" | "untracked";
};

type Fixture = {
	base: string;
	repo: string;
	repoReal: string;
	scratch: string;
	bin: string;
	prsPath: string;
	ledgerPath: string;
	handoffSha: string | null;
	devHead: string;
	cleanPath: string;
	cleanHead: string;
	spacePath: string;
	spaceHead: string;
	olderBank: string;
	newerBank: string;
	olderReview: string;
	newerReview: string;
};

/**
 * The fixture: a `dev` checkout (the cockpit), a clean worktree, a dirty worktree whose path holds a
 * space, a handoff commit at a fixed instant, a ledger, and bank/review artifacts an hour either side.
 */
function makeFixture(options: FixtureOptions = {}): Fixture {
	const {
		prs = makePrs(3),
		ledger = ledgerText(LEDGER_ROWS),
		index = handoffIndex(),
		artifacts = "default",
		handoff = "committed",
	} = options;
	const base = realpathSync(tempDir("loop-state-"));
	const repo = join(base, "repo");
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "-q", "-b", "dev"]);
	git(repo, ["config", "user.email", "fixture@example.invalid"]);
	git(repo, ["config", "user.name", "Fixture agent"]);
	writeFileSync(join(repo, "tracked.txt"), "one\n");
	mkdirSync(join(repo, ".pi"), { recursive: true });
	writeFileSync(join(repo, ".pi", "jev-lines.log"), ledger);
	commit(repo, "base", BASE_ISO);

	mkdirSync(join(repo, ".development", "handoff"), { recursive: true });
	writeFileSync(join(repo, ".development", "HANDOFF.md"), index);
	writeFileSync(join(repo, ".development", "handoff", "state.md"), "# State\n\nthe mechanical snapshot\n");
	const handoffSha = handoff === "committed" ? commit(repo, "handoff: controlled transition", HANDOFF_ISO) : null;
	const devHead = git(repo, ["rev-parse", "dev"]).trim();

	const cleanPath = join(base, "wt-clean");
	git(repo, ["worktree", "add", "-q", "-b", "feat-clean", cleanPath]);
	const cleanHead = git(cleanPath, ["rev-parse", "HEAD"]).trim();

	const spacePath = join(base, "wt with space");
	git(repo, ["worktree", "add", "-q", "-b", "feat-dirty", spacePath]);
	const spaceHead = git(spacePath, ["rev-parse", "HEAD"]).trim();
	writeFileSync(join(spacePath, "tracked.txt"), "one\ntwo\n"); // modified tracked file
	writeFileSync(join(spacePath, "untracked.txt"), "new\n"); // untracked file

	const scratch = join(base, "scratch cache");
	mkdirSync(join(scratch, "bank"), { recursive: true });
	const olderBank = join(scratch, "bank", "older-bank.md");
	const newerBank = join(scratch, "bank", "newer-bank.md");
	const olderReview = join(scratch, "review-900", "REVIEW_900.md");
	const newerReview = join(scratch, "review-900", "findings.md");
	if (artifacts === "default") {
		mkdirSync(join(scratch, "review-900"), { recursive: true });
		writeFileSync(olderBank, `${BANK_SENTINEL} older\n`);
		writeFileSync(newerBank, `${BANK_SENTINEL} newer\n`);
		writeFileSync(olderReview, `${REVIEW_SENTINEL} older\n`);
		writeFileSync(newerReview, `${REVIEW_SENTINEL} newer\n`);
		// An artifact BEFORE the handoff commit is the r2 case: a still-relevant file can precede the
		// transition commit that was meant to capture it, so the reader must show both sides.
		utimesSync(olderBank, new Date(HANDOFF_MS - 3_600_000), new Date(HANDOFF_MS - 3_600_000));
		utimesSync(olderReview, new Date(HANDOFF_MS - 7_200_000), new Date(HANDOFF_MS - 7_200_000));
		utimesSync(newerBank, new Date(HANDOFF_MS + 3_600_000), new Date(HANDOFF_MS + 3_600_000));
		utimesSync(newerReview, new Date(HANDOFF_MS + 7_200_000), new Date(HANDOFF_MS + 7_200_000));
	}

	const bin = join(base, "bin");
	mkdirSync(bin, { recursive: true });
	const prsPath = join(base, "prs.json");
	writeFileSync(prsPath, JSON.stringify(prs));
	const ghPath = join(bin, "gh");
	writeFileSync(ghPath, `#!/bin/sh\nexec cat '${prsPath}'\n`);
	chmodSync(ghPath, 0o755);

	return {
		base,
		repo,
		repoReal: realpathSync(repo),
		scratch,
		bin,
		prsPath,
		ledgerPath: join(repo, ".pi", "jev-lines.log"),
		handoffSha,
		devHead,
		cleanPath,
		cleanHead,
		spacePath,
		spaceHead,
		olderBank,
		newerBank,
		olderReview,
		newerReview,
	};
}

type RunResult = { status: number | null; stdout: string; stderr: string; report: string };

/** Run the real CLI as an operator would; `env` overrides the fixture's stub-`gh` `PATH` when needed. */
function runCli(fixture: Fixture, args: string[] = [], env: NodeJS.ProcessEnv = {}): RunResult {
	const result = spawnSync(process.execPath, [SCRIPT, "--root", fixture.repo, "--scratch-root", fixture.scratch, ...args], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${fixture.bin}:${process.env.PATH ?? ""}`, ...env },
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		report: `${result.stdout}${result.stderr}`,
	};
}

/** The lines of one rendered group in section 5, from its heading to the next non-indented line. */
function groupText(report: string, heading: string): string {
	const lines = report.split("\n");
	const start = lines.findIndex((line) => line.startsWith(heading));
	expect(start, `section 5 has no ${heading}`).toBeGreaterThanOrEqual(0);
	const group: string[] = [];
	for (let index = start + 1; index < lines.length; index += 1) {
		if (!lines[index].startsWith("  ")) break;
		group.push(lines[index]);
	}
	return group.join("\n");
}

describe("six-section fixture", () => {
	it("prints all six sections against real fixture facts", () => {
		const fixture = makeFixture({ prs: makePrs(35) });
		const result = runCli(fixture);

		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		const report = result.stdout;

		// Section 1 — dev tip and the dev worktree, by the fixture's own SHAs.
		expect(report).toContain("== 1. dev tip and the dev worktree ==");
		expect(report).toContain(`dev tip: ${fixture.devHead.slice(0, 12)}`);
		expect(report).toContain(`dev worktree: ${fixture.repoReal}`);
		expect(report).toContain("dev worktree status clean");

		// Section 2 — every PR, including #35. GitHub CLI's default limit is 30, so a fixture with 35
		// distingushes "asked for more" from "took the default".
		expect(report).toContain("== 2. open PRs targeting dev ==");
		expect(report).toContain(`PR #1: head ${headOf(1)} · checks passing (1) · mergeable MERGEABLE`);
		expect(report).toContain(`PR #35: head ${headOf(35)} · checks passing (1) · mergeable MERGEABLE`);
		expect(report).toContain(`open PRs: 35 (limit ${PR_LIMIT}, complete)`);

		// Section 3 — every registered worktree, including the one whose path holds a space.
		expect(report).toContain("== 3. registered worktrees ==");
		expect(report).toContain(`worktree ${fixture.repoReal} · branch dev · head ${fixture.devHead} · status clean`);
		expect(report).toContain(`worktree ${fixture.cleanPath} · branch feat-clean · head ${fixture.cleanHead} · status clean`);
		expect(report).toContain(
			`worktree ${fixture.spacePath} · branch feat-dirty · head ${fixture.spaceHead} · status dirty (1 changed, 1 untracked)`,
		);

		// Section 4 — the ledger in ledger order.
		expect(report).toContain(`== 4. provenance ledger (last 10) ==`);
		expect(report).toContain(`ledger: ${fixture.ledgerPath}`);
		expect(report).toContain("rows: 3 of 3 (ledger order, oldest first)");
		const first = report.indexOf(LEDGER_ROWS[0].split("\t")[2]);
		const last = report.indexOf(LEDGER_ROWS[2].split("\t")[2]);
		expect(first).toBeGreaterThanOrEqual(0);
		expect(last).toBeGreaterThan(first);

		// Section 5 — the handoff boundary, with artifacts on BOTH sides of it.
		expect(report).toContain("== 5. bank and review artifacts vs the handoff boundary ==");
		expect(report).toContain(`handoff boundary: ${fixture.handoffSha} · 2026-11-30T10:00:00`);
		expect(groupText(report, "newer bank (1):")).toContain(fixture.newerBank);
		expect(groupText(report, "older bank (1):")).toContain(fixture.olderBank);
		expect(groupText(report, "newer review (1):")).toContain(fixture.newerReview);
		expect(groupText(report, "older review (1):")).toContain(fixture.olderReview);
		expect(report).toContain("skipped symlinks: none");
		// Metadata only: the files' bytes are never printed, and neither is a symlink target.
		expect(report).not.toContain(BANK_SENTINEL);
		expect(report).not.toContain(REVIEW_SENTINEL);

		// Section 6 — the handoff commit, its Verified target, and prose labelled unverified.
		expect(report).toContain("== 6. handoff commit and declared prose (unverified) ==");
		expect(report).toContain(`handoff commit: ${fixture.handoffSha} · 2026-11-30T10:00:00Z · handoff: controlled transition`);
		expect(report).toContain(`handoff verified: ${VERIFIED}`);
		expect(report).toContain("In flight (unverified prose): #552 implementation");
		expect(report).toContain("Next action (unverified prose): implement #552");
		expect(report).toContain("reconcile: the two prose lines above are declarations");

		expect(report).toContain("loop-state: complete — 6 sections; exit 0");
		expect(report).not.toContain("incomplete:");
	});

	it("honours an explicit --last and keeps the ledger order", () => {
		const fixture = makeFixture();
		const result = runCli(fixture, ["--last", "2"]);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("== 4. provenance ledger (last 2) ==");
		expect(result.stdout).toContain("rows: 2 of 3 (ledger order, oldest first)");
		expect(result.stdout).not.toContain("jev: high (0.78) · C1 · worktree y");
		expect(result.stdout).toContain("jev: high (0.70) · C1 · worktree y");
		expect(result.stdout).toContain("jev: medium (0.50) · C2 · worktree y");
	});

	it("labels a PR inventory that exactly fills the requested limit as truncated, not complete", () => {
		const fixture = makeFixture({ prs: makePrs(PR_LIMIT) });
		const result = runCli(fixture);

		// gh returned exactly the limit that was asked for, so a later PR may exist and was not seen.
		expect(result.status).toBe(2);
		expect(result.stdout).toContain(`open PRs: ${PR_LIMIT} and the limit ${PR_LIMIT} was reached — TRUNCATED, completeness not established`);
		expect(result.stdout).toContain(`incomplete: open PRs: limit ${PR_LIMIT} reached — the inventory may be truncated`);
		// The other sections still print.
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
		expect(result.stdout).toContain("== 3. registered worktrees ==");
		expect(result.stdout).toContain("== 5. bank and review artifacts vs the handoff boundary ==");
	});

	it("prints pending checks honestly and names an undeterminable check state incomplete", () => {
		const pending = makeFixture({
			prs: makePrs(2, { statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING", context: "ci" }] }),
		});
		const pendingRun = runCli(pending);
		expect(pendingRun.status).toBe(0);
		expect(pendingRun.stdout).toContain("checks pending (1 of 1)");
		expect(pendingRun.stdout).not.toContain("incomplete:");

		const unknownChecks = makeFixture({ prs: makePrs(1, { statusCheckRollup: [{ conclusion: "STALE" }] }) });
		const unknownRun = runCli(unknownChecks);
		expect(unknownRun.status).toBe(2);
		expect(unknownRun.stdout).toContain("checks UNKNOWN (STALE)");
		expect(unknownRun.stdout).toContain("incomplete: PR #1: check state is UNKNOWN");

		const unmergeable = makeFixture({ prs: makePrs(1, { mergeable: "UNKNOWN", statusCheckRollup: [] }) });
		const mergeRun = runCli(unmergeable);
		expect(mergeRun.status).toBe(2);
		expect(mergeRun.stdout).toContain("checks none");
		expect(mergeRun.stdout).toContain("mergeable UNKNOWN");
		expect(mergeRun.stdout).toContain("incomplete: PR #1: mergeability UNKNOWN — not resolved by GitHub");
	});
});

describe("partial source failures", () => {
	/** A `PATH` where `git` exists but `gh` does not — the missing-binary case, not a failing stub. */
	function pathWithGitOnly(fixture: Fixture): string {
		const gitPath = exec("which", ["git"]).trim();
		const bin = join(fixture.base, "bin-no-gh");
		mkdirSync(bin, { recursive: true });
		symlinkSync(gitPath, join(bin, "git"));
		return bin;
	}

	it("a missing gh leaves sections 1 and 3–6 printed and exits 2", () => {
		const fixture = makeFixture();
		const result = runCli(fixture, [], { PATH: pathWithGitOnly(fixture) });

		expect(result.status).toBe(2);
		expect(result.stdout).toContain("== 2. open PRs targeting dev ==");
		expect(result.stdout).toContain("unavailable — gh could not run (ENOENT)");
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
		expect(result.stdout).toContain("== 3. registered worktrees ==");
		expect(result.stdout).toContain("== 4. provenance ledger (last 10) ==");
		expect(result.stdout).toContain("== 5. bank and review artifacts vs the handoff boundary ==");
		expect(result.stdout).toContain("== 6. handoff commit and declared prose (unverified) ==");
		expect(result.stdout).toContain("incomplete: gh could not run (ENOENT)");
	});

	it("a malformed ledger is named as unavailable, never as zero rows", () => {
		const fixture = makeFixture({ ledger: `${LEDGER_HEADER}\n2026-11-30T09:00:00.000Z\tonly-two-columns\n` });
		const result = runCli(fixture);

		expect(result.status).toBe(2);
		expect(result.stdout).toContain("== 4. provenance ledger (last 10) ==");
		expect(result.stdout).toContain("unavailable — malformed:");
		expect(result.stdout).not.toContain("rows: 0");
		expect(result.stdout).toContain("incomplete: provenance ledger malformed");
		// Independent sections survive the failure.
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
		expect(result.stdout).toContain("== 3. registered worktrees ==");
	});

	it("a missing ledger is named as unavailable, never as zero rows", () => {
		const fixture = makeFixture({ ledger: "" });
		rmSync(fixture.ledgerPath);
		const result = runCli(fixture);

		expect(result.status).toBe(2);
		expect(result.stdout).toContain("unavailable — missing; rows are unknown, not zero");
		expect(result.stdout).not.toContain("rows: 0");
		expect(result.stdout).toContain("incomplete: provenance ledger unavailable (missing)");
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
	});

	it("an unavailable scratch root is named while the repo sections print", () => {
		const fixture = makeFixture();
		const result = runCli(fixture, ["--scratch-root", join(fixture.base, "no-such-scratch")]);

		expect(result.status).toBe(2);
		expect(result.stdout).toContain("== 5. bank and review artifacts vs the handoff boundary ==");
		expect(result.stdout).toContain("scratch root unavailable");
		expect(result.stdout).toContain("incomplete: scratch root missing");
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
		expect(result.stdout).toContain("rows: 3 of 3 (ledger order, oldest first)");
	});

	it("an unreadable worktree is named individually and the others still print", () => {
		const fixture = makeFixture();
		rmSync(fixture.spacePath, { recursive: true, force: true });
		const result = runCli(fixture);

		expect(result.status).toBe(2);
		expect(result.stdout).toContain(`worktree ${fixture.spacePath} · branch feat-dirty · head ${fixture.spaceHead} · status unavailable`);
		expect(result.stdout).toContain(`worktree ${fixture.cleanPath} · branch feat-clean · head ${fixture.cleanHead} · status clean`);
		expect(result.stdout).toContain(`incomplete: ${fixture.spacePath}: git status failed`);
	});

	it("an uncommitted handoff leaves the boundary unavailable, which is incomplete — not a false success", () => {
		// A valid index and valid artifacts are readable, but no commit touches the handoff paths, so the
		// newer/older comparison the reader exists to make is impossible. That is an unavailable source.
		const fixture = makeFixture({ prs: [], handoff: "untracked" });
		const result = runCli(fixture);

		expect(result.status).toBe(2);
		expect(result.stdout).toContain("handoff boundary: unavailable — artifacts cannot be classified newer/older");
		expect(result.stdout).toContain("handoff commit: none");
		expect(result.stdout).toContain("incomplete: handoff boundary unavailable — artifacts cannot be classified newer/older");
		expect(result.stdout).not.toContain("loop-state: complete");
		// The requested artifact listing still prints (unclassified), and the other sections survive.
		expect(result.stdout).toContain("unclassified bank (2):");
		expect(result.stdout).toContain("== 1. dev tip and the dev worktree ==");
		expect(result.stdout).toContain("== 4. provenance ledger (last 10) ==");
		expect(result.stdout).toContain("== 6. handoff commit and declared prose (unverified) ==");
	});

	it("positive emptiness is rendered differently from an unavailable source", () => {
		const fixture = makeFixture({ ledger: ledgerText([]), artifacts: "none" });
		const result = runCli(fixture);

		expect(result.status).toBe(0);
		expect(result.stdout).toContain("rows: 0 (ledger present, cutoff 2026-11-01T00:00:00.000Z — genuinely empty, not unavailable)");
		expect(result.stdout).toContain("newer bank (0): none");
		expect(result.stdout).toContain("older bank (0): none");
		expect(result.stdout).toContain("newer review (0): none");
		expect(result.stdout).toContain("older review (0): none");
		expect(result.stdout).not.toContain("incomplete:");
	});
});

describe("simulated drop", () => {
	it("a killed SYNTHETIC conductor leaves a stale next action beside durable PR/worktree facts", () => {
		// This process stands in for a conductor; it is NOT a Pi session, and the assertions below are
		// about the fixture's synthetic evidence, not a real-harness drop.
		const fixture = makeFixture({
			prs: [],
			index: handoffIndex({ nextAction: "implement #552 (declared before the drop)" }),
			artifacts: "none",
		});
		const conductor = join(fixture.base, "conductor.mjs");
		const bankNote = join(fixture.scratch, "bank", "impl-552.md");
		writeFileSync(
			conductor,
			`import { appendFileSync, writeFileSync } from "node:fs";
const [ledger, prs, bank] = process.argv.slice(2);
appendFileSync(ledger, \`\${new Date().toISOString()}\\tconductor-impl\\tjev: high (0.78) \\u00b7 C1 \\u00b7 worktree y\\n\`);
writeFileSync(prs, JSON.stringify([{ number: 900, headRefOid: "${headOf(900)}", mergeable: "MERGEABLE", statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }]));
writeFileSync(bank, "stage: implementation complete; review is next\\n");
// Terminate BETWEEN stages, before the conductor could write the handoff's next action.
process.kill(process.pid, "SIGKILL");
`,
		);
		const killed = spawnSync(process.execPath, [conductor, fixture.ledgerPath, fixture.prsPath, bankNote], { encoding: "utf8" });
		expect(killed.signal).toBe("SIGKILL"); // the drop is real for this subprocess; the conductor is synthetic

		const result = runCli(fixture);
		expect(result.status).toBe(0);
		const report = result.stdout;

		// The stale declaration and the contrary durable facts are shown side by side, and the prose is
		// labelled unverified so the operator — not this command — draws the conclusion.
		expect(report).toContain("Next action (unverified prose): implement #552 (declared before the drop)");
		expect(report).toContain("In flight (unverified prose): #552 implementation");
		expect(report).toContain("reconcile: the two prose lines above are declarations");
		expect(report).toContain(`PR #900: head ${headOf(900)} · checks passing (1) · mergeable MERGEABLE`);
		expect(report).toContain(`worktree ${fixture.cleanPath} · branch feat-clean · head ${fixture.cleanHead} · status clean`);
		expect(groupText(report, "newer bank (1):")).toContain(bankNote);
		expect(report).toContain("conductor-impl");
	});
});

describe("parsers", () => {
	it("keeps a worktree path with whitespace intact", () => {
		const parsed = parseWorktrees(
			[
				"worktree /tmp/wt with space",
				"HEAD 1111111111111111111111111111111111111111",
				"branch refs/heads/feat-dirty",
				"",
				"worktree /tmp/detached",
				"HEAD 2222222222222222222222222222222222222222",
				"detached",
				"",
			].join("\n"),
		);
		expect(parsed[0].path).toBe("/tmp/wt with space");
		expect(parsed[0].branch).toBe("feat-dirty");
		expect(parsed[1].detached).toBe(true);
		expect(parsed[1].branch).toBeNull();
	});

	it("reports an empty rollup as none and an undeterminable state as UNKNOWN", () => {
		expect(summarizeChecks([])).toBe("checks none");
		expect(summarizeChecks([{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }])).toBe("checks passing (1)");
		expect(summarizeChecks([{ __typename: "CheckRun", status: "COMPLETED" }])).toBe("checks UNKNOWN (COMPLETED)");
		expect(summarizeChecks([{ __typename: "StatusContext", state: "PENDING" }])).toBe("checks pending (1 of 1)");
	});

	it("refuses a bad --last as usage", () => {
		expect(parseArgs(["--last", "0"]).ok).toBe(false);
		expect(parseArgs(["--last", "many"]).ok).toBe(false);
		expect(parseArgs(["--last", "1001"]).ok).toBe(false);
		expect(parseArgs(["--last", "3"]).ok).toBe(true);
		expect(parseArgs(["--nope"]).ok).toBe(false);
	});
});
