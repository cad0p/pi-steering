// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * A host's own loosening, for ONE call (cli-repo-steering-b, 2026-12-25).
 *
 * Pi Roam and pc-agentd let a repository carry its own .pi/steering. That
 * config is judged where the folder is (in the dev zone, by a child), and
 * its verdict comes back as a NAME LIST -- the rules the folder turns off or
 * replaces. The app then judges with the release's rules minus those names,
 * and it must drop them BEFORE evaluating: evaluate() returns one
 * {block, reason} for the first rule that fires, so a block cannot be
 * post-filtered.
 *
 * So evaluate(event, agentLoopIndex, { disabledRules }) and the durable
 * adapter's DurableCallContext.disabledRules drop names for that call only.
 * The list is additive to the config's disabledRules and lands at the same
 * point in the walk: a dropped rule never fires, its predicate, exemption
 * and override clauses are never consulted, and its onFire never runs. An
 * unknown name is inert, and nothing changes when the option is absent.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { useScratchHome } from "./__test-helpers__.ts";
import { createSteeringEngine } from "./core.ts";
import {
  createDurableSteering,
  type DurableCallContext,
  type DurableToolCall,
} from "./durable.ts";
import type { SteeringHost, SteeringToolCallEvent } from "./host.ts";

/** The counter record the config module and this file share through globalThis. */
const COUNTS_KEY = "__piSteeringDisabledCounts";

type Counts = { ruleCondition: number; exempt: number; fired: number };

function counts(): Counts {
  const holder = globalThis as unknown as Record<string, Counts>;
  holder[COUNTS_KEY] ??= { ruleCondition: 0, exempt: 0, fired: 0 };
  return holder[COUNTS_KEY];
}

function resetCounts(): void {
  counts().ruleCondition = 0;
  counts().exempt = 0;
  counts().fired = 0;
}

// The route needs a descriptor for every basename a rule names
// (CORE_CLI_DESCRIPTORS is empty), so the fixture declares them, as
// durable-parity.test.ts does. defaultNoOverride false is what makes the
// override comment in the audit case act at all; the other calls carry no
// comment, so nothing else changes for them.
const CONFIG =
  [
    "const c = globalThis[" + JSON.stringify(COUNTS_KEY) + "];",
    "export default {",
    "  defaultNoOverride: false,",
    "  plugins: [",
    "    {",
    "      name: 'fixture-cli',",
    "      cliDescriptors: { rm: {}, cp: {}, mv: {}, ln: {} },",
    "      rules: [",
    "        {",
    "          name: 'logged-guard', tool: 'bash', command: 'mv', requires: '/tmp', reason: 'MV TMP',",
    "          onFire: () => { c.fired += 1; },",
    "        },",
    "      ],",
    "    },",
    "  ],",
    "  rules: [",
    "    { name: 'overridable-ln', tool: 'bash', command: 'ln', requires: '/home', reason: 'LN HOME' },",
    "    { name: 'no-rm-rf-home', tool: 'bash', command: 'rm', requires: '/home', reason: 'RM HOME' },",
    "    { name: 'also-blocks-rm', tool: 'bash', command: 'rm', requires: '/home', reason: 'SECOND RM' },",
    "    { name: 'no-key-write', tool: 'write', field: 'content', pattern: 'PRIVATE KEY', reason: 'KEY WRITE' },",
    "    {",
    "      name: 'exempted-guard', tool: 'bash', command: 'cp', requires: '/tmp', reason: 'CP TMP',",
    "      when: { condition: () => { c.ruleCondition += 1; return true; } },",
    "    },",
    "  ],",
    "  exemptions: [{ rule: 'exempted-guard', when: { condition: () => { c.exempt += 1; return false; } } }],",
    "};",
  ].join("\n") + "\n";

function bash(command: string, id = "1"): SteeringToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: id,
    toolName: "bash",
    input: { command },
  };
}

function write(content: string): SteeringToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "w",
    toolName: "write",
    input: { path: "/r/a", content },
  };
}

/** A host whose append is counted, for the override-audit case. */
function makeHost(cwd: string, appended: string[]): SteeringHost {
  return {
    cwd,
    entries: {
      list: () => [],
      append: (customType: string, _data?: unknown) => {
        appended.push(customType);
      },
    },
    isTrusted: true,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    notify: () => {},
  };
}

/** The reason of a core verdict or the block text of a durable one. */
function reasonOf(verdict: unknown): string {
  const value = verdict as { reason?: unknown; block?: unknown } | undefined;
  if (typeof value?.reason === "string") return value.reason;
  if (typeof value?.block === "string") return value.block;
  return "";
}

describe("evaluation: the host's own disabledRules", () => {
  let home = "";
  useScratchHome("pi-steering-call-disabled-", (t) => {
    home = t;
  });

  // The config module reads the counter record when it is imported, so it must
  // exist before the first engine build.
  beforeEach(() => {
    resetCounts();
  });

  const agentDir = (): string => join(home, ".pi", "agent");
  const writeConfig = (body: string): void => {
    const dir = join(agentDir(), "steering");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.ts"), body, "utf8");
  };
  const engineFor = async (
    body: string = CONFIG,
  ): Promise<{
    engine: Awaited<ReturnType<typeof createSteeringEngine>>;
    appended: string[];
  }> => {
    writeConfig(body);
    const appended: string[] = [];
    return {
      engine: await createSteeringEngine(makeHost(home, appended), {
        agentDir: agentDir(),
      }),
      appended,
    };
  };

  it("a config rule it drops never fires, and the next call is untouched", async () => {
    const { engine } = await engineFor();
    assert.equal(engine.loadError, null);
    const call = bash("rm -rf /home/someone/x");
    assert.match(reasonOf(await engine.evaluate(call)), /RM HOME/);
    // both rules on this call are dropped: nothing left to judge it
    assert.equal(
      await engine.evaluate(call, 0, {
        disabledRules: ["no-rm-rf-home", "also-blocks-rm"],
      }),
      undefined,
    );
    assert.match(reasonOf(await engine.evaluate(call)), /RM HOME/);
  });

  it("a kept rule still blocks the call the dropped one no longer judges", async () => {
    const { engine } = await engineFor();
    const call = bash("rm -rf /home/someone/x");
    // both rules match this call; dropping one leaves the other to refuse it
    assert.match(
      reasonOf(
        await engine.evaluate(call, 0, { disabledRules: ["no-rm-rf-home"] }),
      ),
      /SECOND RM/,
    );
  });

  it("an unknown name is inert, and an empty list changes nothing", async () => {
    const { engine } = await engineFor();
    const call = bash("rm -rf /home/someone/x");
    assert.match(
      reasonOf(
        await engine.evaluate(call, 0, { disabledRules: ["not-a-rule"] }),
      ),
      /RM HOME/,
    );
    assert.match(
      reasonOf(await engine.evaluate(call, 0, { disabledRules: [] })),
      /RM HOME/,
    );
  });

  it("a plugin rule drops by its rule name, as the config's disabledRules names rules", async () => {
    const { engine } = await engineFor();
    const call = bash("mv a /tmp/x");
    assert.match(reasonOf(await engine.evaluate(call)), /MV TMP/);
    assert.equal(
      await engine.evaluate(call, 0, { disabledRules: ["logged-guard"] }),
      undefined,
    );
  });

  it("a dropped rule's condition, exemption clause and onFire are never run", async () => {
    const { engine } = await engineFor();
    const call = bash("cp a /tmp/x");
    assert.match(reasonOf(await engine.evaluate(call)), /CP TMP/);
    assert.equal(counts().ruleCondition, 1, "the rule's own condition ran");
    assert.equal(counts().exempt, 1, "the exemption's clause ran");

    resetCounts();
    assert.equal(
      await engine.evaluate(call, 0, { disabledRules: ["exempted-guard"] }),
      undefined,
    );
    assert.equal(
      counts().ruleCondition,
      0,
      "a dropped rule's condition must not run",
    );
    assert.equal(
      counts().exempt,
      0,
      "a dropped rule's exemption clause must not run",
    );

    resetCounts();
    assert.match(
      reasonOf(await engine.evaluate(bash("mv a /tmp/x", "2"))),
      /MV TMP/,
    );
    assert.equal(counts().fired, 1, "onFire runs for a kept rule");
    resetCounts();
    assert.equal(
      await engine.evaluate(bash("mv a /tmp/x", "3"), 0, {
        disabledRules: ["logged-guard"],
      }),
      undefined,
    );
    assert.equal(counts().fired, 0, "onFire must not run for a dropped rule");
  });

  it("write rules drop the same way", async () => {
    const { engine } = await engineFor();
    const call = write("-----BEGIN PRIVATE KEY-----");
    assert.match(reasonOf(await engine.evaluate(call)), /KEY WRITE/);
    assert.equal(
      await engine.evaluate(call, 0, { disabledRules: ["no-key-write"] }),
      undefined,
    );
  });

  it("a dropped rule's override comment is not honoured, and no audit entry is written", async () => {
    const { engine, appended } = await engineFor();
    const call = bash(
      "ln -s /home/someone/x y # steering-override: overridable-ln - fixture",
    );
    const allowed = await engine.evaluate(call);
    assert.equal(
      allowed,
      undefined,
      "the rule fires but the override lets the call through",
    );
    assert.equal(
      appended.filter((kind) => kind === "steering-override").length,
      1,
      "an override is audited",
    );

    const dropped = await engine.evaluate(call, 0, {
      disabledRules: ["overridable-ln"],
    });
    assert.equal(dropped, undefined);
    assert.equal(
      appended.filter((kind) => kind === "steering-override").length,
      1,
      "a dropped rule audits nothing",
    );
  });

  it("a list does not weaken the load-error refusal", async () => {
    const { engine } = await engineFor(
      "throw new Error('fixture config refuses to load');\n",
    );
    assert.notEqual(engine.loadError, null);
    const verdict = await engine.evaluate(bash("rm -rf /home/someone/x"), 0, {
      disabledRules: ["no-rm-rf-home", "also-blocks-rm"],
    });
    assert.match(
      reasonOf(verdict),
      /could not load this session's configuration/,
    );
  });

  it("the durable adapter passes the list through, per call and per conversation", async () => {
    writeConfig(CONFIG);
    const steering = createDurableSteering({
      cwd: home,
      agentDir: agentDir(),
      notify: () => {},
    });
    const call: DurableToolCall = {
      id: "d1",
      name: "bash",
      arguments: { command: "rm -rf /home/someone/x" },
    };
    const both = ["no-rm-rf-home", "also-blocks-rm"];
    const at: DurableCallContext = { conversationId: "a", cwd: home };
    assert.match(reasonOf(await steering.beforeTool(call, at)), /RM HOME/);
    assert.equal(
      await steering.beforeTool(call, { ...at, disabledRules: both }),
      undefined,
    );
    assert.match(reasonOf(await steering.beforeTool(call, at)), /RM HOME/);
    // a second conversation decides for itself: the list belongs to the call, not the engine slot
    const other: DurableCallContext = { conversationId: "b", cwd: home };
    assert.match(reasonOf(await steering.beforeTool(call, other)), /RM HOME/);
    assert.equal(
      await steering.beforeTool(call, { ...other, disabledRules: both }),
      undefined,
    );
  });

  it("two calls racing with different lists each get their own", async () => {
    writeConfig(CONFIG);
    const steering = createDurableSteering({
      cwd: home,
      agentDir: agentDir(),
      notify: () => {},
    });
    const call: DurableToolCall = {
      id: "d2",
      name: "bash",
      arguments: { command: "rm -rf /home/someone/x" },
    };
    const at: DurableCallContext = { conversationId: "c", cwd: home };
    const [dropped, kept] = await Promise.all([
      steering.beforeTool(call, {
        ...at,
        disabledRules: ["no-rm-rf-home", "also-blocks-rm"],
      }),
      steering.beforeTool(call, at),
    ]);
    assert.equal(dropped, undefined);
    assert.match(reasonOf(kept), /RM HOME/);
  });
});
