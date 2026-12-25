// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Regression: a rule never holds pi's main thread by computing (S4, see
 * `./INVARIANTS.md`).
 *
 * 2026-12-25: a regex in a user rule backtracked on a `node -e` script
 * with 44 backslashes and froze pi, with every subagent in the process,
 * until it was killed more than an hour later.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { withTimeLimit } from "./internal/time-limit.ts";

const here = dirname(fileURLToPath(import.meta.url));

describe("a rule that does not finish", () => {
  let out: Record<string, unknown> = {};

  before(() => {
    const run = spawnSync(
      process.execPath,
      [join(here, "time-limit-probe.ts")],
      { cwd: here, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(run.signal, null, `probe hung (${run.signal})\n${run.stderr}`);
    assert.equal(run.status, 0, run.stderr);
    const line = run.stdout
      .trim()
      .split("\n")
      .reverse()
      .find((l) => l.startsWith("{"));
    assert.ok(line, `no JSON line in probe output:\n${run.stdout}`);
    out = JSON.parse(line);
  });

  for (const site of [
    "predicate",
    "onUnknownAllow",
    "condition",
    "notCondition",
    "requires",
    "unless",
    "asyncPredicate",
    "writePattern",
    "otherCopy",
  ]) {
    it(`refuses the call and names the rule: ${site}`, () => {
      assert.match(
        String(out[site]),
        /\[steering:r@[^\]]+\] this rule was still/,
      );
      assert.match(String(out[site]), /Write the script to a file/);
    });
  }

  it("keeps the block when only the reason or onFire does not finish", () => {
    assert.match(String(out.reasonFn), /reason failed to format/);
    assert.match(String(out.onFire), /probe reason/);
  });

  it("does not exempt when the exemption does not finish", () => {
    assert.match(String(out.exemption), /probe reason/);
  });

  it("stops the override scan, and the rule's block stands", () => {
    assert.match(String(out.overrideScan), /probe reason/);
    assert.ok(Number(out.overrideScanMs) < 10_000, String(out.overrideScanMs));
  });

  it("stops an observer and still runs the next one", () => {
    assert.deepEqual(out.observers, ["next"]);
  });

  it("leaves the process working: next call, timers, pending promises", () => {
    assert.equal(out.afterwards, "allowed");
    assert.equal(out.pending, "kept");
    assert.equal(out.timersRun, true);
  });
});

describe("withTimeLimit", () => {
  it("returns the value, nests, and passes the caller's errors through", () => {
    assert.equal(
      withTimeLimit(() => withTimeLimit(() => 1) + 1),
      2,
    );
    const mine = new TypeError("mine");
    assert.throws(
      () =>
        withTimeLimit(() => {
          throw mine;
        }),
      (err) => err === mine,
    );
  });

  it("hands an async function's promise back untouched", async () => {
    assert.equal(await withTimeLimit(async () => "later"), "later");
  });
});
