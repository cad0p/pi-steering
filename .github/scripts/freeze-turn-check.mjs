#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Proof that the freeze run's "turn" scenario is not vacuous.
//
// The turn scenario answers one prompt with a scripted provider (see
// test/freeze-fixtures/README.md): the script's one entry is a bash tool call
// the fixture config blocks. A budget is a *maximum*, so if that seam ever
// degraded to a text-only turn (an upstream change to the scripted provider, a
// renamed env var, a fixture that stopped being found), every measured count
// would stay at or below its maximum and the gate would pass while measuring
// nothing. The fixture extension starts exactly one async child per bash
// tool_call, so this number is 1 when the call happened and 0 when it did not.
//
// Usage: node .github/scripts/freeze-turn-check.mjs freeze-report.json

import fs from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("usage: freeze-turn-check.mjs <freeze-report.json>");
  process.exit(2);
}

/** @type {any} */
let report;
try {
  report = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (err) {
  console.error(`freeze-turn-check: cannot read ${file}: ${String(err && err.message ? err.message : err)}`);
  process.exit(2);
}

// The probe charges every count to the nearest package.json of the -e path:
// test/freeze-fixtures/fx-tool-probe/package.json names this owner.
const OWNER = "freeze-fixtures";
const EXPECTED = 1;
const owners = report?.scenarios?.turn?.candidate?.ownersByPhase?.turn ?? {};
/** @type {number} */
const measured = owners?.[OWNER]?.asyncSpawn ?? 0;

if (measured !== EXPECTED) {
  console.error(
    `freeze-turn-check: the fixture extension counted ${measured} async spawn(s) in the turn phase, expected ${EXPECTED}.\n` +
      "The scripted turn did not reach a bash tool_call, so the freeze gate measured no steering evaluation.\n" +
      "Check: the PMB_HARNESS_SCRIPT --env value in .github/workflows/ci.yml, the fixture-extension order " +
      "(fx-tool-probe must come before src/index.ts), and pi-memory-budget's freeze-provider.\n" +
      `turn phase owners: ${JSON.stringify(owners)}\n`,
  );
  process.exit(1);
}

console.log(
  `freeze-turn-check: ${OWNER} counted ${measured} async spawn(s) in the turn phase — the scripted turn reached tool_call and the fixture rule evaluated.`,
);
