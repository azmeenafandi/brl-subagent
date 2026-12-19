/**
 * Unit 1 (#684): pure-fs `worktreeShare` provisioning and symlink unlinking.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { provisionWorktreeShares, unlinkWorktreeShares } from "../worktree-provision";

describe("worktree-provision (#684)", () => {
	let baseDir: string;
	let repoRoot: string;
	let worktreeDir: string;
	let outsideDir: string;

	beforeEach(() => {
		baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "brl-wt-provision-"));
		repoRoot = path.join(baseDir, "repo");
		worktreeDir = path.join(baseDir, "wt");
		outsideDir = path.join(baseDir, "outside");
		fs.mkdirSync(repoRoot, { recursive: true });
		fs.mkdirSync(worktreeDir, { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(baseDir, { recursive: true, force: true });
	});

	it("provisions valid directory and nested file symlinks and unlinks only symlinks", () => {
		fs.mkdirSync(path.join(repoRoot, "node_modules", "pkg"), { recursive: true });
		fs.writeFileSync(path.join(repoRoot, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
		fs.mkdirSync(path.join(repoRoot, "packages", "web"), { recursive: true });
		fs.writeFileSync(path.join(repoRoot, "packages", "web", ".env.local"), "KEY=1\n");

		const res = provisionWorktreeShares(repoRoot, worktreeDir, [
			"node_modules/",
			"packages/web/.env.local",
			"node_modules", // duplicate normalized entry
		]);
		expect(res.warnings).toEqual([]);
		expect(res.sharedLinks).toEqual(["node_modules", "packages/web/.env.local"]);

		const nmLink = path.join(worktreeDir, "node_modules");
		const envLink = path.join(worktreeDir, "packages", "web", ".env.local");
		expect(fs.lstatSync(nmLink).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(path.join(nmLink, "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");
		expect(fs.lstatSync(envLink).isSymbolicLink()).toBe(true);
		expect(fs.readFileSync(envLink, "utf8")).toBe("KEY=1\n");

		// A real file inside the worktree must NEVER be deleted by unlinkWorktreeShares.
		const realFile = path.join(worktreeDir, "tracked.txt");
		fs.writeFileSync(realFile, "keep me\n");
		unlinkWorktreeShares(worktreeDir, [...res.sharedLinks, "tracked.txt", "../outside"]);

		expect(fs.existsSync(nmLink)).toBe(false);
		expect(fs.existsSync(envLink)).toBe(false);
		expect(fs.readFileSync(realFile, "utf8")).toBe("keep me\n");
		// Host sources are untouched.
		expect(fs.existsSync(path.join(repoRoot, "node_modules", "pkg", "index.js"))).toBe(true);
	});

	it("rejects traversal, absolute/drive paths, NUL bytes, and escaping symlinks", () => {
		fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
		fs.symlinkSync(outsideDir, path.join(repoRoot, "escape-link"));

		const res = provisionWorktreeShares(repoRoot, worktreeDir, [
			"../outside",
			"a/../b",
			"/etc/passwd",
			"C:\\Windows\\System32",
			"bad\0name",
			".",
			"escape-link",
		]);
		expect(res.sharedLinks).toEqual([]);
		expect(res.warnings).toHaveLength(7);
		expect(fs.readdirSync(worktreeDir)).toEqual([]);
	});

	it("rejects overlapping/nested entries in either order while keeping disjoint entries", () => {
		fs.mkdirSync(path.join(repoRoot, "a", "b"), { recursive: true });
		fs.mkdirSync(path.join(repoRoot, "ok-dir"), { recursive: true });

		const r1 = provisionWorktreeShares(repoRoot, worktreeDir, ["a", "a/b", "ok-dir"]);
		expect(r1.sharedLinks).toEqual(["ok-dir"]);
		expect(r1.warnings.some((w) => /overlapping/i.test(w))).toBe(true);
		expect(fs.existsSync(path.join(worktreeDir, "a"))).toBe(false);

		// Reverse order produces the same deterministic rejection.
		const wt2 = path.join(baseDir, "wt2");
		fs.mkdirSync(wt2, { recursive: true });
		const r2 = provisionWorktreeShares(repoRoot, wt2, ["a/b", "a"]);
		expect(r2.sharedLinks).toEqual([]);
		expect(r2.warnings.some((w) => /overlapping/i.test(w))).toBe(true);
	});

	it("skips existing tracked targets (not adding to sharedLinks) and missing host sources", () => {
		fs.mkdirSync(path.join(repoRoot, "shared"), { recursive: true });
		fs.writeFileSync(path.join(repoRoot, "shared", "host.txt"), "host");
		// Pre-existing file/dir in worktree simulates a tracked target.
		fs.mkdirSync(path.join(worktreeDir, "shared"), { recursive: true });
		fs.writeFileSync(path.join(worktreeDir, "shared", "tracked.txt"), "tracked");

		const res = provisionWorktreeShares(repoRoot, worktreeDir, ["shared", "does-not-exist"]);
		expect(res.sharedLinks).toEqual([]);
		expect(res.warnings).toHaveLength(2);
		expect(fs.lstatSync(path.join(worktreeDir, "shared")).isSymbolicLink()).toBe(false);
		expect(fs.readFileSync(path.join(worktreeDir, "shared", "tracked.txt"), "utf8")).toBe("tracked");
	});

	it("blocks intermediate symlink escapes on both provision and unlink", () => {
		// Host has packages/esc/node_modules and packages/web/node_modules.
		fs.mkdirSync(path.join(repoRoot, "packages", "esc", "node_modules"), { recursive: true });
		fs.mkdirSync(path.join(worktreeDir, "packages"), { recursive: true });
		// Tracked symlink inside worktree points outside: provision MUST reject it.
		fs.symlinkSync(outsideDir, path.join(worktreeDir, "packages", "esc"));

		const prov = provisionWorktreeShares(repoRoot, worktreeDir, ["packages/esc/node_modules"]);
		expect(prov.sharedLinks).toEqual([]);
		expect(prov.warnings.some((w) => /symlink/i.test(w))).toBe(true);
		expect(fs.existsSync(path.join(outsideDir, "node_modules"))).toBe(false);

		// Subagent replaces packages/web with a symlink to outsideDir holding a symlink `node_modules`.
		const outsideTarget = path.join(outsideDir, "target-dir");
		fs.mkdirSync(outsideTarget, { recursive: true });
		const outsideLink = path.join(outsideDir, "node_modules");
		fs.symlinkSync(outsideTarget, outsideLink);
		fs.symlinkSync(outsideDir, path.join(worktreeDir, "packages", "web"));

		unlinkWorktreeShares(worktreeDir, ["packages/web/node_modules"]);
		// Outside symlink MUST remain untouched!
		expect(fs.lstatSync(outsideLink).isSymbolicLink()).toBe(true);
	});

	it("allows legitimate dot-prefixed names like ..cache inside repoRoot", () => {
		fs.mkdirSync(path.join(repoRoot, "..cache"), { recursive: true });
		fs.writeFileSync(path.join(repoRoot, "..cache", "data.bin"), "ok");

		const res = provisionWorktreeShares(repoRoot, worktreeDir, ["..cache"]);
		expect(res.warnings).toEqual([]);
		expect(res.sharedLinks).toEqual(["..cache"]);
		expect(fs.readFileSync(path.join(worktreeDir, "..cache", "data.bin"), "utf8")).toBe("ok");
	});

	it("propagates non-ENOENT unlink errors instead of silently swallowing them", () => {
		if (process.getuid?.() === 0) return; // root bypasses POSIX directory write-bit checks
		fs.mkdirSync(path.join(repoRoot, "sub", "deps"), { recursive: true });
		const res = provisionWorktreeShares(repoRoot, worktreeDir, ["sub/deps"]);
		expect(res.sharedLinks).toEqual(["sub/deps"]);

		const subDir = path.join(worktreeDir, "sub");
		fs.chmodSync(subDir, 0o500);
		try {
			expect(() => unlinkWorktreeShares(worktreeDir, ["sub/deps"])).toThrow();
		} finally {
			fs.chmodSync(subDir, 0o700);
		}
	});
});
