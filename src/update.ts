// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `pi-steering update`: bring the newest steering rules in, or leave the
 * old ones exactly as they are.
 *
 * The global rules are `<agentDir>/steering/`, a folder tracked in the
 * owner's own git checkout, plus the packages that folder imports, which pi
 * installs in `<agentDir>/npm/`. Both decide whether a rule loads, so both
 * move together:
 *
 *   1. fetch the checkout's own upstream branch (nothing else is a source);
 *   2. build the updated agent directory in a private copy, with the
 *      owner's own files and edits in it;
 *   3. let pi itself update the rule packages inside that copy;
 *   4. load the rules there and run the folder's own `test` script;
 *   5. only then exchange the folders, each in one kernel step.
 *
 * Until step 5 the live folder is only read. The exchange never leaves a
 * path empty: an absent `steering/index.ts` loads as "no rules", so a
 * delete-then-create (what `git pull` does) is not good enough here.
 *
 * The exchanged-out tree is kept, because pi processes that are already
 * open go on reading it until they are restarted
 * (see {@link sessionAgentDir}).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { UPDATE_MARKER } from "./internal/session-agent-dir.ts";

const ENGINE = "@cad0p/pi-steering";
/** Set for every child, so a launcher that calls us on `pi update` stops there. */
const RUNNING = "PI_STEERING_UPDATING";
const KEEP_OLD_TREES = 3;
const MINUTE = 60_000;

/** The update stops here and the live folder has not changed. */
class Stay extends Error {}
/** The new commits cannot be used, but the rule packages still can. */
class SkipCommits extends Error {}

export interface UpdateOptions {
  readonly agentDir: string;
  /** Receives plain progress sentences. */
  readonly say: (line: string) => void;
}

export interface UpdateResult {
  /** The rules on disk are tested ones; false when something new failed. */
  readonly ok: boolean;
  readonly message: string;
}

interface Run {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}

interface Place {
  /** Checkout root. */
  readonly root: string;
  /** Agent directory relative to {@link root}, "" or ending in "/". */
  readonly prefix: string;
  /** Private folder inside the git directory: stages, kept trees, log. */
  readonly work: string;
  readonly log: string;
}

export function runUpdate(options: UpdateOptions): UpdateResult {
  let unlock: (() => void) | undefined;
  try {
    const place = locate(options.agentDir);
    unlock = lock(place);
    writeFileSync(place.log, "");
    return update(place, options.say);
  } catch (error) {
    if (error instanceof Stay) return { ok: false, message: error.message };
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `The rules update stopped early, so your old rules stay on, unchanged. (${detail})`,
    };
  } finally {
    unlock?.();
  }
}

function update(place: Place, say: (line: string) => void): UpdateResult {
  const head = git(place, ["rev-parse", "HEAD"]).trim();
  say("Looking for new steering rules...");
  let note = "";
  let target = head;
  try {
    target = newestCommit(place, head);
  } catch (error) {
    if (!(error instanceof SkipCommits)) throw error;
    note = error.message;
  }

  const id = new Date().toISOString().replace(/[^0-9]/g, "");
  const stage = join(place.work, id);
  let finished = false;
  try {
    const before = fingerprint(place);
    let touched: string[] = [];
    try {
      touched = build(place, stage, head, target);
    } catch (error) {
      if (!(error instanceof SkipCommits)) throw error;
      note = error.message;
      target = head;
      rmSync(stage, { recursive: true, force: true });
      touched = build(place, stage, head, target);
    }
    installPackages(place, stage, head, target);

    const packagesMoved = !samePackages(place, stage);
    if (target === head && !packagesMoved) {
      return {
        ok: true,
        message:
          note === "" ? "Your steering rules are already the newest." : note,
      };
    }

    say("Testing the new rules before they replace yours...");
    const known = prove(place, stage, head);
    if (fingerprint(place) !== before) {
      throw new Stay(
        "Something changed in your rules folder while the new rules were being tested, so your old rules stay on, unchanged. Run the update again.",
      );
    }
    swap(place, stage, { head, target, touched, packagesMoved });
    finished = true;
    const lines = [
      target === head
        ? "The newest version of the packages your steering rules use is in."
        : "New steering rules are in.",
      known === 0
        ? "They pass their tests."
        : "Nothing that worked before fails now, but some tests already failed on this computer with your old rules, and still do.",
      "Pi sessions that are open now keep the old rules until you close and reopen them.",
      note,
    ];
    return { ok: true, message: lines.join(" ").trim() };
  } finally {
    if (!finished) rmSync(stage, { recursive: true, force: true });
    prune(place);
  }
}

// ---------------------------------------------------------------------------
// Where things are
// ---------------------------------------------------------------------------

function locate(agentDir: string): Place {
  if (!existsSync(join(agentDir, "steering", "index.ts"))) {
    throw new Stay(`There are no steering rules in ${agentDir}/steering.`);
  }
  const agent = realpathSync(agentDir);
  const top = run("git", ["-C", agent, "rev-parse", "--show-toplevel"]);
  const root = top.out.trim();
  const prefix = relative(root, agent);
  if (
    !top.ok ||
    lstatSync(join(agent, "steering")).isSymbolicLink() ||
    !run("git", [
      "-C",
      agent,
      "ls-files",
      "--error-unmatch",
      "steering/index.ts",
    ]).ok
  ) {
    throw new Stay(
      "Your steering folder is not kept in git, so there is nowhere to get new rules from. Nothing was changed.",
    );
  }
  const gitDir = run("git", [
    "-C",
    agent,
    "rev-parse",
    "--absolute-git-dir",
  ]).out.trim();
  const work = join(gitDir, "pi-steering-update");
  mkdirSync(work, { recursive: true });
  const disk = statSync(work).dev;
  for (const folder of [join(agent, "steering"), join(agent, "npm")]) {
    if (!existsSync(folder) || statSync(folder).dev !== disk) {
      throw new Stay(
        `${folder} is missing or on another disk, so the rules cannot be replaced in one step. Nothing was changed.`,
      );
    }
  }
  if (!canExchange(work)) {
    throw new Stay(
      "This computer cannot replace the rules in one step, so nothing was changed.",
    );
  }
  return {
    root,
    prefix: prefix === "" ? "" : `${prefix.split(sep).join("/")}/`,
    work,
    log: join(work, "last.log"),
  };
}

/**
 * Swap two paths in one kernel step, so no reader finds either one missing:
 * renameat2(RENAME_EXCHANGE) on Linux, renameatx_np(RENAME_SWAP) on macOS.
 * Node has neither, and perl is where git is. [syscall number, AT_FDCWD]:
 */
const EXCHANGE: Record<string, readonly [number, number]> = {
  "linux x64": [316, -100],
  "linux arm64": [276, -100],
  "darwin x64": [488, -2],
  "darwin arm64": [488, -2],
};

function exchangePaths(a: string, b: string): Run {
  const [call, cwd] = EXCHANGE[`${process.platform} ${process.arch}`] ?? [];
  if (call === undefined) return { ok: false, out: "", err: "not supported" };
  const script = `exit(syscall(${call}, ${cwd}, $ARGV[0], ${cwd}, $ARGV[1], 2) == 0 ? 0 : die "$!\n")`;
  return run("perl", ["-e", script, a, b]);
}

function canExchange(work: string): boolean {
  const probe = join(work, "probe");
  rmSync(probe, { recursive: true, force: true });
  mkdirSync(join(probe, "a", "was-a"), { recursive: true });
  mkdirSync(join(probe, "b", "was-b"), { recursive: true });
  const { ok } = exchangePaths(join(probe, "a"), join(probe, "b"));
  const swapped =
    existsSync(join(probe, "b", "was-a")) &&
    existsSync(join(probe, "a", "was-b"));
  rmSync(probe, { recursive: true, force: true });
  return ok && swapped;
}

function lock(place: Place): () => void {
  const path = join(place.work, "lock");
  const take = () => writeFileSync(path, String(process.pid), { flag: "wx" });
  try {
    take();
  } catch {
    let alive = true;
    try {
      process.kill(Number(readFileSync(path, "utf8")), 0);
    } catch {
      alive = false;
    }
    if (alive) {
      throw new Stay(
        "Another rules update is already running. Nothing was changed.",
      );
    }
    rmSync(path, { force: true });
    take();
  }
  return () => rmSync(path, { force: true });
}

// ---------------------------------------------------------------------------
// What is new
// ---------------------------------------------------------------------------

function newestCommit(place: Place, head: string): string {
  const branch = tryGit(place, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const upstream = tryGit(place, [
    "rev-parse",
    "--symbolic-full-name",
    "@{upstream}",
  ]);
  if (branch === undefined || upstream === undefined) {
    throw new SkipCommits(
      `${place.root} is not on a branch that follows your repository, so no new rules were brought in.`,
    );
  }
  const remote = git(place, [
    "config",
    `branch.${branch.trim()}.remote`,
  ]).trim();
  if (
    remote !== "." &&
    tryGit(place, ["fetch", "--quiet", remote]) === undefined
  ) {
    throw new Stay(
      "The new steering rules could not be downloaded, so your old rules stay on, unchanged. Try again later.",
    );
  }
  const target = git(place, ["rev-parse", upstream.trim()]).trim();
  if (target === head || isAncestor(place, target, head)) return head;
  if (!isAncestor(place, head, target)) {
    throw new SkipCommits(
      `${place.root} has commits that are not in your repository yet, so no new rules were brought in. Push or drop them, then run the update again.`,
    );
  }
  if (tryGit(place, ["diff", "--cached", "--quiet"]) === undefined) {
    throw new SkipCommits(
      `${place.root} has a commit in progress, so no new rules were brought in. Finish it, then run the update again.`,
    );
  }
  return target;
}

function isAncestor(place: Place, older: string, newer: string): boolean {
  return (
    tryGit(place, ["merge-base", "--is-ancestor", older, newer]) !== undefined
  );
}

// ---------------------------------------------------------------------------
// The private copy
// ---------------------------------------------------------------------------

/**
 * Lay `target` out in `stage`, then put everything of the owner's back on
 * top: edited files, and the untracked ones beside the rules and packages.
 * Returns the paths outside `steering/` and `npm/` that must be exchanged.
 */
function build(
  place: Place,
  stage: string,
  head: string,
  target: string,
): string[] {
  mkdirSync(stage, { recursive: true });
  const index = { GIT_INDEX_FILE: `${stage}.index` };
  try {
    git(place, ["read-tree", target], index);
    git(
      place,
      ["checkout-index", "--all", "--force", `--prefix=${stage}/`],
      index,
    );
  } finally {
    rmSync(index.GIT_INDEX_FILE, { force: true });
  }

  const incoming = new Map(changes(place, [head, target]));
  const steering = `${place.prefix}steering/`;
  const npm = `${place.prefix}npm/`;

  for (const [path, status] of changes(place, ["HEAD"])) {
    const mine = join(place.root, path);
    const next = join(stage, path);
    if (!incoming.has(path) || path.startsWith(npm)) {
      // pi rewrites its own npm/ files; the copy starts from what is installed.
      if (status === "D") rmSync(next, { force: true });
      else copy(mine, next);
    } else if (!sameFile(mine, next)) {
      mergeEdit(place, head, path, next, status);
      incoming.set(path, "M");
    }
  }

  for (const folder of [steering, npm]) {
    const list = git(place, [
      "ls-files",
      "--others",
      "--directory",
      "-z",
      "--",
      folder,
    ]);
    for (const entry of split(list)) {
      const path = entry.replace(/\/$/, "");
      if (path === `${steering}${UPDATE_MARKER}`) continue;
      const next = join(stage, path);
      if (!present(next)) copy(join(place.root, path), next);
      else if (!sameFile(join(place.root, path), next)) throw ownFile(path);
    }
  }
  for (const [path, status] of incoming) {
    const mine = join(place.root, path);
    if (status === "A" && present(mine) && !sameFile(mine, join(stage, path))) {
      throw ownFile(path);
    }
  }
  return [...incoming.keys()].filter(
    (path) => !path.startsWith(steering) && !path.startsWith(npm),
  );
}

function ownFile(path: string): SkipCommits {
  return new SkipCommits(
    `You have your own version of ${path}, and the new rules bring one too. Yours stays, and no new rules were brought in.`,
  );
}

/** Both sides edited `path`: keep both edits, or keep the owner's and stop. */
function mergeEdit(
  place: Place,
  head: string,
  path: string,
  next: string,
  status: string,
): void {
  const mine = join(place.root, path);
  const base = tryGit(place, ["show", `${head}:${path}`]);
  if (
    status !== "M" ||
    base === undefined ||
    !present(next) ||
    lstatSync(next).isSymbolicLink() ||
    lstatSync(mine).isSymbolicLink()
  ) {
    throw ownFile(path);
  }
  const baseFile = `${next}.pi-steering-base`;
  writeFileSync(baseFile, base);
  const merged = run("git", ["merge-file", "-p", mine, baseFile, next]);
  rmSync(baseFile);
  if (!merged.ok) throw ownFile(path);
  writeFileSync(next, merged.out);
}

/** `[path, status letter]` for a `git diff`, renames as delete plus add. */
function changes(place: Place, range: string[]): [string, string][] {
  const fields = split(
    git(place, ["diff", "--name-status", "--no-renames", "-z", ...range, "--"]),
  );
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push([fields[i + 1] as string, (fields[i] as string).charAt(0)]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------

/**
 * Packages come from two places only: the lock files the owner's repository
 * carries, and the sources already in the owner's pi settings, which pi
 * resolves itself (a source pinned to a version stays pinned).
 */
function installPackages(
  place: Place,
  stage: string,
  head: string,
  target: string,
): void {
  const agent = join(stage, place.prefix);
  const steering = join(agent, "steering");
  const command = packageCommand(agent);
  const failed = () =>
    new Stay(
      "The packages the new rules need could not be downloaded, so your old rules stay on, unchanged. Try again later.",
    );

  if (!samePackages(place, stage)) {
    if (!install(place, command, join(agent, "npm"), true)) throw failed();
  }
  if (
    changes(place, [head, target]).some(([path]) =>
      /^steering\/(package\.json|pnpm-.*\.yaml|package-lock\.json)$/.test(
        path.slice(place.prefix.length),
      ),
    )
  ) {
    if (!install(place, command, steering, false)) throw failed();
  }
  for (const source of ruleSources(agent)) {
    if (!child(place, "pi", ["update", source], agent, agent, 10 * MINUTE).ok) {
      throw failed();
    }
  }
}

function packageCommand(agent: string): string[] {
  try {
    const { npmCommand } = readJson(join(agent, "settings.json"));
    if (Array.isArray(npmCommand) && npmCommand.length > 0) {
      return npmCommand.map(String);
    }
  } catch {
    // No settings: pi's own default below.
  }
  return ["npm"];
}

/** A locked install; `forPi` adds the flags pi installs its packages with. */
function install(
  place: Place,
  command: string[],
  folder: string,
  forPi: boolean,
): boolean {
  const [file, ...rest] = command as [string, ...string[]];
  const args = existsSync(join(folder, "pnpm-lock.yaml"))
    ? [
        "install",
        "--frozen-lockfile",
        ...(forPi
          ? [
              "--config.auto-install-peers=false",
              "--config.strict-peer-dependencies=false",
              "--config.strict-dep-builds=false",
            ]
          : []),
      ]
    : [
        "ci",
        "--no-audit",
        "--no-fund",
        ...(forPi ? ["--legacy-peer-deps"] : []),
      ];
  // CI: pnpm would otherwise stop and ask before it replaces a node_modules.
  return child(
    place,
    file,
    [...rest, ...args],
    folder,
    undefined,
    10 * MINUTE,
    {
      CI: "true",
    },
  ).ok;
}

/** The engine and every package the rules import, as named in pi's settings. */
function ruleSources(agent: string): string[] {
  const wanted = new Set([ENGINE]);
  for (const file of typescriptFiles(join(agent, "steering"))) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(
      /(?:from|import)\s*\(?\s*["']((?:@[^/"']+\/)?[^./"'][^/"']*)/g,
    )) {
      wanted.add(match[1] as string);
    }
  }
  const { packages } = readJson(join(agent, "settings.json"));
  const sources: string[] = [];
  for (const entry of Array.isArray(packages) ? packages : []) {
    const source = typeof entry === "string" ? entry : entry?.source;
    if (typeof source !== "string") continue;
    const name = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(source)?.[1];
    if (name !== undefined && wanted.has(name)) sources.push(source);
  }
  return sources;
}

function typescriptFiles(folder: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) out.push(...typescriptFiles(path));
    else if (/\.[mc]?ts$/.test(entry.name)) out.push(path);
  }
  return out;
}

function samePackages(place: Place, stage: string): boolean {
  return [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package-lock.json",
  ].every((name) => {
    const path = join(place.prefix, "npm", name);
    return sameFile(join(place.root, path), join(stage, path));
  });
}

// ---------------------------------------------------------------------------
// Proof
// ---------------------------------------------------------------------------

/**
 * The new rules load, and fail no test that the old ones pass. A folder's
 * tests also meet the machine they run on, so a test can be red here before
 * any update; blocking on those would stop every update, for ever.
 * Returns how many tests were already failing.
 */
function prove(place: Place, stage: string, head: string): number {
  const failed = () =>
    new Stay(
      `The new steering rules did not pass their tests, so your old rules stay on, unchanged. What failed is in ${place.log}.`,
    );
  const agent = join(stage, place.prefix);
  if (!loads(place, agent)) throw failed();
  const now = failingTests(place, agent);
  if (now === undefined) return 0;
  if (now.size === 0) throw failed();

  const old = `${stage}-old`;
  try {
    build(place, old, head, head);
    const before = failingTests(place, join(old, place.prefix));
    const broken = [...now].filter((name) => !before?.has(name));
    if (broken.length === 0) return now.size;
    appendFileSync(
      place.log,
      `\nThese fail with the new rules and not with the old ones:\n${broken.join("\n")}\n`,
    );
    throw failed();
  } finally {
    rmSync(old, { recursive: true, force: true });
  }
}

/**
 * Run the folder's own "test" script. Undefined when it passes (or there is
 * none), else the names of the failing tests as node:test and TAP print
 * them; an empty set when it failed without naming any.
 */
function failingTests(place: Place, agent: string): Set<string> | undefined {
  const steering = join(agent, "steering");
  const { scripts } = readJson(join(steering, "package.json"), {}) as {
    scripts?: { test?: string };
  };
  if (scripts?.test === undefined) return undefined;
  const [file, ...rest] = packageCommand(agent) as [string, ...string[]];
  const args = [...rest, "run", "test"];
  const result = child(place, file, args, steering, agent, 20 * MINUTE);
  if (result.ok) return undefined;
  const names = new Set<string>();
  for (const line of result.out.split("\n")) {
    const name = /^\s*(?:✖|not ok \d+ -)\s+(.*?)(?: \([\d.]+ms\))?\s*$/.exec(
      line,
    )?.[1];
    if (name !== undefined && name !== "failing tests:") names.add(name);
  }
  return names;
}

/** The rules load, through the engine beside them, and there are some. */
function loads(place: Place, agent: string): boolean {
  const cli = join(
    agent,
    "npm",
    "node_modules",
    ENGINE,
    "dist",
    "bin",
    "pi-steering.js",
  );
  const list = child(
    place,
    process.execPath,
    [cli, "list", "--format=json"],
    join(agent, "steering"),
    agent,
    2 * MINUTE,
  );
  if (!list.ok) return false;
  try {
    const { plugins, userRules } = JSON.parse(list.out);
    return plugins.length + userRules.length > 0;
  } catch {
    return false;
  }
}

/** HEAD, every edit, and every file of the owner's beside the rules. */
function fingerprint(place: Place): string {
  const hash = createHash("sha256");
  hash.update(git(place, ["rev-parse", "HEAD"]));
  hash.update(git(place, ["diff", "--binary", "HEAD", "--"]));
  const own = git(place, [
    "ls-files",
    "--others",
    "--directory",
    "-z",
    "--",
    `${place.prefix}steering/`,
  ]);
  for (const entry of split(own)) {
    const path = join(place.root, entry);
    const { mtimeMs, size } = lstatSync(path);
    hash.update(entry);
    // Tests write caches into untracked folders; a file is the owner's.
    if (!entry.endsWith("/")) hash.update(`${mtimeMs} ${size}`);
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// The exchange
// ---------------------------------------------------------------------------

function swap(
  place: Place,
  stage: string,
  plan: {
    readonly head: string;
    readonly target: string;
    readonly touched: readonly string[];
    readonly packagesMoved: boolean;
  },
): void {
  const steering = `${place.prefix}steering`;
  excludeMarker(place, `/${steering}/${UPDATE_MARKER}`);
  const kept = readMarker(join(place.root, steering, UPDATE_MARKER));
  writeFileSync(
    join(stage, steering, UPDATE_MARKER),
    JSON.stringify({
      previous: [join(stage, place.prefix), ...kept].slice(0, KEEP_OLD_TREES),
    }),
  );

  const undo: (() => void)[] = [];
  const exchange = (path: string) => {
    const live = join(place.root, path);
    const next = join(stage, path);
    const move = (from: string, to: string) => {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    };
    if (present(live) && present(next)) {
      const both = () => {
        const done = exchangePaths(next, live);
        if (!done.ok) throw new Error(done.err.trim());
      };
      both();
      undo.push(both);
    } else if (present(next)) {
      move(next, live);
      undo.push(() => move(live, next));
    } else if (present(live)) {
      move(live, next);
      undo.push(() => move(next, live));
    }
  };

  // A Ctrl-C between two exchanges would leave half of each.
  const hold = () => {};
  process.on("SIGINT", hold);
  process.on("SIGTERM", hold);
  try {
    if (plan.packagesMoved) exchange(`${place.prefix}npm`);
    const gone = plan.touched.filter((path) => !present(join(stage, path)));
    for (const path of plan.touched) if (!gone.includes(path)) exchange(path);
    exchange(steering);
    for (const path of gone) exchange(path);
    if (plan.target !== plan.head) {
      const move = (to: string, from: string) => {
        git(place, [
          "update-ref",
          "-m",
          "pi-steering update",
          "HEAD",
          to,
          from,
        ]);
        git(place, ["read-tree", to]);
      };
      undo.push(() => move(plan.head, plan.target));
      move(plan.target, plan.head);
      tryGit(place, ["update-index", "-q", "--refresh"]);
    }
    if (!loads(place, join(place.root, place.prefix))) {
      throw new Error("the new rules did not load");
    }
  } catch (error) {
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (failure) {
        appendFileSync(place.log, `undo: ${String(failure)}\n`);
      }
    }
    appendFileSync(place.log, `${String(error)}\n`);
    throw new Stay(
      `The new steering rules could not be put in place, so your old rules are back on. What happened is in ${place.log}.`,
    );
  } finally {
    process.off("SIGINT", hold);
    process.off("SIGTERM", hold);
  }
}

function excludeMarker(place: Place, line: string): void {
  const file = git(place, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]).trim();
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split("\n").includes(line)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`,
  );
}

function readMarker(path: string): string[] {
  try {
    const { previous } = readJson(path);
    return Array.isArray(previous) ? previous.filter((p) => existsSync(p)) : [];
  } catch {
    return [];
  }
}

/** Drop every old tree the live marker no longer names. */
function prune(place: Place): void {
  const kept = readMarker(
    join(place.root, place.prefix, "steering", UPDATE_MARKER),
  );
  for (const entry of readdirSync(place.work, { withFileTypes: true })) {
    const path = join(place.work, entry.name);
    if (!/^\d+/.test(entry.name)) continue;
    if (kept.some((tree) => tree === path || tree.startsWith(path + sep)))
      continue;
    rmSync(path, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Small tools
// ---------------------------------------------------------------------------

function run(
  file: string,
  args: string[],
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly timeout?: number;
    readonly log?: string;
  } = {},
): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, [RUNNING]: "1" };
  // A caller's GIT_DIR (a hook, a rebase) must not redirect us.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX)$/.test(key))
      delete env[key];
  }
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    timeout: options.timeout ?? 5 * MINUTE,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ok = result.status === 0;
  if (options.log !== undefined) {
    appendFileSync(
      options.log,
      `$ ${[file, ...args].join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `${result.error.message}\n` : ""}`,
    );
  }
  return { ok, out: result.stdout ?? "", err: result.stderr ?? "" };
}

/** Run something that belongs to the copy, with pi pointed at the copy. */
function child(
  place: Place,
  file: string,
  args: string[],
  cwd: string,
  agentDir: string | undefined,
  timeout: number,
  env: Record<string, string> = {},
): Run {
  return run(file, args, {
    cwd,
    timeout,
    log: place.log,
    env: {
      ...env,
      ...(agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: agentDir }),
    },
  });
}

function tryGit(
  place: Place,
  args: string[],
  env: Record<string, string> = {},
): string | undefined {
  const result = run(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-C", place.root, ...args],
    { env },
  );
  if (!result.ok && result.err !== "") {
    appendFileSync(place.log, `$ git ${args.join(" ")}\n${result.err}`);
  }
  return result.ok ? result.out : undefined;
}

function git(
  place: Place,
  args: string[],
  env: Record<string, string> = {},
): string {
  const out = tryGit(place, args, env);
  if (out === undefined)
    throw new Error(`git ${args[0]} failed, see ${place.log}`);
  return out;
}

function split(list: string): string[] {
  return list.split("\0").filter((entry) => entry !== "");
}

/** Like existsSync, but a dangling symlink is something too. */
function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function sameFile(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) =>
    lstatSync(path, { throwIfNoEntry: false }),
  );
  if (x === undefined || y === undefined) return x === y;
  if (x.isSymbolicLink() && y.isSymbolicLink())
    return readlinkSync(a) === readlinkSync(b);
  return x.isFile() && y.isFile() && readFileSync(a).equals(readFileSync(b));
}

function copy(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE,
  });
}

function readJson(
  path: string,
  missing?: Record<string, unknown>,
): Record<string, unknown> {
  if (missing !== undefined && !existsSync(path)) return missing;
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}
