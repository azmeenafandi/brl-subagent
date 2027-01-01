/**
 * Issue #738 — ground-truth audit log unit + storage contract.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import {
	AUDIT_LOG_VERSION,
	MAX_COMMAND_CHARS,
	createAuditSession,
	extractExitCode,
	normalizeToolArgs,
	parseAuditLogText,
	readAuditLogFile,
	readAuditLogForRun,
} from "../audit-log";
import {
	AUDIT_DIR,
	KEEP_DAYS,
	auditLogPath,
	ensureAuditDir,
	pruneAuditLogs,
} from "../scratch-root";
import { prepareAuditLogTarget, prepareRunScratch } from "../scratch-spawn";
import type { Logger } from "../logging";

const env = createTempEnv("brl-audit-log", { withCwd: false });

function recorder(): { log: Logger; warns: string[] } {
	const warns: string[] = [];
	const log: Logger = {
		debug: () => {},
		info: () => {},
		warn: (message) => void warns.push(message),
		error: () => {},
	};
	return { log, warns };
}

function rootOf(): string {
	return env.scratchRoot;
}

beforeEach(() => {
	env.setUp();
});

afterAll(async () => {
	await env.tearDown();
});

describe("normalizeToolArgs — built-in and custom tools", () => {
	it("maps read/write/edit/ls/find/grep/bash and custom tools to normalized metadata", () => {
		expect(normalizeToolArgs("read", { path: "/repo/.env", offset: 1 })).toMatchObject({
			action: "read",
			paths: ["/repo/.env"],
		});
		expect(normalizeToolArgs("write", { path: "/repo/a.txt", content: "RAW" })).toMatchObject({
			action: "write",
			paths: ["/repo/a.txt"],
		});
		expect(normalizeToolArgs("edit", { path: "/repo/a.txt", edits: [{ oldText: "x", newText: "y" }] })).toMatchObject({
			action: "write",
			paths: ["/repo/a.txt"],
		});
		expect(normalizeToolArgs("ls", { path: "/repo/dir" })).toMatchObject({ action: "search", paths: ["/repo/dir"] });
		expect(normalizeToolArgs("find", { pattern: "*.ts", path: "/repo/src" })).toMatchObject({
			action: "search",
			paths: ["/repo/src"],
		});
		expect(normalizeToolArgs("grep", { pattern: "TOKEN", path: "/repo/.env" })).toMatchObject({
			action: "search",
			paths: ["/repo/.env"],
		});
		expect(normalizeToolArgs("bash", { command: "cat .env" })).toMatchObject({
			action: "exec",
			command: "cat .env",
		});
		expect(normalizeToolArgs("custom_tool", { path: "/repo/x", field: "value" })).toMatchObject({
			action: "other",
			paths: ["/repo/x"],
		});
	});

	it("never includes raw file contents or edit text in the sanitized argument summary", () => {
		const write = normalizeToolArgs("write", { path: "/repo/a.txt", content: "SUPER_SECRET_FILE_CONTENT" });
		expect(JSON.stringify(write)).not.toContain("SUPER_SECRET_FILE_CONTENT");
		expect(write.argsSummary).toContain("[omitted");

		const edit = normalizeToolArgs("edit", {
			path: "/repo/a.txt",
			edits: [{ oldText: "OLD_SECRET", newText: "NEW_SECRET" }],
		});
		expect(JSON.stringify(edit)).not.toContain("OLD_SECRET");
		expect(JSON.stringify(edit)).not.toContain("NEW_SECRET");
	});

	it("bounds oversized bash commands", () => {
		const command = "x".repeat(MAX_COMMAND_CHARS + 500);
		const normalized = normalizeToolArgs("bash", { command });
		expect(normalized.command?.length).toBeLessThan(command.length);
		expect(normalized.command?.startsWith("x".repeat(MAX_COMMAND_CHARS))).toBe(true);
	});

	it("strips control characters and ANSI escapes from bash commands while keeping heredocs readable", () => {
		const command = "\u001b[31mcat\u001b[0m .env\u0000\ncat <<'EOF'\nTOKEN=x\nEOF";
		const normalized = normalizeToolArgs("bash", { command });
		expect(normalized.command).toBe("cat .env \\ncat <<'EOF'\\nTOKEN=x\\nEOF");
		expect(normalized.command).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
		expect(normalized.command).not.toContain("\n");
	});

	it("extracts exitCode ONLY from result.details.exitCode", () => {
		expect(extractExitCode({ content: [{ text: "exit 2" }], details: { exitCode: 2 } })).toBe(2);
		expect(extractExitCode({ content: [{ text: "exit 2" }], details: { exit_code: 2 } })).toBeUndefined();
		expect(extractExitCode({ content: [{ text: "exit 2" }], details: { exitCode: "2" } })).toBeUndefined();
		expect(extractExitCode({ content: [{ text: "exit 2" }] })).toBeUndefined();
	});
});

describe("createAuditSession — append-only 0o600 JSONL outside the run scratch", () => {
	it("writes correlated entries with 0600 file / 0700 directory, never raw content or stdout", () => {
		const { log, warns } = recorder();
		const runId = "run-audit-write";
		const session = createAuditSession(runId, { log });
		expect(session.path).toBe(join(rootOf(), AUDIT_DIR, `${runId}.jsonl`));
		expect(session.path).not.toContain(`${join(rootOf(), "runs")}`);

		session.onToolExecutionStart({ toolCallId: "call-1", toolName: "read", args: { path: "/repo/.env" } });
		session.onToolExecutionEnd({
			toolCallId: "call-1",
			toolName: "read",
			result: { content: [{ text: "RAW_ENV_OUTPUT" }], details: { exitCode: 0 } },
			isError: false,
			durationMs: 12,
		});
		session.onToolExecutionStart({
			toolCallId: "call-2",
			toolName: "write",
			args: { path: "/repo/out.txt", content: "RAW_WRITE_CONTENT" },
		});
		session.onToolExecutionEnd({
			toolCallId: "call-2",
			toolName: "write",
			result: { content: [{ text: "RAW_STDOUT_MARKER" }] },
			isError: true,
		});

		const path = session.path!;
		expect(existsSync(path)).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(rootOf(), AUDIT_DIR)).mode & 0o777).toBe(0o700);
		const raw = readFileSync(path, "utf8");
		expect(raw).not.toContain("RAW_ENV_OUTPUT");
		expect(raw).not.toContain("RAW_WRITE_CONTENT");
		expect(raw).not.toContain("RAW_STDOUT_MARKER");

		const entries = parseAuditLogText(raw);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			version: AUDIT_LOG_VERSION,
			runId,
			toolCallId: "call-1",
			toolName: "read",
			action: "read",
			paths: ["/repo/.env"],
			isError: false,
			exitCode: 0,
			durationMs: 12,
		});
		expect(entries[1]).toMatchObject({
			toolCallId: "call-2",
			toolName: "write",
			action: "write",
			paths: ["/repo/out.txt"],
			isError: true,
		});
		expect(entries[1].interrupted).toBeUndefined();
		expect(warns).toEqual([]);
	});

	it("merges policy annotations into exactly one record per toolCallId for both orderings and scrubs paths", () => {
		const runId = "run-audit-merge";
		const session = createAuditSession(runId, {
			scrubText: (text) => text.replaceAll(/TOK-[0-9]{6}/g, "[REDACTED:tok]"),
		});
		session.onToolExecutionStart({
			toolCallId: "c-early",
			toolName: "read",
			args: { path: "TOK-123456" },
		});
		session.recordPolicyEvent({
			kind: "tool_call_deny",
			toolCallId: "c-early",
			toolName: "read",
			action: "read",
			paths: ["TOK-123456"],
			policyDecision: "deny",
		});
		session.onToolExecutionEnd({
			toolCallId: "c-early",
			toolName: "read",
			result: { details: { exitCode: 1 } },
			isError: true,
			durationMs: 4,
		});

		session.onToolExecutionStart({ toolCallId: "c-late", toolName: "read", args: {} });
		session.onToolExecutionEnd({
			toolCallId: "c-late",
			toolName: "read",
			result: { details: { exitCode: 0 } },
			isError: false,
			durationMs: 5,
		});
		session.recordPolicyEvent({
			kind: "dlp",
			toolCallId: "c-late",
			toolName: "read",
			action: "read",
			paths: ["TOK-654321"],
			dlpAction: "redact",
			dlpMatches: ["tok"],
		});
		session.recordPolicyEvent({
			kind: "tool_call_deny",
			toolCallId: "c-only",
			toolName: "read",
			action: "read",
			paths: [".env"],
			policyDecision: "deny",
		});
		session.flushIncomplete();

		const entries = readAuditLogFile(session.path!)!;
		expect(entries.map((entry) => entry.toolCallId)).toEqual(["c-early", "c-late", "c-only"]);
		for (const id of ["c-early", "c-late", "c-only"]) {
			expect(entries.filter((entry) => entry.toolCallId === id)).toHaveLength(1);
		}
		const early = entries.find((entry) => entry.toolCallId === "c-early")!;
		expect(early).toMatchObject({ policyDecision: "deny", isError: true, durationMs: 4 });
		expect(early.paths).toEqual(["[REDACTED:tok]"]);
		const late = entries.find((entry) => entry.toolCallId === "c-late")!;
		expect(late).toMatchObject({
			dlpAction: "redact",
			dlpMatches: ["tok"],
			durationMs: 5,
			isError: false,
			paths: ["[REDACTED:tok]"],
		});
		expect(statSync(session.path!).mode & 0o777).toBe(0o600);
		expect(readFileSync(session.path!, "utf8")).not.toContain("TOK-123456");
		expect(readFileSync(session.path!, "utf8")).not.toContain("TOK-654321");
	});

	it("appends across same-runId sessions (never truncates) and flushes in-flight calls as interrupted", () => {
		const runId = "run-audit-retry";
		const first = createAuditSession(runId);
		first.onToolExecutionStart({ toolCallId: "attempt-1-call", toolName: "read", args: { path: "a.txt" } });
		first.onToolExecutionEnd({ toolCallId: "attempt-1-call", toolName: "read", result: { details: {} }, isError: false });

		const second = createAuditSession(runId);
		second.onToolExecutionStart({ toolCallId: "attempt-2-call", toolName: "bash", args: { command: "cat .env" } });
		second.onToolExecutionEnd({
			toolCallId: "attempt-2-call",
			toolName: "bash",
			result: { content: [{ text: "RAW" }], details: { exitCode: 2 } },
			isError: true,
		});
		second.onToolExecutionStart({ toolCallId: "inflight", toolName: "grep", args: { path: ".env", pattern: "x" } });
		second.flushIncomplete();
		second.flushIncomplete();

		const entries = readAuditLogFile(second.path!)!;
		expect(entries.map((e) => e.toolCallId)).toEqual(["attempt-1-call", "attempt-2-call", "inflight"]);
		expect(entries[1]).toMatchObject({ exitCode: 2, action: "exec", command: "cat .env", isError: true });
		expect(entries[2]).toMatchObject({ interrupted: true, isError: true, action: "search", paths: [".env"] });
	});

	it("skips malformed/partial lines and reports undefined when no audit file exists", () => {
		const parsed = parseAuditLogText(
			[
				"not json at all",
				'{"partial":',
				'{"version":1,"timestamp":"2026-01-01T00:00:00.000Z","runId":"r","toolCallId":"c","toolName":"read","action":"read","isError":false}',
			].join("\n"),
		);
		expect(parsed).toHaveLength(1);
		expect(parsed[0].toolCallId).toBe("c");
		expect(readAuditLogFile(join(rootOf(), AUDIT_DIR, "missing.jsonl"))).toBeUndefined();
		expect(readAuditLogForRun("missing-run")).toBeUndefined();
	});

	it("treats present-but-empty and all-corrupt audit files as absent", () => {
		expect(ensureAuditDir(rootOf()).ok).toBe(true);
		const empty = join(rootOf(), AUDIT_DIR, "run-empty.jsonl");
		const corrupt = join(rootOf(), AUDIT_DIR, "run-corrupt.jsonl");
		writeFileSync(empty, "");
		writeFileSync(corrupt, "not json\n{\"partial\":\n");
		expect(readAuditLogFile(empty)).toBeUndefined();
		expect(readAuditLogFile(corrupt)).toBeUndefined();
		expect(readAuditLogForRun("run-empty")).toBeUndefined();
		expect(readAuditLogForRun("run-corrupt")).toBeUndefined();
	});
});

describe("scratch layout, retention and target preparation", () => {
	it("creates <root>/audit at 0700 and honors __setScratchRoot", () => {
		const target = prepareAuditLogTarget("run-target");
		expect(target).toMatchObject({
			ok: true,
			root: rootOf(),
			auditDir: join(rootOf(), AUDIT_DIR),
			path: join(rootOf(), AUDIT_DIR, "run-target.jsonl"),
		});
		expect(statSync(join(rootOf(), AUDIT_DIR)).mode & 0o777).toBe(0o700);
	});

	it("prunes aged audit logs while keeping young files, the excluded current log, and non-jsonl entries", () => {
		const root = rootOf();
		const ensured = ensureAuditDir(root);
		expect(ensured.ok).toBe(true);
		const dir = join(root, AUDIT_DIR);
		const aged = join(dir, "old.jsonl");
		const current = join(dir, "current.jsonl");
		const young = join(dir, "young.jsonl");
		const other = join(dir, "keep.txt");
		for (const file of [aged, current, young, other]) writeFileSync(file, "{}\n", { mode: 0o600 });
		chmodSync(aged, 0o600);
		const now = new Date("2026-02-01T00:00:00.000Z");
		const old = new Date(now.getTime() - (KEEP_DAYS + 1) * 24 * 60 * 60 * 1000);
		utimesSync(aged, old, old);
		utimesSync(current, old, old);

		const result = pruneAuditLogs(root, { now, exclude: [current] });
		expect(result.removed).toEqual([aged]);
		expect(result.kept).toContain(current);
		expect(result.kept).toContain(young);
		expect(existsSync(aged)).toBe(false);
		expect(existsSync(current)).toBe(true);
		expect(existsSync(other)).toBe(true);

		const stringExclude = pruneAuditLogs(root, { now, exclude: current });
		expect(stringExclude.removed).toEqual([]);
	});

	it("sweeps aged audit logs from prepareRunScratch and prepareAuditLogTarget without touching the current log", () => {
		const root = rootOf();
		mkdirSync(join(root, AUDIT_DIR), { recursive: true, mode: 0o700 });
		const aged = join(root, AUDIT_DIR, "aged.jsonl");
		const current = join(root, AUDIT_DIR, "run-current.jsonl");
		writeFileSync(aged, "{}\n", { mode: 0o600 });
		writeFileSync(current, "{}\n", { mode: 0o600 });
		const old = new Date(Date.now() - (KEEP_DAYS + 2) * 24 * 60 * 60 * 1000);
		utimesSync(aged, old, old);
		utimesSync(current, old, old);

		const prepared = prepareRunScratch("run-current");
		expect(prepared.ok).toBe(true);
		expect(existsSync(aged)).toBe(false);
		expect(existsSync(current)).toBe(true);

		const aged2 = join(root, AUDIT_DIR, "aged2.jsonl");
		writeFileSync(aged2, "{}\n", { mode: 0o600 });
		utimesSync(aged2, old, old);
		const target = prepareAuditLogTarget("run-current");
		expect(target.ok).toBe(true);
		expect(existsSync(aged2)).toBe(false);
		expect(existsSync(current)).toBe(true);
	});

	it("refuses path-escaping run ids for audit logs", () => {
		expect(auditLogPath(rootOf(), "../escape")).toMatchObject({ ok: false, code: "bad-run-id" });
		expect(prepareAuditLogTarget("..")).toMatchObject({ ok: false, code: "bad-run-id" });
	});
});
