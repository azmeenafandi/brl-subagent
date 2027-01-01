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

interface DlpRegexAlternative {
	/** Exact literal branch spelling when the branch contains only literals; otherwise null. */
	literal: string | null;
	/** Leading literal prefix (may be non-empty for a complex branch such as `a+`). */
	prefix: string;
	/** Raw branch source, used to reject duplicate complex alternatives. */
	source: string;
}

type DlpRegexAtom =
	| { kind: "group"; bodyHasQuantifier: boolean; alternatives: DlpRegexAlternative[]; hasAlternation: boolean }
	| { kind: "other" }
	| { kind: "quantified" };

interface DlpRegexFrame {
	bodyHasQuantifier: boolean;
	hasAlternation: boolean;
	alternatives: DlpRegexAlternative[];
	altStart: number;
	literal: string | null;
	prefix: string;
	prefixOpen: boolean;
	lastAtom: DlpRegexAtom | null;
	lastWasQuantifier: boolean;
}

function newDlpRegexFrame(altStart: number): DlpRegexFrame {
	return {
		bodyHasQuantifier: false,
		hasAlternation: false,
		alternatives: [],
		altStart,
		literal: "",
		prefix: "",
		prefixOpen: true,
		lastAtom: null,
		lastWasQuantifier: false,
	};
}

function finishDlpRegexAlternative(frame: DlpRegexFrame, end: number, pattern: string): void {
	frame.alternatives.push({
		literal: frame.literal,
		prefix: frame.prefix,
		source: pattern.slice(frame.altStart, end),
	});
}

function branchesOverlap(a: DlpRegexAlternative, b: DlpRegexAlternative): boolean {
	const prefixRelated = (x: string, y: string): boolean => x.startsWith(y) || y.startsWith(x);
	if (a.literal !== null && b.literal !== null) return prefixRelated(a.literal, b.literal);
	if (a.literal !== null && b.prefix.length > 0) return prefixRelated(a.literal, b.prefix);
	if (b.literal !== null && a.prefix.length > 0) return prefixRelated(b.literal, a.prefix);
	if (a.prefix.length > 0 && b.prefix.length > 0 && (a.prefix !== b.prefix || a.source === b.source)) {
		return prefixRelated(a.prefix, b.prefix);
	}
	return false;
}

function duplicateDlpAlternatives(alternatives: DlpRegexAlternative[]): boolean {
	for (let a = 0; a < alternatives.length; a++) {
		for (let b = a + 1; b < alternatives.length; b++) {
			const x = alternatives[a];
			const y = alternatives[b];
			if (
				(x.literal !== null && y.literal !== null && x.literal === y.literal) ||
				x.source === y.source
			) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Validate a DLP regex pattern fail-closed: reject invalid syntax and obvious
 * ReDoS-unsafe constructs (nested/stacked quantifiers, overlapping quantified
 * alternations, duplicate alternatives, backreferences).
 */
export function validateDlpPattern(pattern: unknown): string | undefined {
	if (typeof pattern !== "string" || pattern.length === 0) {
		return "must be a non-empty regex string";
	}
	if (pattern.length > 512) return "is too long (max 512 characters)";
	if (/[\u0000-\u001f]/.test(pattern)) return "must not contain control characters";
	if (/\\[1-9]/.test(pattern)) return "must not use backreferences";

	const stack: DlpRegexFrame[] = [newDlpRegexFrame(0)];
	let i = 0;
	while (i < pattern.length) {
		const frame = stack[stack.length - 1];
		const ch = pattern[i];

		if (ch === "\\") {
			const next = pattern[i + 1];
			if (next === undefined) {
				i += 1;
				frame.literal = null;
				frame.prefixOpen = false;
				frame.lastAtom = { kind: "other" };
				frame.lastWasQuantifier = false;
				continue;
			}
			const isLiteralEscape = !/[dDwWsSbBpPkKcux0-9]/.test(next);
			if (isLiteralEscape) {
				const literalChar = next;
				if (frame.literal !== null) frame.literal += literalChar;
				if (frame.prefixOpen) frame.prefix += literalChar;
			} else {
				frame.literal = null;
				frame.prefixOpen = false;
			}
			i += 2;
			frame.lastAtom = { kind: "other" };
			frame.lastWasQuantifier = false;
			continue;
		}

		if (ch === "[") {
			// Character class: consume through the matching unescaped `]`.
			i += 1;
			if (pattern[i] === "^") i += 1;
			if (pattern[i] === "]") i += 1;
			while (i < pattern.length) {
				if (pattern[i] === "\\") {
					i += 2;
					continue;
				}
				if (pattern[i] === "]") {
					i += 1;
					break;
				}
				i += 1;
			}
			frame.literal = null;
			frame.prefixOpen = false;
			frame.lastAtom = { kind: "other" };
			frame.lastWasQuantifier = false;
			continue;
		}

		if (ch === "(") {
			let openLen = 1;
			if (pattern[i + 1] === "?") {
				if (pattern[i + 2] === ":") openLen = 3;
				else if (pattern[i + 2] === "=" || pattern[i + 2] === "!") openLen = 3;
				else if ((pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!"))) openLen = 4;
				else if (pattern[i + 2] === "<") {
					const closeAngle = pattern.indexOf(">", i + 3);
					openLen = closeAngle === -1 ? 2 : closeAngle - i + 1;
				} else {
					openLen = 2;
				}
				// Consume a named-group `<name>` prefix only through its `>`.
				if (pattern[i + 2] === "<" && openLen === 2) openLen = 3;
			}
			frame.lastAtom = null;
			frame.lastWasQuantifier = false;
			stack.push(newDlpRegexFrame(i + openLen));
			i += openLen;
			continue;
		}

		if (ch === ")") {
			finishDlpRegexAlternative(frame, i, pattern);
			if (frame.hasAlternation && duplicateDlpAlternatives(frame.alternatives)) {
				return "must not use duplicate alternation (ReDoS risk)";
			}
			stack.pop();
			const parent = stack[stack.length - 1];
			if (!parent) {
				return "is not a valid regular expression (unbalanced ')')";
			}
			const groupAtom: DlpRegexAtom = {
				kind: "group",
				bodyHasQuantifier: frame.bodyHasQuantifier,
				alternatives: frame.alternatives,
				hasAlternation: frame.hasAlternation,
			};
			parent.literal = null;
			parent.prefixOpen = false;
			parent.bodyHasQuantifier = parent.bodyHasQuantifier || frame.bodyHasQuantifier;
			parent.lastAtom = groupAtom;
			parent.lastWasQuantifier = false;
			i += 1;
			continue;
		}

		if (ch === "|") {
			finishDlpRegexAlternative(frame, i, pattern);
			frame.hasAlternation = true;
			frame.altStart = i + 1;
			frame.literal = "";
			frame.prefix = "";
			frame.prefixOpen = true;
			frame.lastAtom = null;
			frame.lastWasQuantifier = false;
			i += 1;
			continue;
		}

		const isStarPlusQuestion = ch === "*" || ch === "+" || ch === "?";
		let quantifierLen = 0;
		if (isStarPlusQuestion) {
			quantifierLen = 1;
		} else if (ch === "{") {
			const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i));
			if (match) quantifierLen = match[0].length;
		}

		if (quantifierLen > 0) {
			if (frame.lastWasQuantifier) return "must not use consecutive quantifiers";
			const atom = frame.lastAtom;
			if (atom?.kind === "group") {
				if (atom.bodyHasQuantifier) return "must not use nested quantifiers (ReDoS risk)";
				if (atom.hasAlternation && atom.alternatives.length > 1) {
					for (let a = 0; a < atom.alternatives.length; a++) {
						for (let b = a + 1; b < atom.alternatives.length; b++) {
							if (branchesOverlap(atom.alternatives[a], atom.alternatives[b])) {
								return "must not use quantified overlapping alternation (ReDoS risk)";
							}
						}
					}
				}
			}
			frame.bodyHasQuantifier = true;
			frame.literal = null;
			frame.prefixOpen = false;
			frame.lastAtom = { kind: "quantified" };
			frame.lastWasQuantifier = true;
			i += quantifierLen;
			continue;
		}

		if (ch === "." || ch === "^" || ch === "$") {
			frame.literal = null;
			frame.prefixOpen = false;
			frame.lastAtom = { kind: "other" };
			frame.lastWasQuantifier = false;
			i += 1;
			continue;
		}

		// Ordinary literal character.
		if (frame.literal !== null) frame.literal += ch;
		if (frame.prefixOpen) frame.prefix += ch;
		frame.lastAtom = { kind: "other" };
		frame.lastWasQuantifier = false;
		i += 1;
	}

	if (stack.length !== 1) {
		return "is not a valid regular expression (unbalanced '(')";
	}
	const root = stack[0];
	finishDlpRegexAlternative(root, pattern.length, pattern);
	if (root.hasAlternation && duplicateDlpAlternatives(root.alternatives)) {
		return "must not use duplicate alternation (ReDoS risk)";
	}

	try {
		new RegExp(pattern, "g");
	} catch (err) {
		return `is not a valid regular expression (${err instanceof Error ? err.message : String(err)})`;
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
