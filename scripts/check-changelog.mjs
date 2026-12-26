#!/usr/bin/env node
// Purpose: Validates CHANGELOG.md against pi's release-heading format and the dev/main branch
// policy (issue #663).
//
// Shape (issue #490): the body lives in `main(argv, io)` and nothing executes at import time, so
// `scripts/__tests__/check-changelog.test.ts` can import it directly (test-budget floor check).
//
// Branch handling: when `--branch` is omitted, rules 1–5 still run and the branch rule is
// explicitly reported as unchecked (`branch: unchecked — pass --branch`), because a detached HEAD
// (e.g. a review worktree) is a legitimate state and a guard must say when it did not check a
// dimension rather than guessing. Passing `--branch` with an empty or missing value is exit 2.
//
// Usage:
//   node scripts/check-changelog.mjs [--branch <name>] [--changelog <path>] [--package <path>]
//                                    [--since-tag <tag> | --no-immutability]
//   exit 0  clean, one summary line with section/version counts, branch status, and immutability status
//   exit 1  one line per problem on stderr, each naming the offending heading/line
//   exit 2  usage error, unreadable file, unparsable package.json, or unanswerable branch/tag
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	checkChangelog,
	checkReleasedImmutability,
	parseSections,
	selectNewestReleaseTag,
} from "./lib/changelog.mjs";

export const USAGE =
	"usage: check-changelog.mjs [--branch <name>] [--changelog <path>] [--package <path>] " +
	"[--since-tag <tag> | --no-immutability]";

export const CLI_SPEC = Object.freeze({
	name: "check-changelog.mjs",
	usage: USAGE,
	modes: [
		{
			name: "check",
			exclusive: [["--since-tag", "--no-immutability"]],
			optional: ["--branch", "--changelog", "--package", "--since-tag", "--no-immutability"],
			valueFlags: ["--branch", "--changelog", "--package", "--since-tag"],
			positional: { min: 0, max: 0 },
		},
	],
});

/** Git IO seam for released-section immutability checks — injectable in unit tests. */
export function createGitChangelogProbe(root) {
	const runGit = (args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
	return {
		isGitRepo() {
			const res = runGit(["rev-parse", "--is-inside-work-tree"]);
			return !res.error && res.status === 0 && res.stdout.trim() === "true";
		},
		listReleaseTags() {
			const res = runGit(["tag", "--list", "v*.*.*"]);
			if (res.error) throw new Error(`git tag failed: ${res.error.message}`);
			if (res.status !== 0) {
				const reason = (res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`;
				throw new Error(`git tag --list failed (${reason})`);
			}
			return res.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);
		},
		readFileAtTag(tag, filePath = "CHANGELOG.md") {
			const res = runGit(["show", `${tag}:${filePath}`]);
			if (res.error) throw new Error(`git show ${tag}:${filePath} failed: ${res.error.message}`);
			if (res.status !== 0) {
				const reason = (res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`;
				throw new Error(`cannot read ${tag}:${filePath} (${reason})`);
			}
			return res.stdout;
		},
	};
}

/** Parse CLI arguments. Returns `{ ok: true, opts }` or `{ ok: false, message }`. */
export function parseArgs(argv) {
	const opts = {
		branch: undefined,
		changelogPath: "CHANGELOG.md",
		packagePath: "package.json",
		sinceTag: undefined,
		noImmutability: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-immutability") {
			opts.noImmutability = true;
			continue;
		}
		if (arg === "--branch" || arg === "--changelog" || arg === "--package" || arg === "--since-tag") {
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				return { ok: false, message: `${arg} requires a value` };
			}
			i++;
			if (arg === "--branch") {
				const trimmed = next.trim();
				if (trimmed.length === 0) {
					return { ok: false, message: "--branch value cannot be empty" };
				}
				opts.branch = trimmed;
			} else if (arg === "--since-tag") {
				const trimmed = next.trim();
				if (trimmed.length === 0) {
					return { ok: false, message: "--since-tag value cannot be empty" };
				}
				opts.sinceTag = trimmed;
			} else if (arg === "--changelog") {
				opts.changelogPath = next;
			} else {
				opts.packagePath = next;
			}
			continue;
		}
		if (arg.startsWith("--")) {
			return { ok: false, message: `unknown flag: ${arg}` };
		}
		return { ok: false, message: `unexpected argument: ${arg}` };
	}

	if (opts.noImmutability && opts.sinceTag !== undefined) {
		return { ok: false, message: "--since-tag and --no-immutability are mutually exclusive" };
	}

	return { ok: true, opts };
}

/** Run the changelog guard. Returns exit code (0 clean, 1 rule failure, 2 usage/input error). */
export function main(
	argv = process.argv.slice(2),
	{ root = process.cwd(), log = console.log, error = console.error, gitProbe } = {},
) {
	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		error(`${USAGE}\n${parsed.message}`);
		return 2;
	}
	const { branch, changelogPath, packagePath, sinceTag, noImmutability } = parsed.opts;

	const resolvedChangelog = resolve(root, changelogPath);
	let changelogText;
	try {
		changelogText = readFileSync(resolvedChangelog, "utf8");
	} catch (failure) {
		error(`cannot read changelog (${resolvedChangelog}): ${failure instanceof Error ? failure.message : String(failure)}`);
		return 2;
	}

	const resolvedPackage = resolve(root, packagePath);
	let pkgVersion;
	try {
		const rawPkg = readFileSync(resolvedPackage, "utf8");
		const pkg = JSON.parse(rawPkg);
		if (!pkg || typeof pkg !== "object" || typeof pkg.version !== "string" || pkg.version.trim().length === 0) {
			error(`invalid package.json (${resolvedPackage}): missing non-empty string "version"`);
			return 2;
		}
		pkgVersion = pkg.version.trim();
	} catch (failure) {
		error(`cannot parse package.json (${resolvedPackage}): ${failure instanceof Error ? failure.message : String(failure)}`);
		return 2;
	}

	const sections = parseSections(changelogText);
	const versionCount = sections.filter((s) => s.version !== null).length;
	const { problems } = checkChangelog(changelogText, { version: pkgVersion, branch });

	let immutabilityNote;
	if (noImmutability) {
		immutabilityNote = "immutability: skipped (--no-immutability)";
	} else {
		const probe = gitProbe ?? createGitChangelogProbe(root);
		let targetTag = sinceTag;
		if (targetTag === undefined) {
			if (!probe.isGitRepo()) {
				immutabilityNote = "immutability: unchecked — not a git repository";
			} else {
				let tags;
				try {
					tags = probe.listReleaseTags();
				} catch (failure) {
					error(
						`cannot list release tags (${root}): ${failure instanceof Error ? failure.message : String(failure)}`,
					);
					return 2;
				}
				targetTag = selectNewestReleaseTag(tags);
				if (targetTag === null) {
					immutabilityNote = "immutability: unchecked — no v*.*.* git tags";
				}
			}
		}

		if (targetTag !== undefined && targetTag !== null) {
			let baselineText;
			try {
				baselineText = probe.readFileAtTag(targetTag, "CHANGELOG.md");
			} catch (failure) {
				error(
					`cannot read baseline changelog at ${targetTag}: ${failure instanceof Error ? failure.message : String(failure)}`,
				);
				return 2;
			}
			const immutability = checkReleasedImmutability(changelogText, baselineText, { tag: targetTag });
			problems.push(...immutability.problems);
			immutabilityNote = `immutable since ${targetTag}`;
		}
	}

	if (problems.length > 0) {
		for (const problem of problems) {
			error(`changelog [${problem.code}]: ${problem.message}`);
		}
		return 1;
	}

	const branchNote = branch ? `branch ${branch}` : "branch: unchecked — pass --branch";
	log(`changelog: ${sections.length} sections, ${versionCount} versions — clean (${branchNote}) [${immutabilityNote}]`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main());
