#!/usr/bin/env node
// Purpose: Mechanical spec-evidence verifier and block emitter (issue #659).
//
// Two layers, zero shell execution:
//   1. Static spec-lint (Layer 1) over lines outside `<!-- spec-evidence:begin -->` blocks.
//   2. Declarative `git grep` recomputation (Layer 2) via fixed `spawnSync("git", ...)` argv —
//      checking both `<base>` (negative control: a removal claim must match >0 lines on base) and
//      `HEAD` (exact count / reconciled bucket sum).
//
// Usage:
//   node scripts/spec-evidence.mjs --emit  --id <slug> --expect <n> [--base <ref>] [--buckets <k=v,...>] [--preserve <reason>] -- <git-grep args…>
//   node scripts/spec-evidence.mjs --plan  (<spec-file>… | --diff <base>...<head>) [--json]
//   node scripts/spec-evidence.mjs --check (<spec-file>… | --diff <base>...<head>) [--json]
//
// Exit 0 clean · 1 findings/drift · 2 usage error, unreadable file, unclosed block, unresolvable ref,
// or `git grep` exit >= 2 (cannot check — never conflated with 0 hits).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	CODES,
	EXIT,
	InputError,
	SCOPE,
	checkSpec,
	formatGrepTokens,
	parseGrepTokens,
	renderBlock,
} from "./lib/spec-evidence.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The checkout this script lives in — default git root when not overridden by `io.root`. */
export const ROOT = join(HERE, "..");
export const DEFAULT_BASE = "dev";
export const SPEC_DIFF_PATTERN = ".development/investigations/*spec*.md";

export const USAGE =
	"usage: spec-evidence.mjs\n" +
	"  --emit  --id <slug> --expect <n> [--base <ref>] [--buckets <k=v,...>] [--preserve <reason>] -- <git-grep args…>\n" +
	"  --plan  (<spec-file>… | --diff <base>...<head>) [--json]\n" +
	"  --check (<spec-file>… | --diff <base>...<head>) [--json]";

/**
 * The CLI surface `check-brief-usage.mjs` validates references against (#653). Every mode the usage
 * text advertises is declared here; the `--emit` git-grep arguments are passthrough, not flags.
 */
export const CLI_SPEC = Object.freeze({
	name: "spec-evidence.mjs",
	usage: USAGE,
	modes: [
		{
			name: "emit",
			modeFlag: "--emit",
			required: ["--id", "--expect"],
			optional: ["--base", "--buckets", "--preserve"],
			valueFlags: ["--id", "--expect", "--base", "--buckets", "--preserve"],
			positional: { min: 0, max: 0 },
			allowPassthrough: true,
			requirePassthrough: true,
		},
		{
			name: "plan",
			modeFlag: "--plan",
			optional: ["--diff", "--json"],
			valueFlags: ["--diff"],
			positional: { min: 0, max: Number.POSITIVE_INFINITY },
		},
		{
			name: "check",
			modeFlag: "--check",
			optional: ["--diff", "--json"],
			valueFlags: ["--diff"],
			positional: { min: 0, max: Number.POSITIVE_INFINITY },
		},
	],
});

export { CODES, EXIT, SCOPE };

function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}

/** Count non-empty output lines from `git grep`. */
export function countMatchLines(stdout) {
	if (!stdout) return 0;
	let count = 0;
	for (const line of String(stdout).split("\n")) {
		if (line !== "") count += 1;
	}
	return count;
}

// ---------------------------------------------------------------------------
// Git probe (sole IO seam; tests replace `io.probe` for unit tests or pass a temp repo `io.root`)
// ---------------------------------------------------------------------------

/**
 * Build the git-backed probe for `root`. Never spawns a shell: every call is `spawnSync("git", ...)`.
 * `git grep` exit 0 = matches found, exit 1 = zero matches, exit >= 2 = broken regex/pathspec/error
 * (throws `InputError` → CLI exit 2, never conflated with 0 hits).
 */
export function createGrepProbe(root) {
	const runGit = (args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

	return {
		root,
		resolveCommit(ref) {
			const res = runGit(["rev-parse", "--verify", `${ref}^{commit}`]);
			if (res.error) throw new InputError(`cannot run git (${describeError(res.error)})`);
			if (res.status !== 0) {
				const reason = (res.stderr ?? "").trim().split("\n")[0] || "unknown ref";
				throw new InputError(`cannot resolve git ref "${ref}": ${reason}`);
			}
			return res.stdout.trim();
		},
		countGrep(gitArgs) {
			const res = runGit(gitArgs);
			if (res.error) throw new InputError(`cannot run git grep (${describeError(res.error)})`);
			if (res.status === 0) return countMatchLines(res.stdout);
			if (res.status === 1) return 0;
			const reason = (res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`;
			throw new InputError(`git grep failed (exit ${res.status}): ${reason}`);
		},
		changedSpecs(range) {
			const res = runGit(["diff", "--name-only", "--diff-filter=AM", range, "--", SPEC_DIFF_PATTERN]);
			if (res.error) throw new InputError(`cannot run git diff (${describeError(res.error)})`);
			if (res.status !== 0) {
				const reason = (res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`;
				throw new InputError(`git diff failed for range "${range}": ${reason}`);
			}
			return res.stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0);
		},
	};
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const MODE_FLAGS = new Map([
	["--emit", "emit"],
	["--plan", "plan"],
	["--check", "check"],
]);

const VALUE_FLAGS = new Map([
	["--id", "id"],
	["--base", "base"],
	["--expect", "expect"],
	["--buckets", "buckets"],
	["--preserve", "preserve"],
	["--diff", "diff"],
]);

/** Parse CLI argv into `{ ok: true, options }` or `{ ok: false, message }`. */
export function parseArgs(argv) {
	const options = {
		mode: "",
		id: "",
		base: "",
		expect: "",
		buckets: "",
		preserve: "",
		diff: "",
		json: false,
		files: [],
		grepArgs: [],
	};
	const modes = [];

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			options.grepArgs = argv.slice(i + 1);
			break;
		}
		if (arg === "--json") {
			options.json = true;
			continue;
		}
		const mode = MODE_FLAGS.get(arg);
		if (mode !== undefined) {
			modes.push(mode);
			continue;
		}
		const key = VALUE_FLAGS.get(arg);
		if (key !== undefined) {
			const next = argv[i + 1];
			if (next === undefined || next === "" || next.startsWith("--")) {
				return { ok: false, message: `${arg} requires a value` };
			}
			options[key] = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--")) {
			return { ok: false, message: `unknown flag: ${arg}` };
		}
		options.files.push(arg);
	}

	if (modes.length !== 1) {
		return { ok: false, message: modes.length === 0 ? "one of --emit, --plan, --check is required" : "one mode at a time" };
	}
	options.mode = modes[0];

	if (options.mode === "emit") {
		if (options.id === "") return { ok: false, message: "--emit requires --id <slug>" };
		if (!/^[a-z0-9][a-z0-9._-]*$/.test(options.id)) {
			return { ok: false, message: `invalid --id "${options.id}" — must be a lowercase slug` };
		}
		if (options.expect === "" || !/^\d+$/.test(options.expect)) {
			return { ok: false, message: "--emit requires --expect <non-negative-integer>" };
		}
		if (options.diff !== "" || options.files.length > 0) {
			return { ok: false, message: "--emit takes no spec files or --diff" };
		}
		if (options.grepArgs.length === 0) {
			return { ok: false, message: '--emit requires git grep arguments after "--"' };
		}
		return { ok: true, options };
	}

	// --plan or --check
	if (options.grepArgs.length > 0 || options.id !== "" || options.expect !== "" || options.buckets !== "" || options.preserve !== "") {
		return { ok: false, message: `--${options.mode} does not accept --emit options` };
	}
	if (options.diff !== "" && options.files.length > 0) {
		return { ok: false, message: `pass either spec file path(s) or --diff <range>, not both` };
	}
	if (options.diff === "" && options.files.length === 0) {
		return { ok: false, message: `--${options.mode} requires at least one <spec-file> or --diff <base>...<head>` };
	}
	return { ok: true, options };
}

function parseBucketsFlag(raw, expect) {
	if (raw === "") return { ok: true, buckets: null };
	const parts = raw
		.split(/[·,]/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	if (parts.length === 0) return { ok: false, message: "--buckets cannot be empty" };
	const entries = [];
	const seen = new Set();
	for (const part of parts) {
		const match = /^([a-z0-9][a-z0-9._-]*)=(\d+)$/i.exec(part);
		if (match === null) return { ok: false, message: `invalid --buckets entry "${part}" — expected "<label>=<n>"` };
		const label = match[1];
		if (seen.has(label.toLowerCase())) return { ok: false, message: `duplicate bucket label "${label}"` };
		seen.add(label.toLowerCase());
		entries.push({ label, count: Number(match[2]) });
	}
	const sum = entries.reduce((acc, item) => acc + item.count, 0);
	if (sum !== expect) return { ok: false, message: `bucket sum ${sum} does not equal --expect ${expect}` };
	return { ok: true, buckets: entries };
}

// ---------------------------------------------------------------------------
// Mode runners
// ---------------------------------------------------------------------------

function runEmit(options, probe, out, err) {
	const expect = Number(options.expect);
	const bucketsParsed = parseBucketsFlag(options.buckets, expect);
	if (!bucketsParsed.ok) {
		err(`spec-evidence: ${bucketsParsed.message}`);
		return EXIT.USAGE;
	}
	if (options.preserve !== "") {
		const words = options.preserve.trim().split(/\s+/).filter(Boolean);
		if (words.length < 2 || !words.some((w) => /[A-Za-z]{3,}/.test(w))) {
			err('spec-evidence: --preserve requires a substantive reason (>=2 words, one >=3 letters)');
			return EXIT.USAGE;
		}
	}

	const grepParsed = parseGrepTokens(options.grepArgs);
	if (!grepParsed.ok) {
		err(`spec-evidence [${grepParsed.code}]: ${grepParsed.detail}`);
		return EXIT.FINDING;
	}

	const baseRef = options.base === "" ? DEFAULT_BASE : options.base;
	const baseSha = probe.resolveCommit(baseRef);
	const baseHits = probe.countGrep(grepParsed.parsed.gitArgsFor(baseSha));

	if (expect === 0 && baseHits === 0 && options.preserve === "") {
		err(
			`spec-evidence [${CODES.vacuousBaseControl}]: --expect 0 but base ${baseRef} (${baseSha.slice(0, 7)}) also has 0 hits — removal check cannot fail (pass --preserve "<reason>" only for a pre-existing invariant)`,
		);
		return EXIT.FINDING;
	}

	const headHits = probe.countGrep(grepParsed.parsed.gitArgsFor("HEAD"));
	const block = renderBlock({
		id: options.id,
		base: baseSha,
		grep: formatGrepTokens(options.grepArgs),
		baseHits,
		expect,
		buckets: bucketsParsed.buckets,
		preserve: options.preserve.trim(),
	});

	if (options.json) {
		out(JSON.stringify({ ok: true, id: options.id, base: baseSha, baseHits, headHits, expect, block }, null, 2));
	} else {
		out(block);
		if (headHits !== expect) {
			err(`spec-evidence: note — HEAD currently has ${headHits} hits (block declares expect: ${expect})`);
		}
	}
	return EXIT.OK;
}

function formatFinding(file, finding) {
	const where = finding.line === undefined ? file : `${file}:${finding.line}`;
	const idPart = finding.id ? ` (${finding.id})` : "";
	return `spec-evidence: ${where} [${finding.code}]${idPart}: ${finding.detail}`;
}

function runCheckOrPlan(options, probe, root, out, err) {
	const mode = options.mode;
	const targets = options.diff !== "" ? probe.changedSpecs(options.diff) : options.files;

	if (options.diff !== "" && targets.length === 0) {
		if (options.json) {
			out(JSON.stringify({ ok: true, mode, exit: EXIT.OK, files: [], blocks: 0, findings: [] }, null, 2));
		} else {
			out(`spec-evidence: no spec files changed in ${options.diff} — nothing to check`);
			out(`spec-evidence: ${SCOPE}`);
		}
		return EXIT.OK;
	}

	let worstExit = EXIT.OK;
	let totalBlocks = 0;
	const allFindings = [];
	const fileSummaries = [];

	for (const file of targets) {
		const absPath = resolve(root, file);
		let content;
		try {
			content = readFileSync(absPath, "utf8");
		} catch (failure) {
			throw new InputError(`cannot read ${absPath}: ${describeError(failure)}`);
		}

		const verdict = checkSpec(
			content,
			(block) => {
				const baseSha = probe.resolveCommit(block.base);
				const baseHits = probe.countGrep(block.grep.gitArgsFor(baseSha));
				const headHits = mode === "check" ? probe.countGrep(block.grep.gitArgsFor("HEAD")) : null;
				return { baseHits, headHits };
			},
			{ mode },
		);

		totalBlocks += verdict.blocks;
		if (verdict.exit === EXIT.USAGE) worstExit = EXIT.USAGE;
		else if (verdict.exit === EXIT.FINDING && worstExit === EXIT.OK) worstExit = EXIT.FINDING;

		for (const finding of verdict.findings) {
			allFindings.push({ file, ...finding });
		}
		fileSummaries.push({ file, blocks: verdict.blocks, findings: verdict.findings.length });
	}

	if (options.json) {
		out(
			JSON.stringify(
				{
					ok: worstExit === EXIT.OK,
					mode,
					exit: worstExit,
					files: fileSummaries,
					blocks: totalBlocks,
					findings: allFindings,
					scope: SCOPE,
				},
				null,
				2,
			),
		);
		return worstExit;
	}

	for (const finding of allFindings) {
		out(formatFinding(finding.file, finding));
	}
	if (worstExit === EXIT.OK) {
		const deferred = mode === "plan" ? " (HEAD check deferred: --plan)" : "";
		out(`spec-evidence: clean — ${targets.length} file(s), ${totalBlocks} block(s) verified${deferred}`);
	} else if (worstExit === EXIT.FINDING) {
		out(`spec-evidence: ${allFindings.length} finding(s) across ${targets.length} file(s)`);
	}
	out(`spec-evidence: ${SCOPE}`);
	return worstExit;
}

/** Run one CLI invocation. Returns exit code (0 clean, 1 findings, 2 usage/cannot-check). */
export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const root = io.root ?? ROOT;
	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		err(`${USAGE}\n${parsed.message}`);
		return EXIT.USAGE;
	}
	try {
		const probe = io.probe ?? createGrepProbe(root);
		if (parsed.options.mode === "emit") return runEmit(parsed.options, probe, out, err);
		return runCheckOrPlan(parsed.options, probe, root, out, err);
	} catch (failure) {
		if (failure instanceof InputError) {
			err(`spec-evidence: ${describeError(failure)}`);
			return EXIT.USAGE;
		}
		throw failure;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main());
