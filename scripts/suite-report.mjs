#!/usr/bin/env node
// Purpose: the suite report's producer and marker — `--capture` runs the suite into the private root,
// `--mark` records which tree the bytes describe (issue #513).
//
// Why a producer exists at all: `vitest --reporter=json` records no commit, no dirty flag, no tree. A
// report is therefore evidence about *some* run, and the gate that reads it cannot tell whether that run
// was this tree. #513's rule is that provenance must have a producer and must be optional — requiring a
// sidecar unconditionally would break both gates the day the sidecar was introduced — so this file is
// the producer, and it is the only one. The reader (`scripts/lib/suite-report.mjs`) refuses a MISMATCH,
// accepts a dirty tree with the label `unattributed (dirty tree)`, and accepts an absent sidecar with
// the label `provenance: absent`.
//
//   node scripts/suite-report.mjs --capture [--label <text>] [--root <path>]
//   node scripts/suite-report.mjs --mark <report>            [--root <path>]
//
// `--capture` is a convenience, and the ONE command that makes the default path carry provenance: it
// runs `npx vitest run --reporter=json --outputFile=<root>/reports/<head>.json` and then marks it, so a
// capture never lands somewhere the gate has to guess about. Nothing else depends on it — `--mark`
// on a report captured by hand is the same operation, and the gate reads whatever the two produce.
//
// A CAPTURE REFUSES A DIRTY TREE (#626). It used to read `dirty: true`, record it, and exit 0 with a
// report the reader labels `unattributed (dirty tree)` — a success line for an artifact that cannot name
// the tree it measured. The rule the issue states is one predicate per tool: if the input is not the thing
// the output claims to describe, exit non-zero with a named reason. So the predicate is the working tree,
// the refusal is `dirty-tree` BEFORE the suite runs (nothing is measured, no report is written), and the
// message names the head, the dirty paths and the fix. `--mark` deliberately stays permissive: #513 fixes
// that a hand-captured report may exist, and a refusal there would break the documented degrade — but its
// success line now names the head and the dirty flag it recorded.
//
// `--label` is a HUMAN annotation for the capture line only. It is deliberately not written into the
// sidecar: the sidecar is `{head, dirty, capturedAt}` — a statement about the tested TREE — and a run
// label is a statement about the run. Two kinds of claim in one record is how a record starts lying.
//
// THE ROOT IS NOT A FALLBACK. Both modes go through `scripts/lib/scratch-root.mjs`: the root must pass
// the #512 predicate (0700, ours, no writable ancestor, and not `tmpfs` on Linux), and the report and
// its sidecar are written inside it. A refusal names the code; there is no path here that writes to a
// system temp directory.
//
// THAT APPLIES TO `--mark`'s REPORT TOO, and it is the one place the requirement surprised a conductor
// (#520): `--mark <report>` refuses a report whose DIRECTORY is not at or below the private root, which
// means a report at `/tmp/report.json` is refused `outside-root` (or `tmpfs` on a tmpfs `/tmp`), and a
// 0755 root is refused `root-mode`. That is one policy, not two: a sidecar says "these bytes describe this
// tree", and a claim is only as private as the file beside it. The fix is always the same and the message
// names it — `--root <valid root>`, or copy the report under `<root>/reports` and mark it there.
//
// ONE MODE FOR BOTH FILES. `vitest --outputFile` writes the report `0644` and the sidecar lands `0600`
// inside the 0700 root. Nothing leaks through the root, but the mode travels with the file when the root
// does not (a copy, a tarball, a CI artifact), so `--mark` sets the report to `0600` as well (#520).
//
// Exit: 0 ok · 1 a named refusal (the code is in the message) · 2 usage.
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InputError } from "./lib/handoff-claims.mjs";
import { FILE_MODE, CODES as SCRATCH_CODES, atomicReplace, defaultRoot, ensureDir, ensureRoot, validateDir } from "./lib/scratch-root.mjs";
import { CODES, PROVENANCE_SUFFIX, REPORTS_DIR_NAME, ReportError, provenanceRecord, readSuiteReport } from "./lib/suite-report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The checkout this script lives in — `git` runs here, never in a hard-coded cockpit path. */
export const ROOT = join(HERE, "..");

export const EXIT = Object.freeze({ OK: 0, REFUSED: 1, USAGE: 2 });

export const USAGE = `usage: suite-report.mjs --capture [--label <text>] [--root <path>] [-- <vitest args>]
       suite-report.mjs --mark <report> [--root <path>]

  --capture   run the suite into <root>/reports/<head>.json and mark it; a DIRTY tree is
              refused (dirty-tree), because a report must name the tree it measured
  --mark      write <report>${PROVENANCE_SUFFIX} = {head, dirty, capturedAt}

  <root> defaults to ~/.cache/brl-subagent (the private root, mode 0700, not tmpfs).
  --mark's <report> must have its DIRECTORY at or below that root: a report at /tmp/x.json is
  refused (outside-root / tmpfs) and a 0755 root is refused (root-mode). Fix: pass
  --root <valid root>, or copy the report under <root>/reports and mark it there.
  exit 0 ok · 1 a named refusal · 2 usage`;

export const CLI_SPEC = Object.freeze({
	name: "suite-report.mjs",
	usage: USAGE,
	modes: [
		{
			name: "capture",
			modeFlag: "--capture",
			optional: ["--label", "--root"],
			valueFlags: ["--label", "--root"],
			positional: { min: 0, max: 0 },
			allowPassthrough: true,
		},
		{
			name: "mark",
			modeFlag: "--mark",
			optional: ["--root"],
			valueFlags: ["--root"],
			positional: { min: 1, max: 1 },
		},
	],
});

function describe(error) {
	return error instanceof Error ? error.message : String(error);
}

/** `{ ok: true, options }` or `{ ok: false, message }` — never throws, never exits. */
export function parseArgs(argv) {
	const options = { command: "", report: "", root: defaultRoot(), label: "", extra: [] };
	const positional = [];
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--") {
			options.extra = argv.slice(index + 1);
			break;
		}
		if (argument === "--capture" || argument === "--mark") {
			if (options.command !== "") return { ok: false, message: "one of --capture, --mark is required, and only one" };
			options.command = argument.slice(2);
			continue;
		}
		if (argument === "--root" || argument === "--label") {
			const value = argv[index + 1];
			if (value === undefined || value === "") return { ok: false, message: `${argument} needs a value` };
			options[argument.slice(2)] = value;
			index += 1;
			continue;
		}
		if (argument.startsWith("--")) return { ok: false, message: `unknown flag: ${argument}` };
		positional.push(argument);
	}
	if (options.command === "") return { ok: false, message: "one of --capture, --mark is required" };
	if (options.command === "mark") {
		if (positional.length !== 1) return { ok: false, message: "--mark takes exactly one report path" };
		options.report = positional[0];
	} else if (positional.length !== 0) {
		return { ok: false, message: `--capture takes no positional arguments (got ${positional.join(" ")})` };
	}
	return { ok: true, options };
}

// ---------------------------------------------------------------------------
// Git — the tested tree, from the checkout
// ---------------------------------------------------------------------------

const git = (repo, args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });

/** `{ head, dirty, paths }` from one checkout. A git that cannot answer is a refusal, never a guessed tree. */
export function testedTree(repo, { run = git } = {}) {
	const head = run(repo, ["rev-parse", "HEAD"]);
	if (head.error || head.status !== 0) {
		throw new ReportError(
			CODES.GIT_UNAVAILABLE,
			`cannot resolve HEAD in ${repo} (${(head.stderr ?? "").trim().split("\n")[0] || describe(head.error)}) — provenance needs the tested commit, and an unrecorded tree is not a guess this tool makes`,
		);
	}
	const status = run(repo, ["status", "--porcelain"]);
	if (status.error || status.status !== 0) {
		throw new ReportError(CODES.GIT_UNAVAILABLE, `cannot read the working tree of ${repo} — the dirty flag is part of the record`);
	}
	const paths = dirtyPaths(status.stdout);
	return { head: String(head.stdout).trim(), dirty: paths.length > 0, paths };
}

/**
 * The paths a `git status --porcelain` answer names, one per entry, in git's own order. The status columns
 * are dropped (they are the KIND of change, not the subject) and a rename reports the DESTINATION, which is
 * the path that exists now — the one a reader can act on (`git status` prints `old -> new`).
 */
export function dirtyPaths(status) {
	return String(status)
		.split("\n")
		.map((line) => line.replace(/\s+$/, ""))
		.filter((line) => line !== "")
		.map((line) => {
			const entry = line.slice(3);
			const arrow = entry.lastIndexOf(" -> ");
			return arrow === -1 ? entry : entry.slice(arrow + 4);
		});
}

/** How many dirty paths a refusal names before it counts the rest — a message, not a dump. */
export const DIRTY_PATHS_SHOWN = 10;

/**
 * The `dirty-tree` refusal (#626), as one sentence: the cause, the head, the paths, and the fix. It is
 * exported because the message IS the deliverable — a refusal a reader cannot act on is the same defect as
 * a success line that names nothing.
 */
export function dirtyTreeRefusal(head, paths) {
	const shown = paths.slice(0, DIRTY_PATHS_SHOWN);
	const more = paths.length > shown.length ? `, +${paths.length - shown.length} more` : "";
	return (
		`refusing to capture at ${head}: the working tree has ${paths.length} uncommitted path(s) (${shown.join(", ")}${more}) ` +
		"— nothing was run and no report was written; commit or stash first, because a report must name the tree it measured"
	);
}

// ---------------------------------------------------------------------------
// The two operations
// ---------------------------------------------------------------------------

/**
 * The fix every `--mark` refusal names, in one spelling: the constraint is a single policy, so the repair is
 * a single sentence. "It worked yesterday" is the report this exists to prevent (#520) — a conductor who
 * could not tell a tmpfs from a mode from a containment fault had no move to make.
 */
export const MARK_FIX =
	"a report and its sidecar live at or below the private root; pass --root <valid root>, or copy the report under <root>/reports and mark it there";

/**
 * The refusal for a directory that cannot hold the sidecar. `outside-root` IS a containment statement, so it
 * keeps the containment wording. `root-mode` and `tmpfs` are verdicts about the ROOT ITSELF, and the
 * containment template applied to them read `<root> is not a directory inside <root>` — true,
 * self-referential, and silent about what actually failed (#520). Those branches say what failed instead.
 */
export function markRefusal(dir, { root, code, message }) {
	const detail = `(${code}: ${message})`;
	if (code === SCRATCH_CODES.OUTSIDE_ROOT) return `${dir} is not a directory inside ${root} ${detail} — ${MARK_FIX}`;
	return `cannot mark a report in ${dir} ${detail} — ${MARK_FIX}`;
}

/**
 * Write the provenance sidecar beside `reportPath`: `{head, dirty, capturedAt}`, atomically, inside the
 * private root. The report is validated first — a sidecar is a claim that these bytes came from this
 * tree, and a file that is not a report has nothing to claim. Returns the record it wrote.
 */
export function markReport(reportPath, options = {}) {
	const { root = defaultRoot(), repo = ROOT, now = () => new Date().toISOString(), run } = options;
	const path = resolve(reportPath);
	const report = readSuiteReport(path);
	const tree = testedTree(repo, run === undefined ? {} : { run });
	const record = { head: tree.head, dirty: tree.dirty, capturedAt: now() };
	const ensured = validateDir(dirname(path), { root });
	if (!ensured.ok) throw new ReportError(ensured.code, markRefusal(dirname(path), { root, code: ensured.code, message: ensured.message }));
	const written = atomicReplace(dirname(path), `${path}${PROVENANCE_SUFFIX}`, provenanceRecord(record), { root });
	if (!written.ok) throw new ReportError(written.code, written.message);
	// The sidecar lands 0600 inside a 0700 root; `vitest --outputFile` writes the report 0644. Contained, so
	// no leak — but one record in two modes is a distinction nobody asked for, and the mode travels with
	// the file whenever the root does not. Both files, one mode (#520).
	chmodSync(path, FILE_MODE);
	// Re-read what landed instead of reusing the in-memory report: that object was read BEFORE the sidecar
	// existed, so its label says `provenance: absent` and the capture line would report a label the file on
	// disk does not carry. Reading it back is also what the gate will do, which is the claim being made.
	return { path, sidecar: written.path, record, report: readSuiteReport(path) };
}

/**
 * `npx vitest run --reporter=json --outputFile=<root>/reports/<head>.json`, then mark it. A RED suite is
 * not a capture failure: exit 1 with a written report is a legitimate report (it is what a `2840 of
 * 2842` run looks like), so the suite's exit status is reported and the file is validated on its own.
 *
 * A DIRTY tree is a capture failure, and it is refused BEFORE the run (#626): the report's name is its
 * head, so a tree that is not a commit produces a file whose name answers the one question the gate asks.
 */
export function captureReport(options = {}) {
	const {
		root = defaultRoot(),
		repo = ROOT,
		label = "",
		extra = [],
		now = () => new Date().toISOString(),
		run = (command, args, spawnOptions) => spawnSync(command, args, spawnOptions),
	} = options;
	const ensuredRoot = ensureRoot(root);
	if (!ensuredRoot.ok) throw new ReportError(ensuredRoot.code, ensuredRoot.message);
	const tree = testedTree(repo);
	// REFUSE BEFORE ANY SIDE EFFECT (#626): nothing was run, no report was written, and the report directory is
	// not created for a run that will not happen.
	if (tree.dirty) throw new ReportError(CODES.DIRTY_TREE, dirtyTreeRefusal(tree.head, tree.paths));
	const ensuredDir = ensureDir(join(root, REPORTS_DIR_NAME), { root });
	if (!ensuredDir.ok) throw new ReportError(ensuredDir.code, ensuredDir.message);
	const path = join(ensuredDir.dir, `${tree.head}.json`);
	const result = run("npx", ["vitest", "run", "--reporter=json", `--outputFile=${path}`, ...extra], { cwd: repo, encoding: "utf8" });
	if (result.error) throw new ReportError(CODES.CAPTURE_FAILED, `cannot run vitest (${describe(result.error)})`);
	const marked = markReport(path, { root, repo, now });
	return { path, sidecar: marked.sidecar, record: marked.record, report: marked.report, label, suiteExit: result.status ?? -1 };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** One human line: what was captured, where, and WHICH tree it claims. Deterministic except the capture time. */
export function describeCapture(result) {
	const tests = `${result.report.tests} test${result.report.tests === 1 ? "" : "s"} in ${result.report.files} file${result.report.files === 1 ? "" : "s"}`;
	const label = result.label === "" ? "" : ` [${result.label}]`;
	const suite = result.suiteExit === 0 ? "exit 0" : `exit ${result.suiteExit} — a red run is still a report`;
	// The head and the tree state are the claim: a capture that refused a dirty tree can only have measured
	// a clean one, and saying so is what makes the counts beside it readable (#626). The reader's own label
	// is NOT repeated: for a capture it spells the same head this line already names.
	return `suite-report: captured ${tests}${label} → ${result.path} (head ${result.record.head}, tree ${result.record.dirty ? "dirty" : "clean"}; suite ${suite})`;
}

/** One human line for `--mark`, naming the record it wrote: the head, and whether the tree was clean. */
export function describeMark(marked) {
	// The reader's label restates the head or the dirty tree, both already named by the record (#626).
	return `suite-report: marked ${marked.path} → ${marked.sidecar} (head ${marked.record.head}, dirty: ${marked.record.dirty})`;
}

export function main(argv = process.argv.slice(2), io = {}) {
	const out = io.out ?? console.log;
	const err = io.err ?? console.error;
	const parsed = parseArgs(argv);
	if (!parsed.ok) {
		err(`${USAGE}\n${parsed.message}`);
		return EXIT.USAGE;
	}
	const options = parsed.options;
	try {
		if (options.command === "mark") {
			const marked = io.mark === undefined ? markReport(options.report, { root: options.root }) : io.mark(options.report, { root: options.root });
			out(describeMark(marked));
			return EXIT.OK;
		}
		const captured = io.capture === undefined ? captureReport({ root: options.root, label: options.label, extra: options.extra }) : io.capture(options);
		out(describeCapture(captured));
		return EXIT.OK;
	} catch (error) {
		if (error instanceof InputError) {
			// The message already starts with the code (see `ReportError`), so nothing is prefixed twice.
			err(`suite-report: ${describe(error)}`);
			return EXIT.REFUSED;
		}
		throw error;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main());
