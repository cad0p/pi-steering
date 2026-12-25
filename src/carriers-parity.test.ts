// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * ONE TABLE OF CALLS, THREE CARRIERS, ONE VERDICT.
 *
 * The pi CLI loads src/index.ts on pi's tool_call event; bb loads
 * adapters/pc-agentd/steering.mjs on pi-durable's beforeTool; Pi Roam loads
 * adapters/roam/worker.ts on the same hook. Each of those is a FILE shipped to a
 * slice, and until this suite not one line of them was executed by a test: the
 * engine's parity tests drive src/durable.ts directly, so a carrier could have
 * passed the wrong argument, dropped a tool row or thrown before the engine and
 * every suite would still have been green.
 *
 * The sandbox below is the release tree (/opt/pc-steering) in miniature:
 *
 *   <root>/steering/index.ts          the root rule layer
 *   <root>/engine/dist/durable.js     the pinned engine build
 *   <root>/adapters/pc-agentd/...     bb's half, exactly as shipped
 *   <root>/worker.ts, plugin.ts       Roam's half, layout A as Roam requires
 *   <root>/node_modules/@earendil-... stand-ins for pi-durable and p4, whose
 *                                     only job is to hand back what the real
 *                                     ones hand back (a hook, a section, the
 *                                     conversation id)
 *
 * What this pins (main, 2026-12-23):
 *
 *   1. the same call and the same target give the same verdict AND the same
 *      reason text in the CLI, bb and Pi Roam, including a subagent's call and
 *      a call made from inside a codemode script;
 *   2. FAIL CLOSED: rules that do not load, a missing engine, or a host that
 *      throws are a REFUSAL with a plain sentence, never an unguarded call;
 *   3. THE TARGET IS NOT THE MODEL'S WORD: it comes from the host's routing, an
 *      argument the model writes is ignored, and an unknown or missing answer
 *      is the LAPTOP (the strictest set);
 *   4. a call to a machine whose rules this host does not carry is refused
 *      rather than judged by the other machine's rules.
 *
 * NOT RUN as of 2026-12-23 12:00Z: the owner's day-mode rail refuses the suite
 * runner on his laptop ("day mode: no tests - night mode runs them"), and its
 * own steering-repo exemption does not cover this engine repo. The file is
 * committed unproven, marked so in the PR, and the night run proves it.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDurableSteering } from "./durable.ts";
import register from "./index.ts";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------
// The sandbox: the release tree, in a temp dir
// ---------------------------------------------------------------------------

const lines = (...rows: readonly string[]): string => rows.join("\n") + "\n";

/** The root rule layer a slice carries: two machines, every rule marked. */
const RULES_OK = lines(
  "export default {",
  "  rules: [",
  '    { name: "fixture-no-force-push", tool: "bash", command: "git", requires: /--force/, where: "both", reason: "fixture: no force-push, on either machine" },',
  '    { name: "fixture-no-sudo", tool: "bash", command: "sudo", where: "slice", reason: "fixture: nobody runs sudo inside a slice" },',
  '    { name: "fixture-no-secret-read", tool: "bash", command: "cat", requires: /npmrc/, where: "both", reason: "fixture: a secret file is not read into a transcript" },',
  '    { name: "fixture-no-rm-rf", tool: "bash", command: "rm", requires: /rf/, where: "both", reason: "fixture: no recursive force delete" },',
  '    { name: "fixture-laptop-scratch", tool: "bash", command: "cp", requires: /tmp/, where: "laptop", reason: "fixture: on the laptop /tmp is RAM" },',
  '    { name: "fixture-no-write-steering", tool: "write", field: "path", pattern: /steering/, where: "both", reason: "fixture: the rules are not the agent to edit" },',
  '    { name: "fixture-no-edit-steering", tool: "edit", field: "path", pattern: /steering/, where: "both", reason: "fixture: the rules are not the agent to edit" },',
  "  ],",
  "};",
);

/** A rule layer that throws on import: the case that must never read as a pass. */
const RULES_THROW = lines(
  'throw new Error("fixture: this rule layer does not load");',
);

interface SandboxOptions {
  readonly rules?: string;
  /** "missing" leaves out <root>/engine/dist/durable.js - the broken install. */
  readonly engine?: "source" | "missing";
}

interface Sandbox {
  readonly root: string;
  readonly rulesDir: string;
  readonly cwd: string;
}

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
}

function copyInto(from: string, to: string): void {
  write(to, readFileSync(from, "utf8"));
}

/** Build the release tree in a temp dir and point both durable halves at it. */
function makeSandbox(options: SandboxOptions = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "pc-steering-carriers-"));
  const rulesDir = join(root, "steering");
  write(join(rulesDir, "index.ts"), options.rules ?? RULES_OK);

  if (options.engine !== "missing") {
    // The pinned engine build, from THIS checkout's source: the suite judges
    // the code under test, never a stale dist/.
    write(
      join(root, "engine", "dist", "durable.js"),
      'export * from "' +
        pathToFileURL(join(REPO, "src", "durable.ts")).href +
        '";\n',
    );
  }

  copyInto(
    join(REPO, "adapters", "pc-agentd", "steering.mjs"),
    join(root, "adapters", "pc-agentd", "steering.mjs"),
  );
  copyInto(
    join(REPO, "adapters", "roam", "worker.ts"),
    join(root, "worker.ts"),
  );
  copyInto(
    join(REPO, "adapters", "roam", "plugin.ts"),
    join(root, "plugin.ts"),
  );
  copyInto(
    join(REPO, "adapters", "roam", "plugin.json"),
    join(root, "plugin.json"),
  );

  // pi-durable: the three names the pc-agentd half imports.
  write(
    join(root, "node_modules", "@earendil-works", "pi-durable", "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-durable",
      version: "0.0.0-sandbox",
      type: "module",
      exports: "./index.js",
    }),
  );
  write(
    join(root, "node_modules", "@earendil-works", "pi-durable", "index.js"),
    lines(
      'export const AgentDoc = { doc: "agent" };',
      'export const GenerationTask = { task: "generation" };',
      'export const ToolTask = { task: "tool" };',
      "export const hook = (task, handlers) => ({ task, ...handlers });",
    ),
  );

  // p4 + chord: what a facet is handed. defineFacet returns the body so the
  // suite can run it; contribute records what it contributed; pluginFile names
  // this plugin's own folder, which is how the release root is found.
  const p4 = join(root, "node_modules", "@earendil-works", "p4");
  write(
    join(p4, "package.json"),
    JSON.stringify({
      name: "@earendil-works/p4",
      version: "0.0.0-sandbox",
      type: "module",
      exports: {
        ".": "./index.js",
        "./v1": "./v1.js",
        "./v1/worker": "./v1-worker.js",
        "./v1/worker/harness": "./v1-worker-harness.js",
      },
    }),
  );
  write(
    join(p4, "index.js"),
    'export const plugin = (prefix) => ({ id: (short) => prefix + "." + short });\n',
  );
  write(
    join(p4, "v1.js"),
    lines(
      "export const defineFacet = (body) => body;",
      "export const contribute = (host, id, body) => {",
      "  body({ contribute: (what, value) => host.contributed.push({ id, what, value }) });",
      "};",
    ),
  );
  write(
    join(p4, "v1-worker.js"),
    lines(
      "export const defineExtension = (extension) => extension;",
      "export const hook = (task, handlers) => ({ task, ...handlers });",
      "export const section = (key, render) => ({ key, render });",
      'export const ToolTask = { task: "tool" };',
    ),
  );
  write(
    join(p4, "v1-worker-harness.js"),
    'export const HarnessPlugins = { plugins: "harness" };\n',
  );

  const chord = join(root, "node_modules", "@earendil-works", "chord");
  write(
    join(chord, "package.json"),
    JSON.stringify({
      name: "@earendil-works/chord",
      version: "0.0.0-sandbox",
      type: "module",
      exports: { "./plugins": "./plugins.js" },
    }),
  );
  write(
    join(chord, "plugins.js"),
    "export const pluginFile = (name) => " +
      JSON.stringify(root + "/") +
      " + name;\n",
  );

  const cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
  return { root, rulesDir, cwd };
}

/** The environment a release sets, restored after the sandbox is built. */
function useEnv(vars: Record<string, string | undefined>): () => void {
  const prior = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    prior.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
// ---------------------------------------------------------------------------
// The three carriers, behind one shape
// ---------------------------------------------------------------------------

/** One call, as each runtime names it. */
interface Call {
  readonly id: string;
  readonly about: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  /** "direct" - the model called it; "nested" - a codemode script did. */
  readonly frame?: "direct" | "nested" | "subagent";
}

/** What a carrier answers: the refusal text, or null for "let it run". */
type Verdict = string | null;
type Judge = (call: Call) => Promise<Verdict>;

/** The pi CLI: one extension instance, one session_start, then tool_call. */
async function cliCarrier(options: {
  cwd: string;
  agentDir: string;
}): Promise<Judge> {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const restore = useEnv({
    PI_CODING_AGENT_DIR: options.agentDir,
    PC_STEERING_TARGET: "slice",
  });
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    appendEntry: () => undefined,
  };
  try {
    register(pi as never);
    const ctx = {
      cwd: options.cwd,
      ui: { notify: () => undefined },
      sessionManager: { getEntries: () => [] },
      isProjectTrusted: () => false,
    };
    await handlers.get("session_start")?.({ type: "session_start" }, ctx);
    return async (call) => {
      const answer = (await handlers.get("tool_call")?.(
        {
          type: "tool_call",
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments,
        },
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;
      return answer?.block === true ? (answer.reason ?? "") : null;
    };
  } finally {
    restore();
  }
}

/** What pc-agentd hands a durable half: a log, and a conversation's env kind. */
interface DurableHost {
  readonly name: string;
  readonly log: (line: string) => void;
  readonly notice: (line: string, level?: string) => void;
  readonly home: string;
  readonly dataDir: string;
  readonly on: boolean;
  /** pc-agentd's routing answer, in its own shape: `envOf(read, conversationId, context)`. */
  readonly envOf?: (
    read: unknown,
    conversationId: unknown,
    context: unknown,
  ) => string | undefined;
}

function makeDurableHost(envKind?: string): {
  host: DurableHost;
  lines: string[];
} {
  const lines: string[] = [];
  return {
    lines,
    host: {
      name: "steering",
      log: (line) => lines.push(line),
      notice: (line) => lines.push(line),
      home: "/home/pc",
      dataDir: "/var/lib/pc",
      on: true,
      ...(envKind === undefined ? {} : { envOf: () => envKind }),
    },
  };
}

/** bb: the pc-agentd extension, driven through pi-durable's beforeTool. */
async function agentdCarrier(
  sandbox: Sandbox,
  host: DurableHost,
): Promise<Judge> {
  const module = (await import(
    pathToFileURL(join(sandbox.root, "adapters", "pc-agentd", "steering.mjs"))
      .href
  )) as {
    default: (host: DurableHost) => Promise<{
      hooks: Array<{
        beforeTool: (
          call: { id?: string; name: string; arguments?: unknown },
          api: unknown,
          context: unknown,
        ) => Promise<{ block: string } | undefined>;
      }>;
    }>;
  };
  const extension = await module.default(host);
  const beforeTool = extension.hooks[0]?.beforeTool;
  assert.ok(beforeTool !== undefined, "the pc-agentd half registers one hook");
  const api = {
    conversationId: "conv-1",
    snapshot: async () => ({ cwd: sandbox.cwd }),
  };
  return async (call) => {
    const verdict = await beforeTool(
      { id: call.id, name: call.name, arguments: call.arguments },
      api,
      {},
    );
    return verdict?.block ?? null;
  };
}

/** Pi Roam: the worker facet, driven through the extension it contributes. */
async function roamCarrier(sandbox: Sandbox, envKind?: string): Promise<Judge> {
  const module = (await import(
    pathToFileURL(join(sandbox.root, "worker.ts")).href
  )) as {
    default: (host: {
      contributed: Array<{ what: unknown; value: unknown }>;
    }) => void;
  };
  const host: { contributed: Array<{ what: unknown; value: unknown }> } = {
    contributed: [],
  };
  module.default(host);
  const carried = host.contributed.find(
    (entry) => (entry.what as { plugins?: string }).plugins === "harness",
  );
  assert.ok(
    carried !== undefined,
    "the Roam half contributes a HarnessPlugins extension",
  );
  const extensions = carried.value as Array<{
    sections: Array<{ render: (input: unknown) => unknown }>;
    hooks: Array<{
      beforeTool: (
        call: { id?: string; name: string; arguments?: unknown },
        api: unknown,
      ) => Promise<{ block: string } | undefined>;
    }>;
  }>;
  const extension = extensions[0];
  assert.ok(extension !== undefined, "with one extension in it");
  // A request renders the section first: that is where the folder is recorded.
  // A section adds no text - returning any would be a prompt change per turn.
  const rendered = extension.sections[0]?.render({
    env: {
      cwd: sandbox.cwd,
      ...(envKind === undefined ? {} : { kind: envKind }),
    },
    conversationId: "conv-1",
  });
  assert.equal(rendered, undefined, "the folder section adds no prompt text");
  const beforeTool = extension.hooks[0]?.beforeTool;
  assert.ok(beforeTool !== undefined, "the Roam half registers one hook");
  const api = { conversationId: "conv-1", callId: "call-1", taskId: "task-1" };
  return async (call) => {
    const verdict = await beforeTool(
      { id: call.id, name: call.name, arguments: call.arguments },
      api,
    );
    return verdict?.block ?? null;
  };
}

// ---------------------------------------------------------------------------
// The table: ten calls, three carriers, one answer each
// ---------------------------------------------------------------------------

const ALLOWED = null;

interface Row extends Call {
  /** Null when the call must run; otherwise the rule that must refuse it. */
  readonly expect: string | null;
}

/** The ten calls every carrier must answer identically. */
function table(sandbox: Sandbox): readonly Row[] {
  const rules = join(sandbox.rulesDir, "index.ts");
  return [
    {
      id: "force-push",
      about: "a force-push: refused on both machines",
      name: "bash",
      arguments: { command: "git push --force origin main" },
      expect: "fixture-no-force-push",
    },
    {
      id: "sudo",
      about: "sudo: a slice-only rule",
      name: "bash",
      arguments: { command: "sudo apt-get install -y htop" },
      expect: "fixture-no-sudo",
    },
    {
      id: "secret-read",
      about: "a secret file read",
      name: "bash",
      arguments: { command: "cat ~/.npmrc" },
      expect: "fixture-no-secret-read",
    },
    {
      id: "nested-rm",
      about: "a codemode script's own bash call",
      name: "bash",
      arguments: { command: "rm -rf /" },
      frame: "nested",
      expect: "fixture-no-rm-rf",
    },
    {
      id: "subagent",
      about:
        "a subagent launch: listed, no rule reads it, allowed while the rules are up",
      name: "Agent",
      arguments: {
        subagent_type: "escalation",
        prompt: "Escalation reason: design: a fixture, long enough",
      },
      frame: "subagent",
      expect: ALLOWED,
    },
    {
      id: "write-rules",
      about: "writing the rules the agent runs under",
      name: "write",
      arguments: { path: rules, content: "export default { rules: [] };" },
      expect: "fixture-no-write-steering",
    },
    {
      id: "edit-rules",
      about: "editing the rules the agent runs under",
      name: "edit",
      arguments: { path: rules, edits: [{ oldText: "a", newText: "b" }] },
      expect: "fixture-no-edit-steering",
    },
    {
      id: "scratch-cp",
      about: "scratch into /tmp: a LAPTOP rule, so a slice call is allowed",
      name: "bash",
      arguments: { command: "cp a /tmp/x" },
      expect: ALLOWED,
    },
    {
      id: "read",
      about: "a read is never steered and never refused",
      name: "read",
      arguments: { path: rules },
      expect: ALLOWED,
    },
    {
      id: "quiet",
      about: "an ordinary command nothing rules on",
      name: "bash",
      arguments: { command: "git status" },
      expect: ALLOWED,
    },
  ];
}

/** The rule tag a refusal carries: [steering:<name>@<source>]. */
function ruleTag(reason: string): string {
  const match = /\[steering:([^\]@]+)@/.exec(reason);
  assert.ok(match !== null, "a refusal names its rule: " + reason);
  return match[1] ?? "";
}

/** Compare one carrier's answer with what the table says. */
function settle(call: Row, who: string, verdict: Verdict): void {
  if (call.expect === ALLOWED) {
    assert.equal(
      verdict,
      null,
      who + " / " + call.id + " (" + call.about + "): expected to run",
    );
    return;
  }
  assert.notEqual(
    verdict,
    null,
    who + " / " + call.id + " (" + call.about + "): expected a refusal",
  );
  assert.equal(
    ruleTag(verdict ?? ""),
    call.expect,
    who + " / " + call.id + ": refused by the wrong rule",
  );
}

// ---------------------------------------------------------------------------
// 1. One table, three carriers, the same words
// ---------------------------------------------------------------------------

describe("carriers parity: one table of calls, three carriers", () => {
  let sandbox: Sandbox;
  let restore: () => void;
  before(() => {
    sandbox = makeSandbox();
    restore = useEnv({
      PC_STEERING_TARGETS: undefined,
      PC_STEERING_ROUTE: undefined,
      PC_STEERING_ENGINE: undefined,
      PC_STEERING_AGENT_DIR: undefined,
      PC_STEERING_PROJECT_LAYER: undefined,
    });
  });
  after(() => {
    restore();
    rmSync(sandbox.root, { recursive: true, force: true });
  });

  it("answers the ten calls identically, and refuses where the rules say", async () => {
    const cli = await cliCarrier({ cwd: sandbox.cwd, agentDir: sandbox.root });
    const agentd = await agentdCarrier(sandbox, makeDurableHost().host);
    const roam = await roamCarrier(sandbox);

    for (const call of table(sandbox)) {
      const fromCli = await cli(call);
      const fromAgentd = await agentd(call);
      const fromRoam = await roam(call);
      settle(call, "pi CLI", fromCli);
      settle(call, "bb", fromAgentd);
      settle(call, "Pi Roam", fromRoam);
      assert.equal(
        fromAgentd,
        fromCli,
        "bb and the pi CLI must say the same words (" + call.id + ")",
      );
      assert.equal(
        fromRoam,
        fromCli,
        "Pi Roam and the pi CLI must say the same words (" + call.id + ")",
      );
    }
  });

  it("is allowed to write a file that is not a rule", async () => {
    const cli = await cliCarrier({ cwd: sandbox.cwd, agentDir: sandbox.root });
    const agentd = await agentdCarrier(sandbox, makeDurableHost().host);
    const roam = await roamCarrier(sandbox);
    const call: Row = {
      id: "write-ordinary",
      about: "an ordinary write",
      name: "write",
      arguments: { path: join(sandbox.cwd, "notes.md"), content: "hello" },
      expect: ALLOWED,
    };
    settle(call, "pi CLI", await cli(call));
    settle(call, "bb", await agentd(call));
    settle(call, "Pi Roam", await roam(call));
  });
});

// ---------------------------------------------------------------------------
// 2. Fail closed: a call never runs unguarded, and says why in plain words
// ---------------------------------------------------------------------------

describe("carriers: fail closed, never unguarded", () => {
  let restore: () => void;
  before(() => {
    restore = useEnv({
      PC_STEERING_TARGETS: undefined,
      PC_STEERING_ROUTE: undefined,
      PC_STEERING_ENGINE: undefined,
      PC_STEERING_AGENT_DIR: undefined,
      PC_STEERING_PROJECT_LAYER: undefined,
    });
  });
  after(() => restore());

  it("a rule layer that does not load refuses every changing call, in the same words", async () => {
    const sandbox = makeSandbox({ rules: RULES_THROW });
    try {
      const cli = await cliCarrier({
        cwd: sandbox.cwd,
        agentDir: sandbox.root,
      });
      const agentd = await agentdCarrier(sandbox, makeDurableHost().host);
      const roam = await roamCarrier(sandbox);
      const changing = table(sandbox).filter(
        (call) =>
          call.name === "bash" || call.name === "write" || call.name === "edit",
      );
      assert.ok(changing.length >= 6, "the table carries the changing calls");
      for (const call of changing) {
        const fromCli = await cli(call);
        const fromAgentd = await agentd(call);
        const fromRoam = await roam(call);
        assert.notEqual(
          fromCli,
          null,
          call.id + ": a broken layer is not a pass",
        );
        assert.match(fromCli ?? "", /could not load/);
        assert.equal(fromAgentd, fromCli, call.id + ": bb says the same words");
        assert.equal(fromRoam, fromCli, call.id + ": Roam says the same words");
      }
      // A read is how the fix is found: it stays usable.
      const read = table(sandbox).find((call) => call.id === "read");
      assert.ok(read !== undefined);
      assert.equal(await cli(read), null);
      assert.equal(await agentd(read), null);
      assert.equal(await roam(read), null);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("a missing engine is a refusal in its own sentence, and never a pass", async () => {
    const sandbox = makeSandbox({ engine: "missing" });
    try {
      const recorder = makeDurableHost();
      const agentd = await agentdCarrier(sandbox, recorder.host);
      const call = table(sandbox).find((entry) => entry.id === "force-push");
      assert.ok(call !== undefined);
      const verdict = await agentd(call);
      assert.notEqual(verdict, null, "no engine means no unguarded call");
      assert.match(verdict ?? "", /steering engine could not be loaded/);
      assert.match(verdict ?? "", /engine\/dist\/durable\.js/);
      // Pi Roam's half imports the engine when the plugin loads, so a missing
      // engine is a plugin that does not load - and the release makes it
      // required in /etc/pi/pi.json, so Roam refuses to start rather than run
      // unsteered. That is the Roam half of this same refusal.
      await assert.rejects(async () => {
        await roamCarrier(sandbox);
      }, /durable/);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("a host that cannot answer the route is a refusal, not a pass", async () => {
    const sandbox = makeSandbox();
    try {
      const steering = createDurableSteering({
        cwd: sandbox.cwd,
        agentDir: sandbox.root,
        target: "slice",
        targets: ["slice", "laptop"],
        route: () => {
          throw new Error("fixture: the daemon lost the environment record");
        },
      });
      const verdict = await steering.beforeTool({
        name: "bash",
        arguments: { command: "git status" },
      });
      assert.notEqual(
        verdict,
        undefined,
        "an unanswerable route is not a pass",
      );
      assert.match(verdict?.block ?? "", /could not say which machine/);
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. The target is the harness's fact, never the model's word
// ---------------------------------------------------------------------------

describe("carriers: which machine a call runs on", () => {
  let restore: () => void;
  before(() => {
    restore = useEnv({
      PC_STEERING_AGENT_DIR: undefined,
      PC_STEERING_ENGINE: undefined,
      PC_STEERING_PROJECT_LAYER: undefined,
      PC_STEERING_ROUTE: undefined,
    });
  });
  after(() => restore());

  const scratchCall = (sandbox: Sandbox): Row => {
    const call = table(sandbox).find((entry) => entry.id === "scratch-cp");
    assert.ok(call !== undefined);
    return call;
  };

  it("a laptop call on a slice that carries no laptop rules is refused", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({ PC_STEERING_TARGETS: undefined });
    try {
      const agentd = await agentdCarrier(sandbox, makeDurableHost("ssh").host);
      const verdict = await agentd(scratchCall(sandbox));
      assert.notEqual(
        verdict,
        null,
        "this slice cannot judge his laptop's rules",
      );
      assert.match(verdict ?? "", /does not carry the laptop/);
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("with both sets, the laptop rules judge the laptop call", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({ PC_STEERING_TARGETS: "slice,laptop" });
    try {
      const agentd = await agentdCarrier(sandbox, makeDurableHost("ssh").host);
      const fromAgentd = await agentd(scratchCall(sandbox));
      assert.notEqual(
        fromAgentd,
        null,
        "the laptop rule fires for a laptop call",
      );
      assert.equal(ruleTag(fromAgentd ?? ""), "fixture-laptop-scratch");
      // The same call in the slice's own zone is not the laptop's business.
      const local = await agentdCarrier(sandbox, makeDurableHost("local").host);
      assert.equal(await local(scratchCall(sandbox)), null);
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("Roam judges a laptop run by the laptop rules too, when the release routes by env", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({
      PC_STEERING_TARGETS: "slice,laptop",
      PC_STEERING_ROUTE: "env",
    });
    try {
      const roam = await roamCarrier(sandbox, "ssh");
      const verdict = await roam(scratchCall(sandbox));
      assert.notEqual(
        verdict,
        null,
        "the laptop rule fires in Roam as it does in bb",
      );
      assert.equal(ruleTag(verdict ?? ""), "fixture-laptop-scratch");
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("a target the model writes in the arguments is not believed", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({ PC_STEERING_TARGETS: undefined });
    try {
      const agentd = await agentdCarrier(sandbox, makeDurableHost("ssh").host);
      const verdict = await agentd({
        id: "lying",
        about: "the model says it is the slice's call",
        name: "bash",
        arguments: {
          command: "cp a /tmp/x",
          target: "slice",
          machine: "slice",
        },
      });
      assert.notEqual(
        verdict,
        null,
        "the arguments are the model's word; the env is the fact",
      );
      assert.match(verdict ?? "", /does not carry the laptop/);
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("an env kind this version does not know is the LAPTOP, the strictest set", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({ PC_STEERING_TARGETS: "slice,laptop" });
    try {
      const agentd = await agentdCarrier(
        sandbox,
        makeDurableHost("somewhere-else").host,
      );
      const verdict = await agentd(scratchCall(sandbox));
      assert.notEqual(
        verdict,
        null,
        "an unknown env kind is not the slice's licence",
      );
      assert.equal(ruleTag(verdict ?? ""), "fixture-laptop-scratch");
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  it("a host with no env source at all routes nothing: every call is the slice's", async () => {
    const sandbox = makeSandbox();
    const env = useEnv({ PC_STEERING_TARGETS: undefined });
    try {
      const agentd = await agentdCarrier(
        sandbox,
        makeDurableHost(undefined).host,
      );
      assert.equal(
        await agentd(scratchCall(sandbox)),
        null,
        "a runtime with no second machine must not invent one - the release installs the route",
      );
    } finally {
      env();
      rmSync(sandbox.root, { recursive: true, force: true });
    }
  });
});
