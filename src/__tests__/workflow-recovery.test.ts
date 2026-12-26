import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBootRecovery } from "../boot-recovery";
import { buildRecoveryNotice, collectInterruptedWorkflows, offeredInterruptedWorkflows } from "../recovery-surface";
import { createRuntime } from "../runtime";
import { __setScratchRoot } from "../scratch-spawn";
import { readWorkflowRecord, writeWorkflowRecord } from "../workflow-store";
import {
	__setWorktreeStateDir,
	clearWorktreeState,
	writeWorktreeState,
} from "../worktree-state";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("workflow boot recovery & abandon (#705 M2 Falsifier #3)", () => {
	let scratch: string;
	let repo: string;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "brl-wf-rec-"));
		repo = mkdtempSync(join(tmpdir(), "brl-wf-repo-"));
		__setScratchRoot(scratch);
		git(repo, ["init", "-b", "main"]);
		git(repo, ["config", "user.email", "test@example.com"]);
		git(repo, ["config", "user.name", "Test"]);
		writeFileSync(join(repo, "f.txt"), "init\n");
		git(repo, ["add", "f.txt"]);
		git(repo, ["commit", "-m", "init"]);
	});

	afterEach(() => {
		__setScratchRoot(undefined);
		rmSync(scratch, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	});

	it("marks dead-owner running workflows interrupted while keeping completed checkpoints intact", () => {
		const pi = { sendMessage: vi.fn(), appendEntry: vi.fn() };
		const rt = createRuntime(pi as never);
		const boot = createBootRecovery(rt);
		const now = new Date().toISOString();

		writeWorkflowRecord({
			version: 1,
			id: "wf-crashdead0001",
			kind: "chain",
			status: "running",
			owner: { pid: 999999, startToken: "1" },
			createdAt: now,
			updatedAt: now,
			dispatch: {
				cwd: repo,
				gitMode: "worktree",
				gitModeExplicit: true,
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
					taskTemplate: "First",
					unitParams: {},
					status: "completed",
					attempts: 1,
					finalOutput: "done",
					structuredOutput: { ok: true },
				},
				{
					id: "step-2",
					index: 1,
					dependsOn: ["step-1"],
					taskTemplate: "Second",
					unitParams: {},
					status: "running",
					agentId: "agent-dead-2",
					attempts: 1,
				},
			],
		});

		const marked = boot.reconcileWorkflowsAtBoot();
		expect(marked).toBe(1);

		const rec = readWorkflowRecord("wf-crashdead0001")!;
		expect(rec.status).toBe("interrupted");
		expect(rec.interruptedAt).toBeTruthy();
		expect(rec.nodes[0].status).toBe("completed");
		expect(rec.nodes[0].structuredOutput).toEqual({ ok: true });
		expect(rec.nodes[1].status).toBe("interrupted");

		const views = offeredInterruptedWorkflows(collectInterruptedWorkflows([rec]));
		expect(views).toHaveLength(1);
		const notice = buildRecoveryNotice([], new Date(), views);
		expect(notice.content).toContain("wf-crashdead0001");
		expect(notice.content).toContain("resumeWorkflowId");
		expect(notice.content).toContain("1/2 completed");
	});

	it("abandons dryRun workflows deleting recorded branches and emitting no wake", async () => {
		const pi = { sendMessage: vi.fn(), appendEntry: vi.fn() };
		const rt = createRuntime(pi as never);
		const boot = createBootRecovery(rt);
		const now = new Date().toISOString();

		git(repo, ["branch", "brl-subagent-dry1"]);
		writeWorkflowRecord({
			version: 1,
			id: "wf-dryabandon01",
			kind: "chain",
			status: "interrupted",
			owner: { pid: 999999, startToken: "1" },
			createdAt: now,
			updatedAt: now,
			interruptedAt: now,
			dispatch: {
				cwd: repo,
				gitMode: "worktree",
				gitModeExplicit: true,
				dryRun: true,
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
					taskTemplate: "First",
					unitParams: {},
					status: "completed",
					attempts: 1,
					repoRoot: repo,
					workBranch: "brl-subagent-dry1",
				},
			],
		});

		const abandoned = await boot.abandonWorkflow({ cwd: repo } as never, "wf-dryabandon01");
		expect(abandoned).toBe(true);
		expect(git(repo, ["branch", "--list", "brl-subagent-dry1"])).toBe("");
		expect(readWorkflowRecord("wf-dryabandon01")?.status).toBe("stopped");
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("keeps buildRecoveryNotice byte-identical when no interrupted workflows exist", () => {
		const notice = buildRecoveryNotice(
			[
				{
					id: "12345678-0000-0000-0000-000000000000",
					kind: "background",
					label: "demo",
					task: "Run tests",
					startedAt: "2026-01-01T00:00:00.000Z",
					interruptedAt: "2026-01-01T00:01:00.000Z",
					recoveryPosture: "offer",
				},
			],
			new Date("2026-01-01T00:02:00.000Z"),
		);
		expect(notice.details.count).toBe(1);
		expect(notice.content).not.toContain("workflow");
		expect(notice.content).toContain("Interrupted subagent run detected (1):");
	});

	it("snapshots workBranch from WorktreeRecord at boot and deletes dryRun branch on abandon even after record removal (P1-3)", async () => {
		const pi = { sendMessage: vi.fn(), appendEntry: vi.fn() };
		const rt = createRuntime(pi as never);
		const boot = createBootRecovery(rt);
		const now = new Date().toISOString();
		const branchName = "brl-subagent-sigkill-nonleaf";
		const agentId = "agent-sigkill-dry-1";
		__setWorktreeStateDir(join(scratch, "wt-state"));

		try {
			git(repo, ["branch", branchName]);
			expect(
				writeWorktreeState({
					version: 1,
					runId: agentId,
					kind: "background",
					owner: { pid: 999999, start: "1" },
					repoRoot: repo,
					worktreePath: join(scratch, "missing-wt"),
					relativeCwd: "",
					workBranch: branchName,
					sharedLinks: [],
					base: { sha: git(repo, ["rev-parse", "HEAD"]), detached: false, branch: "main" },
					createdAt: now,
				}),
			).toBe(true);
			writeWorkflowRecord({
				version: 1,
				id: "wf-drysigkill01",
				kind: "chain",
				status: "running",
				owner: { pid: 999999, startToken: "1" },
				createdAt: now,
				updatedAt: now,
				dispatch: {
					cwd: repo,
					gitMode: "worktree",
					gitModeExplicit: true,
					dryRun: true,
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
						taskTemplate: "Non-leaf dryRun node",
						unitParams: {},
						status: "running",
						agentId,
						attempts: 1,
						// Deliberately no workBranch/repoRoot yet (simulating SIGKILL before settlement).
					},
				],
			});

			expect(boot.reconcileWorkflowsAtBoot()).toBe(1);
			const afterBoot = readWorkflowRecord("wf-drysigkill01")!;
			expect(afterBoot.nodes[0].workBranch).toBe(branchName);
			expect(afterBoot.nodes[0].repoRoot).toBe(repo);

			// Simulate reconcileWorktreeStatesAtBoot deleting the WorktreeRecord before abandonWorkflow runs.
			clearWorktreeState(agentId);

			const abandoned = await boot.abandonWorkflow({ cwd: repo } as never, "wf-drysigkill01");
			expect(abandoned).toBe(true);
			expect(git(repo, ["branch", "--list", branchName])).toBe("");
			expect(readWorkflowRecord("wf-drysigkill01")?.status).toBe("stopped");
		} finally {
			__setWorktreeStateDir(".pi/worktree-state");
		}
	});
});
