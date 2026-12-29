# Freeze fixtures for the main-thread cost gate

Pinned, hermetic fixtures for `pi-memory-budget freeze` (and the `fresh` case of
`pi-memory-budget run`): the CI gate uses these, never the live extension set,
and never a developer's global steering config.

- `project/` is the working directory pi is launched in. Its
  `.pi/steering/index.ts` is a small user config — one inline CLI descriptor
  table, a bash rule that blocks `git push --force`, a write rule for `.env` —
  so `fresh`/`resume` pay a real config load (jiti) and a real plugin merge,
  and the `turn` phase's scripted bash call is really evaluated (and blocked).
  It **imports nothing**: what the phase measures is this config's own load and
  the plugin merge, and a value import would add one `moduleEvals` per module it
  pulls in, charged to the extension — not a gated class, but a count nobody is
  judging. A type-only import costs nothing measurable: annotating this config
  with `satisfies SteeringConfig` (one `import type` of `src/schema.ts`) left
  every count identical (measured with pi-memory-budget 0.1.0-20261209.3: 32
  `moduleEvals` for pi-steering and 1 for the fixture, with and without it).
  That was not true of the older checker, which counted import *requests* and
  surfaced the annotation as one `moduleReEvals` of
  `@cad0p/unbash-walker/dist/index.js`; the no-imports rule stays as hygiene,
  pinned by `src/freeze-fixtures.test.ts`.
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
  --scenarios fresh,resume,turn,reload --runs 2 --warmup 1 --session-mb 2 \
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
`--record` cannot express: move the `reload.moduleReEvals` entry back into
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
- `JITI_FS_CACHE=1` — the freeze runner defaults the cache to `false` so
  transpile *timings* are uniform, and that is exactly what makes `--warmup`
  warm something: with the cache off every run transpiles, so a discarded run
  leaves no transpiled artifact behind (the report's warm-up line says so).
  With the cache on, the warm-up pays jiti's transpile once and the measured
  runs read it, and a real pi run has the cache on. The old reason for this
  flag — that the cache state moved module *counts*, jiti re-transpiling a
  `.js` dependency once per internal route — is obsolete: the checker counts
  module *evaluations*, not import requests, so the cache state no longer moves
  a count (pi-memory-budget#38).
- `--warmup 1` — one discarded candidate run **per scenario** before the
  measured ones, never counted and never gated. jiti's fs cache lives per
  checkout, and the first-ever load of the graph transpiles it: measured on a
  cold runner, `fresh` counted one 1491 KiB sync write of jiti's own cache and
  `moduleReEvals: 3` on `@cad0p/unbash-walker/dist/index.js` (4 evaluations
  of a file a warm run evaluates once). That is a one-off per machine, not a
  cost a session repeats, and it lands on whichever scenario runs first. The
  checker's own default is already 1 (measured locally: four discarded runs,
  11.1 s total); passed explicitly so the decision survives a default change.
  It replaces the hand-written `fresh`-only warm-up pre-run this repo carried
  until pi-memory-budget 0.1.0-20261209.3: same decision, per scenario, inside
  the run that is judged, and written to `meta.warmup` instead of a second
  report nobody reads.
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

`@cad0p/pi-steering.reload.moduleReEvals` is waived with a reason in
`budget.json`: `ctx.reload()` re-evaluates the whole extension set *by
design*, so every module is a fresh evaluation of an already-evaluated file.
Gating that class would fail on every reload, and declaring a maximum would
fail the first time a source file is added. The reload phase still gates
`syncSpawn`, `asyncSpawn`, `bigSyncFs` and `qualifiedBlocks` — the classes a
reload must not cost.

The fixture's own `reload.moduleReEvals` waiver is gone: it was reported
**unused**, because the checker now counts module *evaluations*
(pi-memory-budget#38) and a `require` is one only when the file is not already
in `require.cache`. The fixture extension is a `.js` file pi loads through
`require`, so a reload's require is a cache hit and nothing is re-evaluated
(measured 0, while the extension's own reload counts 29). A waiver that no
longer fires is reported, never kept silently.

`--record` refuses to write `syncSpawn` and a block count the extension's own
sync call spans; neither is waived here (both measured 0 in every scenario).
