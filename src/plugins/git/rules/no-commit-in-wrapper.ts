// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `no-commit-in-wrapper` rule — a `git commit` reached through a wrapper is
 * refused, so the first-commit carve-out of `no-main-commit` can only ever
 * fire on a commit the engine actually read the repository for.
 *
 * The hole it closes (found by the 2026-12-24 reader, measured on real git):
 *   - `env GIT_DIR=<repo>/.git GIT_WORK_TREE=<repo> git commit` from an empty
 *     repository committed on <repo>'s `main` — the assignment rides as the
 *     wrapper's environment, so `ctx.command.hasEnvAssignment` sees nothing;
 *   - `sh -c 'cd <repo> && git commit'` — the payload's `cd` is lost with the
 *     wrapper, so the inner ref answers for the session's repository.
 *
 * Both are shapes `git -C` / `--git-dir` could not express, which is why the
 * argv-based repository resolution in `../predicates/branch.ts` never saw
 * them. Routing is the match-all arm on purpose: naming `env`, `sh`, `bash`,
 * … in `command:` would declare basenames other plugins already declare, and
 * a re-declared descriptor is a merger warning that disables steering in
 * strict mode.
 */
import type { Rule } from "../../../schema.ts";

export const noCommitInWrapper = {
  name: "no-commit-in-wrapper",
  // The same machines the pair it protects runs on.
  where: "both",
  tool: "bash",
  // Match-all arm: no basename to declare, and the predicate reads argv
  // through `ctx.input.args` (allowed on this arm; `ctx.command` is empty).
  command: { any: true },
  when: { carriesWrappedCommit: true },
  reason:
    "A `git commit` reached through a wrapper (env / sh -c / bash -c / sudo / xargs / eval / command / …) cannot be judged: the rule reads the repository the wrapper's CHILD runs in, and a wrapper can change the directory or the repository the commit lands in (`env GIT_DIR=<repo>/.git git commit`, " +
    "`sh -c 'cd <repo> && git commit'`). Run it directly, in the repository you mean: `cd <repo> && git commit -m \"…\"` — and if <repo> has no commits yet and no remote, the first-commit exception of no-main-commit covers exactly that direct form.",
  noOverride: true,
} as const satisfies Rule;
