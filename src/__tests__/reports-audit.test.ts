/**
 * Issue #738 — audit-first compliance reports with historical heuristic fallback.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import {
	buildFileAccessReport,
	buildSecretsExposureReport,
	generateComplianceSummary,
	type ComplianceReportOptions,
} from "../reports";
import { createAuditSession, type AuditToolEntry } from "../audit-log";
import { AUDIT_DIR, ensureAuditDir } from "../scratch-root";
import { SessionState } from "../state";
import { showFileAccessReport, showFullComplianceSummary, showSecretsExposureReport } from "../tui";
import { CUSTOM_ENTRY_TYPES, type SubagentRun } from "../types";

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

const GIT_DIFF_ENV = [
	"diff --git a/config/prod/.env b/config/prod/.env",
	"--- a/config/prod/.env",
	"+++ b/config/prod/.env",
	"@@ -1 +1,2 @@",
	"+NEW_KEY=def",
].join("\n");

async function captureReportLines(
	runs: SubagentRun[],
	open: (ctx: ExtensionContext, state: SessionState) => Promise<void>,
): Promise<string> {
	let rendered: string[] = [];
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	const ctx = {
		ui: {
			theme,
			notify: () => {},
			custom: (factory: (...args: unknown[]) => { render: (width: number) => string[] }) => {
				const component = factory({ requestRender: () => {} }, theme, {}, () => {});
				rendered = component.render(120);
				return Promise.resolve(undefined);
			},
		},
		sessionManager: {
			getEntries: () => runs.map((run) => ({ type: "custom", customType: CUSTOM_ENTRY_TYPES.run, data: run })),
		},
		cwd: "/tmp/project",
	} as unknown as ExtensionContext;
	await open(ctx, new SessionState());
	return rendered.join("\n");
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
		expect(files.hasHeuristic).toBe(false);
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

	it("does not let a substring touched path suppress a ground-truth bash target", () => {
		const run = makeRun({ id: "run-substring" });
		const options = seam({
			"run-substring": [
				entry({ toolCallId: "read-1", paths: ["test/fixtures/.env.example"] }),
				entry({ toolCallId: "bash-1", toolName: "bash", action: "exec", paths: undefined, command: "cat .env" }),
			],
		});

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.exposures).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ file: "test/fixtures/.env.example", action: "read", source: "audit" }),
				expect.objectContaining({ file: ".env", action: "exec", source: "audit" }),
			]),
		);
		expect(secrets.exposures.filter((e) => e.file === ".env")).toHaveLength(1);
	});

	it("dedupes a bash target against an exactly matching touched path case-insensitively", () => {
		const run = makeRun({ id: "run-exact-dedupe" });
		const options = seam({
			"run-exact-dedupe": [
				entry({ toolCallId: "read-1", paths: [".ENV"] }),
				entry({ toolCallId: "bash-1", toolName: "bash", action: "exec", paths: undefined, command: "cat .env" }),
			],
		});

		const secrets = buildSecretsExposureReport([run], options);
		const envExposures = secrets.exposures.filter((e) => e.file.toLowerCase() === ".env");
		expect(envExposures).toHaveLength(1);
		expect(envExposures[0]).toMatchObject({ file: ".ENV", action: "read", source: "audit" });
	});

	it("scans bash commands case-insensitively and reports every sensitive target in one command", () => {
		const run = makeRun({ id: "run-bash-multi" });
		const options = seam({
			"run-bash-multi": [
				entry({
					toolCallId: "bash-1",
					toolName: "bash",
					action: "exec",
					paths: undefined,
					command: "cat CREDENTIALS.JSON .ENV",
				}),
				entry({
					toolCallId: "bash-2",
					toolName: "bash",
					action: "exec",
					paths: undefined,
					command: "cp app.key backup.key",
				}),
				entry({
					toolCallId: "bash-3",
					toolName: "bash",
					action: "exec",
					paths: undefined,
					command: "cat .env .env.prod",
				}),
			],
		});

		const secrets = buildSecretsExposureReport([run], options);
		expect(secrets.exposures.map((e) => e.file).sort()).toEqual(
			["CREDENTIALS.JSON", ".ENV", ".env", ".env.prod", "app.key", "backup.key"].sort(),
		);
		expect(secrets.exposures.every((e) => e.source === "audit" && e.action === "exec")).toBe(true);
	});

	it("falls back to heuristics when the audit file exists but is empty or all-corrupt", () => {
		expect(ensureAuditDir(env.scratchRoot).ok).toBe(true);
		const dir = join(env.scratchRoot, AUDIT_DIR);
		writeFileSync(join(dir, "run-empty-file.jsonl"), "");
		writeFileSync(join(dir, "run-corrupt-file.jsonl"), "not json\n{\"partial\":\n");
		const emptyRun = makeRun({ id: "run-empty-file", task: "Apply config tweak", fullOutput: GIT_DIFF_ENV });
		const corruptRun = makeRun({ id: "run-corrupt-file", task: "Apply config tweak", fullOutput: GIT_DIFF_ENV });

		const files = buildFileAccessReport([emptyRun, corruptRun]);
		expect(files.source).toBe("heuristic");
		expect(files.files["config/prod/.env"]).toEqual(expect.arrayContaining(["run-empty-file", "run-corrupt-file"]));

		const secrets = buildSecretsExposureReport([emptyRun, corruptRun]);
		expect(secrets.source).toBe("heuristic");
		expect(
			secrets.exposures
				.filter((e) => e.file === "config/prod/.env")
				.map((e) => e.runId)
				.sort(),
		).toEqual(["run-corrupt-file", "run-empty-file"]);
		expect(secrets.exposures.every((e) => e.source === "heuristic")).toBe(true);

		const injectedEmpty = buildFileAccessReport([emptyRun], { getAuditEntries: () => [] });
		expect(injectedEmpty.source).toBe("heuristic");
		expect(injectedEmpty.files["config/prod/.env"]).toEqual(["run-empty-file"]);
	});

	it("keeps source 'audit' for mixed sessions while surfacing hasHeuristic", () => {
		const audited = makeRun({ id: "run-mixed-audit", task: "Check config", fullOutput: "", outputSummary: "Done" });
		const historical = makeRun({ id: "run-mixed-historical", task: "Tweak config", outputSummary: "Applied", fullOutput: GIT_DIFF_ENV });
		const options = seam({ "run-mixed-audit": [entry({ runId: "run-mixed-audit" })] });

		const files = buildFileAccessReport([audited, historical], options);
		expect(files.source).toBe("audit");
		expect(files.hasHeuristic).toBe(true);
		expect(files.files[".env"]).toEqual(["run-mixed-audit"]);
		expect(files.files["config/prod/.env"]).toEqual(["run-mixed-historical"]);

		const secrets = buildSecretsExposureReport([audited, historical], options);
		expect(secrets.source).toBe("audit");
		expect(secrets.hasHeuristic).toBe(true);
		expect(secrets.exposures).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ file: ".env", source: "audit" }),
				expect.objectContaining({ file: "config/prod/.env", source: "heuristic" }),
			]),
		);

		const summary = generateComplianceSummary([audited, historical], options);
		expect(summary.source).toBe("audit");
		expect(summary.hasHeuristic).toBe(true);
	});

	it("labels mixed audit + heuristic reports in the TUI header without changing source contract", async () => {
		const auditRunId = "run-tui-mixed-audit";
		const session = createAuditSession(auditRunId);
		session.onToolExecutionStart({ toolCallId: "read-1", toolName: "read", args: { path: ".env" } });
		session.onToolExecutionEnd({ toolCallId: "read-1", toolName: "read", result: { details: {} }, isError: false });
		const runs = [
			makeRun({ id: auditRunId, task: "Check config", fullOutput: "", outputSummary: "Done" }),
			makeRun({
				id: "run-tui-mixed-historical",
				task: "Tweak config",
				outputSummary: "Modified: credentials.json",
				fullOutput: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n",
			}),
		];

		for (const open of [showFileAccessReport, showSecretsExposureReport, showFullComplianceSummary]) {
			const rendered = await captureReportLines(runs, open);
			expect(rendered).toContain("audit log (ground truth) + heuristic (mixed)");
		}
		expect(buildFileAccessReport(runs).source).toBe("audit");
	});
});
