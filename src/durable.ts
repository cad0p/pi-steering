// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * The durable adapter: the ONE mapping from a durable harness's
 * `beforeTool` / `afterTool` hooks onto the host-free core.
 *
 * It is used twice, by two thin entry files that hold nothing of their
 * own:
 *
 *   - `adapters/pc-agentd/durable.mjs` — the extension pc-agentd loads
 *     from `/etc/pc-agentd/extensions.json` and installs on the
 *     harness's ToolTask (bb);
 *   - `adapters/roam/plugin.ts` — the Pi Roam plugin facet, in a
 *     root-owned source the server reads.
 *
 * Both runtimes hand a `beforeTool` hook a call `{id, name,
 * arguments}` and stop the chain on `{block: "<text>"}`, and an
 * `afterTool` hook the call and its result. The decision and the
 * words are the core's (`core.ts`), so a rule that refuses in the pi
 * CLI refuses here with byte-identical text; the parity suite
 * (`durable-parity.test.ts`) drives all three with the same event.
 *
 * Three jobs, and nothing else:
 *
 *   1. `describeDurableTool` — map a runtime's tool name onto a
 *      steering event (or onto "read-only" / "not mapped"). The names
 *      differ per runtime (`bash`, Roam's `pi__terminals__tools__open`,
 *      pc-agentd's `bb_command`), the rules do not;
 *   2. one engine per (conversation, working folder) — the folder is
 *      the fact that decides `resolveRuleLayers`' layers, so it is
 *      read per call and a conversation whose folder changed gets a
 *      freshly loaded set, never the previous one;
 *   3. fail CLOSED. A durable host has no session-start event to hang
 *      the load on and no one watching the log, so every way this can
 *      fail to know the rules — the folder is unreadable, the config
 *      throws, the adapter itself throws — becomes a refusal with a
 *      plain sentence saying why, never a tool call that runs
 *      unguarded in silence.
 *
 * What the rules remember (`when.missing`, observers, the override
 * audit entry) is the host's to keep: it hands a call the conversation's
 * entries (`DurableCallContext.entries`) and stores what is appended to
 * them. A host that keeps none gets the rules that need no memory, and
 * the adapter says so once in the log.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import {
  createSteeringEngine,
  engineFailureReason,
  type SteeringEngine,
} from "./core.ts";
import { ENGINE_ERROR_PREAMBLE } from "./helpers/block-reason-preamble.ts";
import type {
  SteeringEntries,
  SteeringExecResult,
  SteeringHost,
  SteeringNotifyLevel,
  SteeringToolCallEvent,
  SteeringToolResultEvent,
} from "./host.ts";
import type { buildSessionRuntime } from "./internal/session-runtime.ts";
import type { ProjectLayerMode, RuleTarget } from "./loader.ts";
import type { SteeringConfig } from "./schema.ts";

// ---------------------------------------------------------------------------
// The runtime's side of a tool call
// ---------------------------------------------------------------------------

/** One tool call as a durable harness hands it to `beforeTool`. */
export interface DurableToolCall {
  readonly id?: string;
  readonly name: string;
  readonly arguments?: unknown;
}

/** The result as `afterTool` receives it (pi-durable's `ToolExecutionResult`). */
export interface DurableToolResult {
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly details?: unknown;
  /**
   * What the harness itself says about the result. pi-durable adds it to
   * the text the model reads only after the hooks, so a cut read is told
   * apart from a whole one here and nowhere in `output`.
   */
  readonly diagnostics?: readonly DurableDiagnostic[];
}

/** One line of the harness about a result (pi-durable's `Diagnostic`). */
export interface DurableDiagnostic {
  readonly severity?: string;
  readonly code?: string;
  readonly message?: string;
}

/** The verdict a `beforeTool` hook returns; the first block stops the chain. */
export interface DurableVerdict {
  readonly block: string;
}

/**
 * What the host knows about the call that the call itself does not
 * carry: which conversation it belongs to (one daemon serves many) and
 * the conversation's working folder, when the host already read it.
 */
export interface DurableCallContext {
  readonly conversationId?: string;
  /**
   * The conversation's working folder, read by the entry from its own
   * runtime (pc-agentd: the committed `pi.agent` document's `cwd`;
   * Roam: the location the run works in). When omitted the adapter
   * asks {@link DurableSteeringOptions.cwd}.
   */
  readonly cwd?: string;
  /** The harness's own agent-loop counter, when it has one (`when.missing`). */
  readonly agentLoop?: number;
  /**
   * Rule names this call's host has decided do not apply: a
   * folder's own steering config, judged in another process, can come back
   * as a name list, and the host drops those names for the call it asked
   * about. Additive to the config's `disabledRules` and applied at the
   * same point (a dropped rule never fires, its exemptions and override audit
   * are never consulted); an unknown name is inert. It never adds a rule and
   * never changes a load, so one engine per conversation and folder stays
   * enough.
   */
  readonly disabledRules?: readonly string[];
  /**
   * What this conversation's rules remember, and where they add to it.
   * Per call, so conversations that share an engine keep their memories
   * apart; it wins over {@link DurableSteeringOptions.entries}.
   */
  readonly entries?: SteeringEntries;
}

// ---------------------------------------------------------------------------
// Which runtime tool is which steering event
// ---------------------------------------------------------------------------

/**
 * How much a tool can change:
 *
 *   - `"read"`     — reads; always allowed, even while the engine is down;
 *   - `"mutating"` — changes something; steered, and refused when the
 *                     rules did not load;
 *   - `"unknown"`  — not in the table (a tool this version never saw);
 *                     steered nothing, and refused when the rules did
 *                     not load, because nothing about it is known to be
 *                     harmless.
 */
export type DurableToolKind = "read" | "mutating" | "unknown";

/** What the adapter makes of one call. */
export interface DurableToolShape {
  readonly kind: DurableToolKind;
  /**
   * The neutral steering event, when this runtime's tool maps onto one.
   * Absent for a `"mutating"` tool with no steering equivalent in v1
   * (Roam's `close`, pc-agentd's `bb_command`, the `mcp` tool): the
   * call is not hidden from the table, it is listed and logged as a
   * gap instead.
   */
  readonly event?: SteeringToolCallEvent;
}

/** One row of the mapping table. */
interface ToolRow {
  readonly kind: DurableToolKind;
  /** The steering tool name this runtime tool is judged as. */
  readonly as?: "bash" | "write" | "edit";
  /**
   * Which argument carries the shell command (or the text typed into a
   * shell): the first present name wins.
   */
  readonly commandFrom?: readonly string[];
}

/**
 * Every tool name this adapter knows, in one place, so the CLI rules,
 * the bb rules and the Roam rules all see the same class of call.
 *
 * The command-carrying rows are why the table exists: Roam's terminals
 * are not calls named `bash`, yet `open` (a command typed into a new
 * shell) and `send` (keys and text typed into a running one) run the
 * very commands the bash rules exist for. They are mapped onto the
 * `bash` event, so the AST walk, the effective-cwd tracker and every
 * bash rule apply unchanged; `read`, `capture` and `list` reveal
 * nothing and are never a command.
 */
export const DURABLE_TOOLS: Readonly<Record<string, ToolRow>> = {
  // The coding tools (pi-durable's createCodingTools; the same names in
  // pi's CLI and in Roam's coding plugin).
  bash: { kind: "mutating", as: "bash", commandFrom: ["command"] },
  write: { kind: "mutating", as: "write" },
  edit: { kind: "mutating", as: "edit" },
  // The subagents extension's Agent tool (bb-plugin-pc-agentd's step 5;
  // answered 2026-12-22). It launches an agent that reads and writes, so
  // it is MUTATING, and it may never be classified "unknown" and skipped
  // while it is up: that would let a whole subagent run past every rail.
  // What it hands over is a prompt plus a subagent target, not a command,
  // so no rule in this engine can read it and v1 gives it no event: it is
  // listed, logged once as uncovered, and refused while the rules are
  // down. The CLI's `escalation-gate` rail (a rule over the prompt line) is
  // a CLI-adapter rule and is not reachable through this adapter.
  Agent: { kind: "mutating" },
  read: { kind: "read" },
  grep: { kind: "read" },
  find: { kind: "read" },
  ls: { kind: "read" },
  glob: { kind: "read" },

  // Pi Roam's terminals (plugins/terminals/tool-names.ts). A write to a
  // terminal is a command; a bash-only rule set that ignored these
  // would leave a wide-open door, which is why they are covered in v1.
  pi__terminals__tools__open: {
    kind: "mutating",
    as: "bash",
    commandFrom: ["command"],
  },
  pi__terminals__tools__send: {
    kind: "mutating",
    as: "bash",
    commandFrom: ["text", "keys"],
  },
  // Kills a terminal's program: mutating, and no command text to walk.
  pi__terminals__tools__close: { kind: "mutating" },
  pi__terminals__tools__read: { kind: "read" },
  pi__terminals__tools__capture: { kind: "read" },
  pi__terminals__tools__list: { kind: "read" },

  // Known gaps, listed rather than left out: pc-agentd's bb_command (it
  // drives the tenant's own bb: installs, switches, shell commands) and
  // the single mcp tool (its arguments name the server and the tool, so
  // a rule keyed on bash cannot see what it runs). Refused while the
  // engine is down; passed and logged as uncovered while it is up.
  bb_command: { kind: "unknown" },
  mcp: { kind: "unknown" },
};

/**
 * Read a string argument, tolerating a call whose arguments are not an
 * object (a malformed call never becomes a rule's input).
 */
function argOf(args: unknown, names: readonly string[]): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Map one runtime tool call onto a steering event, or say why it is not
 * one. Pure and synchronous: a call the table does not know is
 * `"unknown"`, never guessed.
 *
 * A bash-class call whose command argument is missing or not a string
 * is still steered, as an empty command: the walker then finds no rule
 * to fire, which is the same verdict a rule-less call gets, and the
 * call is not skipped silently.
 */
export function describeDurableTool(call: DurableToolCall): DurableToolShape {
  const row = DURABLE_TOOLS[call.name];
  if (row === undefined) return { kind: "unknown" };
  if (row.kind !== "mutating") return { kind: row.kind };
  const event = eventFor(row, call);
  return event === undefined ? { kind: row.kind } : { kind: row.kind, event };
}

/** Build the steering event for one mapped row, or `undefined` when the row has no event. */
function eventFor(
  row: ToolRow,
  call: DurableToolCall,
): SteeringToolCallEvent | undefined {
  const as = row.as;
  if (as === undefined) return undefined;
  const input = (call.arguments ?? {}) as Record<string, unknown>;
  if (as === "bash") {
    const command =
      row.commandFrom === undefined
        ? ""
        : (argOf(call.arguments, row.commandFrom) ?? "");
    return {
      type: "tool_call",
      ...(call.id !== undefined ? { toolCallId: call.id } : {}),
      toolName: "bash",
      input: { command },
    };
  }
  return {
    type: "tool_call",
    ...(call.id !== undefined ? { toolCallId: call.id } : {}),
    toolName: as,
    input: input as never,
  };
}

// ---------------------------------------------------------------------------
// Plain sentences: every way the rules can be unknown
// ---------------------------------------------------------------------------

/**
 * Refusal for a call the adapter could not put a rule set behind —
 * the working folder was unreadable, the host threw, the adapter
 * itself threw.
 *
 * A plain sentence, in the same shape as the engine's own refusals
 * ({@link engineFailureReason}): what did not happen, why, and what
 * unblocks it. The folder is never guessed, because on a slice the
 * folder decides which rules load at all.
 */
export function durableFailureReason(reason: string): string {
  return (
    ENGINE_ERROR_PREAMBLE +
    "\n\n" +
    "pi-steering could not load the rules for this call, so the call was " +
    "REFUSED rather than run unguarded. Nothing ran, and nothing can be " +
    "read into a rule that did not fire. The working folder decides which " +
    "rule set applies, so it is never guessed: a call without one is " +
    "refused the same way. The reason is below; fix it and the next call " +
    "is steered again.\n\n" +
    reason +
    "\n\n" +
    "Until then every tool that could change something stays refused; the " +
    "read-only tools stay usable so this can be diagnosed."
  );
}

/**
 * The sentence for a refusal whose reason is missing — a bug worth
 * seeing, never a silent pass: `{block: ""}` would read as "allowed"
 * in every harness this adapter runs in.
 */
const NO_REASON =
  "This tool call was not executed; blocked by a steering rule:\n\n" +
  "[steering:missing-reason] A rule refused this call without a reason. " +
  "That is a bug in the rule set, not a pass: every rule needs a " +
  "non-empty reason so the agent reads why.";

// ---------------------------------------------------------------------------
// Default host pieces
// ---------------------------------------------------------------------------

/**
 * The default `exec`: a child process, for predicates that ask the
 * machine something (`git rev-parse`, `test -e`, …). Same contract as
 * pi's `pi.exec`: a non-zero exit is a RESULT, not a throw.
 */
const nodeExec: SteeringHost["exec"] = (
  cmd,
  args,
  opts,
): Promise<SteeringExecResult> =>
  new Promise((resolve) => {
    const child = spawn(cmd, [...args], {
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    if (opts?.timeoutMs !== undefined) {
      timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const finish = (exitCode: number): void => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ stdout, stderr, exitCode });
    };
    child.on("error", (err: Error) => {
      stderr += err.message;
      finish(127);
    });
    child.on("close", (code: number | null) => {
      finish(code ?? 127);
    });
  });

/** The entries view of a host with no session log: empty, never a lie about having one. */
const NO_ENTRIES: SteeringEntries = { list: () => [] };

/**
 * The results pi-durable writes itself, by their diagnostic: for a call
 * that never ran, or was cut off, by a restart for one. pi's CLI fires no
 * `tool_result` for a call that never ran, and nothing here is what the
 * tool gave back, so no observer may take it for that.
 */
const NOT_THE_TOOLS: ReadonlySet<string> = new Set([
  "blocked",
  "tool_unavailable",
  "invalid_arguments",
  "invalid_park",
  "interrupted",
  "aborted",
  "restart_limit",
]);

/** A result's content as the model reads it: the output, then the harness's own lines. */
function contentOf(result: DurableToolResult): unknown {
  const lines = (result.diagnostics ?? []).map(
    ({ severity, message }) => "[" + severity + "] " + message,
  );
  if (lines.length === 0) return result.output;
  const said = {
    type: "text",
    text: ["<harness>", ...lines, "</harness>"].join("\n"),
  };
  return Array.isArray(result.output) ? [...result.output, said] : [said];
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

export interface DurableSteeringOptions {
  /**
   * The conversation's working folder: the string every call is judged
   * in, or a function that reads it per call (the recommended form —
   * a conversation can change folder, and the folder decides the
   * layers). A host that cannot answer must throw; the call is then
   * refused with {@link durableFailureReason}.
   */
  readonly cwd:
    | string
    | ((context: DurableCallContext) => string | Promise<string>);
  /**
   * Whether the folder's own `.pi/steering` may load. A durable host
   * has no trust store of pi's: its own admission — the allowed
   * workspace roots in bb, the location a run works in for Roam — is
   * the trust decision, and it happened before the call arrived. Slice
   * v1 does not rely on either: it loads with `projectLayer: "off"`.
   */
  readonly isTrusted?:
    | boolean
    | ((context: DurableCallContext) => boolean | Promise<boolean>);
  /** The directory whose `steering/` slot is the root layer (slice: the release copy). */
  readonly agentDir?: string;
  /** How the folder's own layer is treated; `"off"` on a slice. */
  readonly projectLayer?: ProjectLayerMode;
  /**
   * Which machine the rules are for. pc-agentd and Roam pass
   * `"slice"` (their rules are the root-owned release copy); omitted,
   * the core's default applies — `"laptop"`, the fail-safe side.
   */
  readonly target?: RuleTarget;
  /**
   * Layers the host already loaded, in the project layer's place (see
   * `LoadConfigsOptions.loadedLayers`). They hold for every folder this
   * adapter serves: a host with more than one makes one adapter each.
   */
  readonly loadedLayers?: readonly SteeringConfig[];
  /**
   * The session-entry source, when the host has one. Absent (v1): the
   * core sees no entries, so `when.missing` over the log, observers
   * and the override audit are inert — said once in the log through
   * {@link DurableSteeringOptions.notify}. A host whose memory is per
   * conversation passes {@link DurableCallContext.entries} instead.
   */
  readonly entries?:
    | SteeringEntries
    | ((context: DurableCallContext) => SteeringEntries);
  /** How a predicate runs a child process; defaults to {@link nodeExec}. */
  readonly exec?: SteeringHost["exec"];
  /** How a predicate reads a file, when the calls run on another machine than this process. */
  readonly readFile?: SteeringHost["readFile"];
  /** Surface a line: the daemon's log, Roam's console, and (for error/warning) the person's notices. */
  readonly notify?: (level: SteeringNotifyLevel, message: string) => void;
  /** TEST-ONLY seam for a failing build (mirrors the CLI adapter's `deps`). */
  readonly build?: typeof buildSessionRuntime;
}

/** What a harness installs: one handler per hook, nothing else. */
export interface DurableSteering {
  /** `beforeTool`: `undefined` lets the call run, `{block}` stops it before any tool code. */
  beforeTool(
    call: DurableToolCall,
    context?: DurableCallContext,
  ): Promise<DurableVerdict | undefined>;
  /** `afterTool`: the observers' view of a result; never changes it. */
  afterTool(
    call: DurableToolCall,
    result: DurableToolResult,
    context?: DurableCallContext,
  ): Promise<void>;
  /**
   * Load the rules for one folder NOW and answer what broke, or `null`.
   *
   * The refusal path above already covers a slice whose engine or rules
   * do not load, but a refusal is the last line of defence: the release
   * and the converge run this first (`adapters/check-engine.mjs`) and go
   * RED on a non-`null` answer, so a broken assembly never ships to a
   * tenant in the first place. Also the seam a test asserts on.
   */
  loadError(context?: DurableCallContext): Promise<string | null>;
  /**
   * The tools whose results one folder's rules look at, or `"all"`. A host
   * that has to carry results to this adapter needs to send no others.
   */
  watched(context?: DurableCallContext): Promise<readonly string[] | "all">;
}

/** One built engine, remembered for its (conversation, folder) pair. */
interface EngineSlot {
  readonly cwd: string;
  readonly engine: SteeringEngine;
}

/**
 * How many (conversation, folder) pairs keep a loaded engine. A build
 * is a jiti transpile plus an import (~a second cold), so the cache is
 * what makes a per-call folder read affordable; the bound keeps a long
 * lived daemon from holding hundreds of rule sets.
 */
const MAX_SLOTS = 32;

/** The log line a host with no session log gets, once per adapter. */
export const NO_ENTRIES_NOTICE =
  "[pi-steering] this host has no session-entry source: the state-free rules " +
  "run, and when.missing over the session log, observers and the override " +
  "audit entry do not.";

export function createDurableSteering(
  options: DurableSteeringOptions,
): DurableSteering {
  const slots = new Map<string, EngineSlot>();
  const building = new Map<string, Promise<EngineSlot>>();
  /** Tool names already reported as not steered, so the log is not a drip. */
  const uncovered = new Set<string>();
  let entriesNoticeShown = false;
  /** The memory of the call being judged; the engine itself is shared. */
  const memory = new AsyncLocalStorage<SteeringEntries>();

  const notify = (level: SteeringNotifyLevel, message: string): void => {
    options.notify?.(level, message);
  };

  /** The folder for one call: the host's own read when it has one, else ours. */
  const cwdFor = async (context: DurableCallContext): Promise<string> => {
    if (context.cwd !== undefined && context.cwd !== "") return context.cwd;
    const source = options.cwd;
    const cwd = typeof source === "function" ? await source(context) : source;
    if (typeof cwd !== "string" || cwd === "") {
      throw new Error(
        "the host answered no working folder for this call (cwd)",
      );
    }
    return cwd;
  };

  const trustedFor = async (context: DurableCallContext): Promise<boolean> => {
    const source = options.isTrusted ?? true;
    return typeof source === "function" ? await source(context) : source;
  };

  /** The engine's entries: the running call's own, or else the host's one source. */
  const entriesFor = (context: DurableCallContext): SteeringEntries => {
    const source = options.entries;
    const shared =
      (typeof source === "function" ? source(context) : source) ?? NO_ENTRIES;
    const current = () => memory.getStore() ?? shared;
    return {
      list: () => current().list(),
      append: (customType, data) => {
        const entries = current();
        if (entries.append !== undefined) entries.append(customType, data);
        else
          notify(
            "warning",
            '[pi-steering] this host keeps no entries; dropped "' +
              customType +
              '"',
          );
      },
    };
  };

  /** Run one call's work with its own memory, when the host gave one. */
  const remembering = <T>(
    { entries }: DurableCallContext,
    work: () => Promise<T>,
  ): Promise<T> => {
    if (entries !== undefined) return memory.run(entries, work);
    if (options.entries === undefined && !entriesNoticeShown) {
      entriesNoticeShown = true;
      notify("info", NO_ENTRIES_NOTICE);
    }
    return work();
  };

  /** Build (or reuse) the engine for this call's conversation and folder. */
  const slotFor = async (context: DurableCallContext): Promise<EngineSlot> => {
    const cwd = await cwdFor(context);
    const key = (context.conversationId ?? "") + "\u0000" + cwd;
    const cached = slots.get(key);
    if (cached !== undefined && cached.cwd === cwd) {
      // Re-insert: Map keeps insertion order, so the oldest is first.
      slots.delete(key);
      slots.set(key, cached);
      return cached;
    }
    const inFlight = building.get(key);
    if (inFlight !== undefined) return inFlight;
    const entries = entriesFor(context);
    const isTrusted = await trustedFor(context);
    const host: SteeringHost = {
      cwd,
      entries,
      isTrusted,
      exec: options.exec ?? nodeExec,
      ...(options.readFile !== undefined ? { readFile: options.readFile } : {}),
      notify: (level, message) => notify(level, message),
    };
    const build = (async (): Promise<EngineSlot> => {
      const engine = await createSteeringEngine(host, {
        ...(options.agentDir !== undefined
          ? { agentDir: options.agentDir }
          : {}),
        ...(options.projectLayer !== undefined
          ? { projectLayer: options.projectLayer }
          : {}),
        ...(options.target !== undefined ? { target: options.target } : {}),
        ...(options.loadedLayers !== undefined
          ? { loadedLayers: options.loadedLayers }
          : {}),
        ...(options.build !== undefined ? { build: options.build } : {}),
      });
      const slot: EngineSlot = { cwd, engine };
      slots.set(key, slot);
      while (slots.size > MAX_SLOTS) {
        const oldest = slots.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        slots.delete(oldest);
      }
      return slot;
    })();
    building.set(key, build);
    try {
      return await build;
    } finally {
      building.delete(key);
    }
  };

  return {
    async watched(context = {}) {
      return (await slotFor(context)).engine.watched;
    },

    async beforeTool(call, context = {}) {
      const shape = describeDurableTool(call);
      // Reads are never steered and never refused: the one thing a
      // person needs while the rules are broken is to read them.
      if (shape.kind === "read") return undefined;

      let slot: EngineSlot;
      try {
        slot = await slotFor(context);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notify("error", "[pi-steering] " + reason);
        return { block: durableFailureReason(reason) };
      }

      const failure = slot.engine.loadError;
      if (failure !== null) {
        // The engine already told the host (notify "error" at build).
        // Refuse whatever could change something, in the engine's own
        // words, so the CLI, bb and Roam read the same refusal.
        return {
          block:
            shape.event !== undefined || shape.kind === "mutating"
              ? engineFailureReason(failure)
              : durableFailureReason(
                  "the steering rules did not load: " + failure,
                ),
        };
      }

      if (shape.event === undefined) {
        if (!uncovered.has(call.name)) {
          uncovered.add(call.name);
          notify(
            "info",
            '[pi-steering] tool "' +
              call.name +
              '" is not steered: no rule sees it (DURABLE_TOOLS in ' +
              "durable.ts lists the gap)",
          );
        }
        return undefined;
      }

      let verdict: unknown;
      try {
        const { event } = shape;
        verdict = await remembering(context, async () =>
          slot.engine.evaluate(
            event,
            context.agentLoop ?? 0,
            context.disabledRules !== undefined
              ? { disabledRules: context.disabledRules }
              : undefined,
          ),
        );
      } catch (err) {
        // The core catches its own failures; this is the one that got
        // past it (a throwing host). Refuse: never unguarded, never silent.
        const reason = err instanceof Error ? err.message : String(err);
        notify("error", "[pi-steering] " + reason);
        return { block: durableFailureReason(reason) };
      }
      const result = verdict as
        | { block?: boolean; reason?: string }
        | undefined;
      if (result?.block !== true) return undefined;
      return { block: result.reason ?? NO_REASON };
    },

    async loadError(context = {}) {
      try {
        const slot = await slotFor(context);
        return slot.engine.loadError;
      } catch (err) {
        // The folder never resolved, so nothing could be loaded: the same
        // failure the refusal path reports, said once, as a string.
        return err instanceof Error ? err.message : String(err);
      }
    },

    async afterTool(call, result, context = {}) {
      const { event: judged } = describeDurableTool(call);
      const remembers =
        context.entries !== undefined || options.entries !== undefined;
      // Without a memory only the results that always came here do.
      if (judged === undefined && !remembers) return;
      if (result.diagnostics?.some(({ code }) => NOT_THE_TOOLS.has(code ?? "")))
        return;
      let slot: EngineSlot;
      try {
        slot = await slotFor(context);
      } catch {
        // The call already ran; an observer's view is not worth a new
        // failure on the result the model is about to read.
        return;
      }
      if (slot.engine.loadError !== null) return;
      const event: SteeringToolResultEvent = {
        type: "tool_result",
        ...(call.id !== undefined ? { toolCallId: call.id } : {}),
        toolName: judged?.toolName ?? call.name,
        input: (judged?.input ?? call.arguments ?? {}) as Record<
          string,
          unknown
        >,
        content: contentOf(result),
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        ...(result.details !== undefined ? { details: result.details } : {}),
      };
      try {
        await remembering(context, () =>
          slot.engine.dispatch(event, context.agentLoop ?? 0),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notify("warning", "[pi-steering] observer dispatch failed: " + reason);
      }
    },
  };
}
