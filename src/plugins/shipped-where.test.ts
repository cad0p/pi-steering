// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * The shipped plugins declare which machine they are for.
 *
 * `where` is subtractive: a rule without it is a LAPTOP rule (issue #161),
 * so a shipped rule that forgets the field silently disappears from every
 * slice's rule layer while staying green here. That is the quiet half of
 * the fail-safe, and it is the half that costs a slice its rails — the
 * shipped git and rm guards are about repositories and files, which exist
 * on a slice exactly as they do here, so every one of them is `"both"`.
 *
 * A shipped rule that is genuinely laptop-only would have to be a
 * deliberate edit to this list, with its reason written down beside it.
 *
 * The field is pinned here rather than asserted per rule file so one
 * review covers the whole ship surface, and a new rule cannot be added
 * without meeting this test.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import gitPlugin from "./git/index.ts";
import rmPlugin from "./rm/index.ts";

/** Every rule the shipped plugins register, with the plugin that owns it. */
const SHIPPED = [
  { plugin: "git", rules: gitPlugin.rules ?? [] },
  { plugin: "rm", rules: rmPlugin.rules ?? [] },
] as const;

describe("shipped plugins: where", () => {
  it("registers at least the guards this file was written for", () => {
    // A count, so a plugin that loses its rules cannot pass the loop
    // below by iterating over nothing.
    assert.deepEqual(
      SHIPPED.map((entry) => entry.rules.length),
      [4, 1],
    );
  });

  for (const { plugin, rules } of SHIPPED) {
    for (const rule of rules) {
      it(`${plugin}: ${rule.name} is marked for both machines`, () => {
        assert.equal(rule.where, "both");
      });
    }
  }
});
