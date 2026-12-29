// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The release's own gate: does the assembled steering tree actually load?
//
// Main's condition (2026-12-22): the pc-agentd extension refuses every tool that
// could change something when the engine will not load, so an agent is never
// left unguarded — but a slice whose agent is refused everything is still a
// broken slice. The converge therefore runs THIS before it calls the release
// done, and a non-zero exit fails the run, so a tree with a missing engine, a
// missing dependency, a rules file that throws or a pinned rules commit that no
// longer compiles never reaches a tenant.
//
// It answers the same questions the extension will:
//   1. the engine build imports and exports createDurableSteering;
//   2. the rules in `<agentDir>/steering` load with the project layer OFF — the
//      mode a slice runs — and produce no load error.
//
// Usage (as root, from the release root):
//   node adapters/pc-agentd/check-engine.mjs
// Environment, as for the extension: PC_STEERING_ENGINE, PC_STEERING_AGENT_DIR,
// PC_STEERING_PROJECT_LAYER, and PC_STEERING_CHECK_CWD for the folder to check in
// (it does not change which root rules load; it is the folder a slice's first
// call would run in).
import { fileURLToPath } from "node:url";

const ENGINE_URL =
  process.env.PC_STEERING_ENGINE ??
  new URL("../../engine/dist/durable.js", import.meta.url).href;
const AGENT_DIR =
  process.env.PC_STEERING_AGENT_DIR ??
  fileURLToPath(new URL("../../", import.meta.url));
const PROJECT_LAYER =
  process.env.PC_STEERING_PROJECT_LAYER === "trust" ? "trust" : "off";
const CWD = process.env.PC_STEERING_CHECK_CWD ?? process.cwd();

function fail(what, why) {
  console.error("[pc-steering] CHECK FAILED: " + what);
  console.error("[pc-steering] " + why);
  console.error(
    "[pc-steering] A slice would refuse every tool that could change something " +
      "until this is fixed. Do not ship this tree.",
  );
  process.exit(1);
}

let mod;
try {
  mod = await import(ENGINE_URL);
} catch (err) {
  fail(
    "the steering engine does not import",
    String(err instanceof Error ? err.message : err) +
      " (from " +
      ENGINE_URL +
      ")",
  );
}
if (typeof mod.createDurableSteering !== "function") {
  fail(
    "the steering engine is not a pi-steering build",
    ENGINE_URL + " has no createDurableSteering export",
  );
}

let loadError;
try {
  const steering = mod.createDurableSteering({
    cwd: CWD,
    agentDir: AGENT_DIR,
    projectLayer: PROJECT_LAYER,
    // A build failure is what we are looking for; keep its line in the report.
    notify: (level, message) => {
      // The engine's own lines already carry their marker.
      if (level !== "info") console.error(message);
    },
  });
  loadError = await steering.loadError({ cwd: CWD });
} catch (err) {
  fail(
    "the steering engine could not be built",
    String(err instanceof Error ? err.message : err),
  );
}

if (loadError !== null) {
  fail(
    "the steering rules do not load",
    "root layer " +
      AGENT_DIR +
      "/steering (project layer " +
      PROJECT_LAYER +
      "): " +
      loadError,
  );
}

console.log(
  "[pc-steering] ok: engine " +
    ENGINE_URL +
    ", rules " +
    AGENT_DIR +
    "/steering (project layer " +
    PROJECT_LAYER +
    ")",
);
