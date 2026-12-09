// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Regression: a rule never blocks pi's main thread on a path a tool
 * call names (S4, see `./INVARIANTS.md`).
 *
 * 2026-12-08/09: `gh pr create … --body-file /dev/stdin <<EOF` froze
 * real pi sessions twice. Rules ran on pi's MAIN thread, inside the pi
 * process (TUI + every in-process subagent), and `readFileSync`'d the
 * path: inside pi `/dev/stdin` is pi's raw-mode terminal, so the
 * read-to-EOF never returned. A FIFO with no writer is the
 * deterministic stand-in — it blocks in `open` itself.
 *
 * Two levels here:
 *   - harness-level: `loadHarness`-built predicates get a working
 *     `ctx.readFile` (content for a regular file, `null` for a missing
 *     path) with no extra wiring;
 *   - child-process: a predicate reading a writer-less FIFO through
 *     `ctx.readFile` completes, proved under `spawnSync` timeout because
 *     a blocked main thread also blocks `node:test`'s own timeout.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  expectAllows,
  expectBlocks,
  loadHarness,
  mockContext,
} from "./testing/index.ts";

const here = dirname(fileURLToPath(import.meta.url));

let dir: string;
let fifo: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-steering-readfile-freeze-"));
  fifo = join(dir, "body.fifo");
  execFileSync("mkfifo", [fifo]);
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A one-rule harness whose predicate reads the given path via ctx.readFile. */
function bodyReaderHarness(path: string, onRead: (s: string | null) => void) {
  return loadHarness({
    config: {
      // Explicit-strict descriptor: `gh` consumes nothing (the rule
      // only reads a path), but a basename with no descriptor is a
      // loud MissingDescriptorError by design.
      plugins: [{ name: "gh-strict", cliDescriptors: { gh: {} } }],
      rules: [
        {
          name: "reads-named-body",
          tool: "bash",
          command: "gh",
          reason: "body path read",
          when: {
            condition: async (ctx) => {
              const body = await ctx.readFile(path);
              onRead(body);
              return body?.includes("closes #1") === true;
            },
          },
        },
      ],
    },
  });
}

describe("ctx.readFile: the harness provides the safe read", () => {
  it("reads a regular file a command names", async () => {
    const file = join(dir, "body.md");
    writeFileSync(file, "closes #1\n");
    let seen: string | null = null;
    const harness = bodyReaderHarness(file, (body) => {
      seen = body;
    });
    await expectBlocks(
      harness,
      { command: `gh pr create --body-file ${file}` },
      { rule: "reads-named-body" },
    );
    assert.equal(seen, "closes #1\n");
  });

  it("resolves null for a missing path, so the rule simply does not fire", async () => {
    const missing = join(dir, "absent.md");
    let seen: string | null = "not-called";
    const harness = bodyReaderHarness(missing, (body) => {
      seen = body;
    });
    await expectAllows(harness, {
      command: `gh pr create --body-file ${missing}`,
    });
    assert.equal(seen, null);
  });

  it("mockContext hands plugin unit tests the same safe read", async () => {
    const file = join(dir, "unit-body.md");
    writeFileSync(file, "closes #1\n");
    const ctx = mockContext();
    assert.equal(await ctx.readFile(file), "closes #1\n");
    assert.equal(await ctx.readFile(fifo), null);
  });

  it("evaluates a predicate reading a writer-less FIFO without hanging", () => {
    const run = spawnSync(
      process.execPath,
      [join(here, "readfile-freeze-probe.ts")],
      {
        cwd: here,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PI_STEERING_READFILE_FIFO: fifo },
      },
    );
    assert.equal(
      run.signal,
      null,
      `probe hung (killed by ${run.signal}): ctx.readFile blocked on the FIFO\n${run.stderr}`,
    );
    assert.equal(run.status, 0, run.stderr);
    const line = run.stdout
      .trim()
      .split("\n")
      .reverse()
      .find((l) => l.startsWith("{"));
    assert.ok(line, `no JSON line in probe output:\n${run.stdout}`);
    assert.deepEqual(JSON.parse(line), { done: true, observed: null });
  });
});
