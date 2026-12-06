// Purpose: Pure parser and validation rules for CHANGELOG.md release format (issue #663).
//
// pi's extension-update parser (`parseChangelog` in pi 1.8.0) reads only `## ` headings matching
// `/^##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/` and resets its collector on any non-version `## ` line;
// `getNewEntries(entries, lastSeen)` keeps only strictly newer versions. These pure functions
// enforce both pi's parser invariants and our two-branch release policy (`main` carries release
// entries only; `dev` carries a leading `## Unreleased` working section).

/** pi's own parser regex, quoted from `parseChangelog` (pi 1.8.0). */
export const VERSION_HEADING_RE = /^##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/;

/** Legacy heading form that pi's parser ignores completely. */
export const LEGACY_VERSION_RE = /^###\s+v\d+\.\d+\.\d+/;

/** Exact heading for the working section on `dev`. */
export const UNRELEASED_HEADING = "## Unreleased";

const FENCE_RE = /^(\s*)(`{3,}|~{3,})/;

function isUnreleasedHeading(headingLine) {
	return headingLine.trim() === UNRELEASED_HEADING;
}

/** Numeric semver comparison for `major.minor.patch` strings. */
export function compareSemver(a, b) {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if (pa[i] !== pb[i]) return pa[i] - pb[i];
	}
	return 0;
}

/**
 * Iterate unfenced lines with 1-based line numbers so a code-fenced `## ` or `### vX` example
 * inside a changelog bullet is never mistaken for a document heading.
 */
function scanUnfencedLines(text) {
	const rawLines = text.replace(/\r\n/g, "\n").split("\n");
	const out = [];
	let fenceChar = null;
	let fenceLen = 0;
	for (let i = 0; i < rawLines.length; i++) {
		const line = rawLines[i];
		const match = FENCE_RE.exec(line);
		if (match) {
			const marker = match[2];
			if (fenceChar === null) {
				fenceChar = marker[0];
				fenceLen = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
				fenceChar = null;
				fenceLen = 0;
			}
			out.push({ line, lineNumber: i + 1, fenced: true });
			continue;
		}
		out.push({ line, lineNumber: i + 1, fenced: fenceChar !== null });
	}
	return out;
}

/**
 * Split CHANGELOG text into `## ` sections using pi's version regex.
 *
 * Returns `[{ title, version: "x.y.z" | null, headingLine, bodyLines, startLine }]`.
 * `## Unreleased` (and any invalid non-version `## ` heading) yields `version: null`.
 */
export function parseSections(text) {
	const scanned = scanUnfencedLines(text);
	const sections = [];
	let current = null;

	for (const { line, lineNumber, fenced } of scanned) {
		if (!fenced && line.startsWith("## ")) {
			const headingLine = line;
			const title = headingLine.slice(3).trim();
			const match = isUnreleasedHeading(headingLine) ? null : VERSION_HEADING_RE.exec(headingLine);
			const version = match ? `${match[1]}.${match[2]}.${match[3]}` : null;
			current = { title, version, headingLine, bodyLines: [], startLine: lineNumber };
			sections.push(current);
		} else if (current !== null) {
			current.bodyLines.push(line);
		}
	}

	return sections;
}

/**
 * Validate CHANGELOG text against the six release-format rules (issue #663).
 *
 * Rules:
 *   1. At most one `## Unreleased`; if present it must be the first section.
 *   2. Every `## ` heading is either pi-parsable or exactly `## Unreleased`; no legacy `### vX.Y.Z`.
 *   3. Released version headings are strictly descending with no duplicates.
 *   4. The newest released version equals `package.json` `version`.
 *   5. Every released section has a non-empty body (whitespace-only does not count).
 *   6. Branch policy: `main` forbids `## Unreleased`; `dev` requires `## Unreleased`;
 *      any other branch (or omitted branch) applies no branch rule.
 */
export function checkChangelog(text, { version, branch } = {}) {
	const problems = [];
	const scanned = scanUnfencedLines(text);
	const sections = parseSections(text);

	const unreleased = sections.filter((s) => isUnreleasedHeading(s.headingLine));
	const released = sections.filter((s) => s.version !== null);

	// Rule 1: at most one `## Unreleased`, and if present it is the first section.
	for (const extra of unreleased.slice(1)) {
		problems.push({
			code: "duplicate-unreleased",
			message: `line ${extra.startLine} (${extra.headingLine}): duplicate "${UNRELEASED_HEADING}" section — at most one is allowed`,
		});
	}
	if (unreleased.length > 0 && sections[0] !== unreleased[0]) {
		const first = unreleased[0];
		problems.push({
			code: "unreleased-not-first",
			message: `line ${first.startLine} (${first.headingLine}): "${UNRELEASED_HEADING}" must be the first section (nothing but the preamble above it)`,
		});
	}

	// Rule 2: every `## ` heading is pi-parsable or exactly `## Unreleased`; no legacy `### vX.Y.Z`.
	for (const section of sections) {
		if (section.version === null && !isUnreleasedHeading(section.headingLine)) {
			problems.push({
				code: "unknown-h2-heading",
				message: `line ${section.startLine} (${section.headingLine}): non-version "## " heading resets pi's changelog collector — use a pi-parsable "## [X.Y.Z]" heading or "${UNRELEASED_HEADING}"`,
			});
		}
	}
	for (const { line, lineNumber, fenced } of scanned) {
		if (!fenced && LEGACY_VERSION_RE.test(line)) {
			problems.push({
				code: "legacy-version-heading",
				message: `line ${lineNumber} (${line.trim()}): legacy "### vX.Y.Z" heading is ignored by pi's changelog parser — use "## [X.Y.Z]"`,
			});
		}
	}

	// Rule 3: released versions strictly descending, no duplicates.
	const seen = new Map();
	let prev = null;
	for (const section of released) {
		if (seen.has(section.version)) {
			problems.push({
				code: "duplicate-version",
				message: `line ${section.startLine} (${section.headingLine}): duplicate version ${section.version} (first seen at line ${seen.get(section.version)})`,
			});
		} else {
			seen.set(section.version, section.startLine);
		}
		if (prev !== null && compareSemver(section.version, prev.version) > 0) {
			problems.push({
				code: "versions-not-descending",
				message: `line ${section.startLine} (${section.headingLine}): version ${section.version} is not older than preceding ${prev.version} (line ${prev.startLine})`,
			});
		}
		prev = section;
	}

	// Rule 4: newest released version equals package.json version.
	if (released.length === 0) {
		problems.push({
			code: "missing-release-section",
			message: `CHANGELOG has no released version headings (expected newest version ${version ?? "<unknown>"})`,
		});
	} else if (typeof version === "string" && version.length > 0 && released[0].version !== version) {
		problems.push({
			code: "version-mismatch",
			message: `line ${released[0].startLine} (${released[0].headingLine}): newest released version is ${released[0].version} but package.json version is ${version}`,
		});
	}

	// Rule 5: every released section has a non-empty body.
	for (const section of released) {
		const hasContent = section.bodyLines.some((line) => line.trim().length > 0);
		if (!hasContent) {
			problems.push({
				code: "empty-release-body",
				message: `line ${section.startLine} (${section.headingLine}): released section ${section.version} has an empty body`,
			});
		}
	}

	// Rule 6: branch policy (`main` forbids `## Unreleased`; `dev` requires it).
	if (branch === "main" && unreleased.length > 0) {
		const first = unreleased[0];
		problems.push({
			code: "unreleased-on-main",
			message: `line ${first.startLine} (${first.headingLine}): branch "main" must not carry "${UNRELEASED_HEADING}" — rename it to "## [${version ?? "X.Y.Z"}] - YYYY-MM-DD" at release`,
		});
	} else if (branch === "dev" && unreleased.length === 0) {
		problems.push({
			code: "missing-unreleased-on-dev",
			message: `branch "dev" requires a leading "${UNRELEASED_HEADING}" section as the working area`,
		});
	}

	return { problems };
}
