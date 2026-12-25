import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	loaderOptions: [] as Array<Record<string, unknown>>,
	loaderReport: { extensions: [] as unknown[], errors: [] as unknown[] },
	submitTool: undefined as undefined | { execute: Function },
	submitCalls: [] as unknown[],
	sessionMessages: [] as Array<Record<string, unknown>>,
	promptImpl: undefined as undefined | (() => Promise<void>),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
	class MockDefaultResourceLoader {
		getExtensions = () => mocks.loaderReport;
		constructor(options: Record<string, unknown>) {
			mocks.loaderOptions.push(options);
		}
		reload = vi.fn().mockResolvedValue(undefined);
	}
	return {
		getAgentDir: () => "/tmp/brl-oc-agentdir",
		createAgentSession: async (options: Record<string, unknown>) => {
			const result = await mocks.createAgentSession(options);
			return result;
		},
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: MockDefaultResourceLoader,
	};
});

vi.mock("../git", async (importOriginal) => ({
	...(await importOriginal<typeof import("../git")>()),
}));

import { spawnBackgroundSession, getAgent } from "../session-manager";
import { __setStorageDir } from "../session-manager";
import { OUTPUT_CONTRACT_EXTENSION_ID, OUTPUT_CONTRACT_TOOL_NAME } from "../output-contract-extension";
import { SANDBOX_ENV_EXTENSION_ID } from "../sandbox-extension";
import { createTempEnv } from "./fixtures/temp-lifecycle";
import { __setScratchRoot } from "../scratch-spawn";

const env = createTempEnv("brl-oc-bg");
const SCHEMA = {
	type: "object",
	properties: { verdict: { type: "string" }, score: { type: "integer" } },
	required: ["verdict", "score"],
	additionalProperties: false,
} as const;

const fakePi = { appendEntry: vi.fn(), appendUsage: vi.fn(), sendMessage: vi.fn() };
const fakeCtx = {
	cwd: "/tmp/brl-oc-cwd",
	modelRegistry: { find: vi.fn().mockReturnValue({ provider: "test", id: "model" }) },
};

function setGoodLoaderReport(): void {
	mocks.loaderReport = {
		extensions: [
			{ path: `<inline:${OUTPUT_CONTRACT_EXTENSION_ID}>`, resolvedPath: `<inline:${OUTPUT_CONTRACT_EXTENSION_ID}>`, tools: new Map([[OUTPUT_CONTRACT_TOOL_NAME, {}]]) },
			{ path: `<inline:${SANDBOX_ENV_EXTENSION_ID}>`, resolvedPath: `<inline:${SANDBOX_ENV_EXTENSION_ID}>`, tools: new Map() },
		],
		errors: [],
	};
}

function installSessionMock(): void {
	mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
		const factories = (options.resourceLoader as { _factories?: unknown[] })?.constructor
			? mocks.loaderOptions[mocks.loaderOptions.length - 1].extensionFactories as Array<{ name: string; factory: Function }>
			: [];
		const contract = factories.find((f) => f.name === OUTPUT_CONTRACT_EXTENSION_ID);
		if (contract) {
			await contract.factory({
				registerTool: (tool: { name: string; execute: Function }) => {
					if (tool.name === OUTPUT_CONTRACT_TOOL_NAME) mocks.submitTool = tool;
				},
				on: () => {},
			} as never);
		}
		const session = {
			sessionId: "sess-oc",
			setSessionName: vi.fn(),
			abort: vi.fn().mockResolvedValue(undefined),
			messages: mocks.sessionMessages,
			state: {},
			getSessionStats: () => ({ tokens: { input: 0, output: 0 } }),
			prompt: vi.fn(async () => {
				if (mocks.promptImpl) await mocks.promptImpl();
			}),
		};
		return { session };
	});
}

beforeEach(() => {
	env.setUp();
	__setStorageDir(env.storageDir);
	mocks.loaderOptions = [];
	mocks.loaderReport = { extensions: [], errors: [] };
	mocks.submitTool = undefined;
	mocks.submitCalls = [];
	mocks.sessionMessages = [];
	mocks.promptImpl = undefined;
	mocks.createAgentSession.mockReset();
	setGoodLoaderReport();
	installSessionMock();
});

afterEach(() => {
	vi.clearAllTimers();
});

afterAll(async () => {
	await env.tearDown();
});

async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
	await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("background spawnBackgroundSession output contract (#705 M1)", () => {
	it("loads the contract extension, captures submit_output in memory, and attaches structuredOutput on completion", async () => {
		mocks.sessionMessages = [{ role: "assistant", content: [{ type: "text", text: "closing summary" }], stopReason: "stop" }];
		mocks.promptImpl = async () => {
			expect(mocks.submitTool).toBeDefined();
			const res = await mocks.submitTool!.execute("c1", { verdict: "ship", score: 10 });
			expect(res.isError).toBeFalsy();
			const bad = await mocks.submitTool!.execute("c2", { verdict: "ship", score: "nope" });
			expect(bad.isError).toBe(true);
		};
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "review",
			outputSchema: SCHEMA,
			toolOptions: { tools: ["read"] },
		});
		await settle();
		const after = getAgent(agent.id);
		expect(after?.status).toBe("completed");
		expect(after?.result?.structuredOutput).toEqual({ verdict: "ship", score: 10 });
		const loaderOpts = mocks.loaderOptions[0];
		expect((loaderOpts.extensionFactories as Array<{ name: string }>).some((f) => f.name === OUTPUT_CONTRACT_EXTENSION_ID)).toBe(true);
		const sessionOpts = mocks.createAgentSession.mock.calls[0][0] as { tools?: string[] };
		expect(sessionOpts.tools).toContain(OUTPUT_CONTRACT_TOOL_NAME);
	});

	it("falls back to final assistant JSON text and settles invalid output as failed/schema_violation (non-transport)", async () => {
		mocks.sessionMessages = [{ role: "assistant", content: [{ type: "text", text: "not json at all" }], stopReason: "stop" }];
		const agent = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "review",
			outputSchema: SCHEMA,
		});
		await settle();
		const after = getAgent(agent.id);
		expect(after?.status).toBe("failed");
		expect(after?.error).toMatch(/outputSchema|JSON/i);
		expect(after?.result?.errorCategory).toBe("schema_violation");
		expect(after?.result?.structuredOutput).toBeUndefined();

		mocks.sessionMessages = [{ role: "assistant", content: [{ type: "text", text: '```json\n{"verdict":"ok","score":3}\n```' }], stopReason: "stop" }];
		const good = await spawnBackgroundSession(fakePi as never, fakeCtx as never, {
			task: "review ok",
			outputSchema: SCHEMA,
		});
		await settle();
		expect(getAgent(good.id)?.status).toBe("completed");
		expect(getAgent(good.id)?.result?.structuredOutput).toEqual({ verdict: "ok", score: 3 });
	});

	it("verifies the contract extension before scratch creation and refuses with zero artifacts", async () => {
		mocks.loaderReport = { extensions: [], errors: [] };
		const scratch = mkdtempSync(join(tmpdir(), "brl-oc-verify-"));
		try {
			__setScratchRoot(scratch);
			await expect(
				spawnBackgroundSession(fakePi as never, fakeCtx as never, {
					task: "review",
					outputSchema: SCHEMA,
				}),
			).rejects.toThrow(/output contract extension/i);
			expect(existsSync(join(scratch, "runs"))).toBe(false);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});
