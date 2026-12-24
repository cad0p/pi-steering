// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `when.isFirstCommit` predicate handler for the git plugin.
 *
 * The one fact `no-main-commit` needs to let a brand-new project's very
 * first commit onto `main` without opening a hole for the commits after it:
 * "running this command would create this repository's first commit".
 *
 * TRUE only when EVERY clause below holds. Anything unreadable is
 * `"unknown"` (the rule body projects it as `"block"`, so a doubt refuses the
 * exemption, never grants it):
 *
 *   - the command carries no `--amend` (an amended commit is never a first
 *     commit, whatever the repository looks like);
 *   - no repository-selecting environment (see
 *     {@link REPOSITORY_ENV_KEYS}) — prefix or in-chain `export`: the argv
 *     scan cannot see where those send the commit, so the repository is
 *     unknown, not the session's;
 *   - the repository is the one `branch` reads (`effectiveGitRepository`,
 *     shared so both leaves judge the SAME repository): a plain non-bare
 *     working tree (`--is-bare-repository` is `false`, `--is-inside-work-tree`
 *     is `true`);
 *   - it is not a shallow clone;
 *   - it is not a LINKED worktree or another `.git`-file checkout: its git dir
 *     and its common dir must be the same path;
 *   - no commit is reachable from ANY ref (`rev-list --all --count` is `0`), so
 *     a branch, tag or remote-tracking ref left behind still counts as
 *     history — including the "repository with commits that looks empty"
 *     shapes: another `git -C` target, an orphan branch named `main`, or refs
 *     deleted with `update-ref -d`;
 *   - `HEAD` does not resolve (`rev-parse --verify --quiet HEAD` exits 1), so a
 *     detached commit `--all` cannot reach still counts;
 *   - `HEAD` has no reflog (`reflog exists HEAD` exits 1). `git init` writes
 *     none, `.git/logs` appears only with the first ref event, and `git add`
 *     writes none — but every commit, checkout and `update-ref` does, so this
 *     is the clause that sees a repository whose refs were deleted after it
 *     had commits;
 *   - the repository has no remote at all (`git remote` is empty). A clone —
 *     of an empty repository included — answers with an `origin`, and a
 *     project that already has one is a project that already has a history
 *     elsewhere: seed it instead of committing here (see
 *     `no-main-commit-github`).
 *
 * Costs, fail-closed direction: on a healthy repository the clauses short
 * before the last one; a read that fails (non-zero the scan could not
 * classify, timeout, spawn error) is `"unknown"`, never `false`, because
 * `false` would read as "the repository HAS a first commit" to a rule asking
 * `isFirstCommit: true`.
 *
 * @see noMainCommit — the rule that names this leaf (`isFirstCommit: false`).
 * @see effectiveGitRepository — the shared repository resolution, and why
 *      sharing it matters (one repository per judged command).
 */

import {
  type BooleanLeafArgs,
  unwrapBooleanLeafArg,
} from "../../../helpers/boolean-args.ts";
import type {
  PredicateContext,
  PredicateHandler,
  PredicateVerdict,
} from "../../../schema.ts";
import { GIT_CLI_DESCRIPTOR } from "../descriptors.ts";
import {
  effectiveGitRepository,
  GIT_READ_TIMEOUT_MS,
  type GitRepository,
} from "./branch.ts";

/**
 * Environment names that select, redirect or shadow the repository a
 * command writes to. `GIT_DIR` / `GIT_WORK_TREE` are the two
 * `effectiveGitRepository` already refuses; the rest change the ref
 * namespace or the object store, so a `rev-parse` in the session would
 * describe a different repository than the commit writes to.
 *
 * Read from BOTH places a chain can set them: the command's own prefix
 * (`GIT_DIR=x git commit`, `ctx.command.hasEnvAssignment`) and the
 * walker's per-ref env snapshot (`export GIT_DIR=x; git commit`,
 * `ctx.walkerState.env`).
 */
/** Session-entry type that marks a consumed first-commit allowance. */
const FIRST_COMMIT_MARKER = "git:first-commit-allowance";

const REPOSITORY_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
] as const;

/** One repository read: its stdout (trimmed) and its exit code. */
interface GitRead {
  stdout: string;
  code: number;
}

/**
 * The argv prefix and cwd that make `git` read the repository the command
 * itself targets: `--git-dir <dir>` for a flag-selected repository, the
 * resolved path as cwd for a plain or `-C` one. Same recipe as
 * `readRepositoryBranch` in `./branch.ts`, so the two leaves cannot drift.
 */
function readRecipe(repository: GitRepository): {
  prefix: string[];
  cwd?: string;
} {
  if ("gitDir" in repository.read) {
    return { prefix: ["--git-dir", repository.read.gitDir] };
  }
  return { prefix: [], cwd: repository.read.cwd };
}

/** One capped git read; `null` on throw/spawn failure. */
async function readGit(
  ctx: PredicateContext,
  recipe: { prefix: string[]; cwd?: string },
  args: readonly string[],
): Promise<GitRead | null> {
  try {
    const res = await ctx.exec("git", [...recipe.prefix, ...args], {
      timeoutMs: GIT_READ_TIMEOUT_MS,
      ...(recipe.cwd !== undefined ? { cwd: recipe.cwd } : {}),
    });
    return { stdout: res.stdout.trim(), code: res.exitCode };
  } catch {
    return null;
  }
}

/**
 * `true` when the command would create its repository's first commit;
 * `false` when the repository already has history, or the command is not a
 * first commit by shape; `"unknown"` when that cannot be read.
 */
async function firstCommit(ctx: PredicateContext): Promise<PredicateVerdict> {
  // An amended commit is never a repository's first commit.
  if (ctx.command.hasFlag(GIT_CLI_DESCRIPTOR.flags.amend)) return false;

  for (const key of REPOSITORY_ENV_KEYS) {
    if (ctx.command.hasEnvAssignment(key)) return "unknown";
    if (ctx.walkerState?.env?.get(key) !== undefined) return "unknown";
  }
  // The session's own environment: one of the SELECTING GIT_* keys left in
  // pi's process moves the commit out of the repository every read below would
  // describe. The other GIT_* names (GIT_PAGER, GIT_ASKPASS, GIT_EDITOR,
  // GIT_TERMINAL_PROMPT …) select nothing and must not refuse a bootstrap.
  for (const key of REPOSITORY_ENV_KEYS) {
    if (process.env[key] !== undefined) return "unknown";
  }
  // A DIRECT call only (main's ruling, 2026-12-24): a repository or config
  // selector means the commit targets something this predicate would have
  // to guess at, and guessing is what the carve-out may never do. Wrappers
  // are refused by `no-commit-in-wrapper`, which sees them as their own ref.
  for (const word of ctx.input.args ?? []) {
    const token = word.text ?? "";
    if (
      /^--(?:git-dir|work-tree|bare|namespace|config-env)(?:=|$)/.test(token)
    ) {
      return false;
    }
    if (token === "-C" || token === "-c") return false;
  }

  const repository = await effectiveGitRepository(ctx);
  if (repository === null) return "unknown";
  const recipe = readRecipe(repository);
  const repoKey =
    "gitDir" in repository.read ? repository.read.gitDir : repository.read.cwd;
  const read = (args: readonly string[]) => readGit(ctx, recipe, args);

  const insideWorkTree = await read(["rev-parse", "--is-inside-work-tree"]);
  if (insideWorkTree === null) return "unknown";
  if (insideWorkTree.code !== 0) return false;
  if (insideWorkTree.stdout !== "true") return false;

  const bare = await read(["rev-parse", "--is-bare-repository"]);
  if (bare === null) return "unknown";
  if (bare.code !== 0 || bare.stdout !== "false") return false;

  const shallow = await read(["rev-parse", "--is-shallow-repository"]);
  if (shallow === null) return "unknown";
  if (shallow.code !== 0 || shallow.stdout !== "false") return false;

  // A linked worktree (or any `.git`-file checkout) keeps its git dir OUTSIDE
  // the common dir; a repository of its own has the two equal.
  const gitDir = await read(["rev-parse", "--absolute-git-dir"]);
  if (gitDir === null) return "unknown";
  if (gitDir.code !== 0 || gitDir.stdout === "") return "unknown";
  const commonDir = await read([
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (commonDir === null) return "unknown";
  if (commonDir.code !== 0) return "unknown";
  if (commonDir.stdout !== gitDir.stdout) return false;

  // No commit anywhere: not on a branch, a tag, or a remote-tracking ref.
  const commits = await read(["rev-list", "--all", "--count"]);
  if (commits === null) return "unknown";
  if (commits.code !== 0) return "unknown";
  if (commits.stdout !== "0") return false;

  // A detached HEAD carries a commit `--all` cannot see.
  const head = await read(["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head === null) return "unknown";
  if (head.code === 0) return false;
  if (head.code !== 1) return "unknown";

  // No reflog: `.head` was never written, so nothing ever committed, checked
  // out, or moved a ref here — the clause that sees refs deleted afterwards.
  const reflog = await read(["reflog", "exists", "HEAD"]);
  if (reflog === null) return "unknown";
  if (reflog.code === 0) return false;
  if (reflog.code !== 1) return "unknown";

  // No remote at all: a clone (even of an empty repository) has one.
  const remotes = await read(["remote"]);
  if (remotes === null) return "unknown";
  if (remotes.code !== 0) return "unknown";
  if (remotes.stdout !== "") return false;

  // No commit OBJECT at all. This is what answers the repository whose refs
  // and reflogs were wiped after it had history (`core.logAllRefUpdates=false`,
  // `update-ref -d`, an expired reflog): the objects are still there unless git
  // pruned them, and a pruned repository has no history left to land on.
  const objects = await read([
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objecttype)",
  ]);
  if (objects === null) return "unknown";
  if (objects.code !== 0) return "unknown";
  if (objects.stdout.split("\n").some((line) => line.trim() === "commit")) {
    return false;
  }

  // ONE commit per turn per repository: two `git commit` refs in one tool
  // call would both read the same empty repository, and the second is not a
  // first commit. The allowance is consumed here, before the command runs —
  // if it then fails, the next turn may try again.
  const used = ctx
    .findEntries<{ repo: string; loop: number }>(FIRST_COMMIT_MARKER)
    .some(
      (entry) =>
        entry.data?.repo === repoKey && entry.data?.loop === ctx.agentLoopIndex,
    );
  if (used) return false;
  ctx.appendEntry(FIRST_COMMIT_MARKER, {
    repo: repoKey,
    loop: ctx.agentLoopIndex,
  });

  return true;
}

/**
 * `when.isFirstCommit` - match whether the command would create its
 * repository's first commit.
 *
 * Accepted arg shapes: the boolean-leaf shapes, identical to
 * {@link isClean} — `when: { isFirstCommit: false }` (bare) and
 * `when: { isFirstCommit: { value: false, onUnknown: "allow" } }` (spread).
 *
 * The one shipped consumer is {@link noMainCommit}, which carries
 * `isFirstCommit: false`: on a protected branch the rule fires unless the
 * repository is brand new. Nothing here decides policy — it answers the fact,
 * and its JSDoc lists every clause that fact requires.
 *
 * Answers the engine's trinary verdict: `"unknown"` when the repository (or
 * its state) cannot be read, so a rule body's default `"block"` policy keeps
 * the exemption closed. The handler never projects `onUnknown` itself.
 *
 * @see PiSteeringPredicates.isFirstCommit — the registry entry.
 */
export const isFirstCommit: PredicateHandler<BooleanLeafArgs> = async (
  args,
  ctx,
) => {
  const expected = unwrapBooleanLeafArg(args);
  if (expected === undefined) return false;
  const verdict = await firstCommit(ctx);
  if (verdict === "unknown") return "unknown";
  return expected === verdict;
};
