// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Host-free steering core.
 *
 * `createSteeringEngine(host, opts)` builds the same evaluator and
 * observer dispatcher the pi CLI extension has always used, but takes
 * its world through {@link SteeringHost} (`cwd`, `entries`,
 * `isTrusted`, `exec`, `notify`) instead of pi's `ExtensionContext`
 * and `ExtensionAPI`. The CLI adapter (`index.ts`), the pc-agentd
 * durable extension and the Pi Roam plugin all call this — one
 * decision, one reason text.
 *
 * Fail-closed: a config that does not load (or any build error) is
 * NOT a session with no steering. The engine records `loadError`,
 * tells the host through `notify("error", …)`, and refuses every
 * mutating tool call with {@link engineFailureReason}; read-only tools
 * stay usable so an agent can diagnose and fix the config. No caller
 * can accidentally run unguarded in silence.
 */

import type {
  EvaluatorContext,
  EvaluatorHost,
} from "./evaluator-internals/context.ts";
import { ENGINE_ERROR_PREAMBLE } from "./helpers/block-reason-preamble.ts";
import type {
  SteeringHost,
  SteeringToolCallEvent,
  SteeringToolCallResult,
  SteeringToolResultEvent,
} from "./host.ts";
import {
  buildSessionRuntime,
  type RuntimeLogger,
} from "./internal/session-runtime.ts";
import type { LoadConfigsOptions } from "./loader.ts";

/**
 * The tools that CHANGE something. While the config has not loaded,
 * these are refused and nothing else is: `read`, `grep` and the rest
 * stay usable, so an agent can diagnose and fix the config instead of
 * being locked out of its own session.
 */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "write",
  "edit",
]);

/**
 * The refusal an agent reads while the config will not load: the tool
 * call did not run, WHY (the diagnostics), and what unblocks it.
 */
export function engineFailureReason(diagnostics: string): string {
  return (
    `${ENGINE_ERROR_PREAMBLE}\n\n` +
    "pi-steering could not load this session's configuration, so every mutating " +
    "tool call is REFUSED rather than run unguarded — the rails are missing, not " +
    "satisfied. Fix the config (or the checkout it composes from), restart pi, " +
    "and they come back.\n\n" +
    diagnostics
  );
}

/**
 * One evaluation's own options.
 *
 * A host that has decided some rule names do not apply to THIS call --
 * say, because a folder's own config was judged in another process and
 * its verdict came back as a name list -- can drop them here instead of
 * building a second engine per name set. The list is additive to the config's own `disabledRules`
 * and has the same effect at the same point: a dropped rule never
 * fires, its exemption clauses are never consulted, and its override
 * audit and `onFire` never run. A name that matches nothing is inert.
 */
export interface SteeringEvaluationOptions {
  /** Rule names to drop for this call only. Never adds a rule, never changes a load. */
  readonly disabledRules?: readonly string[];
}

export interface SteeringEngineOptions {
  /** Directory holding the root layer's `steering/` slot; defaults to the CLI agent dir. */
  agentDir?: string;
  /** `"trust"` (default) or `"off"` (slice v1: root layer only). */
  projectLayer?: LoadConfigsOptions["projectLayer"];
  /**
   * Which machine the rules are for: `"laptop"` (default) or `"slice"`.
   * A slice carries only the rules marked `where: "slice"` or
   * `"both"`, and a trusted project's unmarked ones; see `RuleTarget`. The filter runs per layer before the
   * merge, so a dropped rule cannot shadow a kept one.
   */
  target?: LoadConfigsOptions["target"];
  /** Layers the host already loaded, in the project layer's place. */
  loadedLayers?: LoadConfigsOptions["loadedLayers"];
  /** Test-only seam for injecting a build failure (mirrors the old deps seam). */
  build?: typeof buildSessionRuntime;
}

export interface SteeringEngine {
  /** Why the config did not load, or `null` when the runtime is built. */
  readonly loadError: string | null;
  evaluate(
    event: SteeringToolCallEvent,
    agentLoopIndex?: number,
    options?: SteeringEvaluationOptions,
  ): Promise<SteeringToolCallResult | void>;
  dispatch(
    event: SteeringToolResultEvent,
    agentLoopIndex?: number,
  ): Promise<void>;
  /** The tools whose results an observer looks at; none when the config did not load. */
  readonly watched: readonly string[] | "all";
}

/** Adapt a {@link SteeringHost} to the evaluator's narrow host surface. */
function evaluatorHostOf(host: SteeringHost): EvaluatorHost {
  return {
    exec: (cmd, args, opts) =>
      host
        .exec(cmd, args, {
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
        })
        .then((r) => ({
          stdout: r.stdout,
          stderr: r.stderr,
          exitCode: r.exitCode,
        })),
    appendEntry: (customType, data) => {
      if (host.entries.append) {
        host.entries.append(customType, data);
        return;
      }
      host.notify(
        "warning",
        `[pi-steering] host has no appendEntry; dropped session entry "${customType}"`,
      );
    },
    ...(host.readFile !== undefined ? { readFile: host.readFile } : {}),
  };
}

export async function createSteeringEngine(
  host: SteeringHost,
  opts: SteeringEngineOptions = {},
): Promise<SteeringEngine> {
  const build = opts.build ?? buildSessionRuntime;
  const logger: RuntimeLogger = {
    info: (message) => host.notify("info", message),
    warning: (message) => host.notify("warning", message),
  };
  // Built per call so a host whose cwd or entry log changes between
  // calls (the CLI adapter follows each event's ctx; a durable host
  // may swap the conversation's cwd) is seen fresh.
  const ctxForCall = (): EvaluatorContext => ({
    cwd: host.cwd,
    sessionManager: {
      getEntries: () => host.entries.list(),
    },
  });
  let runtime: Awaited<ReturnType<typeof buildSessionRuntime>> | null = null;
  let loadError: string | null = null;
  try {
    runtime = await build(
      host.cwd,
      evaluatorHostOf(host),
      {
        projectLayerTrusted: host.isTrusted,
        ...(opts.agentDir !== undefined ? { agentDir: opts.agentDir } : {}),
        ...(opts.projectLayer !== undefined
          ? { projectLayer: opts.projectLayer }
          : {}),
        ...(opts.target !== undefined ? { target: opts.target } : {}),
        ...(opts.loadedLayers !== undefined
          ? { loadedLayers: opts.loadedLayers }
          : {}),
      },
      logger,
    );
  } catch (err) {
    const body = err instanceof Error ? err.message : String(err);
    loadError = body;
    host.notify("error", body);
  }
  const built = runtime;
  const failure = loadError;
  return {
    loadError: failure,
    watched: built?.dispatcher.watched ?? [],
    evaluate: (event, agentLoopIndex = 0, options) => {
      if (built === null) {
        if (failure !== null && MUTATING_TOOLS.has(event.toolName)) {
          return Promise.resolve({
            block: true,
            reason: engineFailureReason(failure),
          });
        }
        return Promise.resolve(undefined);
      }
      return built.evaluator.evaluate(
        event,
        ctxForCall(),
        agentLoopIndex,
        options?.disabledRules,
      );
    },
    dispatch: (event, agentLoopIndex = 0) => {
      if (built === null) return Promise.resolve();
      return built.dispatcher.dispatch(event, ctxForCall(), agentLoopIndex);
    },
  };
}
