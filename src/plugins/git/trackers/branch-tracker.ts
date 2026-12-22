// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `branch` tracker for the git plugin.
 *
 * Models the effective git branch AT EACH extracted command within a
 * single `tool_call`. The motivating case is the ADR's
 * `git checkout A && git commit` example: a session-level
 * "current branch" query would miss the mid-command checkout and allow
 * the commit on what looks like a non-protected branch. A walker-backed
 * tracker folds the `git checkout` delta into the branch value seen by
 * the subsequent `git commit`, so a rule gated on
 * `when: { branch: /^main$/ }` correctly fires if the chain ends up on
 * `main`.
 *
 * Semantics:
 *   - `git checkout X`  - sequential; branch becomes `X` for the rest
 *     of this scope.
 *   - `git switch X`    - sequential; same as above.
 *   - `git checkout -b NEW` / `git switch -c NEW` - sequential; branch
 *     becomes `NEW`. The `-b` / `-c` token is consumed; the following
 *     argument is the new branch name. `--orphan NEW` and `-B NEW` name
 *     the branch the same way.
 *   - Flags BETWEEN the verb and the branch name are skipped (`git
 *     checkout -q main` is `main`). A flag whose value is not a branch
 *     (`--pathspec-from-file`, `--conflict`, an attached `--flag=value`)
 *     returns `undefined`: reading its value as the branch name is how
 *     `-q` used to hide a checkout to main (2026-12-22 review, MUST 5).
 *   - Anything else under `git` (including `git commit`, `git status`,
 *     `git checkout -- FILE`) leaves the branch unchanged. Returning
 *     `current` (not `undefined`) is important: a `git commit` that
 *     happens to carry a non-static arg (e.g. `-m "$MSG"`) must NOT
 *     collapse branch state to `unknown`.
 *   - Non-static branch names (`git checkout $BR`, `git checkout "$BR"`)
 *     return `undefined`, which the walker translates to the tracker's
 *     `unknown` sentinel. Predicates then apply their `onUnknown`
 *     policy (default `"block"` - see the `branch` predicate handler).
 *
 * Subshells: `isolated` - a `(git checkout X)` inside parens cannot
 * change the enclosing shell's branch (real git semantics - the
 * subshell has no effect on the parent's working tree state for this
 * dimension).
 *
 * The tracker distinguishes two "I don't know the branch" states so
 * predicates can apply the correct policy:
 *
 *   - `initial: NO_CHECKOUT_IN_CHAIN` - no branch-changing modifier
 *     has fired in this ref's scope. The plugin cannot synchronously
 *     know the session's current branch at construction time; the
 *     `branch` predicate handler shells out via `ctx.exec("git",
 *     ["branch", "--show-current"])` to learn it. (A session-start
 *     prefetch is a reasonable future optimization but out of scope
 *     here.)
 *   - `unknown: "unknown"` - a modifier FIRED but couldn't resolve
 *     statically (e.g. `git checkout $VAR`). The predicate must NOT
 *     shell out in this case: `git branch --show-current` would
 *     return the PRE-checkout branch and silently defeat the
 *     walker's tracking. Predicates apply their `onUnknown` policy
 *     instead (default `"block"` -> fail-closed).
 *
 * The `NO_CHECKOUT_IN_CHAIN` sentinel is chosen to be a string that
 * cannot occur as a real git branch name (git refuses refs containing
 * `:`). Exported so tests and plugin authors can reference it; it
 * should never be constructed ad-hoc.
 *
 * ## Note for plugin authors
 *
 * This tracker is a canonical example of the strict Tracker contract -
 * unresolvable modifier targets return `undefined`, NOT `current`. The
 * built-in `cwdTracker.cd` modifier is a documented Phase-1 exception;
 * do not copy its "return current" shortcut in new trackers.
 */

import {
  isStaticallyResolvable,
  type Modifier,
  type Tracker,
} from "@cad0p/unbash-walker";

/**
 * Sentinel value for `branchTracker.initial` - marks "no branch-
 * changing modifier has fired in this ref's scope yet". Distinct
 * from the `"unknown"` sentinel (which marks "a modifier DID fire
 * but couldn't resolve statically"). See the file JSDoc for why the
 * distinction matters to the `branch` predicate's exec fallback
 * decision. The colon is chosen because git rejects it in branch
 * names, so this value cannot collide with a real branch.
 */
export const NO_CHECKOUT_IN_CHAIN = "pi-steering:no-checkout-in-chain";

/** Branch-changing git subcommands. */
const CHECKOUT_SUBCOMMANDS = new Set(["checkout", "switch"]);

/** `git checkout -b NEW` / `git switch -c NEW` - new-branch flags. */
const NEW_BRANCH_FLAGS = new Set(["-b", "-c"]);

/** Their long/high-case siblings: `--orphan NEW`, `-B NEW` — the value is the branch. */
const NEW_BRANCH_LONG_FLAGS = new Set(["--orphan", "-B"]);

/** Checkout flags whose value the tracker must NOT read as a branch name. */
const OPAQUE_VALUE_FLAGS = new Set(["--conflict", "--pathspec-from-file"]);

/**
 * Sequential modifier that applies to every `git`-basename command.
 *
 * Returns the new branch for `checkout` / `switch` invocations;
 * returns `current` unchanged for every other git subcommand (so
 * `git commit -m "x"` does NOT collapse the branch to `unknown`);
 * returns `undefined` when the target branch name can't be resolved
 * statically.
 *
 * Pre-subcommand flags are skipped before we look at the subcommand
 * token. Git accepts `git -C PATH`, `git -c KEY=VAL`, `git --no-pager`,
 * `git --git-dir=/x`, `git --work-tree=/y`, `git --paginate`, etc.
 * before the subcommand. Without this skip, `git -C /other checkout
 * feat` would look at the `-C` flag as the subcommand, miss the
 * checkout, and silently bypass `no-main-commit`. This mirrors the
 * `applyGitCwd` flag scanner in `unbash-walker/src/trackers/cwd.ts`:
 * only `-C <path>` and `-c <key=value>` consume an additional token;
 * every other flag form (short cluster, long with or without attached
 * value) is a single token.
 */
const gitBranchModifier: Modifier<string> = {
  scope: "sequential",
  apply: (args, current) => {
    // Scan past pre-subcommand flags to find the real subcommand.
    // Known value-consuming flags: `-C <path>`, `-c <key=val>`.
    // Others (`--no-pager`, `--git-dir=/x`, `--work-tree=/y`,
    // `--paginate`, `-p`, etc.) are single tokens.
    let i = 0;
    while (i < args.length) {
      const tokWord = args[i];
      const tok = tokWord?.value ?? tokWord?.text ?? "";
      if (!tok.startsWith("-")) break; // found the subcommand
      if (tok === "-C" || tok === "-c") {
        i += 2;
        continue;
      }
      i++; // --long-flag, --long=value, or -shortcluster
    }

    // No subcommand - e.g. bare `git` or `git --help`. Branch unchanged.
    const subcmdWord = args[i];
    if (!subcmdWord) return current;
    const subcmd = subcmdWord.value ?? subcmdWord.text;
    if (!subcmd || !CHECKOUT_SUBCOMMANDS.has(subcmd)) return current;

    // Flags may sit between the verb and the branch name, and they must be
    // SKIPPED rather than read as the branch (2026-12-22 review, MUST 5):
    // `git checkout -q main` used to record the branch as "-q", which matches
    // no protected pattern, so a commit that really landed on main was allowed.
    let at = i + 1;
    while (at < args.length) {
      const word = args[at];
      const token = word?.value ?? word?.text;
      if (token === undefined) return undefined;
      if (!token.startsWith("-")) break; // the branch / path itself

      // `git checkout --help` / `git checkout -h` - a help request, not a
      // branch change.
      if (token === "--help" || token === "-h") return current;

      // `-b`/`-c` (and `--orphan`/`-B`): the NEXT word is the branch, and
      // the loop below reads it like any other target.
      if (NEW_BRANCH_FLAGS.has(token) || NEW_BRANCH_LONG_FLAGS.has(token)) {
        at += 1;
        continue;
      }

      // A flag whose value is not a branch (a pathspec source, a conflict
      // style, anything attached as `--flag=value`): reading the following
      // word as a branch name is the `-q` bug in another spelling, so say
      // unknown and let the rule fail closed.
      if (OPAQUE_VALUE_FLAGS.has(token) || token.includes("="))
        return undefined;

      at += 1; // a boolean flag (`-q`, `--quiet`, `-f`, `--force`, `--` …)
    }

    // `git checkout` / `git checkout -q` with no target at all: a help /
    // status case. Leave branch alone.
    const targetWord = args[at];
    if (!targetWord) return current;
    if (!isStaticallyResolvable(targetWord)) return undefined;
    const target = targetWord.value ?? targetWord.text;
    return target === undefined ? current : target;
  },
};

/**
 * The branch tracker.
 *
 * Registered by the git plugin under `trackers.branch`. Walker-merged
 * with any future plugin wanting to extend branch semantics (though
 * the tracker name `branch` is expected to stay owned by the git
 * plugin - name collisions are a hard error per the plugin-merger).
 */
export const branchTracker: Tracker<string> = {
  initial: NO_CHECKOUT_IN_CHAIN,
  unknown: "unknown",
  modifiers: {
    git: gitBranchModifier,
  },
  subshellSemantics: "isolated",
};
