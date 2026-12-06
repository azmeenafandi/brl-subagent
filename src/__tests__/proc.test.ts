/**
 * #299 fix A.2 — unit tests for the THREE-state `groupHasMembers` inspection.
 *
 * The point of the test is the *partial* inspection: a `/proc`-capable host
 * whose listing fails, or whose member stat read fails for a reason other than
 * the process being gone, must answer UNKNOWN (`undefined`) — never a
 * positively-empty `false`. Absence of evidence must never read as evidence of
 * absence.
 *
 * `node:fs` is mocked with a thin wrapper around the real module so the failure
 * paths are deterministic. Only `readdirSync`/`readFileSync` are intercepted;
 * every other call and every un-stubbed path falls through to the real module,
 * and the real `/proc` is never mutated. The wrapper and its control live in
 * `./fixtures/fs-mock`, shared with `recovery.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fsMockControl, resetFsMock, errno, createLiveScanGuard, declareLiveScan, liveScanViolation } from "./fixtures/fs-mock";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const { buildFsMock } = await import("./fixtures/fs-mock");
	return buildFsMock(actual);
});

import { groupHasMembers, pidGone, __setProcAvailableForTest } from "../proc";

const PGID = 4321;
const MEMBER = 5500;
const OTHER_PGID = 9999;

/** A synthetic `/proc/<pid>/stat` line with a controllable state and pgrp. */
function statLine(state: string, pgrp: number): string {
	// `<pid> (comm) <state> <ppid> <pgrp> …` — the reader slices at the LAST `)`
	// and indexes field 2 (pgrp) after `(comm)`.
	return `${MEMBER} (node) ${state} 1 ${pgrp} 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0`;
}

beforeEach(() => {
	resetFsMock();
	__setProcAvailableForTest(true);
});

afterEach(() => {
	// The TEST RULE, enforced (fixtures/fs-mock). This suite forces every
	// `/proc/<pid>/stat` it reads, so it declares nothing — an undeclared REAL
	// read here is a defect, not an exemption. The guard captures now and throws
	// last, so the capability reset cannot be skipped by a violation.
	const liveScanGuard = createLiveScanGuard("proc.test.ts");
	__setProcAvailableForTest(undefined);
	liveScanGuard.throwIfViolation();
});

describe("groupHasMembers tri-state (#299 fix A.2)", () => {
	it("returns true when a live same-pgid member is observed", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", PGID));
		expect(groupHasMembers(PGID)).toBe(true);
	});

	it("returns false (positively empty) when a completed scan finds no member", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", OTHER_PGID));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("skips the leader itself and zombies (a corpse is not a live member)", () => {
		fsMockControl.dirEntries = [String(PGID), String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("Z", PGID));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("returns undefined when the /proc listing fails on a /proc-capable host", () => {
		fsMockControl.readdirError = errno("EACCES");
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("returns undefined when a member stat read fails for a reason other than vanishing", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statErrors.set(`/proc/${MEMBER}/stat`, errno("EACCES"));
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("skips a member that vanished mid-scan (ENOENT) and keeps scanning", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statErrors.set(`/proc/${MEMBER}/stat`, errno("ENOENT"));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("#644: skips a member REAPED between the listing and the read (ESRCH) and keeps scanning", () => {
		const THREAD = 5600;
		fsMockControl.dirEntries = [String(MEMBER), String(THREAD), "self"];
		// The measured reaping answer: the record was opened and the task was released
		// before the read, which the kernel reports as ESRCH (400/400 on a held fd).
		// It is a COMPLETED observation of absence, so the scan continues and the real
		// same-pgid member after it is still observed.
		fsMockControl.statErrors.set(`/proc/${MEMBER}/stat`, errno("ESRCH"));
		fsMockControl.statContents.set(`/proc/${THREAD}/stat`, statLine("S", PGID));
		expect(groupHasMembers(PGID)).toBe(true);
	});

	it("#644: a lone ESRCH member read leaves the group positively empty (false)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statErrors.set(`/proc/${MEMBER}/stat`, errno("ESRCH"));
		// The point of the fix: a reaped member makes the scan COMPLETE, not partial, so
		// the group is provably empty — never `undefined`.
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("returns undefined on an unreadable/parse-anomalous stat (no errno)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, "garbage without a paren");
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("returns undefined on a truncated member record (valid `)` but too few fields)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// `5500 (node) S 1` — the pgrp field is absent; `Number(undefined)` is NaN
		// and was silently read as a NON-member (a positively-empty `false`).
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, `${MEMBER} (node) S 1`);
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("returns undefined on a record with no state token (fields shifted)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// The state slot is gone, so field 2 holds no pgrp either.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, `${MEMBER} (node) ${PGID}`);
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("returns undefined on a malformed zombie record (Z but no pgrp)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// A zombie skip is only honest for a WELL-FORMED record; a missing pgrp is
		// malformed, so the inspection is partial → unknown, not a silent skip.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, `${MEMBER} (node) Z 1`);
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it.each([
		["single-space shifted record", `${MEMBER} (node) 1 1 ${OTHER_PGID} 0 0`],
		["double-space shifted record", `${MEMBER} (node)  1 1 ${OTHER_PGID} 0 0`],
		["numeric token in the state slot", `${MEMBER} (node) 5 1 ${OTHER_PGID} 0 0`],
	])("#299 fix A.4: a %s is PARTIAL, never a positively-empty non-member", (_label, stat) => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// The state token is missing (or not a letter), so every field shifts left:
		// the pgrp slot now holds `9999`, a REAL integer. The A.3 numeric-pgrp guard
		// alone accepted it as a justified non-member and reported the group empty;
		// the state-shape check is what marks the record malformed.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, stat);
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("still skips a well-formed `X` (dead) record with a numeric pgrp", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("X", PGID));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("still returns false for a well-formed record with a valid letter and a different pgrp", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("R", OTHER_PGID));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("still skips a well-formed `x` (dead) record with a numeric pgrp (#299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("x", PGID));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("returns undefined on a negative pgrp (impossible pgrp, #299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", -1));
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("returns undefined on an oversized pgrp (beyond PID_MAX_LIMIT, #299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", 999_999_999_999));
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("accepts the inclusive PID_MAX_LIMIT pgrp as well-formed (#299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// 4194304 is the ceiling, so it is a REAL (if huge) pgrp: a non-member, not
		// a malformed record. Only ABOVE the ceiling taints the scan.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", 4_194_304));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("returns undefined when a valid state is not field-aligned (non-numeric ppid, #299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// `R S 1 9999`: the state is valid and `1` lands in the pgrp slot, but the ppid
		// slot holds `S` — the record is SHIFTED, so the scan is partial, not empty.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, `${MEMBER} (node) R S 1 ${OTHER_PGID}`);
		expect(groupHasMembers(PGID)).toBeUndefined();
	});

	it("treats pgrp 0 (kernel-thread shape) as a non-member without tainting the scan (#299 A.5)", () => {
		fsMockControl.dirEntries = [String(MEMBER), "self"];
		// Kernel threads carry pgrp 0: a legal, well-formed non-member. It must NOT
		// taint the inspection — the scan completes and reports the group empty.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", 0));
		expect(groupHasMembers(PGID)).toBe(false);
	});

	it("continues scanning past a pgrp-0 kernel thread to a real member (#299 A.5)", () => {
		const THREAD = 5600;
		fsMockControl.dirEntries = [String(MEMBER), String(THREAD), "self"];
		// A pgrp-0 thread must not short-circuit the scan: the real same-pgid member
		// after it is still observed.
		fsMockControl.statContents.set(`/proc/${MEMBER}/stat`, statLine("S", 0));
		fsMockControl.statContents.set(`/proc/${THREAD}/stat`, statLine("S", PGID));
		expect(groupHasMembers(PGID)).toBe(true);
	});

	it("degrades to false on an invalid pgid (documented boundary, before any /proc read)", () => {
		expect(groupHasMembers(0)).toBe(false);
		expect(groupHasMembers(-1)).toBe(false);
		expect(groupHasMembers(Number.NaN)).toBe(false);
	});

	it("degrades to false (documented platform boundary) when /proc is unavailable", () => {
		__setProcAvailableForTest(false);
		expect(groupHasMembers(PGID)).toBe(false);
	});
});

describe("pidGone (#299 A.1 reaped-pid classification, #644 vanished codes)", () => {
	// The subject is the CURRENT process: `pidAlive` (kill -0) answers true, so every
	// case below exercises the `/proc/<pid>/stat` half of `pidGone` — the half that
	// separates a REAPED pid from a reused foreign one.
	const LIVE = process.pid;
	const statPath = `/proc/${LIVE}/stat`;

	it("#644: an ESRCH stat read after a positive liveness sample is GONE (reaped)", () => {
		fsMockControl.statErrors.set(statPath, errno("ESRCH"));
		expect(pidGone(LIVE)).toBe(true);
	});

	it("an ENOENT stat read after a positive liveness sample is GONE (#299 A.1)", () => {
		fsMockControl.statErrors.set(statPath, errno("ENOENT"));
		expect(pidGone(LIVE)).toBe(true);
	});

	it("an EACCES stat read is conservatively NOT gone (ambiguous)", () => {
		fsMockControl.statErrors.set(statPath, errno("EACCES"));
		expect(pidGone(LIVE)).toBe(false);
	});

	it("a zombie (`Z`) record is GONE (kill -0 still reports it alive)", () => {
		fsMockControl.statContents.set(statPath, statLine("Z", PGID));
		expect(pidGone(LIVE)).toBe(true);
	});

	it("a parse anomaly is NOT absence-of-process evidence", () => {
		fsMockControl.statContents.set(statPath, "garbage without a paren");
		expect(pidGone(LIVE)).toBe(false);
	});

	it("degrades to `!pidAlive` when /proc is unavailable (#644 platform boundary)", () => {
		// The doc states this fallback as a claim: pin it, because a reader that
		// trusted `pidGone` to keep classifying without /proc would be wrong. No
		// /proc ⇒ no stat read ⇒ no vanished code ⇒ liveness alone decides.
		const DEAD = 999_999_999;
		__setProcAvailableForTest(false);
		expect(pidGone(LIVE)).toBe(false);
		expect(pidGone(DEAD)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// The violation MESSAGE (review-652 finding 5).
//
// `liveScanViolation` names at most three paths, then `and N more (M total)`, so
// a full-machine sweep does not produce an unreadable line. Nothing used to pin
// that: a dropped cap or a dropped count would still pass (commit 2553bc6 claimed
// "see the message test" and there was none), so the renderer is driven directly
// here with synthetic paths — no real `/proc` read is involved.
// ---------------------------------------------------------------------------

describe("liveScanViolation message (review-652 finding 5)", () => {
	it("names three paths, then `and 2 more (5 total)`, keeping the scope and the rule", () => {
		// No declaration: a declared test is exactly what returns `undefined`. The
		// five paths are pushed straight into the log and never reach the real
		// module, so the log is cleared again before the suite's guard reads it.
		fsMockControl.liveReadPaths.push(
			"/proc/11/stat",
			"/proc/12/stat",
			"/proc/13/stat",
			"/proc/14/stat",
			"/proc/15/stat",
		);

		const message = liveScanViolation("proc.test.ts") ?? "";
		// Drop the synthetic entries NOW, not after the assertions: this test read
		// nothing live, and a failing assertion below must not leave five fake paths in
		// the log for the suite's `afterEach` guard to trip on — that produced a SECOND
		// "leftover" failure alongside the real one, which reads as two defects.
		resetFsMock();

		// The total count, across all five paths.
		expect(message).toContain("(5 total)");
		// At most three paths are named, and the overflow is summarised as `and 2 more`.
		expect(message).toContain("/proc/11/stat, /proc/12/stat, /proc/13/stat and 2 more");
		expect(message).not.toContain("/proc/14/stat");
		expect(message.match(/\/proc\/\d+\/stat/g)).toHaveLength(3);
		// The scope and the rule's location survive, so the reader can find the rule.
		expect(message).toContain("in proc.test.ts:");
		expect(message).toContain("rule: the TEST RULE at the top of src/__tests__/fixtures/fs-mock.ts");
	});
});

// ---------------------------------------------------------------------------
// The DECLARATION rules (#244).
//
// A helper that declares on its caller's behalf (`expectEmptyGroup`,
// `withMembershipCase`) is legitimately called twice by one test; that is ONE
// exemption, not a conflict. Two DIFFERENT declarations in one test stay a
// defect — one test, one site, one reason — and the message names both.
// ---------------------------------------------------------------------------

describe("declareLiveScan declaration rules (#244)", () => {
	it("absorbs a repeat of the same kind and reason, and still refuses a conflicting one", () => {
		const reason = "the live same-pgid member IS the fixture: a forced scan would make PARTIAL-vs-EMPTY a tautology";
		try {
			declareLiveScan("kill-path", reason);
			expect(() => declareLiveScan("kill-path", reason)).not.toThrow();
			expect(() => declareLiveScan("reader-probe", reason)).toThrow(/conflicting declarations/);
			expect(() => declareLiveScan("kill-path", "another reason")).toThrow(/then kill-path "another reason"/);
		} finally {
			// In a `finally`, same reason as the message test above: the declaration
			// belongs to THIS test, and one left behind would exempt the next test's
			// live reads from the suite's guard.
			resetFsMock();
		}
	});
});
