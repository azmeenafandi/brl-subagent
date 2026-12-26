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

/** Strict release git tag format (`vX.Y.Z` — excludes prereleases and non-version tags). */
export const RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Exact heading for the working section on `dev`. */
export const UNRELEASED_HEADING = "## Unreleased";

/** Closed HTML comment carrying a `changelog-skip` marker on a single line. */
const SKIP_COMMENT_RE = /<!--\s*changelog-skip\b(.*?)-->/gi;

/** Unclosed `<!-- changelog-skip` marker remaining on a line. */
const UNCLOSED_SKIP_COMMENT_RE = /<!--\s*changelog-skip\b.*$/i;

/** Valid body inside `<!-- changelog-skip...-->`: `: #<positive-int> <non-empty reason>`. */
const VALID_SKIP_BODY_RE = /^\s*:\s*#(\d+)\s+(.+?)\s*$/;

/** Inline Markdown code spans (`...`), stripped so prose examples don't trigger skip-marker rules. */
const INLINE_CODE_SPAN_RE = /(`+)(?:(?!\1).)*?\1/g;

/** PR/issue reference token `#N` with clean word/hash boundaries. */
const HASH_NUMBER_RE = /(?<![\w#])#(\d+)\b/g;

function isUnreleasedHeading(headingLine) {
	return headingLine.trim() === UNRELEASED_HEADING;
}

function stripInlineCodeSpans(line) {
	return line.replace(INLINE_CODE_SPAN_RE, "");
}

/**
 * Parse every `<!-- changelog-skip... -->` HTML comment in CHANGELOG text, tracking its 1-based
 * line number, enclosing section (`null` preamble | `"unreleased"` | `"released"` | `"other"`),
 * and validity against `<!-- changelog-skip: #N <non-empty reason> -->`.
 *
 * Inline code spans (backticks) are stripped before matching so changelog prose documenting the
 * feature (e.g. `` `<!-- changelog-skip: #N reason -->` ``) is not misread as a live skip marker.
 */
export function parseChangelogSkipMarkers(text) {
	const lines = String(text).replace(/\r\n/g, "\n").split("\n");
	const markers = [];
	let section = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith("## ")) {
			if (isUnreleasedHeading(line)) {
				section = "unreleased";
			} else if (VERSION_HEADING_RE.test(line)) {
				section = "released";
			} else {
				section = "other";
			}
			continue;
		}

		const stripped = stripInlineCodeSpans(line);
		let remainder = stripped;
		SKIP_COMMENT_RE.lastIndex = 0;
		let match;
		while ((match = SKIP_COMMENT_RE.exec(stripped)) !== null) {
			const raw = match[0];
			const body = match[1];
			const parsed = VALID_SKIP_BODY_RE.exec(body);
			const prNum = parsed ? Number(parsed[1]) : null;
			const reason = parsed ? parsed[2].trim() : "";
			if (parsed && Number.isInteger(prNum) && prNum > 0 && reason.length > 0) {
				markers.push({
					valid: true,
					pr: prNum,
					reason,
					line: i + 1,
					section,
					raw,
				});
			} else {
				const prHint = /#(\d+)/.exec(body);
				let error;
				if (!/^\s*:/.test(body)) {
					error = 'missing ":" after changelog-skip';
				} else if (!/^\s*:\s*#\d+\b/.test(body)) {
					error = "missing #<PR> number";
				} else {
					error = "missing non-empty reason";
				}
				markers.push({
					valid: false,
					pr: prHint ? Number(prHint[1]) : null,
					reason: "",
					line: i + 1,
					section,
					raw,
					error,
				});
			}
			remainder = remainder.replace(raw, "");
		}

		if (UNCLOSED_SKIP_COMMENT_RE.test(remainder)) {
			markers.push({
				valid: false,
				pr: null,
				reason: "",
				line: i + 1,
				section,
				raw: stripped.trim(),
				error: "unclosed changelog-skip comment",
			});
		}
	}

	return markers;
}

/**
 * Extract PR coverage information from `## Unreleased`:
 * - `hasUnreleased`: whether a `## Unreleased` section exists
 * - `mentionedPrs`: Set<number> of `#N` references appearing in `## Unreleased` prose (excluding
 *   `<!-- changelog-skip... -->` comments so malformed skip comments cannot satisfy prose coverage)
 * - `validSkips`: Map<number, marker> of valid `<!-- changelog-skip: #N <reason> -->` entries
 * - `invalidSkips`: malformed skip markers under `## Unreleased`
 */
export function parseUnreleasedChangelogCoverage(text) {
	const sections = parseSections(text);
	const unreleased = sections.find((s) => isUnreleasedHeading(s.headingLine));
	if (!unreleased) {
		return {
			hasUnreleased: false,
			mentionedPrs: new Set(),
			validSkips: new Map(),
			invalidSkips: [],
		};
	}

	const markers = parseChangelogSkipMarkers(text).filter((m) => m.section === "unreleased");
	const validSkips = new Map();
	const invalidSkips = [];
	for (const marker of markers) {
		if (marker.valid) {
			validSkips.set(marker.pr, marker);
		} else {
			invalidSkips.push(marker);
		}
	}

	const mentionedPrs = new Set();
	for (const line of unreleased.bodyLines) {
		// Remove all skip comments (valid or malformed) and inline code spans before scanning prose
		// for `#N`, so neither a malformed skip comment nor a backticked example (`#999`) can
		// accidentally satisfy PR coverage.
		const withoutSkipsAndCode = stripInlineCodeSpans(
			line.replace(SKIP_COMMENT_RE, "").replace(UNCLOSED_SKIP_COMMENT_RE, ""),
		);
		HASH_NUMBER_RE.lastIndex = 0;
		let match;
		while ((match = HASH_NUMBER_RE.exec(withoutSkipsAndCode)) !== null) {
			const num = Number(match[1]);
			if (Number.isInteger(num) && num > 0) mentionedPrs.add(num);
		}
	}

	return {
		hasUnreleased: true,
		mentionedPrs,
		validSkips,
		invalidSkips,
	};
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
 * Split CHANGELOG text into `## ` sections using pi's exact line scan (`parseChangelog` in
 * pi 1.8.0: `dist/utils/changelog.js`).
 *
 * Deliberately NOT fence-aware: pi checks `line.startsWith("## ")` on raw lines with no fence
 * state, so a column-0 `## ` inside a code fence starts a real entry or resets pi's collector.
 * Skipping fences here would pass a changelog that pi misreads. To quote a heading inside a
 * release body, indent it (e.g. `  ## 1.0.0`) — indented lines are invisible to both pi and this
 * scanner. Do not re-add fence awareness.
 *
 * Returns `[{ title, version: "x.y.z" | null, headingLine, bodyLines, startLine }]`.
 * `## Unreleased` (and any invalid non-version `## ` heading) yields `version: null`.
 */
export function parseSections(text) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const sections = [];
	let current = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith("## ")) {
			const headingLine = line;
			const title = headingLine.slice(3).trim();
			const match = isUnreleasedHeading(headingLine) ? null : VERSION_HEADING_RE.exec(headingLine);
			const version = match ? `${match[1]}.${match[2]}.${match[3]}` : null;
			current = { title, version, headingLine, bodyLines: [], startLine: i + 1 };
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
	const lines = text.replace(/\r\n/g, "\n").split("\n");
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
				message: `line ${section.startLine} (${section.headingLine}): non-version "## " heading resets pi's changelog collector — use a pi-parsable "## [X.Y.Z]" heading, "${UNRELEASED_HEADING}", or indent quoted examples`,
			});
		}
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (LEGACY_VERSION_RE.test(line)) {
			problems.push({
				code: "legacy-version-heading",
				message: `line ${i + 1} (${line.trim()}): legacy "### vX.Y.Z" heading is ignored by pi's changelog parser — use "## [X.Y.Z]"`,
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

	// Rule 7: `<!-- changelog-skip: #N reason -->` policy — permitted under `## Unreleased` on
	// non-main branches when well-formed; forbidden anywhere on `main` and outside `## Unreleased`.
	for (const marker of parseChangelogSkipMarkers(text)) {
		if (branch === "main") {
			problems.push({
				code: "changelog-skip-on-main",
				message: `line ${marker.line}: "changelog-skip" comment is forbidden on branch "main" — strip skip markers before cutting a release`,
			});
		} else if (marker.section !== "unreleased") {
			problems.push({
				code: "changelog-skip-outside-unreleased",
				message: `line ${marker.line}: "changelog-skip" comments are only permitted under "${UNRELEASED_HEADING}"`,
			});
		} else if (!marker.valid) {
			problems.push({
				code: "invalid-changelog-skip",
				message: `line ${marker.line}: malformed changelog-skip comment (${marker.error}) — expected "<!-- changelog-skip: #N <reason> -->"`,
			});
		}
	}

	return { problems };
}

/**
 * Pick the newest strict `vX.Y.Z` tag by numeric semver comparison, ignoring prereleases and
 * non-version tags. Returns `null` when no matching tag exists.
 */
export function selectNewestReleaseTag(tags) {
	let bestTag = null;
	let bestVersion = null;
	for (const raw of tags) {
		const tag = String(raw).trim();
		const match = RELEASE_TAG_RE.exec(tag);
		if (!match) continue;
		const version = `${match[1]}.${match[2]}.${match[3]}`;
		if (bestVersion === null || compareSemver(version, bestVersion) > 0) {
			bestVersion = version;
			bestTag = tag;
		}
	}
	return bestTag;
}

/**
 * Extract the released tail of a CHANGELOG starting at the heading matching `anchorVersion`
 * (or the first released heading overall when `anchorVersion` is omitted).
 * Returns `{ section, lines }` or `null` when no matching released heading exists.
 */
export function extractReleasedTail(text, anchorVersion = null) {
	const normalized = String(text).replace(/\r\n/g, "\n");
	const allLines = normalized.split("\n");
	const released = parseSections(normalized).filter((s) => s.version !== null);
	if (released.length === 0) return null;
	const target =
		anchorVersion === null ? released[0] : (released.find((s) => s.version === anchorVersion) ?? null);
	if (target === null) return null;
	return { section: target, lines: allLines.slice(target.startLine - 1) };
}

function previewLine(line) {
	const trimmed = line.length > 90 ? `${line.slice(0, 87)}...` : line;
	return JSON.stringify(trimmed);
}

/**
 * Verify that everything from the baseline tag's newest released `## [X.Y.Z]` heading onward is
 * unchanged in `currentText`. New release sections (strictly newer than the baseline's newest
 * version) and `## Unreleased` edits above that anchor are allowed; any modification, insertion,
 * or deletion inside already-tagged release sections is rejected.
 */
export function checkReleasedImmutability(currentText, baselineText, { tag = "latest tag" } = {}) {
	const baseline = extractReleasedTail(baselineText);
	if (baseline === null) {
		return {
			anchorVersion: null,
			problems: [
				{
					code: "baseline-missing-release",
					message: `tag ${tag} CHANGELOG.md has no released version heading — cannot verify immutability`,
				},
			],
		};
	}

	const anchorVersion = baseline.section.version;
	const current = extractReleasedTail(currentText, anchorVersion);
	if (current === null) {
		return {
			anchorVersion,
			problems: [
				{
					code: "released-section-missing",
					message: `released version ${anchorVersion} (from tag ${tag}) is missing from CHANGELOG.md — already-released sections are immutable`,
				},
			],
		};
	}

	const maxLen = Math.max(current.lines.length, baseline.lines.length);
	let activeHeading = baseline.section.headingLine;
	for (let i = 0; i < maxLen; i++) {
		const baseLine = i < baseline.lines.length ? baseline.lines[i] : undefined;
		const currLine = i < current.lines.length ? current.lines[i] : undefined;
		if (baseLine !== undefined && baseLine.startsWith("## ")) {
			activeHeading = baseLine;
		}
		if (currLine !== baseLine) {
			const lineNo = current.section.startLine + i;
			let detail;
			if (baseLine === undefined) {
				detail = `appended line ${previewLine(currLine)}`;
			} else if (currLine === undefined) {
				detail = `removed line ${previewLine(baseLine)}`;
			} else {
				detail = `expected ${previewLine(baseLine)} but found ${previewLine(currLine)}`;
			}
			return {
				anchorVersion,
				problems: [
					{
						code: "released-section-mutated",
						message: `line ${lineNo} (${activeHeading}): already-released section differs from tag ${tag} — ${detail}`,
					},
				],
			};
		}
	}

	return { anchorVersion, problems: [] };
}
