#!/usr/bin/env node
// Purpose: the resume-state reader for a dropped run (issue #552) — six independent observations, one
// read-only command, so an operator coming back to a half-finished unit can see the durable facts the
// handoff's prose was written against instead of trusting that prose.
//
// Why a reader and not a banner: after a drop, three sources disagree by construction — the handoff's
// declared `In flight:` / `Next action:`, the repository/worktree state, and the artifacts the run left
// in the private scratch root. `handoff-verify` checks the handoff's CLAIMS; it answers none of "where is
// dev", "what PRs are open", "which worktrees are dirty", "what did the ledger last record", "what is
// newer (or older) than the last handoff commit". This command prints those six, each labelled, each
// independently sourced, and then reconciles nothing on its own: the prose is unverified prose, the
// facts are facts, and the human draws the line. It never mutates git, worktrees, issues, caches, the
// ledger, the handoff or the scratch root.
//
//   node scripts/loop-state.mjs [--root <repo>] [--scratch-root <dir>] [--last <n>]
//
// Exit 0 every section is complete · 2 usage, or one or more sources unavailable/truncated (the other
// sections are still printed). Exit 2 is a READER status — "I could not see this" — never a merge gate
// and never a claim that something is wrong. Positive emptiness (`older bank (0): none`) and an
// unavailable source (`bank: unavailable — …`) are rendered differently on purpose.
//
// THE COMPARISON IN SECTION 5 IS MTIME-BASED, NOT CAUSAL. A bank/review artifact is "newer" when its
// mtime is strictly after the last handoff commit's committer time, and "older" otherwise (equal
// included). Both halves are printed because a still-relevant artifact can precede the transition
// commit that was supposed to capture it — a boundary that only showed "newer" would hide it. mtimes
// are snapshots of a scratch root a live run may be writing to; they are not proof of a stage.
//
// NO CONTENT, NO FOLLOWED SYMLINKS. Section 5 reads directory listings and `lstat` only: never file
// bytes, never a symlink target. A symlink in the scratch tree is skipped and named — the scratch root
// is private, but "private" is not a reason to follow a link somebody else could have planted. The
// provenance rows (section 4) ARE printed, because they are the dispatch record the reader is for;
// nothing from the bank/review files themselves is echoed.
//
// The repository facts are `git`/`gh` invocations with ARGUMENT ARRAYS (no shell, so a path with a
// space or a quote is data), and worktree paths are read from `git worktree list --porcelain` by taking
// the rest of the `worktree ` line — whitespace is preserved, never split on. `gh` is optional: a
// missing binary names section 2 unavailable and leaves sections 1 and 3–6 to print.
//
// INJECTABLE INPUTS: `--root` (default: the current checkout's top level) and `--scratch-root` (default:
// the private root of #512). The tests point both at throwaway fixtures; the defaults are never
// overridden by an environment variable, so a run cannot silently read a different tree than it names.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseIndex } from "./lib/handoff-claims.mjs";
import { parseProvenanceLog, StructuralError } from "./lib/provenance-ledger.mjs";
import { defaultRoot } from "./lib/scratch-root.mjs";

export const EXIT = Object.freeze({ OK: 0, INCOMPLETE: 2 });
export const USAGE = `usage: loop-state.mjs [--root <repo>] [--scratch-root <dir>] [--last <n>]

  Read-only resume-state report: dev tip and dev worktree status, open PRs against dev
  and their checks/mergeability, every registered worktree and its status, the last <n>
  provenance rows (default 10), bank/review artifacts newer AND older than the last
  handoff commit, and the handoff commit plus its declared prose (labelled unverified).
  exit 0 complete · 2 usage, or incomplete/truncated sources (the report still prints)`;

/** The base every PR in this repository targets; a PR to another base is not this tree's work. */
export const PR_BASE = "dev";
/** GitHub CLI's own `pr list` default is 30 — request more and SAY when the request was filled exactly. */
export const PR_LIMIT = 200;
/** Per-group cap for section 5; a group over the cap is named as truncated, never silently cut. */
export const ARTIFACT_LIMIT = 100;
export const DEFAULT_LAST = 10;
const LAST_MAX = 1000;

/** The two paths whose commits are "the handoff boundary": the index and its pages (`#607`). */
export const HANDOFF_PATHS = Object.freeze([".development/HANDOFF.md", ".development/handoff"]);

const CHECK_FAILING = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const CHECK_PENDING = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"]);
const CHECK_PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** `{ ok: true, options }` or `{ ok: false, message, help? }` — never throws, never exits. */
export function parseArgs(argv) {
	const options = { root: null, scratchRoot: defaultRoot(), last: DEFAULT_LAST };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--help" || argument === "-h") return { ok: false, message: "", help: true };
		if (argument === "--root" || argument === "--scratch-root" || argument === "--last") {
			const value = argv[index + 1];
			if (value === undefined) return { ok: false, message: `${argument} needs a value` };
			index += 1;
			if (argument === "--root") options.root = value;
			else if (argument === "--scratch-root") options.scratchRoot = value;
			else {
				if (!/^\d+$/.test(value)) return { ok: false, message: `--last needs a positive integer, got ${JSON.stringify(value)}` };
				const last = Number(value);
				if (last < 1 || last > LAST_MAX) return { ok: false, message: `--last must be between 1 and ${LAST_MAX}, got ${last}` };
				options.last = last;
			}
			continue;
		}
		return { ok: false, message: `unknown argument: ${argument}` };
	}
	if (options.scratchRoot === null || options.scratchRoot === "") options.scratchRoot = defaultRoot();
	return { ok: true, options };
}

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

/** `git -C <root> <args…>` with an argument array. `{ ok, stdout, message }` — a failure is a value. */
export function git(root, args) {
	const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
	if (result.error !== undefined) return { ok: false, stdout: "", message: `git ${args[0]} could not run (${result.error.code ?? describeError(result.error)})` };
	if (typeof result.status !== "number") return { ok: false, stdout: "", message: `git ${args[0]} was signalled` };
	if (result.status !== 0) {
		const detail = (result.stderr ?? "").trim().split("\n")[0] || `exit ${result.status}`;
		return { ok: false, stdout: "", message: `git ${args[0]} failed (${detail})` };
	}
	return { ok: true, stdout: result.stdout, message: "" };
}

/** The selected root must BE the top level of a git worktree, or every fact would belong to another. */
export function resolveRepo(candidate) {
	const absolute = resolve(candidate);
	const top = git(absolute, ["rev-parse", "--show-toplevel"]);
	if (!top.ok) return { ok: false, message: `${absolute}: ${top.message} — is it a git checkout?` };
	let here;
	let topLevel;
	try {
		here = realpathSync(absolute);
		topLevel = realpathSync(top.stdout.trim());
	} catch (error) {
		return { ok: false, message: `${absolute}: cannot resolve the checkout (${describeError(error)})` };
	}
	if (here !== topLevel) return { ok: false, message: `${absolute} is not the top level of a git worktree (${topLevel})` };
	return { ok: true, root: here };
}

// ---------------------------------------------------------------------------
// Section 1 — dev tip and the dev worktree's own status
// ---------------------------------------------------------------------------

/** `git worktree list --porcelain` → one entry per worktree, the path taken verbatim. */
export function parseWorktrees(text) {
	const entries = [];
	let current = null;
	for (const line of text.split("\n")) {
		if (line.startsWith("worktree ")) {
			current = { path: line.slice("worktree ".length), head: null, branch: null, detached: false, bare: false, locked: false };
			entries.push(current);
			continue;
		}
		if (current === null) continue;
		if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
		else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
		else if (line === "detached") current.detached = true;
		else if (line === "bare") current.bare = true;
		else if (line.startsWith("locked")) current.locked = true;
	}
	return entries;
}

/** A porcelain v1 status text → counts. Untracked files are counted separately, never folded in. */
export function summarizeStatus(porcelain) {
	let changed = 0;
	let untracked = 0;
	for (const line of porcelain.split("\n")) {
		if (line.trim() === "") continue;
		if (line.startsWith("??")) untracked += 1;
		else changed += 1;
	}
	return { changed, untracked, dirty: changed + untracked > 0 };
}

/** The status phrase both section 1 and section 3 print. */
export function statusPhrase(status) {
	if (!status.ok) return `status unavailable (${status.message})`;
	const summary = status.summary;
	return summary.dirty
		? `status dirty (${summary.changed} changed, ${summary.untracked} untracked)`
		: "status clean";
}

function worktreeStatus(path) {
	const result = git(path, ["status", "--porcelain=v1", "--untracked-files=normal"]);
	return result.ok ? { ok: true, summary: summarizeStatus(result.stdout), message: "" } : { ok: false, summary: null, message: result.message };
}

function readWorktrees(root) {
	const listed = git(root, ["worktree", "list", "--porcelain"]);
	return listed.ok ? { ok: true, entries: parseWorktrees(listed.stdout), message: "" } : { ok: false, entries: [], message: listed.message };
}

function sectionDev(root, repo, worktrees) {
	const lines = ["== 1. dev tip and the dev worktree =="];
	const problems = [];
	if (!repo.ok) {
		lines.push(`dev tip: unavailable — ${repo.message}`);
		lines.push("dev worktree: unavailable — no checkout to inspect");
		return { lines, problems: [repo.message] };
	}
	const tip = git(root, ["rev-parse", "--short=12", "dev"]);
	if (tip.ok) {
		const time = git(root, ["log", "-1", "--format=%cI", "dev"]);
		lines.push(`dev tip: ${tip.stdout.trim()}${time.ok ? ` · ${time.stdout.trim()}` : ""}`);
	} else {
		lines.push(`dev tip: unavailable — ${tip.message}`);
		problems.push(tip.message);
	}
	if (!worktrees.ok) {
		lines.push(`dev worktree: unavailable — ${worktrees.message}`);
		problems.push(worktrees.message);
		return { lines, problems };
	}
	const cockpit = worktrees.entries.find((entry) => entry.branch === PR_BASE);
	if (cockpit === undefined) {
		// Not an unavailable source: this checkout simply has no `dev` worktree registered (a bare
		// worktree set, or `--root` pointed at a clone whose dev worktree was cleaned up). Say so.
		lines.push(`dev worktree: none registered (${worktrees.entries.length} worktree(s) listed)`);
		return { lines, problems };
	}
	lines.push(`dev worktree: ${cockpit.path}`);
	const status = worktreeStatus(cockpit.path);
	lines.push(`dev worktree ${statusPhrase(status)}`);
	if (!status.ok) problems.push(status.message);
	return { lines, problems };
}

// ---------------------------------------------------------------------------
// Section 2 — open PRs against dev: head, checks, mergeability
// ---------------------------------------------------------------------------

/** One rollup context → `passing` | `failing` | `pending` | `unknown:<value>`. Never assumes green. */
export function checkState(entry) {
	if (entry === null || typeof entry !== "object") return "unknown:<no value>";
	const conclusion = entry.conclusion ?? null;
	if (conclusion !== null && conclusion !== "" && conclusion !== undefined) {
		const value = String(conclusion).toUpperCase();
		if (CHECK_FAILING.has(value)) return "failing";
		if (CHECK_PENDING.has(value)) return "pending";
		if (CHECK_PASSING.has(value)) return "passing";
		return `unknown:${value}`;
	}
	const state = entry.state ?? entry.status ?? null;
	if (state === null || state === "") return "unknown:<no value>";
	const value = String(state).toUpperCase();
	if (CHECK_FAILING.has(value)) return "failing";
	if (CHECK_PENDING.has(value)) return "pending";
	if (CHECK_PASSING.has(value)) return "passing";
	if (value === "COMPLETED") return "unknown:COMPLETED";
	return `unknown:${value}`;
}

/** The section's check phrase. `none` is GitHub's no-checks state, not a pass; UNKNOWN stays UNKNOWN. */
export function summarizeChecks(rollup) {
	if (!Array.isArray(rollup) || rollup.length === 0) return "checks none";
	const states = rollup.map(checkState);
	const count = (name) => states.filter((state) => state === name).length;
	if (count("failing") > 0) return `checks failing (${count("failing")} of ${states.length})`;
	if (count("pending") > 0) return `checks pending (${count("pending")} of ${states.length})`;
	const unknown = states.filter((state) => state.startsWith("unknown:")).map((state) => state.slice("unknown:".length));
	if (unknown.length > 0) return `checks UNKNOWN (${[...new Set(unknown)].join(",")})`;
	return `checks passing (${states.length})`;
}

function gh(root, args) {
	const result = spawnSync("gh", args, { cwd: root, encoding: "utf8" });
	if (result.error !== undefined) return { ok: false, message: `gh could not run (${result.error.code ?? describeError(result.error)})` };
	if (typeof result.status !== "number") return { ok: false, message: "gh was signalled" };
	if (result.status !== 0) {
		const detail = (result.stderr ?? "").trim().split("\n")[0] || `exit ${result.status}`;
		return { ok: false, message: `gh ${args.slice(0, 2).join(" ")} failed (${detail})` };
	}
	return { ok: true, text: result.stdout, message: "" };
}

function sectionPrs(root, repo) {
	const lines = ["== 2. open PRs targeting dev =="];
	if (!repo.ok) {
		lines.push(`unavailable — ${repo.message}`);
		return { lines, problems: [repo.message] };
	}
	const limit = PR_LIMIT;
	const result = gh(root, [
		"pr", "list", "--state", "open", "--base", PR_BASE, "--limit", String(limit),
		"--json", "number,headRefOid,mergeable,isDraft,statusCheckRollup",
	]);
	if (!result.ok) {
		lines.push(`unavailable — ${result.message}`);
		return { lines, problems: [result.message] };
	}
	let prs;
	try {
		prs = JSON.parse(result.text);
	} catch (error) {
		const message = `gh pr list output is not JSON (${describeError(error)})`;
		lines.push(`unavailable — ${message}`);
		return { lines, problems: [message] };
	}
	if (!Array.isArray(prs)) {
		const message = "gh pr list output is not an array";
		lines.push(`unavailable — ${message}`);
		return { lines, problems: [message] };
	}
	const problems = [];
	for (const pr of prs) {
		const number = pr?.number ?? "?";
		const head = pr?.headRefOid ?? "unavailable";
		const mergeable = pr?.mergeable ?? "UNKNOWN";
		const draft = pr?.isDraft === true ? " · draft" : "";
		const checks = summarizeChecks(pr?.statusCheckRollup);
		lines.push(`PR #${number}: head ${head} · ${checks} · mergeable ${mergeable}${draft}`);
		// `UNKNOWN` is a state, not a colour: GitHub answers it while mergeability is still being
		// computed, and a reader that treated it as "probably fine" would be guessing. The section is
		// named incomplete for it (the spec lists an unknown check state as an unavailable source).
		if (checks.startsWith("checks UNKNOWN")) problems.push(`PR #${number}: check state is UNKNOWN — ${checks}`);
		if (String(mergeable) !== "MERGEABLE" && String(mergeable) !== "CONFLICTING") {
			problems.push(`PR #${number}: mergeability ${mergeable} — not resolved by GitHub`);
		}
	}
	const truncated = prs.length >= limit;
	lines.push(
		truncated
			? `open PRs: ${prs.length} and the limit ${limit} was reached — TRUNCATED, completeness not established`
			: `open PRs: ${prs.length} (limit ${limit}, complete)`,
	);
	// An empty list is a fact ("no open PRs against dev"), not a missing source. Only a full page is a
	// truncation: gh returned exactly what was asked for, so a later PR may exist and was not seen.
	if (truncated) problems.push(`open PRs: limit ${limit} reached — the inventory may be truncated`);
	return { lines, problems };
}

// ---------------------------------------------------------------------------
// Section 3 — every registered worktree, individually
// ---------------------------------------------------------------------------

function sectionWorktrees(worktrees) {
	const lines = ["== 3. registered worktrees =="];
	if (!worktrees.ok) {
		lines.push(`unavailable — ${worktrees.message}`);
		return { lines, problems: [worktrees.message] };
	}
	if (worktrees.entries.length === 0) {
		lines.push("none (git listed no worktrees)");
		return { lines, problems: [] };
	}
	const problems = [];
	for (const entry of worktrees.entries) {
		const branch = entry.detached || entry.branch === null ? "detached" : entry.branch;
		const head = entry.head ?? "unavailable";
		const status = worktreeStatus(entry.path);
		lines.push(`worktree ${entry.path} · branch ${branch} · head ${head} · ${statusPhrase(status)}`);
		// A missing worktree directory is named rather than dropped: "prunable" is exactly the state a
		// drop leaves behind, and a reader that omitted it would hide the evidence it came for.
		if (!status.ok) problems.push(`${entry.path}: ${status.message}`);
	}
	return { lines, problems };
}

// ---------------------------------------------------------------------------
// Section 4 — the provenance ledger's tail, in ledger order
// ---------------------------------------------------------------------------

function sectionLedger(root, last) {
	const lines = [`== 4. provenance ledger (last ${last}) ==`];
	const path = join(root, ".pi", "jev-lines.log");
	lines.push(`ledger: ${path}`);
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const detail = error?.code === "ENOENT" ? "missing" : describeError(error);
		lines.push(`unavailable — ${detail}; rows are unknown, not zero`);
		return { lines, problems: [`provenance ledger unavailable (${detail}) — ${path}`] };
	}
	let parsed;
	try {
		parsed = parseProvenanceLog(text);
	} catch (error) {
		if (!(error instanceof StructuralError)) throw error;
		lines.push(`unavailable — malformed: ${error.message}`);
		return { lines, problems: [`provenance ledger malformed — ${path}: ${error.message}`] };
	}
	if (parsed.entries.length === 0) {
		lines.push(`rows: 0 (ledger present${parsed.cutoff === null ? "" : `, cutoff ${parsed.cutoff}`} — genuinely empty, not unavailable)`);
		return { lines, problems: [] };
	}
	const tail = parsed.entries.slice(-last);
	lines.push(`rows: ${tail.length} of ${parsed.entries.length} (ledger order, oldest first)`);
	for (const entry of tail) lines.push(`${entry.at} · ${entry.label} · ${entry.line}`);
	return { lines, problems: [] };
}

// ---------------------------------------------------------------------------
// Section 5 — bank/review artifacts on BOTH sides of the handoff boundary
// ---------------------------------------------------------------------------

function safeLstat(path) {
	try {
		return lstatSync(path);
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
}

/** Regular-file entries only (a dirent, so a symlink is NOT a file); symlinks are returned separately. */
function listRegularFiles(dir) {
	const files = [];
	const skipped = [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		return { files, skipped, message: describeError(error) };
	}
	for (const entry of entries) {
		if (entry.isSymbolicLink()) {
			skipped.push(join(dir, entry.name));
			continue;
		}
		if (!entry.isFile()) continue;
		const path = join(dir, entry.name);
		let stats;
		try {
			stats = lstatSync(path);
		} catch (error) {
			return { files, skipped, message: `${path}: ${describeError(error)}` };
		}
		files.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
	}
	return { files, skipped, message: "" };
}

function listReviewDirs(root) {
	const dirs = [];
	const skipped = [];
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch (error) {
		return { dirs, skipped, message: describeError(error) };
	}
	for (const entry of entries) {
		if (!entry.name.startsWith("review-")) continue;
		if (entry.isSymbolicLink()) {
			skipped.push(join(root, entry.name));
			continue;
		}
		if (entry.isDirectory()) dirs.push(join(root, entry.name));
	}
	return { dirs, skipped, message: "" };
}

/** A scratch root the reader may enumerate: a real directory, its symlink never followed. */
function inspectScratchRoot(scratchRoot) {
	let stats;
	try {
		stats = lstatSync(scratchRoot);
	} catch (error) {
		const detail = error?.code === "ENOENT" ? "missing" : describeError(error);
		return { ok: false, message: `scratch root ${detail} — ${scratchRoot}` };
	}
	if (stats.isSymbolicLink()) return { ok: false, message: `scratch root is a symlink (not followed) — ${scratchRoot}` };
	if (!stats.isDirectory()) return { ok: false, message: `scratch root is not a directory — ${scratchRoot}` };
	return { ok: true, message: "" };
}

function isoOf(ms) {
	return new Date(ms).toISOString();
}

export function collectArtifacts(scratchRoot) {
	const result = { bank: [], review: [], skipped: [], problems: [] };
	const root = inspectScratchRoot(scratchRoot);
	if (!root.ok) {
		result.problems.push(root.message);
		result.unavailable = true;
		return result;
	}
	const bankDir = join(scratchRoot, "bank");
	const bankStats = safeLstat(bankDir);
	if (bankStats === null) {
		result.bankNote = "bank directory absent — no bank artifacts (empty, not unavailable)";
	} else if (bankStats.isSymbolicLink()) {
		result.problems.push(`bank directory is a symlink (not followed) — ${bankDir}`);
		result.skipped.push(bankDir);
	} else if (!bankStats.isDirectory()) {
		result.problems.push(`bank directory is not a directory — ${bankDir}`);
	} else {
		const listed = listRegularFiles(bankDir);
		if (listed.message !== "") result.problems.push(`bank listing incomplete — ${bankDir}: ${listed.message}`);
		result.bank = listed.files;
		result.skipped.push(...listed.skipped);
	}
	const reviews = listReviewDirs(scratchRoot);
	if (reviews.message !== "") result.problems.push(`review listing incomplete — ${scratchRoot}: ${reviews.message}`);
	result.skipped.push(...reviews.skipped);
	for (const dir of reviews.dirs) {
		const listed = listRegularFiles(dir);
		if (listed.message !== "") result.problems.push(`review listing incomplete — ${dir}: ${listed.message}`);
		result.review.push(...listed.files);
		result.skipped.push(...listed.skipped);
	}
	return result;
}

/** Newest first, then by path so two files with one mtime still order deterministically. */
function byNewest(left, right) {
	return right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path);
}

function renderGroup(lines, label, files, problems) {
	const shown = files.slice(0, ARTIFACT_LIMIT);
	lines.push(`${label} (${files.length})${files.length === 0 ? ": none" : ":"}`);
	for (const file of shown) lines.push(`  ${file.path} · ${isoOf(file.mtimeMs)} · ${file.size}B`);
	if (files.length > ARTIFACT_LIMIT) {
		const omitted = files.length - ARTIFACT_LIMIT;
		lines.push(`  omitted: ${omitted} ${label} artifact(s) beyond the limit of ${ARTIFACT_LIMIT} — TRUNCATED`);
		problems.push(`${label}: ${omitted} artifact(s) omitted by the limit of ${ARTIFACT_LIMIT}`);
	}
}

function sectionArtifacts(scratchRoot, boundary) {
	const lines = ["== 5. bank and review artifacts vs the handoff boundary =="];
	const collected = collectArtifacts(scratchRoot);
	const problems = [...collected.problems];
	if (collected.unavailable === true) {
		lines.push(`scratch root unavailable — ${scratchRoot}`);
		return { lines, problems };
	}
	if (boundary === null) {
		lines.push("handoff boundary: unavailable — artifacts cannot be classified newer/older");
		problems.push("handoff boundary unavailable — artifacts cannot be classified newer/older");
	} else {
		lines.push(`handoff boundary: ${boundary.sha} · ${boundary.iso}`);
	}
	lines.push("boundary rule: newer = mtime strictly after the handoff commit; older = at or before (mtimes are snapshots, not proof of a stage)");
	if (collected.bankNote !== undefined) lines.push(collected.bankNote);
	const grouped = (kind, newer) =>
		[...collected[kind]]
			.filter((file) => (boundary === null ? true : newer === file.mtimeMs > boundary.ms))
			.sort(byNewest);
	if (boundary === null) {
		renderGroup(lines, "unclassified bank", grouped("bank", true), problems);
		renderGroup(lines, "unclassified review", grouped("review", true), problems);
	} else {
		renderGroup(lines, "newer bank", grouped("bank", true), problems);
		renderGroup(lines, "older bank", grouped("bank", false), problems);
		renderGroup(lines, "newer review", grouped("review", true), problems);
		renderGroup(lines, "older review", grouped("review", false), problems);
	}
	if (collected.skipped.length === 0) lines.push("skipped symlinks: none");
	else {
		lines.push(`skipped symlinks: ${collected.skipped.length} (not followed)`);
		for (const path of collected.skipped) lines.push(`  ${path}`);
	}
	return { lines, problems };
}

// ---------------------------------------------------------------------------
// Section 6 — the handoff commit and its declared prose, labelled unverified
// ---------------------------------------------------------------------------

export function readHandoff(root, repo) {
	const result = { commit: null, verified: null, verifiedNote: "", inFlight: null, nextAction: null, problems: [] };
	if (!repo.ok) {
		result.problems.push(repo.message);
		return result;
	}
	const logged = git(root, ["log", "-1", "--format=%H%x09%cI%x09%s", "--", ...HANDOFF_PATHS]);
	if (!logged.ok) {
		result.problems.push(logged.message);
		return result;
	}
	const raw = logged.stdout.trim();
	if (raw !== "") {
		const [sha, iso, ...subject] = raw.split("\t");
		result.commit = { sha, iso, subject: subject.join("\t") };
		const ms = Date.parse(iso);
		if (Number.isFinite(ms)) result.commit.ms = ms;
	}
	const indexPath = join(root, ".development", "HANDOFF.md");
	let text;
	try {
		text = readFileSync(indexPath, "utf8");
	} catch (error) {
		const detail = error?.code === "ENOENT" ? "missing" : describeError(error);
		result.verifiedNote = `unavailable — ${indexPath} ${detail}`;
		result.problems.push(`handoff index unavailable (${detail}) — ${indexPath}`);
		return result;
	}
	let index;
	try {
		index = parseIndex(text);
	} catch (error) {
		result.verifiedNote = `unavailable — the handoff index could not be parsed (${describeError(error)})`;
		result.problems.push(`handoff index unreadable — ${describeError(error)}`);
		return result;
	}
	result.verified = index.verified === null ? null : index.verified.sha;
	const field = (name) => {
		const pattern = new RegExp(`^[ \\t]*${name}:[ \\t]*(.*)$`);
		for (const entry of index.stateLines) {
			const match = pattern.exec(entry.line);
			if (match !== null) return match[1].trim();
		}
		return null;
	};
	result.inFlight = field("In flight");
	result.nextAction = field("Next action");
	return result;
}

function sectionHandoff(handoff) {
	const lines = ["== 6. handoff commit and declared prose (unverified) =="];
	const problems = [...handoff.problems];
	if (handoff.commit === null) {
		lines.push(`handoff commit: none (no commit touches ${HANDOFF_PATHS.join(" or ")})`);
	} else {
		lines.push(`handoff commit: ${handoff.commit.sha} · ${handoff.commit.iso} · ${handoff.commit.subject}`);
	}
	if (handoff.verifiedNote !== "") lines.push(`handoff verified: ${handoff.verifiedNote}`);
	else if (handoff.verified === null) lines.push("handoff verified: not declared in the index");
	else lines.push(`handoff verified: ${handoff.verified}`);
	lines.push(`In flight (unverified prose): ${handoff.inFlight ?? "not declared"}`);
	lines.push(`Next action (unverified prose): ${handoff.nextAction ?? "not declared"}`);
	if (handoff.inFlight !== null || handoff.nextAction !== null) {
		lines.push("reconcile: the two prose lines above are declarations, not observed state — compare them with sections 2 and 3 before resuming");
	}
	return { lines, problems };
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

function dedupe(values) {
	return [...new Set(values)];
}

/** The section-5 boundary: the handoff commit and its committer time. `null` when either is unusable. */
function boundaryOf(handoff) {
	if (handoff.commit === null) return null;
	const ms = handoff.commit.ms;
	if (!Number.isFinite(ms)) return null;
	return { sha: handoff.commit.sha, iso: handoff.commit.iso, ms };
}

/** Gather all six sections. Never throws for an unavailable source: a section degrades, it does not vanish. */
export function collectState(options, now = new Date()) {
	const requestedRoot = options.root ?? process.cwd();
	const repo = resolveRepo(requestedRoot);
	const root = repo.ok ? repo.root : resolve(requestedRoot);
	const worktrees = repo.ok ? readWorktrees(root) : { ok: false, entries: [], message: repo.message };
	const handoff = readHandoff(root, repo);
	const boundary = boundaryOf(handoff);
	if (handoff.commit !== null && boundary === null) handoff.problems.push("handoff commit time is unreadable — artifacts cannot be classified");
	const sections = [
		sectionDev(root, repo, worktrees),
		sectionPrs(root, repo),
		sectionWorktrees(worktrees),
		sectionLedger(root, options.last),
		sectionArtifacts(options.scratchRoot, boundary),
		sectionHandoff(handoff),
	];
	return {
		root,
		scratchRoot: options.scratchRoot,
		observedAt: now.toISOString(),
		sections,
		problems: dedupe(sections.flatMap((section) => section.problems)),
	};
}

export function render(state) {
	const lines = [
		`loop-state: observed at ${state.observedAt}`,
		`loop-state: repo ${state.root}`,
		`loop-state: scratch root ${state.scratchRoot}`,
	];
	for (const section of state.sections) {
		lines.push("", ...section.lines);
	}
	lines.push("");
	if (state.problems.length === 0) {
		lines.push(`loop-state: complete — ${state.sections.length} sections; exit 0`);
	} else {
		lines.push(`loop-state: incomplete — ${state.problems.length} unavailable/truncated source(s); the sections above still printed, exit 2`);
		for (const problem of state.problems) lines.push(`incomplete: ${problem}`);
	}
	return `${lines.join("\n")}\n`;
}

export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? ((chunk) => process.stdout.write(chunk));
	const err = io.err ?? ((chunk) => process.stderr.write(chunk));
	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		if (parsed.help !== true) err(`loop-state: ${parsed.message}\n`);
		err(`${USAGE}\n`);
		return EXIT.INCOMPLETE;
	}
	const state = collectState(parsed.options, io.now ?? new Date());
	out(render(state));
	return state.problems.length === 0 ? EXIT.OK : EXIT.INCOMPLETE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main());
