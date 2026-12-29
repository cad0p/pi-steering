// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Load a config from texts the host already holds, and from nothing else.
 *
 * {@link loadConfigs} reads a config from disk at the moment it runs. A
 * host that first shows a config to a person (or hashes it) and loads it
 * afterwards has a gap: the file, or a file it imports, can change in
 * between. {@link loadSealedConfig} closes it. The host hands over every
 * text by path; the entry and all it imports come from that map. Imports
 * are resolved inside the map too, never by asking the disk, so a file
 * added, removed or turned into a symlink after the look changes nothing.
 *
 * What a sealed config can import:
 *   - a file of the map, by relative or absolute path or `file:` URL;
 *   - this package (and its `plugins/git` and `plugins/rm`), served from
 *     the running engine, plus whatever `virtualModules` adds;
 *   - Node's built-in modules.
 *
 * Everything else is refused. One refusal, and one given file that does
 * not compile or run, fails the load even when the config caught the
 * error: a config that shrugs off a missing half would otherwise load
 * with fewer rules and look complete. (Code built at run time, by `eval`
 * or `new Function`, can import nothing, and that failure is the
 * config's own to catch.)
 *
 * This decides WHICH text runs. It is not a sandbox: a sealed config is
 * code with the process's full rights: it can still read a file and act
 * on what it says, or go looking for one of Node's inner loaders.
 */

import { createRequire, isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { createJiti } from "jiti";
import { configFromModule } from "./loader.ts";
import type { SteeringConfig } from "./schema.ts";

/** What {@link loadSealedConfig} loads. */
export interface SealedConfigSource {
  /** Absolute path of the config file; it must be a key of `files`. */
  readonly entry: string;
  /**
   * Every text the config may load, by absolute path: the entry, the
   * files it imports and the files those import. The paths are names;
   * nothing has to exist there.
   */
  readonly files: ReadonlyMap<string, string>;
  /**
   * Packages the config may import besides this one, by specifier. An
   * entry here wins over the engine's own.
   */
  readonly virtualModules?: Readonly<Record<string, object>>;
  /**
   * How long the load may take, in milliseconds (default 30 000; at most
   * what a Node timer can hold, about 24 days). An import that never
   * settles, awaited or not, fails the load then.
   */
  readonly timeoutMs?: number;
}

/** Why a sealed config did not load. */
export class SealedLoadError extends Error {
  /**
   * What the config asked for that the host did not hand over: absolute
   * paths for files, the specifier itself for packages and URLs. Empty
   * when the load failed for another reason.
   */
  readonly refused: readonly string[];

  constructor(
    message: string,
    refused: readonly string[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SealedLoadError";
    this.refused = refused;
  }
}

/** The order jiti tries extensions in, so a name means the same file. */
const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

const nativeRequire = createRequire(import.meta.url);

/**
 * Used for `transform` (TypeScript in, a CommonJS body out, no file read
 * or written) and {@link interop}. Every option jiti would otherwise
 * take from a `JITI_*` variable and that reaches them is set here.
 */
const JITI_OPTIONS = {
  fsCache: false,
  moduleCache: false,
  tryNative: false,
  tsconfigPaths: false,
  interopDefault: true,
  sourceMaps: false,
  debug: false,
  jsx: false,
  alias: {},
  // Or a `sourceMappingURL` comment would name a file to read.
  transformOptions: { babel: { inputSourceMap: false } },
} as const;

/**
 * A module as jiti hands it to whoever imports it, by jiti's own hand: a
 * named import also finds what only the default export carries, and a
 * module without a default is its own.
 */
const interop = (module: unknown): unknown =>
  createJiti(import.meta.url, {
    ...JITI_OPTIONS,
    // A name no package and no built-in has: jiti asks those first.
    virtualModules: { "#given": module },
  })("#given");

/**
 * The export jiti reports a file that does not parse under. In two parts
 * on purpose: jiti never caches a file whose text holds the whole name,
 * and pi loads this one with jiti, so every start would compile it again
 * (0.1 to 0.2 s).
 */
const PARSE_ERROR = ["__JITI", "ERROR__"].join("_");

/** The arguments jiti's transform output expects around it. */
type ModuleBody = (
  exports: unknown,
  require: (specifier: string) => unknown,
  module: { exports: unknown },
  filename: string,
  dirname: string,
  importModule: (specifier: string) => Promise<unknown>,
  resolveModule: (specifier: string) => string,
) => Promise<void>;

interface SealedModule {
  readonly module: { exports: unknown };
  readonly done: Promise<void>;
  /** Modules this one is waiting for right now. */
  readonly waitsFor: Set<SealedModule>;
}

type Target =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "module"; readonly load: () => Promise<object> };

/** Whether waiting for `target` would, in the end, wait for `from`. */
function wouldWaitFor(target: SealedModule, from: SealedModule): boolean {
  const seen = new Set<SealedModule>();
  const open = [target];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (next === from) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    open.push(...next.waitsFor);
  }
  return false;
}

/**
 * Load `entry` and everything it imports from `files` and return its
 * default export: the raw config, before any target filter or merge.
 * Pass it on as one of `loadedLayers`.
 *
 * Rejects with {@link SealedLoadError} when something outside the map was
 * asked for (`refused` names it, so a host can show the person that file
 * too), when a file does not compile or run, and when there is no usable
 * default export. Imports the config starts and does not await are waited
 * for too, one after the other. Only what a timer or other outside event
 * starts can come after the load: rules added that way are not waited
 * for. A promise the config leaves rejected with nobody to catch it (a
 * bare `import("./gone.ts")` too) is the process's `unhandledRejection`,
 * which ends Node unless the host listens for it, as when loading from
 * disk. For a failed import, a host that listens gets the
 * `SealedLoadError`; any other rejection is the host's to act on, and may
 * mean rules that were never added. An import that only runs later, inside
 * a predicate, is refused at that moment and fails the predicate.
 */
export async function loadSealedConfig(
  source: SealedConfigSource,
): Promise<{ config: SteeringConfig }> {
  const limit = Math.min(source.timeoutMs ?? 30_000, 2 ** 31 - 1);
  if (!(limit > 0)) {
    throw new RangeError(`timeoutMs must be above 0, not ${source.timeoutMs}`);
  }
  // Our own copy: the load awaits, and the caller's map could change.
  const files = new Map<string, string>();
  for (const [path, text] of source.files) {
    if (!isAbsolute(path)) {
      throw new SealedLoadError(`not an absolute path: ${path}`, []);
    }
    if (files.has(resolve(path))) {
      throw new SealedLoadError(`given twice: ${resolve(path)}`, []);
    }
    files.set(resolve(path), text);
  }
  const modules: Record<string, () => Promise<object>> = {
    "@cad0p/pi-steering": () => import("./index.ts"),
    "@cad0p/pi-steering/plugins/git": () => import("./plugins/git/index.ts"),
    "@cad0p/pi-steering/plugins/rm": () => import("./plugins/rm/index.ts"),
  };
  const virtual = new Map(Object.entries(modules));
  for (const [name, namespace] of Object.entries(source.virtualModules ?? {})) {
    virtual.set(name, async () => namespace);
  }

  const compiler = createJiti(import.meta.url, JITI_OPTIONS);
  const loaded = new Map<string, SealedModule>();
  const refused = new Set<string>();
  // Kept here and not only thrown: the config may catch what is thrown.
  let failure: { readonly cause: unknown } | undefined;
  const failing = <T>(work: () => T): T => {
    try {
      return work();
    } catch (cause) {
      failure ??= { cause };
      throw cause;
    }
  };

  const refuse = (what: string, from: string): never => {
    refused.add(what);
    throw new Error(`${what} is not in the sealed set (asked by ${from})`);
  };

  const find = (from: string, specifier: string): Target => {
    const own = virtual.get(specifier);
    if (own !== undefined) return { kind: "module", load: own };
    if (isBuiltin(specifier)) {
      return { kind: "module", load: () => builtin(specifier) };
    }
    let path: string;
    if (URL.canParse(specifier) && specifier.startsWith("file:///")) {
      path = fileURLToPath(specifier);
    } else if (isAbsolute(specifier)) path = resolve(specifier);
    else if (/^\.\.?(\/|$)/.test(specifier)) {
      path = resolve(dirname(from), specifier);
    } else return refuse(specifier, from);
    const directory = /(^|\/)\.{0,2}$/.test(specifier);
    const found = candidates(path, directory).find((name) => files.has(name));
    if (found === undefined) return refuse(path, from);
    const extension = extname(found);
    if (![...EXTENSIONS, ".json", ""].includes(extension)) {
      throw new Error(`${found}: a config can't import a ${extension} file`);
    }
    return { kind: "file", path: found };
  };
  const resolveFrom = (from: string, specifier: string): Target =>
    failing(() => find(from, specifier));

  /** A given JSON file, with the default jiti adds. */
  const json = (path: string): unknown =>
    failing(() => {
      const value: unknown = JSON.parse(files.get(path) as string);
      if (
        typeof value === "object" &&
        value !== null &&
        !("default" in value)
      ) {
        Object.defineProperty(value, "default", { value, enumerable: false });
      }
      return value;
    });

  /** `createRequire` is the everyday way to the disk's modules. */
  const createRequireInside = (from: string | URL) =>
    requireFrom(
      failing(() =>
        String(from).startsWith("file:") ? fileURLToPath(from) : String(from),
      ),
    );
  const nodeModule: object = new Proxy(nativeRequire("node:module") as object, {
    get: (target, key) => {
      if (key === "createRequire") return createRequireInside;
      return key === "Module" ? nodeModule : Reflect.get(target, key);
    },
  });
  const isNodeModule = (specifier: string): boolean =>
    specifier === "node:module" || specifier === "module";
  const builtin = async (specifier: string): Promise<object> => {
    const namespace: object = await import(specifier);
    return isNodeModule(specifier)
      ? {
          ...namespace,
          createRequire: createRequireInside,
          Module: nodeModule,
          default: nodeModule,
        }
      : namespace;
  };

  const nameFrom = (from: string, specifier: string): string => {
    const target = resolveFrom(from, specifier);
    return target.kind === "file" ? target.path : specifier;
  };

  /** `require`: built-ins and JSON. Code is loaded with `import`. */
  const requireFrom = (from: string) =>
    Object.assign(
      (specifier: string): unknown => {
        if (isBuiltin(specifier) && !virtual.has(specifier)) {
          return isNodeModule(specifier)
            ? nodeModule
            : nativeRequire(specifier);
        }
        const target = resolveFrom(from, specifier);
        if (target.kind === "file" && extname(target.path) === ".json") {
          return json(target.path);
        }
        return failing(() => {
          throw new Error(
            `${from}: require("${specifier}") is not supported in a sealed config; use import`,
          );
        });
      },
      { resolve: (specifier: string) => nameFrom(from, specifier) },
    );

  // Every import of the config, awaited by it or not.
  const running = new Set<Promise<unknown>>();
  let begun = 0;
  const start = (path: string): SealedModule => {
    const module: { exports: unknown } = { exports: {} };
    const waitsFor = new Set<SealedModule>();
    const importModule = (specifier: string): Promise<unknown> => {
      begun += 1;
      const imported = importNow(specifier);
      const over = () => running.delete(imported);
      running.add(imported);
      imported.then(over, over);
      return imported;
    };
    const importNow = async (specifier: string): Promise<unknown> => {
      const target = resolveFrom(path, specifier);
      if (target.kind === "module") return interop(await target.load());
      if (extname(target.path) === ".json") return json(target.path);
      const other = loaded.get(target.path) ?? start(target.path);
      // A cycle gets the half-filled exports, as in any module system;
      // everyone else waits for the whole module.
      if (!wouldWaitFor(other, self)) {
        waitsFor.add(other);
        try {
          await other.done;
        } finally {
          waitsFor.delete(other);
        }
      }
      return interop(other.module.exports);
    };
    const run = async (): Promise<void> => {
      // After `self` is registered: an import can come back to it.
      await undefined;
      const code = compiler.transform({
        source: files.get(path) as string,
        filename: path,
        ts: /\.[cm]?tsx?$/.test(path),
        jsx: path.endsWith("x"),
        async: true,
      });
      const body = runInThisContext(
        `(async function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) { ${code}\n})`,
        { filename: path },
      ) as ModuleBody;
      await body.call(
        module.exports,
        module.exports,
        requireFrom(path),
        module,
        path,
        dirname(path),
        importModule,
        (specifier) => {
          const name = nameFrom(path, specifier);
          return isAbsolute(name) ? pathToFileURL(name).href : name;
        },
      );
      const broken = Reflect.get(Object(module.exports), PARSE_ERROR) as
        | { line: number; column: number; code: string; message: string }
        | undefined;
      if (broken !== undefined) {
        throw new SyntaxError(
          `${path}:${broken.line}:${broken.column}: ${broken.message.trim()}`,
        );
      }
    };
    const self: SealedModule = { module, waitsFor, done: run() };
    // Whoever imports this module gets the rejection; here it is only noted.
    self.done.catch((cause) => {
      failure ??= { cause };
    });
    loaded.set(path, self);
    return self;
  };

  const entry = resolve(source.entry);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${entry}: not loaded within ${limit} ms`)),
      limit,
    );
  });
  const load = async (): Promise<SteeringConfig> => {
    if (!files.has(entry)) refuse(entry, "the host");
    const main = start(entry);
    await main.done;
    // Imports nobody awaited count too, and so do those that follow them:
    // over only when a whole turn of the event loop begins none.
    for (let seen = -1; seen !== begun || running.size > 0; ) {
      seen = begun;
      await Promise.allSettled(running);
      await new Promise((next) => setImmediate(next));
    }
    return configFromModule(Object(interop(main.module.exports)));
  };
  let config: SteeringConfig | undefined;
  try {
    config = await Promise.race([load(), timeout]);
  } catch (cause) {
    failure ??= { cause };
  } finally {
    clearTimeout(timer);
  }
  if (config !== undefined && failure === undefined) return { config };
  const names = [...refused];
  const cause = failure?.cause;
  throw new SealedLoadError(
    names.length > 0
      ? `the config asked for what it was not given: ${names.join(", ")}`
      : cause instanceof Error
        ? cause.message
        : String(cause),
    names,
    { cause },
  );
}

/** The files a path can mean, in the order the disk loader tries them. */
function candidates(path: string, directory: boolean): string[] {
  const inside = EXTENSIONS.map((ext) => resolve(path, `index${ext}`));
  if (directory) return inside;
  const asTypeScript = /\.[cm]?jsx?$/.test(path)
    ? [path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2")]
    : [];
  return [
    path,
    ...asTypeScript,
    ...EXTENSIONS.map((extension) => path + extension),
    ...inside,
  ];
}
