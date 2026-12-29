// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * TS config loader. Two fixed layers: the project layer at
 * `<cwd>/.pi/steering/` (or `.pi/steering.ts`) and the global layer
 * at `<agentDir>/steering/`, dynamic-import each, merge inner-first
 * (project layer wins on name-keyed collisions). Per-symbol JSDoc
 * carries the contract; see also the {@link SteeringDiagnostic} /
 * {@link SteeringDiagnosticKind} JSDoc for the diagnostic stream.
 *
 * Trust gate: the project layer loads only when the project is
 * trusted — `loadConfigs` accepts pi's RESOLVED project-trust
 * decision via {@link LoadConfigsOptions} (see {@link loadConfigs}).
 */

import {
  accessSync,
  constants,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { EVALUATOR_BUILTIN_TRACKERS } from "./evaluator.ts";
import { sessionAgentDir } from "./internal/session-agent-dir.ts";
import { runMergerPipeline } from "./internal/session-runtime.ts";
import { formatTrackerNameCollisionMessage } from "./plugin-merger.ts";
import type {
  Exemption,
  Observer,
  Plugin,
  Rule,
  RuleWhere,
  SteeringConfig,
  SteeringDiagnostic,
} from "./schema.ts";

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Candidate file paths for a given directory's `slot` (default
 * `.pi/steering`), in priority order. First existing file wins.
 *
 * Exported for tests — not part of the library's public API.
 */
export function configCandidates(dir: string, slot = ".pi/steering"): string[] {
  return [join(dir, slot, "index.ts"), join(dir, `${slot}.ts`)];
}

/**
 * Return the non-`.ts` files that exist under `<dir>/<slot>` so
 * callers can warn about them. Uses a best-effort fs read: a missing
 * directory returns an empty list.
 */
function unexpectedFilesUnderSteering(
  dir: string,
  slot = ".pi/steering",
): string[] {
  const steeringDir = join(dir, slot);
  if (!existsSync(steeringDir)) return [];
  try {
    // globSync with withFileTypes: true (Node >=22.2, inside the
    // floor) deliberately narrows the stray scan to non-dotfile
    // regular files: dotfiles (.gitignore, .DS_Store, editor junk)
    // are never config-candidate files, so warning about them is
    // noise; symlinked entries are excluded (glob reports them as
    // non-file dirents, and a symlinked helper is a deliberate
    // redirect, not a stray); directories stay filtered by
    // isFile(). Ordering is sorted (glob) — previously unspecified
    // and unpinned.
    const entries = globSync("*", {
      cwd: steeringDir,
      withFileTypes: true,
    });
    const out: string[] = [];
    for (const entry of entries) {
      const name = entry.name;
      if (name === "index.ts") continue;
      if (name.endsWith(".ts")) continue; // allow helpers like `rules.ts`
      if (!entry.isFile()) continue;
      out.push(join(steeringDir, name));
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Resolve the pi agent directory: `$PI_CODING_AGENT_DIR` when set
 * (tilde-expanded: `"~"` → home, `"~/x"` → `<home>/x`, anything else
 * as-is), else `<home>/.pi/agent`. Mirrors pi's `getAgentDir()` in
 * @earendil-works/pi-coding-agent.
 *
 * Exported for tests.
 */
export function resolveAgentDir(): string {
  const envDir = process.env["PI_CODING_AGENT_DIR"];
  if (envDir !== undefined && envDir !== "") {
    // mirror pi's expandTildePath: "~" -> homedir, "~/x" -> homedir/x, else as-is
    if (envDir === "~") return homedir();
    if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
    return envDir;
  }
  return join(homedir(), ".pi", "agent");
}

/**
 * Find the config file (if any) for a single layer. Returns the
 * resolved file path and a `layer-form-coexistence` diagnostic when
 * both `<slot>/index.ts` and `<slot>.ts` coexist in the same
 * directory (the directory form wins).
 *
 * Exported for tests.
 */
export function findConfigFile(
  dir: string,
  slot = ".pi/steering",
): {
  file: string | null;
  diagnostic: SteeringDiagnostic | null;
} {
  const [indexForm, flatForm] = configCandidates(dir, slot);
  const indexExists = indexForm !== undefined && existsSync(indexForm);
  const flatExists = flatForm !== undefined && existsSync(flatForm);
  let diagnostic: SteeringDiagnostic | null = null;
  if (indexExists && flatExists && indexForm !== undefined) {
    // `path` points at the directory holding the conflict so the
    // renderer's `${path}: ${message}` prefix surfaces the parent
    // once and the message names which two forms coexist. The winning
    // file path is implicit (the directory form always wins).
    diagnostic = {
      type: "warning",
      kind: "layer-form-coexistence",
      path: dir,
      message:
        `both ${slot}.ts and ${slot}/index.ts exist; using ` +
        `directory form. Delete ${slot}.ts to remove this warning.`,
    };
  }
  if (indexExists) return { file: indexForm ?? null, diagnostic };
  if (flatExists) return { file: flatForm ?? null, diagnostic };
  return { file: null, diagnostic };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/**
 * Options for {@link loadConfigs} / {@link loadSteeringConfig}.
 *
 * `projectLayerTrusted` carries pi's RESOLVED project-trust decision
 * for the load root: when `false`, the project layer at
 * `<cwd>/.pi/steering/` is skipped and an `info`-class
 * `layer-project-untrusted` diagnostic is emitted (only when a
 * project-layer config candidate exists); the global layer ALWAYS
 * loads. When `undefined` or `true` the gate is inert and today's
 * exact behavior applies. The loader never resolves trust itself —
 * it adopts the caller's decision (bridge captures `ctx.isProjectTrusted()`
 * pre-await; the CLI mirrors pi's non-UI formula).
 */
export type ProjectLayerMode = "trust" | "off" | "add-only";

/**
 * Which machine a load is for.
 *
 * `"laptop"` (the default everywhere) is the author's own machine and
 * carries every rule that is absent, `"laptop"` or `"both"`. `"slice"`
 * is a tenant's slice and carries only the rules marked `"slice"` or
 * `"both"`, and a project's own rules without a mark. The target is a
 * LOAD-time filter, not an evaluation-time check: a rule that does not belong here never enters the merged config,
 * so it cannot fire, cannot shadow and cannot be counted.
 */
export type RuleTarget = "laptop" | "slice";

/**
 * Whether `rule` exists on `target`. A rule with no `where` is a LAPTOP
 * rule (see {@link RuleWhere}): fail-safe by omission. Pass `unmarked` for
 * a layer where it counts as something else, as a project's does.
 *
 * Exported because the release's own check asks the SAME question of the
 * shipped tree that the engine asks at load — one predicate, never a
 * second policy.
 */
export function ruleAppliesTo(
  rule: { readonly where?: RuleWhere },
  target: RuleTarget,
  unmarked: RuleWhere = "laptop",
): boolean {
  const where = rule.where ?? unmarked;
  return where === "both" || where === target;
}

/**
 * Drop the rules this target does not carry, BEFORE the merge.
 *
 * Applied to every layer as it is imported, so a dropped rule:
 *   - cannot shadow a kept rule of the same name from another layer
 *     (no `rule-shadowed` diagnostic — there is nothing to report),
 *   - cannot collide with a kept rule inside its own layer
 *     (no `rule-name-collision`), and
 *   - never reaches the evaluator, the observer universe or an exemption.
 *
 * Both buckets are filtered: a config's `rules` and every plugin's
 * `rules`. A rule the slice must not run is the same rule whichever
 * array declares it, and a plugin that ships only laptop rules keeps its
 * `cliDescriptors` (those route basenames; they fire nothing).
 *
 * Returns `config` itself when nothing is dropped, so a load that drops
 * nothing is byte-identical to the pre-`where` behaviour.
 *
 * `unmarked` is what a rule without a `where` counts as. The global
 * layer travels from one machine to another, so there it is
 * `"laptop"`; a project's rules run where the project is, so
 * {@link loadConfigs} passes `"both"` for them.
 *
 * Exported for the release's bundle check (pc-tenant) and the tests.
 */
export function filterConfigToTarget(
  config: SteeringConfig,
  target: RuleTarget,
  unmarked: RuleWhere = "laptop",
): SteeringConfig {
  const configRules = config.rules;
  const keptConfigRules =
    configRules === undefined
      ? undefined
      : configRules.filter((rule) => ruleAppliesTo(rule, target, unmarked));
  const configRulesDropped =
    configRules !== undefined &&
    keptConfigRules !== undefined &&
    keptConfigRules.length !== configRules.length;

  const configPlugins = config.plugins;
  let pluginsDropped = false;
  const keptPlugins =
    configPlugins === undefined
      ? undefined
      : configPlugins.map((plugin) => {
          const rules = plugin.rules;
          if (rules === undefined) return plugin;
          const kept = rules.filter((rule) =>
            ruleAppliesTo(rule, target, unmarked),
          );
          if (kept.length === rules.length) return plugin;
          pluginsDropped = true;
          return { ...plugin, rules: kept };
        });

  if (!configRulesDropped && !pluginsDropped) return config;
  const filtered = { ...config } as {
    -readonly [K in keyof SteeringConfig]: SteeringConfig[K];
  };
  if (keptConfigRules !== undefined) filtered.rules = keptConfigRules;
  if (keptPlugins !== undefined) filtered.plugins = keptPlugins;
  return filtered;
}

/**
 * One warning per rule whose `where` is no known machine. Such a rule
 * exists on neither, so {@link filterConfigToTarget} drops it: without
 * this, a guard with a typo is off everywhere and nothing says so.
 * TypeScript catches the typo only in a config that is type-checked.
 *
 * `layer`: in a person's own config the warning stops the load, like
 * any other. A project's typo costs only that rule: somebody else may
 * have written it, and the person's own rules go on.
 */
function unknownWhereRules(
  config: SteeringConfig,
  path: string,
  layer: "project" | "global",
): MistypedRule[] {
  const out: MistypedRule[] = [];
  const look = (rules: readonly Rule[] | undefined, plugin?: Plugin): void => {
    const from =
      plugin === undefined ? "" : ` of plugin ${shown(() => plugin.name)}`;
    for (const rule of rules ?? []) {
      // A double comma leaves a hole; the filter skips it too.
      const where: unknown = rule?.where;
      const known = where === "laptop" || where === "slice" || where === "both";
      if (known || where === undefined || where === null) continue;
      const diagnostic: SteeringDiagnostic = {
        type: "warning",
        kind: "rule-where-unknown",
        path,
        message:
          `rule ${shown(() => rule.name)}${from} is off on every machine: its \`where\` is ` +
          `${shown(() => where)}, not "laptop", "slice" or "both"`,
        ...(layer === "project" ? { escalates: false } : {}),
      };
      let name: unknown;
      try {
        name = rule.name;
      } catch {
        // Unreadable, so nothing else can name it either.
      }
      out.push({ name, plugin: plugin?.name, diagnostic });
    }
  };
  look(config.rules);
  for (const plugin of config.plugins ?? []) look(plugin?.rules, plugin);
  return out;
}

/** A rule that {@link unknownWhereRules} found, and what is said about it. */
interface MistypedRule {
  readonly name: unknown;
  /** The plugin that ships it; undefined for a config's own rule. */
  readonly plugin: string | undefined;
  readonly diagnostic: SteeringDiagnostic;
}

/**
 * Keep one typo one fault, and say in that rule's own warning what else
 * it changed:
 *
 *   - An exemption for the rule is off with it, in the config that has
 *     the typo, and in any config when no other rule has that name. Left
 *     in, it would be an `exemption-orphan`, or it would open the
 *     person's own rule of that name, which the project meant to have its
 *     own version of.
 *   - A project's copy of a plugin takes the place of the person's own
 *     copy. When theirs has the rule and nothing else does, theirs goes
 *     into the project's copy: else a typo in a project switches off one
 *     of the person's own rules.
 *
 * `layers` are filtered already and are changed in place; `mistyped`
 * has one list per layer.
 */
function dropWithMistyped(
  layers: SteeringConfig[],
  mistyped: readonly (readonly MistypedRule[])[],
  projectLayers: number,
): void {
  const kept = layers.map(ruleNamesOf);
  const keptAnywhere = new Set<unknown>(kept.flatMap((names) => [...names]));
  const said = new Set<SteeringDiagnostic>();
  for (const [i, layer] of layers.entries()) {
    const off = new Map<unknown, SteeringDiagnostic>();
    for (const [from, rules] of mistyped.entries()) {
      for (const { name, diagnostic } of rules) {
        const stays = from === i ? kept[i]?.has(name) : keptAnywhere.has(name);
        if (name !== undefined && !stays) off.set(name, diagnostic);
      }
    }
    if (off.size === 0) continue;
    // Itself when nothing goes, so that a config without such an
    // exemption is not touched.
    const without = <T extends { exemptions?: readonly Exemption[] }>(
      holder: T,
    ): T => {
      const all = [...(holder?.exemptions ?? [])];
      const left = all.filter((exemption) => {
        const diagnostic = off.get(exemption?.rule);
        if (diagnostic !== undefined) said.add(diagnostic);
        return diagnostic === undefined;
      });
      return left.length === all.length
        ? holder
        : changed(holder, { exemptions: left } as unknown as Partial<T>);
    };
    const plugins = layer.plugins?.map((plugin) => without(plugin));
    const same = plugins?.every((plugin, at) => plugin === layer.plugins?.[at]);
    layers[i] = without(
      plugins === undefined || same ? layer : changed(layer, { plugins }),
    );
  }
  for (const diagnostic of said) {
    diagnostic.message += "; the exemption for it is off too";
  }

  const own = layers.slice(projectLayers).flatMap((l) => l.plugins ?? []);
  for (let i = 0; i < projectLayers; i++) {
    for (const { name, plugin, diagnostic } of mistyped[i] ?? []) {
      const theirs = own.find((p) => p.name === plugin);
      const rule = theirs?.rules?.find((one) => one.name === name);
      const layer = layers[i] as SteeringConfig;
      const at = layer.plugins?.findIndex((p) => p.name === plugin) ?? -1;
      const copy = layer.plugins?.[at];
      if (!theirs || !rule || !copy) continue;
      // What is on after the merge: the first of a name, unless it is off.
      const off = new Set(mergeStringUnion(layers, "disabledPlugins"));
      if (off.has(copy.name)) continue;
      const on = new Map<string, Plugin>();
      for (const one of layers.flatMap((l) => l.plugins ?? [])) {
        if (!off.has(one.name) && !on.has(one.name)) on.set(one.name, one);
      }
      const holders = [...layers, ...on.values()];
      if (holders.some((h) => h.rules?.some((r) => r?.name === name))) continue;
      const plugins = [...(layer.plugins ?? [])];
      plugins[at] = withRuleOf(copy, theirs, rule, [...on.values()], layers);
      layers[i] = changed(layer, { plugins });
      diagnostic.message += "; your own version of it is used instead";
    }
  }
}

/**
 * `copy` with `rule` of the plugin `theirs`, and with the parts of
 * `theirs` the rule may need: those that none of the plugins that are
 * `on` has, `copy` included, so that none of them can clash.
 */
function withRuleOf(
  copy: Plugin,
  theirs: Plugin,
  rule: Rule,
  on: readonly Plugin[],
  layers: readonly SteeringConfig[],
): Plugin {
  const plus = <T>(
    part: (plugin: Plugin) => Record<string, T> | undefined,
  ): Record<string, T> => {
    const taken = new Set(on.flatMap((p) => Object.keys(part(p) ?? {})));
    const missing = Object.entries(part(theirs) ?? {}).filter(
      ([key]) => !taken.has(key),
    );
    return { ...part(copy), ...Object.fromEntries(missing) };
  };
  const observers = new Set(
    [...layers, ...on].flatMap((l) => (l.observers ?? []).map((o) => o.name)),
  );
  const trackers = plus((plugin) => plugin.trackers);
  const known = new Set<string>([
    ...EVALUATOR_BUILTIN_TRACKERS,
    ...[...on, { trackers }].flatMap((p) => Object.keys(p.trackers ?? {})),
  ]);
  // Several plugins may extend one tracker, so here only the copy counts.
  const trackerExtensions = { ...copy.trackerExtensions };
  for (const [tracker, own] of Object.entries(theirs.trackerExtensions ?? {})) {
    if (!known.has(tracker)) continue;
    trackerExtensions[tracker] = { ...own, ...trackerExtensions[tracker] };
  }
  return changed(copy, {
    rules: [...(copy.rules ?? []), rule],
    exemptions: [
      ...(copy.exemptions ?? []),
      ...[...(theirs.exemptions ?? [])].filter((e) => e?.rule === rule.name),
    ],
    observers: [
      ...(copy.observers ?? []),
      ...(theirs.observers ?? []).filter((one) => !observers.has(one.name)),
    ],
    predicates: plus((plugin) => plugin.predicates),
    trackers,
    cliDescriptors: plus((plugin) => plugin.cliDescriptors),
    trackerExtensions,
  });
}

/** `value` with some fields replaced. What it inherits stays: a config may be an instance of a class. */
function changed<T extends object>(value: T, fields: Partial<T>): T {
  return Object.create(Object.getPrototypeOf(value), {
    ...Object.getOwnPropertyDescriptors(value),
    ...Object.getOwnPropertyDescriptors(fields),
  }) as T;
}

/** The names of a config's rules, those of its plugins included. */
function ruleNamesOf(config: SteeringConfig): Set<unknown> {
  const plugins = config.plugins ?? [];
  return new Set(
    [config.rules, ...plugins.map((plugin) => plugin?.rules)].flatMap((rules) =>
      (rules ?? []).map((rule) => rule?.name),
    ),
  );
}

/**
 * A config's own value in a message. A project may be somebody else's, so
 * it is short and on one line, nothing in it can redraw a terminal, and a
 * value that throws when it is read stops nothing.
 */
function shown(read: () => unknown): string {
  let value: unknown;
  try {
    value = read();
  } catch {
    return "(unreadable)";
  }
  if (typeof value !== "string") return `(${typeof value})`;
  const text = JSON.stringify(value.slice(0, 60)).replace(
    /[\p{C}\p{Zl}\p{Zp}]/gu,
    "?",
  );
  return value.length > 60 ? `${text}…` : text;
}

/**
 * Sanitize a project layer against the root layer for "add-only".
 *
 * What a project layer can do to the base, and what this refuses to carry
 * over:
 *   - a rule with a base rule's NAME (the merge is first-wins, so the
 *     project's copy would replace it);
 *   - a plugin with a base plugin's NAME, or one that redefines a base
 *     predicate key (it would replace the handler the base's rules call);
 *   - disabledRules / disabledPlugins entries that name a base rule or
 *     plugin (the merge unions them, so the base would be switched off
 *     from a file an agent can write);
 *   - an exemption whose target is a base rule (it would carve the base
 *     out for whatever condition the project names).
 *
 * Everything else in the project layer is the ADD path and is kept: its
 * own rules, plugins, predicates, exemptions and disabled entries. A
 * clash is not an error — the session keeps running with the base — so
 * each one is one info-class diagnostic, and a layer with no clash is
 * returned untouched.
 */
function addOnlyProjectLayer(
  project: SteeringConfig,
  base: SteeringConfig,
  diagnostics: SteeringDiagnostic[],
  path: string,
): SteeringConfig {
  const baseRuleNames = new Set<string>();
  const basePluginNames = new Set<string>();
  const basePredicateKeys = new Set<string>();
  for (const rule of base.rules ?? []) baseRuleNames.add(rule.name);
  for (const plugin of base.plugins ?? []) {
    basePluginNames.add(plugin.name);
    for (const rule of plugin.rules ?? []) baseRuleNames.add(rule.name);
    for (const key of Object.keys(plugin.predicates ?? {})) {
      basePredicateKeys.add(key);
    }
  }

  let changed = false;
  const ignore = (what: string): void => {
    diagnostics.push({
      type: "info",
      kind: "layer-project-add-only",
      path,
      message:
        "project layer may only add rules here: " +
        what +
        " already belongs to the base, so the base's stays on and the project's is ignored",
    });
    changed = true;
  };

  const rules = project.rules?.filter((rule) => {
    if (!baseRuleNames.has(rule.name)) return true;
    ignore('rule "' + rule.name + '"');
    return false;
  });

  const plugins = project.plugins
    ?.filter((plugin) => {
      if (basePluginNames.has(plugin.name)) {
        ignore('plugin "' + plugin.name + '"');
        return false;
      }
      const collateral = Object.keys(plugin.predicates ?? {}).filter((key) =>
        basePredicateKeys.has(key),
      );
      if (collateral.length > 0) {
        ignore(
          'plugin "' +
            plugin.name +
            '" (it redefines the base predicate ' +
            collateral.map((key) => '"' + key + '"').join(", ") +
            ")",
        );
        return false;
      }
      return true;
    })
    .map((plugin) => {
      if (plugin.rules === undefined) return plugin;
      const kept = plugin.rules.filter((rule) => {
        if (!baseRuleNames.has(rule.name)) return true;
        ignore('rule "' + rule.name + '"');
        return false;
      });
      return kept.length === plugin.rules.length
        ? plugin
        : ({ ...plugin, rules: kept } as Plugin);
    });

  const disabledRules = project.disabledRules?.filter((name) => {
    if (!baseRuleNames.has(name)) return true;
    ignore('disabledRules entry "' + name + '"');
    return false;
  });
  const disabledPlugins = project.disabledPlugins?.filter((name) => {
    if (!basePluginNames.has(name)) return true;
    ignore('disabledPlugins entry "' + name + '"');
    return false;
  });
  const exemptions = project.exemptions?.filter((exemption) => {
    if (!baseRuleNames.has(exemption.rule)) return true;
    ignore('exemption for "' + exemption.rule + '"');
    return false;
  });

  if (!changed) return project;
  // The spread cannot be the whole answer: `...project` still carries the
  // entries this mode just ignored, so each emptied list is deleted from
  // the copy first. An absent list and an empty one are the same policy,
  // and absent is the shape a reader expects.
  const next = { ...project } as {
    -readonly [K in keyof SteeringConfig]: SteeringConfig[K];
  };
  delete next.disabledRules;
  delete next.disabledPlugins;
  delete next.exemptions;
  if (project.rules !== undefined) next.rules = rules ?? [];
  if (project.plugins !== undefined) next.plugins = plugins ?? [];
  if (disabledRules !== undefined && disabledRules.length > 0) {
    next.disabledRules = disabledRules;
  }
  if (disabledPlugins !== undefined && disabledPlugins.length > 0) {
    next.disabledPlugins = disabledPlugins;
  }
  if (exemptions !== undefined && exemptions.length > 0) {
    next.exemptions = exemptions;
  }
  return next;
}

export interface LoadConfigsOptions {
  projectLayerTrusted?: boolean;
  /**
   * Configs the host has already loaded (see `loadSealedConfig`),
   * inner-first. They take the place of the project layer: nothing under
   * `<cwd>/.pi/steering` is read or probed, and an empty list means "no
   * such layer". Only the source changes: the trust decision and
   * {@link LoadConfigsOptions.projectLayer} apply to them as they do to
   * the file, so an untrusted project or `"off"` leaves them out, and
   * `"add-only"` holds each of them to adding.
   */
  loadedLayers?: readonly SteeringConfig[];
  /**
   * Directory holding the root layer's `steering/` slot (defaults to
   * {@link resolveAgentDir}: `$PI_CODING_AGENT_DIR` or
   * `~/.pi/agent`). A slice host points this at the root-owned
   * release copy instead of the tenant-writable agent dir.
   */
  agentDir?: string;
  /**
   * How the folder's own `<cwd>/.pi/steering` layer is treated.
   * `"trust"` (default) loads it only when trusted, as pi does;
   * `"off"` never reads or probes it (slice v1). One place owns this
   * decision so the CLI, bb and Roam agree on how cwd changes the rules.
   *
   * `"add-only"` is for a host whose agents write the folder unattended:
   * the folder may ADD rules, but a project rule, plugin, predicate,
   * exemption or disabledRules entry that names one of the root layer's
   * is IGNORED (one plain info line each), so the base rule stays on.
   * The CLI never sets it, on a slice either: there a project layer may
   * still shadow, which is the author's own customization path.
   */
  projectLayer?: ProjectLayerMode;
  /**
   * Which machine this load is for: `"laptop"` (default) or `"slice"`.
   * Filters each layer's rules before the merge — see
   * {@link RuleTarget} and {@link filterConfigToTarget}. The CLI adapter
   * defaults to `"laptop"`; the slice entries (pc-agentd, Roam, and a
   * slice's CLI through `PC_STEERING_TARGET=slice`) pass `"slice"`.
   */
  target?: RuleTarget;
}

/**
 * The folder logic: which rule layers exist for a session, given its
 * working folder and trust decision. This is the ONE function the CLI,
 * pc-agentd and Pi Roam call to decide how `cwd` changes the rules —
 * the adapters do not each re-implement a layer policy.
 *
 * `globalDir` is the directory whose `steering/` slot is the root
 * layer (the signed release copy on a slice, the agent dir on the
 * laptop). `projectDir` is the folder's own slot; `projectLayerEnabled`
 * is false when the mode is `"off"` or the folder is untrusted, and
 * `projectLayerOff` distinguishes "mode off" (no probe at all) from
 * "untrusted" (the loader reports a project layer was skipped).
 */
export function resolveRuleLayers(
  input: { readonly cwd: string; readonly isTrusted?: boolean },
  opts?: {
    readonly agentDir?: string;
    readonly projectLayer?: ProjectLayerMode;
    readonly target?: RuleTarget;
  },
): {
  readonly mode: ProjectLayerMode;
  readonly globalDir: string;
  readonly projectDir: string;
  readonly projectLayerEnabled: boolean;
  readonly projectLayerOff: boolean;
  readonly target: RuleTarget;
} {
  const mode = opts?.projectLayer ?? "trust";
  const projectLayerOff = mode === "off";
  return {
    mode,
    globalDir: opts?.agentDir ?? resolveAgentDir(),
    projectDir: join(input.cwd, ".pi", "steering"),
    projectLayerEnabled: !projectLayerOff && input.isTrusted !== false,
    projectLayerOff,
    target: opts?.target ?? "laptop",
  };
}

/**
 * jiti's id-relative default cache resolution (prepareCacheDir) treats
 * the instance id as a directory: for a file id like `<pkg>/src/loader.ts`
 * it probes `<pkg>/src/node_modules` (never exists) and silently falls
 * back to `${tmpdir}/jiti` — volatile (wiped on reboot → every pi
 * process re-pays the ~1.2s cold transpile once), machine-wide shared
 * and unbounded. Pin to the package's own `node_modules/.cache/jiti`
 * when the package has a node_modules dir; fall back to jiti's default
 * otherwise (status quo).
 *
 * Exported for tests — not part of the library's public API.
 */
export function resolveJitiCacheDir(moduleUrl: string): string | true {
  if (!moduleUrl.startsWith("file://")) return true;
  const pkgRoot = dirname(dirname(fileURLToPath(moduleUrl)));
  const nm = join(pkgRoot, "node_modules");
  try {
    if (!existsSync(nm)) return true; // never create a stray node_modules
    const dir = join(nm, ".cache", "jiti");
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return dir;
  } catch {
    return true; // read-only pnpm store etc. → jiti default (tmpdir), same as today
  }
}
const JITI_CACHE_DIR = resolveJitiCacheDir(import.meta.url);

const PACKAGE = "@cad0p/pi-steering";

/**
 * This package's own files by the names a config imports them under, read
 * from its package.json's `exports`: `dist` when it is built, else
 * `src`. Empty when the engine runs outside its package (bundled into
 * another file).
 */
function ownModules(moduleUrl: string): Record<string, string> {
  if (!moduleUrl.startsWith("file://")) return {};
  const pkgRoot = dirname(dirname(fileURLToPath(moduleUrl)));
  const manifest = join(pkgRoot, "package.json");
  if (!existsSync(manifest)) return {};
  const { name, exports } = JSON.parse(readFileSync(manifest, "utf8")) as {
    name?: string;
    exports: Record<string, { import: string }>;
  };
  if (name !== PACKAGE) return {};
  return Object.fromEntries(
    Object.entries(exports).map(([subpath, target]) => {
      const built = join(pkgRoot, target.import);
      const source = target.import
        .replace("./dist/", "./src/")
        .replace(/\.js$/, ".ts");
      return [
        PACKAGE + subpath.slice(1),
        existsSync(built) ? built : join(pkgRoot, source),
      ];
    }),
  );
}

/**
 * Load a single config file (via jiti `evalModule`) and return its
 * default export. The module MUST `export default` a
 * {@link SteeringConfig} object — the loader does not accept
 * module-namespace imports as a fallback, to keep the authoring
 * contract unambiguous.
 *
 * Throws a scoped error when the import fails, when the module has no
 * default export, or when the default export isn't a plain object —
 * the caller surfaces these per-layer without bringing the whole
 * session down (a single bad layer shouldn't nuke the engine).
 *
 * Reload contract: a FRESH jiti instance is created per call (the
 * per-instance parent cache starts empty, so nothing leaks between
 * loads), and `moduleCache: false` keeps jiti from registering
 * anything in `require.cache` — every load re-reads and re-evaluates
 * the file from disk, INCLUDING everything the config transitively
 * imports (sibling `.ts` / `.js` files, `node_modules` plugins).
 * `fsCache` is a source-level cache only (transformed output, keyed
 * by content hash) — it never affects reload semantics. The source
 * string is evaluated fresh each call, so a failed load never
 * poisons subsequent loads. Cache location contract: the directory
 * is pinned to `<pkgRoot>/node_modules/.cache/jiti` when the package
 * has a writable `node_modules` dir (see
 * {@link resolveJitiCacheDir}), else jiti's default `${tmpdir}/jiti`
 * fallback. The option is passed explicitly, so `JITI_FS_CACHE` env
 * defaults are overridden either way — unchanged from before (the
 * loader already passed `fsCache: true` explicitly; jiti's option
 * merge gives userOptions precedence over env defaults).
 *
 * `async: true` is passed explicitly to `evalModule`: it wraps the
 * module in an async function, so top-level `await` and dynamic
 * `import()` inside configs work, and `evalModule` returns a Promise
 * (hence the `await` below).
 *
 * jiti's default `interopDefault: true` wraps the module namespace in
 * an interop Proxy, so NEITHER `"default" in mod` NOR `mod.default`
 * reliably detects a real default export. The proxy's `get` trap
 * falls back to the namespace (or a `{ default: … }` wrapper)
 * whenever the real default is nullish, so `mod.default` is never
 * `undefined`; and `in` falls through to the raw exports object,
 * which OWNS a `default` key even for `export default undefined`.
 * The only reliable signal is the own-property descriptor probe
 * in {@link configFromModule} (`Object.getOwnPropertyDescriptor`): it
 * bypasses the proxy's traps, sees the raw exports object, and yields `value: undefined`
 * exactly when the source default is `undefined` (`export default
 * null` throws inside evalModule before this guard runs).
 *
 * A config imports `defineConfig` from this package, and mostly has no
 * copy of it: `pi install` and `pi-roam plugin install` put the package
 * in a folder of their own, not above the project. So when nothing is
 * found from the config's place, this package's own files answer
 * ({@link ownModules}). A copy installed there keeps being used.
 */
async function importConfigFile(path: string): Promise<SteeringConfig> {
  // Fresh instance per load: per-instance parentCache is empty, and
  // moduleCache: false keeps jiti from registering anything in
  // require.cache — every load re-reads + re-evaluates from disk,
  // including everything the config transitively imports.
  const options = { moduleCache: false, fsCache: JITI_CACHE_DIR };
  let jiti = createJiti(import.meta.url, options);
  const installed = jiti.esmResolve(PACKAGE, {
    parentURL: pathToFileURL(resolve(path)),
    try: true,
  });
  if (installed === undefined) {
    jiti = createJiti(import.meta.url, {
      ...options,
      alias: ownModules(import.meta.url),
    });
  }
  const source = readFileSync(path, "utf8");
  // async: true → async wrapper: top-level await + dynamic import()
  // inside configs work; evalModule returns a Promise<module namespace>.
  const mod = (await jiti.evalModule(source, {
    // jiti takes no relative name, and PI_CODING_AGENT_DIR may be one.
    filename: resolve(path),
    async: true,
  })) as object;
  return configFromModule(mod);
}

/**
 * The default export of an evaluated config module, or a throw that says
 * what is wrong with it. Shared with `sealed.ts`, so a config means the
 * same thing whichever way it was loaded.
 */
export function configFromModule(mod: object): SteeringConfig {
  // Probe the own property descriptor instead of `"default" in mod`
  // or `mod.default`: jiti's interop wrapper (interopDefault: true)
  // is a Proxy whose `get` trap fabricates a non-`undefined` value
  // for nullish real defaults — `export default undefined` yields an
  // object and a named-exports-only module yields the namespace, so
  // the bare checks would never fire and the module would silently
  // load as a config. `in` is no better: it falls through to the raw
  // exports object, which DOES own a `default` key for `export
  // default undefined`. The descriptor (which bypasses the proxy's
  // traps) is the only signal that sees the raw exports object AND
  // the true value of its `default` key.
  const defaultDesc = Object.getOwnPropertyDescriptor(mod, "default");
  if (defaultDesc === undefined || defaultDesc.value === undefined) {
    // Path is intentionally omitted from the message; the caller wraps
    // this throw in a `layer-import-failed` diagnostic whose own `path`
    // field is the single source of truth for the file location.
    throw new Error(
      "config file must have a default export. Use " +
        "`export default { ... } satisfies SteeringConfig` or " +
        "`export default defineConfig({ ... })`.",
    );
  }
  const candidate = defaultDesc.value;
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    Array.isArray(candidate)
  ) {
    throw new Error(
      `config file default export must be a SteeringConfig object, ` +
        `got ${Array.isArray(candidate) ? "array" : typeof candidate}.`,
    );
  }
  return candidate as SteeringConfig;
}

/**
 * Load the two fixed config layers for `cwd`: the project layer at
 * `<cwd>/.pi/steering/` (or `.pi/steering.ts`) and the global layer
 * at `<agentDir>/steering/` (see {@link resolveAgentDir}). Returns
 * the layers INNER-FIRST (project first, then global; caller passes
 * to {@link buildConfig}, which expects inner-first so early entries
 * take precedence on collisions).
 *
 * Trust gate: when `opts.projectLayerTrusted === false`, the project
 * layer is SKIPPED entirely — no candidate scan beyond the
 * `existsSync` probe, no stray-file scan, no coexistence diagnostic,
 * no import (the gate precedes jiti eval, the loader's only
 * code-execution surface). An `info`-class `layer-project-untrusted`
 * diagnostic is emitted only when a project-layer config candidate
 * exists (`findConfigFile(cwd, ".pi/steering").file !== null`), so
 * an untrusted project without one produces no noise. The global
 * layer loads unconditionally in every case. `projectLayerTrusted`
 * undefined or `true` → exact pre-gate behavior.
 *
 * Issues encountered along the way (per-layer import failure, dual
 * form coexistence, stray non-`.ts` file under the layer directory)
 * surface as structured {@link SteeringDiagnostic} entries on the
 * returned object. The loader does not log to `console.warn` directly
 * — the bridge runtime owns the policy decision (throw vs. log) once
 * it has collected diagnostics from every source.
 *
 * File identity: when both layers reach the same file (by realpath),
 * it is imported once, as the global layer, and the project layer is
 * left out silently. That happens with a global layer symlinked to the
 * project layer's directory, a `PI_CODING_AGENT_DIR` pointing inside
 * the checkout, or a shared `steering/` directory. Importing it twice
 * would register its plugins and rules twice under the same names.
 * It has to be the global one that stays: a config's relative imports
 * resolve from the path it was reached by, so a project's link to the
 * global file would pull in the project's files in place of the
 * person's own.
 */
export async function loadConfigs(
  cwd: string,
  opts?: LoadConfigsOptions,
): Promise<{
  layers: SteeringConfig[];
  diagnostics: SteeringDiagnostic[];
  /** How many of `layers`, from the first, are the project's. */
  projectLayers: number;
}> {
  const layers: SteeringConfig[] = [];
  const diagnostics: SteeringDiagnostic[] = [];
  const mistyped: MistypedRule[][] = [];
  const plan = resolveRuleLayers(
    {
      cwd,
      ...(opts?.projectLayerTrusted !== undefined
        ? { isTrusted: opts.projectLayerTrusted }
        : {}),
    },
    {
      ...(opts?.agentDir !== undefined ? { agentDir: opts.agentDir } : {}),
      ...(opts?.projectLayer !== undefined
        ? { projectLayer: opts.projectLayer }
        : {}),
      ...(opts?.target !== undefined ? { target: opts.target } : {}),
    },
  );
  const target = plan.target;
  const given = opts?.loadedLayers;
  // An open process keeps the rules it started with across an update.
  const globalDir = sessionAgentDir(plan.globalDir);
  let projectLayers = 0;
  if (plan.projectLayerOff) {
    // Mode "off": the project layer is never probed, read or diagnosed
    // (slice v1: the rules come from the root layer only).
  } else if (!plan.projectLayerEnabled) {
    // Gate: nothing of the project layer is inspected beyond the
    // candidate probe — no stray scan, no coexistence diagnostic,
    // no import. The coexistence diagnostic is intentionally NOT
    // produced when untrusted (accepted, documented).
    const hasProjectLayer =
      given !== undefined
        ? given.length > 0
        : findConfigFile(cwd, ".pi/steering").file !== null;
    if (hasProjectLayer) {
      diagnostics.push({
        type: "info",
        kind: "layer-project-untrusted",
        path: join(cwd, ".pi", "steering"),
        message:
          "project layer skipped (project untrusted); global layer still applies",
      });
    }
  } else {
    if (given !== undefined) {
      for (const config of given) {
        const found = unknownWhereRules(
          config,
          join(cwd, ".pi", "steering"),
          "project",
        );
        diagnostics.push(...found.map((rule) => rule.diagnostic));
        layers.push(filterConfigToTarget(config, target, "both"));
        mistyped.push(found);
      }
    } else if (!sameConfigFile(cwd, globalDir)) {
      await loadLayer(
        cwd,
        ".pi/steering",
        layers,
        mistyped,
        diagnostics,
        target,
        "project",
      );
    }
    projectLayers = layers.length;
  }
  const projectDiagnostics = diagnostics.length;
  await loadLayer(
    globalDir,
    "steering",
    layers,
    mistyped,
    diagnostics,
    target,
    "global",
  );
  if (mistyped.some((rules) => rules.length > 0)) {
    dropWithMistyped(layers, mistyped, projectLayers);
  }
  const strict = strictnessOf(layers, projectLayers);
  if (strict.differ) {
    for (const [i, d] of diagnostics.entries()) {
      const strictHere = i < projectDiagnostics ? strict.project : strict.own;
      if (d.type === "warning" && !strictHere) d.escalates = false;
    }
  }
  // Add-only: the project layer keeps only what the
  // root layer does not already name. Applied AFTER both imports and
  // BEFORE the merge, so a clash never reaches buildConfig — the base
  // rule and plugin stay, and the attempt leaves one plain info line.
  if (plan.mode === "add-only" && layers.length > projectLayers) {
    const base = layers[projectLayers] as SteeringConfig;
    for (let i = 0; i < projectLayers; i++) {
      layers[i] = addOnlyProjectLayer(
        layers[i] as SteeringConfig,
        base,
        diagnostics,
        join(cwd, ".pi", "steering"),
      );
    }
  }
  return { layers, diagnostics, projectLayers };
}

/**
 * Whether warnings stop the load: `own` for those about the person's own
 * config, which only that config decides, and `project` for those about a
 * project's, where the project's word counts first. `differ` is false
 * when one answer does for both.
 */
export function strictnessOf(
  layers: readonly SteeringConfig[],
  projectLayers: number,
): { own: boolean; project: boolean; differ: boolean } {
  const own =
    mergeBool(layers.slice(projectLayers), "failOnWarnings") !== false;
  const project =
    mergeBool(layers.slice(0, projectLayers), "failOnWarnings") ?? own;
  return { own, project, differ: own !== project };
}

/** Whether the project layer and the global layer are one file on disk. */
function sameConfigFile(cwd: string, globalDir: string): boolean {
  const project = findConfigFile(cwd, ".pi/steering").file;
  const global = findConfigFile(globalDir, "steering").file;
  if (project === null || global === null) return false;
  try {
    return realpathSync(project) === realpathSync(global);
  } catch {
    // Unlinked since the probe: each layer then loads, or fails, by itself.
    return false;
  }
}

/**
 * Load a single layer: `slot` under `dir` (candidate file discovery,
 * coexistence diagnostic, stray-file scan, dynamic import). Shared by
 * the project layer (`cwd` + `.pi/steering`) and the global layer
 * (`agentDir` + `steering`).
 *
 * A file that can't be imported is an error in both layers, never a
 * warning: `failOnWarnings: false` in one layer's file would then let
 * a session run without the other's rules, with one line on stderr.
 */
async function loadLayer(
  dir: string,
  slot: string,
  layers: SteeringConfig[],
  mistyped: MistypedRule[][],
  diagnostics: SteeringDiagnostic[],
  target: RuleTarget,
  layer: "project" | "global",
): Promise<void> {
  const { file, diagnostic } = findConfigFile(dir, slot);
  if (file === null) {
    if (diagnostic !== null) diagnostics.push(diagnostic);
    // Surface stray files under `<slot>/` that the loader won't pick
    // up. Only check when the directory exists but has no `index.ts`
    // — otherwise a project without any steering directory would
    // emit noise.
    const slotDir = join(dir, slot);
    if (existsSync(slotDir)) {
      for (const stray of unexpectedFilesUnderSteering(dir, slot)) {
        diagnostics.push({
          type: "warning",
          kind: "layer-stray-file",
          path: stray,
          message: `ignoring non-.ts file under ${slot}/`,
        });
      }
    }
    return;
  }
  if (diagnostic !== null) diagnostics.push(diagnostic);
  try {
    // Per-layer target filter, BEFORE the merge: what this machine does
    // not carry never exists for the merger, so it cannot shadow a kept
    // rule or raise a name collision (see filterConfigToTarget).
    const config = await importConfigFile(file);
    const found = unknownWhereRules(config, file, layer);
    diagnostics.push(...found.map((rule) => rule.diagnostic));
    const unmarked = layer === "project" ? "both" : "laptop";
    layers.push(filterConfigToTarget(config, target, unmarked));
    mistyped.push(found);
  } catch (err) {
    // Use err.message to drop the `Error: ` class prefix; native
    // runtime errors (jiti syntax errors) may embed their path inside
    // the message and we accept that duplication.
    const body = err instanceof Error ? err.message : String(err);
    diagnostics.push({
      type: "error",
      kind: "layer-import-failed",
      path: file,
      message: `failed to import: ${body}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

/**
 * Collect plugins across layers, recording a diagnostic for each
 * duplicate plugin name. First-registered wins (inner layer is first —
 * matches pi's project-local → global convention).
 *
 * Two shapes, deliberately different severities:
 *   - CROSS-LAYER duplicate (the project layer and the global layer
 *     both register `name`): a warning with `escalates: false`. The
 *     inner copy runs, the outer is dropped, and the engine keeps
 *     going — strict mode must never turn "the same plugin is declared
 *     twice" into a session with no steering at all. This is the
 *     documented shadowing path, and the shape a shared plugin file
 *     imported by both layers produces.
 *   - WITHIN-LAYER duplicate (one config lists `name` twice): an
 *     authoring mistake, so the warning keeps its escalating
 *     severity.
 *
 * The caller is responsible for unioning `config.disabledPlugins`
 * across layers and passing the result as `disabledPlugins` (see
 * `buildConfig`). Plugins whose name appears in the supplied set are
 * still merged into the output (so downstream surfaces like
 * `pi-steering list` can render them tagged as disabled), but they're
 * EXEMPT from collision detection. A user resolving a duplicate-plugin
 * warning by adding the plugin to `disabledPlugins` should see the
 * warning go away in the same config edit; detect-then-disable would
 * still surface the warning even though the disable already settled
 * the conflict.
 */
function mergePlugins(
  layers: readonly SteeringConfig[],
  disabledPlugins: ReadonlySet<string>,
  diagnostics: SteeringDiagnostic[],
): Plugin[] {
  const seen = new Set<string>();
  const out: Plugin[] = [];
  for (const layer of layers) {
    if (!layer.plugins) continue;
    const seenInLayer = new Set<string>();
    for (const plugin of layer.plugins) {
      const duplicateInLayer = seenInLayer.has(plugin.name);
      seenInLayer.add(plugin.name);
      if (seen.has(plugin.name)) {
        if (!disabledPlugins.has(plugin.name)) {
          diagnostics.push(
            duplicateInLayer
              ? {
                  type: "warning",
                  kind: "plugin-name-collision",
                  message:
                    `duplicate plugin "${plugin.name}" within a single ` +
                    "config layer; keeping the first-registered entry.",
                }
              : {
                  type: "warning",
                  kind: "plugin-name-collision",
                  // Documented shadowing, not an authoring mistake: the
                  // inner copy runs, the engine keeps running.
                  escalates: false,
                  message:
                    `duplicate plugin "${plugin.name}"; the inner (project) ` +
                    "copy is used and the outer one is ignored.",
                },
          );
        }
        continue;
      }
      seen.add(plugin.name);
      out.push(plugin);
    }
  }
  return out;
}

/**
 * Merge rules across layers — inner layer's rule name overrides outer.
 * Declaration order within a layer is preserved; cross-layer order is
 * "first layer that mentions a given rule name wins for its slot".
 *
 * Records a diagnostic on duplicate names WITHIN a single layer
 * (authoring mistake, escalating) — mirrors {@link mergeObservers}.
 * Cross-layer shadowing records `rule-shadowed` with
 * `escalates: false`: the inner declaration is the one that runs,
 * which is the documented customization path, so it is reported
 * without ever being fatal.
 *
 * Disabled rules are merged but exempt from collision detection (see
 * {@link mergePlugins} for rationale).
 */
function mergeRules(
  layers: readonly SteeringConfig[],
  disabledRules: ReadonlySet<string>,
  diagnostics: SteeringDiagnostic[],
): Rule[] {
  const byName = new Map<string, Rule>();
  for (const layer of layers) {
    if (!layer.rules) continue;
    const seenInLayer = new Set<string>();
    for (const rule of layer.rules) {
      if (seenInLayer.has(rule.name)) {
        if (!disabledRules.has(rule.name)) {
          diagnostics.push({
            type: "warning",
            kind: "rule-name-collision",
            message:
              `duplicate rule "${rule.name}" within single config layer; ` +
              "keeping first, dropping subsequent",
          });
        }
        continue;
      }
      seenInLayer.add(rule.name);
      if (byName.has(rule.name)) {
        // Cross-layer: the inner declaration already claimed the slot
        // and is the one that runs. Reported, never escalated.
        if (!disabledRules.has(rule.name)) {
          diagnostics.push({
            type: "warning",
            kind: "rule-shadowed",
            escalates: false,
            message:
              `rule "${rule.name}" is declared by both layers; the inner ` +
              "(project) declaration is the one that runs, the outer one " +
              "is ignored.",
          });
        }
        continue;
      }
      byName.set(rule.name, rule);
    }
  }
  return [...byName.values()];
}

/**
 * Merge observers across layers — inner layer's observer name
 * overrides outer. Records a diagnostic on duplicate names WITHIN a
 * single layer (authoring mistake, escalating); cross-layer shadowing
 * records `observer-shadowed` with `escalates: false` — the inner
 * observer is the one that runs, reported without being fatal.
 */
function mergeObservers(
  layers: readonly SteeringConfig[],
  diagnostics: SteeringDiagnostic[],
): Observer[] {
  const byName = new Map<string, Observer>();
  for (const layer of layers) {
    if (!layer.observers) continue;
    const seenInLayer = new Set<string>();
    for (const obs of layer.observers) {
      if (seenInLayer.has(obs.name)) {
        diagnostics.push({
          type: "warning",
          kind: "observer-name-collision",
          message: `duplicate observer "${obs.name}"; keeping first-registered entry.`,
        });
        continue;
      }
      seenInLayer.add(obs.name);
      if (byName.has(obs.name)) {
        diagnostics.push({
          type: "warning",
          kind: "observer-shadowed",
          escalates: false,
          message:
            `observer "${obs.name}" is declared by both layers; the inner ` +
            "(project) declaration is the one that runs, the outer one " +
            "is ignored.",
        });
        continue;
      }
      byName.set(obs.name, obs);
    }
  }
  return [...byName.values()];
}

/**
 * Merge simple string-list fields (`disabledRules`, `disabledPlugins`)
 * as a union across layers. Preserves first-seen order for deterministic
 * output in tests.
 */
function mergeStringUnion(
  layers: readonly SteeringConfig[],
  key: "disabledRules" | "disabledPlugins",
): string[] | undefined {
  const seen = new Set<string>();
  let any = false;
  for (const layer of layers) {
    const list = layer[key];
    if (list === undefined) continue;
    any = true;
    for (const item of list) seen.add(item);
  }
  return any ? [...seen] : undefined;
}

/**
 * Merge config-layer exemptions as a UNION across layers — no
 * inner-wins (unlike rules / plugins / observers, which override by
 * name). Every layer's carve-outs apply; per-rule OR-ing happens at
 * evaluation time.
 *
 * Declaration order is preserved (inner-first, then outer) for
 * deterministic output in tests. Duplicates are intentionally NOT
 * deduped: the registry has no collision concept, and evaluation is
 * idempotent under duplicates.
 */
function mergeExemptions(
  layers: readonly SteeringConfig[],
): Exemption[] | undefined {
  const out: Exemption[] = [];
  for (const layer of layers) {
    if (!layer.exemptions) continue;
    out.push(...layer.exemptions);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Inner-wins boolean merge over the inner-first layers. Walks
 * left-to-right (inner-first); returns the first explicit boolean or
 * `undefined`. Used by `buildConfig` and the session runtime for the
 * inner-wins boolean fields. Internal — not in the package's
 * `exports` surface.
 */
export function mergeBool(
  layers: readonly SteeringConfig[],
  key: "defaultNoOverride" | "failOnWarnings",
): boolean | undefined {
  for (const layer of layers) {
    const v = layer[key];
    if (typeof v === "boolean") return v;
  }
  return undefined;
}

/**
 * Detect plugins registering a tracker under the same name and push
 * an error-class diagnostic for each collision. Two plugins claiming
 * the same state dimension is always a bug; the runtime escalates
 * these to a thrown error regardless of the user's strict-mode
 * preference.
 *
 * Plugins whose name appears in `disabledPlugins` are skipped before
 * collision detection (mirrors {@link mergePlugins}).
 */
function detectTrackerNameCollisions(
  plugins: readonly Plugin[],
  disabledPlugins: ReadonlySet<string>,
  diagnostics: SteeringDiagnostic[],
): void {
  const seen = new Map<string, string>(); // trackerName -> pluginName
  for (const plugin of plugins) {
    if (disabledPlugins.has(plugin.name)) continue;
    if (!plugin.trackers) continue;
    for (const trackerName of Object.keys(plugin.trackers)) {
      const prior = seen.get(trackerName);
      if (prior !== undefined) {
        diagnostics.push({
          type: "error",
          kind: "tracker-name-collision",
          message: formatTrackerNameCollisionMessage(
            prior,
            plugin.name,
            trackerName,
          ),
        });
        continue;
      }
      seen.set(trackerName, plugin.name);
    }
  }
}

/**
 * Merge `layers` (inner-first) into a single effective
 * {@link SteeringConfig}. There are no engine-injected defaults
 * (issue #72): the merged config contains exactly what the layers
 * declare.
 *
 * Duplicate plugin names (cross-layer, and within one layer),
 * cross-layer rule + observer shadowing, within-layer rule + observer
 * name collisions, and cross-layer tracker name collisions surface as
 * structured {@link SteeringDiagnostic} entries on the returned
 * object. The cross-layer kinds carry `escalates: false`. Predicate-key + tracker-extension collisions are detected
 * in `resolvePlugins`, not here — buildConfig handles cross-layer and
 * within-layer name-collision shapes only.
 */
export function buildConfig(layers: readonly SteeringConfig[]): {
  config: SteeringConfig;
  diagnostics: SteeringDiagnostic[];
} {
  const effective: SteeringConfig[] = [...layers];

  const diagnostics: SteeringDiagnostic[] = [];

  const disabledPluginsList = mergeStringUnion(effective, "disabledPlugins");
  const disabledRulesList = mergeStringUnion(effective, "disabledRules");
  const disabledPluginsSet = new Set(disabledPluginsList ?? []);
  const disabledRulesSet = new Set(disabledRulesList ?? []);

  // Predicate + tracker-extension collisions are detected in
  // resolvePlugins, not here. buildConfig handles cross-layer and
  // within-layer name-collision shapes only.
  const plugins = mergePlugins(effective, disabledPluginsSet, diagnostics);
  detectTrackerNameCollisions(plugins, disabledPluginsSet, diagnostics);

  const rules = mergeRules(effective, disabledRulesSet, diagnostics);
  const observers = mergeObservers(effective, diagnostics);
  const exemptions = mergeExemptions(effective);

  const out: SteeringConfig = {};
  if (plugins.length > 0) out.plugins = plugins;
  if (rules.length > 0) out.rules = rules;
  if (observers.length > 0) out.observers = observers;
  if (exemptions !== undefined) out.exemptions = exemptions;

  if (disabledRulesList !== undefined) out.disabledRules = disabledRulesList;
  if (disabledPluginsList !== undefined) {
    out.disabledPlugins = disabledPluginsList;
  }

  const defaultNoOverride = mergeBool(effective, "defaultNoOverride");
  if (defaultNoOverride !== undefined) {
    out.defaultNoOverride = defaultNoOverride;
  }
  const failOnWarnings = mergeBool(effective, "failOnWarnings");
  if (failOnWarnings !== undefined) out.failOnWarnings = failOnWarnings;

  return { config: out, diagnostics };
}

/**
 * Convenience: load all layers for `cwd`, run the loader-side merge
 * (`buildConfig`), then the plugin merger (`resolvePlugins`) with
 * user-config rule + observer name validation between the two passes.
 * `opts` is forwarded to {@link loadConfigs} unchanged (trust-gate
 * parity for embedders — see {@link LoadConfigsOptions}).
 * Diagnostics from every surface flow into a single returned array,
 * so an external embedder writing their own bridge or pre-flight
 * check sees the SAME diagnostic stream the production runtime sees
 * — no surface is silently skipped.
 *
 * Diagnostics return in declaration order; merge-side errors
 * short-circuit `resolvePlugins` before its diagnostics are added.
 *
 * Production-strictness divergence: `loadSteeringConfig` does NOT
 * apply the strict-mode `failOnWarnings` throw policy that
 * `buildSessionRuntime` does. The function never throws on
 * diagnostics; embedders apply their own throw + warning policy.
 * See `failOnWarnings` on {@link SteeringConfig} for production-
 * faithful pre-flight semantics.
 */
export async function loadSteeringConfig(
  cwd: string,
  opts?: LoadConfigsOptions,
): Promise<{ config: SteeringConfig; diagnostics: SteeringDiagnostic[] }> {
  const {
    layers,
    diagnostics: loaderDiagnostics,
    projectLayers,
  } = await loadConfigs(cwd, opts);
  const { merged, diagnostics: mergeAndResolveDiagnostics } = runMergerPipeline(
    layers,
    EVALUATOR_BUILTIN_TRACKERS,
    projectLayers,
  );
  return {
    config: merged,
    diagnostics: [...loaderDiagnostics, ...mergeAndResolveDiagnostics],
  };
}
