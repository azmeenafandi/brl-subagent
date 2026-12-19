/**
 * worktree-guard — mechanically enforce rule #5 of the worktree framework:
 * "ALL code changes through a branch+worktree."
 *
 * INTERNAL dev-process tooling for the brl-subagent repo (issue #83).
 * Lives in .pi/extensions/ (TRACKED since #247 — not gitignored; pi project-local
 * auto-discovery, so it materializes in every worktree), NOT part of the shipped
 * extension — zero public-facing surface.
 *
 * What it does:
 *  1. tool_call block: intercepts write-tool calls (write/edit) whose target lands in the
 *     protected surface (`src/`, `presets/`) of a DURABLE checkout, and refuses them.
 *  2. before_agent_start: reminds the agent of the worktree rule.
 *
 * DURABLE vs SCRATCH (#617, brief `worktree-guard-durability`). A checkout tree is DURABLE
 * when a write there is a lasting change to the project, and SCRATCH when it is the
 * throwaway place rule #5 sends you. Durability is SCOPED to ONE repository (#620, ADR 0029):
 * the PROTECTED repository, resolved once at load from this module's own location — the
 * conductor's repository, which a background delegation passes in explicitly because the
 * child's `ctx.cwd` is model-chosen (#620 F1/F2: a child in a linked worktree wrote the
 * cockpit's `src/` by absolute path, and a child pointed at an unrelated project wrote this
 * repository's `src/`). The session's own repository is NOT the subject: the rule belongs to
 * THIS repository, so applying it to a foreign checkout would be the over-reach #620 Q12
 * rejected. Identity is therefore only ever evaluated for trees of the protected repository,
 * because the clauses below are also true of repositories that are not ours.
 *
 * Identity is resolved PER TREE, walking up from the target for `.git`, with no subprocess:
 *   a. `.git` is a DIRECTORY → the main worktree of the session's repository → durable;
 *   b. `.git` is a `gitdir:` FILE → read `<gitdir>/HEAD`:
 *        `ref: refs/heads/<branch>` with branch main|dev                → durable;
 *      (a detached HEAD is a bare sha and names no branch — clause c has to cover it);
 *   c. otherwise the tree's basename is in DURABLE_CHECKOUT_NAMES        → durable.
 * Everything else is scratch. The union is deliberate: each clause covers another's hole —
 * (a) survives a renamed main checkout, (b) covers a contributor's cockpit on `dev`, and
 * (c) survives the cockpit being detached or switched to a feature branch, where the branch
 * clause alone loses it (brief F4). The name list is the one environment fact, as a constant
 * reviewed beside the predicate that reads it (Q9).
 *
 * WHY THE CLAUSES ARE SCOPED. Read unscoped, all three are also TRUE of things that are none of
 * our business: a temp `git init` inside a scratch worktree is a main worktree (a), and an
 * unrelated repository whose default branch is `main` answers (b) — so the guard would refuse a
 * fixture repo or a foreign checkout, the same false-positive class #617 removes. "Durable"
 * means a lasting change to THIS project, so it needs THIS project's identity: the PROTECTED
 * repository is resolved ONCE, at load, from the guard's own module location (`import.meta.url`
 * → walk up for `.git` → read the common gitdir through the helpers below), falling back to
 * `process.cwd()` only when the module URL is unusable — never from `ctx.cwd`, which is the
 * model's to choose. Both sides are canonicalized with `realpath`. A tree is durable iff its
 * common gitdir is the protected repository's AND clause a, b or c holds. An unresolvable
 * protected repository makes the guard BLIND, so it fails closed with its own message (Q2/Q12)
 *
 * A target is protected iff ANY tree above its REAL path is durable IN THAT SCOPE — so the
 * cockpit's `src/` stays refused from a linked-worktree session (the structural clause, in
 * scope), our real main worktree stays refused from a worktree, and a `.git` planted inside the
 * cockpit cannot launder it (Q5). A foreign repository elsewhere, or nested in a scratch
 * worktree, is durable only through a durable ancestor of the PROTECTED repository — which is
 * none, so it is allowed. Symlinks are resolved to the path that actually gets written (F5),
 * and metadata that cannot be read or parsed fails CLOSED with its own message, so "the guard is
 * blind" never reads as "you broke a rule" (Q2). No repository above the PATH → not protected
 * (Q3: the scratch root's own safety is scratch-root.mjs's job, #509). No cache: HEAD moves and
 * trees nest (F6).
 *
 * Whitelist (deliberate, per #83 design): .development/, README.md, package.json,
 * package-lock.json, .pi/ (so the guard can't block the sync-extension ritual), .github/,
 * templates/, sync-extension.sh — evaluated on the DURABLE tree's repo-relative path (Q7: the
 * surface did not widen). ONE narrowing (#620 Q16): `.pi/extensions/**` is PROTECTED even though
 * `.pi/` is whitelisted — a guard cannot enforce a rule that lets the agent rewrite the guard
 * itself (F14). Guard changes are code changes: they go through a scratch worktree like `src/`.
 *
 * COVERAGE BOUNDARY: `bash` is checked for package-manager installs only (#106/#215); a
 * src/ write smuggled through a shell is not inspected, and a shell parser would be a new
 * false-positive surface (Q11). This is a tripwire for the habitual path, not a sandbox — the
 * registration-time handler check in `src/background-guard.ts` verifies the tripwire is ARMED,
 * it does not turn it into one.
 */

import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { fileURLToPath } from "url";

// Repo root = the directory containing this extension's parent chain.
// Extension runs with cwd = the project root when auto-discovered. Used by the install
// heuristic's advice only — the classifier below resolves the protected repository from THIS
// MODULE'S OWN LOCATION (#620), never from a cwd.
const REPO_ROOT = process.cwd();
const WORKTREE_ROOT = resolve(REPO_ROOT, ".."); // sibling worktrees the install scan looks at

// Package-manager install commands that mutate node_modules (issue #106).
// Matched only at a COMMAND POSITION — the start of a shell segment — so the
// same words inside quoted text or an echo banner are not treated as an
// install (friction `guard-false-positive`, issue #215). COVERAGE BOUNDARY:
// an install hidden inside an exec-string (`bash -c "npm ci"`) is NOT matched.
// Accepted: the guard exists to stop the direct install a conductor runs
// against a symlinked tree; a deliberate nested shell is out of scope. Keep
// this boundary current if the heuristic changes.
const INSTALL_AT_POSITION_RE =
	/^(?:sudo\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add|up|upgrade)\b/;

/** True when the command contains an install command at a shell command position. */
export function isInstallCommand(cmd: string): boolean {
	return cmd
		.split(/(?:&&|\|\||;|\n|\|)/)
		.some((segment) => INSTALL_AT_POSITION_RE.test(segment.trimStart()));
}

/**
 * True if the given dir's node_modules is a SYMLINK (the #100 trap: a bump
 * worktree prep'd without --force-isolated has a symlinked node_modules, and
 * npm install through it clobbers the cockpit's shared, pristine tree).
 */
function isSymlinkedNodeModules(dir: string): boolean {
	try {
		return lstatSync(join(dir, "node_modules")).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Block message for a symlinked node_modules (issue #215). When the symlink
 * targets the COCKPIT checkout's tree, the fix is to refresh that shared tree —
 * not to break the symlink — so the advice names the context-correct path;
 * `--force-isolated` remains the remedy only for a genuinely isolated bump
 * worktree (issue #100).
 */
export function blockReason(dirLabel: string, dirPath: string): string {
	const base = `worktree-guard: ${dirLabel}/node_modules is a SYMLINK to the cockpit's shared tree — an install here would clobber it (issue #100/#106).`;
	let link: string | null = null;
	try {
		link = readlinkSync(join(dirPath, "node_modules"));
	} catch {
		/* not a symlink — the caller checked; keep the generic advice */
	}
	const shared =
		link !== null && resolve(dirPath, link) === join(REPO_ROOT, "node_modules");
	if (shared) {
		return `${base} If the shared tree is merely STALE, refresh it in the COCKPIT: bash .pi/skills/worktree/check-repo.sh (it names the exact command). Re-prep with --force-isolated only if you intend an isolated dependency-bump worktree.`;
	}
	return `${base} Re-prep this worktree: worktree-prep.sh ${dirLabel} --force-isolated, then install.`;
}
const WHITELIST_PREFIXES = [
	".development/",
	"README.md",
	"package.json",
	"package-lock.json",
	".pi/",
	".github/",
	"templates/", // builtin template .md files are content, not code — editable
	"sync-extension.sh",
];
const PROTECTED_DIRS = ["src/", "presets/"];
/**
 * Protected even though an enclosing prefix is whitelisted (#620 Q16): the guard's own source
 * lives under `.pi/`, so leaving `.pi/extensions/` writable would let a model edit the rule it is
 * being judged by (F14). A hash pin in `package.json` would live in the same model-writable file
 * and therefore mean nothing; narrowing the surface is the only honest version.
 */
const PROTECTED_INSIDE_WHITELIST = [".pi/extensions/"];

/** Checkout basenames that are durable wherever they sit — the cockpit survives detach and a branch switch (F4). */
export const DURABLE_CHECKOUT_NAMES = ["brl-subagent", "brl-subagent-dev"];
/** Branches whose checkout is a release surface: a write there is durable, not scratch. */
const DURABLE_BRANCHES = ["main", "dev"];
const GITDIR_LINE_RE = /^gitdir:[ \t]*(.+?)[ \t]*$/m;
const BRANCH_REF_RE = /^ref:[ \t]*refs\/heads\/(.+)$/;
/** A detached HEAD is a bare object name; 7 is git's minimum abbreviation. */
const DETACHED_SHA_RE = /^[0-9a-f]{7,64}$/;

/** Why a tree is a durable CANDIDATE, and which repository it belongs to — pure data, so the matrix can
 * assert it. `clause` is the tree's OWN claim (a, b or c); it becomes durability only when
 * `commonGitDir` is the session's (Q12: a fixture repo on `main` is not our durable checkout). */
export type TreeIdentity = {
	readonly root: string;
	readonly clause: "main-worktree" | "branch" | "name" | null;
	readonly branch: string | null;
	/** `realpath` of the repository's COMMON gitdir — the identity two trees share iff they are one repo. */
	readonly commonGitDir: string | null;
	readonly error: string | null;
};

function identity(root: string, fields: Partial<Omit<TreeIdentity, "root">> = {}): TreeIdentity {
	return { root, clause: null, branch: null, commonGitDir: null, error: null, ...fields };
}

/** `realpath` of `path`, or the reason it cannot be canonicalized — two spellings of one repo must compare. */
function canonicalPath(path: string): { dir: string | null; error: string | null } {
	try {
		return { dir: realpathSync(path), error: null };
	} catch {
		return { dir: null, error: `cannot resolve ${path}` };
	}
}

/**
 * The COMMON gitdir of the repository whose worktree names `gitDir`: `<gitDir>/commondir` (its own
 * path relative to the gitdir) when that file exists, else the gitdir itself — a main worktree made
 * with `git init --separate-git-dir` has no commondir and is still the main worktree (brief F2).
 */
function readCommonGitDir(gitDir: string): { dir: string | null; error: string | null } {
	const commondirPath = join(gitDir, "commondir");
	let text: string;
	try {
		text = readFileSync(commondirPath, "utf8").trim();
	} catch (error) {
		// A missing commondir is the NORMAL shape for a main worktree; any other read failure is metadata
		// the guard cannot evaluate, and fail-closed is the contract there (Q2).
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return canonicalPath(gitDir);
		return { dir: null, error: `cannot read ${commondirPath}` };
	}
	if (text === "") return { dir: null, error: `${commondirPath} is empty` };
	return canonicalPath(isAbsolute(text) ? text : resolve(gitDir, text));
}

/** The branch HEAD names, or `null` for a detached HEAD; `error` when the link cannot be read or parsed. */
function readHead(gitDir: string): { branch: string | null; error: string | null } {
	const headPath = join(gitDir, "HEAD");
	let head: string;
	try {
		head = readFileSync(headPath, "utf8").trim();
	} catch {
		return { branch: null, error: `cannot read ${headPath}` };
	}
	const ref = BRANCH_REF_RE.exec(head);
	if (ref !== null) return { branch: ref[1].trim(), error: null };
	if (DETACHED_SHA_RE.test(head)) return { branch: null, error: null };
	return { branch: null, error: `${headPath} names neither a branch nor a commit` };
}

/**
 * The durability identity of the checkout rooted at `root` — the pure core of the classifier.
 * Pure with respect to history: it reads this tree's metadata and nothing else, so a nested
 * repo and its parent are independent answers (no root-keyed cache, F6).
 */
export function resolveTreeIdentity(root: string): TreeIdentity {
	const gitPath = join(root, ".git");
	let gitIsDirectory: boolean;
	try {
		gitIsDirectory = statSync(gitPath).isDirectory();
	} catch {
		return identity(root, { error: `cannot read ${gitPath}` });
	}
	// A directory IS the main worktree AND the common gitdir: no HEAD read tells us anything more.
	if (gitIsDirectory) {
		const common = canonicalPath(gitPath);
		if (common.dir === null) return identity(root, { error: common.error });
		return identity(root, { clause: "main-worktree", commonGitDir: common.dir });
	}
	let text: string;
	try {
		text = readFileSync(gitPath, "utf8");
	} catch {
		return identity(root, { error: `cannot read ${gitPath}` });
	}
	const match = GITDIR_LINE_RE.exec(text);
	if (match === null) return identity(root, { error: `${gitPath} has no gitdir: line` });
	// A `--relative-paths` worktree writes `gitdir: ../..`, so the target is relative to THIS tree.
	const gitDir = isAbsolute(match[1]) ? match[1] : resolve(root, match[1]);
	const common = readCommonGitDir(gitDir);
	if (common.dir === null) return identity(root, { error: common.error });
	const head = readHead(gitDir);
	if (head.error !== null) return identity(root, { error: head.error });
	if (head.branch !== null && DURABLE_BRANCHES.includes(head.branch)) {
		return identity(root, { clause: "branch", branch: head.branch, commonGitDir: common.dir });
	}
	if (DURABLE_CHECKOUT_NAMES.includes(basename(root))) {
		return identity(root, { clause: "name", branch: head.branch, commonGitDir: common.dir });
	}
	return identity(root, { branch: head.branch, commonGitDir: common.dir });
}

/**
 * Every checkout root at or above `from`, nearest first. `lstat`, not `exists`: a `.git`
 * that is a dangling symlink is still metadata, and the caller must fail closed on it
 * rather than read it as "no repository here" (Q2).
 */
function findTreeRoots(from: string): string[] {
	const roots: string[] = [];
	let dir = from;
	for (;;) {
		try {
			lstatSync(join(dir, ".git"));
			roots.push(dir);
		} catch {
			/* no checkout at this level */
		}
		const parent = dirname(dir);
		if (parent === dir) return roots;
		dir = parent;
	}
}

/**
 * The real path of `target`: `realpath` the deepest EXISTING ancestor and re-apply the
 * remaining segments lexically. A leaf symlink resolves — that is the file that gets
 * written (F5) — while a dangling leaf keeps its own lexical location, because there is no
 * destination to follow. One predicate, not two that must agree (Q8).
 */
function realTargetPath(target: string): string {
	const rest: string[] = [];
	let current = target;
	for (;;) {
		try {
			const real = realpathSync(current);
			return rest.length === 0 ? real : join(real, ...rest.slice().reverse());
		} catch {
			const parent = dirname(current);
			if (parent === current) return target; // no existing ancestor: classify lexically
			rest.push(basename(current));
			current = parent;
		}
	}
}

/** Where the checkout walk starts: the target itself when it is a directory, else its parent. */
function walkStart(realPath: string): string {
	try {
		return statSync(realPath).isDirectory() ? realPath : dirname(realPath);
	} catch {
		return dirname(realPath);
	}
}

function ruleViolation(target: string): string {
	return `worktree-guard: ${target} is under src/, presets/ or .pi/extensions/ of a durable checkout and must only be changed through a worktree (rule #5). Create a worktree: git worktree add -b fix/... ../brl-subagent-<branch> dev, then work there.`;
}

/** The classifier's answer: refusal and its message travel together, so no caller invents one from `null`. */
type Verdict = { protected: false } | { protected: true; message: string };

/**
 * The directory this module was loaded from, or `null` when the module URL is unusable (a
 * bundler that strips `import.meta`, a non-`file:` URL). The ONLY use is locating the protected
 * repository, so the caller's fallback is `process.cwd()`.
 */
function moduleDirectory(): string | null {
	try {
		const url = import.meta.url;
		if (typeof url !== "string" || !url.startsWith("file:")) return null;
		return dirname(fileURLToPath(url));
	} catch {
		return null;
	}
}

/**
 * The PROTECTED repository: the common gitdir of the checkout this module lives in, plus that
 * checkout's root (used only to name it in the reminder).
 *
 * Resolved ONCE, at load, from the guard's own location — never from `ctx.cwd`, which belongs to
 * the session the guard is judging (#620: a background child's cwd is model-chosen, so a scope
 * derived from it is a scope the model chooses). The common gitdir, not the root, is the
 * identity: every worktree of one repository answers the same value, so a guard loaded from a
 * linked worktree still protects the repository.
 *
 * `null` when the module URL is unusable AND `process.cwd()` resolves to no repository, or when
 * the metadata cannot be read: the classifier then fails closed on every target (Q2).
 */
function resolveProtectedRepo(): { root: string; commonGitDir: string } | null {
	const from = moduleDirectory() ?? process.cwd();
	const root = findTreeRoots(from)[0];
	if (root === undefined) return null;
	const tree = resolveTreeIdentity(root);
	if (tree.error !== null || tree.commonGitDir === null) return null;
	return { root, commonGitDir: tree.commonGitDir };
}

/** The repository this guard protects — see `resolveProtectedRepo`. Exported so tests pin the resolution. */
export const PROTECTED_REPO = resolveProtectedRepo();

/**
 * The common gitdir of the repository a directory belongs to, or the reason it cannot be read.
 * Used for ONE comparison — whether the reminder's "THIS repository" is the protected one — so it
 * is not a scope: it decides wording, never enforcement (Q18).
 */
function repositoryCommonGitDir(cwd: string): { dir: string | null; error: string | null } {
	const roots = findTreeRoots(cwd);
	if (roots.length === 0) return { dir: null, error: `no repository above ${cwd}` };
	const tree = resolveTreeIdentity(roots[0]);
	if (tree.error !== null) return { dir: null, error: tree.error };
	if (tree.commonGitDir === null) return { dir: null, error: `the repository at ${roots[0]} has no common gitdir` };
	return { dir: tree.commonGitDir, error: null };
}

/** A tree is durable IN THE PROTECTED SCOPE iff it is that repository and carries clause a, b or c. */
function isDurableInScope(tree: TreeIdentity, protectedCommon: string): boolean {
	return tree.clause !== null && tree.commonGitDir === protectedCommon;
}

/** Fail-closed refusal: the guard could not evaluate rule #5, which is not the same as a violation (Q2). */
function unclassifiable(target: string, reason: string): Verdict {
	return {
		protected: true,
		message: `worktree-guard: could not classify ${target}: ${reason} — refusing the write (fail-closed: rule #5 cannot be evaluated here).`,
	};
}

/**
 * Classify one write target against the PROTECTED repository. TWO INPUTS, ONE PREDICATE (#620):
 * `sessionCwd` only anchors a RELATIVE target (relative to the session, not to this extension's
 * checkout — #617's whole failure); `protectedRepo` is the conductor's common gitdir and is the
 * ONLY scope durability is judged in. A session whose own repository differs — or does not exist
 * — cannot move the subject: the protected repository is the subject, always.
 */
export function classifyTarget(target: string, sessionCwd: string, protectedRepo: string | null): Verdict {
	const real = realTargetPath(isAbsolute(target) ? resolve(target) : resolve(sessionCwd, target));
	// The scope comes FIRST: without the protected repository, nothing below can be called durable.
	if (protectedRepo === null) {
		return unclassifiable(target, "the protected repository could not be resolved from the guard's own location");
	}
	let unclassifiableReason: string | null = null;
	for (const root of findTreeRoots(walkStart(real))) {
		const tree = resolveTreeIdentity(root);
		if (tree.error !== null) {
			unclassifiableReason = tree.error;
			continue;
		}
		if (!isDurableInScope(tree, protectedRepo)) continue;
		// The whitelist is written in repo-relative terms, so it is read against the DURABLE
		// tree this target sits in — never against the absolute path (rule #9: a raw absolute
		// path would miss `.pi/` and then the `/presets/` substring test would wrongly catch
		// `.pi/brl-subagent/presets/…`).
		const rel = relative(root, real).split(sep).join("/");
		// #620 Q16: the narrowing is evaluated BEFORE the whitelist, or `.pi/` would swallow it.
		if (PROTECTED_INSIDE_WHITELIST.some((p) => rel.startsWith(p))) {
			return { protected: true, message: ruleViolation(target) };
		}
		if (WHITELIST_PREFIXES.some((w) => rel.startsWith(w))) continue;
		if (PROTECTED_DIRS.some((d) => rel.startsWith(d) || rel.includes("/" + d))) {
			return { protected: true, message: ruleViolation(target) };
		}
	}
	if (unclassifiableReason !== null) return unclassifiable(target, unclassifiableReason);
	return { protected: false };
}

/**
 * True when a write/edit to `target` must be refused. Exported as the predicate the matrix asks
 * directly; the hook refuses on `true`.
 *
 * Both inputs are injectable so the matrix can hold one fixed and vary the other — the property
 * #620 exists to prove (a child's cwd cannot move the protected subject). Defaults: the
 * module-resolved protected repository and `process.cwd()`.
 */
export function isPathProtected(
	target: string,
	options: { sessionCwd?: string; protectedRepo?: string | null } = {},
): boolean {
	const sessionCwd = options.sessionCwd ?? process.cwd();
	const protectedRepo = options.protectedRepo === undefined ? (PROTECTED_REPO?.commonGitDir ?? null) : options.protectedRepo;
	return classifyTarget(target, sessionCwd, protectedRepo).protected;
}

function extractTargets(toolName: string, input: Record<string, unknown>): string[] {
	const targets: string[] = [];
	const push = (v: unknown) => {
		if (typeof v === "string") targets.push(v);
	};
	if (toolName === "write" || toolName === "edit") {
		push(input.path);
	} else if (toolName === "bash") {
		const cmd = typeof input.command === "string" ? input.command : "";
		// Heuristic: capture file-path-ish args to write/edit/tee/redirect.
		// This is deliberately conservative — false negatives are fine (the
		// before_agent_start reminder + review ritual are the backstop); false
		// positives would be worse (blocking legitimate bash).
	}
	return targets;
}

export default function initWorktreeGuard(pi: {
	on: (event: string, handler: (event: any, ctx: any) => unknown) => void;
}) {
	// The marker means ARMED, not imported (PR #627 review, F2): it is written LAST,
	// after every handler below is registered. A factory that throws mid-registration,
	// or registers nothing this guard exists for, leaves no entry — so the conductor's
	// warning cannot be suppressed by a guard that would not actually enforce.
	//
	// The release is a COUNT decrement (`session_shutdown`), not a delete: several
	// instances can share this process, and `/reload` emits shutdown to the OLD runner
	// before the new load, so shutdown-then-load nets to unchanged. One flag per
	// instance, so a duplicate shutdown cannot release somebody else's registration.
	let released = false;
	pi.on("session_shutdown", async () => {
		if (released) return;
		released = true;
		releaseLoadedGuard();
	});
	pi.on("tool_call", async (event: any, ctx: any) => {
		if (!event || typeof event.toolName !== "string") return;
		// The session's directory, not this extension's: a relative target is relative to
		// where the agent is working, which is what #617 got wrong.
		const sessionCwd = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();

		// Issue #106: package-manager install through a symlinked node_modules
		// would clobber the cockpit's pristine tree (the #100 trap). This check runs
		// BEFORE the path-protection loop — the symlink targets must NOT go
		// through the classifier (a worktree's node_modules IS a legitimate symlink).
		if (event.toolName === "bash") {
			const cmd = typeof event.input?.command === "string" ? event.input.command : "";
			if (isInstallCommand(cmd)) {
				// Path 1: the guard's own cwd is a worktree with a symlinked
				// node_modules (covers bash running inside a bump worktree).
				// Path 2: the command cd's into a worktree sibling whose
				// node_modules is a symlink (covers `cd ../brl-subagent-x && npm i`
				// from the cockpit checkout).
				if (isSymlinkedNodeModules(process.cwd())) {
					return {
						block: true,
						reason: blockReason("this checkout", process.cwd()),
					};
				}
				const refs = cmd.match(/brl-subagent-[a-zA-Z0-9-]+/g) ?? [];
				for (const ref of refs) {
					if (isSymlinkedNodeModules(join(WORKTREE_ROOT, ref))) {
						return {
							block: true,
							reason: blockReason(ref, join(WORKTREE_ROOT, ref)),
						};
					}
				}
			}
		}

		for (const t of extractTargets(event.toolName, event.input ?? {})) {
			// ONE predicate, TWO inputs (#620): the session anchors a relative target; the
			// module-resolved protected repository is the ONLY scope. `ctx.cwd` never becomes
			// the subject — that was the whole hole.
			const verdict = classifyTarget(t, sessionCwd, PROTECTED_REPO?.commonGitDir ?? null);
			if (verdict.protected) return { block: true, reason: verdict.message };
		}
	});

	pi.on("before_agent_start", async (_event: any, ctx: any) => {
		// Reminder only — the tool_call block is the enforcement. The shape is pi's documented
		// message OBJECT (docs/extensions.md), not a bare string: a string is accepted and then
		// silently dropped (customType/content undefined → an empty custom entry, #621).
		// display: false — the text targets the model, not the human (docs/message-types.md).
		//
		// #620 Q18: "THIS repository" is only true when the session's repository IS the
		// protected one. A child pointed at a foreign checkout gets the same sentence plus one
		// naming the protected root, because an unqualified "THIS" would misstate the subject.
		const sessionCwd = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
		const sameRepository =
			PROTECTED_REPO !== null && repositoryCommonGitDir(sessionCwd).dir === PROTECTED_REPO.commonGitDir;
		return {
			message: {
				customType: "worktree-guard",
				content: sameRepository ? REMINDER : `${REMINDER}${foreignReminder(PROTECTED_REPO)}`,
				display: false,
			},
		};
	});

	// Every handler is registered — the guard is ARMED. Record it now, and only now.
	recordLoadedGuard();
}

/**
 * The reminder's existing sentence, byte-identical for a same-repository session (#620 F7): the
 * sentence is the contract #621 pinned, so it is a constant the matrix compares against rather
 * than a template that could drift by a character.
 */
export const REMINDER =
	"[worktree-guard] Remember: ALL changes to src/ or presets/ go through a SCRATCH worktree — a linked worktree on a branch that is not main/dev (git worktree add -b fix/... <path> dev). DURABLE checkouts of THIS repository are refused: its main worktree, any of its checkouts on main or dev, and any of its checkouts named brl-subagent or brl-subagent-dev. Whitelisted in a durable checkout: .development/, README.md, package.json, package-lock.json, .pi/, .github/, templates/, sync-extension.sh. Ready C2/C3 issue tickets follow the issue-as-spec fast path in .pi/skills/worktree/SKILL.md.";

/**
 * The one sentence a FOREIGN session adds (#620 Q18): it keeps the policy sentence above and
 * names the protected root, so "THIS repository" in it is never read as the model's own.
 */
export function foreignReminder(protectedRepo: { root: string; commonGitDir: string } | null): string {
	if (protectedRepo === null) {
		return " This session's own repository is not the protected repository, and the protected repository could not be resolved from the guard's own location — writes are judged fail-closed.";
	}
	return ` This session's own repository is NOT the protected repository: the policy above belongs to ${protectedRepo.root} (git dir ${protectedRepo.commonGitDir}), and the durable checkouts of THAT repository are refused from this session too.`;
}

// The loaded-guard marker (#620 Q14, F2 of the PR #627 review): a process-level
// Map of guard directory basename → LIVE registration count, the ONE channel from
// a loaded extension back to the conductor's start-up warning. The conductor side
// reads the same key in src/background-guard.ts — the literal is the contract
// between a shipped module and non-shipped process tooling, so it is documented on
// both sides rather than imported across that boundary.
//
// WHY A COUNT. One process can hold several instances of this guard (the
// conductor's own runtime plus one per background delegation, which loads it from
// an absolute path). A Set would be erased by the first instance to shut down — and
// `/reload` shuts the OLD runner down before the new load, so a Set would flicker
// empty at exactly the moment the conductor looks.
const LOADED_GUARDS_SYMBOL = Symbol.for("brl-subagent.loaded-guards");

/** The live counts map, or `null` when there is nothing to read (never a throw). */
function guardCounts(): Map<string, number> | null {
	const existing = (globalThis as Record<symbol, unknown>)[LOADED_GUARDS_SYMBOL];
	return existing instanceof Map ? (existing as Map<string, number>) : null;
}

/** The guard name this module registers under: its own directory basename. */
function guardName(): string | null {
	const dir = moduleDirectory();
	return dir === null ? null : basename(dir);
}

/**
 * Register this instance as ARMED: called as the LAST statement of the factory,
 * after both handlers (and the `session_shutdown` release) are registered, so a
 * marker entry always means "enforcement is wired", never "the module was
 * imported". A marker failure must never take the guard down (sensor, not fault).
 *
 * Exported so the matrix can pin the refcount without a live pi runtime.
 */
export function recordLoadedGuard(): void {
	const name = guardName();
	if (name === null) return;
	try {
		const global = globalThis as Record<symbol, unknown>;
		const existing = global[LOADED_GUARDS_SYMBOL];
		const counts = existing instanceof Map ? (existing as Map<string, number>) : new Map<string, number>();
		counts.set(name, (counts.get(name) ?? 0) + 1);
		global[LOADED_GUARDS_SYMBOL] = counts;
	} catch {
		/* the marker is a warning channel, never a hard dependency */
	}
}

/**
 * Release this instance's registration: called from the `session_shutdown`
 * handler (a reload emits it to the OLD runner before the new load, and a quit
 * emits it once). The entry is DELETED at zero so a guard that stops loading
 * cannot leave the conductor's warning silent forever.
 *
 * Exported beside {@link recordLoadedGuard} for the same reason.
 */
export function releaseLoadedGuard(): void {
	const name = guardName();
	if (name === null) return;
	try {
		const counts = guardCounts();
		if (counts === null) return;
		const next = (counts.get(name) ?? 0) - 1;
		if (next > 0) counts.set(name, next);
		else counts.delete(name);
	} catch {
		/* the marker is a warning channel, never a hard dependency */
	}
}
