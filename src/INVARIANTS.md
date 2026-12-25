# Internal invariants — `S`, `E`, and `O` tags

Short reference for the load-bearing invariants flagged across the
engine source. These are NOT a public API contract — they are
maintainer shorthand to keep related call sites traceable across
files. Source comments cite the tag and rely on this file for the
definition.

This file ships with the package as a maintainer-facing glossary;
it is not part of the public API surface (no exports), but is
included in the npm tarball for source-readers consulting tagged
call sites on disk.

## Safety invariants (`S`)

The engine evaluates user-authored steering rules against
LLM-proposed tool calls. The `S` invariants are the layered defenses
that keep a buggy or malformed plugin / rule from silently
failing OPEN the gate.

### `S1` — fail-closed isolation

**Where:** `evaluator.ts` (`evaluateEvent` top-level wrap; per-rule
try/catch; `evaluateExemptionClause` per-exemption try/catch),
`evaluator-internals/predicates.ts` (per-predicate
try/catch in `runPredicateChain`; `onUnknownDefault` projection
parameter in `evaluateWhen` / `evaluateNotBlock` /
`readLeafOnUnknown`; the `ignoreExplicitModifiers` strict flag;
`validateExemptionWhenClauseShape`).

A `when`-path predicate that throws — built-in or plugin-supplied,
 sync or async — is treated as "rule does not fire", logged via
 `console.warn` with the rule name + `@<source>` tag + key, and
 evaluation continues with the next rule. `requires:`/`unless:`
 predicate fns project directionally instead (unknown → strict,
 warn logged in both cases, chain continues): a throwing `requires`
 fn counts as satisfied, a throwing `unless` fn counts as absent
 (issue #118). `MissingDescriptorError` is rethrown with rule context
 from every path — absent descriptors fail CLOSED (loud block), never
 warn+skip. Since #150 a rule that routes on an undeclared command
 basename is refused when the config is built (`buildEvaluator`'s
 membership guard), so this backstop is reached from a `requires`/`unless`
 fn that throws it and from a descriptor map mutated after the merge —
 not from a config as loaded, and not from an exemption clause (it
 evaluates the same routed ref, whose basename is declared by
 construction).

 Since #154 a rule may route with the match-all arm
 (`command: { any: true, except? }`). Such a rule resolves NO
 descriptor for its own `when:`: `runPredicateChain` binds
 `EMPTY_ARITY` into `ctx.command` and never calls `arityOf`, so this
 error is unreachable from an arm rule's own clauses even for a ref
 whose basename has no table (`mv`). An EXEMPTION targeting such a rule
 is a separate path — `evaluateExemptionClause` re-enters
 `evaluateWhen`, whose ARGV leaves call `arityOf` /
 `resolveDescriptor` themselves instead of reading the rule's
 `ctx.command`, so before review it threw here (counted as "no
 exemption": the carve-out was silently dead) or resolved a table the
 rule never bound. Both paths are now LOAD refusals
 (`buildEvaluator`): the argv-reading built-in leaves
 (`ARGV_LEAF_KEYS`) are refused on an arm rule and on every exemption
 whose target carries the arm, so the error is unreachable from either.
 `except` is NOT membership-checked: the arm's matched set is maximal
 and `except` only removes from it, so an entry naming nothing real
 skips nothing and the rule blocks MORE than intended — fail-CLOSED,
 the inverse of the `command:` case above.

 The top-level wrap in
 `evaluator.ts` is the outermost
catch: if the engine's own scaffolding throws (parse errors, walker
bugs, corrupted session JSONL), the tool is BLOCKED with an
engine-tagged reason so the agent sees the throw came from the
engine, not from a rule. (Both block paths — rule-fired and engine-
error — carry a fixed not-executed preamble before the tag; see
`BLOCK_REASON_PREAMBLE` / `ENGINE_ERROR_PREAMBLE` in
`src/helpers/block-reason-preamble.ts`.)

The same pattern applies to observers in `observer-dispatcher.ts` —
a throwing observer is isolated to its own dispatch and never
escalates.

**Exemption evaluation (registry carve-outs) is fail-closed in the
OPPOSITE projection** — a throwing exemption predicate or an unknown
leaf counts as "does not match" → the target guard still fires:

- `evaluateExemptionClause` runs `evaluateWhen` with
  `onUnknownDefault: "allow"` (unknown → false → no exemption)
  across all four projection sites: the `cwd` leaf, plugin-predicate
  leaves, `condition:`, and the `not:` block-level policy.
- STRICT fail-closed — NO escape hatch: exemption evaluation also
  passes `ignoreExplicitModifiers: true`, so ANY explicit
  `onUnknown:` modifier present in an exemption clause is IGNORED
  (the projection is hard "allow" at all four sites). Even an
  `as any`-smuggled `onUnknown: "block"` never exempts on unknown.
  Unknown-handling is a policy of the PRIMARY gate (the rule); a
  carve-out shipped by a third-party plugin can never weaken it.
  Enforced at three levels: type-level (`ExemptionWhenClause` in
  schema.ts — writing `onUnknown` in an exemption is a compile
  error), load-time (`validateExemptionWhenClauseShape` rejects a
  smuggled `onUnknown` — clause top level, not-block top level, and
  leaf object forms), and evaluation (this flag — defense-in-depth).
- Escapes `evaluateWhen` doesn't swallow
  (`UnknownPredicateError`, `evaluateMissing` shape throws) are
  caught per-exemption in `evaluateExemptionClause` — a throwing
  exemption predicate = "does not match" = guard fires. Warn logs
  label the EXEMPTION, not the target rule: the outer catch emits
  `exemption for rule "…" threw`, and throws swallowed INSIDE
  `evaluateWhen` (handler / `condition:` catches) carry the source
  tag `@exemption` instead of a rule source like `@git` / `@user`.

**`unless` disambiguation:** `Rule.unless` is a per-rule, same-rule-scope optional exemption field. The registry is the cross-plugin ACCUMULATION mechanism — exemption-by-name stacks across layers and plugins; `unless` only lives on the rule it exempts.

**Exemption target names** (`exemption.rule`) flow into the same
user-visible surfaces (orphan diagnostics, `pi-steering list`
output, evaluator warn logs), so they get the same treatment:
`validateName("rule", exemption.rule, "exemption")` inside
`validateUserConfigNames` (config exemptions) and `resolvePlugins`
(plugin exemptions; a malformed exemption drops the whole plugin,
mirroring the rule/observer skip), plus the `buildEvaluator`
defense-in-depth throw for direct-caller paths. Exemption `when:`
clauses also pass `validateExemptionWhenClauseShape` at
`buildEvaluator` time — an empty clause (`when: {}`) would be
vacuous-true and silently exempt its target rule, opening the
guard, and a smuggled `onUnknown` would weaken the rule's
fail-closed posture.

### `S2` — write-through-read consistency

**Where:** `evaluator-internals/context.ts` (`createAppendEntry` /
`createFindEntries` paired-cache invariant).

When `createAppendEntry` and `createFindEntries` share the same
cache map (the evaluator wires them this way per tool_call; the
observer-dispatcher wires them per tool_result),
`createAppendEntry` invalidates the cache entry for the written
`customType` so the next paired `createFindEntries` call re-reads.
Callers omitting the shared cache get per-closure snapshot behavior.

### `S3` — name validation

**Where:** `plugin-merger.ts` (`validateName`; production pipeline
via `validateUserConfigNames` + `resolvePlugins`), `evaluator.ts`
(defensive throw in `buildEvaluator`), `observer-dispatcher.ts`
(defensive throw in `buildObserverDispatcher`).

Rule / plugin / observer names flow into user-visible strings — the
`[steering:<name>@<source>]` block-reason tag shown to the LLM, the
`@<source>` tag in warning logs, override-comment target matching,
`disabledRules` / `disabledPlugins` config references. Names
containing whitespace, control characters, `]`, or newlines let a
malicious or careless config author forge block reasons that
deceive the agent. (The tag is the SECOND line of a block reason —
the engine prepends its fixed not-executed preamble first.)

Validated at production call sites (`validateUserConfigNames`,
`resolvePlugins`) and as defense-in-depth at `buildEvaluator` /
`buildObserverDispatcher` — see per-site JSDocs.

### `S4` — a rule never blocks pi's main thread

**Where:** `helpers/read-regular-file.ts` (`readRegularFile` /
`readRegularFileOrNull` / `readRegularFileAsync`);
`evaluator-internals/context.ts` (`createReadFile`, i.e. every
`PredicateContext.readFile`); `schema.ts` (`readFile` on the context,
next to `exec`); `evaluator.ts` + `testing/index.ts` (both context
builders, so `loadHarness` / `mockContext` behave like production).

Rules and plugin predicates run on pi's MAIN thread, inside the pi
process — the same thread as the TUI and every in-process subagent.
Anything that can wait there indefinitely stops all of pi: no timeout,
no interrupt, no recovery short of killing the process. Two shapes bit
us on 2026-12-08/09, when `gh pr create … --body-file /dev/stdin
<<EOF` froze a pi session twice: `readFileSync` on `/dev/stdin`,
which inside pi is pi's own raw-mode terminal (read-to-EOF never
returns), and a FIFO with no writer, which blocks inside `open`
itself. A rule reads paths the AGENT chose (`--body-file`, `-F
body=@`, `--input`, a brief's path, an edited file), so one tool call
is enough to expose either shape.

The invariant:

- **No sync spawn.** `ctx.exec` is the only sanctioned child process
  (async, memoized, timeout-capable). `spawnSync` / `execSync` /
  `execFileSync` inside a predicate, `condition:` or observer is a
  bug.
- **No read of a command-named path except through `ctx.readFile` /
  `readRegularFile`.** Both open with `O_RDONLY|O_NONBLOCK|O_NOCTTY`,
  `fstat` the OPENED descriptor (no stat/open race, symlinks already
  followed) and read only a regular file — `ctx.readFile` on the
  libuv threadpool, `readRegularFile` synchronously for sync
  predicates. A device, FIFO, socket, directory, unreadable path or
  oversized file therefore fails fast instead of waiting.
- **Bounded reads.** `maxBytes` (default 1 MiB) is checked against
  the size at open time, BEFORE the read: a big sync read is itself a
  main-thread block, and pi-memory-budget flags sync fs at 256 KiB.

- **Bounded computing.** Each synchronous run of a rule's code
  (predicate, `condition:`, `requires` / `unless`, `pattern`, `reason`,
  `onFire`, observer) goes through `withTimeLimit`
  (`internal/time-limit.ts`, 1 s). On 2026-12-25 a regex in a user rule
  that could read a backslash two ways met a command with 44 of them and
  held pi for more than an hour. A rule stopped while DECIDING refuses
  the call, naming itself, whatever its `onUnknown` says: "did not
  fire" would let a command past a guard by being slow to read. A
  stopped exemption does not exempt, a stopped `reason`, `onFire` or
  override scan keeps the block, a stopped observer is logged.
  **Gaps:** what a predicate does after its first `await` resumes from
  the microtask queue, outside the limit, so match the command before
  awaiting. The command parser and plugin trackers have no limit. In CI,
  `scripts/regex-backtracking.mjs` fails on a regex written in `src/`,
  `examples/` or `adapters/` (tests aside) that can backtrack
  exponentially, as a literal or as a string.

`ctx.readFile` resolves to `null` instead of throwing, so a predicate
only has to distinguish "content" from "no content"; the rule's
`onUnknown` policy then picks the direction (fail-closed by default).

**Pinned by:** `time-limit.test.ts` (a regex that cannot finish at every
site above, in a child process); `helpers/read-regular-file.test.ts` (regular file,
writer-less FIFO, `/dev/null` character device, directory, missing
path, `maxBytes`); `readfile-freeze.test.ts`, which evaluates a rule
whose predicate calls `ctx.readFile` on a writer-less FIFO in a CHILD
process under a `spawnSync` timeout — a blocked main thread also
blocks `node:test`'s own timeout, so a hang IS the failure. Verified
against the naive implementation: the same probe using `readFileSync`
hangs and is killed by SIGTERM.

## Evaluation invariants (`E`)

### `E1` — cross-rule write visibility within a phase

**Where:** paired-cache wiring in `evaluator.ts` and
`observer-dispatcher.ts`; cache mechanism in
`evaluator-internals/context.ts`.

Within a single tool_call (or tool_result) phase, rule B's
`when.missing` predicate MUST see entries rule A's `onFire` wrote
earlier in the same phase. Implementation: shared cache invalidation
per `S2`.

## Orchestration invariants (`O`)

### `O1` — observer-drop parity between runtime and CLI

**Where:** `internal/session-runtime.ts` (`buildSessionRuntime` →
`finalizePluginState`); `bin/pi-steering.ts`
(`runCliMergeWithInfoCapture`); `internal/drop-unused-observers.ts`
(`collectConsumedEvents`); `internal/finalize-plugin-state.ts`
(exemption-when threading); `testing/index.ts` (`loadHarness`).

**What:** Both surfaces apply `disabledRules` filtering BEFORE
running `dropUnusedObservers`, so an observer whose only consumers
are disabled rules surfaces the same `console.info` breadcrumb in
both paths. A future surface that bypasses this ordering would see
different observer-drop behavior than the runtime.

**Exemption parity extension:** `collectConsumedEvents` scans
EXEMPTION clauses' top-level `when.missing` identically to rules
(threaded through `finalizePluginState` from both config + plugin
buckets by all three callers). An observer whose writes are consumed
ONLY by an exemption's `missing` survives the drop — without this,
the exemption would be silently dead (its observer dropped, its
event never written).

**Pinned by:** `internal/session-runtime.test.ts` (runtime branch);
`bin/pi-steering.test.ts` (CLI branch); exemption-consumed-observer
survival test in `internal/session-runtime.test.ts` / observer-drop
unit tests.

### `O2` — single-emission lock for cross-detector tracker-name collisions

**Where:** `internal/session-runtime.ts` (`runMergerPipeline`);
`loader.ts` (`detectTrackerNameCollisions`); `plugin-merger.ts`
(`resolvePlugins`).

**What:** Both `buildConfig` (loader-side) and `resolvePlugins`
(merger-side) independently detect tracker-name collisions.
`runMergerPipeline` short-circuits before invoking `resolvePlugins`
when any merge-side diagnostic is error-class, so the aggregated
error message lists each tracker-name collision exactly once.

**Pinned by:** `internal/session-runtime.test.ts` "throws on an
error-class diagnostic regardless of failOnWarnings" (single-emission
lock); `session-start-load.test.ts` "throws on tracker-name-collision"
(integration mirror).
