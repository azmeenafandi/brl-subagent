/**
 * Unit tests for the shared SIGTERM → grace → SIGKILL escalation helper (B4/B7).
 *
 * These pin the ONE sequence every kill site now shares: terminate all, wait
 * (full grace, or poll until all dead when `pollMs` is set, bounded by grace),
 * then force-kill the targets that still verify alive. The per-site liveness
 * checks live in the callers; here the targets are fakes with a controllable
 * clock so no real process is touched.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
	escalateKill,
	groupTarget,
	pidTarget,
	processTarget,
	supportsProcessGroupKill,
	__setProcessGroupKillSupportedForTest,
	type EscalationTarget,
	type SignalGuard,
} from "../kill-escalation";

afterEach(() => {
	__setProcessGroupKillSupportedForTest(undefined);
});

interface FakeTarget extends EscalationTarget {
	calls: string[];
}

function fakeTarget(overrides: Partial<EscalationTarget> = {}): FakeTarget {
	const calls: string[] = [];
	return {
		calls,
		terminate: () => {
			calls.push("TERM");
		},
		forceKill: () => {
			calls.push("KILL");
		},
		verifyDeath: () => true,
		...overrides,
	};
}

describe("escalateKill (one SIGTERM → grace → SIGKILL sequence)", () => {
	it("wait-once: SIGTERMs all, waits one grace, SIGKILLs only survivors", async () => {
		const sleeps: number[] = [];
		const survivor = fakeTarget({ verifyDeath: () => false });
		const exits = fakeTarget({ verifyDeath: () => true });

		const result = await escalateKill([survivor, exits], {
			graceMs: 5000,
			// #455: this test pins the GRACE window alone. The post-SIGKILL drain is
			// pinned by its own tests below, so it is disabled here rather than
			// folding a second sleep shape into this assertion.
			drainMs: 0,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		expect(survivor.calls).toEqual(["TERM", "KILL"]);
		expect(exits.calls).toEqual(["TERM"]);
		expect(sleeps).toEqual([5000]); // exactly one grace window
		expect(result).toEqual([survivor]);
	});

	it("pollMs: returns as soon as every target is dead (B4 early exit)", async () => {
		let now = 0;
		const sleeps: number[] = [];
		let polls = 0;
		const target = fakeTarget({
			verifyDeath: () => {
				polls++;
				return polls > 3; // dies on the 4th liveness check
			},
		});

		const result = await escalateKill([target], {
			graceMs: 5000,
			pollMs: 100,
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
		});

		expect(result).toEqual([]);
		expect(target.calls).toEqual(["TERM"]); // no SIGKILL needed
		expect(sleeps).toEqual([100, 100, 100]);
		expect(now).toBeLessThan(5000); // returned well inside the grace cap
	});

	it("pollMs: a never-dying target is SIGKILLed at the grace deadline", async () => {
		let now = 0;
		const sleeps: number[] = [];
		const target = fakeTarget({ verifyDeath: () => false });

		const result = await escalateKill([target], {
			graceMs: 300,
			pollMs: 100,
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
		});

		expect(target.calls).toEqual(["TERM", "KILL"]);
		expect(result).toEqual([target]);
		expect(now).toBeGreaterThanOrEqual(300);
	});

	it("is a no-op (no sleep, no signals) with no targets", async () => {
		const sleep = vi.fn(async () => {});
		expect(await escalateKill([], { graceMs: 5000, pollMs: 10, sleep })).toEqual([]);
		expect(sleep).not.toHaveBeenCalled();
	});

	it("never throws when a target vanishes mid-sequence", async () => {
		const target = fakeTarget({
			terminate: () => {
				throw new Error("already gone");
			},
			forceKill: () => {
				throw new Error("already gone");
			},
			verifyDeath: () => false,
		});
		const result = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(result).toEqual([target]);
	});
});

// ---------------------------------------------------------------------------
// #299 Option B — group targets and the unconditional final group SIGKILL (D5)
// ---------------------------------------------------------------------------

describe("group-capable targets (#299 Option B)", () => {
	it("groupTarget signals the group best-effort AND the pid directly", () => {
		const calls: Array<[string, number, string]> = [];
		const target = groupTarget(
			4242,
			(pid, signal) => calls.push(["direct", pid, signal]),
			(pgid, signal) => calls.push(["group", pgid, signal]),
			() => true,
		);
		target.terminate();
		target.forceKill();
		target.forceKillGroup?.();
		expect(calls).toEqual([
			["group", 4242, "SIGTERM"],
			["direct", 4242, "SIGTERM"],
			["group", 4242, "SIGKILL"],
			["direct", 4242, "SIGKILL"],
			["group", 4242, "SIGKILL"],
		]);
	});

	it("a vanished group (ESRCH) never blocks the direct signal", () => {
		const direct: string[] = [];
		const target = groupTarget(
			4242,
			(_pid, signal) => direct.push(signal),
			() => {
				const err = new Error("no such process") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			},
			() => false,
		);
		expect(() => target.terminate()).not.toThrow();
		expect(direct).toEqual(["SIGTERM"]);
	});

	it("escalateKill sends the final group SIGKILL even when the leader verifies dead", async () => {
		const calls: string[] = [];
		const target: EscalationTarget = {
			terminate: () => calls.push("TERM"),
			forceKill: () => calls.push("KILL"),
			verifyDeath: () => true, // leader already gone
			forceKillGroup: () => calls.push("GROUP_KILL"),
		};
		const result = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(result).toEqual([]);
		expect(calls).toEqual(["TERM", "GROUP_KILL"]);
	});

	it("processTarget picks the group shape only when a group primitive is supplied", () => {
		const noGroup = processTarget(7, () => {}, () => true);
		expect(noGroup.forceKillGroup).toBeUndefined();
		expect(noGroup.verifyDeath()).toBe(false);
		const withGroup = processTarget(7, () => {}, () => true, () => {});
		expect(typeof withGroup.forceKillGroup).toBe("function");
		// With no group primitive the target is exactly the direct-only `pidTarget`.
		expect(Object.keys(noGroup).sort()).toEqual(Object.keys(pidTarget(7, () => {}, () => true)).sort());
	});

	it("supportsProcessGroupKill reflects the platform and the test override", () => {
		expect(supportsProcessGroupKill()).toBe(process.platform !== "win32");
		__setProcessGroupKillSupportedForTest(false);
		expect(supportsProcessGroupKill()).toBe(false);
		__setProcessGroupKillSupportedForTest(true);
		expect(supportsProcessGroupKill()).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// #299 review fix — signal-time marker guard (Major 1)
// ---------------------------------------------------------------------------

describe("signal-time marker guard (#299 review Major 1)", () => {
	it("sends group + direct signals while the marker pid is still ours", () => {
		const calls: string[] = [];
		const guard: SignalGuard = { isOwn: () => true, isGone: () => false };
		const target = processTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			() => true,
			(_pgid, signal) => calls.push(`group:${signal}`),
			undefined,
			guard,
		);
		target.terminate();
		target.forceKill();
		target.forceKillGroup?.();
		expect(calls).toEqual([
			"group:SIGTERM",
			"direct:SIGTERM",
			"group:SIGKILL",
			"direct:SIGKILL",
			"group:SIGKILL",
		]);
	});

	it("skips BOTH signals (and records each) for a pid reused by a foreign process", () => {
		// Alive but no longer carrying our marker is the reviewer's reuse case: the
		// stale pid now names a foreign process, so NO signal is sent unverified.
		const calls: string[] = [];
		const skips: string[] = [];
		const guard: SignalGuard = {
			isOwn: () => false,
			isGone: () => false, // alive, marker absent → the REUSE case
			onSkip: (_pid, signal, phase) => skips.push(`${phase}:${signal}`),
		};
		const target = processTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			() => true,
			(_pgid, signal) => calls.push(`group:${signal}`),
			undefined,
			guard,
		);
		target.terminate();
		target.forceKill();
		target.forceKillGroup?.();
		expect(calls).toEqual([]);
		expect(skips).toEqual([
			"terminate:SIGTERM",
			"terminate:SIGTERM",
			"forceKill:SIGKILL",
			"forceKill:SIGKILL",
			"forceKillGroup:SIGKILL",
		]);
	});

	it("still groups-signals a confirmed-gone leader (D5 survival of its members)", () => {
		// The leader exited (not reused): the pgid is TRUSTED to name OUR group, so
		// the GROUP signal must still land and reach our surviving members. A
		// reused-then-reaped pid number naming a same-uid FOREIGN group is the known
		// residual (see groupTarget's BOUNDARY), not an invariant this test proves.
		const calls: string[] = [];
		const guard: SignalGuard = { isOwn: () => false, isGone: () => true };
		const target = processTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			() => false,
			(_pgid, signal) => calls.push(`group:${signal}`),
			undefined,
			guard,
		);
		target.terminate();
		target.forceKill();
		target.forceKillGroup?.();
		expect(calls).toEqual(["group:SIGTERM", "group:SIGKILL", "group:SIGKILL"]);
	});

	it("a direct-only target with a guard skips a reused pid and reads as dead-to-us", () => {
		const calls: string[] = [];
		const target = pidTarget(
			9,
			(_pid, signal) => calls.push(signal),
			() => true,
			{ isOwn: () => false, isGone: () => false },
		);
		target.terminate();
		target.forceKill();
		expect(calls).toEqual([]);
		// Alive but not ours = our target identity is gone (do not report a survivor).
		expect(target.verifyDeath()).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// #299 review fix — group-empty death check (Major 2)
// ---------------------------------------------------------------------------

describe("group-empty verifyDeath (#299 review Major 2)", () => {
	it("a dead leader with a live member is NOT dead (grace is honoured)", () => {
		const target = groupTarget(9, () => {}, () => {}, () => false, () => true);
		expect(target.verifyDeath()).toBe(false);
		expect(target.verifyProcessAlive?.()).toBe(false);
	});

	it("a dead leader with no members IS dead", () => {
		const target = groupTarget(9, () => {}, () => {}, () => false, () => false);
		expect(target.verifyDeath()).toBe(true);
	});

	it("degrades to leader liveness when no /proc group reader is supplied", () => {
		const target = groupTarget(9, () => {}, () => {}, () => false);
		expect(target.verifyDeath()).toBe(true); // leader dead → no reader → dead
	});

	it("a group whose leader exited is ended by forceKillGroup, not forceKill (D5 tripwire)", async () => {
		const calls: string[] = [];
		const target: EscalationTarget = {
			terminate: () => calls.push("TERM"),
			forceKill: () => calls.push("KILL"),
			verifyDeath: () => false, // group still non-empty
			verifyProcessAlive: () => false, // but the leader is gone
			forceKillGroup: () => calls.push("GROUP_KILL"),
		};
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(calls).toEqual(["TERM", "GROUP_KILL"]);
		expect(survivors).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// #299 re-review A.1 — a refused group kill is reported, never a clean report
// ---------------------------------------------------------------------------

describe("refused group kill reporting (#299 re-review A.1)", () => {
	it("counts a refused final group SIGKILL over a live group as a survivor", async () => {
		const calls: string[] = [];
		const skips: string[] = [];
		const guard: SignalGuard = {
			isOwn: () => false,
			isGone: () => false, // alive but not ours → every signal is refused
			onSkip: (_pid, signal, phase) => skips.push(`${phase}:${signal}`),
		};
		const target = groupTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			(_pgid, signal) => calls.push(`group:${signal}`),
			() => true, // leader alive for the reachability checks
			() => true, // and its group still has a live member
			guard,
		);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		// No signal reached the foreign target, but the still-live group it names is
		// reported — never a silent clean `[]`.
		expect(calls).toEqual([]);
		expect(survivors).toEqual([target]);
		expect(skips).toContain("forceKillGroup:SIGKILL");
	});

	it("does NOT report a refused group signal when the targeted group is empty", async () => {
		const guard: SignalGuard = { isOwn: () => false, isGone: () => false };
		const target = groupTarget(
			9,
			() => {},
			() => {},
			() => true,
			() => false, // no live members → nothing was left alive
			guard,
		);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(survivors).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// #299 fix A.2 — three-state group membership (unknown is never empty)
// ---------------------------------------------------------------------------

describe("three-state group membership (#299 fix A.2)", () => {
	it("an UNKNOWN membership (undefined) is NOT dead even when the leader is gone", () => {
		// The inspection was unavailable or partial. Absence of evidence must never
		// read as evidence of absence, so the target must not verify death.
		const target = groupTarget(9, () => {}, () => {}, () => false, () => undefined);
		expect(target.verifyDeath()).toBe(false);
	});

	it("an UNKNOWN membership with a refused final group SIGKILL is a survivor (never [])", async () => {
		const calls: string[] = [];
		const guard: SignalGuard = {
			isOwn: () => false,
			isGone: () => false, // alive but not ours → every signal is refused
		};
		const target = groupTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			(_pgid, signal) => calls.push(`group:${signal}`),
			() => false, // leader alive for the reachability checks
			() => undefined, // membership UNKNOWN
			guard,
		);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(calls).toEqual([]);
		expect(survivors).toEqual([target]);
	});

	it("a POSITIVELY empty group still lets the leader-liveness check decide (no over-correction)", async () => {
		// false = a COMPLETED inspection found no member, so a dead leader is dead
		// and the escalation may take its early exit and report clean.
		const target = groupTarget(9, () => {}, () => {}, () => false, () => false);
		expect(target.verifyDeath()).toBe(true);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(survivors).toEqual([]);
	});

	it("a refused final group SIGKILL over a POSITIVELY empty group is NOT a survivor", async () => {
		const guard: SignalGuard = { isOwn: () => false, isGone: () => false };
		const target = groupTarget(9, () => {}, () => {}, () => true, () => false, guard);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		expect(survivors).toEqual([]);
	});

	it("a fully-observed LIVE group still blocks death and is killed after the grace", async () => {
		const calls: string[] = [];
		const target = groupTarget(
			9,
			(_pid, signal) => calls.push(`direct:${signal}`),
			(_pgid, signal) => calls.push(`group:${signal}`),
			() => false, // leader already gone
			() => true, // but a live member keeps the group non-empty
		);
		expect(target.verifyDeath()).toBe(false);
		const survivors = await escalateKill([target], { graceMs: 0, sleep: async () => {} });
		// The leader is not direct-signaled (verifyProcessAlive false); the group is
		// ended by the unconditional final group SIGKILL, and nothing survives.
		expect(calls).toContain("group:SIGKILL");
		expect(survivors).toEqual([]);
	});

	it("an ABSENT reader keeps the documented leader-liveness fallback", () => {
		const target = groupTarget(9, () => {}, () => {}, () => false);
		expect(target.verifyDeath()).toBe(true); // leader dead, no reader → dead
	});
});

// ---------------------------------------------------------------------------
// #455 — a SIGKILL that has not landed yet is not a survivor
// ---------------------------------------------------------------------------

/** Fake clock that advances exactly by each sleep, recording the pass order. */
function drainRun(graceMs: number, drainMs: number) {
	const order: string[] = [];
	const clock = { now: 0 };
	const sleep = async (ms: number) => {
		order.push(`sleep:${ms}`);
		clock.now += ms;
	};
	return { order, clock, options: { graceMs, drainMs, now: () => clock.now, sleep } };
}

describe("#455 — the bounded post-SIGKILL drain", () => {
	it("A: a target that dies during the drain is NOT a survivor", async () => {
		const { order, clock, options } = drainRun(0, 100);
		let samples = 0;
		const target = fakeTarget({
			forceKill: () => order.push("kill"),
			verifyDeath: () => {
				const dead = ++samples > 3; // two drain samples still read alive
				order.push(dead ? "dead" : "alive");
				return dead;
			},
		});

		expect(await escalateKill([target], options)).toEqual([]);
		// ONE SIGKILL, dispatched BEFORE the first drain sample: grace, phase-A
		// sample, kill, alive, sleep, alive, sleep, dead, dead (phase C).
		expect(order).toEqual(["sleep:0", "alive", "kill", "alive", "sleep:10", "alive", "sleep:10", "dead", "dead"]);
		expect(clock.now).toBe(20); // stopped well inside drainMs
	});

	it("B: a genuinely unkillable target survives, and the drain is BOUNDED", async () => {
		const { clock, options } = drainRun(0, 100);
		const target = fakeTarget({ verifyDeath: () => false });

		expect(await escalateKill([target], options)).toEqual([target]);
		expect(clock.now).toBe(100); // the deadline caps it — never "poll until dead"
	});

	it("C: drainMs 0 reproduces the legacy single-sample classification", async () => {
		const { clock, options } = drainRun(0, 0);
		const target = fakeTarget({ verifyDeath: () => false });

		// Classified in the same instant as the SIGKILL — the mutant-B baseline.
		expect(await escalateKill([target], options)).toEqual([target]);
		expect(clock.now).toBe(0); // no post-SIGKILL window at all
	});

	it("D: every SIGKILL is dispatched before the first drain sample", async () => {
		const { order, clock, options } = drainRun(0, 100);
		const mk = (name: string) =>
			fakeTarget({
				forceKill: () => order.push(`kill:${name}`),
				verifyDeath: () => {
					const dead = clock.now >= 10; // both confirm dead after one drain sleep
					order.push(`${dead ? "dead" : "alive"}:${name}`);
					return dead;
				},
			});

		expect(await escalateKill([mk("a"), mk("b")], options)).toEqual([]);
		// Phase A issues BOTH SIGKILLs; the first drain sample only follows them.
		expect(order).toEqual([
			"sleep:0", "alive:a", "kill:a", "alive:b", "kill:b", "alive:a",
			"sleep:10", "dead:a", "dead:b", "dead:a", "dead:b",
		]);
	});

	it("E: no drain when the liveness gate issued NO SIGKILL (the D5 group tripwire)", async () => {
		const sleeps: number[] = [];
		const target = fakeTarget({
			verifyDeath: () => false, // group still non-empty
			verifyProcessAlive: () => false, // but the leader already exited → no KILL
			forceKillGroup: () => {},
		});
		const opts = { graceMs: 0, drainMs: 100, sleep: async (ms: number) => void sleeps.push(ms) };

		expect(await escalateKill([target], opts)).toEqual([]); // ended by the group SIGKILL
		expect(sleeps).toEqual([0]); // the grace wait only — nothing in flight to drain
	});

	it("G: a frozen clock cannot spin the GRACE window either (same two-bound rule)", async () => {
		// The grace loop had the drain's old shape: clock-only termination. A no-op
		// sleep plus a clock that never advances would spin for the whole test timeout.
		const sleeps: number[] = [];
		const target = fakeTarget({ verifyDeath: () => false, forceKill: () => {} });
		const opts = {
			graceMs: 50,
			pollMs: 10,
			drainMs: 0, // isolate the grace window
			now: () => 0, // frozen
			sleep: async (ms: number) => void sleeps.push(ms),
		};

		expect(await escalateKill([target], opts)).toEqual([target]);
		// ceil(50 / 10) = 5 polls, each sleeping min(10, remaining=50) = 10.
		expect(sleeps).toEqual(Array<number>(5).fill(10));
	});

	it("F: a no-op sleep cannot turn the drain into a hot spin (iteration bound)", async () => {
		// The clock is NOT advanced by this sleep — the shape an injected no-op
		// sleep has. A drain bounded only by `now()` spins for the whole wall-clock
		// window (measured: 61,657 samples inside 100 ms before the bound existed).
		const sleeps: number[] = [];
		const target = fakeTarget({ verifyDeath: () => false });
		const opts = {
			graceMs: 0,
			drainMs: 100,
			sleep: async (ms: number) => void sleeps.push(ms),
		};

		expect(await escalateKill([target], opts)).toEqual([target]);
		// grace:0 once, then at most ceil(100 / 10) = 10 drain samples (default poll).
		expect(sleeps).toEqual([0, ...Array<number>(10).fill(10)]);
	});
});
