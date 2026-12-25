import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const h = vi.hoisted(() => ({
	runSubagent: vi.fn(),
	spawnBackgroundSession: vi.fn(),
	cleanupTempDirs: vi.fn().mockResolvedValue(0),
	getPiInvocation: vi.fn(),
	accumulateUsage: vi.fn(),
	parseSubagentLine: vi.fn(),
	spawnSeq: 0,
}));

vi.mock("../runner", () => ({
	usageGroupsFrom: vi.fn(() => []),
	usageGroupsFromSession: vi.fn(() => []),
	sumUsageGroups: vi.fn(() => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })),
	runSubagent: h.runSubagent,
	cleanupTempDirs: h.cleanupTempDirs,
	getPiInvocation: h.getPiInvocation,
	accumulateUsage: h.accumulateUsage,
	parseSubagentLine: h.parseSubagentLine,
}));

vi.mock("../session-manager", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../session-manager")>();
	return { ...actual, spawnBackgroundSession: h.spawnBackgroundSession };
});

vi.mock("@earendil-works/pi-coding-agent", () => {
	class DynamicBorder {}
	const getMarkdownTheme = () => ({});
	return { DynamicBorder, getMarkdownTheme };
});
vi.mock("@earendil-works/pi-tui", () => {
	class Container {}
	class SelectList {}
	class Spacer {}
	class Text {}
	class Markdown {}
	return { Container, SelectList, Spacer, Text, Markdown };
});

import initExtension from "../index";
import { buildCompletionMessage } from "../notify-completion";
import { createAgentTools } from "../agent-tools";
import { loadCustomPresets } from "../presets";
import { resolveSubagentParams } from "../params";
import { mergeSubTaskParams } from "../unit-params";
import { SessionState } from "../state";
import type { SubagentResult, SubagentRun } from "../types";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import { __setStorageDir } from "../session-manager";

const env = createTempEnv("brl-oc-wiring");
const MODEL = { provider: "test", id: "test-model" };
const SCHEMA = {
	type: "object",
	properties: { verdict: { type: "string" }, score: { type: "integer" } },
	required: ["verdict", "score"],
	additionalProperties: false,
} as const;
const ALT_SCHEMA = {
	type: "object",
	properties: { alt: { type: "boolean" } },
	required: ["alt"],
	additionalProperties: false,
} as const;

interface ToolEntry {
	name: string;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;
}

let tool: ToolEntry;
const registered = new Map<string, ToolEntry>();

function setupExtension(): void {
	registered.clear();
	const mockPi = {
		registerTool: (t: ToolEntry) => registered.set(t.name, t),
		registerCommand: () => {},
		registerShortcut: () => {},
		on: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		ctx: { getState: () => undefined, setState: () => {} },
	};
	initExtension(mockPi as never);
	tool = registered.get("delegate_task")!;
}

function makeCtx() {
	return {
		cwd: env.testCwd,
		model: MODEL,
		modelRegistry: {
			find: (p: string, id: string) => (p === "test" && (id === "test-model" || id === "step") ? { provider: p, id } : undefined),
			hasConfiguredAuth: () => true,
		},
		getSystemPrompt: () => "You are helpful.",
		ui: { notify: () => {}, setStatus: () => {}, theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t } },
		sessionManager: { getEntries: () => [] as unknown[], appendCustomEntry: () => {} },
		hasUI: false,
	};
}

function makeResult(overrides: Partial<SubagentResult> = {}): SubagentResult {
	return {
		messages: [{ role: "assistant", content: [{ type: "text", text: "done" }], model: "test/test-model", stopReason: "stop" }],
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001, contextTokens: 0, turns: 1 },
		exitCode: 0,
		stderr: "",
		model: "test/test-model",
		stopReason: "stop",
		errorCategory: "unknown",
		...overrides,
	};
}

let seq = 0;
function fakeSpawnAgent(p: Record<string, unknown>) {
	seq += 1;
	return {
		id: `bg-oc-${seq}`,
		sessionId: `sess-${seq}`,
		type: "general-purpose",
		description: String(p.description ?? ""),
		status: "running",
		startedAt: 1700000000000 + seq,
		task: String(p.task ?? ""),
		model: `${MODEL.provider}/${MODEL.id}`,
		thinkingLevel: "medium",
	};
}

beforeEach(() => {
	env.setUp();
	__setStorageDir(env.storageDir);
	seq = 0;
	h.getPiInvocation.mockReset();
	h.getPiInvocation.mockReturnValue({ command: "pi", args: [] });
	h.runSubagent.mockReset();
	h.runSubagent.mockImplementation(async (_cwd, _prompt, model: { provider: string; id: string }) => makeResult({ model: `${model.provider}/${model.id}` }));
	h.spawnBackgroundSession.mockReset();
	h.spawnBackgroundSession.mockImplementation(async (_pi: unknown, _ctx: unknown, p: Record<string, unknown>) => fakeSpawnAgent(p));
	setupExtension();
});

afterEach(() => {
	vi.clearAllTimers();
});
afterAll(async () => {
	await env.tearDown();
});

describe("delegate_task foreground + background outputSchema wiring (#705 M1)", () => {
	it("rejects an invalid outputSchema pre-spawn (non-object/boolean schema or remote $ref)", async () => {
		for (const outputSchema of [
			true,
			{ type: "string" },
			{ type: "object", properties: { x: { $ref: "https://example.com/x" } } },
			{ type: "object", properties: { x: { $ref: "#/$defs/missing" } } },
		]) {
			const res = await tool.execute("c", { task: "review", outputSchema }, undefined, undefined, makeCtx());
			expect(res.isError).toBe(true);
			expect(res.content[0].text).toMatch(/Invalid outputSchema/i);
		}
		expect(h.runSubagent).not.toHaveBeenCalled();
		expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
	});

	it("foreground single passes the schema in the prompt and runSubagent contract, snapshots it, and surfaces structuredOutput", async () => {
		h.runSubagent.mockResolvedValueOnce(
			makeResult({ structuredOutput: { verdict: "ship", score: 5 } }),
		);
		const res = await tool.execute("c", { task: "review", outputSchema: SCHEMA, background: false }, undefined, undefined, makeCtx());
		expect(res.isError).toBeFalsy();
		const call = h.runSubagent.mock.calls[0];
		const prompt = call[1] as string;
		expect(prompt).toContain("## Structured Output Contract");
		expect(prompt).toContain("submit_output");
		expect(prompt).toContain('"verdict"');
		expect(call[17]).toEqual({ schema: SCHEMA });
		expect((res.details as SubagentResult).structuredOutput).toEqual({ verdict: "ship", score: 5 });
		expect(res.content[0].text).toContain("Structured output:");
	});

	it("tool-disabled run instructs JSON-only fallback in the prompt", async () => {
		await tool.execute("c", { task: "review", outputSchema: SCHEMA, background: false, tools: [] }, undefined, undefined, makeCtx());
		const prompt = h.runSubagent.mock.calls[0][1] as string;
		expect(prompt).toMatch(/Tools are disabled/);
		expect(prompt).toMatch(/single raw JSON object/i);
	});

	it("surfaces a schema_violation failure result and failed run record", async () => {
		const failed = makeResult({
			exitCode: 0,
			stopReason: "stop",
			errorCategory: "schema_violation",
			errorMessage: "Output does not satisfy outputSchema: /age: is required",
		});
		h.runSubagent.mockResolvedValueOnce(failed);
		const res = await tool.execute("c", { task: "review", outputSchema: SCHEMA, background: false }, undefined, undefined, makeCtx());
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("/age");
		expect((res.details as SubagentResult).structuredOutput).toBeUndefined();
	});

	it("background single spawns with outputSchema + outputFile and contract prompt", async () => {
		const res = await tool.execute(
			"c",
			{ task: "review", background: true, outputSchema: SCHEMA, outputFile: "result.json" },
			undefined,
			undefined,
			makeCtx(),
		);
		expect(res.isError).toBeFalsy();
		const spawn = h.spawnBackgroundSession.mock.calls[0][2] as Record<string, unknown>;
		expect(spawn.outputSchema).toEqual(SCHEMA);
		expect(spawn.outputFile).toBe(path.join(env.testCwd, "result.json"));
		expect(String(spawn.systemPrompt)).toContain("## Structured Output Contract");
		expect((spawn.originalParams as Record<string, unknown>).outputSchema).toEqual(SCHEMA);
	});

	it("background fan-out applies per-task schema precedence and rejects a bad unit schema before spawning", async () => {
		await tool.execute(
			"c",
			{
				background: true,
				outputSchema: SCHEMA,
				tasks: [
					{ task: "one", label: "one" },
					{ task: "two", label: "two", outputSchema: ALT_SCHEMA },
				],
			},
			undefined,
			undefined,
			makeCtx(),
		);
		expect(h.spawnBackgroundSession).toHaveBeenCalledTimes(2);
		const s1 = h.spawnBackgroundSession.mock.calls[0][2] as Record<string, unknown>;
		const s2 = h.spawnBackgroundSession.mock.calls[1][2] as Record<string, unknown>;
		expect(s1.outputSchema).toEqual(SCHEMA);
		expect(s2.outputSchema).toEqual(ALT_SCHEMA);
		expect(String(s2.systemPrompt)).toContain('"alt"');

		h.spawnBackgroundSession.mockClear();
		const bad = await tool.execute(
			"c",
			{
				background: true,
				tasks: [{ task: "one" }, { task: "two", outputSchema: { type: "string" } }],
			},
			undefined,
			undefined,
			makeCtx(),
		);
		expect(bad.isError).toBe(true);
		expect(bad.content[0].text).toMatch(/Invalid outputSchema/);
		expect(h.spawnBackgroundSession).not.toHaveBeenCalled();
	});

	it("retryRunId restores outputSchema from originalParams", async () => {
		h.runSubagent.mockResolvedValueOnce(makeResult({ structuredOutput: { verdict: "ok", score: 1 } }));
		const ctx = makeCtx();
		const run: SubagentRun = {
			id: "retry-oc-1",
			task: "review again",
			status: "failed",
			model: `${MODEL.provider}/${MODEL.id}`,
			thinkingLevel: "medium",
			startedAt: new Date().toISOString(),
			originalParams: { model: "test/test-model", outputSchema: SCHEMA, background: false },
		};
		(ctx.sessionManager as { getEntries: () => unknown[] }).getEntries = () => [
			{ type: "custom", customType: "brl-subagent-run", data: run },
		];
		const res = await tool.execute("c", { retryRunId: "retry-oc-1" }, undefined, undefined, ctx);
		expect(res.isError).toBeFalsy();
		expect(h.runSubagent.mock.calls[0][17]).toEqual({ schema: SCHEMA });
	});
});

describe("batch modes chain / parallel / graph outputSchema (#705 M1)", () => {
	it("chain applies per-step schema precedence, passes contract to runSubagent, and returns structuredOutput", async () => {
		h.runSubagent.mockResolvedValueOnce(makeResult({ structuredOutput: { alt: true } }));
		const res = await tool.execute(
			"c",
			{ outputSchema: SCHEMA, chain: [{ task: "step one", outputSchema: ALT_SCHEMA }] },
			undefined,
			undefined,
			makeCtx(),
		);
		expect(res.isError).toBeFalsy();
		const call = h.runSubagent.mock.calls[0];
		expect(String(call[1])).toContain('"alt"');
		expect(call[17]).toEqual({ schema: ALT_SCHEMA });
		const details = res.details as { results: Array<{ structuredOutput?: unknown }> };
		expect(details.results[0].structuredOutput).toEqual({ alt: true });
	});

	it("parallel passes each task's schema and attaches structuredOutput to SubTaskResult", async () => {
		h.runSubagent
			.mockResolvedValueOnce(makeResult({ structuredOutput: { verdict: "a", score: 1 } }))
			.mockResolvedValueOnce(makeResult({ structuredOutput: { alt: false } }));
		const res = await tool.execute(
			"c",
			{
				outputSchema: SCHEMA,
				tasks: [
					{ task: "task a", label: "a" },
					{ task: "task b", label: "b", outputSchema: ALT_SCHEMA },
				],
			},
			undefined,
			undefined,
			makeCtx(),
		);
		expect(res.isError).toBeFalsy();
		expect(h.runSubagent).toHaveBeenCalledTimes(2);
		const schemas = h.runSubagent.mock.calls.map((c) => (c[17] as { schema?: unknown } | undefined)?.schema);
		expect(schemas).toEqual(expect.arrayContaining([SCHEMA, ALT_SCHEMA]));
		const details = res.details as { results: Array<{ structuredOutput?: unknown }> };
		expect(details.results[0].structuredOutput).toEqual({ verdict: "a", score: 1 });
		expect(details.results[1].structuredOutput).toEqual({ alt: false });
	});

	it("graph passes per-node schema and attaches structuredOutput", async () => {
		h.runSubagent.mockResolvedValueOnce(makeResult({ structuredOutput: { alt: true } }));
		const res = await tool.execute(
			"c",
			{ graph: [{ id: "n1", task: "node one", dependsOn: [], outputSchema: ALT_SCHEMA }] },
			undefined,
			undefined,
			makeCtx(),
		);
		expect(res.isError).toBeFalsy();
		expect(h.runSubagent.mock.calls[0][17]).toEqual({ schema: ALT_SCHEMA });
		const details = res.details as { waves: Array<{ tasks: Array<{ structuredOutput?: unknown }> }> };
		expect(details.waves[0].tasks[0].structuredOutput).toEqual({ alt: true });
	});
});

describe("preset outputSchema / outputSchemaFile loading (#705 M1)", () => {
	const tempDirs: string[] = [];
	function makeDir(): string {
		const dir = fs.mkdtempSync(path.join(env.baseDir, "preset-"));
		tempDirs.push(dir);
		return dir;
	}
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function writePreset(cwd: string, name: string, lines: string[]): void {
		const dir = path.join(cwd, ".pi", "brl-subagent", "presets");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `${name}.md`), ["---", ...lines, "---", "Review."].join("\n"));
	}

	it("loads inline JSON and a contained sibling schema file, and merges with call/per-unit precedence", () => {
		const cwd = makeDir();
		writePreset(cwd, "inline-oc", ["name: inline-oc", `outputSchema: ${JSON.stringify(SCHEMA)}`]);
		const dir = path.join(cwd, ".pi", "brl-subagent", "presets");
		fs.writeFileSync(path.join(dir, "alt.schema.json"), JSON.stringify(ALT_SCHEMA));
		writePreset(cwd, "file-oc", ["name: file-oc", "outputSchemaFile: alt.schema.json"]);

		const loaded = loadCustomPresets(cwd);
		expect(loaded.map((p) => p.name)).toEqual(expect.arrayContaining(["inline-oc", "file-oc"]));
		const inline = loaded.find((p) => p.name === "inline-oc")!;
		const file = loaded.find((p) => p.name === "file-oc")!;
		expect(inline.outputSchema).toEqual(SCHEMA);
		expect(file.outputSchema).toEqual(ALT_SCHEMA);

		const state = new SessionState();
		state.customPresets = loaded;
		const ctx = makeCtx() as never;
		const fromPreset = resolveSubagentParams({ task: "t", preset: "inline-oc" }, state, ctx, { debug(){}, info(){}, warn(){}, error(){} } as never);
		expect(fromPreset.outputSchema).toEqual(SCHEMA);
		const fromCall = resolveSubagentParams({ task: "t", preset: "inline-oc", outputSchema: ALT_SCHEMA }, state, ctx, { debug(){}, info(){}, warn(){}, error(){} } as never);
		expect(fromCall.outputSchema).toEqual(ALT_SCHEMA);
		const merged = mergeSubTaskParams({ ...fromCall, resolvedGitMode: "none", resolvedApprovalMode: "auto" }, {
			task: "t2",
			outputSchema: SCHEMA,
		}, "medium");
		expect(merged.outputSchema).toEqual(SCHEMA);
	});

	it("skips invalid custom preset schemas and rejects schema-file traversal with a warning", () => {
		const cwd = makeDir();
		writePreset(cwd, "bad-inline", ["name: bad-inline", 'outputSchema: {"type":"string"}']);
		writePreset(cwd, "bad-bool", ["name: bad-bool", "outputSchema: true"]);
		const dir = path.join(cwd, ".pi", "brl-subagent", "presets");
		fs.writeFileSync(path.join(dir, "..", "outside.json"), JSON.stringify(SCHEMA));
		writePreset(cwd, "escape", ["name: escape", "outputSchemaFile: ../outside.json"]);
		writePreset(cwd, "both", ["name: both", `outputSchema: ${JSON.stringify(SCHEMA)}`, "outputSchemaFile: alt.json"]);
		const warnings: unknown[] = [];
		const loaded = loadCustomPresets(cwd, {
			debug() {}, info() {}, warn: (m: string, d?: unknown) => warnings.push([m, d]), error() {},
		} as never);
		expect(loaded).toEqual([]);
		expect(warnings.length).toBeGreaterThanOrEqual(4);
	});

	it("accepts a contained dot-dot-prefixed schema file and rejects symlink escapes", () => {
		const cwd = makeDir();
		const dir = path.join(cwd, ".pi", "brl-subagent", "presets");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "..foo.json"), JSON.stringify(SCHEMA));
		writePreset(cwd, "dotfile-oc", ["name: dotfile-oc", "outputSchemaFile: ..foo.json"]);

		const outside = path.join(cwd, "outside.json");
		fs.writeFileSync(outside, JSON.stringify(ALT_SCHEMA));
		fs.symlinkSync(outside, path.join(dir, "linked.json"));
		writePreset(cwd, "symlink-oc", ["name: symlink-oc", "outputSchemaFile: linked.json"]);

		const warnings: unknown[] = [];
		const loaded = loadCustomPresets(cwd, {
			debug() {}, info() {}, warn: (m: string, d?: unknown) => warnings.push([m, d]), error() {},
		} as never);
		expect(loaded.map((p) => p.name)).toEqual(["dotfile-oc"]);
		expect(loaded[0]?.outputSchema).toEqual(SCHEMA);
		expect(warnings.some((w) => JSON.stringify(w).includes("resolves outside"))).toBe(true);
	});
});

describe("structuredOutput surfacing (#705 M1)", () => {
	it("buildCompletionMessage carries full structuredOutput in details and caps inline text at 8 KB", () => {
		const huge = { blob: "x".repeat(20_000) };
		const agent = fakeSpawnAgent({}) as never;
		const msg = buildCompletionMessage(
			{ ...agent, status: "completed", result: makeResult({ structuredOutput: huge }) } as never,
			undefined,
		);
		expect((msg.details as { structuredOutput?: unknown }).structuredOutput).toEqual(huge);
		const blockStart = msg.content.indexOf("Structured output:");
		expect(blockStart).toBeGreaterThan(-1);
		const directiveStart = msg.content.indexOf("\n\nProcess this completion");
		const block = msg.content.slice(blockStart, directiveStart === -1 ? undefined : directiveStart);
		expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(8000);
		expect(msg.content).toContain("structured output truncated");
	});

	it("get_subagent_result returns full structuredOutput in details and capped summary in text", async () => {
		const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const huge = { blob: "y".repeat(20_000) };
		const record = {
			...fakeSpawnAgent({ task: "x" }),
			id,
			status: "completed",
			completedAt: Date.now(),
			result: makeResult({ structuredOutput: huge }),
		};
		__setStorageDir(env.storageDir);
		fs.mkdirSync(env.storageDir, { recursive: true });
		fs.writeFileSync(path.join(env.storageDir, `${id}.json`), JSON.stringify(record));
		const getResult = createAgentTools().find((t) => t.name === "get_subagent_result")!;
		const res = await getResult.execute("c", { agent_id: id } as never, undefined, undefined, makeCtx() as never);
		const details = (res as { details?: { structuredOutput?: unknown } }).details;
		expect(details?.structuredOutput).toEqual(huge);
		const text = (res.content[0] as { text: string }).text;
		expect(text).toContain("Structured output:");
		expect(text).toContain("structured output truncated");
	});
});
