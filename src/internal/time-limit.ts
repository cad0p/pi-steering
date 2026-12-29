// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * A time limit on the synchronous part of a rule's code (S4, see
 * `../INVARIANTS.md`).
 *
 * Rules run on pi's main thread. A predicate that never returns — on
 * 2026-12-25 a regex that could read a backslash two ways, given a
 * `node -e` script with 44 of them — holds the TUI and every
 * in-process subagent until pi is killed, and no timer in this thread
 * can end it, because the thread never gets back to its timers.
 *
 * `node:vm`'s `timeout` can: a helper thread asks V8 to stop, V8 obeys
 * inside a running regex as well as inside a loop, and the caller gets
 * an ordinary error. Other pending promises are kept.
 *
 * The limit covers what `fn` does before it returns. For an async
 * `fn` that is everything up to its first `await`: what it does after
 * that resumes from the microtask queue, outside this call.
 */

import { Script } from "node:vm";

/**
 * How long one synchronous run of a rule's code may take. Rules take
 * microseconds, so this is far above any honest one, also on a machine
 * under heavy load (the clock is wall time, not processor time).
 */
export const RULE_TIME_LIMIT_MS = 1_000;

/** Rule code was stopped at {@link RULE_TIME_LIMIT_MS}. */
export class RuleTimeLimitError extends Error {
  /** The rule being decided (set by the evaluator on the rule path). */
  ruleName?: string;
  /** That rule's source (set alongside {@link ruleName}). */
  source?: string;

  constructor() {
    super(`rule code was stopped after ${RULE_TIME_LIMIT_MS} ms`);
    this.name = "RuleTimeLimitError";
  }
}

/**
 * Whether `err` is a {@link RuleTimeLimitError}, by name and not by
 * class: a plugin may resolve its own copy of this package, and an
 * error of that copy read as "a predicate threw" would be projected
 * through `onUnknown`, which may allow the call.
 */
export function isTimeLimitError(err: unknown): err is RuleTimeLimitError {
  return err instanceof Error && err.name === "RuleTimeLimitError";
}

// The script has to find `fn` from the global scope: `timeout` only
// covers code the script itself calls. One compiled script, reused.
const SLOT = Symbol.for("@cad0p/pi-steering/time-limit");
const CALL_SLOT = new Script(
  'globalThis[Symbol.for("@cad0p/pi-steering/time-limit")]()',
  { filename: "pi-steering-time-limit.js" },
);

/**
 * Run `fn` and return what it returns, or throw
 * {@link RuleTimeLimitError} when it is still running at the limit.
 * Errors `fn` throws itself pass through unchanged. Calls may nest.
 */
export function withTimeLimit<T>(fn: () => T): T {
  const slots = globalThis as unknown as Record<symbol, unknown>;
  const outer = slots[SLOT];
  slots[SLOT] = fn;
  try {
    return CALL_SLOT.runInThisContext({
      timeout: RULE_TIME_LIMIT_MS,
      displayErrors: false,
    }) as T;
  } catch (err) {
    if (
      (err as { code?: unknown } | null)?.code ===
      "ERR_SCRIPT_EXECUTION_TIMEOUT"
    ) {
      throw new RuleTimeLimitError();
    }
    throw err;
  } finally {
    slots[SLOT] = outer;
  }
}

/** What the agent reads when a rule was stopped before it could decide. */
export function timeLimitReason(): string {
  return (
    `this rule was still reading the command after ${RULE_TIME_LIMIT_MS / 1_000} s and was stopped, ` +
    "because a rule that does not finish freezes pi. The call was not judged, so it was not run. " +
    "The usual cause is a regular expression in the rule that backtracks on a long or heavily " +
    "escaped line. Write the script to a file and run the file, and tell the user this rule needs a fix."
  );
}
