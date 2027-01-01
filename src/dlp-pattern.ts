// Purpose: Zero-dependency DLP regex pattern validation — AST parser, character-set algebra, and ReDoS analyzer.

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
			// A single trailing `?` is a lazy modifier, not a second quantifier.
			if (pattern[state.i] === "?") state.i += 1;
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
				throw new DlpRegexSafetyError("must not use backreferences");
			}
			return { kind: "literal", char: "k" };
		case "c": {
			const letter = pattern[state.i];
			if (!(letter !== undefined && /[A-Za-z]/.test(letter))) {
				throw new DlpRegexSafetyError("must not use invalid control escapes");
			}
			state.i += 1;
			return { kind: "literal", char: String.fromCharCode(letter.toUpperCase().charCodeAt(0) & 0x1f) };
		}
		case "u":
			return parseHexEscape(pattern, state, 4, "u");
		case "x":
			return parseHexEscape(pattern, state, 2, "x");
		case "0":
			if (/[0-7]/.test(pattern[state.i] ?? "")) {
				throw new DlpRegexSafetyError("must not use legacy octal escapes");
			}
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

interface DlpLengthRange {
	min: number;
	max: number;
}

function multiplyLength(value: number, factor: number): number {
	if (value === 0 || factor === 0) return 0;
	if (value === Number.POSITIVE_INFINITY || factor === Number.POSITIVE_INFINITY) {
		return Number.POSITIVE_INFINITY;
	}
	return value * factor;
}

function sequenceLengthRange(sequence: readonly DlpRegexNode[]): DlpLengthRange {
	let min = 0;
	let max = 0;
	for (const node of sequence) {
		const range = nodeLengthRange(node);
		min += range.min;
		max += range.max;
	}
	return { min, max };
}

function nodeLengthRange(node: DlpRegexNode): DlpLengthRange {
	switch (node.kind) {
		case "anchor":
			return { min: 0, max: 0 };
		case "literal":
		case "charset":
			return { min: 1, max: 1 };
		case "quant": {
			const child = nodeLengthRange(node.child);
			return {
				min: multiplyLength(child.min, node.min),
				max: multiplyLength(child.max, node.max),
			};
		}
		case "group": {
			if (node.lookaround) return { min: 0, max: 0 };
			let min = Number.POSITIVE_INFINITY;
			let max = 0;
			for (const alternative of node.alternatives) {
				const range = sequenceLengthRange(alternative);
				min = Math.min(min, range.min);
				max = Math.max(max, range.max);
			}
			return { min, max };
		}
	}
}

interface DlpAdjacencyState {
	violation: boolean;
	/** First-char sets of preceding variable-length nodes reachable through nullable nodes. */
	active: DlpCharSet[];
}

function analyzeAdjacentNode(node: DlpRegexNode, active: readonly DlpCharSet[]): DlpAdjacencyState {
	switch (node.kind) {
		case "anchor":
			return { violation: false, active: [...active] };
		case "literal":
		case "charset":
			// A fixed single-character atom breaks adjacency.
			return { violation: false, active: [] };
		case "group": {
			if (node.lookaround) {
				for (const alternative of node.alternatives) {
					const result = analyzeAdjacentSequence(alternative, []);
					if (result.violation) return result;
				}
				// Lookarounds are zero-width and do not consume, so preceding
				// variable-length quantifiers remain reachable after them.
				return { violation: false, active: [...active] };
			}
			const merged: DlpCharSet[] = [];
			for (const alternative of node.alternatives) {
				const result = analyzeAdjacentSequence(alternative, active);
				if (result.violation) return result;
				merged.push(...result.active);
			}
			if (node.alternatives.length > 1) {
				const range = nodeLengthRange(node);
				if (range.min < range.max) {
					// An unquantified variable-length alternation behaves like a
					// variable-length atom: its first char is reachable after it.
					const currentFirst = firstCharsOfNode(node) ?? unknownDlpCharSet();
					if (active.some((previous) => charSetsOverlap(previous, currentFirst))) {
						return { violation: true, active: [...active] };
					}
					return { violation: false, active: [...merged, currentFirst] };
				}
			}
			return { violation: false, active: merged };
		}
		case "quant": {
			// Nested quantifiers are rejected elsewhere; still check any inner
			// sequence (e.g. a quantified group's alternatives) for adjacency.
			const inner = analyzeAdjacentNode(node.child, []);
			if (inner.violation) return inner;
			const range = nodeLengthRange(node);
			const variable = range.min < range.max;
			const currentFirst = firstCharsOfNode(node) ?? unknownDlpCharSet();
			if (variable && active.some((previous) => charSetsOverlap(previous, currentFirst))) {
				return { violation: true, active: [...active] };
			}
			if (range.min === 0) {
				return { violation: false, active: variable ? [...active, currentFirst] : [...active] };
			}
			return { violation: false, active: variable ? [currentFirst] : [] };
		}
	}
}

function analyzeAdjacentSequence(
	sequence: readonly DlpRegexNode[],
	activeIn: readonly DlpCharSet[],
): DlpAdjacencyState {
	let active = [...activeIn];
	for (const node of sequence) {
		const result = analyzeAdjacentNode(node, active);
		if (result.violation) return result;
		active = result.active;
	}
	return { violation: false, active };
}

function findAdjacentAmbiguousQuantifiers(node: DlpRegexNode): boolean {
	return analyzeAdjacentNode(node, []).violation;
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
