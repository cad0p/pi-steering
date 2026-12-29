// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Type-budget pin — a global-scale `defineConfig` call must typecheck.
 *
 * `defineConfig` resolves its name unions (`AllObserverNames`,
 * `AllWrites`, `AllRuleNames`, `AllBasenames`, `PluginExemptionTargets`)
 * INSIDE the constraint of its `R` type parameter, i.e. several levels
 * below the call itself. TypeScript caps type-instantiation nesting at
 * 100 levels, so every walk over `plugins:` that costs one nesting level
 * PER ELEMENT eats the config author's budget twice over: once per
 * walker, and once per plugin.
 *
 * Measured 2026-12-10 on the pi-config global steering config (~50
 * plugins, ~120 inline rules): the config sat at the ceiling, and ONE
 * extra bare `{ name: "scratch" }` plugin — or ONE extra
 * `PiSteeringPredicates` key — turned the whole `defineConfig(` call into
 * TS2589 "Type instantiation is excessively deep and possibly infinite".
 * Nothing could be added to the config any more.
 *
 * The fix is in the walkers themselves (`FromPluginField`,
 * `PluginExemptionTargets`, `Basename`): a homomorphic mapped type plus a
 * `[number]` index projects the same union in CONSTANT nesting depth.
 * Post-fix measurement on that same global config: 150 extra plugins and
 * 60 extra predicate keys, `tsc --noEmit` clean.
 *
 * The fixture below pins the property, not the mechanism: a config whose
 * `plugins:` tuple is {@link WIDE} entries deep must typecheck, must
 * project the right unions, and must still reject a `when.missing.event`
 * that no rule / observer in the config declares. Restoring a recursive
 * `[infer First, ...infer Rest]` walker makes this file fail to compile
 * with TS2589 — that is the point of the pin.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AllBasenames,
  AllObserverNames,
  AllPluginNames,
  AllRuleNames,
  AllWrites,
} from "./define-config.ts";
import { defineConfig } from "./define-config.ts";
import type { Plugin, Rule } from "./schema.ts";

/**
 * How many plugins the fixture declares. Chosen far past the per-element
 * depth a recursive walker can afford inside `defineConfig` (measured
 * ceiling before the fix: ~50 real plugins + 1 extra), while staying
 * cheap enough for every CI matrix leg.
 */
const WIDE = 120;

/** `N` copies of `T`, built as a tuple at the type level (no runtime cost). */
type Repeat<
  T,
  N extends number,
  Acc extends readonly T[] = readonly [],
> = Acc["length"] extends N ? Acc : Repeat<T, N, readonly [...Acc, T]>;

/** Structural type equality — both directions, so a widening fails the pin. */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/**
 * One self-contained plugin that contributes to every projection:
 * a rule (`AllRuleNames`), a predicate + CLI descriptors
 * (`AllBasenames`), an observer (`AllObserverNames`), two `writes`
 * (`AllWrites`), and a shipped exemption targeting its own rule
 * (`PluginExemptionTargets`).
 */
const widePlugin = {
  name: "wide",
  cliDescriptors: { git: {}, rm: {} },
  predicates: { wideFlag: () => false },
  rules: [
    {
      name: "wide-rule",
      tool: "write",
      field: "path",
      pattern: /wide/,
      writes: ["wide-rule-fired"],
      reason: "fixture",
    },
  ],
  observers: [
    {
      name: "wide-observer",
      onResult: () => {},
      writes: ["wide-observed"],
    },
  ],
  exemptions: [{ rule: "wide-rule", when: { cwd: /wide/ } }],
} as const satisfies Plugin;

type WidePlugins = Repeat<typeof widePlugin, typeof WIDE>;

// ---------------------------------------------------------------------------
// Projection correctness at width — one literal each, never a widened string.
// ---------------------------------------------------------------------------

const ruleNames: Equal<
  AllRuleNames<WidePlugins, readonly []>,
  "wide-rule"
> = true;
const pluginNames: Equal<AllPluginNames<WidePlugins>, "wide"> = true;
const observerNames: Equal<
  AllObserverNames<WidePlugins, readonly []>,
  "wide-observer"
> = true;
const writes: Equal<
  AllWrites<WidePlugins, readonly [], readonly []>,
  "wide-observed" | "wide-rule-fired"
> = true;
const basenames: Equal<AllBasenames<WidePlugins>, "git" | "rm"> = true;

// ---------------------------------------------------------------------------
// The budget itself: a defineConfig call this wide, with live typo checks.
// ---------------------------------------------------------------------------

/**
 * The fixture's `plugins:` value. Empty at runtime on purpose — this file
 * never loads a config into the engine, it only exercises `defineConfig`'s
 * type machinery, and 120 literal copies would cost the test runner for
 * nothing. The CAST is the fixture: `P` infers as `WidePlugins`.
 */
const widePlugins = [] as unknown as WidePlugins;

const wideConfig = defineConfig({
  plugins: widePlugins,
  disabledPlugins: ["wide"],
  disabledRules: ["wide-rule"],
  // Cross-checks the plugin-shipped exemption universe at width.
  exemptions: [{ rule: "wide-rule", when: { cwd: /wide/ } }],
  rules: [
    {
      name: "wide-needs-observation",
      tool: "write",
      field: "path",
      pattern: /wide/,
      // Resolves through AllWrites at width — a declared write, spelled
      // right, must be accepted.
      when: { missing: { event: "wide-observed", in: "agent_loop" } },
      reason: "fixture",
    },
    {
      name: "wide-exempts-itself",
      tool: "write",
      field: "path",
      pattern: /wide/,
      reason: "fixture",
    },
  ],
});

/**
 * The writes-union typo check, still live at width: an event no rule or
 * observer in this config declares is a compile error. Written as a typed
 * binding (not inside the `defineConfig` argument) so the
 * `@ts-expect-error` sits on the offending line.
 */
type WideRule = Rule<
  AllObserverNames<WidePlugins, readonly []>,
  AllWrites<WidePlugins, readonly [], readonly []>,
  AllBasenames<WidePlugins>
>;

const typoEvent: WideRule = {
  name: "wide-typo",
  tool: "write",
  field: "path",
  pattern: /wide/,
  // @ts-expect-error — "wide-observd" is not a declared write in this config
  when: { missing: { event: "wide-observd", in: "agent_loop" } },
  reason: "fixture",
};

describe("defineConfig type budget", () => {
  it("typechecks a wide plugins tuple (depth pin, compile-time only)", () => {
    // The pins above are compile-time; this keeps the file honest at
    // runtime (and fails loudly if the fixtures are ever deleted).
    assert.deepEqual(
      [ruleNames, pluginNames, observerNames, writes, basenames],
      [true, true, true, true, true],
    );
    assert.equal(typoEvent.name, "wide-typo");
    assert.equal(wideConfig.disabledRules?.[0], "wide-rule");
  });
});
