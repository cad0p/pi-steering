// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Child-process probe for `time-limit.test.ts` (not a test file itself).
 *
 * Every place the engine runs a rule's code gets a regex that cannot
 * finish on the command (the shape of 2026-12-25: a backslash two
 * branches can both take). Without the limit the first case never
 * returns, and a blocked main thread also blocks `node:test`'s own
 * timeout, so the parent runs this file under `spawnSync`: a hang IS
 * the failure.
 *
 * Prints one JSON line: case name -> what the engine answered.
 */

import type { Rule } from "./schema.ts";
import { loadHarness } from "./testing/index.ts";

const NEVER_ENDS = /s,(?:\\.|(?!,).)*?,/;
const HOSTILE = `s,${"\\a".repeat(200)}`;
const COMMAND = `node -e '${HOSTILE}'`;
const hang = (): boolean => NEVER_ENDS.test(HOSTILE);

const plugins = [
  {
    name: "probe",
    cliDescriptors: { node: {} },
    predicates: { hangs: hang },
  },
];

const base = { tool: "bash", command: "node", reason: "probe reason" } as const;
const cwd = "/repo";

async function answer(
  rule: Record<string, unknown>,
  event: Record<string, unknown> = { command: COMMAND },
): Promise<string> {
  const harness = loadHarness({
    config: { plugins, rules: [rule as unknown as Rule] } as never,
  });
  const result = await harness.evaluate(
    ("write" in event
      ? {
          type: "tool_call",
          toolCallId: "t",
          toolName: "write",
          input: event.write,
        }
      : {
          type: "tool_call",
          toolCallId: "t",
          toolName: "bash",
          input: event,
        }) as never,
    { cwd } as never,
    0,
  );
  return result?.block === true ? (result.reason ?? "") : "allowed";
}

let ticks = 0;
const timer = setInterval(() => ticks++, 5);
const pending = (async () => {
  for (let i = 0; i < 50; i++) await null;
  return "kept";
})();

const out: Record<string, unknown> = {};
out.predicate = await answer({ ...base, name: "r", when: { hangs: true } });
out.onUnknownAllow = await answer({
  ...base,
  name: "r",
  when: { hangs: { onUnknown: "allow" } },
});
out.condition = await answer({ ...base, name: "r", when: { condition: hang } });
out.notCondition = await answer({
  ...base,
  name: "r",
  when: { not: { condition: hang, onUnknown: "allow" } },
});
out.requires = await answer({ ...base, name: "r", requires: hang });
out.unless = await answer({ ...base, name: "r", unless: hang });
out.asyncPredicate = await answer({
  ...base,
  name: "r",
  when: { condition: async () => hang() },
});
out.writePattern = await answer(
  { name: "r", tool: "write", pattern: NEVER_ENDS, reason: "probe reason" },
  { write: { path: "/repo/x", content: HOSTILE } },
);
out.reasonFn = await answer({
  ...base,
  name: "r",
  reason: () => String(hang()),
});
out.onFire = await answer({
  ...base,
  name: "r",
  onFire: () => {
    hang();
  },
});
{
  const harness = loadHarness({
    config: {
      plugins,
      rules: [{ ...base, name: "r" }],
      exemptions: [{ rule: "r", when: { condition: hang } }],
    } as never,
  });
  const result = await harness.evaluate(
    {
      type: "tool_call",
      toolCallId: "t",
      toolName: "bash",
      input: { command: COMMAND },
    } as never,
    { cwd } as never,
    0,
  );
  out.exemption = result?.block === true ? (result.reason ?? "") : "allowed";
}
out.otherCopy = await answer({
  ...base,
  name: "r",
  when: {
    not: {
      condition: () => {
        const err = new Error("from another copy of the package");
        err.name = "RuleTimeLimitError";
        throw err;
      },
      onUnknown: "allow",
    },
  },
});
{
  const start = performance.now();
  out.overrideScan = await answer(
    { ...base, name: "r" },
    { command: `node -v ${"# steering-override: x - y ".repeat(30_000)}` },
  );
  out.overrideScanMs = Math.round(performance.now() - start);
}
{
  const seen: string[] = [];
  const harness = loadHarness({
    config: {
      plugins,
      observers: [
        { name: "stuck", watch: { toolName: "bash" }, onResult: hang },
        {
          name: "next",
          watch: { toolName: "bash" },
          onResult: () => {
            seen.push("next");
          },
        },
      ],
    } as never,
  });
  await harness.dispatch(
    {
      type: "tool_result",
      toolCallId: "t",
      toolName: "bash",
      input: { command: "node -v" },
      content: [],
      isError: false,
      details: undefined,
    } as never,
    { cwd } as never,
    0,
  );
  out.observers = seen;
}
out.afterwards = await answer(
  { ...base, name: "r", when: { condition: () => false } },
  { command: "node -v" },
);
out.pending = await pending;
await new Promise((resolve) => setTimeout(resolve, 50));
clearInterval(timer);
out.timersRun = ticks > 0;
console.log(JSON.stringify(out));
process.exit(0);
