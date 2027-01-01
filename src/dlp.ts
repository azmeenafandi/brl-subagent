// Purpose: Zero-dependency inline DLP engine — built-in secret patterns, safe custom regex compilation, allowlist filtering, deterministic redaction, and per-run logger wrapping.

import type { Logger } from "./logging";

export type DlpMode = "audit" | "redact" | "block";

export const DLP_MODES: readonly DlpMode[] = ["audit", "redact", "block"] as const;

export interface DlpCustomPattern {
	id: string;
	pattern: string;
}

export interface DlpPolicyDoc {
	mode: DlpMode;
	builtin?: boolean;
	customPatterns?: DlpCustomPattern[];
	allowlistPatterns?: string[];
}

/** Merged, serializable effective DLP configuration carried on EffectivePolicy. */
export interface EffectiveDlpPolicy {
	mode: DlpMode;
	builtin: boolean;
	customPatterns: DlpCustomPattern[];
	allowlistPatterns: string[];
}

export interface CompiledDlpPattern {
	id: string;
	regex: RegExp;
	order: number;
}

export interface ResolvedDlpPolicy {
	mode: DlpMode;
	builtin: boolean;
	customPatterns: DlpCustomPattern[];
	allowlistPatterns: string[];
	patterns: CompiledDlpPattern[];
	allowlist: RegExp[];
}

export interface DlpMatch {
	ruleId: string;
	start: number;
	end: number;
	value: string;
}

export interface DlpScanResult {
	matches: DlpMatch[];
	ruleIds: string[];
}

export interface DlpValidationResult {
	ok: boolean;
	value?: DlpPolicyDoc;
	error?: string;
}

const DLP_KEYS = new Set(["mode", "builtin", "customPatterns", "allowlistPatterns"]);
const DLP_CUSTOM_KEYS = new Set(["id", "pattern"]);

interface BuiltinPattern {
	id: string;
	source: string;
	flags: string;
}

/** Curated high-confidence secret detectors, in deterministic evaluation order. */
const BUILTIN_DLP_PATTERNS: readonly BuiltinPattern[] = [
	{
		id: "pem-private-key",
		source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
		flags: "g",
	},
	{ id: "anthropic-api-key", source: "\\bsk-ant-[A-Za-z0-9_-]{20,}\\b", flags: "g" },
	{ id: "openai-api-key", source: "\\bsk-(?:proj-)?(?!ant-)[A-Za-z0-9_-]{20,}\\b", flags: "g" },
	{ id: "aws-access-key-id", source: "\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b", flags: "g" },
	{ id: "github-fine-grained-pat", source: "\\bgithub_pat_[A-Za-z0-9_]{20,}\\b", flags: "g" },
	{ id: "github-pat", source: "\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b", flags: "g" },
	{ id: "gitlab-pat", source: "\\bglpat-[A-Za-z0-9_-]{20,}\\b", flags: "g" },
	{ id: "google-api-key", source: "\\bAIza[0-9A-Za-z_-]{35}\\b", flags: "g" },
	{
		id: "aws-secret-access-key",
		source: "\\baws_secret_access_key\\s*[:=]\\s*[\"']?[A-Za-z0-9/+=]{40}[\"']?",
		flags: "gi",
	},
	{ id: "bearer-token", source: "\\bBearer\\s+[A-Za-z0-9._~+/=-]{16,}", flags: "gi" },
	{ id: "basic-auth", source: "\\bBasic\\s+[A-Za-z0-9+/=]{16,}", flags: "gi" },
	{
		id: "dsn-credential",
		source: "\\b(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis|amqp|mssql):\\/\\/[^\\s:/@]+:[^\\s/@]+@",
		flags: "gi",
	},
	{
		id: "generic-credential",
		source:
			"(?<![A-Za-z0-9_])[\"']?(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret)[\"']?\\s*[:=]\\s*[\"']?[A-Za-z0-9._~+/=-]{8,}[\"']?",
		flags: "gi",
	},
];

interface DlpCharRange {
	lo: number;
	hi: number;
}

interface DlpCharSet {
	/** True when `ranges` describes excluded code units (e.g. `[^a]`, `\D`). */
	negated: boolean;
	ranges: DlpCharRange[];
}

type DlpRegexNode =
	| { kind: "literal"; char: string }
	| { kind: "charset"; set: DlpCharSet }
	| { kind: "anchor" }
	| { kind: "group"; alternatives: DlpRegexNode[][]; lookaround: boolean }
	| { kind: "quant"; child: DlpRegexNode; min: number; max: number };

interface DlpParseState {
	i: number;
}

class DlpRegexParseError extends Error {}

class DlpRegexSafetyError extends Error {}

function dlpParseError(message: string): never {
	throw new DlpRegexParseError(message);
}

const DLP_MAX_CODE_UNIT = 0xffff;
const DLP_DIGIT_RANGES: readonly DlpCharRange[] = [{ lo: 0x30, hi: 0x39 }];
const DLP_WORD_RANGES: readonly DlpCharRange[] = [
	{ lo: 0x30, hi: 0x39 },
	{ lo: 0x41, hi: 0x5a },
	{ lo: 0x5f, hi: 0x5f },
	{ lo: 0x61, hi: 0x7a },
];
const DLP_SPACE_RANGES: readonly DlpCharRange[] = [
	{ lo: 0x09, hi: 0x0d },
	{ lo: 0x20, hi: 0x20 },
	{ lo: 0xa0, hi: 0xa0 },
	{ lo: 0x1680, hi: 0x1680 },
	{ lo: 0x2000, hi: 0x200a },
	{ lo: 0x2028, hi: 0x2029 },
	{ lo: 0x202f, hi: 0x202f },
	{ lo: 0x205f, hi: 0x205f },
	{ lo: 0x3000, hi: 0x3000 },
	{ lo: 0xfeff, hi: 0xfeff },
];

function cloneDlpRanges(ranges: readonly DlpCharRange[]): DlpCharRange[] {
	return ranges.map((range) => ({ lo: range.lo, hi: range.hi }));
}

function mergeDlpCharRanges(ranges: readonly DlpCharRange[]): DlpCharRange[] {
	const clamped = ranges
		.map((range) => {
			const lo = Math.min(range.lo, range.hi);
			const hi = Math.max(range.lo, range.hi);
			return {
				lo: Math.max(0, lo),
				hi: Math.min(DLP_MAX_CODE_UNIT, hi),
			};
		})
		.filter((range) => range.lo <= range.hi)
		.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
	const merged: DlpCharRange[] = [];
	for (const range of clamped) {
		const last = merged[merged.length - 1];
		if (last && range.lo <= last.hi + 1) {
			if (range.hi > last.hi) last.hi = range.hi;
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
}

function complementDlpCharRanges(ranges: readonly DlpCharRange[]): DlpCharRange[] {
	const out: DlpCharRange[] = [];
	let cursor = 0;
	for (const range of ranges) {
		if (range.lo > cursor) out.push({ lo: cursor, hi: range.lo - 1 });
		if (range.hi + 1 > cursor) cursor = range.hi + 1;
	}
	if (cursor <= DLP_MAX_CODE_UNIT) out.push({ lo: cursor, hi: DLP_MAX_CODE_UNIT });
	return out;
}

function expandDlpCharSet(set: DlpCharSet): DlpCharRange[] {
	const merged = mergeDlpCharRanges(set.ranges);
	return set.negated ? complementDlpCharRanges(merged) : merged;
}

function charSetOfRanges(ranges: readonly DlpCharRange[], negated = false): DlpCharSet {
	return { negated, ranges: cloneDlpRanges(ranges) };
}

function literalDlpCharSet(char: string): DlpCharSet {
	const code = char.charCodeAt(0);
	return { negated: false, ranges: [{ lo: code, hi: code }] };
}

function unknownDlpCharSet(): DlpCharSet {
	return { negated: false, ranges: [{ lo: 0, hi: DLP_MAX_CODE_UNIT }] };
}

function unionDlpCharSets(sets: readonly DlpCharSet[]): DlpCharSet {
	const ranges: DlpCharRange[] = [];
	for (const set of sets) ranges.push(...expandDlpCharSet(set));
	return { negated: false, ranges: mergeDlpCharRanges(ranges) };
}

function charSetsOverlap(a: DlpCharSet, b: DlpCharSet): boolean {
	const left = expandDlpCharSet(a);
	const right = expandDlpCharSet(b);
	let li = 0;
	let ri = 0;
	while (li < left.length && ri < right.length) {
		if (left[li].hi < right[ri].lo) li += 1;
		else if (right[ri].hi < left[li].lo) ri += 1;
		else return true;
	}
	return false;
}

function charSetsEqual(a: DlpCharSet, b: DlpCharSet): boolean {
	const left = expandDlpCharSet(a);
	const right = expandDlpCharSet(b);
	if (left.length !== right.length) return false;
	return left.every((range, index) => range.lo === right[index].lo && range.hi === right[index].hi);
}

interface DlpQuantifierToken {
	min: number;
	max: number;
	length: number;
}

function peekDlpQuantifier(pattern: string, index: number): DlpQuantifierToken | undefined {
	const ch = pattern[index];
	if (ch === "*") return { min: 0, max: Number.POSITIVE_INFINITY, length: 1 };
	if (ch === "+") return { min: 1, max: Number.POSITIVE_INFINITY, length: 1 };
	if (ch === "?") return { min: 0, max: 1, length: 1 };
	if (ch === "{") {
		const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
		if (!match) return undefined;
		const min = Number(match[1]);
		const max = match[2] === undefined ? min : match[2] === "" ? Number.POSITIVE_INFINITY : Number(match[2]);
		return { min, max, length: match[0].length };
	}
	return undefined;
}

function parseDlpGroupAlternatives(pattern: string, state: DlpParseState): DlpRegexNode[][] {
	const alternatives: DlpRegexNode[][] = [];
	let current: DlpRegexNode[] = [];
	while (state.i < pattern.length) {
		const ch = pattern[state.i];
		if (ch === ")") break;
		if (ch === "|") {
			alternatives.push(current);
			current = [];
			state.i += 1;
			continue;
		}
		if (peekDlpQuantifier(pattern, state.i)) dlpParseError("dangling quantifier");
		let atom = parseDlpAtom(pattern, state);
		const quantifier = peekDlpQuantifier(pattern, state.i);
		if (quantifier) {
			if (atom.kind === "anchor") dlpParseError("quantifier applied to an anchor");
			state.i += quantifier.length;
			if (peekDlpQuantifier(pattern, state.i)) {
				throw new DlpRegexSafetyError("must not use consecutive quantifiers");
			}
			atom = { kind: "quant", child: atom, min: quantifier.min, max: quantifier.max };
		}
		current.push(atom);
	}
	alternatives.push(current);
	return alternatives;
}

function parseDlpAtom(pattern: string, state: DlpParseState): DlpRegexNode {
	const ch = pattern[state.i];
	if (ch === "(") return parseDlpGroup(pattern, state);
	if (ch === "[") return parseDlpCharClass(pattern, state);
	if (ch === "\\") return parseDlpEscape(pattern, state, false);
	if (ch === "^" || ch === "$") {
		state.i += 1;
		return { kind: "anchor" };
	}
	if (ch === ".") {
		state.i += 1;
		return { kind: "charset", set: unknownDlpCharSet() };
	}
	state.i += 1;
	return { kind: "literal", char: ch };
}

function parseDlpGroup(pattern: string, state: DlpParseState): DlpRegexNode {
	state.i += 1; // consume "("
	let lookaround = false;
	if (pattern[state.i] === "?") {
		const kind = pattern[state.i + 1];
		if (kind === ":") {
			state.i += 2;
		} else if (kind === "=" || kind === "!") {
			lookaround = true;
			state.i += 2;
		} else if (kind === "<" && (pattern[state.i + 2] === "=" || pattern[state.i + 2] === "!")) {
			lookaround = true;
			state.i += 3;
		} else if (kind === "<") {
			const closeAngle = pattern.indexOf(">", state.i + 2);
			if (closeAngle === -1) dlpParseError("unterminated group name");
			state.i = closeAngle + 1;
		} else {
			dlpParseError("unsupported group construct");
		}
	}
	const alternatives = parseDlpGroupAlternatives(pattern, state);
	if (pattern[state.i] !== ")") dlpParseError("unbalanced '('");
	state.i += 1;
	return { kind: "group", alternatives, lookaround };
}

function parseHexEscape(pattern: string, state: DlpParseState, digits: number, fallback: string): DlpRegexNode {
	const hex = pattern.slice(state.i, state.i + digits);
	if (hex.length === digits && /^[0-9a-fA-F]+$/.test(hex)) {
		state.i += digits;
		return { kind: "literal", char: String.fromCharCode(parseInt(hex, 16)) };
	}
	return { kind: "literal", char: fallback };
}

function parseDlpEscape(pattern: string, state: DlpParseState, inClass: boolean): DlpRegexNode {
	state.i += 1; // consume "\"
	if (state.i >= pattern.length) dlpParseError("trailing backslash");
	const next = pattern[state.i];
	state.i += 1;
	switch (next) {
		case "d":
			return { kind: "charset", set: charSetOfRanges(DLP_DIGIT_RANGES) };
		case "D":
			return { kind: "charset", set: charSetOfRanges(DLP_DIGIT_RANGES, true) };
		case "w":
			return { kind: "charset", set: charSetOfRanges(DLP_WORD_RANGES) };
		case "W":
			return { kind: "charset", set: charSetOfRanges(DLP_WORD_RANGES, true) };
		case "s":
			return { kind: "charset", set: charSetOfRanges(DLP_SPACE_RANGES) };
		case "S":
			return { kind: "charset", set: charSetOfRanges(DLP_SPACE_RANGES, true) };
		case "b":
			if (inClass) return { kind: "literal", char: "\b" };
			return { kind: "anchor" };
		case "B":
			return { kind: "anchor" };
		case "p":
		case "P": {
			if (pattern[state.i] === "{") {
				const close = pattern.indexOf("}", state.i + 1);
				if (close === -1) dlpParseError("unterminated unicode property escape");
				state.i = close + 1;
			}
			return { kind: "charset", set: unknownDlpCharSet() };
		}
		case "k":
			if (pattern[state.i] === "<") {
				const close = pattern.indexOf(">", state.i + 1);
				if (close === -1) dlpParseError("unterminated named backreference");
				state.i = close + 1;
			}
			return { kind: "charset", set: unknownDlpCharSet() };
		case "u":
			return parseHexEscape(pattern, state, 4, "u");
		case "x":
			return parseHexEscape(pattern, state, 2, "x");
		case "0":
			return { kind: "literal", char: "\0" };
		case "n":
			return { kind: "literal", char: "\n" };
		case "r":
			return { kind: "literal", char: "\r" };
		case "t":
			return { kind: "literal", char: "\t" };
		case "f":
			return { kind: "literal", char: "\f" };
		case "v":
			return { kind: "literal", char: "\v" };
		default:
			return { kind: "literal", char: next };
	}
}

type DlpClassItem = { kind: "char"; code: number } | { kind: "set"; set: DlpCharSet };

function parseDlpClassAtom(pattern: string, state: DlpParseState): DlpClassItem {
	const ch = pattern[state.i];
	if (ch === "\\") {
		const node = parseDlpEscape(pattern, state, true);
		if (node.kind === "literal") return { kind: "char", code: node.char.charCodeAt(0) };
		if (node.kind === "charset") return { kind: "set", set: node.set };
		return { kind: "char", code: 0x5c };
	}
	state.i += 1;
	return { kind: "char", code: pattern.charCodeAt(state.i - 1) };
}

function parseDlpCharClass(pattern: string, state: DlpParseState): DlpRegexNode {
	state.i += 1; // consume "["
	let negated = false;
	if (pattern[state.i] === "^") {
		negated = true;
		state.i += 1;
	}
	const ranges: DlpCharRange[] = [];
	const pushItem = (item: DlpClassItem): void => {
		if (item.kind === "char") ranges.push({ lo: item.code, hi: item.code });
		else ranges.push(...expandDlpCharSet(item.set));
	};
	let closed = false;
	while (state.i < pattern.length) {
		if (pattern[state.i] === "]") {
			state.i += 1;
			closed = true;
			break;
		}
		const left = parseDlpClassAtom(pattern, state);
		if (
			pattern[state.i] === "-" &&
			state.i + 1 < pattern.length &&
			pattern[state.i + 1] !== "]"
		) {
			state.i += 1;
			const right = parseDlpClassAtom(pattern, state);
			if (left.kind === "char" && right.kind === "char") {
				ranges.push({
					lo: Math.min(left.code, right.code),
					hi: Math.max(left.code, right.code),
				});
			} else {
				pushItem(left);
				ranges.push({ lo: 0x2d, hi: 0x2d });
				pushItem(right);
			}
		} else {
			pushItem(left);
		}
	}
	if (!closed) dlpParseError("unterminated character class");
	return { kind: "charset", set: { negated, ranges: mergeDlpCharRanges(ranges) } };
}

function sequencesEqual(a: readonly DlpRegexNode[], b: readonly DlpRegexNode[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((node, index) => nodesEqual(node, b[index]));
}

function nodesEqual(a: DlpRegexNode, b: DlpRegexNode): boolean {
	if (a.kind !== b.kind) return false;
	switch (a.kind) {
		case "literal":
			return a.char === (b as typeof a).char;
		case "charset":
			return charSetsEqual(a.set, (b as typeof a).set);
		case "anchor":
			return true;
		case "group": {
			const other = b as typeof a;
			if (a.lookaround !== other.lookaround) return false;
			if (a.alternatives.length !== other.alternatives.length) return false;
			return a.alternatives.every((alt, index) => sequencesEqual(alt, other.alternatives[index]));
		}
		case "quant": {
			const other = b as typeof a;
			return a.min === other.min && a.max === other.max && nodesEqual(a.child, other.child);
		}
	}
}

function findDuplicateAlternation(node: DlpRegexNode): boolean {
	if (node.kind === "group") {
		const alternatives = node.alternatives;
		for (let a = 0; a < alternatives.length; a++) {
			for (let b = a + 1; b < alternatives.length; b++) {
				if (sequencesEqual(alternatives[a], alternatives[b])) return true;
			}
		}
		return alternatives.some((sequence) => sequence.some(findDuplicateAlternation));
	}
	if (node.kind === "quant") return findDuplicateAlternation(node.child);
	return false;
}

function nodeContainsQuantifier(node: DlpRegexNode): boolean {
	if (node.kind === "quant") return true;
	if (node.kind === "group") {
		return node.alternatives.some((sequence) => sequence.some(nodeContainsQuantifier));
	}
	return false;
}

function firstCharsOfNode(node: DlpRegexNode): DlpCharSet | undefined {
	switch (node.kind) {
		case "literal":
			return literalDlpCharSet(node.char);
		case "charset":
			return node.set;
		case "anchor":
			return undefined;
		case "quant":
			return firstCharsOfNode(node.child);
		case "group": {
			if (node.lookaround) return undefined;
			const sets: DlpCharSet[] = [];
			for (const alternative of node.alternatives) {
				const first = firstCharsOfSequence(alternative);
				if (first !== undefined) sets.push(first);
			}
			return sets.length > 0 ? unionDlpCharSets(sets) : undefined;
		}
	}
}

function firstCharsOfSequence(sequence: readonly DlpRegexNode[]): DlpCharSet | undefined {
	for (const node of sequence) {
		const first = firstCharsOfNode(node);
		if (first !== undefined) return first;
	}
	return undefined;
}

interface DlpOverlapToken {
	kind: "fixed" | "variable";
	set: DlpCharSet;
}

function buildOverlapTokens(nodes: readonly DlpRegexNode[]): DlpOverlapToken[] {
	const tokens: DlpOverlapToken[] = [];
	const append = (node: DlpRegexNode): void => {
		switch (node.kind) {
			case "anchor":
				return;
			case "literal":
				tokens.push({ kind: "fixed", set: literalDlpCharSet(node.char) });
				return;
			case "charset":
				tokens.push({ kind: "fixed", set: node.set });
				return;
			case "group": {
				if (node.lookaround) return;
				if (node.alternatives.length === 1) {
					for (const child of node.alternatives[0]) append(child);
					return;
				}
				tokens.push({
					kind: "variable",
					set: firstCharsOfNode(node) ?? unknownDlpCharSet(),
				});
				return;
			}
			case "quant":
				tokens.push({
					kind: "variable",
					set: firstCharsOfNode(node) ?? unknownDlpCharSet(),
				});
				return;
		}
	};
	for (const node of nodes) append(node);
	return tokens;
}

function alternativesOverlap(a: readonly DlpRegexNode[], b: readonly DlpRegexNode[]): boolean {
	const left = buildOverlapTokens(a);
	const right = buildOverlapTokens(b);
	if (left.length === 0 || right.length === 0) return true;
	const sharedLength = Math.min(left.length, right.length);
	for (let index = 0; index < sharedLength; index++) {
		const l = left[index];
		const r = right[index];
		if (!charSetsOverlap(l.set, r.set)) return false;
		if (l.kind !== "fixed" || r.kind !== "fixed") return true;
	}
	return true;
}

function nodeHasOverlappingAlternation(node: DlpRegexNode): boolean {
	if (node.kind === "quant") return nodeHasOverlappingAlternation(node.child);
	if (node.kind !== "group") return false;
	const alternatives = node.alternatives;
	for (let a = 0; a < alternatives.length; a++) {
		for (let b = a + 1; b < alternatives.length; b++) {
			if (alternativesOverlap(alternatives[a], alternatives[b])) return true;
		}
	}
	return alternatives.some((sequence) => sequence.some(nodeHasOverlappingAlternation));
}

function findUnsafeQuantifier(node: DlpRegexNode): string | undefined {
	if (node.kind === "quant") {
		if (node.child.kind === "group") {
			if (nodeContainsQuantifier(node.child)) {
				return "must not use nested quantifiers (ReDoS risk)";
			}
			if (nodeHasOverlappingAlternation(node.child)) {
				return "must not use quantified overlapping alternation (ReDoS risk)";
			}
		}
		return findUnsafeQuantifier(node.child);
	}
	if (node.kind === "group") {
		for (const sequence of node.alternatives) {
			for (const child of sequence) {
				const unsafe = findUnsafeQuantifier(child);
				if (unsafe) return unsafe;
			}
		}
	}
	return undefined;
}

function isUnboundedQuantifier(node: DlpRegexNode): boolean {
	return node.kind === "quant" && node.max === Number.POSITIVE_INFINITY;
}

function sequenceHasAdjacentAmbiguousQuantifiers(sequence: readonly DlpRegexNode[]): boolean {
	let previous: DlpRegexNode | undefined;
	for (const node of sequence) {
		if (node.kind === "anchor" || (node.kind === "group" && node.lookaround)) continue;
		if (isUnboundedQuantifier(node)) {
			if (previous !== undefined && isUnboundedQuantifier(previous)) {
				const previousFirst = firstCharsOfNode(previous);
				const currentFirst = firstCharsOfNode(node);
				if (previousFirst && currentFirst && charSetsOverlap(previousFirst, currentFirst)) {
					return true;
				}
			}
			previous = node;
		} else {
			previous = undefined;
		}
	}
	return false;
}

function findAdjacentAmbiguousQuantifiers(node: DlpRegexNode): boolean {
	if (node.kind === "group") {
		return node.alternatives.some(
			(sequence) =>
				sequenceHasAdjacentAmbiguousQuantifiers(sequence) ||
				sequence.some(findAdjacentAmbiguousQuantifiers),
		);
	}
	if (node.kind === "quant") return findAdjacentAmbiguousQuantifiers(node.child);
	return false;
}

/**
 * Validate a DLP regex pattern fail-closed: reject invalid syntax and obvious
 * ReDoS-unsafe constructs (nested/stacked quantifiers, overlapping quantified
 * alternations, duplicate alternatives, backreferences, adjacent ambiguous
 * quantifiers).
 */
export function validateDlpPattern(pattern: unknown): string | undefined {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return "must be a non-empty regex string";
	}
	if (pattern.length > 512) return "is too long (max 512 characters)";
	if (/[\u0000-\u001f]/.test(pattern)) return "must not contain control characters";
	if (/\\[1-9]/.test(pattern)) return "must not use backreferences";

	const state: DlpParseState = { i: 0 };
	let root: DlpRegexNode;
	try {
		const alternatives = parseDlpGroupAlternatives(pattern, state);
		if (state.i < pattern.length) dlpParseError("unbalanced ')'");
		root = { kind: "group", alternatives, lookaround: false };
	} catch (err) {
		if (err instanceof DlpRegexSafetyError) return err.message;
		if (err instanceof DlpRegexParseError) {
			return `is not a valid regular expression (${err.message})`;
		}
		throw err;
	}

	try {
		new RegExp(pattern, "g");
	} catch (err) {
		return `is not a valid regular expression (${err instanceof Error ? err.message : String(err)})`;
	}

	if (findDuplicateAlternation(root)) {
		return "must not use duplicate alternation (ReDoS risk)";
	}
	const quantifierError = findUnsafeQuantifier(root);
	if (quantifierError) return quantifierError;
	if (findAdjacentAmbiguousQuantifiers(root)) {
		return "must not use adjacent ambiguous quantifiers (ReDoS risk)";
	}
	return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a `dlp` policy block. Repo-tier allowlistPatterns fail closed. */
export function validateDlpConfig(
	raw: unknown,
	options: { tier?: "host" | "repo" } = {},
): DlpValidationResult {
	if (!isPlainObject(raw)) return { ok: false, error: "dlp must be an object" };
	const errors: string[] = [];
	for (const key of Object.keys(raw)) {
		if (!DLP_KEYS.has(key)) errors.push(`dlp has unknown key "${key}"`);
	}
	if (options.tier === "repo" && Object.prototype.hasOwnProperty.call(raw, "allowlistPatterns")) {
		errors.push("dlp.allowlistPatterns is permitted at the host tier only");
	}
	const mode = raw.mode;
	if (typeof mode !== "string" || !(DLP_MODES as readonly string[]).includes(mode)) {
		errors.push(`dlp.mode must be one of: ${DLP_MODES.join(", ")}`);
	}
	const builtin = raw.builtin;
	if (builtin !== undefined && typeof builtin !== "boolean") {
		errors.push("dlp.builtin must be a boolean");
	}
	const customPatterns: DlpCustomPattern[] = [];
	if (raw.customPatterns !== undefined) {
		if (!Array.isArray(raw.customPatterns)) {
			errors.push("dlp.customPatterns must be an array");
		} else {
			const seenIds = new Set<string>();
			for (let i = 0; i < raw.customPatterns.length; i++) {
				const entry = raw.customPatterns[i];
				if (!isPlainObject(entry)) {
					errors.push(`dlp.customPatterns[${i}] must be an object`);
					continue;
				}
				for (const key of Object.keys(entry)) {
					if (!DLP_CUSTOM_KEYS.has(key)) {
						errors.push(`dlp.customPatterns[${i}] has unknown key "${key}"`);
					}
				}
				const id = entry.id;
				const pattern = entry.pattern;
				let idValid = true;
				if (typeof id !== "string" || id.trim() === "" || id.trim() !== id) {
					errors.push(`dlp.customPatterns[${i}].id must be a non-empty string without surrounding whitespace`);
					idValid = false;
				} else if (seenIds.has(id)) {
					errors.push(`dlp.customPatterns[${i}].id "${id}" is duplicated`);
					idValid = false;
				} else {
					seenIds.add(id);
				}
				const patternError = validateDlpPattern(pattern);
				if (patternError) {
					errors.push(`dlp.customPatterns[${i}].pattern ${patternError}`);
					continue;
				}
				if (idValid) customPatterns.push({ id: id as string, pattern: pattern as string });
			}
		}
	}
	const allowlistPatterns: string[] = [];
	if (raw.allowlistPatterns !== undefined) {
		if (options.tier === "repo") {
			// Already recorded above; skip further validation noise.
		} else if (!Array.isArray(raw.allowlistPatterns)) {
			errors.push("dlp.allowlistPatterns must be an array of regex strings");
		} else {
			for (let i = 0; i < raw.allowlistPatterns.length; i++) {
				const pattern = raw.allowlistPatterns[i];
				const patternError = validateDlpPattern(pattern);
				if (patternError) {
					errors.push(`dlp.allowlistPatterns[${i}] ${patternError}`);
					continue;
				}
				allowlistPatterns.push(pattern as string);
			}
		}
	}
	if (errors.length > 0) return { ok: false, error: errors.join("; ") };
	return {
		ok: true,
		value: {
			mode: mode as DlpMode,
			...(typeof builtin === "boolean" ? { builtin } : {}),
			...(raw.customPatterns !== undefined ? { customPatterns } : {}),
			...(allowlistPatterns.length > 0 ? { allowlistPatterns } : {}),
		},
	};
}

/** True when an effective DLP policy mode requires persisted-surface scrubbing. */
export function dlpScrubsDlpMode(mode: DlpMode | undefined): boolean {
	return mode === "redact" || mode === "block";
}

/** Compile a serializable DLP config into its runnable matcher form. */
export function resolveDlpPolicy(dlp: EffectiveDlpPolicy | DlpPolicyDoc | undefined): ResolvedDlpPolicy | undefined {
	if (!dlp) return undefined;
	const builtin = dlp.builtin !== false;
	const customPatterns = dlp.customPatterns ?? [];
	const allowlistPatterns = dlp.allowlistPatterns ?? [];
	const patterns: CompiledDlpPattern[] = [];
	let order = 0;
	if (builtin) {
		for (const builtinPattern of BUILTIN_DLP_PATTERNS) {
			patterns.push({ id: builtinPattern.id, regex: new RegExp(builtinPattern.source, builtinPattern.flags), order: order++ });
		}
	}
	for (const custom of customPatterns) {
		const defect = validateDlpPattern(custom.pattern);
		if (defect) {
			throw new Error(`refusing unsafe DLP custom pattern "${custom.id}": ${defect}`);
		}
		patterns.push({ id: custom.id, regex: new RegExp(custom.pattern, "g"), order: order++ });
	}
	const allowlist: RegExp[] = [];
	for (const pattern of allowlistPatterns) {
		const defect = validateDlpPattern(pattern);
		if (defect) throw new Error(`refusing unsafe DLP allowlist pattern: ${defect}`);
		allowlist.push(new RegExp(pattern));
	}
	return {
		mode: dlp.mode,
		builtin,
		customPatterns,
		allowlistPatterns,
		patterns,
		allowlist,
	};
}

export function isResolvedDlpPolicy(
	value: EffectiveDlpPolicy | ResolvedDlpPolicy | undefined,
): value is ResolvedDlpPolicy {
	return value !== undefined && Array.isArray((value as ResolvedDlpPolicy).patterns);
}

/** Scan text for all non-overlapping secret matches in deterministic order. */
export function scanDlpText(text: string, dlp: ResolvedDlpPolicy): DlpScanResult {
	if (typeof text !== "string" || text.length === 0 || dlp.patterns.length === 0) {
		return { matches: [], ruleIds: [] };
	}
	const raw: Array<DlpMatch & { order: number }> = [];
	for (const compiled of dlp.patterns) {
		const regex = new RegExp(compiled.regex.source, compiled.regex.flags);
		let match: RegExpExecArray | null;
		while ((match = regex.exec(text)) !== null) {
			if (match[0].length === 0) {
				regex.lastIndex += 1;
				continue;
			}
			const allowed = dlp.allowlist.some((pattern) => pattern.test(match![0]));
			if (!allowed) {
				raw.push({
					ruleId: compiled.id,
					start: match.index,
					end: match.index + match[0].length,
					value: match[0],
					order: compiled.order,
				});
			}
		}
	}
	raw.sort((a, b) => {
		if (a.start !== b.start) return a.start - b.start;
		const lenDiff = b.end - b.start - (a.end - a.start);
		if (lenDiff !== 0) return lenDiff;
		return a.order - b.order;
	});
	const matches: DlpMatch[] = [];
	let cursor = 0;
	for (const candidate of raw) {
		if (candidate.start < cursor) continue;
		matches.push({
			ruleId: candidate.ruleId,
			start: candidate.start,
			end: candidate.end,
			value: candidate.value,
		});
		cursor = candidate.end;
	}
	const ruleIds: string[] = [];
	for (const match of matches) if (!ruleIds.includes(match.ruleId)) ruleIds.push(match.ruleId);
	return { matches, ruleIds };
}

/** Deterministic replacement with `[REDACTED:<ruleId>]`. */
export function redactDlpText(
	text: string,
	dlp: ResolvedDlpPolicy,
): { text: string; changed: boolean; ruleIds: string[] } {
	const scanned = scanDlpText(text, dlp);
	if (scanned.matches.length === 0) return { text, changed: false, ruleIds: [] };
	let out = "";
	let cursor = 0;
	for (const match of scanned.matches) {
		out += text.slice(cursor, match.start);
		out += `[REDACTED:${match.ruleId}]`;
		cursor = match.end;
	}
	out += text.slice(cursor);
	return { text: out, changed: true, ruleIds: scanned.ruleIds };
}

/** Convenience: resolve (if needed) and redact one string when mode is redact/block. */
export function scrubTextForDlp(
	text: string,
	dlp: EffectiveDlpPolicy | ResolvedDlpPolicy | undefined,
): string {
	if (!dlp) return text;
	const policy = isResolvedDlpPolicy(dlp) ? dlp : resolveDlpPolicy(dlp);
	if (!policy || !dlpScrubsDlpMode(policy.mode)) return text;
	return redactDlpText(text, policy).text;
}

/** Build a redactor function for persisted surfaces, or undefined when DLP is absent/audit-only. */
export function dlpRedactorFor(
	dlp: EffectiveDlpPolicy | ResolvedDlpPolicy | undefined,
): ((text: string) => string) | undefined {
	if (!dlp) return undefined;
	const policy = isResolvedDlpPolicy(dlp) ? dlp : resolveDlpPolicy(dlp);
	if (!policy || !dlpScrubsDlpMode(policy.mode)) return undefined;
	return (text: string) => redactDlpText(text, policy).text;
}

function redactValueInternal(value: unknown, dlp: ResolvedDlpPolicy, seen: WeakSet<object>): unknown {
	if (typeof value === "string") return redactDlpText(value, dlp).text;
	if (value === null || typeof value !== "object") return value;
	// Cycle-only guard: no depth cap, so arbitrarily deep persisted JSON is
	// scrubbed instead of silently returned raw.
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => redactValueInternal(item, dlp, seen));
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			out[key] = redactValueInternal(entry, dlp, seen);
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

/** Scrub every string in an arbitrary structured value (persisted details). */
export function redactDlpValue(
	value: unknown,
	dlp: EffectiveDlpPolicy | ResolvedDlpPolicy,
): unknown {
	const policy = isResolvedDlpPolicy(dlp) ? dlp : resolveDlpPolicy(dlp);
	if (!policy || !dlpScrubsDlpMode(policy.mode)) return value;
	return redactValueInternal(value, policy, new WeakSet<object>());
}

/**
 * Wrap a per-run Logger so message and data strings are scrubbed when DLP is
 * active in redact/block mode. Never mutates global logging state; each run's
 * wrapper is independent so concurrent mixed-policy runs cannot leak redactors.
 */
export function wrapLoggerWithDlp(
	log: Logger,
	dlp: EffectiveDlpPolicy | ResolvedDlpPolicy | undefined,
): Logger {
	if (!dlp) return log;
	const policy = isResolvedDlpPolicy(dlp) ? dlp : resolveDlpPolicy(dlp);
	if (!policy || !dlpScrubsDlpMode(policy.mode)) return log;
	const scrubMessage = (message: string): string => redactDlpText(message, policy).text;
	const scrubData = (data?: Record<string, unknown>): Record<string, unknown> | undefined => {
		if (data === undefined) return undefined;
		return redactValueInternal(data, policy, new WeakSet<object>()) as Record<string, unknown>;
	};
	return {
		debug: (message, data) => log.debug(scrubMessage(message), scrubData(data)),
		info: (message, data) => log.info(scrubMessage(message), scrubData(data)),
		warn: (message, data) => log.warn(scrubMessage(message), scrubData(data)),
		error: (message, data) => log.error(scrubMessage(message), scrubData(data)),
	};
}

export interface ToolResultContentRedaction {
	content: Array<Record<string, unknown>>;
	changed: boolean;
	ruleIds: string[];
}

/**
 * Redact text blocks of a tool result `content` array and report matched rule IDs.
 * Non-text blocks (images) pass through untouched.
 */
export function redactToolContentBlocks(
	content: readonly unknown[],
	dlp: ResolvedDlpPolicy,
): ToolResultContentRedaction {
	const out: Array<Record<string, unknown>> = [];
	const ruleIds: string[] = [];
	let changed = false;
	for (const rawBlock of content) {
		if (typeof rawBlock !== "object" || rawBlock === null || Array.isArray(rawBlock)) {
			out.push(rawBlock as Record<string, unknown>);
			continue;
		}
		const block = rawBlock as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") {
			const result = redactDlpText(block.text, dlp);
			if (result.changed) {
				changed = true;
				for (const id of result.ruleIds) if (!ruleIds.includes(id)) ruleIds.push(id);
				out.push({ ...block, text: result.text });
				continue;
			}
		}
		out.push(block);
	}
	return { content: out, changed, ruleIds };
}

/** Collect rule IDs matching any string nested in a structured value. */
export function scanDlpValue(
	value: unknown,
	dlp: ResolvedDlpPolicy,
	seen: WeakSet<object> = new WeakSet<object>(),
): string[] {
	if (typeof value === "string") return scanDlpText(value, dlp).ruleIds;
	if (value === null || typeof value !== "object") return [];
	if (seen.has(value)) return [];
	seen.add(value);
	const out: string[] = [];
	try {
		if (Array.isArray(value)) {
			for (const item of value) {
				for (const id of scanDlpValue(item, dlp, seen)) if (!out.includes(id)) out.push(id);
			}
			return out;
		}
		for (const entry of Object.values(value as Record<string, unknown>)) {
			for (const id of scanDlpValue(entry, dlp, seen)) if (!out.includes(id)) out.push(id);
		}
		return out;
	} finally {
		seen.delete(value);
	}
}
