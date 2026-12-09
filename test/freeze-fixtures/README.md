# Freeze fixtures for the main-thread cost gate

Pinned, hermetic fixtures for `pi-memory-budget freeze` (and the `fresh` case
of `pi-memory-budget run`): whoever runs the gate in CI uses these, never the
live extension set, and never a developer's global steering config.

- `project/` is the working directory pi is launched in. Its
  `.pi/steering/index.ts` is a small user config — one inline CLI descriptor
  table, a bash rule that blocks `git push --force`, a write rule for
  `.env` — so the `fresh`/`resume` startup phases pay a real config load
  (jiti), a real plugin merge, and a real rule set, and the `turn` phase's
  scripted bash call is really evaluated (and blocked).
  The config imports `type` only, on purpose: a value import of pi-steering's
  own sources would re-evaluate files the `-e src/index.ts` entry already
  evaluated, and the probe counts that as `moduleReEvals` — a fixture
  artifact, not a cost of the extension.
- `fx-tool-probe/` is a fixture extension with **its own `package.json`**, so
  the probe charges its counts to the `freeze-fixtures` owner instead of
  inflating pi-steering's rows. It starts one async child per bash
  `tool_call`, which makes "the scripted turn really reached the tool-call
  surface" a countable number (`freeze-fixtures.turn.asyncSpawn = 1`);
  `.github/scripts/freeze-turn-check.mjs` asserts the same number on the JSON
  after the run, because a budget is a maximum and under-spending only prints a
  ratchet note. It must be listed **before** `src/index.ts`: pi stops at the
  first `tool_call` handler that blocks, so a probe declared after the
  steering entry would never see a call steering blocks.
- `budget.json` carries both the `freeze` section (the gate) and nothing else:
  the memory run's budgets are the tool's approved defaults (see the parent
  README's "Performance notes").

## Recording the expected counts

```bash
pnpm exec pi-memory-budget freeze \
  --cwd "$PWD/test/freeze-fixtures/project" \
  --fixtures-dir "$RUNNER_TEMP/pmb-fixtures" \
  --scenarios fresh,resume,turn,reload --runs 2 --session-mb 2 \
  --pi "$PWD/node_modules/.bin/pi" \
  --extension "$PWD/test/freeze-fixtures/fx-tool-probe/index.js" \
  --extension "$PWD/src/index.ts" \
  --env "PMB_HARNESS_SCRIPT=$TURN_SCRIPT" \
  --env JITI_FS_CACHE=1 \
  --config "$PWD/test/freeze-fixtures/budget.json" \
  --report freeze-report.md --json freeze-report.json --record
```

Two environment seams are not optional, and each one is a measurement decision:

- `PMB_HARNESS_SCRIPT` replaces the scripted provider's turn for the `turn`
  scenario, whose built-in script is a text answer (`[{"text":"pmb-ok",
  "sync":true}]`) and would never enter `tool_call`. The value is the JSON
  array `[{"tool":"bash","args":{"command":"git push --force origin main",
  "description":"freeze turn fixture"}},{"text":"fixture-done"}]`; the second
  entry answers the model request that follows the block.
- `JITI_FS_CACHE=1` keeps jiti's file cache on, as it is in a real pi run.
  `freeze` sets `JITI_FS_CACHE=false` so transpile *timings* are uniform
  across runs; with the cache off, jiti also re-transpiles a `.js` dependency
  once per internal route, which this extension's graph surfaces as
  `moduleReEvals: 3` on `@cad0p/unbash-walker/dist/index.js` — a counting
  artifact of the seam, not a module the extension loads twice (measured: 3
  with the cache off, 0 with it on). Reported upstream in pi-memory-budget.

`--session-mb 2` keeps the resumed-session fixture small on purpose:
pi-steering does not read session history, so the `resume` scenario is there to
prove startup on a resumed session is the same shape as `fresh`, not to
measure session scaling (that is the memory run's `long` case, which pi-steering
does not gate — its cost is per process, not per session).

## What is waived, and why

`reload`'s `moduleReEvals` is waived with a reason in `budget.json`:
`ctx.reload()` re-evaluates the whole extension set *by design*, so every
module is a fresh evaluation of an already-evaluated file. Gating that class
would fail on every reload, and declaring a maximum would fail the first time a
source file is added. The reload phase still gates `syncSpawn`, `asyncSpawn`,
`bigSyncFs` and `qualifiedBlocks` — the classes a reload must not cost.

`--record` refuses to write `syncSpawn` and a block count the extension's own
sync call spans; neither is waived here (both measured 0 in every scenario).
