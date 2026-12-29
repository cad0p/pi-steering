// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `when.branch` predicate handler for the git plugin.
 *
 * Also hosts the {@link WalkerStringResult} / {@link walkerString}
 * helpers — they exist for the branch-tracker-consumption contract
 * shared by this handler and the shipped rules' ReasonFns, so they
 * live next to their primary consumer. Re-exported from the plugin
 * index for plugin authors.
 */

import { isAbsolute, join } from "node:path";
import {
  isStaticallyResolvable,
  locateSubcommandRun,
  type SubcommandRun,
} from "@cad0p/unbash-walker";
import type {
  PredicateContext,
  PredicateHandler,
  PredicateWord,
} from "../../../schema.ts";
import { matchPattern, unwrapPatternArg } from "../helpers/pattern-args.ts";
import { NO_CHECKOUT_IN_CHAIN } from "../trackers/branch-tracker.ts";

// ---------------------------------------------------------------------------
// WalkerStringResult / walkerString (branch-tracker consumption helpers)
// ---------------------------------------------------------------------------

/**
 * Resolved outcome of reading a string tracker value from
 * `ctx.walkerState[key]`. Callers MUST distinguish the three cases:
 *
 *   - `value`   - the tracker resolved the value statically for this
 *                  command ref. Use it directly.
 *   - `unknown` - the tracker observed a write it couldn't resolve
 *                  statically (e.g. `git checkout $VAR`). The walker
 *                  deliberately surfaces this to signal "a change
 *                  occurred but I can't name the new value". Falling
 *                  through to `exec` would return the PRE-write
 *                  value and silently defeat the walker's static
 *                  tracking - exactly the case it exists for.
 *                  Callers must apply their `onUnknown` policy.
 *   - `missing` - no tracker modifier fired for this dimension in
 *                  this ref's scope (the walker threaded the
 *                  tracker's initial sentinel, or `walkerState` has
 *                  no key for this tracker at all). `exec` fallback
 *                  is correct here: the shell's current state is the
 *                  value the predicate wants.
 *
 * The three-way split requires cooperation from the tracker: its
 * `initial` value must be distinct from its `unknown` sentinel, so
 * the predicate can tell "no modifier fired" apart from "modifier
 * fired and couldn't resolve". `branchTracker` does this via
 * {@link NO_CHECKOUT_IN_CHAIN}. A tracker that reuses `"unknown"`
 * for both initial and unknown would collapse these two cases -
 * preserved here as `missing` for backward compatibility (the
 * predicate then behaves as it did pre-U1, shelling out on any
 * unknown).
 */
export type WalkerStringResult =
  | { kind: "value"; value: string }
  | { kind: "unknown" }
  | { kind: "missing" };

/**
 * Resolve a string tracker value from `ctx.walkerState[key]` into a
 * three-state discriminated result. See {@link WalkerStringResult}
 * for why callers must not conflate `unknown` with `missing`.
 *
 * `initialSentinel` is the tracker's initial value (distinct from
 * its `unknown` sentinel). When `walkerState[key]` equals this
 * sentinel, the result is `missing` - no modifier fired for this
 * dimension in this ref's scope.
 */
export function walkerString(
  ctx: PredicateContext,
  key: string,
  initialSentinel: string,
): WalkerStringResult {
  // Guard against a tracker that reuses `"unknown"` as its initial
  // sentinel. Accepting such a value here would silently collapse the
  // three-way discrimination back into the pre-U1 two-step: the
  // `missing` branch would swallow genuine dynamic-checkout signals
  // and the predicate would exec-fallback onto the PRE-checkout
  // branch — exactly the bug U1 exists to prevent. The JSDoc on
  // WalkerStringResult documents this; the assertion makes the
  // contract un-foot-shootable for new tracker authors.
  if (initialSentinel === "unknown") {
    throw new Error(
      `[pi-steering/git] walkerString: tracker initialSentinel cannot be ` +
        `"unknown" — it's reserved for the unresolvable-dynamic-value ` +
        `signal. Use a distinct initial value (e.g. "" or a sentinel ` +
        `like NO_CHECKOUT_IN_CHAIN). See WalkerStringResult JSDoc.`,
    );
  }
  const v = ctx.walkerState?.[key];
  if (typeof v !== "string") return { kind: "missing" };
  if (v === initialSentinel) return { kind: "missing" };
  if (v === "unknown") return { kind: "unknown" };
  return { kind: "value", value: v };
}

// ---------------------------------------------------------------------------
// tryExec (branch predicate's tracker-missing fallback)
// ---------------------------------------------------------------------------

/**
 * Cap on every git read. A `.git/HEAD` that is a FIFO never answers, so an
 * uncapped read parks pi's main thread — long enough for a cold large repo,
 * short enough to be a bound (2026-12-22 review, MUST 4).
 *
 * Exported for `isFirstCommit` (`./first-commit.ts`): its reads are git
 * reads in the same process, so they carry the same bound.
 */
export const GIT_READ_TIMEOUT_MS = 2000;

/**
 * Direct one-shot git exec used only by the `branch` predicate's
 * tracker-missing fallback (the predicate's three-way tracker
 * discrimination stays in predicate-land; see the `branch` JSDoc
 * below AND `../helpers/git-ops.ts` file header "Branch caveat" for
 * why `getBranch` is NOT called here).
 * Other predicates delegate to helpers in `../helpers/git-ops.ts` and
 * don't need this — except `isFirstCommit` (`./first-commit.ts`),
 * which shares this file's repository resolution and its read cap by
 * importing them.
 *
 * Mirrors the failure-collapse contract of `tryGit` in git-ops:
 * non-zero exit, spawn error, or thrown exception → `null`.
 */
async function tryExec(
  ctx: PredicateContext,
  cmd: string,
  args: readonly string[],
  cwd?: string,
): Promise<string | null> {
  try {
    const res = await ctx.exec(cmd, [...args], {
      // MUST 4 (2026-12-22 review): a read with no cap is a read that can park
      // pi's main thread — a `.git/HEAD` that is a FIFO never returns. The
      // schema's own ExecOpts cap: the CLI host forwards it as pi's tool
      // timeout and the durable host SIGKILLs the child, so both collapse to
      // a failed read (—> "unknown") instead of a hang.
      timeoutMs: GIT_READ_TIMEOUT_MS,
      ...(cwd !== undefined ? { cwd } : {}),
    });
    if (res.exitCode !== 0) return null;
    return res.stdout.trim();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// branch
// ---------------------------------------------------------------------------

/** The git global flags that consume the following word before the subcommand. */
const GIT_GLOBAL_VALUE_FLAGS = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
] as const;
const GIT_GLOBAL_VALUE_FLAG_SET: ReadonlySet<string> = new Set(
  GIT_GLOBAL_VALUE_FLAGS,
);

/**
 * The flags that SELECT the repository a command runs against. `--work-tree`
 * is deliberately absent (MUST 3 of the 2026-12-22 review): it moves the work
 * TREE — where files are read from — and leaves the repository where it was,
 * so `git --git-dir=<main>/.git --work-tree=<feat> commit` commits to main.
 */
const GIT_REPOSITORY_FLAGS = new Set(["-C", "--git-dir"]);

/** Consumed with its value, and never a repository selector. */
const GIT_WORK_TREE_FLAGS = new Set(["--work-tree"]);

/**
 * Environment-prefix assignments that select a repository exactly like the
 * flags do. The argv scan cannot see them, so they are refused rather than
 * answered with the session repository's branch.
 */
const GIT_REPOSITORY_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE"] as const;

/** One pre-subcommand global that selects a repository, in argv order. */
interface GitSelector {
  flag: "-C" | "--git-dir";
  /** The value as written, or null when the walker could not resolve it. */
  value: string | null;
}

/** The repository a `git` command runs against, and how to read its branch. */
export interface GitRepository {
  /** How the branch read names the repository. */
  read: { cwd: string } | { gitDir: string };
  /** True when a flag selected a repository explicitly. */
  explicit: boolean;
}

/**
 * The value the evaluator has already resolved for a git operand, or null when
 * the token is still dynamic. Prefer Word.value (the runtime value) over the
 * raw AST: an environment-resolved `"$TARGET"` is a real path even though
 * isStaticallyResolvable sees an expansion. Unresolved expansions remain
 * unknown.
 */
function resolvedOperand(word: PredicateWord | undefined): string | null {
  if (word === undefined) return null;
  const value = word.value ?? word.text;
  if (typeof value !== "string") return null;
  if (isStaticallyResolvable(word)) return value;

  const wasResolved =
    typeof word.text === "string" &&
    word.text !== word.rawText &&
    value !== word.rawText;
  return wasResolved ? value : null;
}

/**
 * The `-C` / `--git-dir` selectors of one command, in argv order, plus whether
 * it carried a `--work-tree` at all (which is consumed and never selects).
 *
 * locateSubcommandRun owns the boundary scan and consumes git's global
 * value-taking flags, so a value such as the path after `--git-dir` cannot
 * hide a later `-C`. Only globals BEFORE the subcommand count: a `-C` after it
 * belongs to the subcommand, not to cwd selection. A call with NO subcommand
 * run has no such boundary — every word is a global — so the whole argv is
 * scanned (2026-12-22, main's ruling).
 */
function selectionOf(args: readonly PredicateWord[]): GitSelection | null {
  let subcommand: SubcommandRun | null;
  try {
    subcommand = locateSubcommandRun(args, {
      positionPolicy: "globals-before-only",
      valueConsumingFlags: GIT_GLOBAL_VALUE_FLAGS,
    });
  } catch {
    return null;
  }
  // NO SUBCOMMAND RUN: `git --version`, `git --help`, bare `git`,
  // `git --exec-path`, `git --no-pager`. The call changes no branch, but
  // "which branch is this repository on" still has a TRUE answer, so the
  // branch leaf reads it (cwd, -C, --git-dir) like any other call's. The leaf
  // that answers "there is no subcommand here" is the SUBCOMMAND leaf, not
  // this one: a "nothing to judge" state here would be a fourth verdict no
  // author could negate (main's ruling, 2026-12-22).
  return scanSelectors(
    args,
    subcommand === null ? args.length : subcommand.start,
  );
}

/**
 * The selectors among the words before the subcommand slot — the whole argv
 * when the call runs no subcommand. `null` when the scan itself failed (a word
 * whose token cannot be read at all).
 */
function scanSelectors(
  args: readonly PredicateWord[],
  end: number,
): GitSelection | null {
  const selectors: GitSelector[] = [];
  let workTree = false;
  for (let i = 0; i < end; ) {
    const word = args[i];
    const token = word?.value ?? word?.text;
    if (typeof token !== "string") return null;

    if (GIT_REPOSITORY_FLAGS.has(token)) {
      selectors.push({
        flag: token as GitSelector["flag"],
        value: resolvedOperand(args[i + 1]),
      });
      i += 2;
      continue;
    }

    if (token.startsWith("--git-dir=")) {
      // Use the resolved token, not just its raw suffix: the complete flag word
      // may carry an env expansion the walker resolved statically. An attached
      // `--git-dir=X` and the separate spelling are ONE flag (2026-12-22
      // review, MUST 6) - both land in `selectors` as a `--git-dir`.
      const resolved = resolvedOperand(word);
      const equals = resolved?.indexOf("=") ?? -1;
      selectors.push({
        flag: "--git-dir",
        value:
          resolved !== null && equals >= 0 ? resolved.slice(equals + 1) : null,
      });
      i += 1;
      continue;
    }

    if (GIT_WORK_TREE_FLAGS.has(token) || token.startsWith("--work-tree=")) {
      workTree = true;
      i += token === "--work-tree" ? 2 : 1;
      continue;
    }

    i += GIT_GLOBAL_VALUE_FLAG_SET.has(token) ? 2 : 1;
  }
  return { selectors, workTree };
}

/**
 * What the scan found: the flags that select a repository (possibly none), or
 * `null` when the scan itself failed.
 */
type GitSelection = { selectors: GitSelector[]; workTree: boolean };

/**
 * The selectors a `-C`/`--git-dir` replay may use: an unreadable target makes
 * every target before it unknowable, and only a later ABSOLUTE `-C` re-anchors
 * the path.
 */
function replayOf(selectors: readonly GitSelector[]): string[] | null {
  // RE-ANCHORING IS `-C`'s ALONE (2026-12-22 review-3, finding 2). Folding is
  // what `-C` does, so a later ABSOLUTE `-C` re-anchors an unreadable one.
  // `--git-dir` does not fold and is never re-anchored: git KEEPS it for the
  // whole command, so `git --git-dir=$X -C <feature> commit` commits into
  // whatever $X names. Measured against git 2.47 with X a main clone's git dir
  // and -C a feature clone: `rev-parse --absolute-git-dir` answers the main
  // clone and `branch --show-current` answers `main`. Dropping the unresolved
  // flag because a `-C` followed was a BYPASS, not a simplification.
  //
  // The LAST `--git-dir` wins when several are given — also measured — so the
  // earlier ones may be dropped, readable or not, and only the last has to be
  // readable.
  let lastGitDir: GitSelector | undefined;
  for (const selector of selectors) {
    if (selector.flag === "--git-dir") lastGitDir = selector;
  }
  if (lastGitDir !== undefined && lastGitDir.value === null) return null;
  const effective = selectors.filter(
    (selector) => selector.flag !== "--git-dir" || selector === lastGitDir,
  );

  let start = 0;
  for (let i = 0; i < effective.length; i += 1) {
    if (effective[i]?.value !== null) continue;
    const anchor = effective.findIndex(
      (selector, at) =>
        at > i &&
        selector.flag === "-C" &&
        selector.value !== null &&
        isAbsolute(selector.value),
    );
    if (anchor < 0) return null;
    // The prefix is dropped, and a `--git-dir` in it cannot be re-emitted
    // without re-resolving a relative value against the wrong cwd: that shape
    // stays unknown rather than guessed.
    if (
      effective
        .slice(0, anchor)
        .some((selector) => selector.flag === "--git-dir")
    ) {
      return null;
    }
    start = anchor;
    i = anchor;
  }
  const replay: string[] = [];
  for (const selector of effective.slice(start)) {
    const value = selector.value;
    if (value === null || value === "") continue;
    replay.push(selector.flag, value);
  }
  return replay;
}

/**
 * The `-C`-only repository path: the walker's fold in `ctx.cwd` when every
 * target was readable, the anchor rebuild when a later absolute `-C` re-anchored
 * an unreadable one, and null when the final target is unreadable.
 *
 * `ctx.cwd` alone cannot say this: the built-in cwd tracker KEEPS the previous
 * value on an unresolvable `-C` (its documented Phase-1 shortcut), so
 * `git -C /elsewhere -C $TARGET commit` would otherwise be read as
 * `/elsewhere` — a repository the command does not target.
 */
function cwdOf(
  selectors: readonly GitSelector[],
  walkerCwd: string,
): string | null {
  let start = 0;
  for (let i = 0; i < selectors.length; i += 1) {
    if (selectors[i]?.value !== null) continue;
    const anchor = selectors.findIndex(
      (selector, at) =>
        at > i &&
        selector.flag === "-C" &&
        selector.value !== null &&
        isAbsolute(selector.value),
    );
    if (anchor < 0) return null;
    start = anchor;
    i = anchor;
  }
  const anchored = anchoredCwd(selectors.slice(start));
  if (anchored !== null) return anchored;
  // No absolute target to anchor the fold: a relative-only chain is exactly
  // what the walker already folded into ctx.cwd.
  return start === 0 ? walkerCwd : null;
}

/**
 * The `-C` path an ABSOLUTE target anchors, or null when nothing does (then
 * the walker's own fold in `ctx.cwd` is the answer).
 */
function anchoredCwd(selectors: readonly GitSelector[]): string | null {
  let cwd: string | undefined;
  for (const selector of selectors) {
    const value = selector.value;
    if (value === null) {
      cwd = undefined;
      continue;
    }
    if (value === "") continue;
    if (isAbsolute(value)) {
      cwd = value;
    } else if (cwd !== undefined) {
      cwd = join(cwd, value);
    }
  }
  return cwd ?? null;
}

/**
 * The repository the command runs against, or null when a flag names one this
 * predicate cannot read.
 *
 * Two shapes, because git resolves paths itself in the second one:
 *
 *   - `-C` only: the walker already folds every readable target into
 *     `ctx.cwd` (relative targets included), so that IS the repository — unless
 *     an unreadable `-C` was re-anchored by a later absolute one, which is
 *     rebuilt here.
 *   - `--git-dir` and/or `--work-tree`: `ctx.cwd` is folded from those flags
 *     too, and a `--work-tree` must never name the repository, so the path
 *     cannot be rebuilt from it. Git answers instead: replay the SELECTING
 *     flags from the session cwd (`ctx.exec` defaults there) and ask for
 *     `rev-parse --absolute-git-dir`. That is also what makes the attached and
 *     separate `--git-dir` spellings one flag, and what keeps a relative
 *     `--git-dir` resolving against its `-C` target.
 *
 * Wrapper-expanded refs the walker never visited may retain the session cwd;
 * this code does not claim to follow a static `-C` inside a wrapper payload.
 *
 * A command that runs no subcommand has no boundary to scan against, so its
 * whole argv is read for selectors and answered like any other call's: what
 * the SUBCOMMAND leaf reports about such a call is that leaf's business (see
 * the `branch` JSDoc's step 0).
 *
 * Read by TWO predicates, on purpose: `branch` and `isFirstCommit`
 * (`./first-commit.ts`). A rule that combines them — `no-main-commit`
 * does — must judge the commit against ONE repository, so the second
 * reader asks this function rather than re-deriving the path.
 */
export async function effectiveGitRepository(
  ctx: PredicateContext,
): Promise<GitRepository | null> {
  const args = ctx.input.args;

  // A command that is not git carries none of git's flags. It is judged in the
  // session cwd, which is what the base did and what a branch-gated rule on
  // e.g. `make deploy` expects (2026-12-22 review, T5).
  if (ctx.input.basename !== "git") {
    return { read: { cwd: ctx.cwd }, explicit: false };
  }
  if (!Array.isArray(args)) return null;

  // `GIT_DIR`/`GIT_WORK_TREE` in the shell prefix select a repository the argv
  // scan cannot see: refuse rather than answer about the session's.
  for (const key of GIT_REPOSITORY_ENV_KEYS) {
    if (ctx.command?.hasEnvAssignment(key) === true) return null;
  }

  const selection = selectionOf(args);
  if (selection === null) return null;
  const { selectors, workTree } = selection;

  if (selectors.length === 0 && !workTree) {
    return { read: { cwd: ctx.cwd }, explicit: false };
  }

  if (!workTree && selectors.every((selector) => selector.flag === "-C")) {
    const cwd = cwdOf(selectors, ctx.cwd);
    if (cwd === null || cwd === "unknown") return null;
    return { read: { cwd }, explicit: true };
  }

  const replay = replayOf(selectors);
  if (replay === null) return null;
  const gitDir = await tryExec(ctx, "git", [
    ...replay,
    "rev-parse",
    "--absolute-git-dir",
  ]);
  if (gitDir === null || gitDir === "") return null;
  return { read: { gitDir }, explicit: selectors.length > 0 };
}

/** The branch the command's repository is on, or null when the read fails. */
async function readRepositoryBranch(
  ctx: PredicateContext,
  repository: GitRepository,
): Promise<string | null> {
  if ("gitDir" in repository.read) {
    return tryExec(ctx, "git", [
      "--git-dir",
      repository.read.gitDir,
      "branch",
      "--show-current",
    ]);
  }
  return tryExec(ctx, "git", ["branch", "--show-current"], repository.read.cwd);
}

/** The absolute git dir of the repository the command targets, or null. */
async function repositoryGitDir(
  ctx: PredicateContext,
  repository: GitRepository,
): Promise<string | null> {
  if ("gitDir" in repository.read) return repository.read.gitDir;
  return tryExec(
    ctx,
    "git",
    ["rev-parse", "--absolute-git-dir"],
    repository.read.cwd,
  );
}

/** The session repository's git dir — `ctx.exec` defaults to the session cwd. */
async function sessionGitDir(ctx: PredicateContext): Promise<string | null> {
  return tryExec(ctx, "git", ["rev-parse", "--absolute-git-dir"]);
}

/**
 * `when.branch` - match the current git branch.
 *
 * Accepted arg shapes:
 *
 *   ```ts
 *   when: { branch: /^main$/ }                                  // single Pattern
 *   when: { branch: "^feat-" }                                   // single Pattern (string)
 *   when: { branch: [/^main$/, /^master$/, /^trunk$/] }          // Pattern[] (any-of)
 *   when: { branch: { pattern: /^main$/, onUnknown: "allow" } }  // object form
 *   when: { branch: { pattern: [/^main$/, /^master$/], onUnknown: "allow" } }
 *   ```
 *
 * Array semantics: OR-of-matches (rule fires when the resolved
 * branch matches ANY of the listed patterns). Empty arrays are
 * invalid (rule skips); arrays containing non-Pattern values are
 * invalid (rule skips).
 *
 * Answers the engine's TRINARY verdict: a boolean when the branch was read, and
 * `"unknown"` when it could not be. The handler never projects the leaf's
 * `onUnknown` itself — the EVALUATOR does, per clause (rule body, exemption,
 * `not:`) — because a boolean "match" leaked into an exemption or a `not:`
 * clause claims a branch was READ when nothing was (2026-12-22 review, F1).
 *
 * Resolution order:
 *   0. NO SUBCOMMAND AT ALL (`git --version`, `git --help`, bare `git`,
 *      `git --exec-path`, `git --no-pager`): the call still runs IN a
 *      repository, so the repository is resolved from cwd, `-C` and
 *      `--git-dir` exactly as for any other call and the branch is READ. A
 *      "nothing to judge" answer here would be a verdict of its own that no
 *      author could negate; the SUBCOMMAND leaf is the one that answers "this
 *      call names no subcommand" (2026-12-22, main's ruling).
 *   1. `ctx.walkerState.branch` - set by the branch tracker when the current
 *       bash chain contains `git checkout` / `git switch`. It describes the
 *       repository the checkout ran in, which is the SESSION's, so it may be
 *       used when this command targets that same repository (two
 *       `rev-parse --absolute-git-dir` reads compared) and must not be used
 *       for another one (2026-12-22 review, MUST 2). Three outcomes:
 *         - value resolved statically (e.g. `git checkout main`) -> match the
 *           pattern against it.
 *         - `"unknown"` sentinel (dynamic checkout like `git checkout $VAR`) ->
 *           return `"unknown"`. Do NOT fall through to exec: a
 *           `git branch --show-current` here would return the PRE-checkout
 *           branch (the walker exists to track exactly this in-chain change).
 *         - missing (no checkout in chain) -> fall through to the read.
 *   2. `git branch --show-current` in the repository the command selected.
 *       Empty stdout is "no branch" (detached HEAD) — and that, like a failed
 *       read, is `"unknown"`.
 *
 * A read that cannot answer is `"unknown"`, never a guess: the rule body's
 * default `onUnknown` is `"block"` (fail-closed), so a branch-gated rule still
 * fires when the branch is unknown. There is no exception: a call with no
 * subcommand is read like any other, because which branch its repository is on
 * is a fact — and only the rule author's `when:` decides whether it matters.
 */
export const branch: PredicateHandler = async (value, ctx) => {
  const arg = unwrapPatternArg(value);
  if (arg === null) return false;

  // An unreadable repository is not the session repository. Return the
  // evaluator's trinary sentinel: it projects onUnknown in rule mode and keeps
  // exemptions / not: clauses from reading an unknown target as a branch.
  const repository = await effectiveGitRepository(ctx);
  if (repository === null) return "unknown";

  const fromWalker = walkerString(ctx, "branch", NO_CHECKOUT_IN_CHAIN);

  // Does the tracker describe THIS command's repository? Without an explicit
  // target it always does. With one, the two git dirs say so — and a failed
  // read says nothing, which is unknown rather than a guess (MUST 2).
  let trackerDescribesTarget = !repository.explicit;
  if (repository.explicit && fromWalker.kind !== "missing") {
    const [target, session] = await Promise.all([
      repositoryGitDir(ctx, repository),
      sessionGitDir(ctx),
    ]);
    if (target === null || session === null) return "unknown";
    trackerDescribesTarget = target === session;
  }

  if (trackerDescribesTarget) {
    if (fromWalker.kind === "value") {
      return arg.patterns.some((pattern) =>
        matchPattern(pattern, fromWalker.value),
      );
    }
    if (fromWalker.kind === "unknown") {
      // Dynamic in-chain checkout. Exec would return the PRE-checkout branch —
      // the case the walker exists to catch. Let the evaluator project this.
      return "unknown";
    }
  }

  const out = await readRepositoryBranch(ctx, repository);
  if (out === null || out.length === 0) return "unknown";
  return arg.patterns.some((pattern) => matchPattern(pattern, out));
};
