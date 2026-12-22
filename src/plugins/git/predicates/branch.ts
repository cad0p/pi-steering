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
 * Direct one-shot git exec used only by the `branch` predicate's
 * tracker-missing fallback (the predicate's three-way tracker
 * discrimination stays in predicate-land; see the `branch` JSDoc
 * below AND `../helpers/git-ops.ts` file header "Branch caveat" for
 * why `getBranch` is NOT called here).
 * Other predicates delegate to helpers in `../helpers/git-ops.ts` and
 * don't need this.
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
    const res = await ctx.exec(
      cmd,
      [...args],
      cwd !== undefined ? { cwd } : undefined,
    );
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

const GIT_DIRECTORY_FLAGS = new Set(["--git-dir", "--work-tree"]);

/**
 * The value the evaluator has already resolved for a git cwd operand, or null
 * when the token is still dynamic. Prefer Word.value (the runtime value) over
 * the raw AST: an environment-resolved `"$TARGET"` is a real path even though
 * isStaticallyResolvable sees an expansion. Unresolved expansions remain
 * unknown.
 */
function resolvedGitCwdTarget(word: PredicateWord | undefined): string | null {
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

interface GitCwdResolution {
  /** The cwd in which a fresh branch read must run. */
  cwd: string;
  /** True when a global -C / git-dir / work-tree selected the repository. */
  explicit: boolean;
}

/**
 * Effective cwd for the branch read, or null if a git global target cannot be
 * resolved.
 *
 * locateSubcommandRun owns the boundary scan and consumes git's global
 * value-taking flags, so a value such as the path after `--git-dir` cannot
 * hide a later `-C`. The walker already folds statically-resolved -C and
 * attached --git-dir/--work-tree values into ctx.cwd. We rebuild cwd when a
 * dynamic -C is followed by a later absolute -C: the later absolute path
 * recovers from the unknown prefix, and relative -C / git-directory values
 * are then replayed from that known cwd.
 *
 * Wrapper-expanded refs the walker never visited may retain the session cwd;
 * this code does not claim to follow a static -C inside a wrapper payload. A
 * -C after the subcommand is subcommand-owned, not a global cwd change.
 */
function effectiveGitCwd(ctx: PredicateContext): GitCwdResolution | null {
  const args = ctx.input.args;
  if (ctx.input.basename !== "git" || !Array.isArray(args)) return null;

  let subcommand: SubcommandRun | null;
  try {
    subcommand = locateSubcommandRun(args, {
      positionPolicy: "globals-before-only",
      depth: 1,
      valueConsumingFlags: GIT_GLOBAL_VALUE_FLAGS,
    });
  } catch {
    return null;
  }
  if (subcommand === null) return null;

  let explicit = false;
  let unreadableCwd = false;
  let recoveredCwd: string | undefined;
  const directoryTargets: Array<string | null> = [];
  let hasAttachedDirectoryFlag = false;
  let hasSeparateDirectoryFlag = false;

  for (let i = 0; i < subcommand.start; ) {
    const word = args[i];
    const token = word?.value ?? word?.text;
    if (typeof token !== "string") return null;

    if (token === "-C") {
      explicit = true;
      const target = resolvedGitCwdTarget(args[i + 1]);
      if (target === null) {
        unreadableCwd = true;
        recoveredCwd = undefined;
      } else if (target !== "") {
        if (isAbsolute(target)) {
          // A later absolute -C does not depend on an earlier unresolved cwd.
          unreadableCwd = false;
          recoveredCwd = target;
        } else if (recoveredCwd !== undefined) {
          recoveredCwd = join(recoveredCwd, target);
        }
      }
      i += 2;
      continue;
    }

    if (GIT_DIRECTORY_FLAGS.has(token)) {
      explicit = true;
      const target = resolvedGitCwdTarget(args[i + 1]);
      directoryTargets.push(target);
      hasSeparateDirectoryFlag = true;
      i += 2;
      continue;
    }

    let attachedDirectoryTarget: string | undefined;
    if (token.startsWith("--git-dir=")) {
      attachedDirectoryTarget = token.slice("--git-dir=".length);
      hasAttachedDirectoryFlag = true;
    } else if (token.startsWith("--work-tree=")) {
      attachedDirectoryTarget = token.slice("--work-tree=".length);
      hasAttachedDirectoryFlag = true;
    }
    if (attachedDirectoryTarget !== undefined) {
      explicit = true;
      // Use the resolved token, not just its raw suffix; the complete flag
      // word may carry an env expansion that the walker resolved statically.
      const resolved = resolvedGitCwdTarget(word);
      if (resolved === null) {
        directoryTargets.push(null);
      } else {
        const equals = resolved.indexOf("=");
        directoryTargets.push(equals < 0 ? "" : resolved.slice(equals + 1));
      }
      i += 1;
      continue;
    }

    if (GIT_GLOBAL_VALUE_FLAG_SET.has(token)) {
      i += 2;
    } else {
      i += 1;
    }
  }

  if (unreadableCwd) return null;

  if (recoveredCwd !== undefined) {
    for (const target of directoryTargets) {
      if (target === null) return null;
      if (target === "") continue;
      recoveredCwd = isAbsolute(target) ? target : join(recoveredCwd, target);
    }
    return { cwd: recoveredCwd, explicit };
  }

  // The walker handles attached git-dir/work-tree values, but not their
  // separate-value spelling. In that spelling ctx.cwd is the effective -C
  // cwd; replay the paths there so Git resolves them against that cwd. A mixed
  // attached/separate spelling is ambiguous after the walk's normalization,
  // so refuse it rather than guess a repository.
  if (hasSeparateDirectoryFlag) {
    if (hasAttachedDirectoryFlag || ctx.cwd === "unknown") return null;
    let cwd = ctx.cwd;
    for (const target of directoryTargets) {
      if (target === null) return null;
      if (target === "") continue;
      cwd = isAbsolute(target) ? target : join(cwd, target);
    }
    return { cwd, explicit };
  }

  return { cwd: ctx.cwd, explicit };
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
 * Resolution order:
 *   1. `ctx.walkerState.branch` - set by the branch tracker when the
 *       current bash chain contains `git checkout` / `git switch`.
 *       Three outcomes:
 *         - value resolved statically (e.g. `git checkout main`) ->
 *           match the pattern against it.
 *         - `"unknown"` sentinel (dynamic checkout like `git checkout
 *           $VAR`) -> apply `onUnknown` policy. Do NOT fall through
 *           to exec: a `git branch --show-current` call here would
 *           return the PRE-checkout branch (the walker exists to
 *           track exactly this kind of in-chain change statically).
 *         - missing (no checkout in chain) -> fall through to exec.
 *   2. `git branch --show-current` in `ctx.cwd`. Empty stdout is
 *       treated as "no branch" (detached HEAD) - the predicate falls
 *       back to `onUnknown`.
 *
 * `onUnknown` default is `"block"` (fail-closed): if we can't
 * determine the branch, the predicate reports "match" so
 * branch-gated rules still fire.
 */
export const branch: PredicateHandler = async (value, ctx) => {
  const arg = unwrapPatternArg(value);
  if (arg === null) return false;

  // Do not query the session / prefix repository when a final -C or git
  // directory target is unreadable. Return the evaluator's trinary sentinel;
  // it projects onUnknown in rule mode and keeps exemptions / not: clauses
  // from treating an unknown target as a definite branch match.
  const cwd = effectiveGitCwd(ctx);
  if (cwd === null) return "unknown";

  // 1. Walker state (tracker-resolved mid-command). It is only for the
  // session repo; an explicit -C / git directory selects another repo,
  // whose branch must be read from disk even if an earlier checkout in
  // the chain updated the session repo's tracker state.
  const fromWalker = walkerString(ctx, "branch", NO_CHECKOUT_IN_CHAIN);
  if (!cwd.explicit && fromWalker.kind === "value") {
    return arg.patterns.some((p) => matchPattern(p, fromWalker.value));
  }
  if (!cwd.explicit && fromWalker.kind === "unknown") {
    // Dynamic in-chain checkout. Exec would return the PRE-checkout
    // branch, which is the case the walker exists to catch. Let the
    // evaluator project this unknown for the surrounding clause.
    return "unknown";
  }

  // 2. Shell out (tracker saw no in-chain checkout, or this ref explicitly
  // selected a repository with -C / --git-dir / --work-tree).
  const out = await tryExec(ctx, "git", ["branch", "--show-current"], cwd.cwd);
  if (out === null || out.length === 0) return "unknown";
  return arg.patterns.some((p) => matchPattern(p, out));
};
