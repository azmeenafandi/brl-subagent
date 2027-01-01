// Purpose: Compliance reporting: file-access records and secrets-exposure detection.
/**
 * brl-subagent — Compliance Reports (E5)
 *
 * Generates compliance reports showing which subagents touched which files
 * and what secrets may have been accessed.
 */

import type {
	SubagentRun,
	FileAccessReport,
	SecretsExposureEntry,
	SecretsExposureReport,
	ComplianceSummary,
	ComplianceSource,
} from "./types";
import { computeSLAMetrics } from "./metrics";
import { readAuditLogForRun, type AuditToolEntry } from "./audit-log";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Sensitive file patterns that should be flagged in compliance reports */
const SENSITIVE_FILE_PATTERNS = [
	/\.env\b/,
	/\.env\./,
	/credentials\.json/,
	/auth\.json/,
	/\.pem\b/,
	/\.key\b/,
	/id_rsa/,
	/\.secrets\b/,
	/secrets\.yml/,
	/config\/credentials/,
	/private\//,
];

/** Sensitive keywords in task descriptions that should be flagged */
const SENSITIVE_TASK_KEYWORDS = [
	"password",
	"secret",
	"token",
	"api key",
	"credential",
];

/** Severity mapping for sensitive file patterns */
const FILE_SEVERITY_MAP: Record<string, "high" | "medium" | "low"> = {
	".env": "high",
	".env.*": "high",
	"credentials.json": "high",
	"auth.json": "high",
	".pem": "high",
	".key": "high",
	"id_rsa*": "high",
	".secrets": "high",
	"secrets.yml": "high",
	"config/credentials": "high",
	"private/": "medium",
};

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Extract file paths from a git diff string.
 * Parses diff headers to find file paths.
 */
function extractFilesFromGitDiff(gitDiff: string): string[] {
	const files: string[] = [];
	const lines = gitDiff.split("\n");

	for (const line of lines) {
		// Match diff --git a/path b/path
		const diffMatch = line.match(/^diff --git a\/(.+?) b\//);
		if (diffMatch) {
			files.push(diffMatch[1]);
			continue;
		}

		// Match --- a/path or +++ b/path
		const fileMatch = line.match(/^(?:---|\+\+\+) [ab]\/(.+?)$/);
		if (fileMatch) {
			files.push(fileMatch[1]);
		}
	}

	// Deduplicate
	return [...new Set(files)];
}

/**
 * Extract file paths from output summary using heuristics.
 * Looks for patterns like "src/..." or "Modified: file1.ts".
 */
function extractFilesFromOutputSummary(outputSummary: string): string[] {
	const files: string[] = [];

	// Pattern 1: "Modified: filename" or "Created: filename" or "Deleted: filename"
	const actionPatterns = outputSummary.match(/(?:Modified|Created|Deleted|Changed|Updated):\s*([^\n,]+)/gi);
	if (actionPatterns) {
		for (const pattern of actionPatterns) {
			const fileMatch = pattern.match(/(?:Modified|Created|Deleted|Changed|Updated):\s*(.+)/i);
			if (fileMatch) {
				files.push(fileMatch[1].trim());
			}
		}
	}

	// Pattern 2: File paths with common extensions
	const pathPattern = /(?:src|lib|test|tests|spec|specs|config|docs|examples|scripts|utils|helpers|components|services|models|views|controllers|routes|types)\/[\w\-\/]+\.(?:ts|js|tsx|jsx|json|md|yml|yaml)/g;
	const pathMatches = outputSummary.match(pathPattern);
	if (pathMatches) {
		files.push(...pathMatches);
	}

	// Pattern 3: Files ending with common extensions
	const filePattern = /(?:^|\s)([\w\-\/]+\.(?:ts|js|tsx|jsx|json|md|yml|yaml))(?:\s|$)/g;
	let match;
	while ((match = filePattern.exec(outputSummary)) !== null) {
		if (match[1] && !files.includes(match[1])) {
			files.push(match[1]);
		}
	}

	// Deduplicate
	return [...new Set(files)];
}

/**
 * Check if a file path matches any sensitive file pattern.
 *
 * This is the PATH-based detector for the secrets exposure report: it answers
 * "did this run touch a sensitive FILE?" rather than "did the output text
 * happen to mention one?". It was previously unreachable dead code; keep it in
 * sync with SENSITIVE_FILE_PATTERNS / FILE_SEVERITY_MAP above.
 */
function isSensitiveFile(filePath: string): { match: boolean; pattern?: string; severity?: "high" | "medium" | "low" } {
	const normalizedPath = filePath.toLowerCase();

	for (const pattern of SENSITIVE_FILE_PATTERNS) {
		if (pattern.test(normalizedPath)) {
			// Find the severity
			const patternStr = pattern.toString();
			for (const [key, severity] of Object.entries(FILE_SEVERITY_MAP)) {
				if (patternStr.includes(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))) {
					return { match: true, pattern: key, severity };
				}
			}
			// Default to high if no specific severity found
			return { match: true, pattern: patternStr, severity: "high" };
		}
	}

	return { match: false };
}

/**
 * Check if a task description contains sensitive keywords.
 */
function hasSensitiveTaskKeywords(task: string): { match: boolean; keyword?: string } {
	const lowerTask = task.toLowerCase();

	for (const keyword of SENSITIVE_TASK_KEYWORDS) {
		if (lowerTask.includes(keyword)) {
			return { match: true, keyword };
		}
	}

	return { match: false };
}

// ---------------------------------------------------------------------------
// Ground-truth audit resolution (issue #738)
// ---------------------------------------------------------------------------

/** Injectable audit reader seam for deterministic tests; defaults to the per-run JSONL log. */
export interface ComplianceReportOptions {
	getAuditEntries?: (runId: string) => readonly AuditToolEntry[] | undefined;
}

interface AuditRunFacts {
	/** Path → actions observed for it (read/write/search/other). */
	files: Map<string, Set<"read" | "write" | "search" | "exec" | "other">>;
	/** Bash command strings (bounded at write time). */
	commands: string[];
}

function collectAuditFacts(entries: readonly AuditToolEntry[]): AuditRunFacts {
	const files = new Map<string, Set<"read" | "write" | "search" | "exec" | "other">>();
	const commands: string[] = [];
	for (const entry of entries) {
		for (const path of entry.paths ?? []) {
			let actions = files.get(path);
			if (!actions) {
				actions = new Set();
				files.set(path, actions);
			}
			actions.add(entry.action);
		}
		if (entry.action === "exec" && entry.command) commands.push(entry.command);
	}
	return { files, commands };
}

function addRunId(map: Record<string, string[]>, file: string, runId: string): void {
	if (!map[file]) map[file] = [];
	if (!map[file].includes(runId)) map[file].push(runId);
}

function primaryAuditAction(actions: Set<string>): "read" | "write" | "search" | "exec" | "other" {
	if (actions.has("write")) return "write";
	if (actions.has("read")) return "read";
	if (actions.has("search")) return "search";
	if (actions.has("exec")) return "exec";
	return "other";
}

/** Resolve an audit lookup to non-empty entries, or `undefined` so reports fall back to heuristics. */
function resolveAuditEntries(
	getAudit: (runId: string) => readonly AuditToolEntry[] | undefined,
	runId: string,
): readonly AuditToolEntry[] | undefined {
	const entries = getAudit(runId);
	return entries !== undefined && entries.length > 0 ? entries : undefined;
}

/** Expand every match of a case-insensitive global regex clone to the shell token around it. */
function commandTargets(command: string, pattern: RegExp): string[] {
	const targets: string[] = [];
	const global = new RegExp(pattern.source, "gi");
	let match: RegExpExecArray | null;
	while ((match = global.exec(command)) !== null) {
		if (match[0].length === 0) {
			global.lastIndex += 1;
			continue;
		}
		let start = match.index;
		let end = match.index + match[0].length;
		while (start > 0 && !/\s|[|&;<>()"'`]/.test(command[start - 1])) start -= 1;
		while (end < command.length && !/\s|[|&;<>()"'`]/.test(command[end])) end += 1;
		let token = command.slice(start, end).replace(/^["'`]+|["'`]+$/g, "");
		if (token.startsWith("-")) {
			const eq = token.indexOf("=");
			if (eq > 0) token = token.slice(eq + 1);
		}
		const target = token.length > 0 && token.length <= 512 ? token : match[0];
		if (!targets.includes(target)) targets.push(target);
	}
	return targets;
}

// ---------------------------------------------------------------------------
// Report generators
// ---------------------------------------------------------------------------

/**
 * Generates a report mapping files to subagent runs that touched them.
 *
 * Parses gitDiff from each run's result (if available) to extract file paths.
 * If gitDiff is not available, uses outputSummary to heuristically find file paths.
 *
 * @param runs - Array of SubagentRun records
 * @returns FileAccessReport mapping file path to array of run IDs that touched it
 */
export function buildFileAccessReport(
	runs: SubagentRun[],
	options: ComplianceReportOptions = {},
): FileAccessReport {
	const files: Record<string, string[]> = {};
	const read: Record<string, string[]> = {};
	const write: Record<string, string[]> = {};
	const getAudit = options.getAuditEntries ?? ((runId: string) => readAuditLogForRun(runId));
	let sawAudit = false;
	let hasHeuristic = false;

	for (const run of runs) {
		const entries = resolveAuditEntries(getAudit, run.id);
		if (entries !== undefined) {
			sawAudit = true;
			const facts = collectAuditFacts(entries);
			for (const [file, actions] of facts.files) {
				addRunId(files, file, run.id);
				if (actions.has("read") || actions.has("search") || actions.has("other") || actions.has("exec")) {
					addRunId(read, file, run.id);
				}
				if (actions.has("write")) addRunId(write, file, run.id);
			}
			continue;
		}

		// Historical fallback: no audit file for this run.
		hasHeuristic = true;
		const runFiles: string[] = [];
		if (run.fullOutput) {
			if (run.fullOutput.includes("diff --git")) {
				runFiles.push(...extractFilesFromGitDiff(run.fullOutput));
			}
		}
		if (runFiles.length === 0 && run.outputSummary) {
			runFiles.push(...extractFilesFromOutputSummary(run.outputSummary));
		}
		for (const file of runFiles) addRunId(files, file, run.id);
	}

	const source: ComplianceSource = sawAudit ? "audit" : "heuristic";
	return { files, source, hasHeuristic, read, write };
}

/**
 * Checks if any subagent runs accessed sensitive files.
 *
 * Checks run task descriptions for suspicious patterns and run outputs
 * for sensitive file access.
 *
 * @param runs - Array of SubagentRun records
 * @returns SecretsExposureReport with any findings
 */
export function buildSecretsExposureReport(
	runs: SubagentRun[],
	options: ComplianceReportOptions = {},
): SecretsExposureReport {
	const exposures: SecretsExposureEntry[] = [];
	// Dedupe key set: one exposure per (file, runId) regardless of the source.
	const seen = new Set<string>();
	const getAudit = options.getAuditEntries ?? ((runId: string) => readAuditLogForRun(runId));
	let sawAudit = false;
	let hasHeuristic = false;

	const pushExposure = (
		file: string,
		run: SubagentRun,
		severity: "high" | "medium" | "low",
		source: ComplianceSource,
		action?: SecretsExposureEntry["action"],
		extras?: {
			dedupeSuffix?: string;
			policyDecision?: "allow" | "deny";
			dlpAction?: "none" | "audit" | "redact" | "block";
			dlpMatches?: string[];
		},
	): void => {
		const key = `${file}\x00${run.id}\x00${extras?.dedupeSuffix ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		exposures.push({
			file,
			runId: run.id,
			runLabel: run.label,
			severity,
			source,
			...(action ? { action } : {}),
			...(extras?.policyDecision ? { policyDecision: extras.policyDecision } : {}),
			...(extras?.dlpAction ? { dlpAction: extras.dlpAction } : {}),
			...(extras?.dlpMatches && extras.dlpMatches.length > 0
				? { dlpMatches: extras.dlpMatches }
				: {}),
		});
	};

	for (const run of runs) {
		// Check task description for sensitive keywords (always heuristic: task text is not tool ground truth).
		const taskCheck = hasSensitiveTaskKeywords(run.task);
		if (taskCheck.match && taskCheck.keyword) {
			hasHeuristic = true;
			pushExposure(`task:${taskCheck.keyword}`, run, "medium", "heuristic");
		}

		const entries = resolveAuditEntries(getAudit, run.id);
		if (entries !== undefined) {
			sawAudit = true;
			const facts = collectAuditFacts(entries);
			const touched = [...facts.files.keys()];

			// Ground-truth sensitive PATH access (read, grep, write, ls, …).
			for (const [file, actions] of facts.files) {
				const check = isSensitiveFile(file);
				if (!check.match) continue;
				pushExposure(file, run, check.severity ?? "high", "audit", primaryAuditAction(actions));
			}

			// Ground-truth sensitive BASH command references (case-insensitive, all matches).
			for (const command of facts.commands) {
				for (const pattern of SENSITIVE_FILE_PATTERNS) {
					for (const target of commandTargets(command, pattern)) {
						if (touched.some((p) => p.toLowerCase() === target.toLowerCase())) continue;
						const check = isSensitiveFile(target);
						pushExposure(target, run, check.severity ?? "high", "audit", "exec");
					}
				}
			}

			// Issue #739: blocked tool_call path denials and inline DLP hits.
			for (const entry of entries) {
				const label = entry.paths?.[0] ?? `tool:${entry.toolName}`;
				if (entry.policyDecision === "deny") {
					pushExposure(label, run, "high", "audit", entry.action, {
						dedupeSuffix: "policy:deny",
						policyDecision: "deny",
					});
				}
				if (entry.dlpAction && entry.dlpAction !== "none") {
					const reason = entry.dlpMatches?.join(",") ?? "";
					pushExposure(label, run, entry.dlpAction === "audit" ? "medium" : "high", "audit", entry.action, {
						dedupeSuffix: `dlp:${entry.dlpAction}:${reason}`,
						dlpAction: entry.dlpAction,
						...(entry.dlpMatches && entry.dlpMatches.length > 0
							? { dlpMatches: [...entry.dlpMatches] }
							: {}),
					});
				}
			}
			continue;
		}

		// Historical fallback: no audit file for this run.
		hasHeuristic = true;
		const touched: string[] = [];
		if (run.fullOutput && run.fullOutput.includes("diff --git")) {
			touched.push(...extractFilesFromGitDiff(run.fullOutput));
		}
		if (touched.length === 0 && run.outputSummary) {
			touched.push(...extractFilesFromOutputSummary(run.outputSummary));
		}

		const outputToCheck = [run.outputSummary, run.fullOutput].filter(Boolean).join("\n");
		if (outputToCheck) {
			for (const pattern of SENSITIVE_FILE_PATTERNS) {
				const patternStr = pattern.toString();
				if (pattern.test(outputToCheck)) {
					let severity: "high" | "medium" | "low" = "medium";
					for (const [key, sev] of Object.entries(FILE_SEVERITY_MAP)) {
						if (patternStr.includes(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))) {
							severity = sev;
							break;
						}
					}
					const matched = outputToCheck.match(pattern)?.[0] ?? patternStr;
					if (touched.some((p) => p.toLowerCase().includes(matched.toLowerCase()))) continue;
					pushExposure(matched, run, severity, "heuristic");
				}
			}
		}

		for (const file of touched) {
			const check = isSensitiveFile(file);
			if (!check.match) continue;
			pushExposure(file, run, check.severity ?? "high", "heuristic");
		}
	}

	const source: ComplianceSource = sawAudit ? "audit" : "heuristic";
	return { exposures, source, hasHeuristic };
}

/**
 * Combines metrics, file access, and secrets exposure into a single summary.
 *
 * @param runs - Array of SubagentRun records
 * @returns ComplianceSummary with aggregated data
 */
export function generateComplianceSummary(
	runs: SubagentRun[],
	options: ComplianceReportOptions = {},
): ComplianceSummary {
	if (runs.length === 0) {
		return {
			totalRuns: 0,
			dateRange: {
				earliest: "",
				latest: "",
			},
			metrics: computeSLAMetrics([]),
			filesAccessed: 0,
			sensitiveFilesTouched: 0,
			highSeverityFindings: 0,
			source: "heuristic",
			hasHeuristic: false,
		};
	}

	// Calculate date range
	const dates = runs
		.map((r) => new Date(r.startedAt).getTime())
		.filter((d) => !isNaN(d));

	const earliest = dates.length > 0 ? new Date(Math.min(...dates)).toISOString() : "";
	const latest = dates.length > 0 ? new Date(Math.max(...dates)).toISOString() : "";

	// Compute SLA metrics
	const metrics = computeSLAMetrics(runs);

	// Get file access report
	const fileReport = buildFileAccessReport(runs, options);
	const filesAccessed = Object.keys(fileReport.files).length;

	// Get secrets exposure report
	const secretsReport = buildSecretsExposureReport(runs, options);
	const sensitiveFilesTouched = secretsReport.exposures.length;
	const highSeverityFindings = secretsReport.exposures.filter(
		(e) => e.severity === "high"
	).length;

	return {
		totalRuns: runs.length,
		dateRange: {
			earliest,
			latest,
		},
		metrics,
		filesAccessed,
		sensitiveFilesTouched,
		highSeverityFindings,
		source: fileReport.source === "audit" || secretsReport.source === "audit" ? "audit" : "heuristic",
		hasHeuristic: Boolean(fileReport.hasHeuristic || secretsReport.hasHeuristic),
	};
}
