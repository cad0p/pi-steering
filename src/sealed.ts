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
 * Everything else is refused, and one refusal fails the load even when
 * the config caught the error: a config that shrugs off a missing half
 * would otherwise load with fewer rules and look complete.
 *
 * This decides WHICH text runs. It is not a sandbox: a sealed config is
 * code with the process's full rights, and it can still read a file and
 * act on what it says.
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
 * Only `transform` is used: TypeScript in, a CommonJS body out, no file
 * read or written. Every option jiti would otherwise take from a
 * `JITI_*` variable and that reaches the transform is set here.
 */
const createCompiler = () =>
  createJiti(import.meta.url, {
    fsCache: false,
    moduleCache: false,
    tryNative: false,
    tsconfigPaths: false,
    interopDefault: true,
    sourceMaps: false,
    debug: false,
    jsx: false,
    alias: {},
  });

/**
 * The export jiti reports a file that does not parse under. In two parts
 * on purpose: jiti never caches a file whose text holds the whole name,
 * and pi loads this one with jiti, so every start would compile it again
 * (0.1 to 0.2 s).
 */
const PARSE_ERROR = ["__JITI", "ERROR__"].join("_");

/** The arguments jiti's transform output expects around it. */
type ModuleBody = (
  exports: object,
  require: (specifier: string) => unknown,
  module: { exports: object },
  filename: string,
  dirname: string,
  importModule: (specifier: string) => Promise<unknown>,
  resolveModule: (specifier: string) => string,
) => Promise<void>;

interface SealedModule {
  readonly module: { exports: object };
  readonly done: Promise<void>;
  /** Modules this one is waiting for right now. */
  readonly waitsFor: Set<SealedModule>;
}

type Target =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "module"; readonly load: () => Promise<object> };

/** An ES module namespace in the shape transpiled imports read. */
function esView(namespace: object): object {
  const view = Object.defineProperty({}, "__esModule", { value: true });
  for (const key of Object.keys(namespace)) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => Reflect.get(namespace, key),
    });
  }
  // jiti's own fallback: a default import of a module without one is
  // the module.
  if (!("default" in namespace)) {
    Object.defineProperty(view, "default", { value: namespace });
  }
  return view;
}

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
 * default export. An import that only runs later, inside a predicate, is
 * refused at that moment and fails the predicate.
 */
export async function loadSealedConfig(
  source: SealedConfigSource,
): Promise<{ config: SteeringConfig }> {
  // Our own copy: the load awaits, and the caller's map could change.
  const files = new Map<string, string>();
  for (const [path, text] of source.files) {
    if (!isAbsolute(path)) {
      throw new SealedLoadError(`not an absolute path: ${path}`, []);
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

  const compiler = createCompiler();
  const loaded = new Map<string, SealedModule>();
  const refused = new Set<string>();
  let unsupported: Error | undefined;

  const refuse = (what: string, from: string): never => {
    refused.add(what);
    throw new Error(`${what} is not in the sealed set (asked by ${from})`);
  };

  const resolveFrom = (from: string, specifier: string): Target => {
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
    const found = candidates(path).find((candidate) => files.has(candidate));
    return found === undefined
      ? refuse(path, from)
      : { kind: "file", path: found };
  };

  /** `createRequire` is the one built-in door back to the disk's modules. */
  const nodeModule = new Proxy(nativeRequire("node:module") as object, {
    get: (target, key) =>
      key === "createRequire"
        ? (from: string | URL) =>
            requireFrom(
              String(from).startsWith("file:")
                ? fileURLToPath(from)
                : String(from),
            )
        : Reflect.get(target, key),
  });
  const isNodeModule = (specifier: string): boolean =>
    specifier === "node:module" || specifier === "module";
  const builtin = async (specifier: string): Promise<object> => {
    const namespace: object = await import(specifier);
    return isNodeModule(specifier)
      ? {
          ...namespace,
          createRequire: Reflect.get(nodeModule, "createRequire"),
          default: nodeModule,
        }
      : namespace;
  };

  /** `require`: built-ins and JSON. Code is loaded with `import`. */
  const requireFrom =
    (from: string) =>
    (specifier: string): unknown => {
      if (isBuiltin(specifier) && !virtual.has(specifier)) {
        return isNodeModule(specifier) ? nodeModule : nativeRequire(specifier);
      }
      const target = resolveFrom(from, specifier);
      if (target.kind === "file" && extname(target.path) === ".json") {
        return JSON.parse(files.get(target.path) as string);
      }
      unsupported ??= new Error(
        `${from}: require("${specifier}") is not supported in a sealed config; use import`,
      );
      throw unsupported;
    };

  const start = (path: string): SealedModule => {
    const module = { exports: {} };
    const waitsFor = new Set<SealedModule>();
    const importModule = async (specifier: string): Promise<unknown> => {
      const target = resolveFrom(path, specifier);
      if (target.kind === "module") return esView(await target.load());
      if (extname(target.path) === ".json") {
        return JSON.parse(files.get(target.path) as string);
      }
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
      return other.module.exports;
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
      await body(
        module.exports,
        requireFrom(path),
        module,
        path,
        dirname(path),
        importModule,
        (specifier) => {
          const target = resolveFrom(path, specifier);
          return target.kind === "file"
            ? pathToFileURL(target.path).href
            : specifier;
        },
      );
      const broken = Reflect.get(module.exports, PARSE_ERROR) as
        | { line: number; column: number; code: string; message: string }
        | undefined;
      if (broken !== undefined) {
        throw new SyntaxError(
          `${path}:${broken.line}:${broken.column}: ${broken.message.trim()}`,
        );
      }
    };
    const self: SealedModule = { module, waitsFor, done: run() };
    // A dynamic import nobody awaits must not end the process.
    self.done.catch(() => {});
    loaded.set(path, self);
    return self;
  };

  const entry = resolve(source.entry);
  let config: SteeringConfig | undefined;
  let failure: unknown;
  try {
    if (!files.has(entry)) refuse(entry, "the host");
    const main = start(entry);
    await main.done;
    config = configFromModule(main.module.exports);
  } catch (err) {
    failure = err;
  }
  if (refused.size > 0) {
    const names = [...refused];
    throw new SealedLoadError(
      `the config asked for what it was not given: ${names.join(", ")}`,
      names,
      { cause: failure },
    );
  }
  failure ??= unsupported;
  if (failure !== undefined || config === undefined) {
    throw new SealedLoadError(
      failure instanceof Error ? failure.message : String(failure),
      [],
      { cause: failure },
    );
  }
  return { config };
}

/** The files a path can mean, in the order the disk loader tries them. */
function candidates(path: string): string[] {
  const asTypeScript = /\.[cm]?jsx?$/.test(path)
    ? [path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2")]
    : [];
  return [
    path,
    ...asTypeScript,
    ...EXTENSIONS.map((extension) => path + extension),
    ...EXTENSIONS.map((extension) => resolve(path, `index${extension}`)),
  ];
}
