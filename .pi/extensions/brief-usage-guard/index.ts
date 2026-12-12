/**
 * brief-usage-guard — pre-dispatch check for `node scripts/<tool>.mjs …` invocations (issue #653).
 *
 * INTERNAL dev-process tooling for the brl-subagent repo. Lives in `.pi/extensions/`
 * (tracked, pi project-local auto-discovery) and is NOT part of the shipped npm package.
 *
 * Why: row 246 happened in a live `dispatch: review` prompt that passed `--label` to
 * `scripts/review-record.mjs`. Intercepting `delegate_task` on `tool_call` validates every
 * `node scripts/<tool>.mjs …` command in the task text (including template params and batch
 * units) against each tool's exported `CLI_SPEC` before any subagent spawns.
 *
 * Boundaries:
 *  - Short-circuits immediately when no extracted prompt contains `node scripts/`.
 *  - Inert in foreign repositories that carry no `scripts/check-brief-usage.mjs`.
 *  - Fail-closed inside this repository: unknown tools, missing `CLI_SPEC`, or checker
 *    load failures block the dispatch rather than passing silently.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CHECKER_REL = join("scripts", "check-brief-usage.mjs");
const QUICK_NEEDLE = "node scripts/";

export interface DelegateTaskSlice {
	label: string;
	text: string;
	cwd?: string;
}

interface CheckerViolation {
	file: string;
	line: number;
	tool: string;
	command: string;
	reasons: string[];
	usage: string;
}

interface CheckerCannotCheck {
	file: string;
	line: number;
	tool: string;
	command: string;
	code: string;
	message: string;
}

interface CheckerTextResult {
	checked: number;
	violations: CheckerViolation[];
	cannotCheck: CheckerCannotCheck[];
}

interface CheckerModule {
	checkText: (
		text: string,
		options?: { label?: string; root?: string },
	) => Promise<CheckerTextResult>;
}

/** Walk up from `startDir` looking for a repository root that contains `scripts/check-brief-usage.mjs`. */
export function findCheckerRoot(startDir: string | undefined): string | null {
	if (!startDir || startDir.trim() === "") return null;
	let current = resolve(startDir);
	while (true) {
		if (existsSync(join(current, CHECKER_REL))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/** This extension's own repository root (resolved from `import.meta.url`). */
function extensionRepoRoot(): string | null {
	try {
		return findCheckerRoot(dirname(fileURLToPath(import.meta.url)));
	} catch {
		return null;
	}
}

/**
 * Extract every prompt text slice carried by a `delegate_task` input:
 * single `task`, template `params` strings, `tasks[]`, `chain[]`, and `graph` nodes.
 */
export function extractDelegateTasks(input: unknown): DelegateTaskSlice[] {
	if (!input || typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	const topCwd = typeof record.cwd === "string" && record.cwd.trim() !== "" ? record.cwd : undefined;
	const slices: DelegateTaskSlice[] = [];

	if (typeof record.task === "string" && record.task.trim() !== "") {
		slices.push({ label: "delegate_task.task", text: record.task, cwd: topCwd });
	}

	if (record.params && typeof record.params === "object" && !Array.isArray(record.params)) {
		for (const [key, value] of Object.entries(record.params as Record<string, unknown>)) {
			if (typeof value === "string" && value.trim() !== "") {
				slices.push({ label: `delegate_task.params.${key}`, text: value, cwd: topCwd });
			}
		}
	}

	const collectArray = (arr: unknown, prefix: string) => {
		if (!Array.isArray(arr)) return;
		arr.forEach((item, index) => {
			if (typeof item === "string" && item.trim() !== "") {
				slices.push({ label: `${prefix}[${index}]`, text: item, cwd: topCwd });
				return;
			}
			if (item && typeof item === "object") {
				const entry = item as Record<string, unknown>;
				const itemCwd =
					typeof entry.cwd === "string" && entry.cwd.trim() !== "" ? entry.cwd : topCwd;
				if (typeof entry.task === "string" && entry.task.trim() !== "") {
					slices.push({ label: `${prefix}[${index}].task`, text: entry.task, cwd: itemCwd });
				}
				if (entry.params && typeof entry.params === "object" && !Array.isArray(entry.params)) {
					for (const [key, value] of Object.entries(entry.params as Record<string, unknown>)) {
						if (typeof value === "string" && value.trim() !== "") {
							slices.push({
								label: `${prefix}[${index}].params.${key}`,
								text: value,
								cwd: itemCwd,
							});
						}
					}
				}
			}
		});
	};

	collectArray(record.tasks, "delegate_task.tasks");
	collectArray(record.chain, "delegate_task.chain");
	if (Array.isArray(record.graph)) {
		collectArray(record.graph, "delegate_task.graph");
	} else if (record.graph && typeof record.graph === "object") {
		const graphObj = record.graph as Record<string, unknown>;
		collectArray(graphObj.nodes, "delegate_task.graph.nodes");
	}

	return slices;
}

/** Format a refusal reason naming each problem and quoting the tool's own usage. */
function formatBlockReason(
	violations: readonly CheckerViolation[],
	cannotCheck: readonly CheckerCannotCheck[],
): string {
	const lines: string[] = [
		"[brief-usage-guard] Refused dispatch: invalid or unverifiable `node scripts/<tool>.mjs` invocation in task prompt.",
	];
	for (const err of cannotCheck) {
		lines.push(`- cannot check (${err.code}) at ${err.file}:${err.line}: ${err.message}`);
	}
	for (const v of violations) {
		lines.push(`- ${v.file}:${v.line}: ${v.tool} — ${v.reasons.join("; ")}`);
		lines.push(`  command: ${v.command}`);
		for (const uLine of v.usage.split("\n")) {
			lines.push(`  ${uLine}`);
		}
	}
	lines.push("Fix the script invocation to match the tool's usage above, then re-dispatch.");
	return lines.join("\n");
}

/**
 * Evaluate one `delegate_task` input. Returns `{ block: true, reason }` on violation or
 * fail-closed checker error, or `undefined` when clean or outside this repository.
 */
export async function checkDelegateInput(
	input: unknown,
	sessionCwd: string | undefined,
	options: { fallbackRoot?: string | null; loadChecker?: (root: string) => Promise<CheckerModule> } = {},
): Promise<{ block: true; reason: string } | undefined> {
	const slices = extractDelegateTasks(input).filter((slice) => slice.text.includes(QUICK_NEEDLE));
	if (slices.length === 0) return undefined;

	const fallbackRoot = options.fallbackRoot !== undefined ? options.fallbackRoot : extensionRepoRoot();
	const defaultLoadChecker = async (root: string): Promise<CheckerModule> => {
		const checkerUrl = pathToFileURL(join(root, CHECKER_REL)).href;
		return (await import(checkerUrl)) as CheckerModule;
	};
	const loadChecker = options.loadChecker ?? defaultLoadChecker;

	const violations: CheckerViolation[] = [];
	const cannotCheck: CheckerCannotCheck[] = [];

	for (const slice of slices) {
		const root =
			findCheckerRoot(slice.cwd) ??
			findCheckerRoot(sessionCwd) ??
			(slice.cwd === undefined && sessionCwd === undefined ? fallbackRoot : null);
		// Inert in a foreign project that does not carry `scripts/check-brief-usage.mjs`.
		if (root === null) continue;

		let checker: CheckerModule;
		try {
			checker = await loadChecker(root);
		} catch (error) {
			cannotCheck.push({
				file: slice.label,
				line: 1,
				tool: "check-brief-usage.mjs",
				command: "",
				code: "checker-load-failed",
				message: `cannot load ${join(root, CHECKER_REL)} (${error instanceof Error ? error.message : String(error)})`,
			});
			continue;
		}

		const result = await checker.checkText(slice.text, { label: slice.label, root });
		violations.push(...result.violations);
		cannotCheck.push(...result.cannotCheck);
	}

	if (violations.length === 0 && cannotCheck.length === 0) return undefined;
	return { block: true, reason: formatBlockReason(violations, cannotCheck) };
}

export default function (pi: {
	on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
}) {
	pi.on("tool_call", async (event: unknown, ctx: unknown) => {
		if (!event || typeof event !== "object") return undefined;
		const ev = event as { toolName?: unknown; input?: unknown };
		if (ev.toolName !== "delegate_task") return undefined;
		const context = ctx && typeof ctx === "object" ? (ctx as { cwd?: unknown }) : undefined;
		const sessionCwd =
			typeof context?.cwd === "string" && context.cwd.trim() !== "" ? context.cwd : process.cwd();
		return checkDelegateInput(ev.input, sessionCwd);
	});
}
