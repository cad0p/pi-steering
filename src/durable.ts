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
 * What is NOT here (v1 on a slice: the state-free rules): session
 * entries. pi-durable's `HookApi` is read-only and paginated
 * (`entries(query, limit, cursor)`), while the core's
 * `SteeringEntries.list()` is synchronous, so the surfaces that read
 * the session log — `when.missing`, observers, the override audit
 * entry — are inert until the plan for them is settled and a host
 * passes `entries`. The adapter says so once, in the log, instead of
 * pretending otherwise.
 */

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
   * The runtime's own hook api, passed through untouched to {@link
   * DurableSteeringOptions.route}.
   *
   * The reason it exists: pc-agentd's routing answer is
   * `host.envOf(read, conversationId, context)`, and `read` IS the hook api
   * (its `snapshot` reads the execution-environment documents). The adapter
   * may not open those documents itself — it has no idea what a
   * `pi.exec-env` is — so it carries the handle the host handed it.
   */
  readonly api?: unknown;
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
 * The sentence for "this host cannot ask the machine the call runs on".
 *
 * A handful of the laptop's rules read the machine itself (which checkout the
 * folder is, which profiles it holds, which script a unit would run). The
 * adapter's `exec` runs where the adapter runs, so a rule asking from the
 * slice answers about the slice. Rather than let those rules pass as
 * satisfied, the call is REFUSED — the strict direction, and the one that
 * keeps a laptop window honest.
 */
export function laptopUnprobeableReason(): string {
  return (
    ENGINE_ERROR_PREAMBLE +
    "\n\n" +
    "This tool call was not executed: it runs on another machine, and this host " +
    "cannot ask that machine the questions some of its rules need (which " +
    "checkout a folder is, which profiles it holds, what a unit would run). A " +
    "rule asking from here would answer about THIS machine, so the call is " +
    "refused instead of being judged by an answer that does not belong to it.\n\n" +
    "Nothing ran. This is not something you did: the rules for that machine are " +
    "only trusted once they can be evaluated where the command runs, and until " +
    "then every call that would leave this machine is refused. The read-only " +
    "tools stay usable, and calls that stay on this machine are unaffected."
  );
}

/**
 * The sentence for "the rules loaded, and there are none".
 *
 * This is the quietest way a slice can end up unsteered: a tree that imports
 * cleanly, an engine that builds, and zero rules in it — every call allowed,
 * and the run reads exactly like a guarded one. A slice and a Roam session
 * always ship a rule tree, so zero is a broken install, not a choice.
 */
export function emptyRuleSetReason(target: RuleTarget): string {
  return (
    ENGINE_ERROR_PREAMBLE +
    "\n\n" +
    "The steering rules for the " +
    target +
    " loaded and contain NO rules, so no rule could be checked for this call. " +
    "Nothing ran, and a run with no rules is indistinguishable from a run " +
    "where every rule passed — which is why it is refused rather than trusted.\n\n" +
    "This is the install, not something you did: the rule tree for a slice is " +
    "root-owned and arrives with the release; an empty one means the tree and " +
    "its target disagree (a release built for another machine, or a layer that " +
    "filtered itself away). The read-only tools stay usable so this can be " +
    "looked at, and the next update or a restart after it loads the real set."
  );
}

/**
 * The sentence for "this call runs on a machine whose rules this host does
 * not carry".
 *
 * The case it exists for: a slice agent hands a command to Pier's laptop.
 * The rules that must judge it are the LAPTOP's — they are the strictest,
 * and a command that runs under his own account must be judged by the set
 * his CLI enforces, not by the slice's shorter one. A slice that does not
 * carry them (every slice but his own, by design: they name his machine)
 * cannot judge the call at all, so it REFUSES it, in the same shape as the
 * engine's own refusals: what did not happen, why, and what unblocks it.
 */
export function targetRefusalReason(
  target: RuleTarget,
  carried: readonly RuleTarget[],
): string {
  return (
    ENGINE_ERROR_PREAMBLE +
    "\n\n" +
    "This tool call was not executed: it runs on the " +
    target +
    ", and this machine does not carry the " +
    target +
    "'s steering rules (it carries: " +
    (carried.length === 0 ? "none" : carried.join(", ")) +
    "). A call is judged by the rules of the machine it runs on, and judging " +
    "it by another machine's rules would answer a question nobody asked. " +
    "Nothing ran, so nothing can be read into a rule that did not fire.\n\n" +
    "This is the install, not something you did: the " +
    target +
    "'s rule set arrives with the release that ships it, and every call that " +
    "stays on this machine keeps working in the meantime. The read-only tools " +
    "stay usable so this can be looked at."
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
   * Which machine THIS HOST's default rules are for. pc-agentd and Roam
   * pass `"slice"` (their rules are the root-owned release copy);
   * omitted, the core's default applies — `"laptop"`, the fail-safe
   * side.
   *
   * It is the set a call is judged by only when {@link route} does not
   * name another; see {@link targets} for the machines a host carries.
   */
  readonly target?: RuleTarget;
  /**
   * Every machine whose rules this host actually carries: a slice that
   * cannot reach another machine names `["slice"]` (the default, once
   * {@link target} is filled in). Pier's own slice names both, because
   * a command can be handed to his laptop and the rules that must judge
   * it are the LAPTOP's (they are the strictest, and they are the set
   * his CLI enforces today).
   *
   * A call routed to a machine absent from this list is REFUSED, never
   * judged by the other machine's rules: a rule set that does not carry
   * the machine a call runs on cannot say whether the call is allowed,
   * and "cannot say" is not "allowed".
   */
  readonly targets?: readonly RuleTarget[];
  /**
   * Where ONE call runs, decided by the HOST's routing: the tool it is
   * (`call.name`) and the execution environment the daemon resolved
   * for the conversation — on a slice, pi-durable's `HarnessOptions.env`
   * record: kind `ssh` means the command runs on Pier's laptop, kind
   * `local` means the slice's own zone.
   *
   * NEVER from `call.arguments`. A model that writes
   * `{"target": "slice"}` (or omits it, or invents one) is not
   * believed: the arguments are the model's word, and the target is the
   * harness's fact.
   *
   * Absent, `undefined`, or a value that is not a known machine is
   * `"laptop"` — the strictest set, so a routing nobody taught this
   * adapter cannot quietly pick the lighter one.
   */
  readonly route?: (
    call: DurableToolCall,
    context: DurableCallContext,
  ) => RuleTarget | undefined | Promise<RuleTarget | undefined>;
  /**
   * Whether this host can run a rule's `exec` ON the machine a call runs on.
   *
   * Some rules ask the machine a question — which checkout is this, which tsh
   * profile does it hold, is this a script `systemd-run` would run. From the
   * slice those questions would be answered by the SLICE about a command that
   * runs on the laptop: a green that means nothing. So a laptop call is
   * REFUSED here (`laptopUnprobeableReason`) until the host can ask the machine
   * the call actually runs on. Default `false`: no probe, no laptop call.
   */
  readonly remote?: boolean;
  /**
   * The session-entry source, when the host has one. Absent (v1): the
   * core sees no entries, so `when.missing` over the log, observers
   * and the override audit are inert — said once in the log through
   * {@link DurableSteeringOptions.notify}.
   */
  readonly entries?:
    | SteeringEntries
    | ((context: DurableCallContext) => SteeringEntries);
  /** How a predicate runs a child process; defaults to {@link nodeExec}. */
  readonly exec?: SteeringHost["exec"];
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
}

/** One built engine, remembered for its (conversation, folder, machine) triple. */
interface EngineSlot {
  readonly cwd: string;
  readonly target: RuleTarget;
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

  /** The machine this host's own rules are for: a slice, unless told otherwise. */
  const defaultTarget: RuleTarget = options.target ?? "laptop";

  /** The machines whose rules this host carries; never empty. */
  const targets: readonly RuleTarget[] =
    options.targets === undefined || options.targets.length === 0
      ? [defaultTarget]
      : options.targets;

  const notify = (level: SteeringNotifyLevel, message: string): void => {
    options.notify?.(level, message);
  };

  /**
   * The machine whose rules judge ONE call: the host's routing, never the
   * call's arguments.
   *
   * An answer that is absent, or a machine this version does not know, is
   * the LAPTOP — the strictest set. Fail-safe by omission: a routing
   * nobody taught this adapter must not quietly pick the lighter rules.
   */
  const targetFor = async (
    call: DurableToolCall,
    context: DurableCallContext,
  ): Promise<RuleTarget> => {
    if (options.route === undefined) return defaultTarget;
    const routed = await options.route(call, context);
    return routed === "slice" ? "slice" : "laptop";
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

  const entriesFor = (context: DurableCallContext): SteeringEntries => {
    const source = options.entries;
    if (source === undefined) {
      if (!entriesNoticeShown) {
        entriesNoticeShown = true;
        notify("info", NO_ENTRIES_NOTICE);
      }
      return NO_ENTRIES;
    }
    return typeof source === "function" ? source(context) : source;
  };

  /**
   * Build (or reuse) the engine for one (conversation, folder, machine).
   *
   * The machine is part of the key: a slice that carries both sets loads
   * the slice's rules for a call that stays here and the laptop's for a
   * call that goes there, and neither may answer for the other.
   */
  const slotFor = async (
    context: DurableCallContext,
    target: RuleTarget,
  ): Promise<EngineSlot> => {
    const cwd = await cwdFor(context);
    const key =
      (context.conversationId ?? "") + "\u0000" + cwd + "\u0000" + target;
    const cached = slots.get(key);
    if (
      cached !== undefined &&
      cached.cwd === cwd &&
      cached.target === target
    ) {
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
        target,
        ...(options.build !== undefined ? { build: options.build } : {}),
      });
      const slot: EngineSlot = { cwd, target, engine };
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
    async beforeTool(call, context = {}) {
      const shape = describeDurableTool(call);
      // Reads are never steered and never refused: the one thing a
      // person needs while the rules are broken is to read them.
      if (shape.kind === "read") return undefined;

      // WHERE this call runs is the harness's fact, read before any rule.
      // A host that cannot say is refused: a target nobody resolved is not
      // a licence to judge the call by the lighter set.
      let target: RuleTarget;
      try {
        target = await targetFor(call, context);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notify("error", "[pi-steering] " + reason);
        return {
          block: durableFailureReason(
            "the host could not say which machine this call runs on: " + reason,
          ),
        };
      }
      // A machine this host carries no rules for cannot be judged at all.
      // Refused before the rules are even loaded, in its own sentence: the
      // engine's words would name a load failure that did not happen.
      if (!targets.includes(target)) {
        return { block: targetRefusalReason(target, targets) };
      }
      // A machine we do not run on cannot be asked its own questions; a call
      // that goes there is refused rather than judged by this machine's answer.
      if (target !== defaultTarget && options.remote !== true) {
        return { block: laptopUnprobeableReason() };
      }

      let slot: EngineSlot;
      try {
        slot = await slotFor(context, target);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notify("error", "[pi-steering] " + reason);
        return { block: durableFailureReason(reason) };
      }

      const failure = slot.engine.loadError;
      // A tree that loaded and holds nothing is the silent pass (see
      // emptyRuleSetReason): the run must not continue as if guarded.
      if (failure === null && slot.engine.ruleCount === 0) {
        notify("error", "[pi-steering] " + emptyRuleSetReason(target));
        return { block: emptyRuleSetReason(target) };
      }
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
        verdict = await slot.engine.evaluate(
          shape.event,
          context.agentLoop ?? 0,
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
        const slot = await slotFor(context, defaultTarget);
        return slot.engine.loadError;
      } catch (err) {
        // The folder never resolved, so nothing could be loaded: the same
        // failure the refusal path reports, said once, as a string.
        return err instanceof Error ? err.message : String(err);
      }
    },

    async afterTool(call, result, context = {}) {
      const shape = describeDurableTool(call);
      if (shape.event === undefined) return;
      let slot: EngineSlot;
      try {
        const target = await targetFor(call, context);
        if (!targets.includes(target)) return;
        slot = await slotFor(context, target);
      } catch {
        // The call already ran; an observer's view is not worth a new
        // failure on the result the model is about to read.
        return;
      }
      if (slot.engine.loadError !== null) return;
      const event: SteeringToolResultEvent = {
        type: "tool_result",
        ...(call.id !== undefined ? { toolCallId: call.id } : {}),
        toolName: shape.event.toolName,
        input: (shape.event.input ?? {}) as Record<string, unknown>,
        content: result.output,
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        ...(result.details !== undefined ? { details: result.details } : {}),
      };
      try {
        await slot.engine.dispatch(event, context.agentLoop ?? 0);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        notify("warning", "[pi-steering] observer dispatch failed: " + reason);
      }
    },
  };
}
