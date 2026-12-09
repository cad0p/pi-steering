# Freeze fixtures for the main-thread cost gate

Pinned, hermetic fixtures for `pi-memory-budget freeze` (and the `fresh` case of
`pi-memory-budget run`): the CI gate uses these, never the live extension set,
and never a developer's global steering config.

- `project/` is the working directory pi is launched in. Its
  `.pi/steering/index.ts` is a small user config — one inline CLI descriptor
  table, a bash rule that blocks `git push --force`, a write rule for `.env` —
  so `fresh`/`resume` pay a real config load (jiti) and a real plugin merge,
  and the `turn` phase's scripted bash call is really evaluated (and blocked).
  It **imports nothing, not even `import type`**: the freeze loader resolves it
  through a fresh jiti instance, and a type-only import is enough to make that
  load the target at runtime — measured, annotating this config with
  `satisfies SteeringConfig` (one `import type` of `src/schema.ts`) made the
  probe count one `moduleReEvals` of `@cad0p/unbash-walker/dist/index.js`,
  charged to the extension. Without imports it counts none.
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
- `budget.json` is the gate: the `freeze` section only. The memory run's
  budgets are the checker's approved defaults.

## Running and recording

```bash
pnpm add -D @cad0p/pi-memory-budget@next
npm install --prefix "$RUNNER_TEMP/pi" @earendil-works/pi-coding-agent@1.8.0

pnpm exec pi-memory-budget freeze \
  --cwd "$PWD/test/freeze-fixtures/project" \
  --fixtures-dir "$RUNNER_TEMP/pmb-fixtures" \
  --scenarios fresh,resume,turn,reload --runs 2 --session-mb 2 \
  --pi "$RUNNER_TEMP/pi/node_modules/.bin/pi" \
  --pi-arg=--approve \
  --extension "$PWD/test/freeze-fixtures/fx-tool-probe/index.js" \
  --extension "$PWD/src/index.ts" \
  --env "PMB_HARNESS_SCRIPT=$TURN_SCRIPT" \
  --env JITI_FS_CACHE=1 \
  --config "$PWD/test/freeze-fixtures/budget.json" \
  --report freeze-report.md --json freeze-report.json
```

Add `--record` to rewrite the measured maxima, then restore by hand what
`--record` cannot express: move the two `reload.moduleReEvals` entries back into
`waivers`, and put back the four `any.<scenario>.qualifiedBlocks = 1` rows it
only writes for the scenario that happened to measure one (see below). Every choice in
that command line is a measurement decision:

- `--pi` **out of tree** — the probe charges a stack frame to the nearest
  extension root, and the extension root here is the repo. A pi installed by
  `pnpm` lives inside it, so pi's own frames (a sync read of its bundle, the
  bash tool's spawn) land on pi-steering's rows: measured in-tree, `fresh`
  showed `bigSyncFs +1` and `turn` showed `asyncSpawn -1` against vanilla.
  Out of tree they attribute to `pi-core` and cancel.
- pi is **pinned to 1.8.0** for two reasons: `freeze` hardcodes `--no-mcp` in
  its isolation flags and pi 0.84.1 — this repo's lockfile pi — rejects it, and
  a gate should measure one deliberate version rather than a floating one.
  Bump the pin together with the repo's pi (weekly drift check).
- `--pi-arg=--approve` — a fresh machine has no project-trust store, so pi
  resolves the fixture project as untrusted, and pi-steering's project layer
  (the very config the turn scenario evaluates) is skipped. `--approve` is
  pi's documented "trust project-local files for this run"; without it the gate
  measures an extension with zero rules.
- `PMB_HARNESS_SCRIPT` — the scripted provider's built-in turn is a text
  answer (`[{"text":"pmb-ok","sync":true}]`) and never enters `tool_call`. The
  value used is the JSON array
  `[{"tool":"bash","args":{"command":"git push --force origin main","description":"freeze turn fixture"}},{"text":"fixture-done"}]`;
  the second entry answers the model request that follows the block.
- `JITI_FS_CACHE=1` — `freeze` sets `JITI_FS_CACHE=false` so transpile
  *timings* are uniform, but the cache state also moves module *counts*: with it
  off, jiti re-transpiles a `.js` dependency once per internal route, which
  this extension's graph surfaces as `moduleReEvals: 3` on
  `@cad0p/unbash-walker/dist/index.js` (measured: 3 with the cache off, 0 with
  it on). A real pi run has the cache on. Reported upstream in pi-memory-budget.
- **one discarded run first** (`--scenarios fresh --runs 1`) — jiti's fs
  cache lives per checkout, and the first load of the graph transpiles it:
  measured on a cold runner, `fresh` counted one 1491 KiB sync write of
  jiti's own cache and `moduleReEvals: 3` on
  `@cad0p/unbash-walker/dist/index.js` (4 evaluations of a file a warm run
  evaluates once). That is a one-off per machine, not a cost a session
  repeats, and it lands on whichever scenario runs first — so CI warms the
  cache once and gates the steady state.
- `--session-mb 2` keeps the resumed-session fixture small on purpose:
  pi-steering does not read session history, so `resume` proves startup on a
  resumed session has the same shape as `fresh`, not how memory scales with a
  session (that is the memory run's `long` case, which pi-steering does not
  gate — its cost is per process, not per session).

## What is declared above zero, and why

The scenario-level block row (`any.<scenario>.qualifiedBlocks = 1`) is declared,
not waived. On a quiet `ubuntu-latest` runner vanilla pi blocks its own main
thread past the 75 ms gate in every run (the checker's README measured
158-175 ms, unattributed, no sync call behind it), so loading an extension that
does real startup work shifts the candidate-minus-vanilla count by one — and
which scenario absorbs that shift moves between runs (measured: 0 in `fresh`
and `resume` on one run, 1 in `resume` on the next). Declaring 1 turns the row
into a ratchet: a block the extension itself causes adds a whole one on top and
fails, while one pi-core startup block shifting across the run does not red the
build. A block an extension's own sync call spans is never recorded and fails on
any host regardless of this number.

`freeze.validity.vanillaQualifiedBlocks = 1` is the companion host seam: the
checker otherwise requires vanilla pi to count the *same* number of qualified
blocks in every run of the job, and a shared `ubuntu-latest` runner moves that
count by one between runs (measured: vanilla 1,1,1,1 then 1,0 in the next job),
which makes the block row INCONCLUSIVE (exit 3) without anyone's code having
changed. One is the tolerance for a runner, not for the extension: a block the
extension adds still lands on top of the declared 1 and fails, and the job
retries once on exit 3 — never on exit 1, which is a real verdict.

## What is waived, and why

`reload`'s `moduleReEvals` is waived with a reason in `budget.json`:
`ctx.reload()` re-evaluates the whole extension set *by design*, so every
module is a fresh evaluation of an already-evaluated file. Gating that class
would fail on every reload, and declaring a maximum would fail the first time a
source file is added. The reload phase still gates `syncSpawn`, `asyncSpawn`,
`bigSyncFs` and `qualifiedBlocks` — the classes a reload must not cost.

`--record` refuses to write `syncSpawn` and a block count the extension's own
sync call spans; neither is waived here (both measured 0 in every scenario).
