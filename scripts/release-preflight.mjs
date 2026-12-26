#!/usr/bin/env node
// Purpose: Composed, read-only release-readiness preflight CLI (issue #728).
//
// Composes the repository's existing guard scripts rather than reimplementing them, plus adds
// version-inventory alignment, PR-vs-CHANGELOG coverage (with `<!-- changelog-skip: #N reason -->`
// support), all-cycle live friction-disposition checks, open-issue straggler detection across
// merged PRs since the latest strict `vX.Y.Z` tag, and packaging + managed-install smoke runs.
//
// Strictly read-only: never mutates files, bumps versions, cuts branches, or pushes to GitHub.
//
// Coverage boundary (Rule 19): merged PRs since the latest strict `vX.Y.Z` tag are enumerated via
// `git log <last-tag>..HEAD --merges` (matching this repository's merge-commit policy); squash- or
// rebase-merged PRs without a `Merge pull request #N` commit are outside that scan.
//
// Exit: 0 all checks passed (explicit skips allowed) · 1 one or more checks failed · 2 usage error.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseLedger } from "./friction-disposition.mjs";
import {
	parseUnreleasedChangelogCoverage,
	selectNewestReleaseTag,
} from "./lib/changelog.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Default repository root derived from this script's location. */
export const DEFAULT_ROOT = resolve(HERE, "..");

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

/** Default subprocess timeout (ms) so a hung guard or smoke child cannot block preflight forever. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 180_000;

/** Shorter subprocess timeout (ms) for single GitHub CLI queries (`gh pr view` / `gh issue view`). */
export const GH_COMMAND_TIMEOUT_MS = 30_000;

export const RELEASE_AUDIT_TEMPLATE_REL = join(".pi", "brl-subagent", "templates", "release-audit.md");

export const USAGE = `usage: release-preflight.mjs [--json] [--hotfix] [--no-network] [--root <dir>]

  Read-only release readiness preflight. Composes existing repo guards, version inventory,
  PR-vs-CHANGELOG coverage since the latest v*.*.* tag, all-cycle live friction-disposition
  checks, open-issue straggler detection, and packaging + managed-install smoke runs.

  --json         emit one structured JSON report on stdout
  --hotfix       emergency patch mode (semantic release-audit may be skipped; all deterministic checks still run)
  --no-network   offline mode (network-dependent GitHub checks are reported loudly as skipped, never passed)
  --root <dir>   repository root to inspect (default: this checkout)

exit 0 ready (all executed checks passed) · 1 one or more checks failed · 2 usage error`;

export const CLI_SPEC = Object.freeze({
	name: "release-preflight.mjs",
	usage: USAGE,
	helpFlags: ["--help", "-h"],
	modes: [
		{
			name: "preflight",
			optional: ["--json", "--hotfix", "--no-network", "--root"],
			valueFlags: ["--root"],
			positional: { min: 0, max: 0 },
		},
	],
});

const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/;
const FENCED_BLOCK_RE = /(^|\n)[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*(?:```|~~~)[ \t]*(?=\n|$)/g;
const CLOSING_KEYWORD_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#(\d+)\b/gi;
const README_VERSION_HEADER_RE = /\*\*Version:\*\*\s*(\d+\.\d+\.\d+)\b/;

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function summarizeOutput(stdout, stderr, maxLines = 8) {
	const combined = [stderr, stdout]
		.filter((part) => typeof part === "string" && part.trim().length > 0)
		.join("\n")
		.trim();
	if (!combined) return "";
	const lines = combined
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (lines.length <= maxLines) return lines.join("\n");
	return [...lines.slice(0, maxLines), `… (+${lines.length - maxLines} more line(s))`].join("\n");
}

function passSummaryLine(stdout, stderr) {
	const combined = [stdout, stderr]
		.filter((part) => typeof part === "string" && part.trim().length > 0)
		.join("\n");
	const lines = combined
		.split("\n")
		.map((raw) => raw.trim())
		.filter((l) => l.length > 0);
	if (lines.length === 0) return "";
	const verdictLine = lines.findLast((l) => l.startsWith("✓") || l.includes("— clean") || l.includes("OK"));
	return verdictLine ?? lines[lines.length - 1];
}

/** Parse CLI arguments. Returns `{ ok: true, options }` or `{ ok: false, message, help? }`. */
export function parseArgs(argv) {
	const options = {
		json: false,
		hotfix: false,
		noNetwork: false,
		root: DEFAULT_ROOT,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			return { ok: false, message: "", help: true };
		}
		if (arg === "--json") {
			options.json = true;
			continue;
		}
		if (arg === "--hotfix") {
			options.hotfix = true;
			continue;
		}
		if (arg === "--no-network") {
			options.noNetwork = true;
			continue;
		}
		if (arg === "--root") {
			const next = argv[i + 1];
			if (next === undefined || next.trim() === "" || next.startsWith("--")) {
				return { ok: false, message: "--root requires a directory path" };
			}
			options.root = resolve(next);
			i++;
			continue;
		}
		if (arg.startsWith("--")) {
			return { ok: false, message: `unknown flag: ${arg}` };
		}
		return { ok: false, message: `unexpected argument: ${arg}` };
	}

	return { ok: true, options };
}

/**
 * Parse `git log --merges --pretty=format:%H%x1f%s%x1f%b%x1e` output into merged PR records
 * `[{ pr, sha, subject, body }]`, deduplicated by PR number in log order.
 */
export function parseMergedPrsFromGitLog(rawOutput) {
	const records = String(rawOutput ?? "").split("\x1e");
	const prs = [];
	const seen = new Set();

	for (const rec of records) {
		const trimmed = rec.trim();
		if (!trimmed) continue;
		const [rawSha = "", rawSubject = "", rawBody = ""] = trimmed.split("\x1f");
		const sha = rawSha.trim();
		const subject = rawSubject.trim();
		const body = rawBody.trim();
		const match = MERGE_PR_SUBJECT_RE.exec(subject);
		if (!match) continue;
		const pr = Number(match[1]);
		if (!Number.isInteger(pr) || pr <= 0 || seen.has(pr)) continue;
		seen.add(pr);
		prs.push({ pr, sha, subject, body });
	}

	return prs;
}

/**
 * Extract unique positive issue numbers referenced by GitHub closing keywords
 * (`Fixes #N`, `Closes #N`, `Resolves #N`, etc.), ignoring fenced code blocks.
 */
export function extractClosingIssueRefs(text) {
	if (!text) return [];
	const withoutFences = String(text).replace(/\r\n/g, "\n").replace(FENCED_BLOCK_RE, "\n");
	const issues = new Set();
	CLOSING_KEYWORD_RE.lastIndex = 0;
	let match;
	while ((match = CLOSING_KEYWORD_RE.exec(withoutFences)) !== null) {
		const num = Number(match[1]);
		if (Number.isInteger(num) && num > 0) issues.add(num);
	}
	return [...issues].sort((a, b) => a - b);
}

/**
 * Check 3: Verify `package.json` vs `package-lock.json` version alignment and inventory
 * current-state references to the outgoing `package.json` version in `README.md`.
 */
export function checkVersionInventory({ root, readFile }) {
	const id = "version-inventory";
	const category = "version";
	const pkgPath = join(root, "package.json");
	const lockPath = join(root, "package-lock.json");
	const readmePath = join(root, "README.md");

	let pkg;
	try {
		pkg = JSON.parse(readFile(pkgPath));
	} catch (error) {
		return {
			id,
			category,
			status: "fail",
			detail: `cannot parse package.json: ${describeError(error)}`,
		};
	}

	const pkgVersion = typeof pkg?.version === "string" ? pkg.version.trim() : "";
	if (!pkgVersion) {
		return {
			id,
			category,
			status: "fail",
			detail: 'package.json is missing a non-empty string "version"',
		};
	}

	let lock;
	try {
		lock = JSON.parse(readFile(lockPath));
	} catch (error) {
		return {
			id,
			category,
			status: "fail",
			detail: `cannot parse package-lock.json: ${describeError(error)}`,
		};
	}

	let readme;
	try {
		readme = readFile(readmePath);
	} catch (error) {
		return {
			id,
			category,
			status: "fail",
			detail: `cannot read README.md: ${describeError(error)}`,
		};
	}

	const issues = [];
	const lockVersion = typeof lock?.version === "string" ? lock.version.trim() : "";
	const lockRootVersion = typeof lock?.packages?.[""]?.version === "string" ? lock.packages[""].version.trim() : "";

	if (lockVersion !== pkgVersion) {
		issues.push(`package-lock.json top-level version (${lockVersion || "<missing>"}) != package.json (${pkgVersion})`);
	}
	if (lockRootVersion !== pkgVersion) {
		issues.push(
			`package-lock.json packages[""].version (${lockRootVersion || "<missing>"}) != package.json (${pkgVersion})`,
		);
	}

	const headerMatch = README_VERSION_HEADER_RE.exec(readme);
	if (!headerMatch) {
		issues.push('README.md is missing a "**Version:** X.Y.Z" current-state header');
	} else if (headerMatch[1] !== pkgVersion) {
		issues.push(`README.md header **Version:** ${headerMatch[1]} != package.json ${pkgVersion}`);
	}

	const versionRe = new RegExp(`(?<!\\d)${escapeRegExp(pkgVersion)}(?!\\d)`);
	const readmeHits = [];
	const readmeLines = readme.replace(/\r\n/g, "\n").split("\n");
	for (let i = 0; i < readmeLines.length; i++) {
		if (versionRe.test(readmeLines[i])) {
			readmeHits.push({ line: i + 1, text: readmeLines[i].trim() });
		}
	}

	const data = {
		packageVersion: pkgVersion,
		lockVersion,
		lockRootVersion,
		readmeHeaderVersion: headerMatch ? headerMatch[1] : null,
		readmeVersionHits: readmeHits,
	};

	if (issues.length > 0) {
		return {
			id,
			category,
			status: "fail",
			detail: issues.join("; "),
			data,
		};
	}

	const hitSummary =
		readmeHits.length > 0
			? `README.md outgoing-version ref(s) to bump (${readmeHits.length}): ${readmeHits.map((h) => `L${h.line}`).join(", ")}`
			: "README.md has 0 outgoing-version hits";
	return {
		id,
		category,
		status: "pass",
		detail: `package.json ${pkgVersion} == package-lock.json; ${hitSummary}`,
		data,
	};
}

/**
 * Check 4: Verify every merged PR `#N` since `sinceTag` appears either under `CHANGELOG.md`'s
 * `## Unreleased` prose or in a valid `<!-- changelog-skip: #N <non-empty reason> -->` comment.
 */
export function checkPrChangelogCoverage({ sinceTag, mergedPrs, changelogText }) {
	const id = "pr-changelog-coverage";
	const category = "changelog";

	const coverage = parseUnreleasedChangelogCoverage(changelogText);
	if (!coverage.hasUnreleased) {
		return {
			id,
			category,
			status: "fail",
			detail: 'CHANGELOG.md is missing a "## Unreleased" section',
			data: { sinceTag, mergedPrs: mergedPrs.map((p) => p.pr) },
		};
	}

	const coveredInChangelog = [];
	const coveredBySkip = [];
	const uncoveredPrs = [];

	for (const item of mergedPrs) {
		if (coverage.mentionedPrs.has(item.pr)) {
			coveredInChangelog.push(item.pr);
		} else if (coverage.validSkips.has(item.pr)) {
			const skip = coverage.validSkips.get(item.pr);
			coveredBySkip.push({ pr: item.pr, reason: skip.reason, line: skip.line });
		} else {
			uncoveredPrs.push({ pr: item.pr, subject: item.subject });
		}
	}

	const problems = [];
	for (const bad of coverage.invalidSkips) {
		problems.push(`line ${bad.line}: malformed changelog-skip comment (${bad.error}): ${bad.raw}`);
	}
	for (const missing of uncoveredPrs) {
		problems.push(
			`PR #${missing.pr} (${missing.subject}) has neither a ## Unreleased entry nor a valid <!-- changelog-skip: #${missing.pr} <reason> --> marker`,
		);
	}

	const data = {
		sinceTag,
		mergedPrCount: mergedPrs.length,
		mergedPrs: mergedPrs.map((p) => p.pr),
		coveredInChangelog,
		coveredBySkip,
		uncoveredPrs,
		invalidSkips: coverage.invalidSkips,
	};

	if (problems.length > 0) {
		return {
			id,
			category,
			status: "fail",
			detail: `since ${sinceTag}: ${problems.join("\n")}`,
			data,
		};
	}

	return {
		id,
		category,
		status: "pass",
		detail:
			`since ${sinceTag}: ${mergedPrs.length} merged PR(s) checked — ` +
			`${coveredInChangelog.length} in ## Unreleased, ${coveredBySkip.length} via changelog-skip, 0 uncovered`,
		data,
	};
}

/**
 * Check 5: Enumerate every cycle in `.development/FRICTION_DISPOSITIONS.md` and run
 * `node scripts/friction-disposition.mjs --check --cycle <name>` against live GitHub issue states.
 */
export function checkAllCycleDispositions({ root, readFile, noNetwork, runCommand }) {
	const id = "friction-dispositions";
	const category = "dispositions";
	const ledgerPath = join(root, ".development", "FRICTION_DISPOSITIONS.md");

	let ledgerText;
	try {
		ledgerText = readFile(ledgerPath);
	} catch (error) {
		return {
			id,
			category,
			status: "fail",
			detail: `cannot read ${ledgerPath}: ${describeError(error)}`,
		};
	}

	let ledger;
	try {
		ledger = parseLedger(ledgerText);
	} catch (error) {
		return {
			id,
			category,
			status: "fail",
			detail: `cannot parse .development/FRICTION_DISPOSITIONS.md: ${describeError(error)}`,
		};
	}

	const cycles = ledger.windows.map((w) => w.cycle);
	if (cycles.length === 0) {
		return {
			id,
			category,
			status: "fail",
			detail: "no cycles found in .development/FRICTION_DISPOSITIONS.md ## Windows",
			data: { cycles: [] },
		};
	}

	if (noNetwork) {
		return {
			id,
			category,
			status: "skip",
			detail: `skipped (--no-network): live GitHub friction-disposition --check not run for ${cycles.length} cycle(s): ${cycles.join(", ")}`,
			data: { cycles, skippedReason: "no-network" },
		};
	}

	const scriptPath = join(root, "scripts", "friction-disposition.mjs");
	const results = [];
	const failures = [];
	for (const cycle of cycles) {
		const res = runCommand(process.execPath, [scriptPath, "--check", "--cycle", cycle], { cwd: root });
		const ok = !res.error && res.status === 0;
		const summary = res.error
			? res.error
			: summarizeOutput(res.stdout, res.stderr, 6) || `exit ${res.status}`;
		results.push({ cycle, ok, exitCode: res.status, summary });
		if (!ok) {
			failures.push(`cycle ${cycle} (exit ${res.status ?? "error"}): ${summary}`);
		}
	}

	const data = { cycles, results };
	if (failures.length > 0) {
		return {
			id,
			category,
			status: "fail",
			detail: `${failures.length}/${cycles.length} cycle(s) failed:\n${failures.join("\n")}`,
			data,
		};
	}

	return {
		id,
		category,
		status: "pass",
		detail: `${cycles.length}/${cycles.length} cycles clean against live GitHub states (${cycles.join(", ")})`,
		data,
	};
}

/**
 * Check 6: Inspect merged PRs since `sinceTag` for closing keywords (`Fixes #N` / `Closes #N` /
 * `Resolves #N`) and flag any referenced issue that is still `OPEN` on GitHub.
 */
export function checkOpenIssueStragglers({ root, sinceTag, mergedPrs, noNetwork, runCommand }) {
	const id = "open-issue-stragglers";
	const category = "issues";

	if (noNetwork) {
		return {
			id,
			category,
			status: "skip",
			detail: `skipped (--no-network): live GitHub PR/issue inspection not run for ${mergedPrs.length} merged PR(s) since ${sinceTag}`,
			data: { sinceTag, mergedPrs: mergedPrs.map((p) => p.pr), skippedReason: "no-network" },
		};
	}

	if (mergedPrs.length === 0) {
		return {
			id,
			category,
			status: "pass",
			detail: `since ${sinceTag}: 0 merged PR(s) — 0 closing issue references to inspect`,
			data: { sinceTag, mergedPrs: [], referencedIssues: [], stragglers: [] },
		};
	}

	/** Map<issueNumber, Set<prNumber>> */
	const issueToPrs = new Map();
	const errors = [];

	for (const prInfo of mergedPrs) {
		const texts = [prInfo.subject, prInfo.body];

		// Inspect the commits brought in by the PR merge (best-effort; PR body is fetched below).
		if (prInfo.sha) {
			const commitLog = runCommand(
				"git",
				["-C", root, "log", `${prInfo.sha}^1..${prInfo.sha}^2`, "--format=%B"],
				{ cwd: root },
			);
			if (!commitLog.error && commitLog.status === 0 && commitLog.stdout) {
				texts.push(commitLog.stdout);
			}
		}

		const prRes = runCommand(
			"gh",
			["pr", "view", String(prInfo.pr), "--json", "number,title,body"],
			{ cwd: root, timeoutMs: GH_COMMAND_TIMEOUT_MS },
		);
		if (prRes.error || prRes.status !== 0) {
			const msg = prRes.error ?? (firstMeaningfulLine(prRes.stderr, prRes.stdout) || `exit ${prRes.status}`);
			errors.push(`cannot inspect PR #${prInfo.pr} via gh: ${msg}`);
			continue;
		}

		let prData;
		try {
			prData = JSON.parse(prRes.stdout);
		} catch (error) {
			errors.push(`invalid JSON from gh pr view #${prInfo.pr}: ${describeError(error)}`);
			continue;
		}
		if (prData?.title) texts.push(String(prData.title));
		if (prData?.body) texts.push(String(prData.body));

		for (const issueNum of extractClosingIssueRefs(texts.join("\n"))) {
			if (!issueToPrs.has(issueNum)) issueToPrs.set(issueNum, new Set());
			issueToPrs.get(issueNum).add(prInfo.pr);
		}
	}

	if (errors.length > 0) {
		return {
			id,
			category,
			status: "fail",
			detail: errors.join("\n"),
			data: { sinceTag, mergedPrs: mergedPrs.map((p) => p.pr), errors },
		};
	}

	const issueNumbers = [...issueToPrs.keys()].sort((a, b) => a - b);
	const stragglers = [];
	const closedIssues = [];

	for (const issueNum of issueNumbers) {
		const issueRes = runCommand(
			"gh",
			["issue", "view", String(issueNum), "--json", "number,state,title"],
			{ cwd: root, timeoutMs: GH_COMMAND_TIMEOUT_MS },
		);
		if (issueRes.error || issueRes.status !== 0) {
			const msg = issueRes.error ?? (firstMeaningfulLine(issueRes.stderr, issueRes.stdout) || `exit ${issueRes.status}`);
			errors.push(`cannot inspect issue #${issueNum} via gh: ${msg}`);
			continue;
		}

		let issueData;
		try {
			issueData = JSON.parse(issueRes.stdout);
		} catch (error) {
			errors.push(`invalid JSON from gh issue view #${issueNum}: ${describeError(error)}`);
			continue;
		}

		if (issueData?.number !== issueNum || (issueData?.state !== "OPEN" && issueData?.state !== "CLOSED")) {
			errors.push(
				`unexpected gh issue view response for #${issueNum} (number=${String(issueData?.number)}, state=${String(issueData?.state)})`,
			);
			continue;
		}

		const referencedByPrs = [...issueToPrs.get(issueNum)].sort((a, b) => a - b);
		if (issueData.state === "OPEN") {
			stragglers.push({
				issue: issueNum,
				state: "OPEN",
				title: String(issueData.title ?? ""),
				referencedByPrs,
			});
		} else {
			closedIssues.push(issueNum);
		}
	}

	const data = {
		sinceTag,
		mergedPrs: mergedPrs.map((p) => p.pr),
		referencedIssues: issueNumbers,
		closedIssues,
		stragglers,
		errors,
	};

	if (errors.length > 0) {
		return {
			id,
			category,
			status: "fail",
			detail: errors.join("\n"),
			data,
		};
	}

	if (stragglers.length > 0) {
		const lines = stragglers.map(
			(s) =>
				`issue #${s.issue} is still OPEN (claimed by PR ${s.referencedByPrs.map((p) => `#${p}`).join(", ")})` +
				(s.title ? ` — ${s.title}` : ""),
		);
		return {
			id,
			category,
			status: "fail",
			detail:
				`${stragglers.length} open-issue straggler(s) since ${sinceTag} ` +
				`(close on dev or intentionally carry Fixes #N on the release PR):\n${lines.join("\n")}`,
			data,
		};
	}

	const refList = issueNumbers.length > 0 ? ` (${issueNumbers.map((n) => `#${n}`).join(", ")})` : "";
	return {
		id,
		category,
		status: "pass",
		detail: `since ${sinceTag}: inspected ${mergedPrs.length} merged PR(s), ${issueNumbers.length} closing issue ref(s)${refList} — 0 OPEN stragglers`,
		data,
	};
}

export function defaultRunCommand(cmd, args, opts = {}) {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const res = spawnSync(cmd, args, {
		cwd: opts.cwd,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
		timeout: timeoutMs,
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

function firstMeaningfulLine(stdout, stderr) {
	const combined = [stdout, stderr]
		.filter((part) => typeof part === "string" && part.trim().length > 0)
		.join("\n");
	for (const raw of combined.split("\n")) {
		const trimmed = raw.trim();
		if (trimmed.length > 0) return trimmed;
	}
	return "";
}

function runSubprocessCheck({ id, category, commandLabel, cmd, args, cwd, runCommand, timeoutMs }) {
	const res = runCommand(cmd, args, timeoutMs !== undefined ? { cwd, timeoutMs } : { cwd });
	if (res.error) {
		return {
			id,
			category,
			status: "fail",
			command: commandLabel,
			detail: `failed to execute ${commandLabel}: ${res.error}`,
		};
	}
	if (res.status !== 0) {
		const snippet = summarizeOutput(res.stdout, res.stderr, 8);
		return {
			id,
			category,
			status: "fail",
			command: commandLabel,
			detail: snippet ? `exit ${res.status}:\n${snippet}` : `exit ${res.status}`,
		};
	}
	const line = passSummaryLine(res.stdout, res.stderr);
	return {
		id,
		category,
		status: "pass",
		command: commandLabel,
		detail: line || "OK",
	};
}

const NODE_GUARD_SPECS = Object.freeze([
	{ id: "check-imports", script: "scripts/check-imports.mjs", args: [] },
	{ id: "check-vocabulary", script: "scripts/check-vocabulary.mjs", args: [] },
	{ id: "check-contract-tracking", script: "scripts/check-contract-tracking.mjs", args: [] },
	{ id: "check-brief-usage", script: "scripts/check-brief-usage.mjs", args: [] },
	{ id: "audit-scratch-instructions", script: "scripts/audit-scratch-instructions.mjs", args: [] },
	{ id: "check-changelog", script: "scripts/check-changelog.mjs", args: ["--branch", "dev"] },
]);

/** Phase 1: Cockpit health (`check-repo.sh` when on `dev`, or explicit branch skip/failure). */
function checkCockpitHealth({ root, runCommand }) {
	const branchRes = runCommand("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
	const branch = !branchRes.error && branchRes.status === 0 ? branchRes.stdout.trim() : null;
	if (!branch) {
		return {
			branch: null,
			check: {
				id: "cockpit-health",
				category: "cockpit",
				status: "fail",
				command: "git rev-parse --abbrev-ref HEAD",
				detail: `cannot determine current git branch: ${branchRes.error ?? (firstMeaningfulLine(branchRes.stderr, branchRes.stdout) || `exit ${branchRes.status}`)}`,
			},
		};
	}
	if (branch === "dev") {
		return {
			branch,
			check: runSubprocessCheck({
				id: "cockpit-health",
				category: "cockpit",
				commandLabel: "bash .pi/skills/worktree/check-repo.sh",
				cmd: "bash",
				args: [join(root, ".pi", "skills", "worktree", "check-repo.sh"), root],
				cwd: root,
				runCommand,
			}),
		};
	}
	return {
		branch,
		check: {
			id: "cockpit-health",
			category: "cockpit",
			status: "skip",
			command: "bash .pi/skills/worktree/check-repo.sh",
			detail: `not on 'dev' (currently on '${branch}') — check-repo.sh skipped; run on cockpit 'dev' before cutting`,
			data: { branch, skippedReason: "not-on-dev" },
		},
	};
}

/** Phase 2: Existing static/doc/tooling guards plus optional CodeGraph structural check. */
function runStaticAndDocGuards({ root, exists, runCommand }) {
	const checks = [];
	const localTsc = join(root, "node_modules", ".bin", "tsc");
	const tscCmd = exists(localTsc) ? localTsc : "npx";
	const tscArgs = exists(localTsc) ? ["--noEmit"] : ["--no-install", "tsc", "--noEmit"];
	checks.push(
		runSubprocessCheck({
			id: "typecheck",
			category: "guards",
			commandLabel: "tsc --noEmit",
			cmd: tscCmd,
			args: tscArgs,
			cwd: root,
			runCommand,
		}),
	);

	for (const guard of NODE_GUARD_SPECS) {
		const label = `node ${guard.script}${guard.args.length ? ` ${guard.args.join(" ")}` : ""}`;
		checks.push(
			runSubprocessCheck({
				id: guard.id,
				category: "guards",
				commandLabel: label,
				cmd: process.execPath,
				args: [join(root, guard.script), ...guard.args],
				cwd: root,
				runCommand,
			}),
		);
	}

	const codegraphDb = join(root, ".codegraph", "codegraph.db");
	const codegraphDir = join(root, ".codegraph");
	if (exists(codegraphDb)) {
		checks.push(
			runSubprocessCheck({
				id: "codegraph-check",
				category: "guards",
				commandLabel: "python3 .pi/skills/worktree/codegraph-check.py",
				cmd: "python3",
				args: [join(root, ".pi", "skills", "worktree", "codegraph-check.py"), "--repo-root", root],
				cwd: root,
				runCommand,
			}),
		);
	} else {
		checks.push({
			id: "codegraph-check",
			category: "guards",
			status: "skip",
			command: "python3 .pi/skills/worktree/codegraph-check.py",
			detail: exists(codegraphDir)
				? ".codegraph/ present without codegraph.db — structural index check skipped"
				: ".codegraph/ absent in this checkout — structural index check skipped",
			data: { skippedReason: "codegraph-absent" },
		});
	}
	return checks;
}

/** Shared discovery for phases 4 & 6: newest strict `vX.Y.Z` tag and merged PRs since it. */
function resolveMergedPrsSinceLastTag({ root, runCommand }) {
	const tagsRes = runCommand("git", ["-C", root, "tag", "--list", "v*.*.*"], { cwd: root });
	if (tagsRes.error || tagsRes.status !== 0) {
		return {
			sinceTag: null,
			mergedPrs: null,
			error: `cannot list release tags: ${tagsRes.error ?? (firstMeaningfulLine(tagsRes.stderr, tagsRes.stdout) || `exit ${tagsRes.status}`)}`,
		};
	}
	const tags = tagsRes.stdout
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const sinceTag = selectNewestReleaseTag(tags);
	if (!sinceTag) {
		return { sinceTag: null, mergedPrs: null, error: "no strict vX.Y.Z release tag found in git repository" };
	}

	const logRes = runCommand(
		"git",
		["-C", root, "log", `${sinceTag}..HEAD`, "--merges", "--pretty=format:%H%x1f%s%x1f%b%x1e"],
		{ cwd: root },
	);
	if (logRes.error || logRes.status !== 0) {
		return {
			sinceTag,
			mergedPrs: null,
			error: `cannot read merged commits since ${sinceTag}: ${logRes.error ?? (firstMeaningfulLine(logRes.stderr, logRes.stdout) || `exit ${logRes.status}`)}`,
		};
	}
	return { sinceTag, mergedPrs: parseMergedPrsFromGitLog(logRes.stdout), error: null };
}

/** Phase 4 wrapper: read CHANGELOG.md and evaluate PR coverage since `sinceTag`. */
function runPrChangelogCoverageCheck({ root, readFile, prDiscovery }) {
	if (prDiscovery.error || prDiscovery.mergedPrs === null) {
		return {
			id: "pr-changelog-coverage",
			category: "changelog",
			status: "fail",
			detail: prDiscovery.error ?? "cannot determine merged PRs since last release tag",
		};
	}
	let changelogText;
	try {
		changelogText = readFile(join(root, "CHANGELOG.md"));
	} catch (error) {
		return {
			id: "pr-changelog-coverage",
			category: "changelog",
			status: "fail",
			detail: `cannot read CHANGELOG.md: ${describeError(error)}`,
		};
	}
	return checkPrChangelogCoverage({
		sinceTag: prDiscovery.sinceTag,
		mergedPrs: prDiscovery.mergedPrs,
		changelogText,
	});
}

/** Phase 7: Packaging artifact and out-of-repo managed-install smoke runs (both offline-safe). */
function runSmokeChecks({ root, runCommand }) {
	return [
		runSubprocessCheck({
			id: "smoke-artifact",
			category: "smoke",
			commandLabel: "node .github/scripts/smoke-artifact.mjs",
			cmd: process.execPath,
			args: [join(root, ".github", "scripts", "smoke-artifact.mjs")],
			cwd: root,
			runCommand,
		}),
		runSubprocessCheck({
			id: "smoke-managed-install",
			category: "smoke",
			commandLabel: "node scripts/smoke-managed-install.mjs",
			cmd: process.execPath,
			args: [join(root, "scripts", "smoke-managed-install.mjs"), "--repo", root],
			cwd: root,
			runCommand,
		}),
	];
}

/** Phase 8: Semantic release-audit template readiness / `--hotfix` skip disposition. */
function checkSemanticAuditStatus({ root, hotfix, exists }) {
	const templatePresent = exists(join(root, RELEASE_AUDIT_TEMPLATE_REL));
	if (hotfix) {
		const missingNote = templatePresent ? "" : `; note: ${RELEASE_AUDIT_TEMPLATE_REL} not found`;
		const reason = `--hotfix emergency patch mode: semantic release-audit skipped while all deterministic checks ran${missingNote}`;
		return {
			semanticAudit: {
				required: false,
				skipped: true,
				templatePresent,
				template: RELEASE_AUDIT_TEMPLATE_REL,
				reason,
			},
			check: {
				id: "semantic-release-audit",
				category: "audit",
				status: "skip",
				detail: `--hotfix set: semantic release-audit skipped for emergency patch (all deterministic checks ran${missingNote})`,
				data: { template: RELEASE_AUDIT_TEMPLATE_REL, templatePresent, skippedReason: "hotfix" },
			},
		};
	}
	if (!templatePresent) {
		return {
			semanticAudit: {
				required: true,
				skipped: false,
				templatePresent: false,
				template: RELEASE_AUDIT_TEMPLATE_REL,
				reason: `tracked template missing at ${RELEASE_AUDIT_TEMPLATE_REL}`,
			},
			check: {
				id: "semantic-release-audit",
				category: "audit",
				status: "fail",
				detail: `tracked template missing: ${RELEASE_AUDIT_TEMPLATE_REL}`,
				data: { template: RELEASE_AUDIT_TEMPLATE_REL, templatePresent: false },
			},
		};
	}
	return {
		semanticAudit: {
			required: true,
			skipped: false,
			templatePresent: true,
			template: RELEASE_AUDIT_TEMPLATE_REL,
			reason: "Mandatory for non-hotfix releases; preflight checks template presence only — dispatch release-audit before cutting",
		},
		check: {
			id: "semantic-release-audit",
			category: "audit",
			status: "pass",
			detail: `template present (${RELEASE_AUDIT_TEMPLATE_REL}); semantic audit is not executed by preflight — dispatch release-audit before cutting`,
			data: { template: RELEASE_AUDIT_TEMPLATE_REL, templatePresent: true, required: true, executed: false },
		},
	};
}

/**
 * Execute all composed release preflight checks in order and return a structured report.
 * Strictly read-only.
 */
export function runPreflight(options, io = {}) {
	const root = resolve(options.root ?? DEFAULT_ROOT);
	const hotfix = Boolean(options.hotfix);
	const noNetwork = Boolean(options.noNetwork);
	const runCommand = io.runCommand ?? defaultRunCommand;
	const exists = io.exists ?? existsSync;
	const readFile = io.readFile ?? ((p) => readFileSync(p, "utf8"));

	const cockpit = checkCockpitHealth({ root, runCommand });
	const prDiscovery = resolveMergedPrsSinceLastTag({ root, runCommand });
	const stragglersCheck =
		prDiscovery.error || prDiscovery.mergedPrs === null
			? {
					id: "open-issue-stragglers",
					category: "issues",
					status: "fail",
					detail: prDiscovery.error ?? "cannot determine merged PRs since last release tag",
				}
			: checkOpenIssueStragglers({
					root,
					sinceTag: prDiscovery.sinceTag,
					mergedPrs: prDiscovery.mergedPrs,
					noNetwork,
					runCommand,
				});
	const audit = checkSemanticAuditStatus({ root, hotfix, exists });

	const checks = [
		cockpit.check,
		...runStaticAndDocGuards({ root, exists, runCommand }),
		checkVersionInventory({ root, readFile }),
		runPrChangelogCoverageCheck({ root, readFile, prDiscovery }),
		checkAllCycleDispositions({ root, readFile, noNetwork, runCommand }),
		stragglersCheck,
		...runSmokeChecks({ root, runCommand }),
		audit.check,
	];

	const passed = checks.filter((c) => c.status === "pass").length;
	const failed = checks.filter((c) => c.status === "fail").length;
	const skipped = checks.filter((c) => c.status === "skip").length;
	const ok = failed === 0;

	return {
		ok,
		exit: ok ? EXIT.OK : EXIT.FAILED,
		root,
		branch: cockpit.branch,
		hotfix,
		noNetwork,
		sinceTag: prDiscovery.sinceTag,
		semanticAudit: audit.semanticAudit,
		summary: {
			total: checks.length,
			passed,
			failed,
			skipped,
		},
		checks,
	};
}

/** Format a human-readable release-preflight summary. */
export function renderHumanReport(report) {
	const lines = [];
	const modeLabel = report.hotfix ? "hotfix" : "normal";
	const netLabel = report.noNetwork ? "offline (--no-network)" : "live";
	lines.push(
		`release-preflight: root=${report.root} branch=${report.branch ?? "<unknown>"} ` +
			`since=${report.sinceTag ?? "<unknown>"} mode=${modeLabel} network=${netLabel}`,
	);

	for (const check of report.checks) {
		const badge = check.status === "pass" ? "PASS" : check.status === "fail" ? "FAIL" : "SKIP";
		const detailLines = String(check.detail ?? "").split("\n");
		lines.push(`  [${badge}] ${check.id}: ${detailLines[0] ?? ""}`);
		for (const extra of detailLines.slice(1)) {
			lines.push(`         ${extra}`);
		}
	}

	const { passed, failed, skipped, total } = report.summary;
	const verdict = report.ok ? "OK" : "FAILED";
	lines.push(
		`release-preflight: ${verdict} — ${passed} passed, ${failed} failed, ${skipped} skipped (${total} total)`,
	);
	lines.push(
		`  coverage: merged PRs enumerated via git log ${report.sinceTag ?? "<last-tag>"}..HEAD --merges (squash/rebase commits without a merge commit are not seen).`,
	);
	if (report.noNetwork) {
		lines.push(
			"  note: --no-network was set; live GitHub checks (friction-dispositions, open-issue-stragglers) were SKIPPED and must run online before cutting a release.",
		);
	}
	return lines;
}

/** Run the release-preflight CLI. Returns exit code (0 ready, 1 failed, 2 usage error). */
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

	const report = runPreflight(parsed.options, io);
	if (parsed.options.json) {
		out(JSON.stringify(report, null, 2));
	} else {
		const sink = report.ok ? out : err;
		for (const line of renderHumanReport(report)) sink(line);
	}
	return report.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exit(main());
}
