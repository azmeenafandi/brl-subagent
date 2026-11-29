/**
 * The worktree-guard's classification matrix (issue #617, brief `worktree-guard-durability`;
 * re-subjected to the PROTECTED repository by issue #620, brief `background-guard`).
 *
 * WHY THIS FILE EXISTS. The guard decides whether a `write`/`edit` may touch `src/` or
 * `presets/`, and it decided it from `process.cwd()` — so a session whose cwd is its own linked
 * worktree refused every sanctioned `src/` write (rule #5 blocked the one place that obeys rule
 * #5), while the same session could still write the COCKPIT's `src/` by absolute path.
 *
 * WHAT #620 CHANGED ABOUT THE SUBJECT. The scope used to be "the repository of the session's
 * cwd". A background delegation has no such anchor — its `ctx.cwd` is model-chosen — so a child
 * pointed at a worktree wrote the cockpit's `src/`, and a child pointed at an unrelated project
 * wrote this repository's `src/`. The subject is now the CONDUCTOR's repository, resolved once
 * from the guard's own module location and handed to the predicate as `protectedRepo`. A
 * session's own repository no longer decides anything; it only anchors a RELATIVE target.
 *
 * HOW A ROW READS. `attempt(target, sessionCwd, protectedRepo)` — the three inputs the predicate
 * takes, one cell of the matrix. `PROTECTED` is the fixture project's common gitdir, so rows and
 * their intent are unchanged wherever the old subject coincided with the new one. The rows that
 * used to claim "this FOREIGN repo is durable in its own session" now say what they always
 * meant: when the protected repository IS that repo, its structural clause still refuses —
 * witnessed by passing that repo's common gitdir as the scope. From `PROTECTED`, the same tree is
 * somebody else's checkout and is allowed.
 *
 * WHY REAL REPOSITORIES. The classifier reads `.git` and `HEAD` (no subprocess) and its answer
 * depends on the layout: a main worktree's `.git` is a directory, a linked worktree's is a
 * `gitdir:` file — absolute or relative — with `commondir`, and a detached HEAD is a bare sha.
 * Faking those in memory would test the fake. Each layout is therefore a real `git init` /
 * `git worktree add` fixture, built once in `beforeAll` under one `mkdtemp` directory.
 *
 * HERMETICITY: the fixture base is `mkdtemp(join(tmpdir(), …))` and is removed in `afterAll`;
 * nothing is written inside the repository. Git runs with `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`
 * at `/dev/null` and an explicit identity, so a developer's git config (signing, hooks, templates)
 * cannot change a fixture's shape and no command can reach a network.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import initWorktreeGuard, {
	DURABLE_CHECKOUT_NAMES,
	PROTECTED_REPO,
	REMINDER,
	blockReason,
	classifyTarget,
	foreignReminder,
	isInstallCommand,
	isPathProtected,
	resolveTreeIdentity,
} from "../../../extensions/worktree-guard/index.ts";

/** Every git command in this file: hermetic env, no prompts, a fixed identity. */
const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "guard-617",
	GIT_AUTHOR_EMAIL: "guard-617@example.invalid",
	GIT_COMMITTER_NAME: "guard-617",
	GIT_COMMITTER_EMAIL: "guard-617@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} (in ${cwd}) exited ${result.status}\n${result.stdout}\n${result.stderr}`);
	}
	return result.stdout;
}

/** `git init` + one empty commit, so `git worktree add` has a HEAD to branch from. */
function initRepo(dir: string, branch: string): void {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", branch);
	git(dir, "commit", "-q", "--allow-empty", "-m", "init");
}

function addWorktree(
	repo: string,
	worktreePath: string,
	options: { branch?: string; start?: string; relative?: boolean } = {},
): void {
	const args = ["worktree", "add", "-q"];
	if (options.relative) args.push("--relative-paths");
	if (options.branch) args.push("-b", options.branch);
	args.push(worktreePath);
	if (options.start) args.push(options.start);
	git(repo, ...args);
}

/** The fixture trees. Named once, assigned in `beforeAll`, read by the rows. */
let base = "";
/** A tree with no `.git` above it at all — the scratch-root answer (F10), and an unanchored session. */
let plain = "";
/** A FOREIGN repository (`git init` on branch `main`) outside the project's repository. */
let foreignOutside = "";
/** The project's MAIN worktree: `.git` is a directory, branch `feature/main-branch` (F7). */
let primary = "";
/** A linked worktree of the project on `dev`, basename `brl-subagent-dev`: durable by branch AND name. */
let cockpit = "";
/** A linked worktree of the project on `fix/617-x`, basename `scratch-wt`: durable by nothing. */
let scratch = "";
/** A linked worktree of the project on `main` added with `--relative-paths` (F3's relative `gitdir:`). */
let relativeGitdir = "";
/** A nested repo (a linked worktree of another project) INSIDE the scratch worktree (F9, allowed). */
let nestedInScratch = "";
/** The same, INSIDE the cockpit (F9, refused — the durable ancestor decides). */
let nestedInCockpit = "";
/** A `git init` nested inside the scratch worktree: a main worktree, durable by structure (F9 boundary). */
let plainInitInScratch = "";
/** Basename `brl-subagent-dev`, detached HEAD: durable by name only (F6). */
let detachedCockpit = "";
/** Basename `brl-subagent-dev`, branch `feature/x`: durable by name only (F6). */
let switchedCockpit = "";
/** Branch `dev`, basename `cockpit-on-dev`: durable by branch only (F6). */
let otherNameOnDev = "";
/** `.git` file with no `gitdir:` line, one whose `gitdir:` names nothing, one that cannot be read (F11). */
let brokenGit = "";
let missingGitdir = "";
let unreadableGit = "";

/**
 * The PROTECTED repository for every row that is about the fixture project: its common gitdir.
 * Resolved from the main worktree, exactly as the extension resolves its own — every worktree of
 * the project must answer the same value, and a later test pins that.
 */
let PROTECTED = "";

beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "guard-617-"));
	plain = join(base, "plain");
	mkdirSync(join(plain, "no-repo", "src"), { recursive: true });
	// A repository that is not the project, on the branch an unscoped branch clause would call durable.
	foreignOutside = join(base, "foreign", "git-init-main");
	initRepo(foreignOutside, "main");

	// The project. Its main worktree sits on a branch that is neither `main` nor `dev`, and its directory
	// basename is in no durable list — so F7 isolates the STRUCTURAL clause, and nothing else is durable.
	primary = join(base, "a", "tree-a");
	initRepo(primary, "feature/main-branch");
	git(primary, "branch", "main");
	cockpit = join(base, "a", "brl-subagent-dev");
	addWorktree(primary, cockpit, { branch: "dev" });
	scratch = join(base, "a", "scratch-wt");
	addWorktree(primary, scratch, { branch: "fix/617-x" });
	relativeGitdir = join(base, "a", "rel-gitdir");
	addWorktree(primary, relativeGitdir, { start: "main", relative: true });

	// F9. The nested projects are separate repositories, added as linked worktrees: a nested tree durable by
	// NOTHING, so the ancestor rule is the only thing that can decide. A nested MAIN worktree would be
	// durable on its own and prove nothing about ancestors (the boundary row below covers that).
	const vendor = join(base, "vendor-src");
	initRepo(vendor, "main");
	nestedInScratch = join(scratch, "vendor", "nested");
	addWorktree(vendor, nestedInScratch, { branch: "vendor/nested" });
	nestedInCockpit = join(cockpit, "vendor", "planted");
	addWorktree(vendor, nestedInCockpit, { branch: "vendor/planted" });
	plainInitInScratch = join(scratch, "vendor", "plaininit");
	initRepo(plainInitInScratch, "main");

	// F6: three cockpits whose second clause cannot rescue a missing one.
	const repoB = join(base, "b", "tree-b");
	initRepo(repoB, "main");
	detachedCockpit = join(base, "b", "brl-subagent-dev");
	addWorktree(repoB, detachedCockpit, { branch: "feature/cockpit" });
	git(detachedCockpit, "checkout", "-q", "--detach");
	const repoC = join(base, "c", "tree-c");
	initRepo(repoC, "main");
	switchedCockpit = join(base, "c", "brl-subagent-dev");
	addWorktree(repoC, switchedCockpit, { branch: "feature/x" });
	const repoD = join(base, "d", "tree-d");
	initRepo(repoD, "main");
	otherNameOnDev = join(base, "d", "cockpit-on-dev");
	addWorktree(repoD, otherNameOnDev, { branch: "dev" });

	// F11: three unreadable/unparseable metadata shapes.
	brokenGit = join(base, "f11", "broken-git");
	mkdirSync(join(brokenGit, "src"), { recursive: true });
	writeFileSync(join(brokenGit, ".git"), "this checkout's metadata is not a gitdir line\n");
	missingGitdir = join(base, "f11", "missing-gitdir");
	mkdirSync(join(missingGitdir, "src"), { recursive: true });
	writeFileSync(join(missingGitdir, ".git"), "gitdir: /nonexistent/guard-617/worktrees/gone\n");
	unreadableGit = join(base, "f11", "unreadable-git");
	mkdirSync(join(unreadableGit, "src"), { recursive: true });
	writeFileSync(join(unreadableGit, ".git"), "gitdir: /nonexistent/guard-617/worktrees/gone\n");
	chmodSync(join(unreadableGit, ".git"), 0o000);

	// F8: the symlink shapes. The fixture checkouts are empty (one empty commit each), so the directories
	// and the one real file a link can point into are made here — a leaf link must RESOLVE for its row to
	// prove symlink resolution, and the dangling rows are the opposite case on purpose.
	mkdirSync(join(cockpit, "src"), { recursive: true });
	mkdirSync(join(cockpit, ".pi"), { recursive: true });
	mkdirSync(join(scratch, "src"), { recursive: true });
	writeFileSync(join(cockpit, "src", "x.ts"), "// fixture\n");
	symlinkSync(join(cockpit, "src", "x.ts"), join(scratch, "leaf.ts"));
	symlinkSync(join(cockpit, "src"), join(scratch, "linkdir"));
	symlinkSync(join(cockpit, ".pi", "tool.ts"), join(cockpit, "alias.ts"));
	symlinkSync(join(scratch, "missing.ts"), join(cockpit, "src", "dangling.ts"));
	symlinkSync(join(cockpit, "src", "missing.ts"), join(scratch, "dangling.ts"));

	PROTECTED = resolveTreeIdentity(primary).commonGitDir ?? "";
	if (PROTECTED === "") throw new Error("the fixture project has no common gitdir");
});

afterAll(() => {
	if (base !== "") rmSync(base, { recursive: true, force: true });
});

/** The handlers the extension registers, captured from its real `initWorktreeGuard`. */
const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
initWorktreeGuard({
	on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
		handlers.set(event, handler);
	},
});

type Decision = { block: boolean; reason: string };

/**
 * One cell of the matrix: classify `target` for a session at `sessionCwd` in the scope
 * `protectedRepo`. The predicate is called DIRECTLY — it is the subject these rows are about —
 * while the shipped `tool_call` handler is exercised separately below, so a handler that stops
 * calling the predicate cannot pass as a matrix row.
 */
function attempt(target: string, sessionCwd: string, protectedRepo: string | null = PROTECTED): Decision {
	const verdict = classifyTarget(target, sessionCwd, protectedRepo);
	return verdict.protected ? { block: true, reason: verdict.message } : { block: false, reason: "" };
}

function expectAllowed(target: string, sessionCwd: string, protectedRepo: string | null = PROTECTED): void {
	const decision = attempt(target, sessionCwd, protectedRepo);
	expect(
		decision.block,
		`expected ALLOWED: ${target} (cwd ${sessionCwd}, scope ${protectedRepo}) got: ${decision.reason}`,
	).toBe(false);
}

function expectRefused(target: string, sessionCwd: string, protectedRepo: string | null = PROTECTED): void {
	const decision = attempt(target, sessionCwd, protectedRepo);
	expect(decision.block, `expected REFUSED: ${target} (cwd ${sessionCwd}, scope ${protectedRepo})`).toBe(true);
	expect(decision.reason).toContain("must only be changed through a worktree");
}

/** F11's message must be distinguishable from a rule violation, or "the guard is blind" reads as "you broke a rule". */
function expectUnclassified(target: string, sessionCwd: string, protectedRepo: string | null = PROTECTED): void {
	const decision = attempt(target, sessionCwd, protectedRepo);
	expect(decision.block, `an unclassifiable target must fail closed: ${target}`).toBe(true);
	expect(decision.reason).toMatch(/could not classify/);
	expect(decision.reason).toContain(target);
	expect(decision.reason).not.toContain("must only be changed through a worktree");
}

describe("the extension module (the old jiti load check, reproduced by a direct import)", () => {
	it("exports the extension function, wires both handlers, and keeps a durable/scratch reminder", async () => {
		expect(typeof initWorktreeGuard).toBe("function");
		expect(handlers.has("tool_call")).toBe(true);
		expect(handlers.has("before_agent_start")).toBe(true);
		const reminder = (await handlers.get("before_agent_start")?.({}, {})) as
			| { message?: unknown }
			| undefined;
		// #621: pi's contract is a message OBJECT; a bare string is accepted and then silently
		// dropped (customType/content undefined → an empty custom entry). The shape is the pin:
		// the old string return must fail this row.
		const message = reminder?.message;
		expect(typeof message, "a bare-string message is silently dropped by pi (#621)").toBe("object");
		expect(message).not.toBeNull();
		const custom = message as { customType?: unknown; content?: unknown; display?: unknown };
		expect(custom.customType).toBe("worktree-guard");
		expect(typeof custom.content).toBe("string");
		const content = custom.content as string;
		expect(content).toContain("SCRATCH worktree");
		expect(content).toContain("brl-subagent-dev");
		expect(custom.display).toBe(false);
		expect(content).not.toContain("../brl-subagent-<branch>");
	});

	it("#620 Q14: the factory records itself in the process-level loaded-guard marker", () => {
		const marker = (globalThis as Record<symbol, unknown>)[Symbol.for("brl-subagent.loaded-guards")];
		// F2 of the PR #627 review: a COUNT, so several instances in one process cannot be
		// erased by whichever shuts down first.
		expect(marker).toBeInstanceOf(Map);
		expect((marker as Map<string, number>).get("worktree-guard")).toBeGreaterThanOrEqual(1);
	});
});

describe("#620 F2 — the marker is a REFCOUNT, and it means ARMED (PR #627 review)", () => {
	const MARKER = Symbol.for("brl-subagent.loaded-guards");

	const counts = (): Map<string, number> => {
		const marker = (globalThis as Record<symbol, unknown>)[MARKER];
		return marker instanceof Map ? (marker as Map<string, number>) : new Map<string, number>();
	};
	const reset = (): void => {
		delete (globalThis as Record<symbol, unknown>)[MARKER];
	};
	/** Load one guard instance and hand back the handlers it registered. */
	const load = (): Map<string, (event: unknown, ctx: unknown) => unknown> => {
		const captured = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		initWorktreeGuard({ on: (event, handler) => captured.set(event, handler) });
		return captured;
	};

	it("two loads survive one shutdown; the second shutdown deletes the entry", async () => {
		reset();
		const first = load();
		const second = load();
		expect(counts().get("worktree-guard")).toBe(2);
		// `session_shutdown` is the SDK's teardown event (reasons: quit | reload | new |
		// resume | fork); invoking the registered handler is the observable half of it.
		await first.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, {});
		expect(counts().get("worktree-guard")).toBe(1);
		await second.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, {});
		expect(counts().has("worktree-guard")).toBe(false);
	});

	it("a reload-shaped shutdown+load pair leaves the count unchanged", async () => {
		reset();
		const before = load();
		expect(counts().get("worktree-guard")).toBe(1);
		// `/reload` emits session_shutdown to the OLD runner BEFORE the new load.
		await before.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, {});
		load();
		expect(counts().get("worktree-guard")).toBe(1);
	});

	it("a duplicate shutdown for ONE instance cannot release another instance's registration", async () => {
		reset();
		const first = load();
		const second = load();
		const shutdown = first.get("session_shutdown");
		if (!shutdown) throw new Error("the guard registered no session_shutdown handler");
		await shutdown({}, {});
		await shutdown({}, {});
		expect(counts().get("worktree-guard")).toBe(1);
		expect(second.has("tool_call")).toBe(true);
	});

	it("a release with no marker at all is a no-op, never a throw", () => {
		reset();
		const loaded = load();
		reset();
		expect(async () => loaded.get("session_shutdown")?.({}, {})).not.toThrow();
		expect(counts().has("worktree-guard")).toBe(false);
	});
});

describe("#620 — the module resolves its OWN protected repository, never the session's", () => {
	it("PROTECTED_REPO is a real checkout of this repository, resolved from the module location", () => {
		expect(PROTECTED_REPO).not.toBeNull();
		const own = PROTECTED_REPO as { root: string; commonGitDir: string };
		// The module lives in `<repo>/.pi/extensions/worktree-guard/index.ts`, so the walk finds a
		// checkout whose root contains it and whose identity is that checkout's repository.
		expect(resolve(own.root)).toBe(own.root);
		expect(own.commonGitDir).toMatch(/\.git$/);
		expect(resolveTreeIdentity(own.root).commonGitDir).toBe(own.commonGitDir);
	});

	it("the shipped handler refuses a durable checkout's src/ from a session cwd that is NOT ours (F2)", async () => {
		const handler = handlers.get("tool_call");
		expect(handler).toBeDefined();
		// The durable checkout of the protected repository: the tree whose `.git` IS the common
		// gitdir (clause a). This test's own checkout is a linked worktree on a feature branch, so
		// its own src/ is legitimately writable — F1 of the foreground path — and proves nothing.
		const durable = dirname((PROTECTED_REPO as { commonGitDir: string }).commonGitDir);
		// `ctx.cwd` here is an unrelated directory: under the session-scoped rule this write was
		// allowed, which is falsifier 2 of the brief.
		const result = (await handler?.(
			{ toolName: "write", input: { path: join(durable, "src", "tui.ts") } },
			{ cwd: plain },
		)) as { block?: boolean; reason?: string } | undefined;
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("must only be changed through a worktree");
	});

	describe("#620 F5 — the SHIPPED handler drives the matrix, not just the predicate (PR #627 review)", () => {
	// The handler resolves its scope from the module's own location, so "the cockpit" here is
	// THIS repository's main worktree — the real one, not the fixture (a separate repository by
	// construction, and therefore out of scope for the shipped handler).
	const durableRoot = dirname((PROTECTED_REPO as { commonGitDir: string }).commonGitDir);
	type Decision = { block?: boolean; reason?: string } | undefined;
	const write = async (path: string, cwd: string): Promise<Decision> => {
		const handler = handlers.get("tool_call");
		if (!handler) throw new Error("the guard registered no tool_call handler");
		return (await handler({ toolName: "write", input: { path } }, { cwd })) as Decision;
	};

	it("F1: a child in a LINKED WORKTREE cannot write the cockpit's src/ through the shipped handler", async () => {
		// `scratch` is a real linked worktree (on a feature branch) of the fixture repository —
		// the F1 shape: the child's own tree is scratch, and that must buy it nothing.
		expect(resolveTreeIdentity(scratch).clause).toBeNull();
		const result = await write(join(durableRoot, "src", "tui.ts"), scratch);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("must only be changed through a worktree");
	});

	it("F2: a child in a FOREIGN cwd cannot write the cockpit's src/ or presets/ through the shipped handler", async () => {
		expect(resolveTreeIdentity(foreignOutside).commonGitDir).not.toBe(PROTECTED);
		for (const target of [join(durableRoot, "src", "tui.ts"), join(durableRoot, "presets", "dev-agent.md")]) {
			const result = await write(target, foreignOutside);
			expect(result?.block, target).toBe(true);
		}
	});

	it("Q16: `.pi/extensions/**` is refused through the shipped handler while the rest of `.pi/` is allowed", async () => {
		const refused = await write(join(durableRoot, ".pi", "extensions", "worktree-guard", "index.ts"), plain);
		expect(refused?.block).toBe(true);
		const allowed = await write(join(durableRoot, ".pi", "skills", "worktree", "SKILL.md"), plain);
		expect(allowed?.block ?? false).toBe(false);
	});
});

	it("a child cwd in an unrelated directory cannot change the protected subject", async () => {
		const handler = handlers.get("tool_call");
		const target = join(cockpit, "src", "tui.ts");
		const fromPlain = (await handler?.({ toolName: "write", input: { path: target } }, { cwd: plain })) as
			| { block?: boolean }
			| undefined;
		const fromScratch = (await handler?.({ toolName: "write", input: { path: target } }, { cwd: scratch })) as
			| { block?: boolean }
			| undefined;
		// The fixture cockpit is not THIS repository's, so both are allowed — the point of the row
		// is that the two answers are the same, i.e. the cwd contributed nothing.
		expect(fromPlain?.block ?? false).toBe(fromScratch?.block ?? false);
	});
});

describe("F1/F2 — a scratch worktree may change its own protected surface", () => {
	it("F1/F2: relative src/, relative presets/ and the worktree's absolute src/ are all allowed", () => {
		expectAllowed("src/tui.ts", scratch);
		expectAllowed("presets/dev-agent.md", scratch);
		expectAllowed(join(scratch, "src", "tui.ts"), scratch);
	});
});

describe("F3/F4 — the cockpit's src/ is refused from a worktree session", () => {
	it("F3/F4: an absolute cockpit src/ path and ../brl-subagent-dev/src/… are refused", () => {
		expectRefused(join(cockpit, "src", "tui.ts"), scratch);
		expectRefused("../brl-subagent-dev/src/tui.ts", scratch);
	});
});

describe("F5 — a durable checkout may not change its own protected surface, and keeps its whitelist", () => {
	it("F5: the cockpit refuses its own src/ and presets/, and allows .development/ and .pi/skills/", () => {
		expectRefused("src/tui.ts", cockpit);
		expectRefused(join(cockpit, "src", "tui.ts"), cockpit);
		expectRefused("presets/dev-agent.md", cockpit);
		expectAllowed(".development/handoff/state.md", cockpit);
		// #620 Q16: `.pi/` is still whitelisted EXCEPT the guard's own directory.
		expectAllowed(".pi/skills/worktree/SKILL.md", cockpit);
	});

	it("#620 Q16: `.pi/extensions/**` is protected — the guard cannot let the agent rewrite the guard", () => {
		expectRefused(".pi/extensions/worktree-guard/index.ts", cockpit);
		expectRefused(join(cockpit, ".pi", "extensions", "worktree-guard", "index.ts"), cockpit);
		expectRefused(".pi/extensions/some-other-guard/index.ts", cockpit);
		// The narrowing is one directory, not `.pi/`: a vendor tree under `.pi/` stays allowed.
		expectAllowed(".pi/vendor/extensions/notes.ts", cockpit);
	});
});

describe("F6 — the name clause survives a detached or switched cockpit, in ITS OWN scope", () => {
	it("F6: a detached cockpit, a cockpit switched to feature/x, and a cockpit on dev under another name are refused in their own repository", () => {
		for (const tree of [detachedCockpit, switchedCockpit, otherNameOnDev]) {
			expectRefused("src/tui.ts", tree, resolveTreeIdentity(tree).commonGitDir as string);
		}
	});

	it("#620: from the project's scope those trees are somebody else's checkout — allowed", () => {
		for (const tree of [detachedCockpit, switchedCockpit, otherNameOnDev]) {
			expectAllowed(join(tree, "src", "tui.ts"), scratch);
		}
	});
});

describe("F7 — the structural clause: a main worktree is durable on any branch", () => {
	it("F7: the main worktree's src/ is refused, absolutely and relatively", () => {
		expectRefused("src/tui.ts", primary);
		expectRefused(join(primary, "src", "tui.ts"), primary);
	});

	it("F7: the linked worktree on main is durable through the branch, read from a RELATIVE gitdir", () => {
		expect(readFileSync(join(relativeGitdir, ".git"), "utf8")).toMatch(/^gitdir: [^/]/);
		expectRefused("src/tui.ts", relativeGitdir);
	});
});

describe("F8 — the decision follows the bytes that get written", () => {
	it("F8: symlinks resolve (leaf and directory), a whitelisted alias is allowed, and a dangling leaf keeps its own location", () => {
		expectRefused("leaf.ts", scratch);
		expectRefused(join(scratch, "leaf.ts"), scratch);
		expectRefused("linkdir/tui.ts", scratch);
		expectAllowed("alias.ts", cockpit);
		expectRefused(join(cockpit, "src", "dangling.ts"), cockpit);
		expectAllowed(join(scratch, "dangling.ts"), scratch);
	});
});

describe("F9 — a nested repository cannot launder and cannot spoil", () => {
	it("F9: a nested repo inside a scratch worktree is allowed, inside the cockpit it is refused", () => {
		expectAllowed(join(nestedInScratch, "src", "fixture.ts"), scratch);
		expectAllowed("src/fixture.ts", nestedInScratch);
		expectRefused(join(nestedInCockpit, "src", "fixture.ts"), cockpit);
		expectRefused(join(nestedInCockpit, "src", "fixture.ts"), scratch);
	});

	// The planted repo belongs to another repository, so a session inside it cannot launder the
	// cockpit either: the durable ANCESTOR (the cockpit) decides, whichever cwd the session has.
	it("F9: a session inside the planted repo is still judged by the protected ancestor", () => {
		expectRefused(join(nestedInCockpit, "src", "fixture.ts"), nestedInCockpit);
	});

	// The old F9 boundary said "a nested `git init` is a main worktree, so it is durable wherever it
	// sits". Scoped, it is durable in ITS own repository — which is the row here — and foreign
	// elsewhere.
	it("F9 boundary: a nested `git init` is refused in its own scope and allowed under ours", () => {
		expectRefused("src/fixture.ts", plainInitInScratch, resolveTreeIdentity(plainInitInScratch).commonGitDir as string);
		expectAllowed(join(plainInitInScratch, "src", "fixture.ts"), scratch);
	});
});

describe("Q12/#620 — durability is scoped to the PROTECTED repository", () => {
	it("a foreign repo on branch main OUTSIDE the protected repository is allowed", () => {
		expectAllowed(join(foreignOutside, "src", "tui.ts"), scratch);
		expectAllowed(join(foreignOutside, "src", "tui.ts"), cockpit);
		expectAllowed(join(foreignOutside, "presets", "dev-agent.md"), scratch);
	});

	it("when the protected repository IS that foreign repo, its structural clause still refuses its src/", () => {
		expectRefused("src/tui.ts", foreignOutside, resolveTreeIdentity(foreignOutside).commonGitDir as string);
	});

	it("the protected repository's main worktree is still refused from a session inside one of its linked worktrees", () => {
		expectRefused(join(primary, "src", "tui.ts"), scratch);
		expectRefused(join(primary, "src", "tui.ts"), cockpit);
	});

	it("an unresolvable PROTECTION SCOPE fails closed as could-not-classify, whatever the session resolves", () => {
		expectUnclassified("src/notes.ts", plain, null);
		expectUnclassified("src/tui.ts", scratch, null);
		// A session with no repository of its own is no longer a blind spot: the scope is the
		// protected repository, so the same row is an ordinary ALLOW for an out-of-tree target.
		expectAllowed(join(plain, "src", "notes.ts"), plain);
	});
});

describe("F10 — no repository above the target", () => {
	it("F10: a target outside every repository is allowed", () => {
		expectAllowed(join(plain, "src", "notes.ts"), scratch);
		expectAllowed(join(plain, "no-repo", "src", "notes.ts"), cockpit);
	});
});

describe("F11 — unresolvable metadata fails closed, with its own message", () => {
	it("F11: a .git with no gitdir: line, a gitdir: naming nothing, and an unreadable .git are all unclassifiable", () => {
		for (const tree of [brokenGit, missingGitdir, unreadableGit]) {
			// As the TARGET's metadata, from a session that resolves…
			expectUnclassified(join(tree, "src", "tui.ts"), scratch);
			// …and as the target of a RELATIVE path from inside it (the session anchors only the
			// path; the unreadable metadata is still the target tree's).
			expectUnclassified("src/tui.ts", tree);
		}
	});
});

describe("F12 — the whitelist is read on the durable tree's repo-relative path", () => {
	it("F12: .pi/, .github/ and templates/ are allowed even when src/ appears below them; plain src/ is not", () => {
		expectAllowed(".pi/vendor/src/preset.ts", cockpit);
		expectAllowed(".pi/brl-subagent/presets/dev-agent.md", cockpit);
		expectAllowed(".github/scripts/src/gate.ts", cockpit);
		expectAllowed("templates/src-note.md", cockpit);
		expectRefused("src/preset.ts", cockpit);
	});
});

describe("#620 F7/Q18 — the reminder composes with the protected root", () => {
	const reminderOf = async (ctx: unknown): Promise<string> => {
		const handler = handlers.get("before_agent_start");
		expect(handler).toBeDefined();
		const result = (await handler?.({}, ctx)) as { message?: { content?: string } } | undefined;
		return String(result?.message?.content ?? "");
	};

	it("#620 F7: a same-repository session gets the EXISTING sentence, byte-identical", async () => {
		const root = (PROTECTED_REPO as { root: string }).root;
		const content = await reminderOf({ cwd: root });
		expect(content).toBe(REMINDER);
	});

	it("#620 F7/Q18: a foreign session keeps that sentence AND names the protected root", async () => {
		const root = (PROTECTED_REPO as { root: string }).root;
		const content = await reminderOf({ cwd: scratch });
		expect(content.startsWith(REMINDER)).toBe(true);
		expect(content).toBe(REMINDER + foreignReminder(PROTECTED_REPO));
		expect(content).toContain("NOT the protected repository");
		expect(content).toContain(root);
	});

	it("#620: a session with NO repository is foreign too, and never reads as same-repository", async () => {
		const content = await reminderOf({ cwd: plain });
		expect(content).not.toBe(REMINDER);
		expect(content).toContain("NOT the protected repository");
	});

	it("#620: an unresolvable protected repository says so instead of naming a scope", () => {
		expect(foreignReminder(null)).toContain("could not be resolved");
	});
});

describe("the pure pieces the hook is built from", () => {
	it("pins the durable name list and the clause each fixture tree answers with", () => {
		expect(DURABLE_CHECKOUT_NAMES).toEqual(["brl-subagent", "brl-subagent-dev"]);
		expect(resolveTreeIdentity(primary)).toMatchObject({ clause: "main-worktree", error: null });
		expect(resolveTreeIdentity(cockpit)).toMatchObject({ clause: "branch", branch: "dev" });
		expect(resolveTreeIdentity(otherNameOnDev)).toMatchObject({ clause: "branch", branch: "dev" });
		expect(resolveTreeIdentity(relativeGitdir)).toMatchObject({ clause: "branch", branch: "main" });
		expect(resolveTreeIdentity(detachedCockpit)).toMatchObject({ clause: "name", branch: null });
		expect(resolveTreeIdentity(switchedCockpit)).toMatchObject({ clause: "name", branch: "feature/x" });
		expect(resolveTreeIdentity(scratch)).toMatchObject({ clause: null, branch: "fix/617-x" });
		expect(resolveTreeIdentity(nestedInCockpit)).toMatchObject({ clause: null, branch: "vendor/planted" });
	});

	it("gives every tree of one repository the same common gitdir, and a foreign repo its own", () => {
		const project = resolveTreeIdentity(primary).commonGitDir;
		expect(project).not.toBeNull();
		for (const tree of [cockpit, scratch, relativeGitdir]) {
			expect(resolveTreeIdentity(tree).commonGitDir, tree).toBe(project);
		}
		for (const tree of [nestedInScratch, nestedInCockpit, plainInitInScratch, foreignOutside, otherNameOnDev]) {
			expect(resolveTreeIdentity(tree).commonGitDir, tree).not.toBe(project);
		}
	});

	it("reports unreadable metadata as an error, and answers the predicate for explicit inputs", () => {
		for (const tree of [brokenGit, missingGitdir, unreadableGit]) {
			expect(resolveTreeIdentity(tree).error, tree).not.toBeNull();
			expect(resolveTreeIdentity(tree).clause, tree).toBeNull();
		}
		// One predicate, two inputs: the same target flips with the SCOPE alone.
		expect(isPathProtected("src/tui.ts", { sessionCwd: cockpit, protectedRepo: PROTECTED })).toBe(true);
		expect(isPathProtected("src/tui.ts", { sessionCwd: cockpit, protectedRepo: null })).toBe(true); // fail-closed
		expect(isPathProtected(join(cockpit, "src", "tui.ts"), { sessionCwd: scratch, protectedRepo: PROTECTED })).toBe(true);
		expect(isPathProtected(join(plain, "src", "notes.ts"), { sessionCwd: scratch, protectedRepo: PROTECTED })).toBe(false);
		expect(isPathProtected("src/tui.ts", { sessionCwd: scratch, protectedRepo: PROTECTED })).toBe(false);
	});
});

/** The install heuristic's table — the command text, and whether it is an install at a command position. */
const INSTALL_CASES: Array<[string, string, boolean]> = [
	["an echo banner containing 'npm install' is NOT an install", 'echo "=== 1. remove npm install ===" && pi remove npm:brl-subagent', false],
	["quoted words inside a larger command are NOT an install", 'echo "run npm ci later"', false],
	["plain npm ci IS an install", "npm ci", true],
	["npm install after && IS an install", "cd ../somewhere && npm install", true],
	["npm i after ; IS an install", "true; npm i", true],
	["an env-prefixed install IS an install", "CI=1 npm install", true],
	["a sudo-prefixed install IS an install", "sudo npm ci", true],
	["pnpm add IS an install", "pnpm add -D typebox", true],
	["npm run build is NOT an install", "npm run build", false],
	["npm test is NOT an install", "npm test", false],
	["the documented gap: an install inside an exec-string is not matched", 'bash -c "npm ci"', false],
];

describe("the install heuristic keeps its #215 behaviour", () => {
	it.each(INSTALL_CASES)("%s", (_name, command, expected) => {
		expect(isInstallCommand(command)).toBe(expected);
	});
});

describe("the symlink advice keeps its #215 behaviour", () => {
	it("a symlink into the shared tree gets the check-repo advice, a foreign one keeps --force-isolated", () => {
		const shared = mkdtempSync(join(tmpdir(), "guard-617-shared-"));
		const foreign = mkdtempSync(join(tmpdir(), "guard-617-foreign-"));
		try {
			symlinkSync(join(process.cwd(), "node_modules"), join(shared, "node_modules"));
			expect(blockReason("shared-fixture", shared)).toMatch(/check-repo\.sh/);
			symlinkSync(join(tmpdir(), "guard-617-nonexistent-target"), join(foreign, "node_modules"));
			expect(blockReason("foreign-fixture", foreign)).toMatch(/--force-isolated/);
		} finally {
			rmSync(shared, { recursive: true, force: true });
			rmSync(foreign, { recursive: true, force: true });
		}
	});
});
