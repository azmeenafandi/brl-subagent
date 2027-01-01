/**
 * Issue #738 — audit-first compliance reports with historical heuristic fallback.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import {
	buildFileAccessReport,
	buildSecretsExposureReport,
	generateComplianceSummary,
	type ComplianceReportOptions,
} from "../reports";
import { createAuditSession, type AuditToolEntry } from "../audit-log";
import type { SubagentRun } from "../types";

const env = createTempEnv("brl-reports-audit", { withCwd: false });

function makeRun(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "run-1",
		task: "Apply the requested config tweak",
		status: "done",
		model: "test-model",
		thinkingLevel: "low",
		startedAt: "2026-01-15T10:00:00Z",
		finishedAt: "2026-01-15T10:01:00Z",
		durationMs: 60000,
		...overrides,
	};
}

function entry(overrides: Partial<AuditToolEntry> = {}): AuditToolEntry {
	return {
		version: 1,
		timestamp: "2026-01-15T10:00:10.000Z",
		runId: "run-audit",
		toolCallId: "call-1",
		toolName: "read",
		action: "read",
		paths: [".env"],
		isError: false,
		...overrides,
	};
}

function seam(entriesByRun: Record<string, readonly AuditToolEntry[]>): ComplianceReportOptions {
	return {
		getAuditEntries: (runId) => (runId in entriesByRun ? entriesByRun[runId] : undefined),
	};
}

beforeEach(() => {
	env.setUp();
});

afterAll(async () => {
	await env.tearDown();
});

describe("audit-first file access & secrets reports", () => {
	it("flags a silent .env read from a ground-truth audit entry with source audit + read metadata", () => {
		const run = makeRun({ id: "run-audit", fullOutput: "", outputSummary: "Done." });
		const options = seam({ "run-audit": [entry()] });

		const files = buildFileAccessReport([run], options);
		expect(files.source).toBe("audit");
		expect(files.files[".env"]).toEqual(["run-audit"]);
		expect(files.read[".env"]).toEqual(["run-audit"]);
		expect(files.write[".env"]).toBeUndefined();

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.source).toBe("audit");
		expect(secrets.exposures).toEqual([
			expect.objectContaining({
				file: ".env",
				runId: "run-audit",
				severity: "high",
				source: "audit",
				action: "read",
			}),
		]);

		const summary = generateComplianceSummary([run], options);
		expect(summary.filesAccessed).toBe(1);
		expect(summary.sensitiveFilesTouched).toBe(1);
		expect(summary.highSeverityFindings).toBe(1);
		expect(summary.source).toBe("audit");
	});

	it("flags grep/search on credentials.json and records write access separately", () => {
		const run = makeRun({ id: "run-audit" });
		const options = seam({
			"run-audit": [
				entry({ toolCallId: "grep-1", toolName: "grep", action: "search", paths: ["credentials.json"] }),
				entry({
					toolCallId: "edit-1",
					toolName: "edit",
					action: "write",
					paths: ["src/config.ts"],
				}),
			],
		});

		const files = buildFileAccessReport([run], options);
		expect(files.read["credentials.json"]).toEqual(["run-audit"]);
		expect(files.files["src/config.ts"]).toEqual(["run-audit"]);
		expect(files.write["src/config.ts"]).toEqual(["run-audit"]);
		expect(files.read["src/config.ts"]).toBeUndefined();

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.exposures).toContainEqual(
			expect.objectContaining({
				file: "credentials.json",
				runId: "run-audit",
				severity: "high",
				source: "audit",
				action: "search",
			}),
		);
	});

	it("flags a sensitive bash command reference directly from ground-truth audit entries", () => {
		const run = makeRun({ id: "run-audit" });
		const options = seam({
			"run-audit": [
				entry({
					toolCallId: "bash-1",
					toolName: "bash",
					action: "exec",
					paths: undefined,
					command: "cat config/prod/.env",
				}),
			],
		});

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.source).toBe("audit");
		expect(secrets.exposures).toContainEqual(
			expect.objectContaining({
				file: "config/prod/.env",
				runId: "run-audit",
				severity: "high",
				source: "audit",
				action: "exec",
			}),
		);
	});

	it("falls back to historical heuristics tagged source heuristic for runs without an audit file", () => {
		const run = makeRun({
			id: "run-historical",
			task: "Apply config tweak",
			outputSummary: "Applied the config tweak.",
			fullOutput: [
				"diff --git a/config/prod/.env b/config/prod/.env",
				"--- a/config/prod/.env",
				"+++ b/config/prod/.env",
				"@@ -1 +1,2 @@",
				"+NEW_KEY=def",
			].join("\n"),
		});
		const options: ComplianceReportOptions = { getAuditEntries: () => undefined };

		const files = buildFileAccessReport([run], options);
		expect(files.source).toBe("heuristic");
		expect(files.files["config/prod/.env"]).toEqual(["run-historical"]);
		expect(files.read["config/prod/.env"]).toBeUndefined();

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.source).toBe("heuristic");
		expect(secrets.exposures).toEqual([
			expect.objectContaining({
				file: "config/prod/.env",
				runId: "run-historical",
				severity: "high",
				source: "heuristic",
			}),
		]);
	});

	it("default reader resolves the per-run audit file through the scratch root (honoring __setScratchRoot)", () => {
		const runId = "run-disk-audit";
		const session = createAuditSession(runId);
		session.onToolExecutionStart({ toolCallId: "call-1", toolName: "read", args: { path: ".env" } });
		session.onToolExecutionEnd({ toolCallId: "call-1", toolName: "read", result: { details: {} }, isError: false });

		const run = makeRun({ id: runId, task: "Check config", outputSummary: "Done", fullOutput: "" });
		const files = buildFileAccessReport([run]);
		expect(files.source).toBe("audit");
		expect(files.files[".env"]).toEqual([runId]);
		expect(files.read[".env"]).toEqual([runId]);

		const secrets = buildSecretsExposureReport([run]);
		expect(secrets.source).toBe("audit");
		expect(secrets.exposures).toEqual([
			expect.objectContaining({ file: ".env", runId, source: "audit", action: "read" }),
		]);

		const historical = buildFileAccessReport([makeRun({ id: "run-no-audit", outputSummary: "Modified: src/a.ts" })]);
		expect(historical.source).toBe("heuristic");
		expect(historical.files["src/a.ts"]).toEqual(["run-no-audit"]);
	});
});
