// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Parity and behaviour of the durable adapter (`durable.ts`) — the one
 * mapping bb (through pc-agentd) and Pi Roam install on their
 * `beforeTool`/`afterTool` hooks.
 *
 * What this pins:
 *
 *   - the SAME event, driven through the pi CLI adapter and through the
 *     durable adapter, is the same decision with BYTE-IDENTICAL text;
 *   - a tool that is not called `bash` but runs a command (Roam's
 *     terminals) is judged by the bash rules;
 *   - every way the rules can be unknown (no working folder, a config
 *     that does not load, a host that throws) is a REFUSAL with a plain
 *     sentence, never a tool call that runs unguarded;
 *   - the working folder decides the layers, through the one shared
 *     function (`resolveRuleLayers`), for the durable path too.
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
  useScratchHome,
} from "./__test-helpers__.ts";
import { engineFailureReason, MUTATING_TOOLS } from "./core.ts";
import {
  createDurableSteering,
  DURABLE_TOOLS,
  type DurableCallContext,
  type DurableSteeringOptions,
  type DurableToolCall,
  describeDurableTool,
  NO_ENTRIES_NOTICE,
} from "./durable.ts";
import { ENGINE_ERROR_PREAMBLE } from "./helpers/block-reason-preamble.ts";
import type {
  SteeringEntry,
  SteeringNotifyLevel,
  SteeringToolCallEvent,
} from "./host.ts";
import register from "./index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type Handler = (event: unknown, ctx: unknown) => unknown;

interface MockPi {
  api: unknown;
  handlers: Partial<Record<string, Handler>>;
}

function makeMockPi(): MockPi {
  const handlers: MockPi["handlers"] = {};
  const api = {
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
    appendEntry() {},
    async exec() {
      return { stdout: "", stderr: "", code: 0, killed: false };
    },
  };
  return { api, handlers };
}

/** The rule set the laptop and the slice share: one bash row, one write row. */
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
  ],
};
`;

/** The same config, refusing to load (an exemption for a rule that is not there). */
const BROKEN_CONFIG = `export default {
  exemptions: [{ rule: "no-such-rule", when: { cwd: "/vault/" } }],
};
`;

function writeGlobalConfig(home: string, body: string = RULES_CONFIG): string {
  const dir = join(home, ".pi", "agent", "steering");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.ts"), body, "utf8");
  return join(home, ".pi", "agent");
}

interface Recorded {
  levels: SteeringNotifyLevel[];
  messages: string[];
}

function makeDurable(
  cwd: string | ((context: DurableCallContext) => string | Promise<string>),
  agentDir: string,
  extra: Partial<DurableSteeringOptions> = {},
): { steering: ReturnType<typeof createDurableSteering>; log: Recorded } {
  const log: Recorded = { levels: [], messages: [] };
  const steering = createDurableSteering({
    cwd,
    agentDir,
    notify: (level, message) => {
      log.levels.push(level);
      log.messages.push(message);
    },
    ...extra,
  });
  return { steering, log };
}

/** A durable call for a steering event, as a harness would hand it over. */
function callOf(event: SteeringToolCallEvent): DurableToolCall {
  return {
    ...(event.toolCallId !== undefined ? { id: event.toolCallId } : {}),
    name: event.toolName,
    arguments: event.input,
  };
}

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
    toolName: "read",
    input: { path: "/r/a" },
  },
];

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

describe("DURABLE_TOOLS: every runtime name in one table", () => {
  it("covers the coding tools and Roam's terminals", () => {
    for (const name of [
      "bash",
      "write",
      "edit",
      "read",
      "grep",
      "find",
      "ls",
    ]) {
      assert.ok(name in DURABLE_TOOLS, name + " is missing from the table");
    }
    // The subagents extension's Agent tool (step 5, 2026-12-22): it launches
    // an agent that reads and writes, so it is a listed row and never the
    // "unknown" arm — an unknown tool is PASSED while the engine is up.
    assert.ok("Agent" in DURABLE_TOOLS, "Agent is missing from the table");
    for (const name of [
      "pi__terminals__tools__open",
      "pi__terminals__tools__send",
      "pi__terminals__tools__close",
      "pi__terminals__tools__read",
      "pi__terminals__tools__capture",
      "pi__terminals__tools__list",
    ]) {
      assert.ok(name in DURABLE_TOOLS, name + " is missing from the table");
    }
  });

  it("bash-class tools are steered as bash, with the command read from the call", () => {
    for (const name of ["bash", "pi__terminals__tools__open"]) {
      const shape = describeDurableTool({
        name,
        arguments: { command: "cp a /tmp/x" },
      });
      assert.equal(shape.kind, "mutating");
      assert.equal(shape.event?.toolName, "bash");
      assert.deepEqual(shape.event?.input, { command: "cp a /tmp/x" });
    }
    const sent = describeDurableTool({
      name: "pi__terminals__tools__send",
      arguments: { keys: "cp a /tmp/x\r" },
    });
    assert.equal(sent.event?.toolName, "bash");
    assert.deepEqual(sent.event?.input, { command: "cp a /tmp/x\r" });
  });

  it("a name the table never saw is unknown, never guessed into a rule", () => {
    assert.deepEqual(describeDurableTool({ name: "some_new_tool" }), {
      kind: "unknown",
    });
    // Listed gaps: mutating in effect, no steering event in v1.
    assert.deepEqual(describeDurableTool({ name: "bb_command" }), {
      kind: "unknown",
    });
    assert.deepEqual(
      describeDurableTool({ name: "pi__terminals__tools__close" }),
      {
        kind: "mutating",
      },
    );
    // The subagents launcher: mutating, no event, and NEVER "unknown" — the
    // whole subagent run would otherwise be invisible to a down engine.
    assert.deepEqual(
      describeDurableTool({ name: "Agent", arguments: { prompt: "x" } }),
      { kind: "mutating" },
    );
  });

  it("mutating tools without an event are named, not hidden", () => {
    const mutatingWithoutEvent = Object.entries(DURABLE_TOOLS)
      .filter(([, row]) => row.kind === "mutating" && row.as === undefined)
      .map(([name]) => name);
    assert.deepEqual(mutatingWithoutEvent, [
      "Agent",
      "pi__terminals__tools__close",
    ]);
    // The engine's mutating set and this table agree on bash/write/edit.
    for (const name of MUTATING_TOOLS) {
      assert.equal(DURABLE_TOOLS[name]?.as, name, name + " maps to itself");
    }
  });
});

// ---------------------------------------------------------------------------
// Parity: CLI adapter vs durable adapter
// ---------------------------------------------------------------------------

describe("durable parity: pi CLI adapter vs the durable adapter", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-durable-", (t) => {
    tmpHome = t;
  });

  beforeEach(() => {
    writeGlobalConfig(tmpHome);
  });

  it("same event → same decision and byte-identical text", async () => {
    const mock = makeMockPi();
    register(mock.api as ExtensionAPI);
    await fireSessionStart(mock, tmpHome, "startup", undefined, true);
    const handler = mock.handlers.tool_call;
    assert.ok(handler);

    const agentDir = join(tmpHome, ".pi", "agent");
    const { steering } = makeDurable(tmpHome, agentDir);

    let blocked = 0;
    for (const event of EVENTS) {
      const cli = (await handler(
        event as unknown as ToolCallEvent,
        makeCtx(tmpHome),
      )) as { block?: boolean; reason?: string } | undefined;
      const durable = await steering.beforeTool(callOf(event), {
        conversationId: "conv-1",
        cwd: tmpHome,
      });

      if (cli === undefined) {
        assert.equal(durable, undefined, "durable blocked " + event.toolCallId);
        continue;
      }
      assert.equal(cli.block, true);
      assert.ok(durable, "durable allowed " + event.toolCallId);
      assert.equal(durable.block, cli.reason);
      assert.match(durable.block, /^This tool call was not executed;/);
      blocked += 1;
    }
    assert.equal(blocked, 2, "two of five events are refused");
  });

  it("the terminal tools get the bash rules' words", async () => {
    const agentDir = join(tmpHome, ".pi", "agent");
    const { steering } = makeDurable(tmpHome, agentDir);
    const context = { conversationId: "conv-1", cwd: tmpHome };

    const direct = await steering.beforeTool(
      { name: "bash", arguments: { command: "cp a /tmp/x" } },
      context,
    );
    const opened = await steering.beforeTool(
      {
        name: "pi__terminals__tools__open",
        arguments: { name: "t1", command: "cp a /tmp/x" },
      },
      context,
    );
    const sent = await steering.beforeTool(
      {
        name: "pi__terminals__tools__send",
        arguments: { text: "cp a /tmp/x" },
      },
      context,
    );
    assert.ok(direct && opened && sent);
    assert.equal(opened.block, direct.block);
    assert.equal(sent.block, direct.block);
    assert.match(direct.block, /Do not put scratch in \/tmp\./);

    // Reads and a close are not commands: nothing to walk, nothing refused.
    for (const name of [
      "pi__terminals__tools__read",
      "pi__terminals__tools__capture",
      "pi__terminals__tools__list",
    ]) {
      assert.equal(
        await steering.beforeTool({ name }, context),
        undefined,
        name,
      );
    }
  });

  it("the Agent tool passes while the engine is up, logged once as uncovered", async () => {
    const agentDir = join(tmpHome, ".pi", "agent");
    const { steering, log } = makeDurable(tmpHome, agentDir);
    const context = { conversationId: "conv-1", cwd: tmpHome };
    for (let call = 0; call < 2; call += 1) {
      assert.equal(
        await steering.beforeTool(
          { name: "Agent", arguments: { prompt: "fix the thing" } },
          context,
        ),
        undefined,
      );
    }
    const said = log.messages.filter((m) => m.includes("Agent"));
    assert.equal(said.length, 1, "one line per uncovered tool, not a drip");
  });

  it("an unknown tool is logged once, not blocked, while the engine is up", async () => {
    const agentDir = join(tmpHome, ".pi", "agent");
    const { steering, log } = makeDurable(tmpHome, agentDir);
    const context = { conversationId: "conv-1", cwd: tmpHome };
    assert.equal(
      await steering.beforeTool({ name: "bb_command" }, context),
      undefined,
    );
    assert.equal(
      await steering.beforeTool({ name: "bb_command" }, context),
      undefined,
    );
    const said = log.messages.filter((m) => m.includes("bb_command"));
    assert.equal(said.length, 1, "one line per uncovered tool, not a drip");
  });
});

// ---------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------

describe("durable adapter fails closed", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-durable-fail-", (t) => {
    tmpHome = t;
  });

  it("a config that does not load refuses changes, in the engine's words", async () => {
    const agentDir = writeGlobalConfig(tmpHome, BROKEN_CONFIG);
    const { steering, log } = makeDurable(tmpHome, agentDir);
    const context = { conversationId: "conv-1", cwd: tmpHome };

    const refused = await steering.beforeTool(
      { name: "bash", arguments: { command: "ls" } },
      context,
    );
    assert.ok(refused);
    assert.match(refused.block, /^This tool call was not executed;/);
    const loadFailure = log.messages.find((m) => m.includes("exemption"));
    assert.ok(loadFailure, "the load failure was told to the host");
    assert.equal(refused.block, engineFailureReason(loadFailure));

    // An unknown tool is not known to be harmless: refused while the
    // rules are down.
    const unknown = await steering.beforeTool({ name: "bb_command" }, context);
    assert.ok(unknown);

    // And so is the subagents launcher: it starts an agent that writes, so
    // a down engine must not let the run begin at all.
    const agent = await steering.beforeTool(
      { name: "Agent", arguments: { prompt: "fix the thing" } },
      context,
    );
    assert.ok(agent);
    assert.match(agent.block, /REFUSED rather than run unguarded/);

    // A read stays usable: it is how the fix is found.
    assert.equal(
      await steering.beforeTool({ name: "read", arguments: {} }, context),
      undefined,
    );
  });

  it("no working folder → refusal, never a guess", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering } = makeDurable(() => {
      throw new Error("no folder known for this conversation");
    }, agentDir);
    const refused = await steering.beforeTool({
      name: "bash",
      arguments: { command: "ls" },
    });
    assert.ok(refused);
    assert.ok(refused.block.startsWith(ENGINE_ERROR_PREAMBLE));
    assert.match(refused.block, /no folder known for this conversation/);
    assert.match(refused.block, /REFUSED/);
    // The same absence must not block a read.
    assert.equal(await steering.beforeTool({ name: "read" }), undefined);
  });

  it("a host that throws while resolving the folder is a refusal", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering } = makeDurable(async () => {
      throw new Error("snapshot failed");
    }, agentDir);
    const refused = await steering.beforeTool(
      { name: "write", arguments: { path: "/r/a", content: "x" } },
      { conversationId: "c2" },
    );
    assert.ok(refused);
    assert.match(refused.block, /snapshot failed/);
  });

  it("an engine that will not build is a refusal with its reason", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering } = makeDurable(tmpHome, agentDir, {
      build: async () => {
        throw new Error("engine exploded");
      },
    });
    const refused = await steering.beforeTool(
      { name: "bash", arguments: { command: "ls" } },
      { cwd: tmpHome },
    );
    assert.ok(refused);
    assert.match(refused.block, /engine exploded/);
    assert.equal(
      await steering.beforeTool({ name: "grep" }, { cwd: tmpHome }),
      undefined,
    );
  });

  it("a block without a reason is still a block, never a pass", async () => {
    // The engine never produces a reasonless block; a harness that
    // reads {block: ""} as "allowed" must not be the way a rule stops
    // working. The adapter substitutes a sentence that says so.
    const agentDir = writeGlobalConfig(tmpHome);
    const reasonless = {
      evaluator: { evaluate: async () => ({ block: true }) },
      dispatcher: { dispatch: async () => {} },
    };
    const { steering } = makeDurable(tmpHome, agentDir, {
      build: (async () => reasonless) as unknown as NonNullable<
        DurableSteeringOptions["build"]
      >,
    });
    const verdict = await steering.beforeTool(
      { name: "bash", arguments: { command: "cp a /tmp/x" } },
      { cwd: tmpHome },
    );
    assert.ok(verdict);
    assert.match(verdict.block, /\[steering:missing-reason\]/);
    assert.match(verdict.block, /^This tool call was not executed;/);
  });

  it("a mutating tool with no event is uncovered, not refused, while the engine is up", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering } = makeDurable(tmpHome, agentDir);
    assert.equal(
      await steering.beforeTool(
        { name: "pi__terminals__tools__close", arguments: {} },
        { cwd: tmpHome },
      ),
      undefined,
    );
  });
});

// ---------------------------------------------------------------------------
// The folder decides the layers
// ---------------------------------------------------------------------------

describe("durable adapter: the working folder decides the rules", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-durable-cwd-", (t) => {
    tmpHome = t;
  });

  it("project layer trust: a repo rule fires in its folder and nowhere else", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const repo = join(tmpHome, "repo");
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "steering.ts"),
      `export default {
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
};`,
      "utf8",
    );
    const { steering } = makeDurable(tmpHome, agentDir, {
      projectLayer: "trust",
    });
    const event = { name: "bash", arguments: { command: "echo project-rule" } };

    const inside = await steering.beforeTool(event, {
      conversationId: "conv-1",
      cwd: repo,
    });
    assert.ok(inside, "the repo's own rule applies in the repo");
    assert.match(inside.block, /project rule fired/);

    const outside = await steering.beforeTool(event, {
      conversationId: "conv-2",
      cwd: tmpHome,
    });
    assert.equal(outside, undefined, "and not in another folder");
  });

  it("slice v1 (projectLayer off): the repo layer never loads, the root rule still does", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const repo = join(tmpHome, "repo2");
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "steering.ts"),
      `export default {
  plugins: [{ name: "cp-facts", cliDescriptors: { cp: {} } }],
  rules: [
    { name: "no-tmp-cp", tool: "bash", command: "cp", requires: "/tmp", reason: "SHADOWED" },
  ],
};`,
      "utf8",
    );
    const { steering } = makeDurable(tmpHome, agentDir, {
      projectLayer: "off",
    });
    const refused = await steering.beforeTool(
      { name: "bash", arguments: { command: "cp a /tmp/x" } },
      { conversationId: "conv-1", cwd: repo },
    );
    assert.ok(refused);
    assert.match(refused.block, /Do not put scratch in \/tmp\./);
    assert.doesNotMatch(refused.block, /SHADOWED/);
  });

  it("a conversation that changes folder gets the new folder's rules", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const repo = join(tmpHome, "repo3");
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "steering.ts"),
      `export default {
  plugins: [{ name: "echo-facts", cliDescriptors: { echo: {} } }],
  rules: [
    { name: "no-project-echo", tool: "bash", command: "echo", requires: "project-rule", reason: "project rule fired" },
  ],
};`,
      "utf8",
    );
    const { steering } = makeDurable(tmpHome, agentDir, {
      projectLayer: "trust",
    });
    const event = { name: "bash", arguments: { command: "echo project-rule" } };
    const elsewhere = await steering.beforeTool(event, {
      conversationId: "conv-1",
      cwd: tmpHome,
    });
    assert.equal(elsewhere, undefined);
    const moved = await steering.beforeTool(event, {
      conversationId: "conv-1",
      cwd: repo,
    });
    assert.ok(moved, "the same conversation, a new folder, the new rules");
    assert.match(moved.block, /project rule fired/);
  });
});

// ---------------------------------------------------------------------------
// What a host without a memory does not have
// ---------------------------------------------------------------------------

describe("durable adapter: the state-free boundary is said, not implied", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-durable-entries-", (t) => {
    tmpHome = t;
  });

  it("a host with no session log is told once what is inert", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering, log } = makeDurable(tmpHome, agentDir);
    const context = { conversationId: "conv-1", cwd: tmpHome };
    await steering.beforeTool(
      { name: "bash", arguments: { command: "ls" } },
      context,
    );
    await steering.beforeTool(
      { name: "bash", arguments: { command: "ls" } },
      context,
    );
    assert.deepEqual(
      log.messages.filter((m) => m === NO_ENTRIES_NOTICE),
      [NO_ENTRIES_NOTICE],
    );
  });

  it("a host that brings entries gets no notice", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering, log } = makeDurable(tmpHome, agentDir, {
      entries: { list: () => [] },
    });
    await steering.beforeTool(
      { name: "bash", arguments: { command: "ls" } },
      { conversationId: "conv-1", cwd: tmpHome },
    );
    assert.equal(
      log.messages.includes(NO_ENTRIES_NOTICE),
      false,
      "a host with entries is not told it has none",
    );
  });

  it("afterTool never changes the result it is given", async () => {
    const agentDir = writeGlobalConfig(tmpHome);
    const { steering } = makeDurable(tmpHome, agentDir);
    const result = { output: "hello", isError: false };
    await steering.afterTool(
      { id: "1", name: "bash", arguments: { command: "ls" } },
      result,
      { conversationId: "conv-1", cwd: tmpHome },
    );
    assert.deepEqual(result, { output: "hello", isError: false });
  });
});

// ---------------------------------------------------------------------------
// What the rules remember, when the host keeps it
// ---------------------------------------------------------------------------

describe("durable adapter: each conversation has its own memory", () => {
  let tmpHome: string;
  useScratchHome("pi-steering-durable-memory-", (t) => {
    tmpHome = t;
  });

  /** After a cut read of a file, it may not be written; the predicate also reads the file. */
  const MEMORY_CONFIG = `export default {
  plugins: [{
    name: "cut-reads",
    observers: [{
      name: "cut-read",
      watch: { toolName: "read" },
      onResult: (event, ctx) => {
        if (JSON.stringify(event.output).includes("[info] Showing lines"))
          ctx.appendEntry("cut-read", { path: event.input.path });
      },
    }],
    predicates: {
      sawCut: async (_args, ctx) =>
        ctx.findEntries("cut-read").some(({ data }) => data.path === ctx.input.path) &&
        (await ctx.readFile(ctx.input.path)) === "there",
    },
  }],
  rules: [{
    name: "no-write-after-cut-read",
    tool: "write",
    field: "path",
    pattern: "f",
    when: { sawCut: true },
    reason: "Only part of it was read.",
  }],
};
`;

  const read = { id: "1", name: "read", arguments: { path: "/f" } };
  const write = {
    id: "2",
    name: "write",
    arguments: { path: "/f", content: "x" },
  };
  const line = {
    severity: "info",
    message: "Showing lines 1-1 of 9.",
    code: "cut",
  };
  const cut = { output: [{ type: "text", text: "a" }], diagnostics: [line] };

  /** A chat of the folder: both share the folder's one engine, not its memory. */
  function chat() {
    const kept: SteeringEntry[] = [];
    const context: DurableCallContext = {
      cwd: tmpHome,
      entries: {
        list: () => kept,
        append: (customType, data) => {
          kept.push({ type: "custom", customType, data, timestamp: 1 });
        },
      },
    };
    return { kept, context };
  }

  it("a cut read is remembered in its own chat, across a new adapter", async () => {
    const agentDir = writeGlobalConfig(tmpHome, MEMORY_CONFIG);
    const readFile = async () => "there";
    const { steering, log } = makeDurable(tmpHome, agentDir, { readFile });
    const [one, two] = [chat(), chat()];

    await Promise.all([
      steering.afterTool(read, cut, one.context),
      steering.afterTool(read, { output: cut.output }, two.context),
    ]);
    assert.equal(one.kept.length, 1);
    assert.equal(two.kept.length, 0);

    const refused = await steering.beforeTool(write, one.context);
    assert.match(refused?.block ?? "", /Only part of it was read/);
    assert.equal(await steering.beforeTool(write, two.context), undefined);
    assert.equal(log.messages.includes(NO_ENTRIES_NOTICE), false);

    const restarted = makeDurable(tmpHome, agentDir, { readFile }).steering;
    assert.ok(await restarted.beforeTool(write, one.context));
  });

  it("the file is read where the call runs", async () => {
    const agentDir = writeGlobalConfig(tmpHome, MEMORY_CONFIG);
    const asked: string[] = [];
    const { steering } = makeDurable(tmpHome, agentDir, {
      readFile: async (path) => {
        asked.push(path);
        throw new Error("no such file there");
      },
    });
    const { context } = chat();
    await steering.afterTool(read, cut, context);
    assert.equal(await steering.beforeTool(write, context), undefined);
    assert.deepEqual(asked, ["/f"]);
  });

  it("a call that never ran or was cut off is no result", async () => {
    const agentDir = writeGlobalConfig(tmpHome, MEMORY_CONFIG);
    const { steering } = makeDurable(tmpHome, agentDir);
    const { context, kept } = chat();
    for (const code of ["blocked", "interrupted", "aborted", "restart_limit"]) {
      await steering.afterTool(
        read,
        { ...cut, diagnostics: [line, { ...line, code }] },
        context,
      );
    }
    assert.equal(kept.length, 0);
  });

  it("says whose results the rules look at", async () => {
    const memory = writeGlobalConfig(tmpHome, MEMORY_CONFIG);
    const { steering } = makeDurable(tmpHome, memory);
    assert.deepEqual(await steering.watched(), ["read"]);
    const plain = writeGlobalConfig(join(tmpHome, "plain"));
    assert.deepEqual(await makeDurable(tmpHome, plain).steering.watched(), []);
  });
});
