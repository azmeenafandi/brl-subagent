/**
 * Tests for git.ts — Git integration module.
 *
 * Uses vi.mock("node:child_process") to mock execFileSync.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock execFileSync before importing the module under test
const mockExecFileSync = vi.fn();
vi.mock("node:child_process", () => ({
	execFileSync: mockExecFileSync,
}));

// Import after mocks are set up
const {
	GIT_HARDENED_ARGS,
	RUNTIME_ARTIFACT_PREFIXES,
	isRuntimeArtifactPath,
	getCurrentBranch,
	getHeadState,
	restoreHead,
	hasUncommittedChanges,
	createWorkBranch,
	captureDiff,
	switchToBranch,
	deleteBranch,
	commitAll,
} = await import("../git");
const { TRANSCRIPT_DIR } = await import("../transcript-path");

// Reusable { ok, error } failure helper
function expectOk<T extends { ok: false }>(result: T): void {
	expect(result.ok).toBe(false);
	expect(typeof result.error).toBe("string");
}

// ---------------------------------------------------------------------------
// getCurrentBranch
// ---------------------------------------------------------------------------

describe("getCurrentBranch", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns the trimmed branch name", () => {
		mockExecFileSync.mockReturnValue("main\n");
		const branch = getCurrentBranch("/some/project");
		expect(branch).toBe("main");
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "rev-parse", "--abbrev-ref", "HEAD"],
			expect.objectContaining({ cwd: "/some/project", encoding: "utf-8", timeout: 10000 }),
		);
	});

	it("throws when not in a git repository", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("fatal: not a git repository");
		});
		expect(() => getCurrentBranch("/not/a/repo")).toThrow("not a git repository");
	});
});

// ---------------------------------------------------------------------------
// hasUncommittedChanges
// ---------------------------------------------------------------------------

describe("isRuntimeArtifactPath (#691)", () => {
	it("matches all 7 runtime prefixes with component-safe boundaries and slash/dot-slash normalization", () => {
		expect(RUNTIME_ARTIFACT_PREFIXES).toContain(TRANSCRIPT_DIR);
		for (const prefix of RUNTIME_ARTIFACT_PREFIXES) {
			expect(isRuntimeArtifactPath(prefix)).toBe(true);
			expect(isRuntimeArtifactPath(`${prefix}/file.log`)).toBe(true);
			expect(isRuntimeArtifactPath(`./${prefix}/nested/a.json`)).toBe(true);
			expect(isRuntimeArtifactPath(`${prefix.replace("/", "\\")}\\win.log`)).toBe(true);
		}
		for (const allowed of [
			".pi/subagent-logs2/foo",
			".pi/subagents-extra/bar",
			".pi/brl-subagent/config.json",
			".pi/skills/worktree/SKILL.md",
			".pi/extensions/foo.ts",
			".pi/settings.json",
			".pi/notes.txt",
		]) {
			expect(isRuntimeArtifactPath(allowed), allowed).toBe(false);
		}
	});
});

describe("hasUncommittedChanges", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns false when git status is clean or contains only untracked runtime artifacts", () => {
		mockExecFileSync.mockReturnValue("");
		expect(hasUncommittedChanges("/repo")).toBe(false);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "status", "--porcelain", "-z", "--untracked-files=all"],
			expect.objectContaining({ cwd: "/repo" }),
		);

		mockExecFileSync.mockReturnValue("?? .pi/subagent-logs/brl-subagent.log\0?? .pi/worktree-state/x.json\0");
		expect(hasUncommittedChanges("/repo")).toBe(false);
	});

	it("returns true for tracked changes, renames, and non-runtime untracked files", () => {
		mockExecFileSync.mockReturnValue(" M .pi/subagent-logs/keep.txt\0");
		expect(hasUncommittedChanges("/repo")).toBe(true);

		mockExecFileSync.mockReturnValue("R  new.txt\0old.txt\0");
		expect(hasUncommittedChanges("/repo")).toBe(true);

		mockExecFileSync.mockReturnValue("?? .pi/subagent-logs/brl-subagent.log\0?? .pi/subagent-logs2/foo\0");
		expect(hasUncommittedChanges("/repo")).toBe(true);
	});
});

describe("commitAll untracked staging guard (#691)", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("skips untracked literal-pathspecs add when only runtime artifacts are untracked", () => {
		mockExecFileSync
			.mockReturnValueOnce("/repo\n") // rev-parse --show-toplevel
			.mockReturnValueOnce("") // git add -u
			.mockReturnValueOnce("M  tracked.txt\0?? .pi/subagent-logs/brl-subagent.log\0") // status
			.mockReturnValueOnce("") // commit
			.mockReturnValueOnce("deadbeef\n"); // rev-parse HEAD

		expect(commitAll("/repo/sub", "msg")).toEqual({ ok: true, sha: "deadbeef" });
		const calls = mockExecFileSync.mock.calls.map((c) => c[1]);
		expect(calls).not.toContainEqual([
			...GIT_HARDENED_ARGS,
			"--literal-pathspecs",
			"add",
			"--pathspec-from-file=-",
			"--pathspec-file-nul",
		]);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "add", "-u"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});
});

// ---------------------------------------------------------------------------
// createWorkBranch
// ---------------------------------------------------------------------------

describe("createWorkBranch", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns ok with a branch name prefixed with 'brl-subagent-'", () => {
		mockExecFileSync.mockReturnValue("");
		const result = createWorkBranch("/repo", "main");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.branch).toMatch(/^brl-subagent-[a-f0-9]{8}$/);
		}
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "checkout", "-b", expect.stringMatching(/^brl-subagent-[a-f0-9]{8}$/), "main"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("returns { ok: false, error } when git command fails", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("fatal: not a valid object name");
		});
		const result = createWorkBranch("/repo", "nonexistent");
		expectOk(result);
		if (!result.ok) {
			expect(result.error).toContain("not a valid object name");
		}
	});
});

// ---------------------------------------------------------------------------
// captureDiff
// ---------------------------------------------------------------------------

describe("captureDiff", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns ok with unified diff output", () => {
		const diffContent = "diff --git a/file.ts b/file.ts\nindex abc..def 100644\n--- a/file.ts\n+++ b/file.ts\n@@ -1,3 +1,4 @@\n+// new line\n const x = 1;\n";
		mockExecFileSync.mockReturnValue(diffContent);
		const result = captureDiff("/repo", "main");
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.diff).toBe(diffContent);
			expect(result.diff).toContain("diff --git");
		}
	});

	it("returns { ok: false, error } on failure", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("fatal: ambiguous argument 'main...HEAD'");
		});
		const result = captureDiff("/repo", "main");
		expectOk(result);
	});
});

// ---------------------------------------------------------------------------
// switchToBranch
// ---------------------------------------------------------------------------

describe("switchToBranch", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns ok on success", () => {
		mockExecFileSync.mockReturnValue("");
		const result = switchToBranch("/repo", "main");
		expect(result.ok).toBe(true);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "checkout", "main"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("returns { ok: false, error } on failure", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("error: pathspec 'nope' did not match any file(s) known to git");
		});
		const result = switchToBranch("/repo", "nope");
		expectOk(result);
	});
});

// ---------------------------------------------------------------------------
// getHeadState / restoreHead (#302 detached-HEAD teardown)
// ---------------------------------------------------------------------------

describe("getHeadState", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("reports attached state with the branch name when symbolic-ref succeeds", () => {
		mockExecFileSync
			.mockReturnValueOnce("abc123\n") // rev-parse HEAD
			.mockReturnValueOnce("main\n"); // symbolic-ref --short -q HEAD
		const state = getHeadState("/repo");
		expect(state).toEqual({ sha: "abc123", detached: false, branch: "main" });
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "rev-parse", "HEAD"],
			expect.objectContaining({ cwd: "/repo" }),
		);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "symbolic-ref", "--short", "-q", "HEAD"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("reports detached (label 'HEAD') when symbolic-ref exits non-zero", () => {
		mockExecFileSync
			.mockReturnValueOnce("abc123\n")
			.mockImplementationOnce(() => {
				throw new Error("fatal: ref HEAD is not a symbolic ref");
			});
		const state = getHeadState("/repo");
		expect(state).toEqual({ sha: "abc123", detached: true, branch: "HEAD" });
	});
});

describe("restoreHead", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("switches back to the branch when the start was attached", () => {
		mockExecFileSync.mockReturnValue("");
		const result = restoreHead("/repo", { sha: "abc123", detached: false, branch: "main" });
		expect(result.ok).toBe(true);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "checkout", "main"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("re-detaches at the captured sha when the start was detached", () => {
		mockExecFileSync.mockReturnValue("");
		const result = restoreHead("/repo", { sha: "abc123", detached: true, branch: "HEAD" });
		expect(result.ok).toBe(true);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "checkout", "--detach", "abc123"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("returns { ok: false, error } on failure", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("error: pathspec 'HEAD' did not match any file(s) known to git");
		});
		expectOk(restoreHead("/repo", { sha: "abc123", detached: true, branch: "HEAD" }));
	});
});

// ---------------------------------------------------------------------------
// deleteBranch
// ---------------------------------------------------------------------------

describe("deleteBranch", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("returns ok on success", () => {
		mockExecFileSync.mockReturnValue("");
		const result = deleteBranch("/repo", "brl-subagent-abc12345");
		expect(result.ok).toBe(true);
		expect(mockExecFileSync).toHaveBeenCalledWith(
			"git",
			[...GIT_HARDENED_ARGS, "branch", "-D", "brl-subagent-abc12345"],
			expect.objectContaining({ cwd: "/repo" }),
		);
	});

	it("returns { ok: false, error } on failure", () => {
		mockExecFileSync.mockImplementation(() => {
			throw new Error("error: branch 'brl-subagent-unknown' not found.");
		});
		const result = deleteBranch("/repo", "brl-subagent-unknown");
		expectOk(result);
	});
});

// ---------------------------------------------------------------------------
// Error handling consistency
// ---------------------------------------------------------------------------

describe("error handling consistency", () => {
	beforeEach(() => {
		mockExecFileSync.mockReset();
	});

	it("all guarded functions return the same { ok: false, error } shape on error", () => {
		const errorMsg = "fatal: some git error";
		mockExecFileSync.mockImplementation(() => {
			throw new Error(errorMsg);
		});

		const createResult = createWorkBranch("/r", "main");
		expectOk(createResult);
		if (!createResult.ok) expect(createResult.error).toBe(errorMsg);

		const diffResult = captureDiff("/r", "main");
		expectOk(diffResult);
		if (!diffResult.ok) expect(diffResult.error).toBe(errorMsg);

		const switchResult = switchToBranch("/r", "main");
		expectOk(switchResult);
		if (!switchResult.ok) expect(switchResult.error).toBe(errorMsg);

		const deleteResult = deleteBranch("/r", "b");
		expectOk(deleteResult);
		if (!deleteResult.ok) expect(deleteResult.error).toBe(errorMsg);
	});
});
