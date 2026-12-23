// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The pc-agentd durable half of pi-steering: the extension bb runs.
//
// pc-agentd lists it in /etc/pc-agentd/extensions.json (root-owned, written by
// the converge):
//
//   {"name":"steering","dir":"/opt/pc-steering",
//    "durable":"adapters/pc-agentd/steering.mjs","defaultOn":true}
//
// It holds no rules and no decisions. The engine is the pinned @cad0p/pi-steering
// build in the same tree (`engine/dist/durable.js`, resolved relative to this
// file), the rules are the signed config source (`steering/` under the same
// root), and the mapping from a tool call to a steering event is the engine's
// `durable.ts` — the SAME adapter the Pi Roam plugin installs, so bb and Roam
// refuse with the pi CLI's words. This file only joins pi-durable's hook API to
// it.
//
// Two facts of this runtime shape the file:
//
//   - a durable extension is daemon-wide: one instance serves every
//     conversation, so the working folder is read PER CALL from the
//     conversation's own `pi.agent` document (the committed agent state) and
//     passed down. The folder is what decides which rule layers apply, so it
//     is never assumed — a conversation without one is refused, not steered
//     in some other folder;
//   - an extension whose module throws is logged and skipped by pc-agentd
//     (extensions.ts: "an extension never stops the agent"). That is the one
//     failure this file must not take silently: a skipped extension means NO
//     rules, and no rules looks exactly like a clean run. So the engine is
//     imported lazily, inside the hook, and an engine that will not load
//     becomes a REFUSAL of every tool that could change something.
import { fileURLToPath } from "node:url";
import { AgentDoc, hook, ToolTask } from "@earendil-works/pi-durable";

/**
 * The engine build: `engine/dist/durable.js` beside this file's tree. The
 * release assembles the root as adapters/, engine/, steering/, so the relative
 * default is the layout pc-pi-config writes; `PC_STEERING_ENGINE` overrides it
 * for a different one (a versioned path, a test rig).
 */
const ENGINE_URL =
  process.env.PC_STEERING_ENGINE ??
  new URL("../../engine/dist/durable.js", import.meta.url).href;

/**
 * The directory whose `steering/` slot is the ROOT rule layer. On a slice this
 * is the release root: root-owned, outside home, the same copy the CLI and Roam
 * load. Never the tenant's ~/.pi/agent, which the tenant can write.
 */
const AGENT_DIR =
  process.env.PC_STEERING_AGENT_DIR ??
  fileURLToPath(new URL("../../", import.meta.url));

/**
 * `"off"` (default, slice v1) or `"trust"`. Off means a repository's own
 * `.pi/steering` is never read: a repo folder the agent can edit must not be
 * able to replace a root rule (the loader's documented shadowing path).
 */
const PROJECT_LAYER =
  process.env.PC_STEERING_PROJECT_LAYER === "trust" ? "trust" : "off";

/**
 * The machines this release carries rules for: `slice` (every slice) or
 * `slice,laptop` (Pier's own slice, whose agent may hand a command to his
 * laptop). Empty or absent is the old behaviour: only `slice`.
 *
 * The release owns this, not the tenant: the laptop set names his machine and
 * his paths, so it ships only where it may. A slice that does NOT carry it and
 * is handed a laptop call REFUSES it (durable.ts, targetRefusalReason) — the
 * one thing that must never happen is judging his laptop command by the
 * slice's shorter set.
 */
const TARGETS = (process.env.PC_STEERING_TARGETS ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name === "slice" || name === "laptop");

/**
 * The tools that only read, used ONLY on the failure path below (with the
 * engine loaded, its own `DURABLE_TOOLS` table decides). Kept here because a
 * missing engine must refuse changes while still letting a person read the
 * files that fix it.
 */
const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "glob",
  "pi__terminals__tools__read",
  "pi__terminals__tools__capture",
  "pi__terminals__tools__list",
]);

/** One line for the daemon's log; the person's durable list hears errors too. */
function say(host, level, message) {
  try {
    host.log(message);
    if (level !== "info") host.notice(message, level);
  } catch {
    // A host that cannot take a line is not a reason to stop steering.
  }
}

/**
 * The sentence for "the engine itself is not here" — the one case where the
 * engine's own words cannot be printed, because there is no engine to ask.
 *
 * Main's condition (2026-12-22): a missing engine must not leave a slice's
 * agent with no way out, so the sentence names WHAT is broken (the file and the
 * reason), says the next update repairs it, and keeps the read-only tools
 * usable so the person can look. The converge runs `check-engine.mjs` beside
 * this file and goes red on exactly this, so it should never reach a tenant;
 * this is the sentence for the day it does.
 */
function engineMissingReason(reason) {
  return (
    "This tool call was not executed; the steering engine could not be loaded, " +
    "so no steering rule could be checked:\n\n" +
    ENGINE_URL +
    "\n" +
    reason +
    "\n\nNothing ran, so nothing can be read into a rule that did not fire. " +
    "Every tool that could change something stays refused until the engine " +
    "loads again; the read-only tools stay usable so this can be looked at. " +
    "This is a broken install, not something you did: the next pc update " +
    "(or a restart after it) reinstalls the engine and the rules, and the " +
    "rules come back with it. If a restart does not fix it, report it with " +
    "the two lines above."
  );
}

const message = (err) => (err instanceof Error ? err.message : String(err));

/**
 * pi-durable calls a durable half's factory with the daemon's host and expects
 * an Extension. Nothing is built here: the first tool call builds the engine, so
 * a daemon that never runs a conversation pays nothing and a broken engine
 * cannot fail the daemon's start.
 */
export default async function steeringExtension(host) {
  /** The adapter, once; a rejected promise is remembered and re-thrown. */
  let loading = null;
  /** The engine's own refusal text, when the engine loaded but a read failed. */
  let failureText = null;
  let missingLogged = false;

  async function engine() {
    if (loading === null) {
      loading = (async () => {
        const mod = await import(ENGINE_URL);
        if (typeof mod.createDurableSteering !== "function") {
          throw new Error(
            ENGINE_URL +
              " does not export createDurableSteering; it is not a pi-steering build",
          );
        }
        if (typeof mod.durableFailureReason === "function") {
          failureText = mod.durableFailureReason;
        }
        return mod.createDurableSteering({
          // The folder always arrives in the call context, read below from
          // the conversation's own agent document. A missing one is a
          // refusal, never a guess: the folder decides the rule layers.
          cwd: () => {
            throw new Error(
              "no working folder for this call: the conversation's pi.agent.cwd is unset",
            );
          },
          agentDir: AGENT_DIR,
          projectLayer: PROJECT_LAYER,
          // A slice: only the rules the release ships for slices
          // (`where: "slice"` or `"both"`). A rule whose `where` is absent
          // is a laptop rule and is never loaded here — fail-safe by
          // omission, not by remembering.
          target: "slice",
          ...(TARGETS.length > 0 ? { targets: TARGETS } : {}),
          // WHERE a call runs is the daemon's fact, not the model's: the
          // conversation's execution environment is `ssh` when the command
          // runs on Pier's laptop and `local` when it stays in the slice's own
          // zone. The host answers it through `host.envOf(read, conversationId,
          // context)` (pc-agentd's src/host.ts), and `read` is the hook api the
          // call itself arrived with, so it is handed back unchanged. A host
          // that cannot answer is a host with no second machine, and then no
          // route is installed at all (every call is the slice's).
          // A call that leaves this machine is only judged once this host can
          // run a rule's probe ON that machine (durable.ts, laptopUnprobeableReason).
          // No host exposes that yet, so every laptop call is refused.
          remote: typeof host.execOn === "function",
          ...(typeof host.envOf === "function"
            ? {
                route: async (call, context) => {
                  const answer = await host.envOf(
                    context.api,
                    context.conversationId,
                    context,
                  );
                  // Unknown is the LAPTOP: the strictest set, and a routing
                  // nobody taught this adapter must not pick the lighter one.
                  return answer === "local" ? "slice" : "laptop";
                },
              }
            : {}),
          notify: (level, text) => say(host, level, text),
        });
      })();
    }
    return await loading;
  }

  /** This conversation's working folder, from its committed agent state. */
  async function cwdOf(api, context) {
    const agent = await api.snapshot(AgentDoc, api.conversationId, context);
    const cwd = agent?.cwd;
    if (typeof cwd !== "string" || cwd === "") {
      throw new Error(
        "this conversation has no working folder yet (pi.agent.cwd is unset), " +
          "and the folder is what decides which steering rules apply",
      );
    }
    return cwd;
  }

  return {
    name: "steering",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          try {
            const adapter = await engine();
            const cwd = await cwdOf(api, context);
            return await adapter.beforeTool(call, {
              conversationId: String(api.conversationId),
              cwd,
              api,
            });
          } catch (err) {
            const reason = message(err);
            if (!missingLogged) {
              missingLogged = true;
              say(host, "error", "[pi-steering] " + reason);
            }
            // A read is never worth refusing: it is how the fix is found.
            if (READ_ONLY_TOOLS.has(call.name)) return undefined;
            const refusal =
              failureText === null ? engineMissingReason : failureText;
            return { block: refusal(reason) };
          }
        },
        afterTool: async (call, result, api, context) => {
          try {
            const adapter = await engine();
            const cwd = await cwdOf(api, context);
            await adapter.afterTool(call, result, {
              conversationId: String(api.conversationId),
              cwd,
            });
          } catch (err) {
            // The call already ran and its result is about to be committed;
            // an observer's view is not worth a second failure.
            say(host, "warning", "[pi-steering] afterTool: " + message(err));
          }
          return undefined;
        },
      }),
    ],
  };
}
