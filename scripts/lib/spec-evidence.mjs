// Purpose: Pure parser, static linter, block validator, and renderer for spec evidence (issue #659).
//
// Why mechanical (issue #659, after #557): two unfalsifiable spec evidence rows shipped in one unit
// (#655, PR #656): (1) `git grep -inE 'noJev\|dispatch-line\|parseDispatchLine' -- src/` escaped
// pipes under `-E` (a GFM table-cell escape leaking into bash), so it matched a literal pipe and
// could never exit 0; (2) DoD-5 cited `git grep -inE 'jev|recheck|provenance-ledger' -- ...` as
// "= 0 active Jev assertions" when the command returned 31 lines across 7 files. Two prose rules
// already existed (`.development/handoff/invariants.md` and `references/spec-evidence.md`) and did
// not stop either defect.
//
// HARD RULE (matching `scripts/lib/pr-evidence.mjs`): **no text read from a spec file is ever
// executed by a shell.** This module has zero `fs`, zero `child_process`, and zero `eval`. The CLI
// (`scripts/spec-evidence.mjs`) only runs `spawnSync("git", ["-C", root, "grep", ...validatedArgv])`
// over allowlisted flags and repo-relative pathspecs.
//
// Two layers:
//   Layer 1 (static spec-lint, zero execution):
//     - `grep-dialect-pipe`      \| under -E/-P/rg; unescaped | under BRE; | or \| under -F
//     - `table-escaped-grep`     \| inside a grep pattern in a Markdown table row
//     - `bare-vitest-filter`     `vitest ... -t/--testNamePattern` without `require-executed.mjs` (#591)
//     - `piped-grep-wc`          `grep/git grep/rg ... | wc -l` without `run.sh` or `set -o pipefail` (#504)
//     - `unverified-grep-count`  a `git grep <args>` command paired with a count claim outside a block
//   Layer 2 (declarative `git grep` blocks — `<!-- spec-evidence:begin -->` … `<!-- spec-evidence:end -->`):
//     - Top-level Markdown only (fenced code blocks and `>` blockquotes are ignored so examples never run)
//     - Recomputes `base-hits` on `<base>` (refuses `expect: 0` with `base-hits === 0` as
//       `vacuous-base-control` unless `control: preserve — <reason>` is explicitly declared)
//     - Recomputes `HEAD` hits in `--check` mode (deferred in `--plan` mode before implementation exists)
//     - Enforces `Σ buckets === expect` when `buckets:` is present
import { InputError } from "./handoff-claims.mjs";

export { InputError };

/** Block delimiters for live declarative spec-evidence checks (top-level Markdown only). */
export const BLOCK = Object.freeze({
	begin: "<!-- spec-evidence:begin -->",
	end: "<!-- spec-evidence:end -->",
});

/** Exit codes, aligned with `pr-evidence.mjs` and `.development/handoff/invariants.md`. */
export const EXIT = Object.freeze({ OK: 0, FINDING: 1, USAGE: 2 });

/** Non-mechanical boundaries printed on every `--check` / `--plan` verdict. */
export const SCOPE =
	"out of scope by design: semantic test strength, mutant reachability (#597), and prose contradictions between sections are not mechanical";

/** Named finding codes — pinned by `scripts/__tests__/spec-evidence.test.ts`. */
export const CODES = Object.freeze({
	// Layer 1 (static spec-lint)
	grepDialectPipe: "grep-dialect-pipe",
	tableEscapedGrep: "table-escaped-grep",
	bareVitestFilter: "bare-vitest-filter",
	pipedGrepWc: "piped-grep-wc",
	unverifiedGrepCount: "unverified-grep-count",
	// Layer 2 (declarative blocks)
	unclosedBlock: "unclosed-block",
	duplicateBlockId: "duplicate-block-id",
	missingKey: "missing-key",
	invalidField: "invalid-field",
	invalidGrep: "invalid-grep",
	disallowedFlag: "disallowed-flag",
	invalidPathspec: "invalid-pathspec",
	vacuousBaseControl: "vacuous-base-control",
	staleBaseHits: "stale-base-hits",
	bucketSumMismatch: "bucket-sum-mismatch",
	staleHeadHits: "stale-head-hits",
});

const FENCE_RE = /^(`{3,}|~{3,})([^\n]*)$/;
const TABLE_ROW_RE = /^\s*\|/;
const INLINE_CODE_RE = /(`+)([^`]+?)\1/g;

const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const REF_RE = /^[A-Za-z0-9._/~^][A-Za-z0-9._/~^-]*$/;
const NON_NEG_INT_RE = /^\d+$/;
const BUCKET_ENTRY_RE = /^([a-z0-9][a-z0-9._-]*)=(\d+)$/i;
const PRESERVE_RE = /^preserve\s*(?:—|--)\s*(.+)$/;

const ALLOWED_SHORT_FLAGS = new Set(["E", "G", "P", "F", "i", "w", "x", "n", "I"]);
const ALLOWED_LONG_FLAGS = new Set([
	"--extended-regexp",
	"--basic-regexp",
	"--perl-regexp",
	"--fixed-strings",
	"--ignore-case",
	"--word-regexp",
	"--line-regexp",
	"--line-number",
]);

const REQUIRED_BLOCK_KEYS = Object.freeze(["id", "base", "grep", "base-hits", "expect"]);
const KNOWN_BLOCK_KEYS = new Set([...REQUIRED_BLOCK_KEYS, "buckets", "control"]);

// ---------------------------------------------------------------------------
// Pipe & dialect inspection
// ---------------------------------------------------------------------------

/** True when `pattern` contains an escaped pipe (`\|`) where the backslash is not itself escaped. */
export function hasEscapedPipe(pattern) {
	let backslashes = 0;
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i];
		if (ch === "\\") {
			backslashes += 1;
			continue;
		}
		if (ch === "|" && backslashes % 2 === 1) return true;
		backslashes = 0;
	}
	return false;
}

/** True when `pattern` contains an unescaped pipe (`|`), i.e. preceded by an even number of backslashes. */
export function hasUnescapedPipe(pattern) {
	let backslashes = 0;
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i];
		if (ch === "\\") {
			backslashes += 1;
			continue;
		}
		if (ch === "|" && backslashes % 2 === 0) return true;
		backslashes = 0;
	}
	return false;
}

/**
 * Check a grep invocation's regex dialect against its pattern(s).
 * Returns `{ code, detail }` or `null` when clean.
 *
 * - `-F` / `--fixed-strings`: both `|` and `\|` are literal (never alternation).
 * - `-E` / `-P` / `rg`: `\|` is an escaped literal pipe (vacuous alternation — `#655` Defect #1).
 * - BRE (`git grep` / `grep` without `-E`/`-P`/`-F`): unescaped `|` is a literal pipe (the true
 *   vacuous inverse); GNU BRE `\|` IS alternation and is accepted.
 */
export function checkGrepDialect(tool, mode, patterns) {
	for (const pattern of patterns) {
		if (mode === "fixed") {
			if (hasEscapedPipe(pattern) || hasUnescapedPipe(pattern)) {
				return {
					code: CODES.grepDialectPipe,
					detail: `${tool} with -F/--fixed-strings treats "|" as a literal character, not alternation (pattern "${pattern}")`,
				};
			}
			continue;
		}
		if (mode === "ere" || mode === "pcre") {
			if (hasEscapedPipe(pattern)) {
				const label = tool === "rg" ? "rg" : mode === "pcre" ? "-P" : "-E";
				return {
					code: CODES.grepDialectPipe,
					detail: `${tool} under ${label} treats "\\|" as a literal pipe, not alternation (pattern "${pattern}")`,
				};
			}
			continue;
		}
		if (mode === "bre") {
			if (hasUnescapedPipe(pattern)) {
				return {
					code: CODES.grepDialectPipe,
					detail: `${tool} without -E/-P (BRE) treats unescaped "|" as a literal pipe, not alternation (pattern "${pattern}")`,
				};
			}
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Shell-free tokenizer & strict `grep:` block command parser
// ---------------------------------------------------------------------------

const SHELL_META_CHARS = new Set([";", "|", "&", "`", ">", "<", "\n", "\r"]);

/**
 * Tokenize a declarative `grep:` value without invoking a shell.
 * Supports single-quoted (`'...'`) and double-quoted (`"..."`) strings; rejects any unquoted shell
 * metacharacter (`;`, `|`, `&`, `` ` ``, `$(`, `>`, `<`, newlines) or unclosed quote.
 */
export function tokenizeCommand(raw) {
	const input = String(raw ?? "");
	const tokens = [];
	let current = "";
	let hasToken = false;
	let quote = "";

	for (let i = 0; i < input.length; i += 1) {
		const ch = input[i];
		if (quote === "'") {
			if (ch === "'") {
				quote = "";
			} else {
				current += ch;
			}
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = "";
				continue;
			}
			if (ch === "\\" && i + 1 < input.length) {
				const next = input[i + 1];
				// POSIX double-quote rules: only \, ", $, ` unescape; \| remains literal \|.
				if (next === "\\" || next === '"' || next === "$" || next === "`") {
					current += next;
					i += 1;
					continue;
				}
			}
			current += ch;
			continue;
		}

		// Unquoted context
		if (ch === " " || ch === "\t") {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (SHELL_META_CHARS.has(ch) || (ch === "$" && input[i + 1] === "(")) {
			const bad = ch === "$" ? "$(" : ch;
			return { ok: false, reason: `unquoted shell metacharacter "${bad}" is not permitted in a spec-evidence grep` };
		}
		if (ch === "\\" && i + 1 < input.length) {
			current += input[i + 1];
			hasToken = true;
			i += 1;
			continue;
		}
		current += ch;
		hasToken = true;
	}

	if (quote !== "") return { ok: false, reason: `unclosed ${quote === "'" ? "single" : "double"} quote` };
	if (hasToken) tokens.push(current);
	return { ok: true, tokens };
}

/**
 * Validate a git pathspec (supporting `:!`, `:^`, and `:(exclude)` negative pathspecs).
 * Refuses empty values, absolute paths, leading dashes, unsupported magic, and `..` traversal.
 */
export function validatePathspec(rawSpec) {
	const spec = String(rawSpec ?? "");
	if (spec.length === 0) return { ok: false, reason: "empty pathspec" };
	let body = spec;
	if (body.startsWith(":!")) {
		body = body.slice(2);
	} else if (body.startsWith(":^")) {
		body = body.slice(2);
	} else if (body.startsWith(":(")) {
		const close = body.indexOf(")");
		if (close === -1) return { ok: false, reason: `unclosed pathspec magic in "${spec}"` };
		const magic = body.slice(2, close);
		if (magic !== "exclude") return { ok: false, reason: `unsupported pathspec magic ":(${magic})" in "${spec}"` };
		body = body.slice(close + 1);
	}
	if (body.length === 0) return { ok: false, reason: `empty path inside pathspec "${spec}"` };
	if (body.startsWith("/") || body.startsWith("\\") || body.startsWith("-")) {
		return { ok: false, reason: `pathspec "${spec}" must be repo-relative and not start with "/"` };
	}
	const segments = body.split(/[/\\]+/);
	if (segments.some((seg) => seg === "..")) {
		return { ok: false, reason: `pathspec "${spec}" must not traverse parent directories ("..")` };
	}
	return { ok: true };
}

/**
 * Parse and strictly validate a declarative `grep:` field value (or `--emit` trailing args).
 * Returns `{ ok: true, parsed: { flags, mode, patterns, pathspecs, gitArgsFor(ref) } }` or
 * `{ ok: false, code, detail }`.
 */
export function parseGrepTokens(tokens) {
	if (!Array.isArray(tokens) || tokens.length === 0) {
		return { ok: false, code: CODES.invalidGrep, detail: "grep command is empty" };
	}
	if (tokens[0] === "git" && tokens[1] === "grep") {
		return {
			ok: false,
			code: CODES.invalidGrep,
			detail: 'omit leading "git grep" — write only flags, pattern, "--", and pathspecs',
		};
	}
	const sepIndex = tokens.indexOf("--");
	if (sepIndex === -1) {
		return { ok: false, code: CODES.invalidGrep, detail: 'grep must include "-- <pathspec...>"' };
	}
	const headTokens = tokens.slice(0, sepIndex);
	const pathspecs = tokens.slice(sepIndex + 1);
	if (pathspecs.length === 0) {
		return { ok: false, code: CODES.invalidGrep, detail: 'grep must name at least one pathspec after "--"' };
	}
	for (const spec of pathspecs) {
		const checked = validatePathspec(spec);
		if (!checked.ok) return { ok: false, code: CODES.invalidPathspec, detail: checked.reason };
	}

	let mode = "bre";
	const flags = [];
	const explicitPatterns = [];
	const positional = [];

	for (let i = 0; i < headTokens.length; i += 1) {
		const tok = headTokens[i];
		if (tok.startsWith("--")) {
			if (tok.startsWith("--regexp=")) {
				const pat = tok.slice("--regexp=".length);
				if (pat.length === 0) return { ok: false, code: CODES.invalidGrep, detail: "--regexp= cannot be empty" };
				explicitPatterns.push(pat);
				continue;
			}
			if (tok === "--regexp") {
				const next = headTokens[i + 1];
				if (next === undefined) return { ok: false, code: CODES.invalidGrep, detail: "--regexp requires a pattern" };
				explicitPatterns.push(next);
				i += 1;
				continue;
			}
			if (!ALLOWED_LONG_FLAGS.has(tok)) {
				return { ok: false, code: CODES.disallowedFlag, detail: `disallowed git grep flag "${tok}"` };
			}
			if (tok === "--extended-regexp") mode = "ere";
			else if (tok === "--perl-regexp") mode = "pcre";
			else if (tok === "--fixed-strings") mode = "fixed";
			else if (tok === "--basic-regexp") mode = "bre";
			flags.push(tok);
			continue;
		}
		if (tok.startsWith("-") && tok.length > 1) {
			const chars = tok.slice(1);
			if (chars === "e") {
				const next = headTokens[i + 1];
				if (next === undefined) return { ok: false, code: CODES.invalidGrep, detail: "-e requires a pattern" };
				explicitPatterns.push(next);
				i += 1;
				continue;
			}
			for (let j = 0; j < chars.length; j += 1) {
				const ch = chars[j];
				if (!ALLOWED_SHORT_FLAGS.has(ch)) {
					return { ok: false, code: CODES.disallowedFlag, detail: `disallowed git grep flag "-${ch}" in "${tok}"` };
				}
				if (ch === "E") mode = "ere";
				else if (ch === "P") mode = "pcre";
				else if (ch === "F") mode = "fixed";
				else if (ch === "G") mode = "bre";
			}
			flags.push(tok);
			continue;
		}
		positional.push(tok);
	}

	let patterns;
	if (explicitPatterns.length > 0) {
		if (positional.length > 0) {
			return {
				ok: false,
				code: CODES.invalidGrep,
				detail: `unexpected positional argument "${positional[0]}" alongside -e/--regexp — put pathspecs after "--"`,
			};
		}
		patterns = explicitPatterns;
	} else {
		if (positional.length === 0) {
			return { ok: false, code: CODES.invalidGrep, detail: "grep is missing a pattern before \"--\"" };
		}
		if (positional.length > 1) {
			return {
				ok: false,
				code: CODES.invalidGrep,
				detail: `multiple positional arguments before "--" ("${positional[1]}") — put pathspecs after "--" or pass -e`,
			};
		}
		patterns = positional;
	}

	const dialect = checkGrepDialect("git grep", mode, patterns);
	if (dialect !== null) return { ok: false, code: dialect.code, detail: dialect.detail };

	return {
		ok: true,
		parsed: {
			flags,
			mode,
			patterns,
			pathspecs,
			/** Build exact argv for `spawnSync("git", ["-C", root, ...args])` — never a shell. */
			gitArgsFor: (ref) => [
				"grep",
				...flags,
				...patterns.flatMap((pat) => ["-e", pat]),
				ref,
				"--",
				...pathspecs,
			],
		},
	};
}

/** Parse a raw `grep:` string from a spec block. */
export function parseGrepCommand(raw) {
	const tok = tokenizeCommand(raw);
	if (!tok.ok) return { ok: false, code: CODES.invalidGrep, detail: tok.reason };
	return parseGrepTokens(tok.tokens);
}

/** Format a validated token list back into a deterministic single-line `grep:` field value. */
export function formatGrepTokens(tokens) {
	return tokens
		.map((tok) => {
			if (/^[A-Za-z0-9._/:+-]+$/.test(tok)) return tok;
			if (!tok.includes("'")) return `'${tok}'`;
			const escaped = tok.replace(/([\\"$`])/g, "\\$1");
			return `"${escaped}"`;
		})
		.join(" ");
}

// ---------------------------------------------------------------------------
// Layer 2 — Block scanning, parsing, rendering, comparing
// ---------------------------------------------------------------------------

/**
 * Scan top-level Markdown for `<!-- spec-evidence:begin -->` … `<!-- spec-evidence:end -->` blocks.
 * Fenced code blocks (` ``` ` / `~~~`) and `>` blockquotes are ignored so illustrative examples in
 * specs and docs never execute as live checks.
 */
export function scanBlocks(lines) {
	const ranges = [];
	let begin = -1;
	let fence = null;
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i].trim();
		const fenceMatch = FENCE_RE.exec(trimmed);
		if (fence !== null) {
			if (fenceMatch !== null && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len && fenceMatch[2].trim() === "") {
				fence = null;
			}
			continue;
		}
		if (fenceMatch !== null) {
			fence = { char: fenceMatch[1][0], len: fenceMatch[1].length };
			continue;
		}
		if (trimmed.startsWith(">")) continue;
		if (trimmed === BLOCK.begin) {
			if (begin !== -1) return { ranges, unclosed: begin };
			begin = i;
		} else if (trimmed === BLOCK.end && begin !== -1) {
			ranges.push({ begin, end: i });
			begin = -1;
		}
	}
	return { ranges, unclosed: begin };
}

/** True when a `control: preserve — <reason>` carries at least two words, one with >=3 letters. */
function isSubstantiveReason(text) {
	const words = String(text ?? "")
		.trim()
		.split(/\s+/)
		.filter((w) => w.length > 0);
	return words.length >= 2 && words.some((w) => /[A-Za-z]{3,}/.test(w));
}

/**
 * Parse one `<!-- spec-evidence:begin -->` … `<!-- spec-evidence:end -->` block.
 * Returns `{ block, findings }` where `block` is `null` if any required/structural field failed.
 */
export function parseBlock(lines, range) {
	const raw = {};
	const lineOf = {};
	const findings = [];
	const startLine = range.begin + 1;

	for (let i = range.begin + 1; i < range.end; i += 1) {
		const text = lines[i].trim();
		if (text === "") continue;
		const colon = text.indexOf(":");
		if (colon === -1) {
			findings.push({
				code: CODES.invalidField,
				line: i + 1,
				detail: `expected "key: value" inside spec-evidence block, got "${text}"`,
			});
			continue;
		}
		const key = text.slice(0, colon).trim().toLowerCase();
		const value = text.slice(colon + 1).trim();
		if (!KNOWN_BLOCK_KEYS.has(key)) {
			findings.push({
				code: CODES.invalidField,
				line: i + 1,
				detail: `unknown spec-evidence field "${key}"`,
			});
			continue;
		}
		raw[key] = value;
		lineOf[key] = i + 1;
	}

	const blockId = raw.id && ID_RE.test(raw.id) ? raw.id : undefined;

	for (const key of REQUIRED_BLOCK_KEYS) {
		if (raw[key] === undefined || raw[key] === "") {
			findings.push({
				code: CODES.missingKey,
				line: startLine,
				id: blockId,
				detail: `spec-evidence block is missing required "${key}:" line`,
			});
		}
	}

	if (raw.id !== undefined && raw.id !== "" && !ID_RE.test(raw.id)) {
		findings.push({
			code: CODES.invalidField,
			line: lineOf.id,
			detail: `invalid id "${raw.id}" — must match ${ID_RE}`,
		});
	}

	if (raw.base !== undefined && raw.base !== "" && !REF_RE.test(raw.base)) {
		findings.push({
			code: CODES.invalidField,
			line: lineOf.base,
			id: blockId,
			detail: `invalid base ref "${raw.base}"`,
		});
	}

	let baseHits;
	if (raw["base-hits"] !== undefined && raw["base-hits"] !== "") {
		if (!NON_NEG_INT_RE.test(raw["base-hits"])) {
			findings.push({
				code: CODES.invalidField,
				line: lineOf["base-hits"],
				id: blockId,
				detail: `base-hits must be a non-negative integer, got "${raw["base-hits"]}"`,
			});
		} else {
			baseHits = Number(raw["base-hits"]);
		}
	}

	let expect;
	if (raw.expect !== undefined && raw.expect !== "") {
		if (!NON_NEG_INT_RE.test(raw.expect)) {
			findings.push({
				code: CODES.invalidField,
				line: lineOf.expect,
				id: blockId,
				detail: `expect must be a non-negative integer, got "${raw.expect}"`,
			});
		} else {
			expect = Number(raw.expect);
		}
	}

	let grep = null;
	if (raw.grep !== undefined && raw.grep !== "") {
		const parsedGrep = parseGrepCommand(raw.grep);
		if (!parsedGrep.ok) {
			findings.push({
				code: parsedGrep.code,
				line: lineOf.grep,
				id: blockId,
				detail: parsedGrep.detail,
			});
		} else {
			grep = parsedGrep.parsed;
		}
	}

	let buckets = null;
	if (raw.buckets !== undefined) {
		const parts = raw.buckets
			.split("·")
			.map((p) => p.trim())
			.filter((p) => p.length > 0);
		if (parts.length === 0) {
			findings.push({
				code: CODES.invalidField,
				line: lineOf.buckets,
				id: blockId,
				detail: "buckets cannot be empty when declared",
			});
		} else {
			const seen = new Set();
			const entries = [];
			let validBuckets = true;
			for (const part of parts) {
				const match = BUCKET_ENTRY_RE.exec(part);
				if (match === null) {
					findings.push({
						code: CODES.invalidField,
						line: lineOf.buckets,
						id: blockId,
						detail: `invalid bucket entry "${part}" — expected "<label>=<n>"`,
					});
					validBuckets = false;
					continue;
				}
				const label = match[1];
				const count = Number(match[2]);
				if (seen.has(label.toLowerCase())) {
					findings.push({
						code: CODES.invalidField,
						line: lineOf.buckets,
						id: blockId,
						detail: `duplicate bucket label "${label}"`,
					});
					validBuckets = false;
					continue;
				}
				seen.add(label.toLowerCase());
				entries.push({ label, count });
			}
			if (validBuckets) {
				buckets = entries;
				const sum = entries.reduce((acc, item) => acc + item.count, 0);
				if (expect !== undefined && sum !== expect) {
					findings.push({
						code: CODES.bucketSumMismatch,
						line: lineOf.buckets,
						id: blockId,
						detail: `bucket sum ${sum} does not equal expect ${expect}`,
					});
				}
			}
		}
	}

	let preserve = "";
	if (raw.control !== undefined) {
		const match = PRESERVE_RE.exec(raw.control);
		if (match === null || !isSubstantiveReason(match[1])) {
			findings.push({
				code: CODES.invalidField,
				line: lineOf.control,
				id: blockId,
				detail: 'control must be "preserve — <reason>" with a substantive reason (>=2 words)',
			});
		} else {
			preserve = match[1].trim();
		}
	}

	if (findings.length > 0) return { block: null, findings };
	return {
		block: {
			id: raw.id,
			base: raw.base,
			grepRaw: raw.grep,
			grep,
			baseHits,
			expect,
			buckets,
			preserve,
			line: startLine,
			lineOf,
		},
		findings: [],
	};
}

/**
 * Compare one validated block against measured repo counts `{ baseHits, headHits }`.
 * `mode` is `"check"` (verifies base + HEAD) or `"plan"` (verifies base; defers HEAD).
 */
export function compareBlock(block, actual, { mode = "check" } = {}) {
	const findings = [];
	if (block.baseHits !== actual.baseHits) {
		findings.push({
			code: CODES.staleBaseHits,
			line: block.lineOf["base-hits"],
			id: block.id,
			detail: `block base-hits ${block.baseHits} · repo ${actual.baseHits} at ${block.base}`,
		});
	}
	if (block.expect === 0 && actual.baseHits === 0 && !block.preserve) {
		findings.push({
			code: CODES.vacuousBaseControl,
			line: block.lineOf.expect,
			id: block.id,
			detail: `expect is 0 and base ${block.base} also has 0 hits — removal check cannot fail (use "control: preserve — <reason>" only for a pre-existing invariant)`,
		});
	}
	if (mode === "check" && actual.headHits !== block.expect) {
		findings.push({
			code: CODES.staleHeadHits,
			line: block.lineOf.expect,
			id: block.id,
			detail: `block expect ${block.expect} · HEAD ${actual.headHits}`,
		});
	}
	return findings;
}

/** Render a canonical `<!-- spec-evidence:begin -->` … `<!-- spec-evidence:end -->` block. */
export function renderBlock({ id, base, grep, baseHits, expect, buckets = null, preserve = "" }) {
	const lines = [
		BLOCK.begin,
		`id: ${id}`,
		`base: ${base}`,
		`grep: ${grep}`,
		`base-hits: ${baseHits}`,
		`expect: ${expect}`,
	];
	if (Array.isArray(buckets) && buckets.length > 0) {
		lines.push(`buckets: ${buckets.map((b) => `${b.label}=${b.count}`).join(" · ")}`);
	}
	if (preserve) {
		lines.push(`control: preserve — ${preserve}`);
	}
	lines.push(BLOCK.end);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Layer 1 — Pure static spec-lint
// ---------------------------------------------------------------------------

/**
 * Split a shell snippet into command segments separated by unquoted shell operators (`;`, `&&`,
 * `||`, `|`, or GFM table-escaped `\|`), preserving what operator immediately followed each segment.
 */
function splitShellSegments(commandText) {
	const segments = [];
	let current = "";
	let quote = "";

	const pushSegment = (op) => {
		segments.push({ text: current.trim(), followedBy: op });
		current = "";
	};

	for (let i = 0; i < commandText.length; i += 1) {
		const ch = commandText[i];
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = "";
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === "\\" && i + 1 < commandText.length) {
				current += commandText[i + 1];
				i += 1;
				continue;
			}
			if (ch === '"') quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		// GFM table-escaped pipe outside quotes (e.g. `cmd1 \| cmd2`)
		if (ch === "\\" && commandText[i + 1] === "|") {
			pushSegment("|");
			i += 1;
			continue;
		}
		if (ch === "|" && commandText[i + 1] === "|") {
			pushSegment("||");
			i += 1;
			continue;
		}
		if (ch === "&" && commandText[i + 1] === "&") {
			pushSegment("&&");
			i += 1;
			continue;
		}
		if (ch === "|") {
			pushSegment("|");
			continue;
		}
		if (ch === ";") {
			pushSegment(";");
			continue;
		}
		current += ch;
	}
	if (current.trim().length > 0) pushSegment("");
	return segments;
}

/** Loose tokenizer for inspecting a single grep segment during Layer 1 static lint. */
function looseTokens(segment) {
	const tokens = [];
	let current = "";
	let has = false;
	let quote = "";
	for (let i = 0; i < segment.length; i += 1) {
		const ch = segment[i];
		if (quote === "'") {
			if (ch === "'") quote = "";
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = "";
				continue;
			}
			if (ch === "\\" && i + 1 < segment.length) {
				const next = segment[i + 1];
				if (next === "\\" || next === '"' || next === "$" || next === "`") {
					current += next;
					i += 1;
					continue;
				}
			}
			current += ch;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "(" || ch === ")" || ch === "$") {
			if (ch === "$" && segment[i + 1] === "(") {
				if (has) {
					tokens.push(current);
					current = "";
					has = false;
				}
				i += 1;
				continue;
			}
			if (ch !== "$") {
				if (has) {
					tokens.push(current);
					current = "";
					has = false;
				}
				continue;
			}
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			has = true;
			continue;
		}
		current += ch;
		has = true;
	}
	if (has) tokens.push(current);
	return tokens;
}

/**
 * Inspect a single shell segment to see if it invokes `git grep`, `grep`/`egrep`/`fgrep`, or `rg`.
 * Returns `{ tool, mode, patterns }` or `null`.
 */
function parseLooseGrepSegment(segmentText) {
	const tokens = looseTokens(segmentText);
	if (tokens.length === 0) return null;

	// Strip leading env assignments (`FOO=bar`) or wrappers like `$(`
	let idx = 0;
	while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx += 1;
	if (idx >= tokens.length) return null;

	let tool = "";
	let mode = "bre";
	if (tokens[idx] === "git" && tokens[idx + 1] === "grep") {
		tool = "git grep";
		idx += 2;
	} else if (tokens[idx] === "grep") {
		tool = "grep";
		idx += 1;
	} else if (tokens[idx] === "egrep") {
		tool = "egrep";
		mode = "ere";
		idx += 1;
	} else if (tokens[idx] === "fgrep") {
		tool = "fgrep";
		mode = "fixed";
		idx += 1;
	} else if (tokens[idx] === "rg") {
		tool = "rg";
		mode = "ere";
		idx += 1;
	} else {
		return null;
	}

	const explicitPatterns = [];
	const positional = [];
	let afterDoubleDash = false;
	const VALUE_FLAGS = new Set(["-f", "--file", "-m", "--max-count", "-A", "-B", "-C", "--include", "--exclude", "-g", "--glob", "-t", "--type"]);

	for (let i = idx; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (!afterDoubleDash && tok === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && tok.startsWith("--")) {
			if (tok === "--extended-regexp") mode = "ere";
			else if (tok === "--perl-regexp") mode = "pcre";
			else if (tok === "--fixed-strings") mode = "fixed";
			else if (tok === "--basic-regexp") mode = "bre";
			else if (tok.startsWith("--regexp=")) explicitPatterns.push(tok.slice("--regexp=".length));
			else if (tok === "--regexp" && i + 1 < tokens.length) {
				explicitPatterns.push(tokens[i + 1]);
				i += 1;
			} else if (VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
				i += 1;
			}
			continue;
		}
		if (!afterDoubleDash && tok.startsWith("-") && tok.length > 1) {
			if (tok === "-e" && i + 1 < tokens.length) {
				explicitPatterns.push(tokens[i + 1]);
				i += 1;
				continue;
			}
			if (VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
				i += 1;
				continue;
			}
			for (const ch of tok.slice(1)) {
				if (ch === "E") mode = "ere";
				else if (ch === "P") mode = "pcre";
				else if (ch === "F") mode = "fixed";
				else if (ch === "G") mode = "bre";
			}
			continue;
		}
		positional.push(tok);
	}

	const hasArgs = idx < tokens.length;
	const patterns = explicitPatterns.length > 0 ? explicitPatterns : positional.slice(0, 1);
	return { tool, mode, patterns, hasArgs };
}

const WC_LINES_RE = /^wc\b(?:\s+(?:-[a-zA-Z]*l[a-zA-Z]*|--lines))\b/;
const RUN_SH_RE = /\brun\.sh\b/;
const VITEST_FILTER_RE = /\bvitest\b[^\n;|&]*(?:\s(?:-t|--testNamePattern)(?:\s|=))/;
const REQUIRE_EXECUTED_RE = /\brequire-executed\.mjs\b/;
const SET_PIPEFAIL_RE = /\bset\s+(?:-[a-zA-Z]*o\s+pipefail|-[a-zA-Z]*e[a-zA-Z]*u[a-zA-Z]*o\s+pipefail)\b/;

// Matches an explicit count assertion outside the `git grep ...` code span itself.
const GREP_COUNT_CLAIM_RE =
	/(?:(?:^|[\s(])(?:=|→|->)\s*\d[\d,]*(?:\s|$|[),.;:])|(?<![\w.])\d[\d,]*\s+(?:[\w'.-]+\s+){0,2}(?:hits?|lines?|matches?|assertions?)\b|\b(?:zero|no)\s+(?:[\w'.-]+\s+){0,2}(?:hits?|lines?|matches?|assertions?)\b)/i;

/** Lint a command snippet (either an inline code span or a non-comment line inside a code fence). */
function lintCommandSnippet(snippet, { lineNum, inTable, hasPipefail, findings }) {
	// 1. Bare `vitest ... -t` / `--testNamePattern` without `require-executed.mjs` (#591)
	if (VITEST_FILTER_RE.test(snippet) && !REQUIRE_EXECUTED_RE.test(snippet)) {
		findings.push({
			code: CODES.bareVitestFilter,
			line: lineNum,
			detail: 'filtered vitest run (-t/--testNamePattern) must run through "node scripts/require-executed.mjs -- …" (#591)',
		});
	}

	// 2. Inspect grep / git grep / rg segments
	const segments = splitShellSegments(snippet);
	const usesRunSh = RUN_SH_RE.test(snippet);

	for (let s = 0; s < segments.length; s += 1) {
		const seg = segments[s];
		const parsed = parseLooseGrepSegment(seg.text);
		if (parsed === null) continue;

		// 2a. Grep dialect pipe check
		const dialect = checkGrepDialect(parsed.tool, parsed.mode, parsed.patterns);
		if (dialect !== null) {
			findings.push({
				code: dialect.code,
				line: lineNum,
				detail: dialect.detail,
			});
		}

		// 2b. GFM table-escaped pipe inside grep pattern
		if (inTable && parsed.patterns.some((pat) => hasEscapedPipe(pat))) {
			findings.push({
				code: CODES.tableEscapedGrep,
				line: lineNum,
				detail: `${parsed.tool} pattern in a Markdown table contains "\\|" (GFM table-escape footgun) — move into a spec-evidence block or fenced block, or use -e flags`,
			});
		}

		// 2c. Direct pipe into `wc -l` without `set -o pipefail` / `run.sh` (#504)
		if (parsed.hasArgs && seg.followedBy === "|" && s + 1 < segments.length && WC_LINES_RE.test(segments[s + 1].text)) {
			if (!hasPipefail && !usesRunSh) {
				findings.push({
					code: CODES.pipedGrepWc,
					line: lineNum,
					detail: `${parsed.tool} piped to "wc -l" without "set -o pipefail" or run.sh turns exit-2/128 errors into "0" (#504) — use a spec-evidence block`,
				});
			}
		}
	}
}

/**
 * Layer 1 pure static spec-lint across every line outside `<!-- spec-evidence:begin -->` blocks.
 * Skips `>` blockquotes, `diff` fenced blocks, and `#` comments inside shell fences.
 */
export function lintSpec(text, blockRanges = []) {
	const lines = String(text).split("\n");
	const inside = new Set();
	for (const range of blockRanges) {
		for (let i = range.begin; i <= range.end; i += 1) inside.add(i);
	}

	const findings = [];
	let fence = null;

	for (let i = 0; i < lines.length; i += 1) {
		if (inside.has(i)) continue;
		const line = lines[i];
		const trimmed = line.trim();
		const lineNum = i + 1;

		const fenceMatch = FENCE_RE.exec(trimmed);
		if (fence !== null) {
			if (fenceMatch !== null && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len && fenceMatch[2].trim() === "") {
				fence = null;
			} else if (fence.lang !== "diff") {
				if (trimmed.startsWith("#") || trimmed === "") continue;
				if (SET_PIPEFAIL_RE.test(line)) fence.hasPipefail = true;
				lintCommandSnippet(line, { lineNum, inTable: false, hasPipefail: fence.hasPipefail, findings });
			}
			continue;
		}
		if (fenceMatch !== null) {
			const lang = fenceMatch[2].trim().split(/\s+/)[0].toLowerCase();
			fence = { char: fenceMatch[1][0], len: fenceMatch[1].length, lang, hasPipefail: false };
			continue;
		}

		// Blockquotes are exempt (quoting historical defects or prior measurements).
		if (trimmed.startsWith(">")) continue;

		const inTable = TABLE_ROW_RE.test(line);
		let hasGitGrepCommandSpan = false;
		const strippedParts = [];
		let lastIndex = 0;
		INLINE_CODE_RE.lastIndex = 0;
		let match;
		while ((match = INLINE_CODE_RE.exec(line)) !== null) {
			strippedParts.push(line.slice(lastIndex, match.index));
			lastIndex = match.index + match[0].length;
			const span = match[2];
			lintCommandSnippet(span, { lineNum, inTable, hasPipefail: false, findings });
			if (/\bgit\s+grep\s+\S/.test(span)) {
				hasGitGrepCommandSpan = true;
			} else {
				strippedParts.push(span);
			}
		}
		strippedParts.push(line.slice(lastIndex));

		// Layer 1 Rule 5: raw `git grep <args>` paired with a count claim outside a spec-evidence block.
		if (hasGitGrepCommandSpan) {
			const restOfLine = strippedParts.join(" ");
			if (GREP_COUNT_CLAIM_RE.test(restOfLine)) {
				findings.push({
					code: CODES.unverifiedGrepCount,
					line: lineNum,
					detail: 'raw "git grep" paired with a count claim outside a spec-evidence block — emit a verifiable block with "node scripts/spec-evidence.mjs --emit …" (or quote historical results with ">")',
				});
			}
		}
	}

	return findings;
}

// ---------------------------------------------------------------------------
// Whole-spec pure check orchestration
// ---------------------------------------------------------------------------

/**
 * Evaluate one spec document using a caller-supplied `measureBlock(block)` function that returns
 * `{ baseHits, headHits }`. Pure when `measureBlock` is a stub; driven by `git grep` in the CLI.
 *
 * Returns `{ exit, blocks, findings }`.
 */
export function checkSpec(text, measureBlock, { mode = "check" } = {}) {
	const lines = String(text).split("\n");
	const { ranges, unclosed } = scanBlocks(lines);
	if (unclosed !== -1) {
		return {
			exit: EXIT.USAGE,
			blocks: 0,
			findings: [
				{
					code: CODES.unclosedBlock,
					line: unclosed + 1,
					detail: `spec-evidence block opened at line ${unclosed + 1} is never closed by ${BLOCK.end}`,
				},
			],
		};
	}

	const findings = [...lintSpec(text, ranges)];
	const seenIds = new Set();

	for (const range of ranges) {
		const { block, findings: parseFindings } = parseBlock(lines, range);
		if (parseFindings.length > 0) {
			findings.push(...parseFindings);
			continue;
		}
		if (seenIds.has(block.id)) {
			findings.push({
				code: CODES.duplicateBlockId,
				line: block.lineOf.id,
				id: block.id,
				detail: `duplicate spec-evidence block id "${block.id}"`,
			});
			continue;
		}
		seenIds.add(block.id);

		const measured = measureBlock(block);
		findings.push(...compareBlock(block, measured, { mode }));
	}

	findings.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
	return {
		exit: findings.length === 0 ? EXIT.OK : EXIT.FINDING,
		blocks: ranges.length,
		findings,
	};
}
