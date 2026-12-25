// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * A host's own loosening, for ONE call (cli-repo-steering-b, 2026-12-25).
 *
 * Pi Roam and pc-agentd let a repository carry its own .pi/steering. That
 * config is judged where the folder is (in the dev zone, by a child), and
 * its verdict comes back as a NAME LIST -- the rules the folder turns off or
 * replaces. The app then judges with the release's rules minus those names,
 * and it must drop them BEFORE evaluating: `evaluate()` returns one
 * `{block, reason}` for the first rule that fires, so a block cannot be
 * post-filtered.
 *
 * So `evaluate(event, agentLoopIndex, { disabledRules })` and the durable
 * adapter's `DurableCallContext.disabledRules` drop names for that call
 * only. The list is additive to the config's `disabledRules` and lands at
 * the same point in the walk: a dropped rule never fires, its exemption
 * clauses are never consulted, and its override audit and onFire never run.
 * An unknown name is inert, and nothing changes when the option is absent.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { useScratchHome } from "./__test-helpers__.ts";
import { createSteeringEngine } from "./core.ts";
import {
  createDurableSteering,
  type DurableCallContext,
  type DurableToolCall,
} from "./durable.ts";
import type { SteeringHost, SteeringToolCallEvent } from "./host.ts";

const CONFIG = `
export default {
  rules: [
    { name: "no-rm-rf-home", tool: "bash", command: "rm", requires: "/home", reason: "RM HOME" },
    { name: "no-key-write", tool: "write", field: "content", pattern: "PRIVATE KEY", reason: "KEY WRITE" },
    // An exemption that does NOT match a bash call (it names another tool),
    // so the rule fires unless the host drops its name.
    { name: "exempted-guard", tool: "bash", command: "cp", requires: "/tmp", reason: "CP TMP" },
  ],
  exemptions: [{ rule: "exempted-guard", when: { tool: "read" } }],
  plugins: [
    { name: "plug", rules: [
      { name: "plug-guard", tool: "bash", command: "mv", requires: "/tmp", reason: "MV TMP" },
    ] },
  ],
};
`;

function bash(command: string, id = "1"): SteeringToolCallEvent {
  return { type: "tool_call", toolCallId: id, toolName: "bash", input: { command } };
}

function write(content: string): SteeringToolCallEvent {
  return { type: "tool_call", toolCallId: "w", toolName: "write", input: { path: "/r/a", content } };
}

function makeHost(cwd: string): SteeringHost {
  return {
    cwd,
    entries: { list: () => [], append: () => {} },
    isTrusted: true,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    notify: () => {},
  };
}

describe("evaluation: the host's own disabledRules", () => {
  let home = "";
  useScratchHome("pi-steering-call-disabled-", (t) => {
    home = t;
  });

  const engine = async (): Promise<Awaited<ReturnType<typeof createSteeringEngine>>> => {
    const dir = join(home, ".pi", "agent", "steering");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.ts"), CONFIG, "utf8");
    return createSteeringEngine(makeHost(home), { agentDir: join(home, ".pi", "agent") });
  };

  it("a config rule it drops never fires, and none of the others move", async () => {
    const e = await engine();
    assert.equal(e.loadError, null);
    const call = bash("rm -rf /home/someone/x");
    assert.match(String((await e.evaluate(call))?.reason ?? ""), /RM HOME/);
    assert.equal(await e.evaluate(call, 0, { disabledRules: ["no-rm-rf-home"] }), undefined);
    // the drop is that call's only: the next call with no option fires again
    assert.match(String((await e.evaluate(call))?.reason ?? ""), /RM HOME/);
    // another rule is untouched by the list
    assert.match(String((await e.evaluate(bash("cp a /tmp/x", "2")))?.reason ?? ""), /CP TMP/);
  });

  it("an unknown name is inert, and an empty list changes nothing", async () => {
    const e = await engine();
    const call = bash("rm -rf /home/someone/x");
    assert.match(String((await e.evaluate(call, 0, { disabledRules: ["not-a-rule"] }))?.reason ?? ""), /RM HOME/);
    assert.match(String((await e.evaluate(call, 0, { disabledRules: [] }))?.reason ?? ""), /RM HOME/);
  });

  it("a plugin rule drops by its rule name, as the config's disabledRules names rules", async () => {
    const e = await engine();
    const call = bash("mv a /tmp/x");
    assert.match(String((await e.evaluate(call))?.reason ?? ""), /MV TMP/);
    assert.equal(await e.evaluate(call, 0, { disabledRules: ["plug-guard"] }), undefined);
  });

  it("a dropped rule's exemption clauses are not consulted", async () => {
    const e = await engine();
    const call = bash("cp a /tmp/x");
    // the clause names tool "read": it cannot excuse a bash call, so the rule fires
    assert.match(String((await e.evaluate(call))?.reason ?? ""), /CP TMP/);
    // dropped by name, the rule is gone whichever way the clause would have gone
    assert.equal(await e.evaluate(call, 0, { disabledRules: ["exempted-guard"] }), undefined);
  });

  it("write rules drop the same way", async () => {
    const e = await engine();
    const call = write("-----BEGIN PRIVATE KEY-----");
    assert.match(String((await e.evaluate(call))?.reason ?? ""), /KEY WRITE/);
    assert.equal(await e.evaluate(call, 0, { disabledRules: ["no-key-write"] }), undefined);
  });

  it("the durable adapter passes the list through, per call", async () => {
    const dir = join(home, ".pi", "agent", "steering");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.ts"), CONFIG, "utf8");
    const steering = createDurableSteering({
      cwd: home,
      agentDir: join(home, ".pi", "agent"),
      notify: () => {},
    });
    const call: DurableToolCall = {
      id: "d1",
      name: "bash",
      arguments: { command: "rm -rf /home/someone/x" },
    };
    const at: DurableCallContext = { conversationId: "c", cwd: home };
    assert.match(String(((await steering.beforeTool(call, at)) as { reason?: string })?.reason ?? ""), /RM HOME/);
    assert.equal(await steering.beforeTool(call, { ...at, disabledRules: ["no-rm-rf-home"] }), undefined);
    assert.match(String(((await steering.beforeTool(call, at)) as { reason?: string })?.reason ?? ""), /RM HOME/);
  });
});
