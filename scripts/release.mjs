#!/usr/bin/env node
// Purpose: Deterministic release execution CLI (issue #729).
//
// Automates the mechanical release steps while keeping human-owned gates strictly manual:
//   - `preflight`   delegates to `scripts/release-preflight.mjs` (read-only)
//   - `cut`         validates fail-closed preconditions on clean synced `dev`, cuts `release/vX.Y.Z`,
//                   bumps `package.json`/`package-lock.json`/`README.md`/`CHANGELOG.md`, validates
//                   with `check-readme-test-count.mjs` and `check-changelog.mjs --branch main`,
//                   commits ONLY those 4 release files, pushes, and opens the release PR to `main`
//                   with generated `pr-evidence --base main` and `Fixes #N` only for genuinely
//                   still-open cycle issues. Stops strictly before PR merge.
//   - `post-merge`  idempotent and resumable: verifies `origin/main` is a true merge commit (2+
//                   parents, never squash), fast-forwards `dev` to `origin/main`, reopens an empty
//                   `## Unreleased` section on `dev` in its own commit, tags `vX.Y.Z` on `<merge>`
//                   (never the bump commit), scaffolds v3.0.0-structured release notes (or uses
//                   `--notes-file`), creates a GitHub DRAFT release (`--draft --target <merge>`),
//                   and prints `<merge>` and `<reopen>` SHAs without touching `HANDOFF.md`.
//   - `notes`       standalone v3.0.0 release-notes scaffolder from `CHANGELOG.md`.
//
// Non-goals enforced by construction: never auto-merges PRs, never creates non-draft or published
// GitHub releases, never force-pushes, never edits `.development/HANDOFF.md`, and never runs
// `pi update` or `/reload`.
//
// Exit: 0 ok · 1 precondition or execution failure · 2 usage error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	UNRELEASED_HEADING,
	checkChangelog,
	compareSemver,
	parseChangelogSkipMarkers,
	parseSections,
} from "./lib/changelog.mjs";
import { sameRevision } from "./lib/handoff-claims.mjs";
import { resolveReport } from "./lib/suite-report.mjs";
import {
	DEFAULT_COMMAND_TIMEOUT_MS,
	GH_COMMAND_TIMEOUT_MS,
	main as runPreflightMain,
	runPreflight,
} from "./release-preflight.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Default repository root derived from this script's location. */
export const DEFAULT_ROOT = resolve(HERE, "..");

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

/** The exact four files a release bump commit is permitted to stage and commit. */
export const RELEASE_FILES = Object.freeze([
	"package.json",
	"package-lock.json",
	"README.md",
	"CHANGELOG.md",
]);

export const USAGE = `usage: release.mjs preflight [--hotfix] [--json] [--no-network] [--root <dir>]
       release.mjs cut <X.Y.Z> [--hotfix] [--dry-run] [--audit-confirmed] [--no-network] [--report <path>] [--fixes <N>] [--root <dir>]
       release.mjs post-merge <X.Y.Z> [--notes-file <path>] [--dry-run] [--root <dir>]
       release.mjs notes <X.Y.Z> [--out <file>] [--root <dir>]

  Deterministic release execution CLI (issue #729).

  preflight          delegate to scripts/release-preflight.mjs (read-only)
  cut <X.Y.Z>        validate preconditions, cut release/vX.Y.Z, bump version/README/CHANGELOG,
                     commit only release files, push, and open release PR to main (stops before merge)
  post-merge <X.Y.Z> idempotent post-merge: verify merge commit on origin/main, fast-forward dev,
                     reopen ## Unreleased, tag vX.Y.Z on <merge>, create GitHub DRAFT release
  notes <X.Y.Z>      scaffold v3.0.0-structured release notes from CHANGELOG.md

  --hotfix           emergency patch mode (skips semantic release-audit requirement)
  --dry-run          validate preconditions and print planned actions without mutating repo or remotes
  --audit-confirmed  confirm semantic release-audit completed before live cut (non-hotfix)
  --no-network       offline preflight mode (loudly skips live GitHub checks)
  --json             emit structured JSON output (preflight)
  --report <path>    use an explicit validated vitest JSON report for test-count / pr-evidence
  --fixes <N>        include Fixes #N if issue #N is genuinely still OPEN (repeatable)
  --notes-file <p>   use custom release notes file for post-merge GitHub DRAFT release
  --out <file>       write scaffolded release notes to file instead of stdout
  --root <dir>       repository root (default: this checkout)

exit 0 ok · 1 precondition or execution failure · 2 usage error`;

export const CLI_SPEC = Object.freeze({
	name: "release.mjs",
	usage: USAGE,
	helpFlags: ["--help", "-h"],
	modes: [
		{
			name: "preflight",
			subcommand: "preflight",
			optional: ["--hotfix", "--json", "--no-network", "--root"],
			valueFlags: ["--root"],
			positional: { min: 0, max: 0 },
		},
		{
			name: "cut",
			subcommand: "cut",
			optional: ["--hotfix", "--dry-run", "--audit-confirmed", "--no-network", "--report", "--fixes", "--root"],
			valueFlags: ["--report", "--fixes", "--root"],
			positional: { min: 1, max: 1 },
		},
		{
			name: "post-merge",
			subcommand: "post-merge",
			optional: ["--notes-file", "--dry-run", "--root"],
			valueFlags: ["--notes-file", "--root"],
			positional: { min: 1, max: 1 },
		},
		{
			name: "notes",
			subcommand: "notes",
			optional: ["--out", "--root"],
			valueFlags: ["--out", "--root"],
			positional: { min: 1, max: 1 },
		},
	],
});

const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const README_VERSION_HEADER_RE = /(\*\*Version:\*\*\s*)(\d+\.\d+\.\d+)\b/;
const SKIP_COMMENT_RE = /<!--\s*changelog-skip\b[\s\S]*?-->/gi;
const INLINE_CODE_SPAN_RE = /(`+)(?:(?!\1).)*?\1/g;

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

function firstMeaningfulLine(stdout, stderr) {
	const combined = [stderr, stdout]
		.filter((part) => typeof part === "string" && part.trim().length > 0)
		.join("\n");
	for (const raw of combined.split("\n")) {
		const trimmed = raw.trim();
		if (trimmed.length > 0) return trimmed;
	}
	return "";
}

/** True iff `value` is a strict `X.Y.Z` semver string (no `v` prefix, no prerelease). */
export function isStrictSemver(value) {
	return typeof value === "string" && STRICT_SEMVER_RE.test(value.trim());
}

/** Format a Date as `YYYY-MM-DD` in UTC. */
export function formatUtcDate(date) {
	const d = date instanceof Date ? date : new Date(date);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** Default subprocess runner with optional stdin `input` and bounded timeout. */
export function defaultRunCommand(cmd, args, opts = {}) {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const res = spawnSync(cmd, args, {
		cwd: opts.cwd,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
		timeout: timeoutMs,
		...(opts.input === undefined ? {} : { input: opts.input }),
	});
	let error = null;
	if (res.error) {
		error =
			res.error.code === "ETIMEDOUT"
				? `command timed out after ${timeoutMs}ms`
				: res.error.message;
	}
	return {
		status: error ? null : res.status,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		error,
	};
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const SUBCOMMANDS = new Set(["preflight", "cut", "post-merge", "notes"]);
const MODE_SPEC_BY_SUBCOMMAND = new Map(CLI_SPEC.modes.map((m) => [m.subcommand, m]));

/**
 * Parse CLI arguments. Returns `{ ok: true, options }` or `{ ok: false, message, help? }`.
 */
export function parseArgs(argv) {
	if (!Array.isArray(argv) || argv.length === 0) {
		return { ok: false, message: "missing required subcommand (preflight | cut | post-merge | notes)" };
	}

	// Quick scan for top-level help before subcommand validation.
	if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
		return { ok: false, message: "", help: true };
	}

	// Locate subcommand (first non-flag positional, skipping known value flags).
	const allValueFlags = new Set(["--root", "--report", "--fixes", "--notes-file", "--out"]);
	let subcommand = null;
	let subIdx = -1;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			return { ok: false, message: "", help: true };
		}
		if (arg.startsWith("-")) {
			if (allValueFlags.has(arg)) i++;
			continue;
		}
		subcommand = arg;
		subIdx = i;
		break;
	}

	if (!subcommand) {
		return { ok: false, message: "missing required subcommand (preflight | cut | post-merge | notes)" };
	}
	if (!SUBCOMMANDS.has(subcommand)) {
		return {
			ok: false,
			message: `unknown subcommand: ${subcommand} (expected one of: preflight, cut, post-merge, notes)`,
		};
	}

	const spec = MODE_SPEC_BY_SUBCOMMAND.get(subcommand);
	const allowedFlags = new Set(spec.optional ?? []);
	const valueFlags = new Set(spec.valueFlags ?? []);

	const options = {
		subcommand,
		version: null,
		hotfix: false,
		dryRun: false,
		auditConfirmed: false,
		noNetwork: false,
		json: false,
		report: null,
		fixes: [],
		notesFile: null,
		outFile: null,
		root: DEFAULT_ROOT,
		rootExplicit: false,
	};

	const positionals = [];
	for (let i = 0; i < argv.length; i++) {
		if (i === subIdx) continue;
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			return { ok: false, message: "", help: true };
		}
		if (arg.startsWith("-")) {
			if (!allowedFlags.has(arg)) {
				return { ok: false, message: `unknown flag for ${subcommand}: ${arg}` };
			}
			if (valueFlags.has(arg)) {
				const next = argv[i + 1];
				if (next === undefined || next.trim() === "" || next.startsWith("--")) {
					return { ok: false, message: `${arg} requires a value` };
				}
				i++;
				if (arg === "--root") {
					options.root = resolve(next);
					options.rootExplicit = true;
				} else if (arg === "--report") {
					options.report = next;
				} else if (arg === "--notes-file") {
					options.notesFile = next;
				} else if (arg === "--out") {
					options.outFile = next;
				} else if (arg === "--fixes") {
					const raw = next.replace(/^#/, "").trim();
					if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
						return { ok: false, message: `--fixes requires a positive issue number (got ${next})` };
					}
					const issueNum = Number(raw);
					if (!options.fixes.includes(issueNum)) options.fixes.push(issueNum);
				}
				continue;
			}
			if (arg === "--hotfix") options.hotfix = true;
			else if (arg === "--dry-run") options.dryRun = true;
			else if (arg === "--audit-confirmed") options.auditConfirmed = true;
			else if (arg === "--no-network") options.noNetwork = true;
			else if (arg === "--json") options.json = true;
			continue;
		}
		positionals.push(arg);
	}

	const { min, max } = spec.positional;
	if (positionals.length < min) {
		return { ok: false, message: `${subcommand} requires a <X.Y.Z> version argument` };
	}
	if (positionals.length > max) {
		return { ok: false, message: `unexpected argument for ${subcommand}: ${positionals.slice(max).join(" ")}` };
	}
	if (positionals.length === 1) {
		const version = positionals[0].trim();
		if (!isStrictSemver(version)) {
			return {
				ok: false,
				message: `invalid version "${version}" — expected strict semver X.Y.Z (no "v" prefix)`,
			};
		}
		options.version = version;
	}

	return { ok: true, options };
}

// ---------------------------------------------------------------------------
// Pure file transformations (CHANGELOG, README, release notes)
// ---------------------------------------------------------------------------

/**
 * Strip `<!-- changelog-skip: ... -->` comments outside inline Markdown code spans on one line.
 * Returns `{ line, strippedCount }`.
 */
function stripSkipCommentsOutsideCode(line) {
	INLINE_CODE_SPAN_RE.lastIndex = 0;
	let out = "";
	let lastIdx = 0;
	let strippedCount = 0;
	let match;

	const stripChunk = (chunk) => {
		SKIP_COMMENT_RE.lastIndex = 0;
		return chunk.replace(SKIP_COMMENT_RE, () => {
			strippedCount += 1;
			return "";
		});
	};

	while ((match = INLINE_CODE_SPAN_RE.exec(line)) !== null) {
		out += stripChunk(line.slice(lastIdx, match.index));
		out += match[0];
		lastIdx = match.index + match[0].length;
	}
	out += stripChunk(line.slice(lastIdx));

	return { line: out, strippedCount };
}

/**
 * Promote `## Unreleased` → `## [X.Y.Z] - YYYY-MM-DD` (rename in-place, never insert) and strip
 * all `<!-- changelog-skip: ... -->` comments inside the promoted section.
 *
 * Fails closed (throws Error) if `## Unreleased` is missing, duplicated, not first, leaves any
 * skip marker behind, produces an empty release body, or fails `checkChangelog(..., { branch: "main" })`.
 */
export function promoteChangelog(text, version, dateStr) {
	if (!isStrictSemver(version)) {
		throw new Error(`invalid target version: ${version}`);
	}
	if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr ?? ""))) {
		throw new Error(`invalid release date "${dateStr}" — expected YYYY-MM-DD`);
	}

	const normalized = String(text).replace(/\r\n/g, "\n");
	const hadTrailingNewline = normalized.endsWith("\n");
	const lines = normalized.split("\n");
	const sections = parseSections(normalized);

	const unreleasedSections = sections.filter((s) => s.headingLine.trim() === UNRELEASED_HEADING);
	if (unreleasedSections.length === 0) {
		throw new Error('CHANGELOG.md is missing a leading "## Unreleased" section to promote');
	}
	if (unreleasedSections.length > 1) {
		throw new Error('CHANGELOG.md contains duplicate "## Unreleased" sections');
	}
	if (sections[0] !== unreleasedSections[0]) {
		throw new Error('"## Unreleased" must be the first section in CHANGELOG.md');
	}

	const startIdx = unreleasedSections[0].startLine - 1;
	const endIdx = sections.length > 1 ? sections[1].startLine - 1 : lines.length;

	const promotedHeading = `## [${version}] - ${dateStr}`;
	let strippedSkipCount = 0;
	const promotedBody = [];

	for (let i = startIdx + 1; i < endIdx; i++) {
		const rawLine = lines[i];
		const { line: cleaned, strippedCount } = stripSkipCommentsOutsideCode(rawLine);
		if (strippedCount > 0) {
			strippedSkipCount += strippedCount;
			if (cleaned.trim() === "") {
				// Entire line was a skip comment — drop it instead of leaving a blank gap.
				continue;
			}
			promotedBody.push(cleaned.trimEnd());
		} else {
			promotedBody.push(rawLine);
		}
	}

	// Normalize blank lines inside promoted section: collapse >1 consecutive blank lines,
	// ensure one leading blank line and one trailing blank line before the next section.
	const collapsedBody = [];
	for (const line of promotedBody) {
		const isBlank = line.trim() === "";
		if (isBlank && (collapsedBody.length === 0 || collapsedBody[collapsedBody.length - 1] === "")) {
			continue;
		}
		collapsedBody.push(line);
	}
	while (collapsedBody.length > 0 && collapsedBody[collapsedBody.length - 1].trim() === "") {
		collapsedBody.pop();
	}

	if (collapsedBody.length === 0) {
		throw new Error(
			`promoting "## Unreleased" to "${promotedHeading}" would leave an empty release body (after stripping ${strippedSkipCount} changelog-skip comment(s))`,
		);
	}

	const nextLines = [
		...lines.slice(0, startIdx),
		promotedHeading,
		"",
		...collapsedBody,
		...(endIdx < lines.length ? [""] : []),
		...lines.slice(endIdx),
	];

	let promoted = nextLines.join("\n");
	if (hadTrailingNewline && !promoted.endsWith("\n")) promoted += "\n";

	// Fail-closed post-checks: no remaining skip markers, and clean against main branch policy.
	const remainingSkips = parseChangelogSkipMarkers(promoted);
	if (remainingSkips.length > 0) {
		throw new Error(
			`promoted CHANGELOG.md still contains ${remainingSkips.length} changelog-skip marker(s) (first at line ${remainingSkips[0].line})`,
		);
	}
	const validation = checkChangelog(promoted, { version, branch: "main" });
	if (validation.problems.length > 0) {
		throw new Error(
			`promoted CHANGELOG.md failed main-branch validation: ${validation.problems.map((p) => `[${p.code}] ${p.message}`).join("; ")}`,
		);
	}

	return { text: promoted, strippedSkipCount, heading: promotedHeading };
}

/**
 * Idempotently re-open an empty `## Unreleased` section at the top of `CHANGELOG.md` on `dev`.
 * Returns `{ changed: false, text }` if `## Unreleased` is already the first section.
 */
export function reopenUnreleasedChangelog(text) {
	const normalized = String(text).replace(/\r\n/g, "\n");
	const hadTrailingNewline = normalized.endsWith("\n");
	const sections = parseSections(normalized);
	if (sections.length === 0) {
		throw new Error("CHANGELOG.md has no release sections");
	}
	if (sections[0].headingLine.trim() === UNRELEASED_HEADING) {
		return { changed: false, text: normalized };
	}
	const stray = sections.find((s) => s.headingLine.trim() === UNRELEASED_HEADING);
	if (stray) {
		throw new Error(`CHANGELOG.md has misplaced "${UNRELEASED_HEADING}" at line ${stray.startLine}`);
	}

	const lines = normalized.split("\n");
	const firstIdx = sections[0].startLine - 1;
	const preamble = lines.slice(0, firstIdx);
	while (preamble.length > 0 && preamble[preamble.length - 1].trim() === "") {
		preamble.pop();
	}

	const updatedLines = [
		...preamble,
		...(preamble.length > 0 ? [""] : []),
		UNRELEASED_HEADING,
		"",
		...lines.slice(firstIdx),
	];
	let updated = updatedLines.join("\n");
	if (hadTrailingNewline && !updated.endsWith("\n")) updated += "\n";

	return { changed: true, text: updated };
}

/**
 * Update `README.md`'s current-state `**Version:** <old>` header to `<new>`.
 * Fails closed if the header is absent or does not match `oldVersion`.
 */
export function updateReadmeVersion(readmeText, oldVersion, newVersion) {
	const text = String(readmeText);
	const match = README_VERSION_HEADER_RE.exec(text);
	if (!match) {
		throw new Error('README.md is missing a "**Version:** X.Y.Z" current-state header');
	}
	if (match[2] !== oldVersion) {
		throw new Error(`README.md header **Version:** ${match[2]} does not match current package.json version ${oldVersion}`);
	}
	const updated =
		text.slice(0, match.index) +
		`${match[1]}${newVersion}` +
		text.slice(match.index + match[0].length);
	return { text: updated, from: oldVersion, to: newVersion };
}

/**
 * Extract top-level Markdown bullet items from a section's body lines.
 */
function extractTopLevelBullets(bodyLines) {
	const bullets = [];
	let current = null;
	for (const raw of bodyLines) {
		if (/^-\s+/.test(raw)) {
			if (current !== null) bullets.push(current.trim());
			current = raw.replace(/^-\s+/, "").trim();
		} else if (current !== null) {
			if (raw.trim() === "") {
				bullets.push(current.trim());
				current = null;
			} else {
				current += ` ${raw.trim()}`;
			}
		}
	}
	if (current !== null) bullets.push(current.trim());
	return bullets.filter(Boolean);
}

/**
 * Distill a verbose CHANGELOG bullet into a concise release-note draft item (bold lead + first
 * sentence) so draft release notes never paste raw multi-paragraph CHANGELOG prose verbatim.
 */
function summarizeChangelogBullet(bullet) {
	const cleaned = stripSkipCommentsOutsideCode(bullet).line.replace(/\s+/g, " ").trim();
	const boldLead = /^\*\*([^*]+?)\*\*\s*(.*)$/.exec(cleaned);
	if (!boldLead) {
		return truncateToFirstSentence(cleaned);
	}
	const rawLead = boldLead[1].replace(/[.:]+\s*$/, "").trim();
	const rest = boldLead[2].replace(/^:\s*/, "").trim();
	if (!rest) return `**${rawLead}.**`;
	const firstSentence = truncateToFirstSentence(rest);
	return `**${rawLead}.** ${firstSentence}`;
}

function truncateToFirstSentence(text) {
	// Split on sentence-ending period followed by whitespace + uppercase/backtick, ignoring abbreviations/decimals.
	const match = /^(.+?[.!?])(?=\s+[A-Z`"(]|$)/.exec(text);
	const candidate = match ? match[1].trim() : text.trim();
	return candidate.endsWith(".") || candidate.endsWith("!") || candidate.endsWith("?")
		? candidate
		: `${candidate}.`;
}

function classifyBullet(bullet) {
	const lower = bullet.toLowerCase();
	// Check lead phrase first for strong classification signals.
	const leadMatch = /^\*\*([^*]+?)\*\*/.exec(bullet);
	const lead = (leadMatch ? leadMatch[1] : bullet).toLowerCase();

	if (
		/\b(hotfix|fix(?:es|ed)?|bug|broken|crash(?:es|ed)?|flak(?:y|e)|race|removed unsupported|closes under|stays out of|persist(?:s)?\s+`?dryrun`?|esrch|phantom|vanished)\b/.test(
			lead,
		)
	) {
		return "fixed";
	}
	if (
		/\b(compatibility|sdk parity|migrat(?:ed|ion)|restructur(?:ed|ing)|retir(?:ed|ing)|archiv(?:ed|ing)|harden(?:ed|ing)|base-aware|align(?:ed|ing)|simplif(?:ied|y)|allowlist(?:ed)?|removed|moved|renamed|dependabot|updated?)\b/.test(
			lead,
		)
	) {
		return "changed";
	}
	if (
		/\b(add(?:s|ed|ing)?|new|introduc(?:es|ed)|standalone|composed|harness|durable|typed|declarative|managed|tier [12]|dry-run|sandbox|worktree|guard|cli|template|skill)\b/.test(
			lead,
		)
	) {
		return "added";
	}
	if (/\b(fix(?:es|ed)?|hotfix|regression|bug)\b/.test(lower)) return "fixed";
	if (/\b(compatibility|breaking|changed|migrated|updated)\b/.test(lower)) return "changed";
	return "added";
}

/**
 * Scaffold v3.0.0-structured GitHub release notes from a promoted `## [X.Y.Z]` section in
 * `CHANGELOG.md`. Always emits `## vX.Y.Z — <title>`, intro placeholder, `### Added`,
 * `### Changed`, `### Fixed`, and `### Upgrading`.
 */
export function scaffoldReleaseNotes(changelogText, version, { title } = {}) {
	if (!isStrictSemver(version)) {
		throw new Error(`invalid version "${version}" — expected strict semver X.Y.Z`);
	}
	const sections = parseSections(String(changelogText).replace(/\r\n/g, "\n"));
	const target = sections.find((s) => s.version === version);
	if (!target) {
		throw new Error(`CHANGELOG.md has no "## [${version}]" section to scaffold release notes from`);
	}

	const bullets = extractTopLevelBullets(target.bodyLines);
	const buckets = { added: [], changed: [], fixed: [] };
	let hasCompatNote = false;

	for (const bullet of bullets) {
		if (/compatibility/i.test(bullet)) hasCompatNote = true;
		const bucket = classifyBullet(bullet);
		buckets[bucket].push(summarizeChangelogBullet(bullet));
	}

	const releaseTitle = title?.trim() || "<short release title>";
	const formatBucket = (items) =>
		items.length > 0
			? items.map((item) => `- ${item}`).join("\n")
			: "- <!-- None — remove section if not applicable before publishing -->";

	const upgradeNote = hasCompatNote
		? "`pi update --extensions`. Review the compatibility notes above before upgrading."
		: "`pi update --extensions`. No migration is required for existing callers.";

	return [
		`## v${version} — ${releaseTitle}`,
		"",
		`<!-- Replace with 1–2 sentences framing the v${version} theme and notable follow-ups (do not paste raw CHANGELOG.md prose). -->`,
		"",
		"### Added",
		"",
		formatBucket(buckets.added),
		"",
		"### Changed",
		"",
		formatBucket(buckets.changed),
		"",
		"### Fixed",
		"",
		formatBucket(buckets.fixed),
		"",
		"### Upgrading",
		"",
		upgradeNote,
		"",
	].join("\n");
}

// ---------------------------------------------------------------------------
// Git / GitHub helpers (all routed through `io.runCommand`)
// ---------------------------------------------------------------------------

function makeIo(io = {}) {
	return {
		out: io.out ?? console.log,
		err: io.err ?? console.error,
		runCommand: io.runCommand ?? defaultRunCommand,
		readFile: io.readFile ?? ((p) => readFileSync(p, "utf8")),
		writeFile:
			io.writeFile ??
			((p, content) => {
				mkdirSync(dirname(p), { recursive: true });
				writeFileSync(p, content, "utf8");
			}),
		exists: io.exists ?? existsSync,
		now: io.now ?? (() => new Date()),
		runPreflight: io.runPreflight ?? runPreflight,
		runPreflightMain: io.runPreflightMain ?? runPreflightMain,
		resolveSuiteReport: io.resolveSuiteReport ?? resolveReport,
	};
}

function runGit(io, root, args, opts = {}) {
	return io.runCommand("git", ["-C", root, ...args], { cwd: root, ...opts });
}

function requireCommand(res, label) {
	if (res.error) {
		throw new Error(`${label} failed: ${res.error}`);
	}
	if (res.status !== 0) {
		const msg = firstMeaningfulLine(res.stdout, res.stderr) || `exit ${res.status}`;
		throw new Error(`${label} failed (${msg})`);
	}
	return res.stdout;
}

function parseParentsOutput(raw) {
	const tokens = String(raw ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (tokens.length === 0) return { sha: null, parents: [] };
	return { sha: tokens[0], parents: tokens.slice(1) };
}

function isReleaseNotFound(res) {
	const text = `${res.stderr ?? ""}\n${res.stdout ?? ""}`.toLowerCase();
	return (
		text.includes("release not found") ||
		text.includes("not found") ||
		text.includes("http 404") ||
		text.includes("could not find")
	);
}

/**
 * Filter candidate issue numbers to ONLY those genuinely still `OPEN` on GitHub.
 */
function resolveOpenCycleIssues({ issueNumbers, root, noNetwork, runCommand }) {
	const unique = [...new Set(issueNumbers)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
	if (unique.length === 0) return { openIssues: [], closedIssues: [] };
	if (noNetwork) {
		throw new Error(
			`cannot verify open state of --fixes issue(s) (${unique.map((n) => `#${n}`).join(", ")}) with --no-network`,
		);
	}

	const openIssues = [];
	const closedIssues = [];
	for (const issueNum of unique) {
		const res = runCommand(
			"gh",
			["issue", "view", String(issueNum), "--json", "number,state"],
			{ cwd: root, timeoutMs: GH_COMMAND_TIMEOUT_MS },
		);
		const raw = requireCommand(res, `gh issue view #${issueNum}`);
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new Error(`invalid JSON from gh issue view #${issueNum}: ${describeError(error)}`);
		}
		if (parsed?.state === "OPEN") {
			openIssues.push(issueNum);
		} else if (parsed?.state === "CLOSED") {
			closedIssues.push(issueNum);
		} else {
			throw new Error(`unexpected state "${String(parsed?.state)}" for issue #${issueNum}`);
		}
	}
	return { openIssues, closedIssues };
}

/** Build the release PR body targeting `main` with generated `pr-evidence` and open-only `Fixes #N`. */
export function buildReleasePrBody({ version, hotfix, prEvidenceBlock, openIssues }) {
	const modeNote = hotfix ? " (hotfix)" : "";
	const lines = [
		"## Summary",
		"",
		`Release \`v${version}\`${modeNote}: bumps \`package.json\`, \`package-lock.json\`, \`README.md\`, and promotes \`CHANGELOG.md\` \`## Unreleased\` → \`## [${version}]\`.`,
		"",
		"## Evidence",
		"",
		prEvidenceBlock.trim(),
		"",
		"## Merge Danger",
		"",
		"- **Door:** One-way once tagged and published to npm; reversible before merge by closing this PR.",
		"- **Blast radius:** Release branch (`release/v" + version + "` → `main`); four shipping/version files only.",
		"- **Ramifications:** Must merge to `main` via a **true merge commit** (never squash) so `post-merge` tags `<merge>` and fast-forwards `dev` cleanly.",
		"",
		"## Issue linkage",
		"",
	];

	if (openIssues.length > 0) {
		for (const num of openIssues) {
			lines.push(`Fixes #${num}`);
		}
	} else {
		lines.push("None — all cycle issues were closed on `dev` merge.");
	}
	lines.push("");
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Subcommand: preflight
// ---------------------------------------------------------------------------

export function runPreflightSubcommand(options, rawIo = {}) {
	const io = makeIo(rawIo);
	const forwarded = [];
	if (options.hotfix) forwarded.push("--hotfix");
	if (options.json) forwarded.push("--json");
	if (options.noNetwork) forwarded.push("--no-network");
	if (options.rootExplicit) forwarded.push("--root", options.root);
	return io.runPreflightMain(forwarded, rawIo);
}

// ---------------------------------------------------------------------------
// Subcommand: notes
// ---------------------------------------------------------------------------

export function runNotesSubcommand(options, rawIo = {}) {
	const io = makeIo(rawIo);
	const changelogPath = join(options.root, "CHANGELOG.md");
	let changelogText;
	try {
		changelogText = io.readFile(changelogPath);
	} catch (error) {
		io.err(`release notes: cannot read ${changelogPath}: ${describeError(error)}`);
		return EXIT.FAILED;
	}

	let notes;
	try {
		notes = scaffoldReleaseNotes(changelogText, options.version);
	} catch (error) {
		io.err(`release notes: ${describeError(error)}`);
		return EXIT.FAILED;
	}

	if (options.outFile) {
		const targetPath = resolve(options.root, options.outFile);
		try {
			io.writeFile(targetPath, notes);
		} catch (error) {
			io.err(`release notes: cannot write ${targetPath}: ${describeError(error)}`);
			return EXIT.FAILED;
		}
		io.out(`release notes: wrote v${options.version} draft scaffold to ${targetPath}`);
		return EXIT.OK;
	}

	io.out(notes);
	return EXIT.OK;
}

// ---------------------------------------------------------------------------
// Subcommand: cut
// ---------------------------------------------------------------------------

function resolveOrCaptureSuiteReport({ io, root, explicitReport, expectHead }) {
	if (explicitReport) {
		const absReport = resolve(root, explicitReport);
		if (!io.exists(absReport)) {
			throw new Error(`explicit --report path does not exist: ${absReport}`);
		}
		return absReport;
	}
	try {
		const found = io.resolveSuiteReport({ expectHead });
		if (found?.path) return found.path;
	} catch {
		// Fall through to fresh capture on the clean tree.
	}
	const captureRes = io.runCommand(
		process.execPath,
		[join(root, "scripts", "suite-report.mjs"), "--capture"],
		{ cwd: root },
	);
	requireCommand(captureRes, "node scripts/suite-report.mjs --capture");
	const captured = io.resolveSuiteReport({ expectHead });
	if (!captured?.path) {
		throw new Error(`suite report captured at ${expectHead} could not be resolved`);
	}
	return captured.path;
}

export function runCutSubcommand(options, rawIo = {}) {
	const io = makeIo(rawIo);
	const { root, version, hotfix, dryRun, auditConfirmed, noNetwork, report: explicitReport, fixes } = options;
	const releaseBranch = `release/v${version}`;
	const dateStr = formatUtcDate(io.now());

	// ── Fail-closed preconditions (zero mutation before all checks pass) ──
	const failures = [];

	// 1. Current branch must be `dev`.
	const branchRes = runGit(io, root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const currentBranch = !branchRes.error && branchRes.status === 0 ? branchRes.stdout.trim() : null;
	if (!currentBranch) {
		failures.push(
			`cannot determine current git branch: ${branchRes.error ?? (firstMeaningfulLine(branchRes.stdout, branchRes.stderr) || `exit ${branchRes.status}`)}`,
		);
	} else if (currentBranch !== "dev") {
		failures.push(`current branch is "${currentBranch}" — must be on "dev" before cutting ${releaseBranch}`);
	}

	// 2. Working tree must be clean.
	const statusRes = runGit(io, root, ["status", "--porcelain"]);
	if (statusRes.error || statusRes.status !== 0) {
		failures.push(
			`cannot read git status: ${statusRes.error ?? (firstMeaningfulLine(statusRes.stdout, statusRes.stderr) || `exit ${statusRes.status}`)}`,
		);
	} else if (statusRes.stdout.trim() !== "") {
		failures.push("working tree is dirty — commit or stash changes on dev before cutting a release");
	}

	// 3. `dev` must be synced with `origin/dev` (fetch first on live cut unless offline).
	if (!dryRun && !noNetwork && currentBranch === "dev") {
		const fetchRes = runGit(io, root, ["fetch", "origin", "dev"]);
		if (fetchRes.error || fetchRes.status !== 0) {
			failures.push(
				`git fetch origin dev failed: ${fetchRes.error ?? (firstMeaningfulLine(fetchRes.stdout, fetchRes.stderr) || `exit ${fetchRes.status}`)}`,
			);
		}
	}
	const headRes = runGit(io, root, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const originDevRes = runGit(io, root, ["rev-parse", "--verify", "origin/dev^{commit}"]);
	const devHead = !headRes.error && headRes.status === 0 ? headRes.stdout.trim() : null;
	const originDevHead = !originDevRes.error && originDevRes.status === 0 ? originDevRes.stdout.trim() : null;
	if (!devHead) {
		failures.push("cannot resolve local HEAD commit SHA");
	} else if (!originDevHead) {
		failures.push("cannot resolve origin/dev commit SHA — run git fetch origin dev first");
	} else if (devHead !== originDevHead) {
		failures.push(`local dev (${devHead.slice(0, 7)}) is not synced with origin/dev (${originDevHead.slice(0, 7)})`);
	}

	// 4. Target semver must be strictly greater than current package.json version.
	let currentVersion = null;
	try {
		const pkg = JSON.parse(io.readFile(join(root, "package.json")));
		currentVersion = typeof pkg?.version === "string" ? pkg.version.trim() : "";
		if (!isStrictSemver(currentVersion)) {
			failures.push(`package.json version "${currentVersion}" is not strict semver X.Y.Z`);
		} else if (compareSemver(version, currentVersion) <= 0) {
			failures.push(`target version ${version} must be strictly greater than current package.json version ${currentVersion}`);
		}
	} catch (error) {
		failures.push(`cannot parse package.json: ${describeError(error)}`);
	}

	// 5. Release branch must not already exist locally or on origin.
	const localRelRes = runGit(io, root, ["rev-parse", "--verify", "--quiet", `refs/heads/${releaseBranch}`]);
	if (!localRelRes.error && localRelRes.status === 0) {
		failures.push(`local branch ${releaseBranch} already exists`);
	}
	const remoteRelRes = runGit(io, root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${releaseBranch}`]);
	if (!remoteRelRes.error && remoteRelRes.status === 0) {
		failures.push(`remote branch origin/${releaseBranch} already exists`);
	}

	// 6. CHANGELOG.md must promote cleanly (## Unreleased rename + skip-comment stripping, non-empty).
	let promotedChangelog = null;
	try {
		const changelogText = io.readFile(join(root, "CHANGELOG.md"));
		promotedChangelog = promoteChangelog(changelogText, version, dateStr);
	} catch (error) {
		failures.push(`CHANGELOG promotion check failed: ${describeError(error)}`);
	}

	// 7. README.md must carry the outgoing current-state version header.
	let updatedReadme = null;
	if (currentVersion && isStrictSemver(currentVersion)) {
		try {
			const readmeText = io.readFile(join(root, "README.md"));
			updatedReadme = updateReadmeVersion(readmeText, currentVersion, version);
		} catch (error) {
			failures.push(`README version check failed: ${describeError(error)}`);
		}
	}

	// 8. Semantic release-audit confirmation required for live non-hotfix cuts.
	if (!dryRun && !hotfix && !auditConfirmed) {
		failures.push(
			"semantic release-audit not confirmed — dispatch .pi/brl-subagent/templates/release-audit.md first, then re-run with --audit-confirmed (or --hotfix for emergency patches)",
		);
	}

	// 9. Explicit --report must exist if supplied.
	if (explicitReport && !io.exists(resolve(root, explicitReport))) {
		failures.push(`explicit --report file not found: ${resolve(root, explicitReport)}`);
	}

	if (failures.length > 0) {
		io.err(`release cut: preconditions failed (${failures.length}) — zero changes made:`);
		for (const f of failures) io.err(`  - ${f}`);
		return EXIT.FAILED;
	}

	// 10. Preflight must be green (still before any mutation!).
	const preflight = io.runPreflight({ root, hotfix, noNetwork }, rawIo);
	if (!preflight.ok) {
		const failedChecks = (preflight.checks ?? []).filter((c) => c.status === "fail");
		io.err(`release cut: release-preflight failed (${failedChecks.length} failing check(s)) — zero changes made:`);
		for (const check of failedChecks) {
			const detailLines = String(check.detail ?? "").split("\n");
			io.err(`  [FAIL] ${check.id}: ${detailLines[0] ?? ""}`);
			for (const extra of detailLines.slice(1)) {
				io.err(`         ${extra}`);
			}
		}
		return EXIT.FAILED;
	}

	// Verify any explicit --fixes issues are genuinely still OPEN.
	let openIssues = [];
	let closedIgnored = [];
	try {
		const resolved = resolveOpenCycleIssues({
			issueNumbers: fixes,
			root,
			noNetwork,
			runCommand: io.runCommand,
		});
		openIssues = resolved.openIssues;
		closedIgnored = resolved.closedIssues;
	} catch (error) {
		io.err(`release cut: ${describeError(error)}`);
		return EXIT.FAILED;
	}

	if (dryRun) {
		io.out(`release cut [dry-run]: preconditions PASSED for v${version} (from ${currentVersion} at dev ${devHead.slice(0, 7)})`);
		if (!hotfix && !auditConfirmed) {
			io.out("  [NOTE] live cut requires --audit-confirmed after dispatching release-audit (or --hotfix for emergency patches)");
		}
		if (closedIgnored.length > 0) {
			io.out(`  [NOTE] ignoring already-CLOSED issue(s) for Fixes: ${closedIgnored.map((n) => `#${n}`).join(", ")}`);
		}
		io.out(`  1. git checkout -b ${releaseBranch} dev`);
		io.out(`  2. npm version ${version} --no-git-tag-version`);
		io.out(`  3. README.md **Version:** ${currentVersion} -> ${version} + check-readme-test-count.mjs <report> --bump && --strict`);
		io.out(
			`  4. CHANGELOG.md rename "## Unreleased" -> "${promotedChangelog.heading}" (strip ${promotedChangelog.strippedSkipCount} changelog-skip comment(s))`,
		);
		io.out("  5. node scripts/check-changelog.mjs --branch main");
		io.out(`  6. git commit -m "chore: bump version to ${version}" (${RELEASE_FILES.join(", ")})`);
		io.out(`  7. git push -u origin ${releaseBranch}`);
		io.out(
			`  8. gh pr create --base main --head ${releaseBranch} --title "chore: release v${version}" (with pr-evidence --base main; open Fixes: ${openIssues.length > 0 ? openIssues.map((n) => `#${n}`).join(", ") : "none"})`,
		);
		io.out("  9. STOP strictly before PR merge.");
		return EXIT.OK;
	}

	// ── Execute release cut mutations ──
	try {
		// Resolve or capture a valid suite report while the tree is still clean at devHead.
		const preBumpReport = resolveOrCaptureSuiteReport({
			io,
			root,
			explicitReport,
			expectHead: devHead,
		});

		// 1. Cut release/vX.Y.Z from dev.
		requireCommand(runGit(io, root, ["checkout", "-b", releaseBranch, "dev"]), `git checkout -b ${releaseBranch} dev`);

		// 2. Bump package.json & package-lock.json.
		requireCommand(
			io.runCommand("npm", ["version", version, "--no-git-tag-version"], { cwd: root }),
			`npm version ${version} --no-git-tag-version`,
		);

		// 3. Update README.md version header + bump/verify README test count.
		io.writeFile(join(root, "README.md"), updatedReadme.text);
		requireCommand(
			io.runCommand(
				process.execPath,
				[join(root, "scripts", "check-readme-test-count.mjs"), preBumpReport, "--bump"],
				{ cwd: root },
			),
			"node scripts/check-readme-test-count.mjs --bump",
		);
		requireCommand(
			io.runCommand(
				process.execPath,
				[join(root, "scripts", "check-readme-test-count.mjs"), preBumpReport, "--strict"],
				{ cwd: root },
			),
			"node scripts/check-readme-test-count.mjs --strict",
		);

		// 4. Promote CHANGELOG.md (rename ## Unreleased, strip skip comments).
		io.writeFile(join(root, "CHANGELOG.md"), promotedChangelog.text);

		// 5. Run check-changelog.mjs --branch main.
		requireCommand(
			io.runCommand(
				process.execPath,
				[join(root, "scripts", "check-changelog.mjs"), "--branch", "main"],
				{ cwd: root },
			),
			"node scripts/check-changelog.mjs --branch main",
		);

		// 6. Stage and commit ONLY the four release files.
		requireCommand(runGit(io, root, ["add", "--", ...RELEASE_FILES]), "git add release files");
		const stagedRaw = requireCommand(runGit(io, root, ["diff", "--cached", "--name-only"]), "git diff --cached --name-only");
		const stagedFiles = stagedRaw
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const allowedSet = new Set(RELEASE_FILES);
		const unexpected = stagedFiles.filter((f) => !allowedSet.has(f));
		if (unexpected.length > 0) {
			throw new Error(`refusing to commit unexpected staged file(s): ${unexpected.join(", ")}`);
		}
		requireCommand(
			runGit(io, root, ["commit", "-m", `chore: bump version to ${version}`]),
			`git commit chore: bump version to ${version}`,
		);
		const bumpHead = requireCommand(runGit(io, root, ["rev-parse", "HEAD"]), "git rev-parse HEAD").trim();

		// Capture suite report at bumpHead (unless explicit --report) so pr-evidence --base main matches HEAD.
		const evidenceArgs = [join(root, "scripts", "pr-evidence.mjs"), "--emit", "--base", "main"];
		if (explicitReport) {
			evidenceArgs.push("--report", resolve(root, explicitReport));
		} else {
			requireCommand(
				io.runCommand(process.execPath, [join(root, "scripts", "suite-report.mjs"), "--capture"], { cwd: root }),
				"node scripts/suite-report.mjs --capture",
			);
		}
		const prEvidenceBlock = requireCommand(
			io.runCommand(process.execPath, evidenceArgs, { cwd: root }),
			"node scripts/pr-evidence.mjs --emit --base main",
		);

		// Push release branch (never force-push).
		requireCommand(runGit(io, root, ["push", "-u", "origin", releaseBranch]), `git push -u origin ${releaseBranch}`);

		// Open GitHub release PR targeting main.
		const prBody = buildReleasePrBody({
			version,
			hotfix,
			prEvidenceBlock,
			openIssues,
		});
		const prUrl = requireCommand(
			io.runCommand(
				"gh",
				[
					"pr",
					"create",
					"--base",
					"main",
					"--head",
					releaseBranch,
					"--title",
					`chore: release v${version}`,
					"--body-file",
					"-",
				],
				{ cwd: root, input: prBody, timeoutMs: GH_COMMAND_TIMEOUT_MS },
			),
			`gh pr create (${releaseBranch} -> main)`,
		).trim();

		io.out(`release cut: OK — v${version}`);
		io.out(`  branch: ${releaseBranch}`);
		io.out(`  bump commit: ${bumpHead}`);
		io.out(`  release PR: ${prUrl}`);
		io.out("  next: write C3 review record, run merge-guard.sh, then let maintainer merge via merge commit (never squash).");
		return EXIT.OK;
	} catch (error) {
		io.err(`release cut: failed: ${describeError(error)}`);
		return EXIT.FAILED;
	}
}

// ---------------------------------------------------------------------------
// Subcommand: post-merge (idempotent and resumable)
// ---------------------------------------------------------------------------

export function runPostMergeSubcommand(options, rawIo = {}) {
	const io = makeIo(rawIo);
	const { root, version, notesFile, dryRun } = options;
	const tagName = `v${version}`;

	// ── Preconditions ──
	const failures = [];
	const branchRes = runGit(io, root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const currentBranch = !branchRes.error && branchRes.status === 0 ? branchRes.stdout.trim() : null;
	if (currentBranch !== "dev") {
		failures.push(`current branch is "${currentBranch ?? "<unknown>"}" — must be on "dev" to run post-merge`);
	}

	const statusRes = runGit(io, root, ["status", "--porcelain"]);
	if (statusRes.error || statusRes.status !== 0) {
		failures.push("cannot read git status");
	} else if (statusRes.stdout.trim() !== "") {
		failures.push("working tree is dirty — post-merge requires a clean dev checkout");
	}

	let customNotes = null;
	if (notesFile) {
		const resolvedNotes = resolve(root, notesFile);
		try {
			customNotes = io.readFile(resolvedNotes);
		} catch (error) {
			failures.push(`cannot read --notes-file (${resolvedNotes}): ${describeError(error)}`);
		}
	}

	if (failures.length > 0) {
		io.err(`release post-merge: preconditions failed (${failures.length}):`);
		for (const f of failures) io.err(`  - ${f}`);
		return EXIT.FAILED;
	}

	try {
		if (!dryRun) {
			requireCommand(runGit(io, root, ["fetch", "origin", "main", "dev", "--tags"]), "git fetch origin main dev --tags");
		}

		// 1. Verify origin/main is a true merge commit (2+ parents, never squash) for vX.Y.Z.
		const parentsRaw = requireCommand(
			runGit(io, root, ["rev-list", "--parents", "-n", "1", "origin/main"]),
			"git rev-list --parents -n 1 origin/main",
		);
		const { sha: mergeSha, parents } = parseParentsOutput(parentsRaw);
		if (!mergeSha) {
			throw new Error("cannot resolve origin/main commit SHA");
		}
		if (parents.length < 2) {
			throw new Error(
				`refusing non-merge commit ${mergeSha} on origin/main (${parents.length} parent(s)) — release PR must merge with a true merge commit (2+ parents, never squash)`,
			);
		}

		// Confirm origin/main carries package.json version === X.Y.Z and promoted CHANGELOG.md.
		const mainPkgRaw = requireCommand(runGit(io, root, ["show", `${mergeSha}:package.json`]), `git show ${mergeSha}:package.json`);
		let mainPkg;
		try {
			mainPkg = JSON.parse(mainPkgRaw);
		} catch (error) {
			throw new Error(`cannot parse ${mergeSha}:package.json: ${describeError(error)}`);
		}
		if (mainPkg?.version !== version) {
			throw new Error(
				`origin/main (${mergeSha.slice(0, 7)}) has package.json version "${String(mainPkg?.version)}", expected "${version}"`,
			);
		}
		const mainChangelog = requireCommand(
			runGit(io, root, ["show", `${mergeSha}:CHANGELOG.md`]),
			`git show ${mergeSha}:CHANGELOG.md`,
		);
		const mainChangelogCheck = checkChangelog(mainChangelog, { version, branch: "main" });
		if (mainChangelogCheck.problems.length > 0) {
			throw new Error(
				`origin/main (${mergeSha.slice(0, 7)}) CHANGELOG.md is invalid for v${version}: ${mainChangelogCheck.problems.map((p) => p.code).join(", ")}`,
			);
		}

		// 2. Determine dev fast-forward state (idempotent!).
		let devHead = requireCommand(runGit(io, root, ["rev-parse", "HEAD"]), "git rev-parse HEAD").trim();
		const mergeIsAncestorOfDev =
			runGit(io, root, ["merge-base", "--is-ancestor", mergeSha, "HEAD"]).status === 0;
		const devIsAncestorOfMerge =
			runGit(io, root, ["merge-base", "--is-ancestor", "HEAD", mergeSha]).status === 0;

		let ffAction = "noop";
		if (mergeIsAncestorOfDev) {
			ffAction = "noop";
		} else if (devIsAncestorOfMerge) {
			ffAction = "fast-forward";
		} else {
			throw new Error(
				`dev (${devHead.slice(0, 7)}) has diverged from origin/main (${mergeSha.slice(0, 7)}) — cannot fast-forward`,
			);
		}

		// 3. Determine CHANGELOG reopen state (based on post-ff tree).
		const effectiveChangelog = ffAction === "fast-forward" ? mainChangelog : io.readFile(join(root, "CHANGELOG.md"));
		const reopenPlan = reopenUnreleasedChangelog(effectiveChangelog);

		// 4. Inspect local and remote tag state (idempotent if on <merge>, fail closed if elsewhere!).
		const localTagRes = runGit(io, root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tagName}^{commit}`]);
		let localTagAction = "create";
		if (!localTagRes.error && localTagRes.status === 0) {
			const existingTagSha = localTagRes.stdout.trim();
			if (existingTagSha !== mergeSha) {
				throw new Error(
					`local tag ${tagName} already points to ${existingTagSha}, expected merge commit ${mergeSha}`,
				);
			}
			localTagAction = "noop";
		}

		const remoteTagRes = runGit(io, root, ["ls-remote", "--tags", "origin", `refs/tags/${tagName}`, `refs/tags/${tagName}^{}`]);
		let remoteTagAction = "push";
		if (!remoteTagRes.error && remoteTagRes.status === 0 && remoteTagRes.stdout.trim() !== "") {
			const remoteLines = remoteTagRes.stdout
				.trim()
				.split("\n")
				.map((l) => l.trim().split(/\s+/))
				.filter((parts) => parts.length >= 2);
			const peeled = remoteLines.find(([, ref]) => ref === `refs/tags/${tagName}^{}`);
			const direct = remoteLines.find(([, ref]) => ref === `refs/tags/${tagName}`);
			const remoteSha = (peeled ?? direct)?.[0] ?? "";
			if (remoteSha && remoteSha !== mergeSha) {
				throw new Error(
					`remote tag ${tagName} on origin points to ${remoteSha}, expected merge commit ${mergeSha}`,
				);
			}
			if (remoteSha === mergeSha) {
				remoteTagAction = "noop";
			}
		}

		// 5. Check existing GitHub release state (fail closed if published or targeting wrong commit!).
		const releaseViewRes = io.runCommand(
			"gh",
			["release", "view", tagName, "--json", "tagName,isDraft,targetCommitish,url"],
			{ cwd: root, timeoutMs: GH_COMMAND_TIMEOUT_MS },
		);
		let releaseAction = "create-draft";
		let existingReleaseUrl = null;
		if (!releaseViewRes.error && releaseViewRes.status === 0) {
			let relData;
			try {
				relData = JSON.parse(releaseViewRes.stdout);
			} catch (error) {
				throw new Error(`invalid JSON from gh release view ${tagName}: ${describeError(error)}`);
			}
			if (relData?.isDraft !== true) {
				throw new Error(
					`GitHub release ${tagName} already exists and is NOT a draft — refusing to mutate a published release`,
				);
			}
			const targetCommitish = typeof relData?.targetCommitish === "string" ? relData.targetCommitish.trim() : "";
			if (targetCommitish && !sameRevision(targetCommitish, mergeSha)) {
				throw new Error(
					`existing draft GitHub release ${tagName} targets "${targetCommitish}", expected merge commit ${mergeSha}`,
				);
			}
			releaseAction = "noop";
			existingReleaseUrl = relData?.url ?? null;
		} else if (releaseViewRes.error || !isReleaseNotFound(releaseViewRes)) {
			const msg =
				releaseViewRes.error ??
				(firstMeaningfulLine(releaseViewRes.stdout, releaseViewRes.stderr) || `exit ${releaseViewRes.status}`);
			throw new Error(`cannot query GitHub release ${tagName}: ${msg}`);
		}

		// Prepare draft release notes (always validate notes scaffold before mutating anything!).
		const notesText = customNotes ?? scaffoldReleaseNotes(mainChangelog, version);

		if (dryRun) {
			io.out(`release post-merge [dry-run]: preconditions PASSED for ${tagName}`);
			io.out(`  merge:  ${mergeSha} (${parents.length} parents — true merge commit)`);
			io.out(`  step 2 (ff dev -> origin/main): ${ffAction}`);
			io.out(`  step 3 (reopen ## Unreleased): ${reopenPlan.changed ? "commit + push" : "noop (already present)"}`);
			io.out(`  step 4 (tag ${tagName} on ${mergeSha.slice(0, 7)}): local=${localTagAction}, remote=${remoteTagAction}`);
			io.out(
				`  step 5 (GitHub DRAFT release ${tagName} --draft --target ${mergeSha.slice(0, 7)}): ${releaseAction}`,
			);
			io.out("  step 6 (HANDOFF.md): untouched by script — hand off to release skill.");
			return EXIT.OK;
		}

		// ── Execute idempotent mutations ──

		// Step 2: Fast-forward dev to origin/main and push if needed.
		if (ffAction === "fast-forward") {
			requireCommand(runGit(io, root, ["merge", "--ff-only", mergeSha]), `git merge --ff-only ${mergeSha}`);
			devHead = requireCommand(runGit(io, root, ["rev-parse", "HEAD"]), "git rev-parse HEAD").trim();
		}
		const originDevAfterFf = runGit(io, root, ["rev-parse", "--verify", "origin/dev^{commit}"]);
		const originDevSha = !originDevAfterFf.error && originDevAfterFf.status === 0 ? originDevAfterFf.stdout.trim() : "";
		if (originDevSha !== devHead) {
			const headAncestorOfOriginDev =
				originDevSha && runGit(io, root, ["merge-base", "--is-ancestor", devHead, originDevSha]).status === 0;
			if (!headAncestorOfOriginDev) {
				requireCommand(runGit(io, root, ["push", "origin", "dev"]), "git push origin dev");
			}
		}

		// Step 3: Reopen ## Unreleased on dev in its own commit and push (no-op if already present).
		let reopenSha = null;
		if (reopenPlan.changed) {
			io.writeFile(join(root, "CHANGELOG.md"), reopenPlan.text);
			requireCommand(
				io.runCommand(
					process.execPath,
					[join(root, "scripts", "check-changelog.mjs"), "--branch", "dev"],
					{ cwd: root },
				),
				"node scripts/check-changelog.mjs --branch dev",
			);
			requireCommand(runGit(io, root, ["add", "--", "CHANGELOG.md"]), "git add CHANGELOG.md");
			requireCommand(
				runGit(io, root, ["commit", "-m", `docs(changelog): reopen Unreleased section after ${tagName}`]),
				"git commit reopen Unreleased",
			);
			reopenSha = requireCommand(runGit(io, root, ["rev-parse", "HEAD"]), "git rev-parse HEAD").trim();
			requireCommand(runGit(io, root, ["push", "origin", "dev"]), "git push origin dev");
		} else {
			const reopenLog = runGit(io, root, ["log", `${mergeSha}..HEAD`, "--format=%H", "--", "CHANGELOG.md"]);
			const commits = !reopenLog.error && reopenLog.status === 0
				? reopenLog.stdout.split("\n").map((l) => l.trim()).filter(Boolean)
				: [];
			reopenSha = commits[commits.length - 1] ?? devHead;
		}

		// Step 4: Tag vX.Y.Z on <merge> (never the bump commit) and push tag.
		if (localTagAction === "create") {
			requireCommand(runGit(io, root, ["tag", tagName, mergeSha]), `git tag ${tagName} ${mergeSha}`);
		}
		if (remoteTagAction === "push") {
			requireCommand(runGit(io, root, ["push", "origin", `refs/tags/${tagName}`]), `git push origin refs/tags/${tagName}`);
		}

		// Step 5: Create GitHub DRAFT release (unconditionally --draft).
		let draftUrl = existingReleaseUrl;
		if (releaseAction === "create-draft") {
			draftUrl = requireCommand(
				io.runCommand(
					"gh",
					[
						"release",
						"create",
						tagName,
						"--draft",
						"--target",
						mergeSha,
						"--title",
						tagName,
						"--notes-file",
						"-",
					],
					{ cwd: root, input: notesText, timeoutMs: GH_COMMAND_TIMEOUT_MS },
				),
				`gh release create ${tagName} --draft --target ${mergeSha}`,
			).trim();
		}

		// Step 6: Print exact <merge> and <reopen> SHAs and hand off cleanly to release skill.
		io.out(`release post-merge: OK — ${tagName}`);
		io.out(`  merge:   ${mergeSha} (${mergeSha.slice(0, 7)})`);
		io.out(`  reopen:  ${reopenSha} (${reopenSha.slice(0, 7)})`);
		io.out(`  tag:     ${tagName} -> ${mergeSha.slice(0, 7)} (local=${localTagAction}, remote=${remoteTagAction})`);
		io.out(`  draft:   ${draftUrl || `${tagName} (draft)`} (${releaseAction})`);
		io.out("  handoff: .development/HANDOFF.md was NOT modified.");
		io.out(
			"  next:    polish draft release notes in v3.0.0 structure, update .development/HANDOFF.md + .development/handoff/state.md, run `node scripts/handoff-verify.mjs`, and hand off to maintainer to publish the draft and approve npm 2FA.",
		);
		return EXIT.OK;
	} catch (error) {
		io.err(`release post-merge: failed: ${describeError(error)}`);
		return EXIT.FAILED;
	}
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

/** Run the release CLI. Returns exit code (0 ok, 1 failed, 2 usage error). */
export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;

	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		if (parsed.help) {
			out(USAGE);
			return EXIT.OK;
		}
		err(`${USAGE}\n${parsed.message}`);
		return EXIT.USAGE;
	}

	const { options } = parsed;
	if (options.subcommand === "preflight") return runPreflightSubcommand(options, io);
	if (options.subcommand === "cut") return runCutSubcommand(options, io);
	if (options.subcommand === "post-merge") return runPostMergeSubcommand(options, io);
	if (options.subcommand === "notes") return runNotesSubcommand(options, io);

	err(`${USAGE}\nunknown subcommand: ${options.subcommand}`);
	return EXIT.USAGE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exit(main());
}
