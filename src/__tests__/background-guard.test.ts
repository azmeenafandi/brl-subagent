/**
 * The background guard (#620, brief `background-guard`; ADR 0029).
 *
 * WHY THIS FILE EXISTS. A background delegation builds its own resource loader with extension
 * discovery OFF (F1: no trust prompt, so nothing may be imported from the model's cwd), which
 * meant the repository's policy guard never loaded and rule #5 had no mechanical enforcement for
 * the DEFAULT dispatch shape. #620 restores it with a conductor-named, absolute, contained,
 * handler-verified extension — and each of those four words is a way to get it wrong, so each
 * has a row here:
 *
 *   F1/F2  a background child's cwd cannot buy it the protected repository's `src/` — not by
 *          being a linked worktree of this repo, not by being an unrelated project;
 *   F3     a missing / renamed / syntax-broken guard REFUSES the spawn, named, with no agent
 *          record and no run entry (a refusal that leaves a record is not a refusal);
 *   F4     a guard that loads but registers no `tool_call` (or no `before_agent_start`) handler
 *          refuses too — `reload()` never throws (F9), so "loaded" is not "armed";
 *   F5     a relative name, a `../` name, an absolute name and a symlink resolving out of the
 *          project are each refused BEFORE the loader is built (F5: a relative entry resolves
 *          against the loader's cwd — the CHILD's);
 *   F6     the guard's own source is no longer writable from a durable checkout;
 *   F8     absent / `"none"` changes nothing at all — no loader option, no warning, no guard.
 *
 * THE LOADER IS REAL. The spawn rows mock only `createAgentSession` (there is no provider here);
 * `DefaultResourceLoader` is the SDK's own class, so `reload()` really imports the extension, the
 * extension really registers its handlers, and `getExtensions()` really reports them. A mock that
 * reported "two handlers" would prove only that a mock can return an array (F9's silent-success
 * shape is exactly what a fake cannot catch).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempEnv } from "./fixtures/temp-lifecycle";

// ---------------------------------------------------------------------------
// The SDK seam: a real resource loader, a faked agent session.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	/** Every loader option bag `spawnBackgroundSession` built, in order. */
	loaderOptions: [] as Record<string, unknown>[],
	session: {
		sessionId: "bg-guard-session",
		setSessionName: vi.fn(),
		prompt: vi.fn().mockResolvedValue(undefined),
		abort: vi.fn().mockResolvedValue(undefined),
		steer: vi.fn().mockResolvedValue(undefined),
	},
}));

/** A per-run agent dir, so the real loader never touches the developer's `~/.pi/agent`. */
const agentDir = mkdtempSync(join(tmpdir(), "brl-bgguard-agent-"));
const fakePi = { appendEntry: vi.fn() };
const fakeCtx = {
	cwd: "",
	modelRegistry: { find: vi.fn().mockReturnValue({ provider: "anthropic", id: "claude-sonnet-4-5" }) },
};

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	class RecordingDefaultResourceLoader extends actual.DefaultResourceLoader {
		constructor(options: ConstructorParameters<typeof actual.DefaultResourceLoader>[0]) {
			super(options);
			mocks.loaderOptions.push(options as unknown as Record<string, unknown>);
		}
	}
	return {
		...actual,
		DefaultResourceLoader: RecordingDefaultResourceLoader,
		createAgentSession: mocks.createAgentSession,
		getAgentDir: () => agentDir,
		// An IN-MEMORY settings manager: the real one reads the developer's global settings,
		// and the real loader would then resolve (and clone) their installed packages — a
		// network call in a unit test. Empty settings mean no package sources at all, so the
		// loader's only extension source is the absolute path under test.
		SettingsManager: { create: () => actual.SettingsManager.inMemory({}) },
		// The SDK's SessionManager.create writes a real session file; the spawn seam only reads
		// the path for pruning, so a stub keeps this suite out of the session store entirely.
		SessionManager: { create: () => ({ getSessionFile: () => undefined }) },
	};
});

import {
	GUARD_DISABLED,
	LOADED_GUARDS_SYMBOL_KEY,
	REQUIRED_GUARD_HANDLERS,
	createGuardStartNotice,
	missingGuardWarning,
	readBackgroundGuard,
	readLoadedGuardCounts,
	readLoadedGuards,
	readRequiredGuard,
	resolveGuardPath,
	verifyGuardLoaded,
	type GuardLoaderView,
} from "../background-guard";
import { listPersistedAgents, spawnBackgroundSession } from "../session-manager";

// The guard under test — the REAL extension module, not a stub.
import initWorktreeGuard, {
	PROTECTED_REPO,
	REMINDER,
	classifyTarget,
	foreignReminder,
	resolveTreeIdentity,
} from "../../.pi/extensions/worktree-guard/index.ts";

const env = createTempEnv("brl-bgguard");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let base = "";
/** The conductor project: a real repo whose main worktree is a durable checkout. */
let conductor = "";
/** A durable checkout of the conductor's repository (a linked worktree on `dev`). */
let cockpit = "";
/** A linked worktree of the conductor's repository on a feature branch — the scratch shape. */
let scratchWorktree = "";
/** An unrelated project (its own repository) a child might be delegated into (F2). */
let unrelated = "";
/** A plain directory with no repository above it at all. */
let plain = "";

const GIT_ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "guard-620",
	GIT_AUTHOR_EMAIL: "guard-620@example.invalid",
	GIT_COMMITTER_NAME: "guard-620",
	GIT_COMMITTER_EMAIL: "guard-620@example.invalid",
};

function git(cwd: string, ...args: string[]): void {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} (in ${cwd}) exited ${result.status}: ${result.stderr}`);
	}
}

function initRepo(dir: string, branch: string): void {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", branch);
	git(dir, "commit", "-q", "--allow-empty", "-m", "init");
}

/** The guard module's own view of this repository — the scope every row is judged in. */
const CONDUCTOR_REPO = PROTECTED_REPO as { root: string; commonGitDir: string };

/** The conductor's protected scope, as a real git common gitdir of the fixture project. */
let fixtureProtected = "";

beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "bgguard-620-"));
	conductor = join(base, "conductor");
	initRepo(conductor, "feature/conductor");
	git(conductor, "branch", "dev");
	cockpit = join(base, "brl-subagent-dev");
	git(conductor, "worktree", "add", "-q", cockpit, "dev");
	scratchWorktree = join(base, "scratch-wt");
	git(conductor, "worktree", "add", "-q", "-b", "fix/child", scratchWorktree);
	unrelated = join(base, "unrelated-project");
	initRepo(unrelated, "main");
	plain = join(base, "plain");
	mkdirSync(join(plain, "src"), { recursive: true });
	for (const tree of [conductor, cockpit, scratchWorktree]) {
		mkdirSync(join(tree, "src"), { recursive: true });
		mkdirSync(join(tree, ".pi", "extensions", "worktree-guard"), { recursive: true });
		writeFileSync(join(tree, "src", "tui.ts"), "// fixture\n");
	}
	fixtureProtected = resolveTreeIdentity(conductor).commonGitDir ?? "";
	if (fixtureProtected === "") throw new Error("the fixture conductor has no common gitdir");
});

afterAll(() => {
	if (base !== "") rmSync(base, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	env.setUp();
	mocks.createAgentSession.mockReset();
	mocks.createAgentSession.mockImplementation(async () => ({ session: mocks.session }));
	mocks.loaderOptions.length = 0;
	fakePi.appendEntry.mockClear();
	mocks.session.prompt.mockClear();
});

afterEach(() => {
	// The marker is process-wide: a row that seeds it must not leak into the next one.
	delete (globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)];
});

/** A conductor project directory that names `guard` in its manifest (and one that does not). */
function projectNaming(guard: string | null): string {
	const dir = env.testCwd;
	mkdirSync(dir, { recursive: true });
	const section: Record<string, unknown> = { processChecks: true };
	if (guard !== null) section.backgroundGuard = guard;
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bgguard-fixture", "brl-subagent": section }));
	mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
	return dir;
}

/** Install a guard extension into `project`'s tree. `source` is written verbatim. */
function installGuard(project: string, name: string, source: string): string {
	const dir = join(project, ".pi", "extensions", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "index.ts"), source, "utf8");
	return join(dir, "index.ts");
}

/** A guard whose factory registers both handlers — the shape a real guard has. */
const GOOD_GUARD = `
export default function (pi) {
	pi.on("tool_call", async () => ({ block: true, reason: "fixture" }));
	pi.on("before_agent_start", async () => ({ message: { customType: "fixture", content: "x", display: false } }));
}
`;

// ---------------------------------------------------------------------------
// The setting's fold
// ---------------------------------------------------------------------------

describe("readRequiredGuard — one fold for the setting's `none` sentinel", () => {
	it("returns the name, and folds absent and \"none\" to null", () => {
		expect(readRequiredGuard(projectNaming("worktree-guard"))).toBe("worktree-guard");
		expect(readRequiredGuard(projectNaming(GUARD_DISABLED))).toBeNull();
		expect(readRequiredGuard(projectNaming(null))).toBeNull();
		// The reader itself is verbatim: the sentinel's meaning is the resolver's.
		expect(readBackgroundGuard(projectNaming(GUARD_DISABLED))).toBe(GUARD_DISABLED);
	});
});

// ---------------------------------------------------------------------------
// F5 — the name is not a path
// ---------------------------------------------------------------------------

describe("F5 — resolveGuardPath: a single component, resolved and contained", () => {
	it("resolves a real guard to its absolute realpath under the project root", () => {
		const project = projectNaming("worktree-guard");
		const installed = installGuard(project, "worktree-guard", GOOD_GUARD);
		const resolved = resolveGuardPath(project, "worktree-guard");
		expect(resolved).toBe(installed);
		expect(resolved.startsWith(resolve(project))).toBe(true);
	});

	it("refuses a relative name, a `..` name, separators and an absolute name — before any load", () => {
		const project = projectNaming("worktree-guard");
		for (const name of ["./worktree-guard", "../worktree-guard", "a/b", "..", ".", "/etc/passwd", "worktree-guard/index.ts"]) {
			expect(() => resolveGuardPath(project, name), name).toThrow(/background guard: brl-subagent\.backgroundGuard/);
			expect(() => resolveGuardPath(project, name), name).toThrow(/not a single path component/);
		}
	});

	it("refuses a missing guard, naming the setting, the name and the path it looked for", () => {
		const project = projectNaming("worktree-guard");
		let message = "";
		try {
			resolveGuardPath(project, "renamed-away");
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("background guard:");
		expect(message).toContain("brl-subagent.backgroundGuard");
		expect(message).toContain('"renamed-away"');
		expect(message).toContain(join(".pi", "extensions", "renamed-away", "index.ts"));
	});

	it("refuses a symlink that resolves OUT of the project root (containment, not spelling)", () => {
		const project = projectNaming("worktree-guard");
		const outside = mkdtempSync(join(tmpdir(), "bgguard-outside-"));
		writeFileSync(join(outside, "index.ts"), GOOD_GUARD, "utf8");
		try {
			mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
			symlinkSync(outside, join(project, ".pi", "extensions", "escaping"), "dir");
			expect(() => resolveGuardPath(project, "escaping")).toThrow(/OUTSIDE the project root/);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("refuses a guard resolving to a SIBLING of the project root — the `sep` anchor, pinned (F4)", () => {
		// The mutation that stayed green before the PR #627 review: `startsWith(realRoot)`
		// instead of `startsWith(realRoot + sep)`. `<root>-evil` shares the bare prefix, so
		// this row is the one that must fail under that mutation (verified by hand, and
		// reported in the PR's evidence).
		const project = projectNaming("worktree-guard");
		const realRoot = realpathSync(project);
		const sibling = `${realRoot}-evil`;
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(sibling, "index.ts"), GOOD_GUARD, "utf8");
		try {
			symlinkSync(sibling, join(project, ".pi", "extensions", "evil-sibling"), "dir");
			expect(() => resolveGuardPath(project, "evil-sibling")).toThrow(/OUTSIDE the project root/);
		} finally {
			rmSync(sibling, { recursive: true, force: true });
		}
	});

	it("refuses a guard whose entry point is a directory", () => {
		const project = projectNaming("worktree-guard");
		mkdirSync(join(project, ".pi", "extensions", "dir-entry", "index.ts"), { recursive: true });
		expect(() => resolveGuardPath(project, "dir-entry")).toThrow(/is not a file/);
	});
});

// ---------------------------------------------------------------------------
// F3/F4 — "required" means verified, not merely loaded
// ---------------------------------------------------------------------------

/** A loader view assembled by hand — the shapes `verifyGuardLoaded` must tell apart. */
function loaderView(reported: {
	extensions?: Array<{ path?: string; handlers?: Map<string, unknown[]> }>;
	errors?: Array<{ path: string; error: string }>;
}): GuardLoaderView {
	return { getExtensions: () => reported };
}

describe("F3/F4 — verifyGuardLoaded tells four shapes apart", () => {
	const guardPath = "/project/.pi/extensions/worktree-guard/index.ts";

	it("accepts a guard that loaded, advertising the path, with both handlers registered", () => {
		const handlers = new Map<string, unknown[]>([
			["tool_call", [() => undefined]],
			["before_agent_start", [() => undefined]],
		]);
		expect(() =>
			verifyGuardLoaded(loaderView({ extensions: [{ path: guardPath, handlers }] }), guardPath),
		).not.toThrow();
	});

	it("refuses a loader error for the guard file (F3: the syntax-broken shape)", () => {
		expect(() =>
			verifyGuardLoaded(loaderView({ extensions: [], errors: [{ path: guardPath, error: "Unexpected token" }] }), guardPath),
		).toThrow(/FAILED TO LOAD: Unexpected token/);
	});

	it("ignores an error for some OTHER path — only the named guard is required", () => {
		const handlers = new Map<string, unknown[]>([
			["tool_call", [() => undefined]],
			["before_agent_start", [() => undefined]],
		]);
		expect(() =>
			verifyGuardLoaded(
				loaderView({
					extensions: [{ path: guardPath, handlers }],
					errors: [{ path: "/elsewhere/index.ts", error: "some other extension broke" }],
				}),
				guardPath,
			),
		).not.toThrow();
	});

	it("refuses an absent extension — the loader silently skipped it", () => {
		expect(() => verifyGuardLoaded(loaderView({ extensions: [] }), guardPath)).toThrow(/did not load it as an extension/);
	});

	it("refuses a missing handler, naming which one (F4)", () => {
		const onlyTool = new Map<string, unknown[]>([["tool_call", [() => undefined]]]);
		expect(() => verifyGuardLoaded(loaderView({ extensions: [{ path: guardPath, handlers: onlyTool }] }), guardPath)).toThrow(
			/no before_agent_start handler/,
		);
		const onlyReminder = new Map<string, unknown[]>([["before_agent_start", [() => undefined]]]);
		expect(() =>
			verifyGuardLoaded(loaderView({ extensions: [{ path: guardPath, handlers: onlyReminder }] }), guardPath),
		).toThrow(/no tool_call handler/);
		const emptyHandlers = new Map<string, unknown[]>([["tool_call", []], ["before_agent_start", []]]);
		expect(() =>
			verifyGuardLoaded(loaderView({ extensions: [{ path: guardPath, handlers: emptyHandlers }] }), guardPath),
		).toThrow(/no tool_call and no before_agent_start handler/);
	});

	it("names the setting in every refusal", () => {
		for (const view of [loaderView({ extensions: [] }), loaderView({ extensions: [], errors: [{ path: guardPath, error: "boom" }] })]) {
			expect(() => verifyGuardLoaded(view, guardPath)).toThrow(/^background guard: brl-subagent\.backgroundGuard/);
		}
	});

	it("pins the two handlers a required guard must register", () => {
		expect([...REQUIRED_GUARD_HANDLERS]).toEqual(["tool_call", "before_agent_start"]);
	});
});

// ---------------------------------------------------------------------------
// The REAL loader seam (F3/F4 without a fake): noExtensions stays on
// ---------------------------------------------------------------------------

describe("the real DefaultResourceLoader seam — one absolute entry, noExtensions untouched", () => {
	/** Build the SDK's OWN loader exactly as the spawn seam does, and reload it. */
	async function loadReal(project: string, guardPath: string) {
		const sdk = await import("@earendil-works/pi-coding-agent");
		const loader = new sdk.DefaultResourceLoader({
			cwd: project,
			agentDir,
			settingsManager: sdk.SettingsManager.create(project),
			noExtensions: true,
			noSkills: true,
			additionalExtensionPaths: [guardPath],
		});
		await loader.reload();
		return loader;
	}

	it("loads the REAL worktree-guard extension under noExtensions and verifies both handlers", async () => {
		const project = projectNaming("worktree-guard");
		// The repository's own guard, copied to the fixture project's extension directory: the
		// factory is the shipped one, so the handlers are the shipped ones.
		const source = join(CONDUCTOR_REPO.root, ".pi", "extensions", "worktree-guard", "index.ts");
		const guardPath = installGuard(project, "worktree-guard", readFileSync(source, "utf8"));
		const loader = await loadReal(project, guardPath);
		const reported = loader.getExtensions();
		// F9's checked fact: `reload()` does not throw on failure, so these are what "loaded" means.
		expect(reported.errors ?? []).toEqual([]);
		expect(reported.extensions.length).toBe(1);
		expect(() => verifyGuardLoaded(loader, guardPath)).not.toThrow();
	});

	it("a syntax-broken guard fails the SAME seam, reported as an error and refused by name", async () => {
		const project = projectNaming("worktree-guard");
		const guardPath = installGuard(project, "worktree-guard", "export default function ( { this is not TypeScript\n");
		const loader = await loadReal(project, guardPath);
		// Either the loader reports the failure, or it loads nothing — both are refusals, and the
		// row asserts the seam's own answer rather than a guessed one.
		expect(() => verifyGuardLoaded(loader, guardPath)).toThrow(/^background guard: brl-subagent\.backgroundGuard/);
	});

	it("a guard that loads but registers nothing is refused — live, not simulated (F4)", async () => {
		const project = projectNaming("worktree-guard");
		const guardPath = installGuard(
			project,
			"worktree-guard",
			'export default function (pi) { pi.on("session_start", async () => undefined); }\n',
		);
		const loader = await loadReal(project, guardPath);
		expect(() => verifyGuardLoaded(loader, guardPath)).toThrow(/no tool_call/);
	});

	it("F2: a factory that throws mid-registration leaves NO marker entry — armed, not imported", async () => {
		const project = projectNaming("worktree-guard");
		const guardPath = installGuard(
			project,
			"worktree-guard",
			'export default function (pi) {\n\tpi.on("tool_call", async () => undefined);\n\tthrow new Error("registration exploded");\n}\n',
		);
		const loader = await loadReal(project, guardPath);
		// The loader reports the failure…
		expect(() => verifyGuardLoaded(loader, guardPath)).toThrow(/^background guard: brl-subagent\.backgroundGuard/);
		// …and the marker stays silent: the factory never reached its last statement, so the
		// conductor's warning must not treat this guard as armed.
		expect(readLoadedGuardCounts().has("worktree-guard")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Spawn rows — the refusal is PRE-SPAWN
// ---------------------------------------------------------------------------

/** Drive one refused spawn and hand back its message (the pipeline turns the throw into text). */
async function refusedSpawn(conductorCwd: string): Promise<string> {
	try {
		await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: conductorCwd } as never, { task: "do the thing" });
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("the spawn was expected to be REFUSED, but it returned an agent");
}

/**
 * The run directories a spawn created under this suite's throwaway scratch root.
 * A refusal must leave the whole `runs/` tree absent, not merely empty — F3 of the
 * PR #627 review: `prepareRunScratch` used to run before the guard was verified, so
 * a refused spawn left an orphan `runs/<uuid>/`.
 */
function runDirs(): string[] {
	try {
		return readdirSync(join(env.scratchRoot, "runs"));
	} catch {
		return [];
	}
}

describe("F3/F4/F5 — a refused spawn leaves no agent record and no run entry", () => {
	it("F3: the named guard is missing → refused, named, nothing recorded", async () => {
		const project = projectNaming("worktree-guard");
		const message = await refusedSpawn(project);
		expect(message).toContain("background guard:");
		expect(message).toContain("does not exist");
		expect(listPersistedAgents()).toEqual([]);
		expect(fakePi.appendEntry).not.toHaveBeenCalled();
		expect(mocks.createAgentSession).not.toHaveBeenCalled();
	});

	it("F3: a syntax-broken guard → refused, with the loader's own reason", async () => {
		const project = projectNaming("worktree-guard");
		installGuard(project, "worktree-guard", "export default function ( { nope\n");
		const message = await refusedSpawn(project);
		expect(message).toMatch(/^background guard: brl-subagent\.backgroundGuard/);
		expect(message).toMatch(/FAILED TO LOAD|did not load it as an extension/);
		expect(listPersistedAgents()).toEqual([]);
		expect(fakePi.appendEntry).not.toHaveBeenCalled();
		expect(mocks.createAgentSession).not.toHaveBeenCalled();
		// F3 of the PR #627 review: verification runs BEFORE the scratch seam, so the
		// refusal leaves no `runs/<uuid>` directory either.
		expect(runDirs()).toEqual([]);
	});

	it("F4: a guard with no tool_call handler → refused, naming the missing handler", async () => {
		const project = projectNaming("worktree-guard");
		installGuard(
			project,
			"worktree-guard",
			'export default function (pi) { pi.on("before_agent_start", async () => ({ message: { customType: "g", content: "x", display: false } })); }\n',
		);
		const message = await refusedSpawn(project);
		expect(message).toContain("no tool_call handler");
		expect(listPersistedAgents()).toEqual([]);
		expect(fakePi.appendEntry).not.toHaveBeenCalled();
		// The same ordering guarantee as the syntax-broken row: a handler-less guard is
		// refused before any run directory exists.
		expect(runDirs()).toEqual([]);
	});

	it("F4: a guard with no before_agent_start handler → refused, naming that one", async () => {
		const project = projectNaming("worktree-guard");
		installGuard(project, "worktree-guard", 'export default function (pi) { pi.on("tool_call", async () => undefined); }\n');
		const message = await refusedSpawn(project);
		expect(message).toContain("no before_agent_start handler");
		expect(listPersistedAgents()).toEqual([]);
	});

	it("F5: a `../` name and a symlink escaping the project are refused before the loader exists", async () => {
		const escaping = projectNaming("../outside-guard");
		let message = await refusedSpawn(escaping);
		expect(message).toContain("not a single path component");
		expect(mocks.loaderOptions).toEqual([]);

		const symlinked = projectNaming("escaping");
		const outside = mkdtempSync(join(tmpdir(), "bgguard-outside-"));
		writeFileSync(join(outside, "index.ts"), GOOD_GUARD, "utf8");
		try {
			symlinkSync(outside, join(symlinked, ".pi", "extensions", "escaping"), "dir");
			message = await refusedSpawn(symlinked);
			expect(message).toContain("OUTSIDE the project root");
			expect(mocks.loaderOptions).toEqual([]);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
		expect(listPersistedAgents()).toEqual([]);
		expect(fakePi.appendEntry).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// F8 — absent or "none" changes nothing at all
// ---------------------------------------------------------------------------

describe("F8 — an absent or `none` setting leaves the loader exactly as it was", () => {
	const spawnUnguarded = async (guard: string | null) => {
		const project = projectNaming(guard);
		await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: project } as never, { task: "do the thing" });
		expect(mocks.loaderOptions).toHaveLength(1);
		return mocks.loaderOptions[0];
	};

	it("F8: no `additionalExtensionPaths` key at all when the field is absent", async () => {
		const options = await spawnUnguarded(null);
		expect("additionalExtensionPaths" in options).toBe(false);
		// The blanket switches are untouched: nothing is discovered from the child's cwd.
		expect(options.noExtensions).toBe(true);
		expect(options.noSkills).toBe(true);
	});

	it("F8: no key for the `none` sentinel either", async () => {
		const options = await spawnUnguarded(GUARD_DISABLED);
		expect("additionalExtensionPaths" in options).toBe(false);
	});

	it("F8/Q14: neither project produces a warning (the machinery is invisible without opt-in)", () => {
		expect(missingGuardWarning(projectNaming(null))).toBeNull();
		expect(missingGuardWarning(projectNaming(GUARD_DISABLED))).toBeNull();
	});

	it("F8: an opted-in project with a LOADED guard carries exactly one absolute entry and spawns", async () => {
		const project = projectNaming("worktree-guard");
		const installed = installGuard(project, "worktree-guard", GOOD_GUARD);
		await spawnBackgroundSession(fakePi as never, { ...fakeCtx, cwd: project } as never, { task: "do the thing" });
		const options = mocks.loaderOptions[0];
		expect(options.noExtensions).toBe(true);
		expect(options.noSkills).toBe(true);
		expect(options.additionalExtensionPaths).toEqual([installed]);
		// F5: the entry is absolute, or the loader would resolve it against the CHILD's cwd.
		expect((options.additionalExtensionPaths as string[])[0].startsWith("/")).toBe(true);
		expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
		// Coverage for the refusal rows' "nothing was recorded" claim (Rule 19): the SAME
		// accessors DO see a spawn's record and run entry, so their emptiness above is a
		// fact about the refusal, not about a blind assertion.
		expect(listPersistedAgents()).toHaveLength(1);
		expect(fakePi.appendEntry).toHaveBeenCalled();
		// …and the positive control for the F3 run-directory rows: a successful spawn DOES
		// create exactly one `runs/<uuid>`, so their emptiness is the ordering, not a blind spot.
		expect(runDirs()).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// F8/Q14 — the conductor-start warning
// ---------------------------------------------------------------------------

describe("F8/Q14 — the conductor-start warning fires ONCE, only when it should", () => {
	it("warns once when the setting names a guard the process never armed", () => {
		const project = projectNaming("worktree-guard");
		const notice = createGuardStartNotice();
		const first = notice(project);
		expect(first).toContain("brl-subagent.backgroundGuard");
		expect(first).toContain('"worktree-guard"');
		// F1 of the PR #627 review: the consequence must be the TRUE one. Background
		// delegations load the guard explicitly, so they are NOT refused; what is missing
		// is this conductor's own enforcement. The old wording ("every background
		// delegation … REFUSED") was falsified by two live probes.
		expect(first).toContain("THIS conductor session is not guarded");
		expect(first).toContain("Background delegations are still guarded");
		expect(first).toContain("loads .pi/extensions/worktree-guard/index.ts explicitly");
		expect(first).toContain("trust this project");
		expect(first).not.toContain("REFUSED");
		// One flag, no repeats — the second session_start says nothing.
		expect(notice(project)).toBeNull();
	});

	it("is silent with process checks off, even when a guard is named and missing", () => {
		const dir = env.testCwd;
		writeFileSync(join(dir, "package.json"), JSON.stringify({ "brl-subagent": { backgroundGuard: "worktree-guard" } }));
		expect(missingGuardWarning(dir)).toBeNull();
	});

});

// ---------------------------------------------------------------------------
// F2 — the marker a warning reads: a refcount of ARMED instances
// ---------------------------------------------------------------------------

describe("F2 — the loaded-guard marker counts armed instances", () => {
	it("is silent when the guard is in the loaded-guard marker", () => {
		const project = projectNaming("worktree-guard");
		(globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)] = new Map([["worktree-guard", 1]]);
		expect(readLoadedGuards().has("worktree-guard")).toBe(true);
		expect(missingGuardWarning(project)).toBeNull();
	});

	it("is silent while the guard's count is positive, and fires again at zero (F2)", () => {
		const project = projectNaming("worktree-guard");
		const marker = (globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)];
		expect(marker).toBeUndefined();
		expect(missingGuardWarning(project)).not.toBeNull();
		(globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)] = new Map([["worktree-guard", 2]]);
		expect(readLoadedGuardCounts().get("worktree-guard")).toBe(2);
		expect(missingGuardWarning(project)).toBeNull();
		(globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)] = new Map([["worktree-guard", 0]]);
		expect(missingGuardWarning(project)).not.toBeNull();
	});

	it("reads an absent or foreign marker as empty, never as a throw", () => {
		expect([...readLoadedGuards()]).toEqual([]);
		expect([...readLoadedGuardCounts()]).toEqual([]);
		(globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)] = "not a map";
		expect([...readLoadedGuards()]).toEqual([]);
		// A Map is the shape, but a foreign writer may leave junk in it: a non-positive or
		// non-numeric count names no armed guard, and must not make the reader throw.
		(globalThis as Record<symbol, unknown>)[Symbol.for(LOADED_GUARDS_SYMBOL_KEY)] = new Map<unknown, unknown>([
			["worktree-guard", "two"],
			[42, 1],
			["other-guard", 0],
		]);
		expect([...readLoadedGuards()]).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// F1/F2/F6 — the child's cwd cannot move the protected subject
// ---------------------------------------------------------------------------

describe("F1/F2/F6 — a background child's cwd buys nothing", () => {
	it("F1: a child in a linked worktree of the repo writing the durable cockpit's src/ is refused", () => {
		const verdict = classifyTarget(join(cockpit, "src", "tui.ts"), scratchWorktree, fixtureProtected);
		expect(verdict.protected).toBe(true);
		if (verdict.protected) expect(verdict.message).toContain("must only be changed through a worktree");
	});

	it("F2: a child in an UNRELATED project writing the protected repo's src/ is refused", () => {
		const verdict = classifyTarget(join(cockpit, "src", "tui.ts"), unrelated, fixtureProtected);
		expect(verdict.protected).toBe(true);
		// …and from a directory with no repository at all.
		expect(classifyTarget(join(cockpit, "src", "tui.ts"), plain, fixtureProtected).protected).toBe(true);
	});

	it("F6: a child rewriting the guard's own source in a durable checkout is refused", () => {
		const verdict = classifyTarget(".pi/extensions/worktree-guard/index.ts", cockpit, fixtureProtected);
		expect(verdict.protected).toBe(true);
		// The rest of `.pi/` stays whitelisted — the narrowing is one directory, not the tree.
		expect(classifyTarget(".pi/skills/worktree/SKILL.md", cockpit, fixtureProtected).protected).toBe(false);
	});

	it("F1/F2: the scratch worktree's OWN src/ is still the sanctioned place for changes", () => {
		expect(classifyTarget("src/tui.ts", scratchWorktree, fixtureProtected).protected).toBe(false);
	});

	it("F9: the foreground path is unchanged — the module-resolved scope is the same repository", () => {
		// F9 of the brief: foreground sessions resolve the module's own checkout and their cwd to
		// the same repository, so every row of the existing matrix keeps its verdict.
		expect(classifyTarget("src/tui.ts", CONDUCTOR_REPO.root, CONDUCTOR_REPO.commonGitDir).protected).toBe(
			classifyTarget("src/tui.ts", CONDUCTOR_REPO.root, PROTECTED_REPO?.commonGitDir ?? null).protected,
		);
	});
});

// ---------------------------------------------------------------------------
// F7 — the reminder at the seam
// ---------------------------------------------------------------------------

describe("F7 — the reminder composes, and only when the repositories differ", () => {
	const reminder = async (cwd: string): Promise<string> => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		initWorktreeGuard({ on: (event, handler) => handlers.set(event, handler) });
		const result = (await handlers.get("before_agent_start")?.({}, { cwd })) as { message?: { content?: string } };
		return String(result?.message?.content ?? "");
	};

	it("F7: a session in the protected repository gets the existing sentence byte-identical", async () => {
		expect(await reminder(CONDUCTOR_REPO.root)).toBe(REMINDER);
	});

	it("F7: a foreign session keeps that sentence and names the protected root", async () => {
		const content = await reminder(unrelated);
		expect(content.startsWith(REMINDER)).toBe(true);
		expect(content).toBe(REMINDER + foreignReminder(PROTECTED_REPO));
		expect(content).toContain(CONDUCTOR_REPO.root);
	});
});

// ---------------------------------------------------------------------------
// F2 (review) — the marker is a REFCOUNT of ARMED instances
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// F5 (review) — the shipped handler drives the scope rows, not just the predicate
// ---------------------------------------------------------------------------

describe("#620 F5 — the SHIPPED handler drives the matrix (PR #627 review)", () => {
	// The handler resolves its scope from the module's own location, so "the cockpit" here is
	// THIS repository's main worktree — the real one, not the fixture (a separate repository by
	// construction, and therefore out of scope for the shipped handler).
	const durableRoot = dirname(CONDUCTOR_REPO.commonGitDir);
	type Decision = { block?: boolean; reason?: string } | undefined;
	const write = async (path: string, cwd: string): Promise<Decision> => {
		const captured = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		initWorktreeGuard({ on: (event, handler) => captured.set(event, handler) });
		const handler = captured.get("tool_call");
		if (!handler) throw new Error("the guard registered no tool_call handler");
		return (await handler({ toolName: "write", input: { path } }, { cwd })) as Decision;
	};

	it("F1: a child in a LINKED WORKTREE cannot write the cockpit's src/ through the shipped handler", async () => {
		// `scratchWorktree` is a real linked worktree (on a feature branch) of the fixture
		// repository — the F1 shape: the child's own tree is scratch, and it buys it nothing.
		expect(resolveTreeIdentity(scratchWorktree).clause).toBeNull();
		const result = await write(join(durableRoot, "src", "tui.ts"), scratchWorktree);
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("must only be changed through a worktree");
	});

	it("F2: a child in a FOREIGN cwd cannot write the cockpit's src/ or presets/ through the shipped handler", async () => {
		expect(resolveTreeIdentity(unrelated).commonGitDir).not.toBe(CONDUCTOR_REPO.commonGitDir);
		for (const target of [join(durableRoot, "src", "tui.ts"), join(durableRoot, "presets", "dev-agent.md")]) {
			const result = await write(target, unrelated);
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
