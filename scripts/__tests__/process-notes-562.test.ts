/**
 * The `gh` close-with-body process note #562 buys, pinned as CONTENT rather than as a heading (#562, r1 §2).
 *
 * The friction ledger's receipt for the note is `accepted → <path>::<heading>`, and the checker only
 * proves the heading exists — a heading whose body is hollowed out still passes it. So these cases
 * assert the guidance itself: the `gh issue comment --body-file` then `gh issue close` sequence and
 * its non-atomicity. (The companion advisory note was retired in #655 / ADR 0030 when
 * `FRICTION_DISPOSITIONS.md` row 35 moved to `stale`.)
 *
 * THE SEAM IS `NOTES_562_ROOT`: the doc is read from the repository by default, and from a copy
 * when that variable names one. The "hollow note" case mutates the text in memory (heading kept,
 * guidance deleted) and proves the assertions above fail — a heading-only oracle would pass it.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.env.NOTES_562_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const SKILL = join(ROOT, ".pi", "skills", "worktree", "SKILL.md");

/** A heading body, whitespace-collapsed so the assertions do not depend on the prose's wrapping. */
function section(text: string, heading: string): string | null {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => /^#{1,6}\s/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === heading);
	if (start < 0) return null;
	const level = /^(#{1,6})/.exec(lines[start])![1].length;
	const body = [lines[start]];
	for (const line of lines.slice(start + 1)) {
		if (new RegExp(`^#{1,${level}}\\s`).test(line)) break;
		body.push(line);
	}
	return body.join("\n").replace(/\s+/g, " ");
}

/** What the `gh` note must say, as findings. Names the missing claim so a hollowed note is readable. */
function ghNoteFindings(skill: string): string[] {
	const body = section(skill, "Notes");
	if (body === null) return ["SKILL.md has no ## Notes section"];
	const findings: string[] = [];
	if (!/gh issue comment <issue> --body-file/.test(body)) findings.push("the body goes through `comment --body-file`");
	if (body.indexOf("gh issue comment <issue>") > body.indexOf("gh issue close <issue>")) findings.push("the comment comes before the close");
	if (!/only after the comment's exit 0/.test(body)) findings.push("the close is gated on the comment's exit 0");
	if (!/not atomic/.test(body)) findings.push("the two operations are not atomic");
	if (!/stays on the issue if the close fails/.test(body)) findings.push("a successful comment can remain if the close fails");
	if (!/never re-post/.test(body)) findings.push("the failed-close recovery is re-running the close only");
	if (!/no\W{0,4}`--comment-file`/.test(body)) findings.push("`gh issue close` has no `--comment-file`");
	if (!/never comment on a real issue/i.test(body)) findings.push("the note forbids testing on a real issue");
	return findings;
}

describe("#562 process notes", () => {
	it("the §Notes gh note is two ordered operations, and says they are not atomic", () => {
		expect(ghNoteFindings(readFileSync(SKILL, "utf8"))).toEqual([]);
	});

	it("the seam fails on a hollowed note whose heading survives", () => {
		const skill = readFileSync(SKILL, "utf8");
		const hollowed = skill.replace(/\n\s*gh issue close <issue>\s+# only after the comment's exit 0/, "\n  gh issue close <issue>");
		expect(hollowed).not.toBe(skill);
		expect(section(hollowed, "Notes")).not.toBeNull();
		expect(ghNoteFindings(hollowed)).toContain("the close is gated on the comment's exit 0");
	});
});
