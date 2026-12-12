// Purpose: Extract `node scripts/<tool>.mjs …` invocations from briefs/references and validate them against `CLI_SPEC` (issue #653).
//
// Pure, zero-I/O library shared by `scripts/check-brief-usage.mjs` (CLI + CI) and
// `.pi/extensions/brief-usage-guard/index.ts` (pre-dispatch hook).

const TOOL_NAME_RE = /^[a-zA-Z0-9._-]+\.mjs$/;
const INVOCATION_RE = /\bnode\s+scripts\/([a-zA-Z0-9._-]+\.mjs)(?=\s|$|[`'"|;&)>.,:])/g;
const FENCE_RE = /^[\t ]*(```+|~~~+)/;

/**
 * Validate that a loaded `CLI_SPEC` object has the required structure.
 * A script with no valid `CLI_SPEC` or no usage text is an exit-2 refusal, never a pass.
 */
export function validateSpecShape(spec) {
	if (!spec || typeof spec !== "object") return { ok: false, reason: "CLI_SPEC is missing or not an object" };
	if (typeof spec.name !== "string" || spec.name.trim() === "") {
		return { ok: false, reason: "CLI_SPEC.name must be a non-empty string" };
	}
	if (typeof spec.usage !== "string" || spec.usage.trim() === "") {
		return { ok: false, reason: "CLI_SPEC.usage must be a non-empty string" };
	}
	if (!Array.isArray(spec.modes) || spec.modes.length === 0) {
		return { ok: false, reason: "CLI_SPEC.modes must be a non-empty array" };
	}
	for (const mode of spec.modes) {
		if (!mode || typeof mode !== "object" || typeof mode.name !== "string" || mode.name.trim() === "") {
			return { ok: false, reason: "every CLI_SPEC mode must carry a non-empty name" };
		}
	}
	return { ok: true };
}

/** Check that a script filename is a single safe `.mjs` basename (no path traversal). */
export function isSafeToolName(name) {
	return typeof name === "string" && TOOL_NAME_RE.test(name) && !name.includes("..");
}

/**
 * Find the end of one shell command segment starting at `start` in `text`.
 * Respects single/double quotes, `$(...)`, `<...>` placeholders, and unspaced `|` inside
 * synopsis values like `approve|approve-with-nits|changes-requested` or `C1|C2|C3`.
 */
function findCommandEnd(text, start) {
	let inSingle = false;
	let inDouble = false;
	let substDepth = 0;
	let angleDepth = 0;

	for (let i = start; i < text.length; i += 1) {
		const ch = text[i];
		const prev = i > 0 ? text[i - 1] : " ";
		const next = i + 1 < text.length ? text[i + 1] : "";

		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\" && next !== "") {
				i += 1;
				continue;
			}
			if (ch === '"') inDouble = false;
			continue;
		}
		if (substDepth > 0) {
			if (ch === "'") {
				inSingle = true;
			} else if (ch === '"') {
				inDouble = true;
			} else if (ch === "(") {
				substDepth += 1;
			} else if (ch === ")") {
				substDepth -= 1;
			}
			continue;
		}
		if (angleDepth > 0) {
			if (ch === ">") angleDepth -= 1;
			continue;
		}

		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "$" && next === "(") {
			substDepth = 1;
			i += 1;
			continue;
		}
		if (ch === "<") {
			// Placeholder like `<n>`, `<path|->`, `<vitest args…>`, `<root>/review-<n>`
			const closeIdx = text.indexOf(">", i + 1);
			if (closeIdx !== -1 && !/[\r\n]/.test(text.slice(i + 1, closeIdx))) {
				angleDepth = 1;
				continue;
			}
			// Shell input redirection `< file` (whitespace before `<`)
			if (/\s/.test(prev)) return i;
			continue;
		}

		if (ch === "\\" && next !== "") {
			i += 1;
			continue;
		}
		if (ch === "`") return i;
		if (ch === "#" && /\s/.test(prev)) return i;
		if (ch === "→") return i;
		if (ch === ";") return i;
		if (ch === "&" && next === "&") return i;
		if (ch === "|" && next === "|") return i;
		if (ch === "|" && /\s/.test(prev)) return i;
		if (ch === ">" && /\s/.test(prev)) return i;
		if (ch === "2" && next === ">" && /\s/.test(prev)) return i;
		if (ch === "1" && next === ">" && /\s/.test(prev)) return i;
		if (ch === ")" && /\s/.test(prev)) return i;
	}
	return text.length;
}

const COMMAND_PREFIX_RE = /^(?:[\t ]*(?:[-*+]|\d+\.|\$)?[\t ]*|.*(?:\|\s*|--\s+|&&\s+|\|\|\s+|;\s*))$/;
const PROSE_CONNECTOR_RE = /^(?:and|or|then|before|after|when|where|which|that|to|for|with|from|into|so|but|if|as|in|on|at|by|is|are|was|were|exits?|prints?|returns?|checks?|runs?|passes?|fails?)$/i;
const LIKELY_ARG_RE = /^(?:--?[^\s]|<[^>]+>|['"]|\$\(|\/|~\/|\.\.?\/|[^\s]*\/[^\s]*|[^\s]+\.(?:md|json|mjs|ts|sh|txt|log)$|\d+$|[0-9a-f]{7,40}$)/i;

/**
 * When `node scripts/<tool>.mjs …` appears mid-sentence in plain prose (outside fences and
 * backticks), stop consuming arguments once trailing English prose begins.
 */
function trimProseTail(rawArgs) {
	if (rawArgs === "") return "";
	let out = "";
	let i = 0;
	let expectValue = false;

	while (i < rawArgs.length) {
		const wsStart = i;
		while (i < rawArgs.length && /\s/.test(rawArgs[i])) i += 1;
		const ws = rawArgs.slice(wsStart, i);
		if (i >= rawArgs.length) break;

		const tokStart = i;
		// Read one shell-aware token
		while (i < rawArgs.length && !/\s/.test(rawArgs[i])) {
			const ch = rawArgs[i];
			if (ch === "'" || ch === '"') {
				const q = ch;
				i += 1;
				while (i < rawArgs.length && rawArgs[i] !== q) {
					if (q === '"' && rawArgs[i] === "\\" && i + 1 < rawArgs.length) i += 2;
					else i += 1;
				}
				if (i < rawArgs.length) i += 1;
			} else if (ch === "$" && rawArgs[i + 1] === "(") {
				let depth = 1;
				i += 2;
				while (i < rawArgs.length && depth > 0) {
					if (rawArgs[i] === "(") depth += 1;
					else if (rawArgs[i] === ")") depth -= 1;
					i += 1;
				}
			} else if (ch === "<") {
				const closeIdx = rawArgs.indexOf(">", i + 1);
				if (closeIdx !== -1) i = closeIdx + 1;
				else i += 1;
			} else {
				i += 1;
			}
		}
		const tok = rawArgs.slice(tokStart, i);
		const stripped = tok.replace(/[.,;:)]+$/, "");
		const endedSentence = stripped !== tok && /[.,;:)]$/.test(tok) && !/^['"<]/.test(tok);

		if (tok.startsWith("-") && tok !== "-") {
			out += ws + stripped;
			expectValue = !stripped.includes("=");
			if (endedSentence) break;
			continue;
		}
		if (expectValue) {
			if (PROSE_CONNECTOR_RE.test(stripped)) break;
			out += ws + stripped;
			expectValue = false;
			if (endedSentence) break;
			continue;
		}
		if (LIKELY_ARG_RE.test(stripped) || stripped === "-" || stripped === "--") {
			out += ws + stripped;
			if (stripped === "--") {
				out += rawArgs.slice(i);
				break;
			}
			if (endedSentence) break;
			continue;
		}
		break;
	}
	return out.trim();
}

/**
 * Extract all `node scripts/<tool>.mjs …` invocations from one logical command string.
 */
function extractFromSegment(segment, line, source) {
	const results = [];
	INVOCATION_RE.lastIndex = 0;
	let match;
	while ((match = INVOCATION_RE.exec(segment)) !== null) {
		const tool = match[1];
		const prefix = segment.slice(0, match.index);
		const argsStart = match.index + match[0].length;
		const end = findCommandEnd(segment, argsStart);
		let rawArgs = segment.slice(argsStart, end).trim();
		if (source === "prose") {
			if (!COMMAND_PREFIX_RE.test(prefix)) {
				rawArgs = trimProseTail(rawArgs);
			} else {
				rawArgs = rawArgs.replace(/[.,;:)]+$/, "").trim();
			}
		}
		results.push({
			tool,
			raw: `node scripts/${tool}${rawArgs === "" ? "" : ` ${rawArgs}`}`,
			rawArgs,
			line,
			source,
		});
	}
	return results;
}

/**
 * Join backslash-continued lines in a list of `{ text, line }` entries into logical lines.
 */
function joinContinuations(entries) {
	const logical = [];
	let current = null;
	for (const entry of entries) {
		const trimmedRight = entry.text.replace(/[ \t]+$/, "");
		const continues = trimmedRight.endsWith("\\") && !trimmedRight.endsWith("\\\\");
		const piece = continues ? trimmedRight.slice(0, -1) : entry.text;
		if (current === null) {
			current = { text: piece, line: entry.line };
		} else {
			current.text += ` ${piece.trimStart()}`;
		}
		if (!continues) {
			logical.push(current);
			current = null;
		}
	}
	if (current !== null) logical.push(current);
	return logical;
}

/**
 * Extract every `node scripts/<tool>.mjs …` invocation from markdown or plain-text brief content.
 *
 * Handles:
 *  - fenced code blocks (``` / ~~~), including `\` line continuations, pipes, `run.sh --`, `#` comments;
 *  - inline backtick spans (including multi-line wrapped spans like review templates);
 *  - plain-text lines outside fences/backticks (live dispatch prompts without markdown formatting).
 */
export function extractInvocations(text) {
	const rawLines = String(text ?? "").split(/\r?\n/);
	const invocations = [];

	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceBuffer = [];
	let outsideBuffer = [];

	const flushFence = () => {
		if (fenceBuffer.length === 0) return;
		for (const item of joinContinuations(fenceBuffer)) {
			invocations.push(...extractFromSegment(item.text, item.line, "fence"));
		}
		fenceBuffer = [];
	};

	const flushOutside = () => {
		if (outsideBuffer.length === 0) return;
		// Track line start offsets in the joined outside block so multi-line backtick spans
		// report their exact starting 1-based line number.
		const startLines = [];
		const parts = [];
		let offset = 0;
		for (const entry of outsideBuffer) {
			startLines.push({ offset, line: entry.line });
			parts.push(entry.text);
			offset += entry.text.length + 1;
		}
		const block = parts.join("\n");
		const lineAtOffset = (pos) => {
			let best = startLines[0].line;
			for (const mark of startLines) {
				if (mark.offset <= pos) best = mark.line;
				else break;
			}
			return best;
		};

		// 1. Extract inline backtick spans (can span lines when prose wraps).
		let masked = "";
		let cursor = 0;
		for (let i = 0; i < block.length; i += 1) {
			if (block[i] !== "`") continue;
			let ticks = 0;
			while (i + ticks < block.length && block[i + ticks] === "`") ticks += 1;
			const delim = "`".repeat(ticks);
			const closeIdx = block.indexOf(delim, i + ticks);
			if (closeIdx === -1) {
				i += ticks - 1;
				continue;
			}
			masked += block.slice(cursor, i);
			const spanText = block.slice(i + ticks, closeIdx);
			const collapsed = spanText.replace(/\s+/g, " ").trim();
			const spanLine = lineAtOffset(i);
			invocations.push(...extractFromSegment(collapsed, spanLine, "inline"));
			// Preserve newlines in masked text so prose line numbers remain exact
			masked += block.slice(i, closeIdx + ticks).replace(/[^\n]/g, " ");
			cursor = closeIdx + ticks;
			i = closeIdx + ticks - 1;
		}
		masked += block.slice(cursor);

		// 2. Scan remaining non-backtick prose lines (with `\` continuation support).
		const proseLines = masked.split("\n").map((lineText, idx) => ({
			text: lineText,
			line: outsideBuffer[idx].line,
		}));
		for (const item of joinContinuations(proseLines)) {
			invocations.push(...extractFromSegment(item.text, item.line, "prose"));
		}
		outsideBuffer = [];
	};

	for (let idx = 0; idx < rawLines.length; idx += 1) {
		const lineText = rawLines[idx];
		const lineNum = idx + 1;
		const fenceMatch = FENCE_RE.exec(lineText);
		if (!inFence) {
			if (fenceMatch) {
				flushOutside();
				inFence = true;
				fenceChar = fenceMatch[1][0];
				fenceLen = fenceMatch[1].length;
				continue;
			}
			outsideBuffer.push({ text: lineText, line: lineNum });
		} else {
			if (
				fenceMatch &&
				fenceMatch[1][0] === fenceChar &&
				fenceMatch[1].length >= fenceLen &&
				lineText.trim().replace(new RegExp(`^${fenceChar}+`), "").trim() === ""
			) {
				flushFence();
				inFence = false;
				continue;
			}
			fenceBuffer.push({ text: lineText, line: lineNum });
		}
	}
	flushFence();
	flushOutside();

	invocations.sort((a, b) => a.line - b.line);
	return invocations;
}

/**
 * Tokenize an invocation's argument string into `{ tokens, passthrough, hasPassthrough, altFlags }`.
 *
 * - Keeps quoted strings (`"..."`, `'...'`), `$(...)`, and `<...>` placeholders as single tokens.
 * - Unwraps synopsis optional brackets `[--out <path>]` so flags inside optional brackets are
 *   still validated (preventing drift like `[--log <path>]` from hiding inside brackets).
 * - Tracks flags appearing inside a synopsis `[--a | --b]` alternative group in `altFlags` so
 *   mutual-exclusion checks do not false-fail on documented alternative synopses.
 */
export function tokenizeArgs(rawArgs) {
	const raw = String(rawArgs ?? "").trim();
	if (raw === "") return { tokens: [], passthrough: [], hasPassthrough: false, altFlags: new Set() };

	const rawTokens = [];
	const altFlags = new Set();
	let i = 0;
	let bracketDepth = 0;
	let bracketHasPipe = false;
	let currentBracketFlags = [];

	const flushBracketGroup = () => {
		if (bracketHasPipe) {
			for (const flag of currentBracketFlags) altFlags.add(flag);
		}
		bracketHasPipe = false;
		currentBracketFlags = [];
	};

	while (i < raw.length) {
		while (i < raw.length && /\s/.test(raw[i])) i += 1;
		if (i >= raw.length) break;

		if (raw[i] === "[") {
			bracketDepth += 1;
			i += 1;
			continue;
		}
		if (raw[i] === "]") {
			if (bracketDepth > 0) {
				bracketDepth -= 1;
				if (bracketDepth === 0) flushBracketGroup();
			}
			i += 1;
			continue;
		}
		if (bracketDepth > 0 && raw[i] === "|") {
			bracketHasPipe = true;
			i += 1;
			continue;
		}

		let token = "";
		let quoted = false;
		while (i < raw.length && !/\s/.test(raw[i])) {
			const ch = raw[i];
			if (ch === "]" && bracketDepth > 0) break;
			if (ch === "[" && token === "") {
				bracketDepth += 1;
				i += 1;
				continue;
			}
			if (ch === "'") {
				quoted = true;
				i += 1;
				while (i < raw.length && raw[i] !== "'") {
					token += raw[i];
					i += 1;
				}
				if (i < raw.length) i += 1;
				continue;
			}
			if (ch === '"') {
				quoted = true;
				i += 1;
				while (i < raw.length && raw[i] !== '"') {
					if (raw[i] === "\\" && i + 1 < raw.length) {
						token += raw[i + 1];
						i += 2;
					} else {
						token += raw[i];
						i += 1;
					}
				}
				if (i < raw.length) i += 1;
				continue;
			}
			if (ch === "$" && raw[i + 1] === "(") {
				let depth = 1;
				token += "$(";
				i += 2;
				while (i < raw.length && depth > 0) {
					if (raw[i] === "(") depth += 1;
					else if (raw[i] === ")") depth -= 1;
					token += raw[i];
					i += 1;
				}
				continue;
			}
			if (ch === "<") {
				const closeIdx = raw.indexOf(">", i + 1);
				if (closeIdx !== -1) {
					token += raw.slice(i, closeIdx + 1);
					i = closeIdx + 1;
					continue;
				}
			}
			if (ch === "\\" && i + 1 < raw.length) {
				token += raw[i + 1];
				i += 2;
				continue;
			}
			token += ch;
			i += 1;
		}
		if (token !== "" || quoted) {
			rawTokens.push({ text: token, quoted });
			if (bracketDepth > 0 && !quoted && token.startsWith("-")) {
				currentBracketFlags.push(token.split("=")[0]);
			}
		}
	}
	if (bracketDepth > 0) flushBracketGroup();

	const ddIndex = rawTokens.findIndex((t) => !t.quoted && t.text === "--");
	if (ddIndex !== -1) {
		return {
			tokens: rawTokens.slice(0, ddIndex),
			passthrough: rawTokens.slice(ddIndex + 1).map((t) => t.text),
			hasPassthrough: true,
			altFlags,
		};
	}
	return {
		tokens: rawTokens,
		passthrough: [],
		hasPassthrough: false,
		altFlags,
	};
}

function isFlagToken(tok) {
	return !tok.quoted && tok.text.startsWith("-") && tok.text !== "-";
}

/**
 * Validate one extracted invocation against its script's `CLI_SPEC`.
 * Returns `{ ok: true, mode }` or `{ ok: false, reasons: string[], usage: string }`.
 */
export function validateInvocation(invocation, spec) {
	const shape = validateSpecShape(spec);
	if (!shape.ok) {
		throw new Error(`invalid CLI_SPEC for ${invocation.tool}: ${shape.reason}`);
	}

	const { tokens, passthrough, hasPassthrough, altFlags } = tokenizeArgs(invocation.rawArgs);
	const helpFlags = new Set(spec.helpFlags ?? []);

	// If the tool accepts help flags and one is passed (with no unknown flags), allow it.
	if (helpFlags.size > 0 && tokens.some((t) => isFlagToken(t) && helpFlags.has(t.text))) {
		const unknownHelp = tokens.filter((t) => isFlagToken(t) && !helpFlags.has(t.text));
		if (unknownHelp.length === 0) {
			return { ok: true, mode: "help" };
		}
	}

	// Select the mode.
	const flagModes = spec.modes.filter((m) => typeof m.modeFlag === "string");
	const subcommandModes = spec.modes.filter((m) => typeof m.subcommand === "string");
	const defaultMode = spec.modes.find((m) => !m.modeFlag && !m.subcommand) ?? null;

	const matchedFlagModes = [];
	const flagTokenNames = new Set(
		tokens.filter(isFlagToken).map((t) => (t.text.includes("=") ? t.text.slice(0, t.text.indexOf("=")) : t.text)),
	);
	for (const mode of flagModes) {
		if (flagTokenNames.has(mode.modeFlag)) matchedFlagModes.push(mode);
	}

	let selectedMode = null;
	let consumedSubcommandIndex = -1;

	if (matchedFlagModes.length > 1) {
		// Check whether one matched mode explicitly allows the others as optional flags
		// (e.g. `verify-dispatch-header.mjs --all --case foo`).
		const compatible = matchedFlagModes.find((candidate) => {
			const opt = new Set(candidate.optional ?? []);
			return matchedFlagModes.every((other) => other === candidate || opt.has(other.modeFlag));
		});
		if (compatible) {
			selectedMode = compatible;
		} else {
			return {
				ok: false,
				reasons: [`conflicting modes: ${matchedFlagModes.map((m) => m.modeFlag).join(", ")}`],
				usage: spec.usage,
			};
		}
	} else if (matchedFlagModes.length === 1) {
		selectedMode = matchedFlagModes[0];
	} else if (subcommandModes.length > 0) {
		// Find first positional token (skipping known global value flags from the subcommand modes)
		const globalValueFlags = new Set(subcommandModes.flatMap((m) => m.valueFlags ?? []));
		let firstPosIdx = -1;
		for (let idx = 0; idx < tokens.length; idx += 1) {
			const tok = tokens[idx];
			if (isFlagToken(tok)) {
				const name = tok.text.includes("=") ? tok.text.slice(0, tok.text.indexOf("=")) : tok.text;
				if (!tok.text.includes("=") && globalValueFlags.has(name)) idx += 1;
				continue;
			}
			firstPosIdx = idx;
			break;
		}
		if (firstPosIdx === -1) {
			return {
				ok: false,
				reasons: [
					`missing required subcommand (one of: ${subcommandModes.map((m) => m.subcommand).join(", ")})`,
				],
				usage: spec.usage,
			};
		}
		const sub = tokens[firstPosIdx].text;
		selectedMode = subcommandModes.find((m) => m.subcommand === sub) ?? null;
		if (!selectedMode) {
			return {
				ok: false,
				reasons: [
					`unknown subcommand: ${sub} (expected one of: ${subcommandModes.map((m) => m.subcommand).join(", ")})`,
				],
				usage: spec.usage,
			};
		}
		consumedSubcommandIndex = firstPosIdx;
	} else if (defaultMode) {
		selectedMode = defaultMode;
	} else {
		return {
			ok: false,
			reasons: [`missing required mode flag (one of: ${flagModes.map((m) => m.modeFlag).join(", ")})`],
			usage: spec.usage,
		};
	}

	const allowedFlags = new Set([
		...(selectedMode.modeFlag ? [selectedMode.modeFlag] : []),
		...(selectedMode.required ?? []),
		...(selectedMode.optional ?? []),
		...helpFlags,
	]);
	const valueFlags = new Set([
		...(selectedMode.valueFlags ?? []),
		...(selectedMode.modeFlag && selectedMode.modeFlagTakesValue ? [selectedMode.modeFlag] : []),
	]);

	const reasons = [];
	const seenFlags = new Set();
	const positionals = [];

	for (let idx = 0; idx < tokens.length; idx += 1) {
		if (idx === consumedSubcommandIndex) continue;
		const tok = tokens[idx];
		if (isFlagToken(tok)) {
			const eqIdx = tok.text.indexOf("=");
			const flagName = eqIdx === -1 ? tok.text : tok.text.slice(0, eqIdx);
			const inlineValue = eqIdx === -1 ? undefined : tok.text.slice(eqIdx + 1);

			if (!allowedFlags.has(flagName)) {
				reasons.push(`unknown flag: ${flagName}`);
				continue;
			}
			seenFlags.add(flagName);
			if (valueFlags.has(flagName)) {
				if (inlineValue !== undefined) {
					if (inlineValue === "") reasons.push(`missing value for ${flagName}`);
				} else {
					const next = tokens[idx + 1];
					if (next === undefined || isFlagToken(next)) {
						reasons.push(`missing value for ${flagName}`);
					} else {
						idx += 1;
					}
				}
			} else if (inlineValue !== undefined) {
				reasons.push(`flag does not take a value: ${flagName}`);
			}
		} else {
			positionals.push(tok.text);
		}
	}

	for (const req of selectedMode.required ?? []) {
		if (!seenFlags.has(req)) {
			reasons.push(`missing required flag: ${req}`);
		}
	}

	for (const group of selectedMode.oneOf ?? []) {
		// `oneOf` on a mode is an array of alternative flag sets; satisfied if ANY set is present.
		// Handle both `[["--body"], ["--pr"]]` (oneOf is list of choices) directly below.
		if (!Array.isArray(group)) continue;
	}
	if (Array.isArray(selectedMode.oneOf) && selectedMode.oneOf.length > 0) {
		const satisfied = selectedMode.oneOf.some((choice) => choice.every((flag) => seenFlags.has(flag)));
		if (!satisfied) {
			const choices = selectedMode.oneOf.map((choice) => choice.join(" ")).join(" | ");
			reasons.push(`missing required flag: one of (${choices})`);
		}
	}

	for (const group of selectedMode.exclusive ?? []) {
		const present = group.filter((flag) => seenFlags.has(flag));
		if (present.length > 1) {
			const allFromSynopsisAlt = present.every((flag) => altFlags.has(flag));
			if (!allFromSynopsisAlt) {
				reasons.push(`mutually exclusive flags: ${present.join(", ")}`);
			}
		}
	}

	if (hasPassthrough && !selectedMode.allowPassthrough) {
		reasons.push(`unexpected passthrough "--"`);
	}
	if (selectedMode.requirePassthrough && (!hasPassthrough || passthrough.length === 0)) {
		reasons.push(`missing required passthrough "-- <args>"`);
	}

	const pos = selectedMode.positional ?? { min: 0, max: 0 };
	if (positionals.length < pos.min) {
		reasons.push(`missing required positional argument (expected at least ${pos.min}, got ${positionals.length})`);
	}
	if (positionals.length > pos.max) {
		reasons.push(`unexpected positional argument: ${positionals.slice(pos.max).join(" ")}`);
	}

	if (reasons.length > 0) {
		return { ok: false, reasons, usage: spec.usage };
	}
	return { ok: true, mode: selectedMode.name };
}
