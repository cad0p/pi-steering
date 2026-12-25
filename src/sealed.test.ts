// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * loadSealedConfig loads the texts it is given and nothing else, and
 * loadedLayers puts a config the host holds in the project layer's place.
 *
 * The folder on disk always says something ELSE than the given texts, so
 * a load that touched it would show.
 */

import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { useScratchHome } from "./__test-helpers__.ts";
import { loadConfigs } from "./loader.ts";
import type { SteeringConfig } from "./schema.ts";
import { loadSealedConfig, SealedLoadError } from "./sealed.ts";

const rule = (name: string): string =>
  `{ name: "${name}", tool: "bash", command: "rm", reason: "${name}" }`;

describe("sealed configs", () => {
  let home = "";
  let slot = "";
  useScratchHome("pi-steering-sealed-", (tmp) => {
    home = tmp;
    slot = join(tmp, ".pi", "steering");
    mkdirSync(join(slot, "lib"), { recursive: true });
    writeFileSync(join(slot, "index.ts"), "export default { rules: [] };");
  });

  const load = (
    files: Record<string, string>,
    virtualModules?: Record<string, object>,
  ): Promise<{ config: SteeringConfig }> =>
    loadSealedConfig({
      entry: join(slot, "index.ts"),
      files: new Map(
        Object.entries(files).map(([name, text]) => [join(slot, name), text]),
      ),
      ...(virtualModules !== undefined ? { virtualModules } : {}),
    });
  const names = (config: SteeringConfig): string[] =>
    (config.rules ?? []).map((r) => r.name);
  const refusedBy = async (files: Record<string, string>) => {
    try {
      await load(files);
    } catch (err) {
      assert.ok(err instanceof SealedLoadError);
      return err;
    }
    return assert.fail("the config loaded");
  };

  it("runs the given texts, whatever the disk says by then", async () => {
    // A name jiti would try first, and a symlink to another given file.
    writeFileSync(join(slot, "lib", "a.js"), "export const r = {};");
    writeFileSync(join(slot, "b.ts"), "");
    symlinkSync(join(slot, "b.ts"), join(slot, "lib", "a.ts"));
    const { config } = await load({
      "index.ts": `
        import { defineConfig } from "@cad0p/pi-steering";
        import { r } from "./lib/a";
        import { s } from "./b.js";
        import off from "./off.json" with { type: "json" };
        export default defineConfig({ rules: [r, s], disabledRules: off });`,
      "lib/a.ts": `export const r = ${rule("a")} as const;`,
      "b.ts": `export const s = ${rule("b")} as const;`,
      "off.json": '["x"]',
    });
    assert.deepEqual(names(config), ["a", "b"]);
    assert.deepEqual(config.disabledRules, ["x"]);
  });

  it("fails the load and names what was missing, even when the config caught it", async () => {
    writeFileSync(join(slot, "gone.ts"), "export default [];");
    const err = await refusedBy({
      "index.ts": `
        import { createRequire } from "node:module";
        for (const what of ["./gone.ts", "lodash", "data:text/javascript,1"]) {
          try { await import(what); } catch {}
        }
        try { createRequire(import.meta.url)("jiti"); } catch {}
        export default { rules: [] };`,
    });
    assert.deepEqual(err.refused, [
      join(slot, "gone.ts"),
      "lodash",
      "data:text/javascript,1",
      "jiti",
    ]);
  });

  it("says why, with nothing refused, when a given text is broken", async () => {
    const syntax = await refusedBy({ "index.ts": "export const x: = ;" });
    assert.match(syntax.message, /index\.ts:1:/);
    const thrown = await refusedBy({ "index.ts": "throw new Error('boom');" });
    assert.match(thrown.message, /boom/);
    const nothing = await refusedBy({ "index.ts": "export const x = 1;" });
    assert.match(nothing.message, /default export/);
    for (const err of [syntax, thrown, nothing]) {
      assert.deepEqual(err.refused, []);
    }
  });

  it("fails the load when a given file broke and the config caught it", async () => {
    const caught = (what: string): string => `
      try { await import("${what}"); } catch {}
      export default { rules: [] };`;
    for (const [name, text] of [
      ["a.ts", "export const x: = ;"],
      ["a.ts", "throw new Error('boom');"],
      ["a.json", "{oops"],
      ["a.txt", "hello"],
    ] as const) {
      const err = await refusedBy({
        "index.ts": caught(`./${name}`),
        [name]: text,
      });
      assert.deepEqual(err.refused, []);
    }
  });

  it("counts what an import nobody awaited was missing, two levels down", async () => {
    const err = await refusedBy({
      "index.ts": 'void import("./a.ts"); export default { rules: [] };',
      "a.ts": 'void import("./b.ts");',
      "b.ts": 'await 0; import("./gone.ts").catch(() => {});',
    });
    assert.deepEqual(err.refused, [join(slot, "gone.ts")]);
  });

  it("follows an unawaited function from a finished import to a missing one", async () => {
    for (const first of ["./a.ts", "./a.json", "@cad0p/pi-steering"]) {
      const err = await refusedBy({
        "index.ts": `
          const rules = [];
          (async () => {
            try {
              await import("${first}");
              rules.push((await import("./gone.ts")).rule);
            } catch {}
          })();
          export default { rules };`,
        "a.ts": "export const x = 1;",
        "a.json": "{}",
      });
      assert.deepEqual(err.refused, [join(slot, "gone.ts")]);
    }
  });

  it("refuses a time limit that is none, and takes a very long one", async () => {
    const source = {
      entry: "/x/index.ts",
      files: new Map([["/x/index.ts", "export default { rules: [] };"]]),
    };
    for (const timeoutMs of [Number.NaN, 0, -1]) {
      await assert.rejects(
        loadSealedConfig({ ...source, timeoutMs }),
        RangeError,
      );
    }
    await loadSealedConfig({ ...source, timeoutMs: Number.POSITIVE_INFINITY });
  });

  it("gives up on an import that never settles, awaited or not", async () => {
    for (const how of ["void", "await"]) {
      await assert.rejects(
        loadSealedConfig({
          entry: "/x/index.ts",
          files: new Map([
            [
              "/x/index.ts",
              `${how} import("./never.ts"); export default { rules: [] };`,
            ],
            ["/x/never.ts", "await new Promise(() => {});"],
          ]),
          timeoutMs: 50,
        }),
        /not loaded within 50 ms/,
      );
    }
  });

  it("finds a named import in a default export, as the disk loader does", async () => {
    const files = {
      "index.ts": `
        import { rules } from "./a.ts";
        export default { rules };`,
      "a.ts": `export default { rules: [${rule("strict")}] };`,
    };
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(slot, name), text);
    }
    const sealed = await load(files);
    const { layers } = await loadConfigs(home, { agentDir: join(home, "x") });
    assert.deepEqual(names(sealed.config), ["strict"]);
    assert.deepEqual(layers.map(names), [["strict"]]);
  });

  it("two files that import each other, asked for at once, both finish", async () => {
    const half = (own: string, other: string): string => `
      import { value as seen } from "./${other}.ts";
      await 0;
      export const value = "${own}";
      export const sees = () => seen;`;
    const { config } = await load({
      "index.ts": `
        const [x, y] = await Promise.all([import("./x.ts"), import("./y.ts")]);
        export default { rules: [], disabledRules: [x.sees(), y.sees()] };`,
      "x.ts": half("x", "y"),
      "y.ts": half("y", "x"),
    });
    assert.deepEqual(config.disabledRules, ["y", "x"]);
  });

  it("serves the host's virtual modules", async () => {
    const { config } = await load(
      {
        "index.ts":
          'import { off } from "mine"; export default { disabledRules: off };',
      },
      { mine: { off: ["z"] } },
    );
    assert.deepEqual(config.disabledRules, ["z"]);
  });

  describe("loadedLayers", () => {
    const given = {
      rules: [{ name: "given", tool: "bash", command: "rm", reason: "given" }],
    } as const satisfies SteeringConfig;
    const layersFor = async (
      opts: Parameters<typeof loadConfigs>[1],
    ): Promise<{ layers: string[][]; kinds: string[] }> => {
      const agentDir = join(home, "root");
      mkdirSync(join(agentDir, "steering"), { recursive: true });
      writeFileSync(
        join(agentDir, "steering", "index.ts"),
        `export default { rules: [${rule("root")}] };`,
      );
      writeFileSync(
        join(slot, "index.ts"),
        `export default { rules: [${rule("disk")}] };`,
      );
      const { layers, diagnostics } = await loadConfigs(home, {
        agentDir,
        ...opts,
      });
      return {
        layers: layers.map(names),
        kinds: diagnostics.map((d) => d.kind),
      };
    };

    it("stand in for the folder's file, in order, before the root layer", async () => {
      const second = { rules: [{ ...given.rules[0], name: "second" }] };
      const { layers } = await layersFor({ loadedLayers: [given, second] });
      assert.deepEqual(layers, [["given"], ["second"], ["root"]]);
    });

    it("an empty list reads nothing from the folder", async () => {
      const { layers } = await layersFor({ loadedLayers: [] });
      assert.deepEqual(layers, [["root"]]);
    });

    it("an untrusted project and mode off leave them out", async () => {
      const untrusted = await layersFor({
        loadedLayers: [given],
        projectLayerTrusted: false,
      });
      assert.deepEqual(untrusted.layers, [["root"]]);
      assert.deepEqual(untrusted.kinds, ["layer-project-untrusted"]);
      const off = await layersFor({
        loadedLayers: [given],
        projectLayer: "off",
      });
      assert.deepEqual(off.layers, [["root"]]);
    });

    it("add-only holds every one of them to adding", async () => {
      const taker = { rules: [{ ...given.rules[0], name: "root" }] };
      const { layers, kinds } = await layersFor({
        loadedLayers: [given, taker],
        projectLayer: "add-only",
      });
      assert.deepEqual(layers, [["given"], [], ["root"]]);
      assert.deepEqual(kinds, ["layer-project-add-only"]);
    });
  });
});
