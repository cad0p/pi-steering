// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Host boundary of the host-free steering core.
 *
 * The deciding code (loader, plugin merger, evaluator, observer
 * dispatcher, block-reason text) never imports a runtime and never
 * touches pi-specific objects. A host supplies the five facts the
 * engine needs, and one adapter per runtime maps its own API onto
 * this shape:
 *
 *   - pi CLI extension (`src/index.ts`),
 *   - pc-agentd durable extension (beforeTool/afterTool),
 *   - Pi Roam plugin (HarnessPlugins beforeTool/afterTool).
 *
 * Keeping the whole decision in the core and only the mapping in the
 * adapters is what makes the refusal decision and its text identical
 * on all three; the parity test (`core-parity.test.ts`) drives the
 * CLI adapter and the core with the same event and asserts the same
 * decision and byte-identical reason.
 */

// ---------------------------------------------------------------------------
// Session entries
// ---------------------------------------------------------------------------

/**
 * One session entry as the core reads it. Only `type: "custom"`
 * entries are read (the shape `appendEntry` produces); the remaining
 * fields mirror pi's session-manager entries so a pi `SessionEntry[]`
 * is structurally assignable without a cast.
 */
export interface SteeringEntry {
  readonly type?: string;
  readonly customType?: string;
  readonly data?: unknown;
  readonly timestamp?: string | number;
}

/**
 * The session-entry surface the core needs.
 *
 * `list()` is called on demand (per evaluation / dispatch) so a host
 * whose log grows during the session is seen fresh. `append()` is
 * optional: a read-only host (pi-durable's `HookApi` exposes no
 * appendEntry) has no place to write the override audit entry or an
 * observer's state entry, and the core reports that through
 * `notify` rather than failing the tool call silently. The
 * state-free rule set (first slice version) never appends.
 */
export interface SteeringEntries {
  list(): readonly SteeringEntry[];
  append?(customType: string, data?: unknown): void;
}

// ---------------------------------------------------------------------------
// Exec / notify
// ---------------------------------------------------------------------------

export interface SteeringExecOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface SteeringExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type SteeringNotifyLevel = "info" | "warning" | "error";

/**
 * The five fields every host provides, and one only some need.
 *
 *   - `cwd`       — the session / conversation working folder: the anchor
 *                   for the project layer and for bash effective-cwd
 *                   resolution.
 *   - `entries`   — session entries the core reads (and may append).
 *   - `isTrusted` — whether the folder's own project layer may load
 *                   (`<cwd>/.pi/steering`); slice v1 runs with the
 *                   project layer off, not untrusted.
 *   - `exec`      — run a child process for predicates.
 *   - `notify`    — surface an info/warning/error message to the person
 *                   or host log; never throws.
 *   - `readFile`  — for a host whose calls run on another machine: read a
 *                   regular file there, or `null`. Without it the
 *                   engine reads on its own machine.
 */
export interface SteeringHost {
  readonly cwd: string;
  readonly entries: SteeringEntries;
  readonly isTrusted: boolean;
  readonly exec: (
    cmd: string,
    args: readonly string[],
    opts?: SteeringExecOptions,
  ) => Promise<SteeringExecResult>;
  readonly notify: (level: SteeringNotifyLevel, message: string) => void;
  readonly readFile?: (
    path: string,
    opts?: { readonly maxBytes?: number },
  ) => Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Tool events (structural subsets of pi's event unions)
// ---------------------------------------------------------------------------

export interface SteeringToolCallEventBase {
  readonly type?: "tool_call";
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input: unknown;
}

export interface SteeringBashToolCallEvent extends SteeringToolCallEventBase {
  readonly toolName: "bash";
  readonly input: { readonly command: string };
}

export interface SteeringWriteToolCallEvent extends SteeringToolCallEventBase {
  readonly toolName: "write";
  readonly input: { readonly path: string; readonly content: string };
}

export interface SteeringEditToolCallEvent extends SteeringToolCallEventBase {
  readonly toolName: "edit";
  readonly input: {
    readonly path: string;
    readonly edits: ReadonlyArray<{
      readonly oldText: string;
      readonly newText: string;
    }>;
  };
}

export interface SteeringCustomToolCallEvent extends SteeringToolCallEventBase {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

export type SteeringToolCallEvent =
  | SteeringBashToolCallEvent
  | SteeringWriteToolCallEvent
  | SteeringEditToolCallEvent
  | SteeringCustomToolCallEvent;

/** The block verdict shape pi's `tool_call` listener returns. */
export interface SteeringToolCallResult {
  block?: boolean;
  reason?: string;
}

/** The `tool_result` facts the observer dispatcher reads. */
export interface SteeringToolResultEvent {
  readonly type?: "tool_result";
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly content: unknown;
  readonly isError?: boolean;
  readonly details?: unknown;
}
