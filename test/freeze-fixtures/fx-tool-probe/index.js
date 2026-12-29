// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Freeze fixture: proves the turn scenario really drove a bash tool call
// through the extension surface, and is countable when it did.
//
// The probe (see pi-memory-budget's "Freeze checks") counts async
// subprocesses started from an extension frame, so one async child per bash
// tool_call makes "the scripted turn reached tool_call" a gated number
// (freeze-fixtures.turn.asyncSpawn = 1) instead of an assumption: if the
// scripted-provider seam in CI ever silently degrades to a text-only turn,
// that row drops to 0 and fails the gate.
//
// Its own package.json is deliberate: the probe charges every count to the
// nearest package.json of the -e path, so this file's evaluations and spawns
// land on the `freeze-fixtures` owner and never inflate pi-steering's rows.
//
// Load it BEFORE src/index.ts: pi's runner stops at the first handler that
// blocks (core/extensions/runner.js emitToolCall), so a probe declared after
// the steering entry would never see a call steering blocks.
import { execFile } from "node:child_process";

export default function (pi) {
  pi.on("tool_call", (event) => {
    if (event?.toolName !== "bash") return undefined;
    execFile("true", () => {});
    return undefined;
  });
}
