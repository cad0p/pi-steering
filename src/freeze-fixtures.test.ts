// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Pins the freeze fixture project's steering config
 * (`test/freeze-fixtures/project/.pi/steering/index.ts`).
 *
 * The memory-budget freeze gate measures a scripted turn whose one bash tool
 * call this config blocks (see `test/freeze-fixtures/README.md`). If the
 * fixture quietly stopped firing — a leaf renamed, a descriptor that stopped
 * covering the flag, a rule filtered out by the merge — the gate would still
 * pass (a budget is an upper bound) while measuring no evaluation at all.
 * This test is the cheap, always-run half of that guard; the workflow's
 * `.github/scripts/freeze-turn-check.mjs` is the other (it proves the turn
 * reached `tool_call` at all).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadSteeringConfig } from "./loader.ts";
import { expectBlocks, loadHarness } from "./testing/index.ts";

const HERE = import.meta.dirname;
const FIXTURE_PROJECT = join(HERE, "..", "test", "freeze-fixtures", "project");

describe("freeze fixtures: the scripted turn's config", () => {
  it("blocks `git push --force` and allows `git push`", async () => {
    // Hermetic: the global layer (<agentDir>/steering) is pointed at an empty
    // directory, so a developer's own config cannot change this verdict.
    const agentDir = mkdtempSync(join(tmpdir(), "pi-steering-freeze-agent-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const { config, diagnostics } = await loadSteeringConfig(FIXTURE_PROJECT);
      assert.deepEqual(diagnostics, []);
      const harness = loadHarness({ config });

      const blocked = await expectBlocks(
        harness,
        { command: "git push --force origin main" },
        { rule: "fixture-no-force-push" },
      );
      assert.match(blocked.reason ?? "", /fixture-no-force-push/);

      await assert.rejects(() =>
        expectBlocks(harness, { command: "git push origin main" }),
      );
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("has no imports at all", () => {
    // The freeze loader resolves this file through a fresh jiti instance, and
    // even a type-only import is enough to make that load the target at
    // runtime: measured, an `import type` of src/schema.ts for a `satisfies`
    // annotation made the probe count one moduleReEvals of
    // @cad0p/unbash-walker/dist/index.js, charged to the extension. A value
    // import does the same, one per transitive module. The fixture must keep
    // counting none.
    const source = readFileSync(
      join(FIXTURE_PROJECT, ".pi", "steering", "index.ts"),
      "utf8",
    );
    const imports = source
      .split("\n")
      .filter(
        (line) =>
          /^\s*(import|export)\s+[^(\s]/.test(line) && /from\s+["']/.test(line),
      );
    assert.deepEqual(imports, []);
  });
});
