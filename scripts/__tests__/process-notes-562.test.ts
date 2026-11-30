/**
 * The two process notes #562 buys, pinned as CONTENT rather than as a heading (#562, r1 §2).
 *
 * The friction ledger's receipt for each note is `accepted → <path>::<heading>`, and the checker only
 * proves the heading exists — a heading whose body is hollowed out still passes it. So these cases
 * assert the guidance itself: the `gh issue comment --body-file` then `gh issue close` sequence and
 * its non-atomicity, and the three Jev boundaries (inside-confidence parenthetical, appended
 * parenthetical, exact `--match-row`) plus the recommendation to keep the emitted line unmodified.
 *
 * THE SEAM IS `NOTES_562_ROOT`: the docs are read from the repository by default, and from a copy
 * when that variable names one. The two "hollow note" cases mutate the text in memory (heading kept,
 * guidance deleted) and prove the assertions above fail — a heading-only oracle would pass them.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(process.env.NOTES_562_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const SKILL = join(ROOT, ".pi", "skills", "worktree", "SKILL.md");
const ADVISORY = join(ROOT, ".pi", "skills", "worktree", "references", "jev-advisory.md");
const JEV_HEADING = "Canonical provenance text — parsed-field rendering and exact row matching";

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

/** What the Jev note must say. Both the three boundaries and the recommendation are required. */
function jevNoteFindings(advisory: string): string[] {
	const body = section(advisory, JEV_HEADING);
	if (body === null) return [`jev-advisory.md has no "${JEV_HEADING}" heading`];
	const findings: string[] = [];
	if (!/parses fields and re-renders, then looks up/.test(body)) findings.push("the audit renders parsed fields before the lookup");
	if (!/byte range of the dispatch text/.test(body)) findings.push("the audit does not compare the dispatch text byte-for-byte");
	if (!/0\.70/.test(body) || !/0\.7\b/.test(body)) findings.push("the rendering rule shows 0.70 looking up 0.7");
	if (!/does not reject every trailing parenthetical/.test(body)) findings.push("the note does not overclaim a parser rejection");
	if (!/inside the confidence is not the numeric grammar/.test(body)) findings.push("an inside-confidence parenthetical is not the numeric grammar");
	if (!/compares exactly/.test(body)) findings.push("`--match-row` is an exact comparison");
	if (!/0 yes, 1 no, 2/.test(body)) findings.push("`--match-row` states its three exits");
	if (!/byte-identical/.test(body)) findings.push("the note recommends keeping the emitted line byte-identical");
	if (!/separate line/.test(body)) findings.push("the note puts the explanation on a separate line");
	if (/keeps comparing exactly/.test(advisory.replace(/\s+/g, " "))) findings.push("the old exact-comparison claim is absent");
	if (!/keeps comparing the rendered canonical line exactly against the stored row/.test(advisory.replace(/\s+/g, " "))) {
		findings.push("the ledger passage agrees with the note");
	}
	return findings;
}

describe("#562 process notes", () => {
	it("the §Notes gh note is two ordered operations, and says they are not atomic", () => {
		expect(ghNoteFindings(readFileSync(SKILL, "utf8"))).toEqual([]);
	});

	it("the Jev note states the three boundaries and the rendering rule", () => {
		expect(jevNoteFindings(readFileSync(ADVISORY, "utf8"))).toEqual([]);
	});

	it("the seam fails on a hollowed note whose heading survives", () => {
		const skill = readFileSync(SKILL, "utf8");
		const hollowed = skill.replace(/\n\s*gh issue close <issue>\s+# only after the comment's exit 0/, "\n  gh issue close <issue>");
		expect(hollowed).not.toBe(skill);
		expect(section(hollowed, "Notes")).not.toBeNull();
		expect(ghNoteFindings(hollowed)).toContain("the close is gated on the comment's exit 0");

		const advisory = readFileSync(ADVISORY, "utf8");
		const stripped = advisory.replace(/\n- \*\*Keep the emitted line byte-identical\.\*\*[\s\S]*?never decorate the line\./, "");
		expect(stripped).not.toBe(advisory);
		expect(section(stripped, JEV_HEADING)).not.toBeNull();
		expect(jevNoteFindings(stripped)).toContain("the note recommends keeping the emitted line byte-identical");
	});

	it("the seam fails if the old exact-comparison claim is restored", () => {
		const advisory = readFileSync(ADVISORY, "utf8");
		const restored = advisory.replace("keeps comparing the rendered canonical line", "keeps comparing");
		expect(restored).not.toBe(advisory);
		expect(jevNoteFindings(restored)).toContain("the old exact-comparison claim is absent");
	});
});
