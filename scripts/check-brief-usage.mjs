#!/usr/bin/env node
// Purpose: Validate `node scripts/<tool>.mjs …` invocations in dispatch briefs and tracked references
// against each tool's exported `CLI_SPEC` (issue #653).
//
// THE DEFECT (row 246). A dispatch brief or tracked reference restated a script's CLI interface from
// prose instead of quoting its usage (`unknown argument: --label` on `review-record.mjs`), blocking
// the reviewer it dispatched. Nothing compared documented or dispatched `node scripts/<tool>.mjs`
// invocations against the tool's real flags.
//
// ONE DEFINITION (`CLI_SPEC`). Every CLI script under `scripts/*.mjs` exports a declarative
// `CLI_SPEC` beside its `USAGE` constant (verified for parity by tests). This tool extracts every
// `node scripts/<tool>.mjs …` invocation from a file, stdin, or the tracked dispatch-contract corpus
// (`TRACKED_CORPUS`: `.pi/skills`, `.pi/brl-subagent/presets`, `.pi/brl-subagent/templates`) and
// validates its flags, required arguments, modes, and positionals against that tool's `CLI_SPEC`.
//
// FAIL-CLOSED (exit 2). Whenever this tool cannot answer — an unknown script, a script with no
// valid `CLI_SPEC` or usage text, a missing/unreadable file, or an empty corpus — it exits 2,
// never 0.
//
// Exit: 0 clean · 1 invalid flag / missing required flag / mode error · 2 usage or cannot-answer.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TRACKED_CORPUS, collectMarkdown } from "./audit-scratch-instructions.mjs";
import { extractInvocations, isSafeToolName, validateInvocation, validateSpecShape } from "./lib/brief-usage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The checkout this script lives in — default root when `--root` is omitted. */
export const ROOT = join(HERE, "..");

export const EXIT = Object.freeze({ OK: 0, VIOLATIONS: 1, CANNOT_CHECK: 2 });

/** The default corpus scanned in CI — identical to `audit-scratch-instructions.mjs`. */
export const DEFAULT_CORPUS = TRACKED_CORPUS;

export const USAGE = `usage: check-brief-usage.mjs [--root <dir>] [--json] [<file>...]
       check-brief-usage.mjs --stdin [--root <dir>] [--json]

  Validates every \`node scripts/<tool>.mjs …\` invocation against that tool's exported CLI_SPEC.
  With no <file> and no --stdin, scans the tracked dispatch corpus (${DEFAULT_CORPUS.join(", ")}).
  --root   repository root holding scripts/<tool>.mjs (default: this checkout)
  --stdin  read a brief or text from standard input
  --json   emit one structured JSON report on stdout

exit 0 clean · 1 invalid invocation(s) · 2 usage, missing tool, missing CLI_SPEC, or unreadable input`;

export const CLI_SPEC = Object.freeze({
	name: "check-brief-usage.mjs",
	usage: USAGE,
	helpFlags: ["--help", "-h"],
	modes: [
		{
			name: "files",
			optional: ["--root", "--json"],
			valueFlags: ["--root"],
			positional: { min: 0, max: Number.POSITIVE_INFINITY },
		},
		{
			name: "stdin",
			modeFlag: "--stdin",
			optional: ["--root", "--json"],
			valueFlags: ["--root"],
			positional: { min: 0, max: 0 },
		},
	],
});

function describe(error) {
	return error instanceof Error ? error.message : String(error);
}

/** Parse CLI arguments. Returns `{ ok: true, options }` or `{ ok: false, message, help? }`. */
export function parseArgs(argv) {
	const options = { root: ROOT, stdin: false, json: false, files: [] };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--help" || arg === "-h") return { ok: false, message: "", help: true };
		if (arg === "--stdin") {
			options.stdin = true;
			continue;
		}
		if (arg === "--json") {
			options.json = true;
			continue;
		}
		if (arg === "--root") {
			const value = argv[index + 1];
			if (value === undefined || value === "" || value.startsWith("--")) {
				return { ok: false, message: "--root needs a directory path" };
			}
			options.root = resolve(value);
			index += 1;
			continue;
		}
		if (arg.startsWith("--")) {
			return { ok: false, message: `unknown flag: ${arg}` };
		}
		options.files.push(arg);
	}
	if (options.stdin && options.files.length > 0) {
		return { ok: false, message: "--stdin cannot be combined with file arguments" };
	}
	return { ok: true, options };
}

/**
 * Load a tool's `CLI_SPEC` from `<root>/scripts/<tool>`.
 * Returns `{ ok: true, spec }` or `{ ok: false, code, message }` (every failure is exit 2).
 */
export async function createSpecLoader(root) {
	const cache = new Map();
	return async function loadSpec(tool) {
		if (cache.has(tool)) return cache.get(tool);
		if (!isSafeToolName(tool)) {
			const result = { ok: false, code: "unknown-tool", message: `invalid script name: ${tool}` };
			cache.set(tool, result);
			return result;
		}
		const scriptPath = join(root, "scripts", tool);
		if (!existsSync(scriptPath)) {
			const result = {
				ok: false,
				code: "unknown-tool",
				message: `no such tool: scripts/${tool} (looked at ${scriptPath})`,
			};
			cache.set(tool, result);
			return result;
		}
		let mod;
		try {
			mod = await import(pathToFileURL(scriptPath).href);
		} catch (error) {
			const result = {
				ok: false,
				code: "load-failed",
				message: `cannot load scripts/${tool}: ${describe(error)}`,
			};
			cache.set(tool, result);
			return result;
		}
		const shape = validateSpecShape(mod?.CLI_SPEC);
		if (!shape.ok) {
			const result = {
				ok: false,
				code: "missing-spec",
				message: `scripts/${tool} has no valid CLI_SPEC / usage text (${shape.reason})`,
			};
			cache.set(tool, result);
			return result;
		}
		const result = { ok: true, spec: mod.CLI_SPEC };
		cache.set(tool, result);
		return result;
	};
}

/**
 * Check a single text document (`label`, `text`) against `scripts/*.mjs` under `root`.
 * Returns `{ checked, violations, cannotCheck }`.
 */
export async function checkText(text, { label = "<input>", root = ROOT, loadSpec } = {}) {
	const loader = loadSpec ?? (await createSpecLoader(root));
	const invocations = extractInvocations(text);
	const violations = [];
	const cannotCheck = [];

	for (const inv of invocations) {
		const loaded = await loader(inv.tool);
		if (!loaded.ok) {
			cannotCheck.push({
				file: label,
				line: inv.line,
				tool: inv.tool,
				command: inv.raw,
				code: loaded.code,
				message: loaded.message,
			});
			continue;
		}
		const verdict = validateInvocation(inv, loaded.spec);
		if (!verdict.ok) {
			violations.push({
				file: label,
				line: inv.line,
				tool: inv.tool,
				command: inv.raw,
				reasons: verdict.reasons,
				usage: verdict.usage,
			});
		}
	}

	return {
		checked: invocations.length,
		violations,
		cannotCheck,
	};
}

/**
 * Scan a list of files or the default `TRACKED_CORPUS` under `root`.
 */
export async function checkCorpus({ root = ROOT, files = [], corpus = DEFAULT_CORPUS, loadSpec } = {}) {
	const resolvedRoot = resolve(root);
	const loader = loadSpec ?? (await createSpecLoader(resolvedRoot));
	const targets = [];

	if (files.length > 0) {
		for (const rawFile of files) {
			const abs = resolve(rawFile);
			targets.push({ abs, label: rawFile });
		}
	} else {
		for (const dir of corpus) {
			const absDir = join(resolvedRoot, dir);
			let found;
			try {
				found = collectMarkdown(absDir);
			} catch (error) {
				return {
					ok: false,
					exit: EXIT.CANNOT_CHECK,
					files: 0,
					checked: 0,
					violations: [],
					cannotCheck: [
						{
							file: dir,
							line: 0,
							tool: "",
							command: "",
							code: "unreadable-corpus",
							message: `cannot read corpus directory ${absDir} (${describe(error)})`,
						},
					],
				};
			}
			if (found.length === 0) {
				return {
					ok: false,
					exit: EXIT.CANNOT_CHECK,
					files: 0,
					checked: 0,
					violations: [],
					cannotCheck: [
						{
							file: dir,
							line: 0,
							tool: "",
							command: "",
							code: "empty-corpus",
							message: `corpus directory ${absDir} contains no .md files`,
						},
					],
				};
			}
			for (const abs of found) {
				targets.push({ abs, label: relative(resolvedRoot, abs) });
			}
		}
	}

	let totalChecked = 0;
	const violations = [];
	const cannotCheck = [];

	for (const target of targets) {
		let content;
		try {
			content = readFileSync(target.abs, "utf8");
		} catch (error) {
			cannotCheck.push({
				file: target.label,
				line: 0,
				tool: "",
				command: "",
				code: "unreadable-file",
				message: `cannot read ${target.abs} (${describe(error)})`,
			});
			continue;
		}
		const res = await checkText(content, { label: target.label, root: resolvedRoot, loadSpec: loader });
		totalChecked += res.checked;
		violations.push(...res.violations);
		cannotCheck.push(...res.cannotCheck);
	}

	const exit =
		cannotCheck.length > 0 ? EXIT.CANNOT_CHECK : violations.length > 0 ? EXIT.VIOLATIONS : EXIT.OK;

	return {
		ok: exit === EXIT.OK,
		exit,
		files: targets.length,
		checked: totalChecked,
		violations,
		cannotCheck,
	};
}

/** Format human-readable lines for one report. */
export function renderReport(report) {
	const lines = [];
	for (const err of report.cannotCheck) {
		const loc = err.line > 0 ? `${err.file}:${err.line}` : err.file;
		lines.push(`brief-usage: cannot check (${err.code}) at ${loc}: ${err.message}`);
	}
	for (const v of report.violations) {
		lines.push(`brief-usage: ${v.file}:${v.line}: ${v.tool} — ${v.reasons.join("; ")}`);
		lines.push(`  command: ${v.command}`);
		for (const uLine of v.usage.split("\n")) {
			lines.push(`  ${uLine}`);
		}
	}
	if (report.exit === EXIT.OK) {
		lines.push(
			`brief-usage: OK — ${report.files} file(s), ${report.checked} invocation(s) checked, 0 violations`,
		);
	} else if (report.exit === EXIT.VIOLATIONS) {
		lines.push(
			`brief-usage: ${report.violations.length} violation(s) across ${report.files} file(s) (${report.checked} invocation(s) checked)`,
		);
	} else {
		lines.push(
			`brief-usage: cannot check — ${report.cannotCheck.length} error(s) (exit 2; fail-closed)`,
		);
	}
	return lines;
}

/** Run the CLI. Returns the exit code; all I/O flows through `io`. */
export async function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const readStdin = io.readStdin ?? (() => readFileSync(0, "utf8"));

	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		if (parsed.help) {
			out(USAGE);
			return EXIT.OK;
		}
		err(`${USAGE}\n${parsed.message}`);
		return EXIT.CANNOT_CHECK;
	}

	const { options } = parsed;
	let report;
	if (options.stdin) {
		let text;
		try {
			text = readStdin();
		} catch (error) {
			err(`brief-usage: cannot read stdin (${describe(error)})`);
			return EXIT.CANNOT_CHECK;
		}
		const res = await checkText(text, { label: "<stdin>", root: options.root, loadSpec: io.loadSpec });
		const exit =
			res.cannotCheck.length > 0 ? EXIT.CANNOT_CHECK : res.violations.length > 0 ? EXIT.VIOLATIONS : EXIT.OK;
		report = { ok: exit === EXIT.OK, exit, files: 1, ...res };
	} else {
		report = await checkCorpus({ root: options.root, files: options.files, loadSpec: io.loadSpec });
	}

	if (options.json) {
		out(JSON.stringify(report, null, 2));
	} else {
		const sink = report.exit === EXIT.OK ? out : err;
		for (const line of renderReport(report)) sink(line);
	}
	return report.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().then((code) => process.exit(code));
}
