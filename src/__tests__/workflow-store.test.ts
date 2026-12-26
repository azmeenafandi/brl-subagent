import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __setScratchRoot } from "../scratch-spawn";
import {
	deleteWorkflowRecord,
	listWorkflowRecords,
	readWorkflowRecord,
	resolveWorkflowId,
	sweepStaleWorkflowTemps,
	writeWorkflowRecord,
	type WorkflowRecord,
} from "../workflow-store";

function makeRecord(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
	const now = new Date().toISOString();
	return {
		version: 1,
		id: "wf-a1b2c3d4e5f6",
		kind: "chain",
		status: "running",
		owner: { pid: process.pid, startToken: "12345" },
		createdAt: now,
		updatedAt: now,
		dispatch: {
			cwd: "/repo",
			gitMode: "none",
			gitModeExplicit: false,
			sandbox: "none",
			sandboxNetwork: false,
			completionNotify: "all",
			recoveryPosture: "offer",
		},
		nodes: [
			{
				id: "step-1",
				index: 0,
				dependsOn: [],
				taskTemplate: "First step",
				unitParams: {},
				status: "pending",
				attempts: 0,
			},
		],
		...overrides,
	};
}

describe("workflow-store (#705 M2)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "brl-wf-store-"));
		__setScratchRoot(root);
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		rmSync(root, { recursive: true, force: true });
	});

	it("writes atomically at 0o600 and reads back v1 records", () => {
		const rec = makeRecord();
		expect(writeWorkflowRecord(rec)).toBe(true);
		const filePath = join(root, "workflows", `${rec.id}.json`);
		expect(statSync(filePath).mode & 0o777).toBe(0o600);
		expect(readWorkflowRecord(rec.id)).toEqual(rec);
	});

	it("rejects path-traversal workflow IDs", () => {
		expect(readWorkflowRecord("../escape")).toBeNull();
		expect(writeWorkflowRecord(makeRecord({ id: "../escape" }))).toBe(false);
		expect(deleteWorkflowRecord("../escape")).toBe(false);
	});

	it("lists valid records newest-first and ignores corrupt files", () => {
		const older = makeRecord({ id: "wf-111111111111", createdAt: "2026-01-01T00:00:00.000Z" });
		const newer = makeRecord({ id: "wf-222222222222", createdAt: "2026-01-02T00:00:00.000Z" });
		writeWorkflowRecord(older);
		writeWorkflowRecord(newer);
		writeFileSync(join(root, "workflows", "wf-bad.json"), "{not json");
		const list = listWorkflowRecords();
		expect(list.map((r) => r.id)).toEqual([newer.id, older.id]);
	});

	it("resolves exact IDs and unique 8-hex prefixes, failing closed on ambiguity", () => {
		writeWorkflowRecord(makeRecord({ id: "wf-abcd12340001" }));
		writeWorkflowRecord(makeRecord({ id: "wf-abcd12340002" }));
		writeWorkflowRecord(makeRecord({ id: "wf-deadbeef0001" }));

		expect(resolveWorkflowId("wf-deadbeef0001")).toEqual({ kind: "resolved", id: "wf-deadbeef0001" });
		expect(resolveWorkflowId("deadbeef")).toEqual({ kind: "resolved", id: "wf-deadbeef0001" });
		expect(resolveWorkflowId("wf-deadbeef")).toEqual({ kind: "resolved", id: "wf-deadbeef0001" });
		expect(resolveWorkflowId("abcd1234")).toEqual({
			kind: "ambiguous",
			matches: ["wf-abcd12340001", "wf-abcd12340002"],
		});
		expect(resolveWorkflowId("99999999")).toEqual({ kind: "unresolved", id: "99999999" });
	});

	it("sweeps stale .tmp siblings older than maxAgeMs while keeping fresh temps", () => {
		writeWorkflowRecord(makeRecord());
		const staleTmp = join(root, "workflows", "wf-old.json.1.aaaa.tmp");
		const freshTmp = join(root, "workflows", "wf-new.json.2.bbbb.tmp");
		writeFileSync(staleTmp, "partial");
		writeFileSync(freshTmp, "partial");
		const future = Date.now() + 2 * 60 * 60 * 1000;
		expect(sweepStaleWorkflowTemps({ nowMs: future, maxAgeMs: 60 * 60 * 1000 })).toBe(2);
	});
});
