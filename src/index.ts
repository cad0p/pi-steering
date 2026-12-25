// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// pi-steering — deterministic steering hooks for pi agents.
// Inspired by @samfp/pi-steering-hooks (schema, override-comment,
// defaults). AST backend + command-level effective-cwd via
// unbash-walker.
//
// This file is the THIN pi CLI adapter: it maps pi's ExtensionAPI and
// ExtensionContext onto the host-free core (`src/core.ts`,
// `src/host.ts`) and nothing else. Every decision and every refusal
// text comes from the core, shared with the pc-agentd durable
// extension and the Pi Roam plugin. Parity with those adapters is
// pinned by `core-parity.test.ts`.

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createSteeringEngine } from "./core.ts";
import type { SteeringHost } from "./host.ts";
import type { buildSessionRuntime } from "./internal/session-runtime.ts";
import type { RuleTarget } from "./loader.ts";

/** The marker every line out of this extension carries on stderr. */
const LOG_MARKER = "[pi-steering] ";

/**
 * Which machine this CLI's rules are for.
 *
 * `"laptop"` is the default — the fail-safe side, since a rule with no
 * `where` is a laptop rule. A slice runs this same extension from the
 * signed release, where the wrapper exports `PC_STEERING_TARGET=slice`;
 * then only the `where: "slice"` and `"both"` rules load. An unset (or
 * tenant-set) variable changes nothing on a slice: the release carries no
 * laptop rule at all, so there is nothing left to keep. Read at session
 * start, not at module load, so one build serves both machines.
 */
function ruleTarget(): RuleTarget {
  return process.env["PC_STEERING_TARGET"] === "slice" ? "slice" : "laptop";
}

/**
 * Prefix a build-failure body with {@link LOG_MARKER} exactly once.
 * Loader/merger diagnostics aggregate into `"<n> config issue(s): …"`,
 * while guards inside `buildEvaluator` throw messages that already start
 * with the marker; prepending unconditionally printed it twice
 * (issue #151).
 */
function withLogMarker(body: string): string {
  return body.startsWith(LOG_MARKER) ? body : `${LOG_MARKER}${body}`;
}

/**
 * Pi extension factory. Wires the host-free steering engine onto pi's
 * lifecycle events.
 *
 * Strict-mode contract: see `SteeringConfig.failOnWarnings`. Lifecycle:
 *
 *   - factory time      — register-only, synchronous: no config load,
 *                         no evaluator construction, no `process.cwd()`.
 *   - `agent_start`     — bump the agent-loop counter forwarded into the
 *                         core so `when.missing: { in: "agent_loop" }`
 *                         entries are attributed to one prompt.
 *   - `session_start`   — lazily build the engine on the first event,
 *                         anchored on the session's `ctx.cwd`; the
 *                         project layer is gated on pi's RESOLVED
 *                         project trust (`ctx.isProjectTrusted()`, captured
 *                         before the await; absent → gate inert). A build
 *                         failure is LOUD and FAIL-CLOSED: the core sets
 *                         its load error, this adapter logs + notifies, and
 *                         every MUTATING tool call is REFUSED with the
 *                         diagnostics as its reason. Later `session_start`s
 *                         on the same instance are no-ops; a fresh instance
 *                         per session (reload/new/resume/fork) re-validates.
 *   - `tool_call` / `tool_result` — route through the core's `evaluate`
 *                         and `dispatch`.
 *
 * Exported as the default export per pi's extension convention. The
 * optional `deps` parameter is a TEST-ONLY injection seam for the
 * runtime builder; pi calls `register(pi)` with a single argument.
 */
export default function register(
  pi: ExtensionAPI,
  deps: { buildSessionRuntime?: typeof buildSessionRuntime } = {},
): void {
  let agentLoopIndex = 0;
  let engine: Awaited<ReturnType<typeof createSteeringEngine>> | null = null;
  // pi hands each event its own ctx; keep the latest so the host reads
  // that event's cwd / session entries (the trust decision stays the
  // session-start one, captured before the build).
  let currentCtx: ExtensionContext | null = null;

  pi.on("agent_start", () => {
    agentLoopIndex += 1;
  });

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    if (engine !== null) return; // safety net; fresh instance per session anyway
    const ui = ctx.ui; // capture BEFORE await (getter asserts active)
    currentCtx = ctx;
    // Capture pi's resolved project-trust decision BEFORE the await
    // (same D3 pattern as `ui`). `?.() ?? true` keeps the gate inert
    // when the API is absent (pi < 0.79.1, test mocks): the project
    // layer then loads exactly as before. The breadcrumb makes the
    // inert fallback observable instead of silent.
    if (typeof ctx.isProjectTrusted !== "function") {
      console.info(
        "[pi-steering] ctx.isProjectTrusted() unavailable (pi >=0.79.1 " +
          "required) — project-layer trust gate inert; project layer loads",
      );
    }
    const projectLayerTrusted = ctx.isProjectTrusted?.() ?? true;
    const host: SteeringHost = {
      get cwd() {
        return currentCtx?.cwd ?? ctx.cwd;
      },
      entries: {
        // Read the per-event ctx's session manager (not a snapshot):
        // entries appended during the session are visible to later
        // evaluations.
        list: () => currentCtx?.sessionManager.getEntries() ?? [],
        append: (customType, data) => {
          pi.appendEntry(customType, data);
        },
      },
      isTrusted: projectLayerTrusted,
      exec: async (cmd, args, opts) => {
        const result = await pi.exec(cmd, [...args], {
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
        });
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.code,
        };
      },
      notify: (level, message) => {
        if (level === "error") {
          console.error(withLogMarker(message));
          ui?.notify(
            "pi-steering FAILED TO LOAD — bash, write and edit are REFUSED, not " +
              `run unguarded, until the config loads again: ${message}`,
            "error",
          );
          return;
        }
        if (level === "warning") {
          console.warn(message);
          return;
        }
        console.info(message);
      },
    };
    const target = ruleTarget();
    engine = await createSteeringEngine(host, {
      target,
      // A slice's project layer may ADD rules, never replace or switch
      // off one of the release's: the repo is a folder the agent can
      // write. On the laptop the project layer keeps "trust" (the
      // documented shadowing path of its own author).
      ...(target === "slice" ? { projectLayer: "add-only" as const } : {}),
      ...(deps.buildSessionRuntime !== undefined
        ? { build: deps.buildSessionRuntime }
        : {}),
    });
  });

  pi.on("tool_call", (event, ctx) => {
    currentCtx = ctx;
    if (engine === null) return undefined;
    return engine.evaluate(event, agentLoopIndex);
  });

  pi.on("tool_result", (event, ctx) => {
    currentCtx = ctx;
    if (engine === null) return undefined;
    return engine.dispatch(event, agentLoopIndex);
  });
}

// ---------------------------------------------------------------------------
// Public surface — the engine.
//
// Consumers embedding the engine (building their own extensions, a CLI
// that lints commands, a test harness, …) import these from the
// package root.
// ---------------------------------------------------------------------------

// Walker types re-exported for plugin authors. Forward-compatible with
// future unbash-walker extraction — imports from this package won't
// break.
// Walker option types for the subcommand surface (issues #90/#91):
// `getSubcommandWords` is the CommandRef-based extraction entry point;
// plugin authors declaring per-binary flag tables do so via the
// `Plugin.cliDescriptors` slot (table channel since #110 — no leaf-inline
// channel). The bare-words `locateSubcommandRun` (+
// `SubcommandRun`) is re-exported here so custom predicates can run
// the engine's own extraction over projected `PredicateWord[]`
// (see `projectSubcommandWords` in `evaluator-internals/predicates.ts`
// for the required `.value` projection — the walker reads `.value`
// ONLY, never `.text`).
export type {
  Command,
  CommandRef,
  EnvState,
  Modifier,
  Node,
  PositionPolicy,
  Script,
  SubcommandOptions,
  SubcommandRun,
  SubshellSemantics,
  Tracker,
  WalkResult,
  Word,
  WordPart,
} from "@cad0p/unbash-walker";
// Walker functions re-exported for plugin authors writing custom
// predicates and trackers. Forward-compatible with future
// unbash-walker extraction. Dependency rule (see README "Writing plugins › Dependency rule"): import these from here, never from @cad0p/unbash-walker directly.
export {
  bundleContains,
  cwdTracker,
  DEFAULT_POSITION_POLICIES,
  envTracker,
  expandTildeIfLeading,
  expandWrapperCommands,
  extractAllCommandsFromAST,
  formatCommand,
  getBasename,
  getCommandArgs,
  getCommandName,
  getSubcommandWords,
  isStaticallyResolvable,
  locateSubcommandRun,
  parse,
  resolveWord,
  walk,
} from "@cad0p/unbash-walker";
// Core CLI-descriptor fallback map (issue #106): currently empty —
// core seeds nothing. Per-binary facts live in their owning plugins
// (the git const re-exports from `pi-steering/plugins/git`).
export { CORE_CLI_DESCRIPTORS } from "./arity.ts";
// JSON compat — convert v1 JSON configs to v2 TS configs.
export { FromJSONError, fromJSON } from "./compat.ts";
export type {
  SteeringEngine,
  SteeringEngineOptions,
  SteeringEvaluationOptions,
} from "./core.ts";
// Host-free core + host contract — adapters (CLI, pc-agentd, Roam)
// import these; the CLI adapter above is the reference one.
export {
  createSteeringEngine,
  engineFailureReason,
  MUTATING_TOOLS,
} from "./core.ts";
export type { DefineConfigInput } from "./define-config.ts";
// Config helper (preferred entry point).
export { defineConfig } from "./define-config.ts";
// Predicate helper.
export { definePredicate } from "./define-predicate.ts";
// Auto-tag key for session-entry writes. Exposed so plugin authors
// inspecting raw session entries via `findEntries` can reference the
// constant instead of hardcoding the string.
export { AGENT_LOOP_INDEX_KEY } from "./evaluator-internals/context.ts";
// Block-reason preambles — fixed prefixes prepended to every steering
// block reason (rule path and engine-error path respectively) so the
// agent-facing message ALWAYS states the tool call was not executed
// (issue #85). Consumers matching on the `[steering:…]` tag should
// strip the preamble first (see `stripPreamble` in `testing`).
export {
  BLOCK_REASON_PREAMBLE,
  ENGINE_ERROR_PREAMBLE,
} from "./helpers/block-reason-preamble.ts";
export type { BooleanLeafArgs } from "./helpers/boolean-args.ts";
export { unwrapBooleanLeafArg } from "./helpers/boolean-args.ts";
export type { SteeringCommand } from "./helpers/command.ts";
export { commandFromInput } from "./helpers/command.ts";
// Command facade: context-provided flag-value view (issue #101; #110
// entry-only). Rule code reads flags through `ctx.command` (engine-built
// per ref); out-of-handler / test use goes through the `commandFromInput`
// factory. `INFO_FLAGS` (data constant) stays; `FlagLookupOptions` is
// deleted (entry-only queries — a flag worth gating is worth a table row).
export { INFO_FLAGS } from "./helpers/flags.ts";
export type { ReadRegularFileOptions } from "./helpers/read-regular-file.ts";
export {
  readRegularFile,
  readRegularFileOrNull,
} from "./helpers/read-regular-file.ts";
// Reason-text helper for custom predicates that read runtime
// `ctx.cwd` (shell-exec or filesystem queries) rather than
// walker-tracked state.
//
// `walkerUnknownCwdReason`: composable agent-facing reason text
// for ReasonFns to call on the walker-unknown branch of those
// runtime-cwd predicates (typical handler shape:
// `if (ctx.walkerState?.cwd === "unknown") return "unknown";`,
// then the engine projects via `onUnknown:` policy).
export { walkerUnknownCwdReason } from "./helpers/walker-unknown-cwd-reason.ts";
export type {
  SteeringEntries,
  SteeringEntry,
  SteeringExecOptions,
  SteeringExecResult,
  SteeringHost,
  SteeringNotifyLevel,
  SteeringToolCallEvent,
  SteeringToolCallResult,
  SteeringToolResultEvent,
} from "./host.ts";
export type { ProjectLayerMode } from "./loader.ts";
// Loader — two-layer config discovery + merge.
export {
  buildConfig,
  loadConfigs,
  loadSteeringConfig,
  resolveRuleLayers,
} from "./loader.ts";
// Schema types — the public authoring surface.
export type {
  AnyPredicateHandler,
  Basename,
  BaseRule,
  BashRule,
  BuiltInWhenLeaves,
  BuiltInWhenLeavesInner,
  BuiltInWhenLeavesOuter,
  CLIDescriptor,
  CLIFlag,
  DefaultSpreadBase,
  EditRule,
  ExecOpts,
  ExecResult,
  Exemption,
  ExemptionWhenClause,
  FlagLeaf,
  FlagLeafInner,
  FlagSpreadBase,
  InnerValue,
  MatchAllCommand,
  Observer,
  ObserverContext,
  ObserverWatch,
  OperatorField,
  OuterValue,
  Pattern,
  Patterns,
  Plugin,
  PluginPredicateKey,
  PredicateContext,
  PredicateFn,
  PredicateHandler,
  PredicateModifiers,
  PredicateShape,
  PredicateToolInput,
  PredicateVerdict,
  PredicateWord,
  ReasonFn,
  ReservedPredicateKey,
  Rule,
  SteeringConfig,
  SteeringDiagnostic,
  SteeringDiagnosticKind,
  SubcommandLeaf,
  SubcommandLeafInner,
  SubcommandPattern,
  SubcommandSpreadBase,
  ToolResultEvent,
  TopLevelWhenClause,
  TopLevelWhenClauseNoRecurse,
  WhenClause,
  WhenWalkerState,
  WriteRule,
} from "./schema.ts";
export type { SealedConfigSource } from "./sealed.ts";
// Loading a config from texts the host holds, never from the disk.
export { loadSealedConfig, SealedLoadError } from "./sealed.ts";
export type {
  BashShorthand,
  CreateRecordingHostOptions,
  EditShorthand,
  ExpectBlocksOptions,
  Harness,
  LoadHarnessOptions,
  MatrixCase,
  MatrixCaseResult,
  MatrixResult,
  MockContextOptions,
  MockEntry,
  MockObserverContextOptions,
  PriorEntryOptions,
  RecordedExecCall,
  RecordedSessionEntry,
  RecordingHost,
  ToolCallShorthand,
  ToolResultShorthand,
  WriteShorthand,
} from "./testing/index.ts";
// Testing primitives — re-exported at the root for discoverability.
// The canonical import path is `@cad0p/pi-steering/testing`;
// this root re-export means a test file that already imports
// `defineConfig` from the root doesn't need a second import line for
// `loadHarness`. See `./testing/index.ts` for the API docs.
export {
  createRecordingHost,
  expectAllows,
  expectBlocks,
  expectRuleFires,
  formatMatrix,
  getAppendedEntries,
  loadHarness,
  mockContext,
  mockExtensionContext,
  mockObserverContext,
  priorEntry,
  runMatrix,
  testObserver,
  testPredicate,
} from "./testing/index.ts";
