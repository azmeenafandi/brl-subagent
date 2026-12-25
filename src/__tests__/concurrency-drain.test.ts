/**
 * Pending-queue drain regressions (PR #706 round 3).
 *
 * Each queued waiter carries its own effective maxParallel; releaseSlot and the
 * background/stale-sweep decrements must wake only waiters that the current
 * active count admits, scanning past blocked entries instead of shifting the
 * head unconditionally.
 */
import { describe, it, expect } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	acquireSlot,
	clearProgressLinger,
	releaseSlot,
	stopProgressTicker,
} from "../concurrency";
import { mergePolicies } from "../policy";
import { createSessionState } from "../state";

const ctx = {
	ui: {
		setStatus: () => {},
		notify: () => {},
		theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
	},
	cwd: "/tmp",
	sessionManager: { getEntries: () => [], appendCustomEntry: () => {} },
} as unknown as ExtensionContext;

function policyWithConcurrency(maxConcurrency: number) {
	return mergePolicies(undefined, { version: 1, maxConcurrency });
}

describe("pending queue drain respects per-entry ceilings", () => {
	it("does not launch a blocked head waiter and wakes an eligible waiter behind it", async () => {
		const state = createSessionState();
		state.config.maxParallel = 4;
		state.activeSubagents = 3;

		let blockedResolved = false;
		const blocked = acquireSlot(state, ctx, undefined, "normal", policyWithConcurrency(1)).then((ok) => {
			blockedResolved = true;
			return ok;
		});
		const eligible = acquireSlot(state, ctx, undefined, "normal", policyWithConcurrency(3));
		expect(state.pendingQueue.map((entry) => entry.maxParallel)).toEqual([1, 3]);

		releaseSlot(state, true, ctx);
		expect(await eligible).toBe(true);
		expect(blockedResolved).toBe(false);
		expect(state.activeSubagents).toBe(3);
		expect(state.pendingQueue.map((entry) => entry.maxParallel)).toEqual([1]);

		// Two more releases still leave active >= 1, so the cap-1 waiter stays blocked.
		releaseSlot(state, true, ctx);
		releaseSlot(state, true, ctx);
		expect(blockedResolved).toBe(false);
		expect(state.pendingQueue.map((entry) => entry.maxParallel)).toEqual([1]);

		// The next release drops active to 0 and admits the cap-1 waiter.
		releaseSlot(state, true, ctx);
		expect(await blocked).toBe(true);
		expect(blockedResolved).toBe(true);
		expect(state.activeSubagents).toBe(1);
		expect(state.pendingQueue).toHaveLength(0);

		releaseSlot(state, true, ctx);
		stopProgressTicker(state);
		clearProgressLinger(state);
	});
});
