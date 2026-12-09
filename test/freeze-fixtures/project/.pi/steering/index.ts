// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Frozen fixture project for `pi-memory-budget freeze` — see
// test/freeze-fixtures/README.md. The freeze run launches pi here (with
// --approve, so pi's project-trust decision is yes), so the project layer
// resolves to THIS file: one real config load through jiti, one plugin
// merge, and two rules that evaluate on every tool call.
//
// Deliberately imports NOTHING: what this fixture measures is the config load
// and the plugin merge, and a value import would add one moduleEvals per
// module it pulls in, charged to the extension. A type-only import is erased
// by jiti's transpile and costs nothing measurable — measured with
// pi-memory-budget 0.1.0-20261209.3, the `satisfies SteeringConfig` annotation
// over an `import type` of `../../../../../src/schema.ts` left every count
// identical (32 moduleEvals for pi-steering, 1 for the fixture). The older
// checker counted import *requests*, which is where the one moduleReEvals this
// comment used to warn about came from; keeping the fixture import-free is
// hygiene now, and src/freeze-fixtures.test.ts pins it.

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
};
