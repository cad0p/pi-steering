// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Child-process probe for `readfile-freeze.test.ts` (not a test file
 * itself).
 *
 * Runs a FULL harness evaluation whose rule reads a writer-less FIFO
 * through `ctx.readFile` — the same shape as `gh pr create --body-file
 * /dev/stdin` inside pi, where the path is a read that never returns.
 * If `ctx.readFile` ever degrades to a blocking read, this process's
 * main thread blocks for good (and `node:test`'s own timeout can't fire
 * either, because the runner is that same thread), so the parent runs
 * this file under `spawnSync` with a timeout: a hang IS the failure.
 *
 * Prints one JSON line: `{ done: true, observed }` where `observed` is
 * what `ctx.readFile` returned from the FIFO (expected `null`).
 */

import { expectBlocks, loadHarness } from "./testing/index.ts";

const fifo = process.env.PI_STEERING_READFILE_FIFO;
if (fifo === undefined) {
  throw new Error("PI_STEERING_READFILE_FIFO not set");
}

let observed: string | null | undefined;

const harness = loadHarness({
  config: {
    // Explicit-strict descriptor for `gh` (see the parent test).
    plugins: [{ name: "gh-strict", cliDescriptors: { gh: {} } }],
    rules: [
      {
        name: "probe-reads-named-body",
        tool: "bash",
        command: "gh",
        reason: "probe: the body path was read",
        when: {
          condition: async (ctx) => {
            observed = await ctx.readFile(fifo);
            return true;
          },
        },
      },
    ],
  },
});

// The block verdict is the proof that the whole evaluation ran: the
// predicate awaited ctx.readFile and the rule fired afterwards.
await expectBlocks(
  harness,
  { command: `gh pr create --title t --body-file ${fifo}` },
  { rule: "probe-reads-named-body" },
);

console.log(JSON.stringify({ done: true, observed }));
process.exit(0);
