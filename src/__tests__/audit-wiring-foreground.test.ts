/**
 * Issue #738 — foreground `pi --mode json` audit capture (runSubagent), including
 * budget kills, interrupted-tool flush, and same-runId retry append-only carryover.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import type { Logger } from "../logging";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import { runSubagent } from "../runner";
import { readAuditLogFile } from "../audit-log";
import { resolveAuditLogPath } from "../scratch-spawn";
import { SessionState } from "../state";
import type { SubagentResult } from "../types";

const env = createTempEnv("brl-audit-fg", { withCwd: false });
const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function signalProc() {
	const closeCbs: Array<(code: number | null, signal: string | null) => void> = [];
	const dataCbs: Array<(d: Buffer) => void> = [];
	let closed = false;
	const proc = {
		stdout: {
			on: vi.fn((event: string, cb: (d: Buffer) => void) => {
				if (event === "data") dataCbs.push(cb);
				return proc;
			}),
		},
		stderr: { on: vi.fn() },
		on: vi.fn((event: string, cb: (code?: number | null, signal?: string | null) => void) => {
			if (event === "close") closeCbs.push(cb as (code: number | null, signal: string | null) => void);
			return proc;
		}),
		kill: vi.fn((sig: string) => {
			if (!closed) {
				closed = true;
				for (const cb of closeCbs) cb(null, sig);
			}
		}),
		emitStdout(line: string) {
			for (const cb of dataCbs) cb(Buffer.from(line));
		},
		emitClose(code: number | null, signal: string | null = null) {
			if (closed) return;
			closed = true;
			for (const cb of closeCbs) cb(code, signal);
		},
	};
	return proc;
}

function startForeground(
	runId: string,
	extra?: {
		budget?: { state: SessionState; ctx: never; effectiveSessionLimit: number; maxRunCostUsd?: number };
	},
): { proc: ReturnType<typeof signalProc>; promise: Promise<SubagentResult> } {
	const proc = signalProc();
	mocks.spawn.mockReturnValue(proc as never);
	const promise = runSubagent(
		"/tmp",
		"",
		{ provider: "test", id: "model" },
		"medium",
		"task",
		undefined,
		undefined,
		undefined,
		undefined,
		() => "final",
		log,
		undefined,
		undefined,
		undefined,
		undefined,
		runId,
		undefined,
		undefined,
		extra?.budget ? { ...extra.budget } : undefined,
	);
	return { proc, promise };
}

function auditEntries(runId: string) {
	const target = resolveAuditLogPath(runId);
	if (!target.ok) throw new Error(`no audit target: ${target.message}`);
	return readAuditLogFile(target.path) ?? [];
}

function toolStart(toolCallId: string, toolName: string, args: Record<string, unknown>): string {
	return JSON.stringify({ type: "tool_execution_start", toolCallId, toolName, args }) + "\n";
}

function toolEnd(
	toolCallId: string,
	toolName: string,
	result: Record<string, unknown>,
	isError = false,
	durationMs?: number,
): string {
	return (
		JSON.stringify({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result,
			isError,
			...(durationMs !== undefined ? { durationMs } : {}),
		}) + "\n"
	);
}

beforeEach(() => {
	env.setUp();
	mocks.spawn.mockReset();
});

afterAll(async () => {
	await env.tearDown();
});

describe("foreground audit capture (no budget required)", () => {
	it("writes normalized entries for tool_execution_start/end without raw content", async () => {
		const runId = "fg-audit-run-1";
		const { proc, promise } = startForeground(runId);
		proc.emitStdout(toolStart("call-1", "read", { path: ".env" }));
		proc.emitStdout(
			toolEnd("call-1", "read", { content: [{ text: "RAW_FG_STDOUT" }], details: { exitCode: 0 } }, false, 7),
		);
		proc.emitStdout(toolStart("call-2", "write", { path: "out.txt", content: "RAW_FG_WRITE" }));
		proc.emitStdout(toolEnd("call-2", "write", { content: [{ text: "writing" }] }, false, 4));
		proc.emitClose(0, null);
		await promise;

		const entries = auditEntries(runId);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			runId,
			toolCallId: "call-1",
			toolName: "read",
			action: "read",
			paths: [".env"],
			isError: false,
			exitCode: 0,
			durationMs: 7,
		});
		expect(entries[1]).toMatchObject({
			toolCallId: "call-2",
			toolName: "write",
			action: "write",
			paths: ["out.txt"],
			isError: false,
		});
	});

	it("flushs unclosed in-flight tool calls as interrupted when the process closes", async () => {
		const runId = "fg-audit-interrupted";
		const { proc, promise } = startForeground(runId);
		proc.emitStdout(toolStart("call-open", "bash", { command: "sleep 30" }));
		proc.emitClose(1, "SIGTERM");
		await promise;

		const entries = auditEntries(runId);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			toolCallId: "call-open",
			toolName: "bash",
			action: "exec",
			command: "sleep 30",
			isError: true,
			interrupted: true,
		});
	});

	it("keeps the audit log append-only across same-runId retry attempts", async () => {
		const runId = "fg-audit-retry";
		const first = startForeground(runId);
		first.proc.emitStdout(toolStart("attempt1", "grep", { pattern: "TOKEN", path: ".env" }));
		first.proc.emitStdout(toolEnd("attempt1", "grep", { content: [] }, false, 3));
		first.proc.emitClose(0, null);
		await first.promise;

		const second = startForeground(runId);
		second.proc.emitStdout(toolStart("attempt2", "read", { path: "README.md" }));
		second.proc.emitStdout(toolEnd("attempt2", "read", { content: [] }, false, 2));
		second.proc.emitClose(0, null);
		await second.promise;

		const entries = auditEntries(runId);
		expect(entries.map((e) => e.toolCallId)).toEqual(["attempt1", "attempt2"]);
		expect(entries[0]).toMatchObject({ action: "search", paths: [".env"] });
	});

	it("flushes an in-flight tool call as interrupted on a foreground budget kill", async () => {
		const state = new SessionState();
		const ctx = {
			cwd: "/tmp",
			sessionManager: { getEntries: () => [] },
		} as never;
		const runId = "fg-audit-budget";
		const { proc, promise } = startForeground(runId, {
			budget: { state, ctx, effectiveSessionLimit: 0, maxRunCostUsd: 0.05 },
		});
		proc.emitStdout(toolStart("budget-open", "bash", { command: "cat .env" }));
		proc.emitStdout(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					provider: "test",
					model: "model",
					content: [{ type: "text", text: "working" }],
					stopReason: "toolUse",
					usage: {
						input: 50,
						output: 50,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 100,
						cost: { input: 0.03, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.06 },
					},
				},
			}) + "\n",
		);
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
		const result = await promise;
		expect(result.errorCategory).toBe("budget_exceeded");

		const entries = auditEntries(runId);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			toolCallId: "budget-open",
			action: "exec",
			command: "cat .env",
			isError: true,
			interrupted: true,
		});
	});
});
