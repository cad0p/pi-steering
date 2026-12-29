// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Parity test: the CLI adapter (`index.ts`) and the host-free core
 * (`core.ts`) driven by a host with the same event, config and
 * session entries return the SAME decision and the BYTE-IDENTICAL
 * reason text. This is the seed of the cross-runtime contract: the
 * pc-agentd durable extension and the Pi Roam plugin use the same
 * core, so a rule that refuses in the CLI refuses there with the
 * same words.
 *
 * Also covers the shared folder logic (`resolveRuleLayers`): the one
 * function the CLI, bb and Roam use to decide how `cwd` changes the
 * rules, including slice v1's project layer off.
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import type {
  ExtensionAPI,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import {
  fireSessionStart,
  makeCtx,
  makeNotifyRecorder,
  useScratchHome,
} from "./__test-helpers__.ts";
import { createSteeringEngine } from "./core.ts";
import type {
  SteeringHost,
  SteeringNotifyLevel,
  SteeringToolCallEvent,
} from "./host.ts";
import register from "./index.ts";
import { resolveRuleLayers } from "./loader.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface MockPi {
  api: unknown;
  handlers: Partial<Record<string, Handler>>;
  entries: Array<{ kind: string; data: unknown }>;
  execCalls: Array<{ cmd: string; args: string[] }>;
}

function makeMockPi(): MockPi {
  const handlers: MockPi["handlers"] = {};
  const entries: MockPi["entries"] = [];
  const execCalls: MockPi["execCalls"] = [];
  const api = {
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
    appendEntry(kind: string, data: unknown) {
      entries.push({ kind, data });
    },
    async exec(cmd: string, args: string[]) {
      execCalls.push({ cmd, args: [...args] });
      return { stdout: "", stderr: "", code: 0, killed: false };
    },
  };
  return { api, handlers, entries, execCalls };
}

const RULES_CONFIG = `export default {
  defaultNoOverride: false,
  plugins: [{ name: "cp-facts", cliDescriptors: { cp: {} } }],
  rules: [
    {
      name: "no-tmp-cp",
      tool: "bash",
      command: "cp",
      requires: "/tmp",
      reason: "Do not put scratch in /tmp.",
    },
    {
      name: "no-private-key-write",
      tool: "write",
      field: "content",
      pattern: "PRIVATE KEY",
      reason: "No private keys in written files.",
    },
    {
      name: "no-private-key-edit",
      tool: "edit",
      field: "content",
      pattern: "PRIVATE KEY",
      reason: "No private keys in edits.",
    },
  ],
};
`;

const EVENTS: SteeringToolCallEvent[] = [
  {
    type: "tool_call",
    toolCallId: "1",
    toolName: "bash",
    input: { command: "cp a /tmp/x" },
  },
  {
    type: "tool_call",
    toolCallId: "2",
    toolName: "bash",
    input: { command: "echo cp a /tmp/x" },
  },
  {
    type: "tool_call",
    toolCallId: "3",
    toolName: "write",
    input: { path: "/r/a", content: "-----BEGIN PRIVATE KEY-----" },
  },
  {
    type: "tool_call",
    toolCallId: "4",
    toolName: "write",
    input: { path: "/r/a", content: "hello" },
  },
  {
    type: "tool_call",
    toolCallId: "5",
    toolName: "edit",
    input: {
      path: "/r/a",
      edits: [{ oldText: "a", newText: "-----BEGIN PRIVATE KEY-----" }],
    },
  },
  {
    type: "tool_call",
    toolCallId: "6",
    toolName: "read",
    input: { path: "/r/a" },
  },
  {
    type: "tool_call",
    toolCallId: "7",
    toolName: "unknown_tool",
    input: { anything: 1 },
  },
];

function writeGlobalConfig(home: string, body: string = RULES_CONFIG): void {
  const dir = join(home, ".pi", "agent", "steering");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.ts"), body, "utf8");
}

function makeHost(
  cwd: string,
  options: {
    isTrusted?: boolean;
    notified?: Array<{ level: SteeringNotifyLevel; message: string }>;
    entries?: SteeringHost["entries"];
  } = {},
): SteeringHost {
  return {
    cwd,
    entries: options.entries ?? {
      list: () => [],
      append: () => {},
    },
    isTrusted: options.isTrusted ?? true,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    notify: (level, message) => {
      options.notified?.push({ level, message });
    },
  };
}

async function cliCall(
  mock: MockPi,
  event: SteeringToolCallEvent,
  cwd: string,
): Promise<unknown> {
  const handler = mock.handlers.tool_call;
  assert.ok(handler, "tool_call handler not registered");
  return handler(event as unknown as ToolCallEvent, makeCtx(cwd));
}

describe("core parity: CLI adapter vs host-free core", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-parity-", (t) => {
    tmpHome = t;
  });

  beforeEach(() => {
    writeGlobalConfig(tmpHome);
  });

  it("same event → same decision and byte-identical reason text", async () => {
    const mock = makeMockPi();
    register(mock.api as ExtensionAPI);
    await fireSessionStart(mock, tmpHome, "startup", undefined, true);

    const notified: Array<{ level: SteeringNotifyLevel; message: string }> = [];
    const engine = await createSteeringEngine(makeHost(tmpHome, { notified }));
    assert.equal(engine.loadError, null);
    assert.deepEqual(notified, []);

    const decisions: Array<{ label: string; cli: unknown; core: unknown }> = [];
    for (const event of EVENTS) {
      const cli = await cliCall(mock, event, tmpHome);
      const core = await engine.evaluate(event, 0);
      assert.deepEqual(core, cli, `decision drifted for ${event.toolCallId}`);
      decisions.push({ label: String(event.toolCallId), cli, core });
    }

    const blocked = decisions.filter(
      (d) => (d.cli as { block?: boolean } | undefined)?.block === true,
    );
    assert.equal(blocked.length, 3, "expected 3 blocked events, 4 allowed");
    for (const d of blocked) {
      const reason = (d.cli as { reason?: string }).reason ?? "";
      assert.match(
        reason,
        /^This tool call was not executed; blocked by a steering rule:/,
      );
      assert.match(reason, /\[steering:no-/);
      assert.equal((d.core as { reason?: string }).reason, reason);
    }
  });

  it("load failure → same refusal text and same allow for read-only tools", async () => {
    writeGlobalConfig(
      tmpHome,
      `export default {
        exemptions: [{ rule: "no-such-rule", when: { cwd: "/vault/" } }],
      };`,
    );
    const notifications = makeNotifyRecorder();
    const mock = makeMockPi();
    register(mock.api as ExtensionAPI);
    await fireSessionStart(mock, tmpHome, "startup", notifications, true);
    assert.equal(notifications.types[0], "error");

    const notified: Array<{ level: SteeringNotifyLevel; message: string }> = [];
    const engine = await createSteeringEngine(makeHost(tmpHome, { notified }));
    assert.ok(engine.loadError !== null);
    assert.equal(notified[0]?.level, "error");
    assert.equal(notified[0]?.message, engine.loadError);

    const bash = EVENTS[0];
    assert.ok(bash);
    const cliBlocked = (await cliCall(mock, bash, tmpHome)) as {
      block?: boolean;
      reason?: string;
    };
    const coreBlocked = (await engine.evaluate(bash, 0)) as {
      block?: boolean;
      reason?: string;
    };
    assert.equal(cliBlocked.block, true);
    assert.equal(coreBlocked.block, true);
    assert.equal(coreBlocked.reason, cliBlocked.reason);
    assert.match(cliBlocked.reason ?? "", /exemption for rule/);

    const read = EVENTS[5];
    assert.ok(read);
    assert.equal(await cliCall(mock, read, tmpHome), undefined);
    assert.equal(await engine.evaluate(read, 0), undefined);
  });

  it("project layer trust gate is the same decision on both paths", async () => {
    const projectConfig = `export default {
      plugins: [{ name: "echo-facts", cliDescriptors: { echo: {} } }],
      rules: [
        {
          name: "no-project-echo",
          tool: "bash",
          command: "echo",
          requires: "project-rule",
          reason: "project rule fired",
        },
      ],
    };`;
    writeFileSync(join(tmpHome, ".pi", "steering.ts"), projectConfig, "utf8");
    const event: SteeringToolCallEvent = {
      type: "tool_call",
      toolCallId: "p1",
      toolName: "bash",
      input: { command: "echo project-rule" },
    };

    for (const isTrusted of [true, false]) {
      const mock = makeMockPi();
      register(mock.api as ExtensionAPI);
      await fireSessionStart(mock, tmpHome, "startup", undefined, isTrusted);
      const engine = await createSteeringEngine(
        makeHost(tmpHome, { isTrusted }),
      );
      const cli = await cliCall(mock, event, tmpHome);
      const core = await engine.evaluate(event, 0);
      assert.deepEqual(core, cli);
      if (isTrusted) {
        const result = core as { block?: boolean; reason?: string };
        assert.equal(result.block, true);
        assert.match(result.reason ?? "", /project rule fired/);
      } else {
        assert.equal(core, undefined);
      }
    }
  });

  it("slice v1 mode: projectLayer off ignores the repo layer; root rule still fires", async () => {
    writeFileSync(
      join(tmpHome, ".pi", "steering.ts"),
      `export default {
        plugins: [{ name: "cp-facts", cliDescriptors: { cp: {} } }],
        rules: [
          { name: "no-tmp-cp", tool: "bash", command: "cp", requires: "/tmp", reason: "SHADOWED" },
        ],
      };`,
      "utf8",
    );
    const event: SteeringToolCallEvent = {
      type: "tool_call",
      toolCallId: "s1",
      toolName: "bash",
      input: { command: "cp a /tmp/x" },
    };
    const engine = await createSteeringEngine(
      makeHost(tmpHome, { isTrusted: true }),
      { projectLayer: "off" },
    );
    const result = (await engine.evaluate(event, 0)) as {
      block?: boolean;
      reason?: string;
    };
    assert.equal(result.block, true);
    assert.match(result.reason ?? "", /Do not put scratch in \/tmp\./);
    assert.doesNotMatch(result.reason ?? "", /SHADOWED/);
  });
});

describe("resolveRuleLayers: the shared folder logic", () => {
  it("defaults: trusted project, global layer from the agent dir", () => {
    const plan = resolveRuleLayers({ cwd: "/work/repo", isTrusted: true });
    assert.equal(plan.mode, "trust");
    assert.equal(plan.projectDir, join("/work/repo", ".pi", "steering"));
    assert.equal(plan.projectLayerEnabled, true);
    assert.equal(plan.projectLayerOff, false);
  });

  it("untrusted project: layer is skipped by the loader, not off", () => {
    const plan = resolveRuleLayers({
      cwd: "/work/repo",
      isTrusted: false,
    });
    assert.equal(plan.projectLayerEnabled, false);
    assert.equal(plan.projectLayerOff, false);
  });

  it("slice v1: projectLayer off disables the layer without probing it", () => {
    const plan = resolveRuleLayers(
      { cwd: "/work/repo", isTrusted: true },
      { projectLayer: "off", agentDir: "/opt/pc-steering/root" },
    );
    assert.equal(plan.mode, "off");
    assert.equal(plan.projectLayerEnabled, false);
    assert.equal(plan.projectLayerOff, true);
    assert.equal(plan.globalDir, "/opt/pc-steering/root");
  });
});
