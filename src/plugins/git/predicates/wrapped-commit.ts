// SPDX-License-Identifier: MIT
// Part of pi-steering.

import type { BooleanLeafArgs } from "@cad0p/pi-steering";
/**
 * `when.carriesWrappedCommit` predicate handler for the git plugin.
 *
 * A `git commit` that reaches the shell through a wrapper — `env`, `sh -c`,
 * `bash -c`, `sudo`, `xargs`, `timeout`, `eval`, `command`, … — cannot be
 * judged: pi-steering evaluates ONE ref at a time, so the inner `git commit`
 * carries neither the wrapper's environment (`env GIT_DIR=<repo>/.git git
 * commit`) nor a `cd` inside the payload (`sh -c 'cd <repo> && git commit'`).
 * Both land the commit in a repository the engine never read, and
 * `no-main-commit`'s first-commit carve-out would answer about the wrong one.
 *
 * Reads `ctx.input.args` only (no CLI descriptor), so it works on a
 * match-all arm without adding a basename every other plugin may already
 * declare — a re-declared descriptor is a merger warning, and warnings disable
 * steering in strict mode.
 *
 * Deliberately conservative: a wrapper whose payload MENTIONS git and commit
 * is refused even when it would only print help. One retry costs a sentence;
 * a commit on main costs the rail.
 */
import { definePredicate, unwrapBooleanLeafArg } from "@cad0p/pi-steering";

/** Programs that run another command with a changed env or directory. */
export const COMMIT_WRAPPERS = new Set([
  "env",
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "sudo",
  "doas",
  "su",
  "runuser",
  "xargs",
  "nice",
  "ionice",
  "nohup",
  "stdbuf",
  "timeout",
  "setsid",
  "watch",
  "eval",
  "exec",
  "command",
  "builtin",
]);

/** Wrappers whose payload is the only argv they carry (eval/exec/command). */
const BARE_WRAPPERS = new Set(["eval", "exec", "command", "builtin"]);

/**
 * `when.carriesWrappedCommit` — this ref is a wrapper whose payload names a
 * `git commit`. Boolean leaf.
 */
export const carriesWrappedCommit = definePredicate<BooleanLeafArgs>(
  (args, ctx) => {
    const expected = unwrapBooleanLeafArg(args);
    if (expected === undefined) return false;
    if (ctx.input?.tool !== "bash") return false;
    const basename = ctx.input.basename;
    if (basename === undefined || !COMMIT_WRAPPERS.has(basename)) return false;
    const words = (ctx.input.args ?? []).map((w) => w.text ?? "");
    const joined = words.join(" ");
    const namesCommit = /\bcommit\b/.test(joined);
    if (!namesCommit) return false;
    const namesGit = BARE_WRAPPERS.has(basename)
      ? true
      : /\bgit\b/.test(joined);
    return namesGit === expected;
  },
);
