// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Frozen fixture project for `pi-memory-budget freeze` — see
// test/freeze-fixtures/README.md. The freeze run launches pi here, so the
// project layer resolves to THIS file: one real config load (jiti), one
// plugin merge, and two rules that evaluate on every tool call.
//
// Deliberately a type-only import: the transpiler erases `import type`, so
// this file evaluates nothing inside pi-steering's root. A value import
// (even of one helper) would re-evaluate files the `-e src/index.ts`
// entry already evaluated, and the probe counts those as
// `moduleReEvals` — a fixture artifact, not a cost of the extension.

import type { SteeringConfig } from "../../../../../src/schema.ts";

// One declaration, two consumers: the descriptor table below and the rule's
// leaf reference. Hand-building the literal twice is what the repo's
// zero-literal pin forbids (src/command-filter.test.ts) — the doctrine holds
// for a fixture that is meant to look like a real config.
const FORCE = { aliases: ["-f", "--force"], takesValue: false } as const;

export default {
  plugins: [
    {
      name: "fixture-facts",
      cliDescriptors: { git: { flags: { force: FORCE } } },
    },
  ],
  rules: [
    {
      name: "fixture-no-force-push",
      tool: "bash",
      command: "git",
      when: {
        subcommand: "push",
        flag: { anyOf: [FORCE] },
      },
      // Fires on the scripted turn's tool call, so the turn phase measures
      // the block path: walker + descriptor arity, predicate leaves, reason
      // formatting, block-reason tag.
      reason: "Fixture: force pushes are blocked in the freeze project.",
    },
    {
      name: "fixture-no-env-write",
      tool: "write",
      field: "path",
      pattern: /\.env$/,
      reason: "Fixture: writing a .env file is blocked in the freeze project.",
    },
  ],
} satisfies SteeringConfig;
