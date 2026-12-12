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
//   exit 0  clean, one summary line with section/version counts and branch status
//   exit 1  one line per problem on stderr, each naming the offending heading/line
//   exit 2  usage error, unreadable file, unparsable package.json, or unanswerable branch
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkChangelog, parseSections } from "./lib/changelog.mjs";

export const USAGE =
	"usage: check-changelog.mjs [--branch <name>] [--changelog <path>] [--package <path>]";

export const CLI_SPEC = Object.freeze({
	name: "check-changelog.mjs",
	usage: USAGE,
	modes: [
		{
			name: "check",
			optional: ["--branch", "--changelog", "--package"],
			valueFlags: ["--branch", "--changelog", "--package"],
			positional: { min: 0, max: 0 },
		},
	],
});

/** Parse CLI arguments. Returns `{ ok: true, opts }` or `{ ok: false, message }`. */
export function parseArgs(argv) {
	const opts = {
		branch: undefined,
		changelogPath: "CHANGELOG.md",
		packagePath: "package.json",
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--branch" || arg === "--changelog" || arg === "--package") {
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

	return { ok: true, opts };
}

/** Run the changelog guard. Returns exit code (0 clean, 1 rule failure, 2 usage/input error). */
export function main(
	argv = process.argv.slice(2),
	{ root = process.cwd(), log = console.log, error = console.error } = {},
) {
	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		error(`${USAGE}\n${parsed.message}`);
		return 2;
	}
	const { branch, changelogPath, packagePath } = parsed.opts;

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

	if (problems.length > 0) {
		for (const problem of problems) {
			error(`changelog [${problem.code}]: ${problem.message}`);
		}
		return 1;
	}

	const branchNote = branch ? `branch ${branch}` : "branch: unchecked — pass --branch";
	log(`changelog: ${sections.length} sections, ${versionCount} versions — clean (${branchNote})`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main());
