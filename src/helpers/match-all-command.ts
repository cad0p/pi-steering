// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Runtime narrowing for the match-all `command:` arm (issue #154).
 *
 * The arm is `{ any: true, except?: string[] }` — see
 * {@link MatchAllCommand} in `schema.ts` for the contract. `except`
 * is a SKIP list: nothing resolves a descriptor for it, no declaration
 * is required, and an entry that names nothing real only makes the rule
 * stricter. Two call sites share these helpers, and they must agree:
 *
 *   - `buildEvaluator`'s load guard (`src/evaluator.ts`) validates the
 *     arm and its membership before any tool call;
 *   - `runPredicateChain` routes refs through it.
 *
 * Plain-JS callers can put any value behind the type, so both sides
 * read the arm structurally and never assume the shape the types
 * promise. Routing treats an `except` entry that is not a string as
 * not-matching (a basename is always a string); the load guard is what
 * refuses that entry, naming the rule.
 */

import type { MatchAllCommand } from "../schema.ts";

/**
 * True when `command` is the match-all arm and its `any`
 * discriminant is exactly `true`.
 *
 * A non-object, an array (the list arm), or an object whose `any` is
 * anything else (`false`, `"yes"`, `1`, absent) is NOT the arm:
 * routing falls through to the exact-basename path, and the load guard
 * refuses the value — the widest routing shape in the schema must never
 * be reached by accident.
 */
export function isMatchAllCommand(
  command: unknown,
): command is MatchAllCommand {
  return (
    command !== null &&
    typeof command === "object" &&
    !Array.isArray(command) &&
    (command as { any?: unknown }).any === true
  );
}

/**
 * Raw `except` entries of an arm-shaped value, UNVALIDATED.
 *
 * Absent → `[]`. A present non-array (`except: "git"`, reachable only
 * through a cast) → `[]` here (nothing to skip) and a load refusal
 * naming the rule; routing and validation both read this single
 * accessor so they cannot disagree about what the arm carries.
 */
export function matchAllExceptOf(command: object): readonly unknown[] {
  const raw = (command as { except?: unknown }).except;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Whether an arm-shaped value's `except` skips `basename` (exact
 * equality — names only, never patterns or regexes).
 */
export function matchAllSkips(command: object, basename: string): boolean {
  return matchAllExceptOf(command).includes(basename);
}
