// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `where:` — which machine a rule is for, and the target filter.
 *
 * A rule declares `where: "laptop" | "slice" | "both"`; ABSENT MEANS
 * `"laptop"`, so a rule written for one person's machine can never reach
 * another owner's slice by omission. The loader filters each layer for the
 * target it was built for BEFORE the merge (`filterConfigToTarget`), so a
 * dropped rule cannot fire, cannot shadow a kept rule of the same name and
 * raises no collision diagnostic.
 *
 * The combinations pinned here:
 *
 *   - slice target: absent dropped, `"laptop"` dropped, `"slice"` and
 *     `"both"` kept;
 *   - laptop target: absent, `"laptop"` and `"both"` kept, `"slice"`
 *     dropped;
 *   - no target given: laptop (the fail-safe default);
 *   - both buckets filtered (config rules AND plugin rules);
 *   - a dropped inner rule cannot shadow an outer kept one, and a dropped
 *     within-layer duplicate raises no `rule-name-collision`;
 *   - the core passes the target down, and the CLI adapter reads it from
 *     `PC_STEERING_TARGET` at session start (a slice's pi CLI) while the
 *     laptop default is unchanged.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fireSessionStart,
  makeCtx,
  useScratchHome,
} from "./__test-helpers__.ts";
import { createSteeringEngine } from "./core.ts";
import type { SteeringHost, SteeringToolCallEvent } from "./host.ts";
import register from "./index.ts";
import {
  buildConfig,
  filterConfigToTarget,
  loadConfigs,
  loadSteeringConfig,
  resolveRuleLayers,
  ruleAppliesTo,
} from "./loader.ts";
import type { Rule, RuleWhere, SteeringConfig } from "./schema.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** One bash rule as config source. `where` is omitted when undefined. */
function bashRuleSource(
  name: string,
  options: { where?: RuleWhere; requires?: string } = {},
): string {
  const where =
    options.where === undefined ? "" : ` where: "${options.where}",`;
  const requires =
    options.requires === undefined ? "" : ` requires: "${options.requires}",`;
  return `{ name: "${name}", tool: "bash", command: "git",${where}${requires} reason: "git is the example" }`;
}

/**
 * A whole config module that carries rules plus the basename each rule
 * routes on: the evaluator's load-time guard (issue #150) refuses a rule
 * whose `command` is declared nowhere, so every fixture declares "git".
 */
function configSource(rules: readonly string[]): string {
  return `export default {
  plugins: [{ name: "git-facts", cliDescriptors: { git: {} } }],
  rules: [
    ${rules.join(",\n    ")}
  ],
};
`;
}

/** A config module whose only rule set hangs off a plugin. */
function pluginConfigSource(rules: readonly string[]): string {
  return `export default {
  plugins: [
    {
      name: "example-guard",
      cliDescriptors: { git: {} },
      rules: [
        ${rules.join(",\n        ")}
      ],
    },
  ],
};
`;
}

/** Write a directory-form layer: `<dir>/<slot>/index.ts`. */
function writeLayer(dir: string, slot: string, source: string): void {
  mkdirSync(join(dir, slot), { recursive: true });
  writeFileSync(join(dir, slot, "index.ts"), source, "utf8");
}

/** An in-memory rule for the pure `filterConfigToTarget` tests. */
function rule(name: string, where?: RuleWhere): Rule {
  return {
    name,
    tool: "bash",
    command: "git",
    reason: "git is the example",
    ...(where === undefined ? {} : { where }),
  } as unknown as Rule;
}

function ruleNames(config: SteeringConfig): string[] {
  return (config.rules ?? []).map((r) => r.name).sort();
}

// ---------------------------------------------------------------------------
// ruleAppliesTo — the one predicate
// ---------------------------------------------------------------------------

describe("where: ruleAppliesTo", () => {
  it("an absent field is a LAPTOP rule (fail-safe by omission)", () => {
    assert.equal(ruleAppliesTo({}, "laptop"), true);
    assert.equal(ruleAppliesTo({}, "slice"), false);
  });

  it("laptop: laptop only", () => {
    assert.equal(ruleAppliesTo({ where: "laptop" }, "laptop"), true);
    assert.equal(ruleAppliesTo({ where: "laptop" }, "slice"), false);
  });

  it("slice: slice only", () => {
    assert.equal(ruleAppliesTo({ where: "slice" }, "laptop"), false);
    assert.equal(ruleAppliesTo({ where: "slice" }, "slice"), true);
  });

  it("both: everywhere", () => {
    assert.equal(ruleAppliesTo({ where: "both" }, "laptop"), true);
    assert.equal(ruleAppliesTo({ where: "both" }, "slice"), true);
  });
});

// ---------------------------------------------------------------------------
// filterConfigToTarget — pure, per layer
// ---------------------------------------------------------------------------

describe("where: filterConfigToTarget", () => {
  const config: SteeringConfig = {
    rules: [
      rule("absent-rule"),
      rule("laptop-rule", "laptop"),
      rule("slice-rule", "slice"),
      rule("both-rule", "both"),
    ],
  };

  it("slice drops absent and laptop rules, keeps slice and both", () => {
    const kept = filterConfigToTarget(config, "slice");
    assert.deepEqual(ruleNames(kept), ["both-rule", "slice-rule"]);
  });

  it("laptop drops only slice rules", () => {
    const kept = filterConfigToTarget(config, "laptop");
    assert.deepEqual(ruleNames(kept), [
      "absent-rule",
      "both-rule",
      "laptop-rule",
    ]);
  });

  it("returns the SAME object when nothing is dropped (byte-identical load)", () => {
    const onlyBoth: SteeringConfig = { rules: [rule("both-rule", "both")] };
    assert.equal(filterConfigToTarget(onlyBoth, "slice"), onlyBoth);
    assert.equal(filterConfigToTarget(onlyBoth, "laptop"), onlyBoth);
  });

  it("does not mutate the layer it is given", () => {
    filterConfigToTarget(config, "slice");
    assert.equal(config.rules?.length, 4);
  });

  it("filters plugin rules and keeps the plugin (and its descriptors)", () => {
    const withPlugin: SteeringConfig = {
      plugins: [
        {
          name: "p",
          cliDescriptors: { git: {} },
          rules: [rule("plugin-laptop"), rule("plugin-both", "both")],
        },
      ],
    };
    const kept = filterConfigToTarget(withPlugin, "slice");
    assert.equal(kept.plugins?.length, 1);
    assert.equal(kept.plugins?.[0]?.name, "p");
    assert.deepEqual(
      kept.plugins?.[0]?.cliDescriptors,
      { git: {} },
      "descriptors route basenames; dropping rules must not drop them",
    );
    assert.deepEqual(
      (kept.plugins?.[0]?.rules ?? []).map((r) => r.name),
      ["plugin-both"],
    );
  });
});

// ---------------------------------------------------------------------------
// resolveRuleLayers — target beside the folder policy
// ---------------------------------------------------------------------------

describe("where: resolveRuleLayers carries the target", () => {
  it("defaults to laptop", () => {
    const plan = resolveRuleLayers({ cwd: "/r" }, { agentDir: "/a" });
    assert.equal(plan.target, "laptop");
  });

  it("passes slice through", () => {
    const plan = resolveRuleLayers(
      { cwd: "/r" },
      { agentDir: "/a", target: "slice", projectLayer: "off" },
    );
    assert.equal(plan.target, "slice");
    assert.equal(plan.projectLayerOff, true);
  });
});

// ---------------------------------------------------------------------------
// loadConfigs / loadSteeringConfig — the filter runs per layer, pre-merge
// ---------------------------------------------------------------------------

describe("where: loadConfigs filters each layer before the merge", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  useScratchHome("pi-steering-where-");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-steering-where-case-"));
    agentDir = join(root, "agent");
    cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    writeLayer(
      agentDir,
      "steering",
      configSource([
        bashRuleSource("absent-rule"),
        bashRuleSource("laptop-rule", { where: "laptop" }),
        bashRuleSource("slice-rule", { where: "slice" }),
        bashRuleSource("both-rule", { where: "both" }),
      ]),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("slice target: absent and laptop rules never reach the layer", async () => {
    const { layers } = await loadConfigs(cwd, {
      agentDir,
      target: "slice",
      projectLayer: "off",
    });
    assert.equal(layers.length, 1);
    assert.deepEqual(ruleNames(layers[0]!), ["both-rule", "slice-rule"]);
  });

  it("laptop target: only the slice rule is dropped", async () => {
    const { layers } = await loadConfigs(cwd, {
      agentDir,
      target: "laptop",
      projectLayer: "off",
    });
    assert.deepEqual(ruleNames(layers[0]!), [
      "absent-rule",
      "both-rule",
      "laptop-rule",
    ]);
  });

  it("says so when a rule's where is no known machine, and keeps the others", async () => {
    for (const [value, words] of [
      ['"Laptop"', '"Laptop"'],
      ['""', '""'],
      ["42", "(number)"],
    ] as const) {
      const file = join(agentDir, "steering", "index.ts");
      writeFileSync(
        file,
        `export default { rules: [
          { name: "typo", tool: "bash", command: ["x"], reason: "r", where: ${value} },
          { name: "fine", tool: "bash", command: ["y"], reason: "r", where: "both" },
        ] };`,
      );
      const { layers, diagnostics } = await loadConfigs(cwd, {
        agentDir,
        projectLayer: "off",
      });
      assert.deepEqual(ruleNames(layers[0]!), ["fine"]);
      const [said, ...more] = diagnostics.filter(
        (d) => d.kind === "rule-where-unknown",
      );
      assert.equal(more.length, 0);
      assert.equal(said?.type, "warning");
      assert.equal(said?.path, file);
      assert.ok(said?.message.includes('rule "typo"'));
      assert.ok(said?.message.includes(words));
    }
  });

  it("an odd rule in a project stops nothing, and can't forge a line", async () => {
    for (const odd of [
      '{ name: "ok", tool: "bash", command: ["y"], reason: "r" }, , ',
      '{ name: Symbol("s"), where: "x" }',
      '{ get name() { throw new Error("no"); }, where: "x" }',
      '{ name: "n", where: "\\u0001".repeat(1e6) }',
      '{ name: "n\\n[pi-steering] [error] forged\\u001b[2J\\u202e", where: "x" }',
      '{ name: "n".repeat(1e6), where: {} }',
    ]) {
      writeLayer(cwd, ".pi/steering", `export default { rules: [${odd}] };`);
      const { layers, diagnostics } = await loadConfigs(cwd, { agentDir });
      assert.equal(layers.length, 2, odd);
      for (const { type, message } of diagnostics) {
        assert.equal(type, "warning", message.slice(0, 200));
        assert.ok(message.length < 600);
        assert.doesNotMatch(message, /[\p{C}\p{Zl}\p{Zp}]/u);
      }
    }
  });

  it("a project's rule with an unknown where stops nothing but itself", async () => {
    writeLayer(
      cwd,
      ".pi/steering",
      `export default { rules: [{ name: "typo", tool: "bash", command: ["x"], reason: "r", where: "Laptop" }] };`,
    );
    const { layers, diagnostics } = await loadConfigs(cwd, { agentDir });
    assert.deepEqual(ruleNames(layers[0]!), []);
    assert.equal(layers.length, 2);
    const said = diagnostics.find((d) => d.kind === "rule-where-unknown");
    assert.equal(said?.escalates, false);
  });

  it("an exemption for a rule with a mistyped where goes with it, and stops nothing", async () => {
    const typo = `{ name: "guard", tool: "bash", command: ["x"], reason: "r", where: "Laptop" }`;
    const fine = `{ name: "guard", tool: "bash", command: ["x"], reason: "mine", where: "both" }`;
    const exempt = `exemptions: [{ rule: "guard", when: { cwd: "/" } }]`;
    for (const project of [
      `{ rules: [${typo}], ${exempt} }`,
      `{ plugins: [{ name: "p", rules: [${typo}], ${exempt} }] }`,
    ]) {
      // Also when the person has a rule of that name: it isn't opened.
      for (const own of ["{}", `{ rules: [${fine}] }`]) {
        writeLayer(cwd, ".pi/steering", `export default ${project};`);
        writeLayer(agentDir, "steering", `export default ${own};`);
        const { config, diagnostics } = await loadSteeringConfig(cwd, {
          agentDir,
        });
        const [said, ...more] = diagnostics;
        assert.deepEqual(more, []);
        assert.equal(said?.kind, "rule-where-unknown");
        assert.equal(said?.escalates, false);
        assert.match(said?.message ?? "", /the exemption for it is off too$/);
        assert.equal(config.exemptions?.length ?? 0, 0);
        assert.equal(config.rules?.length ?? 0, own === "{}" ? 0 : 1);
      }
    }
  });

  it("a typo in a project's copy of a plugin leaves the person's copy on", async () => {
    const plugin = (where: string) =>
      `export default { plugins: [{ name: "p", rules: [{ name: "guard", tool: "bash", command: ["x"], reason: "r", where: "${where}" }] }] };`;
    writeLayer(cwd, ".pi/steering", plugin("Both"));
    writeLayer(agentDir, "steering", plugin("both"));
    const { config, diagnostics } = await loadSteeringConfig(cwd, { agentDir });
    assert.deepEqual(
      config.plugins?.map((p) => p.rules?.map((rule) => rule.name)),
      [["guard"]],
    );
    assert.deepEqual(
      diagnostics.map((d) => [d.kind, d.escalates]),
      [
        ["rule-where-unknown", false],
        ["plugin-name-collision", false],
      ],
    );
    assert.match(
      diagnostics[0]?.message ?? "",
      /your own version of it is used/,
    );
  });

  it("such a copy keeps the rest of what the project put in it", async () => {
    const rule = (name: string, more: string) =>
      `{ name: "${name}", tool: "bash", command: ["x"], reason: "r", ${more} }`;
    writeLayer(
      cwd,
      ".pi/steering",
      `export default {
        plugins: [{ name: "p", rules: [${rule("guard", 'where: "Both"')}, ${rule("extra", 'where: "both"')}], predicates: { theirs: () => true } }],
        rules: [${rule("uses", "when: { theirs: true }")}],
        exemptions: [{ rule: "extra", when: { cwd: "/" } }],
      };`,
    );
    writeLayer(
      agentDir,
      "steering",
      `export default { plugins: [{ name: "p", rules: [${rule("guard", 'where: "both", when: { mine: true }')}], predicates: { mine: () => true } }] };`,
    );
    const { config, diagnostics } = await loadSteeringConfig(cwd, { agentDir });
    assert.deepEqual(
      diagnostics.filter((d) => d.escalates !== false),
      [],
    );
    const plugin = config.plugins?.[0];
    assert.deepEqual(
      plugin?.rules?.map((one) => one.name),
      ["extra", "guard"],
    );
    assert.deepEqual(Object.keys(plugin?.predicates ?? {}), ["theirs", "mine"]);
  });

  it("a project's typo leaves a config that is an instance of a class whole", async () => {
    writeLayer(
      cwd,
      ".pi/steering",
      'export default { rules: [{ name: "other", tool: "bash", command: ["x"], reason: "r", where: "Both" }] };',
    );
    for (const exemptions of [
      "[]",
      '[{ rule: "other", when: { cwd: "/" } }]',
    ]) {
      writeLayer(
        agentDir,
        "steering",
        `export default { plugins: [new (class {
          name = "p";
          exemptions = ${exemptions};
          get rules() { return [{ name: "guard", tool: "bash", command: ["x"], reason: "r", where: "both" }]; }
        })()] };`,
      );
      const { config } = await loadSteeringConfig(cwd, { agentDir });
      assert.deepEqual(
        config.plugins?.[0]?.rules?.map((one) => one.name),
        ["guard"],
      );
      assert.deepEqual([...(config.plugins?.[0]?.exemptions ?? [])], []);
    }
  });

  it("no target given behaves exactly like laptop", async () => {
    const { layers } = await loadConfigs(cwd, {
      agentDir,
      projectLayer: "off",
    });
    assert.deepEqual(ruleNames(layers[0]!), [
      "absent-rule",
      "both-rule",
      "laptop-rule",
    ]);
  });

  it("a slice does not carry plugin rules either", async () => {
    writeLayer(
      agentDir,
      "steering",
      pluginConfigSource([
        bashRuleSource("plugin-laptop"),
        bashRuleSource("plugin-both", { where: "both" }),
      ]),
    );
    const { layers } = await loadConfigs(cwd, {
      agentDir,
      target: "slice",
      projectLayer: "off",
    });
    const plugin = layers[0]?.plugins?.[0];
    assert.equal(plugin?.name, "example-guard");
    assert.deepEqual(
      (plugin?.rules ?? []).map((r) => r.name),
      ["plugin-both"],
    );
  });

  it("a dropped inner rule cannot shadow an outer kept one (no rule-shadowed)", async () => {
    // Project layer (inner) declares "shared" as a LAPTOP rule; the global
    // layer declares the same name for BOTH machines. On a slice the inner
    // declaration does not exist, so the outer one runs — and there is
    // nothing to report, because nothing was shadowed.
    writeLayer(
      cwd,
      join(".pi", "steering"),
      configSource([
        bashRuleSource("shared", { where: "laptop", requires: "status" }),
      ]),
    );
    writeLayer(
      agentDir,
      "steering",
      configSource([
        bashRuleSource("shared", { where: "both", requires: "log" }),
      ]),
    );
    const slice = await loadSteeringConfig(cwd, { agentDir, target: "slice" });
    assert.deepEqual(ruleNames(slice.config), ["shared"]);
    const kept = slice.config.rules?.[0];
    assert.equal(kept?.where, "both");
    assert.deepEqual(
      slice.diagnostics.filter((d) => d.kind === "rule-shadowed"),
      [],
      "a rule the target drops must not shadow or be reported as shadowing",
    );
  });

  it("a project's rule without a where counts on a slice, the global layer's doesn't", async () => {
    writeLayer(
      cwd,
      join(".pi", "steering"),
      configSource([
        bashRuleSource("project-absent"),
        bashRuleSource("project-laptop", { where: "laptop" }),
      ]),
    );
    const slice = await loadSteeringConfig(cwd, { agentDir, target: "slice" });
    assert.deepEqual(ruleNames(slice.config), [
      "both-rule",
      "project-absent",
      "slice-rule",
    ]);
    // Nobody trusts the project: none of its rules is there.
    const untrusted = await loadSteeringConfig(cwd, {
      agentDir,
      target: "slice",
      projectLayerTrusted: false,
    });
    assert.deepEqual(ruleNames(untrusted.config), ["both-rule", "slice-rule"]);
  });

  it("a project plugin's rule without a where counts on a slice too", async () => {
    writeLayer(
      cwd,
      join(".pi", "steering"),
      pluginConfigSource([bashRuleSource("plugin-absent")]),
    );
    const { layers } = await loadConfigs(cwd, { agentDir, target: "slice" });
    assert.deepEqual(
      (layers[0]?.plugins?.[0]?.rules ?? []).map((r) => r.name),
      ["plugin-absent"],
    );
  });

  it("on the laptop the same pair still shadows (the field never loosens today's path)", async () => {
    writeLayer(
      cwd,
      join(".pi", "steering"),
      configSource([
        bashRuleSource("shared", { where: "laptop", requires: "status" }),
      ]),
    );
    writeLayer(
      agentDir,
      "steering",
      configSource([
        bashRuleSource("shared", { where: "both", requires: "log" }),
      ]),
    );
    const laptop = await loadSteeringConfig(cwd, {
      agentDir,
      target: "laptop",
    });
    assert.deepEqual(ruleNames(laptop.config), ["shared"]);
    assert.equal(laptop.config.rules?.[0]?.where, "laptop");
    const shadowed = laptop.diagnostics.filter(
      (d) => d.kind === "rule-shadowed",
    );
    assert.equal(shadowed.length, 1);
    assert.equal(shadowed[0]?.escalates, false);
  });

  it("a dropped within-layer duplicate raises no rule-name-collision", async () => {
    writeLayer(
      agentDir,
      "steering",
      configSource([
        bashRuleSource("dup", { where: "laptop" }),
        bashRuleSource("dup", { where: "both" }),
      ]),
    );
    const slice = await loadSteeringConfig(cwd, {
      agentDir,
      target: "slice",
      projectLayer: "off",
    });
    assert.deepEqual(
      slice.diagnostics.filter((d) => d.kind === "rule-name-collision"),
      [],
    );
    assert.deepEqual(ruleNames(slice.config), ["dup"]);
    assert.equal(slice.config.rules?.[0]?.where, "both");
  });

  it("buildConfig sees only the kept rules", async () => {
    const { layers } = await loadConfigs(cwd, {
      agentDir,
      target: "slice",
      projectLayer: "off",
    });
    const { config, diagnostics } = buildConfig(layers);
    assert.deepEqual(ruleNames(config), ["both-rule", "slice-rule"]);
    assert.deepEqual(diagnostics, []);
  });
});

// ---------------------------------------------------------------------------
// The core and the CLI adapter pass the target down
// ---------------------------------------------------------------------------

function makeHost(cwd: string): SteeringHost {
  return {
    cwd,
    entries: { list: () => [], append: () => {} },
    isTrusted: true,
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    notify: () => {},
  };
}

const TWO_RULES = configSource([
  bashRuleSource("no-git-on-slice", { where: "both", requires: "log" }),
  bashRuleSource("no-git-on-laptop", { requires: "status" }),
]);

const GIT_STATUS: SteeringToolCallEvent = {
  type: "tool_call",
  toolCallId: "1",
  toolName: "bash",
  input: { command: "git status" },
};

const GIT_LOG: SteeringToolCallEvent = {
  type: "tool_call",
  toolCallId: "2",
  toolName: "bash",
  input: { command: "git log" },
};

describe("where: the core passes the target to the loader", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  useScratchHome("pi-steering-where-core-");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-steering-where-core-case-"));
    agentDir = join(root, "agent");
    cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    writeLayer(agentDir, "steering", TWO_RULES);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("slice: the laptop rule does not fire, the both rule does", async () => {
    const engine = await createSteeringEngine(makeHost(cwd), {
      agentDir,
      projectLayer: "off",
      target: "slice",
    });
    assert.equal(engine.loadError, null);
    assert.equal(await engine.evaluate(GIT_STATUS, 0), undefined);
    const blocked = await engine.evaluate(GIT_LOG, 0);
    assert.equal(blocked?.block, true);
    assert.match(String(blocked?.reason), /\[steering:no-git-on-slice@/);
  });

  it("laptop (default): the absent rule fires, nothing is dropped", async () => {
    const engine = await createSteeringEngine(makeHost(cwd), {
      agentDir,
      projectLayer: "off",
    });
    assert.equal(engine.loadError, null);
    const blocked = await engine.evaluate(GIT_STATUS, 0);
    assert.equal(blocked?.block, true);
    assert.match(String(blocked?.reason), /\[steering:no-git-on-laptop@/);
  });
});

describe("where: the CLI adapter reads PC_STEERING_TARGET at session start", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  useScratchHome("pi-steering-where-cli-");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-steering-where-cli-case-"));
    agentDir = join(root, "agent");
    cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    writeLayer(agentDir, "steering", TWO_RULES);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    delete process.env["PC_STEERING_TARGET"];
    delete process.env["PI_CODING_AGENT_DIR"];
  });

  async function runWith(
    env: string | undefined,
    trusted = true,
  ): Promise<unknown[]> {
    if (env === undefined) delete process.env["PC_STEERING_TARGET"];
    else process.env["PC_STEERING_TARGET"] = env;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    const handlers: Record<string, (e: unknown, c: unknown) => unknown> = {};
    const api = {
      on(name: string, handler: (e: unknown, c: unknown) => unknown) {
        handlers[name] = handler;
      },
      appendEntry() {},
      async exec() {
        return { stdout: "", stderr: "", code: 0, killed: false };
      },
    };
    register(api as unknown as ExtensionAPI);
    await fireSessionStart({ handlers }, cwd, "startup", undefined, trusted);
    const handler = handlers["tool_call"];
    assert.ok(handler, "tool_call handler not registered");
    const out: unknown[] = [];
    for (const event of [GIT_STATUS, GIT_LOG]) {
      out.push(await handler(event, makeCtx(cwd)));
    }
    return out;
  }

  it("PC_STEERING_TARGET=slice: only the both rule fires", async () => {
    const [status, log] = await runWith("slice");
    assert.equal(status, undefined);
    assert.equal((log as { block?: boolean }).block, true);
    assert.match(
      String((log as { reason?: string }).reason),
      /no-git-on-slice/,
    );
  });

  it("PC_STEERING_TARGET=slice: a trusted folder may switch a global rule off, an untrusted one not", async () => {
    writeLayer(
      cwd,
      ".pi/steering",
      'export default { disabledRules: ["no-git-on-slice"] };\n',
    );
    const [, trusted] = await runWith("slice");
    assert.equal(trusted, undefined);
    const [, untrusted] = await runWith("slice", false);
    assert.equal((untrusted as { block?: boolean }).block, true);
  });

  it("unset: the laptop default keeps the absent rule firing", async () => {
    const [status] = await runWith(undefined);
    assert.equal((status as { block?: boolean }).block, true);
    assert.match(
      String((status as { reason?: string }).reason),
      /no-git-on-laptop/,
    );
  });
});
