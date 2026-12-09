// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Frozen fixture project for `pi-memory-budget freeze` — see
// test/freeze-fixtures/README.md. The freeze run launches pi here (with
// --approve, so pi's project-trust decision is yes), so the project layer
// resolves to THIS file: one real config load through jiti, one plugin
// merge, and two rules that evaluate on every tool call.
//
// Deliberately imports NOTHING — not even `import type`. The freeze loader
// resolves this file through a fresh jiti instance, and a type-only import
// is enough to make it load the target at runtime: measured, importing
// `../../../../../src/schema.ts` for the `satisfies` annotation re-evaluated
// `@cad0p/unbash-walker/dist/index.js` once (1 moduleReEvals charged to the
// extension), while the same config with no import counts none. The
// annotation is not worth a fixture artifact in a never-acceptable class.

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
