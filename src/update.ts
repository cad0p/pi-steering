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
 * The exchanged-out tree is kept: pi processes that are already open go on
 * reading it until they are restarted (see {@link sessionAgentDir}), and
 * {@link undoUpdate} builds from it. An exchange that was cut off (a kill, a
 * power cut) is finished or put back by the next run, see {@link recover}.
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
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { UPDATE_MARKER } from "./internal/session-agent-dir.ts";

const ENGINE = "@cad0p/pi-steering";
const RECURSIVE = { recursive: true } as const;
/** Set for every child, so a launcher that calls us on `pi update` stops there. */
const RUNNING = "PI_STEERING_UPDATING";
const KEEP_OLD_TREES = 3;
const MINUTE = 60_000;
/** The whole run: a stuck download or test must not hold a "pi update" up. */
const LIMIT = 15;
let deadline = Number.POSITIVE_INFINITY;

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
  /**
   * - `done`: the rules on disk are tested ones (or were already the newest).
   * - `refused`: something new failed, and the old rules are still there.
   *   A caller should then leave pi's packages alone too.
   * - `unavailable`: this setup has nothing the command can update.
   */
  readonly status: "done" | "refused" | "unavailable";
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

/** One path to exchange, with the identity of what is on either side. */
interface Step {
  readonly path: string;
  readonly live: string | null;
  readonly next: string | null;
}

/** Written before the first exchange, removed after the last. */
interface Journal {
  readonly stage: string;
  readonly head: string;
  readonly target: string;
  readonly steps: readonly Step[];
}

/** What {@link undoUpdate} needs, kept in the marker beside the new rules. */
interface LastUpdate {
  readonly from: string;
  readonly to: string;
  readonly tree: string;
  readonly packagesMoved: boolean;
}

export function runUpdate(options: UpdateOptions): UpdateResult {
  return guarded(options, (place) => update(place, options.say));
}

/** Put back the rules and packages from before the last update. */
export function undoUpdate(options: UpdateOptions): UpdateResult {
  return guarded(options, (place) => undo(place));
}

function guarded(
  { agentDir, say }: UpdateOptions,
  work: (place: Place) => string,
): UpdateResult {
  const why = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  deadline = Date.now() + LIMIT * MINUTE;
  let place: Place;
  try {
    place = locate(agentDir);
  } catch (error) {
    const message =
      error instanceof Stay
        ? error.message
        : `The steering rules were not updated, and nothing was changed. (${why(error)})`;
    return { status: "unavailable", message };
  }
  let unlock: (() => void) | undefined;
  try {
    unlock = lock(place);
    writeFileSync(place.log, "");
    recover(place, say);
    return { status: "done", message: work(place) };
  } catch (error) {
    const message =
      error instanceof Stay
        ? error.message
        : `The rules update stopped early, so your old rules stay on, unchanged. (${why(error)})`;
    return { status: "refused", message };
  } finally {
    unlock?.();
    deadline = Number.POSITIVE_INFINITY;
  }
}

/**
 * The switch a launcher asks before it runs an update as part of
 * "pi update". It is in the checkout's own git config: per computer, and
 * never a change to commit. Undefined when it was never set.
 */
export function autoUpdate(agentDir: string): boolean | undefined {
  const value = run("git", [
    ...["-C", agentDir, "config", "--local", "--type=bool"],
    ...["--get", "pi-steering.autoUpdate"],
  ]).out.trim();
  return value === "" ? undefined : value === "true";
}

/** Turn the switch, or only read it, and say what is set now. */
export function setAutoUpdate(agentDir: string, on?: boolean): UpdateResult {
  if (
    on !== undefined &&
    !run("git", [
      ...["-C", agentDir, "config", "--local"],
      ...["pi-steering.autoUpdate", String(on)],
    ]).ok
  ) {
    return {
      status: "unavailable",
      message: `The setting could not be saved, because ${agentDir} is not in a git checkout you can write to.`,
    };
  }
  const now = autoUpdate(agentDir) === true;
  return {
    status: "done",
    message: `Automatic rules updates are ${now ? "on: new steering rules come in when you update pi" : "off"}. To turn them ${now ? "off" : "on"}: ${command(agentDir)} --auto ${now ? "off" : "on"}`,
  };
}

/** How the owner can start this command again, to paste into a terminal. */
function command(agentDir: string): string {
  const modules = join(agentDir, "npm", "node_modules");
  if (!existsSync(join(modules, ENGINE, "dist", "update.js"))) {
    return `npx -y ${ENGINE}@next update`;
  }
  const path = join(modules, ".bin", "pi-steering");
  if (/[^\w./@+-]/.test(path))
    return `'${path.replaceAll("'", "'\\''")}' update`;
  const home = homedir() + sep;
  return `${path.startsWith(home) ? `~/${path.slice(home.length)}` : path} update`;
}

function update(place: Place, say: (line: string) => void): string {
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

  return inStage(place, (stage) => {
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
      return note === "" ? "Your steering rules are already the newest." : note;
    }

    say("Testing the new rules before they replace yours...");
    const known = prove(place, stage, head);
    const packages = movedPackages(place, stage);
    const edited = hasOwnWork(place);
    unchangedSince(place, before);
    swap(place, stage, {
      head,
      target,
      touched,
      packagesMoved,
      last: { from: head, to: target, tree: stage, packagesMoved },
    });
    return sentences([
      target === head
        ? "The newest version of the packages your steering rules use is in."
        : "New steering rules are in.",
      known === 0
        ? "They pass their tests."
        : "Nothing that worked before fails now, but some tests already failed on this computer with your old rules, and still do.",
      "Pi sessions that are open now keep the old rules until you close and reopen them.",
      cameAlong(place, touched.length, "came along, as with a git pull"),
      packages.length === 0 ? "" : `Packages updated: ${packages.join(", ")}.`,
      edited
        ? "Your own files and edits that are not committed yet are still there."
        : "",
      note,
      `To go back to the rules you had: ${command(liveAgent(place))} --undo`,
    ]);
  });
}

function undo(place: Place): string {
  const last = readMarker(place).last;
  if (last === undefined || !existsSync(last.tree)) {
    throw new Stay("There is no rules update to undo. Nothing was changed.");
  }
  const head = git(place, ["rev-parse", "HEAD"]).trim();
  if (
    head !== last.to ||
    tryGit(place, ["diff", "--cached", "--quiet"]) === undefined
  ) {
    throw new Stay(
      `${place.root} has other commits since the last rules update, or one in progress, so that update cannot be undone. Nothing was changed.`,
    );
  }
  return inStage(place, (stage) => {
    const before = fingerprint(place);
    let touched: string[];
    try {
      touched = build(place, stage, head, last.from);
    } catch (error) {
      if (error instanceof SkipCommits) throw new Stay(error.message);
      throw error;
    }
    if (last.packagesMoved) {
      const npm = join(place.prefix, "npm");
      copy(join(last.tree, npm), join(stage, npm));
    }
    if (!loads(place, join(stage, place.prefix))) {
      throw new Stay(
        `The rules from before the last update do not load any more, so the ones you have stay on, unchanged. What failed is in ${place.log}.`,
      );
    }
    unchangedSince(place, before);
    swap(place, stage, { ...last, head, target: last.from, touched });
    const agent = liveAgent(place);
    const wasAuto = autoUpdate(agent) === true;
    if (wasAuto) setAutoUpdate(agent, false);
    return sentences([
      "The rules from before the last update are back.",
      "Pi sessions that are open now keep the rules they started with until you close and reopen them.",
      cameAlong(place, touched.length, "went back too"),
      last.packagesMoved
        ? "Your pi packages are the ones from before the update too."
        : "",
      hasOwnWork(place)
        ? "Your own files and edits that are not committed yet are still there."
        : "",
      wasAuto
        ? `Automatic rules updates are off now, or the new rules would come straight back. To turn them on again: ${command(agent)} --auto on`
        : "",
    ]);
  });
}

function sentences(lines: string[]): string {
  return lines.filter((line) => line !== "").join("\n");
}

/** Rules import files beside them, so the checkout moves as a whole. */
function cameAlong(place: Place, files: number, how: string): string {
  if (files === 0) return "";
  return `The rest of ${place.root} ${how}: ${files} ${files === 1 ? "file" : "files"} outside the rules folder.`;
}

function hasOwnWork(place: Place): boolean {
  const folder = `${place.prefix}steering/`;
  const list = ["ls-files", "--others", "--exclude-standard", "--", folder];
  return changes(place, ["HEAD"]).length > 0 || git(place, list) !== "";
}

function unchangedSince(place: Place, before: string): void {
  if (fingerprint(place) === before) return;
  throw new Stay(
    "Something changed in your rules folder while the new rules were being tested, so your old rules stay on, unchanged. Run the update again.",
  );
}

/** Give `work` a private copy; it is gone afterwards unless it was used. */
function inStage(place: Place, work: (stage: string) => string): string {
  const id = new Date().toISOString().replace(/[^0-9]/g, "");
  try {
    return work(join(place.work, id));
  } finally {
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
 * Node cannot exchange two paths in one kernel step, and perl is where git
 * is: renameat2 on Linux, renameatx_np on macOS. [syscall number, AT_FDCWD,
 * flag for "never replace"]; the flag for "exchange" is 2 on both.
 */
const RENAME: Record<string, readonly [number, number, number]> = {
  "linux x64": [316, -100, 1],
  "linux arm64": [276, -100, 1],
  "darwin x64": [488, -2, 4],
  "darwin arm64": [488, -2, 4],
};

/** Both paths change places, or (`exchange` false) `from` becomes `to`. */
interface Move {
  readonly from: string;
  readonly to: string;
  readonly exchange: boolean;
}

/**
 * All moves in one short process that ignores Ctrl-C, so that they are
 * microseconds apart and still finish when this process is killed. Stops at
 * the first that fails.
 */
function movePaths(moves: readonly Move[]): Run {
  const [call, cwd, keep] = RENAME[`${process.platform} ${process.arch}`] ?? [];
  if (call === undefined) return { ok: false, out: "", err: "not supported" };
  const script = `
    $SIG{$_} = "IGNORE" for qw(INT TERM HUP);
    local $/;
    my @moves = split /\\0/, <STDIN>;
    while (my ($flag, $from, $to) = splice(@moves, 0, 3)) {
      syscall(${call}, ${cwd}, $from, ${cwd}, $to, $flag + 0) == 0 or die "$to: $!\\n";
    }`;
  return run("perl", ["-e", script], {
    input: moves
      .flatMap(({ from, to, exchange }) => [exchange ? 2 : keep, from, to])
      .join("\0"),
  });
}

function canExchange(work: string): boolean {
  const probe = join(work, "probe");
  rmSync(probe, { recursive: true, force: true });
  mkdirSync(join(probe, "a", "was-a"), { recursive: true });
  mkdirSync(join(probe, "b", "was-b"), { recursive: true });
  const { ok } = movePaths([
    { from: join(probe, "a"), to: join(probe, "b"), exchange: true },
  ]);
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
    // Older than any run can take: the number now belongs to another process.
    let alive = Date.now() - statSync(path).mtimeMs < 4 * LIMIT * MINUTE;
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
      if (path === markerPath(place)) continue;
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
    `Your own ${path} clashes with the one in your repository. Yours stays, and the rules were not changed.`,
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

/** "name old to new" for each package pi installs by name and that moved. */
function movedPackages(place: Place, stage: string): string[] {
  const npm = join(place.prefix, "npm");
  const { dependencies } = readJson(join(stage, npm, "package.json"), {});
  const version = (root: string, name: string) => {
    const file = join(root, npm, "node_modules", name, "package.json");
    return readJson(file, {}).version;
  };
  return Object.keys(dependencies ?? {}).flatMap((name) => {
    const [old, now] = [version(place.root, name), version(stage, name)];
    return old === now ? [] : [`${name} ${old ?? "(new)"} to ${now}`];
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

function liveAgent(place: Place): string {
  return join(place.root, place.prefix);
}

function markerPath(place: Place): string {
  return `${place.prefix}steering/${UPDATE_MARKER}`;
}

function journalPath(place: Place): string {
  return join(place.work, "swap.json");
}

function swap(
  place: Place,
  stage: string,
  plan: {
    readonly head: string;
    readonly target: string;
    readonly touched: readonly string[];
    readonly packagesMoved: boolean;
    readonly last?: LastUpdate;
  },
): void {
  deadline = Number.POSITIVE_INFINITY;
  excludeMarker(place, `/${markerPath(place)}`);
  const previous = [
    join(stage, place.prefix),
    ...readMarker(place).previous,
  ].slice(0, KEEP_OLD_TREES);
  writeFileSync(
    join(stage, markerPath(place)),
    JSON.stringify({ previous, last: plan.last }),
  );

  // Files the new rules import come before the rules, dropped ones after.
  const stays = (path: string) => present(join(stage, path));
  const paths = [
    ...plan.touched.filter(stays),
    ...(plan.packagesMoved ? [`${place.prefix}npm`] : []),
    `${place.prefix}steering`,
    ...plan.touched.filter((path) => !stays(path)),
  ];
  const journal: Journal = {
    stage,
    head: plan.head,
    target: plan.target,
    steps: paths
      .map((path) => ({
        path,
        live: fileId(join(place.root, path)),
        next: fileId(join(stage, path)),
      }))
      .filter(({ live, next }) => live !== next),
  };
  for (const { path, live, next } of journal.steps) {
    if (live === null) mkdirSync(dirname(join(place.root, path)), RECURSIVE);
    if (next === null) mkdirSync(dirname(join(stage, path)), RECURSIVE);
  }
  writeFileSync(journalPath(place), JSON.stringify(journal), { flush: true });

  // A Ctrl-C from here on would leave the last steps to the next run.
  const hold = () => {};
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, hold);
  try {
    const done = movePaths(
      journal.steps.map((step) =>
        toMove(place, journal, step, step.next === null),
      ),
    );
    if (!done.ok) throw new Error(done.err.trim());
    moveHead(place, plan.target, plan.head);
    if (!loads(place, liveAgent(place))) {
      throw new Error("the rules did not load once they were in place");
    }
    rmSync(journalPath(place));
  } catch (error) {
    appendFileSync(place.log, `${String(error)}\n`);
    rollBack(place, journal);
    throw new Stay(
      `The other rules could not be put in place, so the ones you had are back on. What happened is in ${place.log}.`,
    );
  } finally {
    for (const signal of signals) process.off(signal, hold);
  }
}

/** Out of the live tree, or into it, or both at once. */
function toMove(
  place: Place,
  { stage }: Journal,
  { path, live, next }: Step,
  out: boolean,
): Move {
  const [mine, other] = [join(place.root, path), join(stage, path)];
  return {
    from: out ? mine : other,
    to: out ? other : mine,
    exchange: live !== null && next !== null,
  };
}

/** Whether the live path now is what the journal says would come in. */
function isDone(place: Place, { path, live, next }: Step): boolean {
  return live !== next && fileId(join(place.root, path)) === next;
}

/** Undo the steps that were done, newest first. */
function rollBack(place: Place, journal: Journal): void {
  let whole = true;
  for (const step of [...journal.steps].reverse()) {
    if (!isDone(place, step)) continue;
    const back = movePaths([toMove(place, journal, step, step.next !== null)]);
    if (back.ok) continue;
    whole = false;
    appendFileSync(place.log, `back: ${back.err}\n`);
  }
  if (git(place, ["rev-parse", "HEAD"]).trim() !== journal.head) {
    moveHead(place, journal.head, journal.target);
  }
  if (!whole) {
    throw new Stay(
      `The rules update stopped halfway and could not be put back. The next run tries again. What happened is in ${place.log}.`,
    );
  }
  rmSync(journalPath(place));
}

/**
 * A run that was killed during the exchange left its journal. When only the
 * end was missing, finish it; else put the old files back. The other tree
 * is set aside, not deleted: something may have been edited in between.
 */
function recover(place: Place, say: (line: string) => void): void {
  let journal: Journal;
  try {
    journal = readJson(journalPath(place)) as unknown as Journal;
  } catch {
    rmSync(journalPath(place), { force: true });
    return;
  }
  const { stage, head, target, steps } = journal;
  const now = git(place, ["rev-parse", "HEAD"]).trim();
  const done = steps.filter((step) => isDone(place, step));
  if (done.length === 0 || (now !== head && now !== target)) {
    // Never started, or the owner has committed since: theirs to keep.
    rmSync(journalPath(place));
  } else if (done.length === steps.length) {
    if (now !== target) moveHead(place, target, head);
    rmSync(journalPath(place));
    say(
      "An earlier rules update was cut off at its last step. It is finished now.",
    );
  } else {
    rollBack(place, journal);
    renameSync(stage, join(place.work, `cut-off-${basename(stage)}`));
    say(
      "An earlier rules update was cut off halfway. The rules you had before it are back, whole.",
    );
  }
}

function moveHead(place: Place, to: string, from: string): void {
  if (to === from) return;
  git(place, ["update-ref", "-m", "pi-steering update", "HEAD", to, from]);
  git(place, ["read-tree", to]);
  tryGit(place, ["update-index", "-q", "--refresh"]);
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

function readMarker(place: Place): {
  previous: string[];
  last?: LastUpdate;
} {
  try {
    const { previous, last } = readJson(join(place.root, markerPath(place)));
    return {
      previous: (previous as string[]).filter((tree) => existsSync(tree)),
      last: last as LastUpdate,
    };
  } catch {
    return { previous: [] };
  }
}

/** Drop every old tree the live marker no longer names. */
function prune(place: Place): void {
  // An exchange that could not be put back still needs both trees.
  if (existsSync(journalPath(place))) return;
  const kept = readMarker(place).previous;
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
    readonly input?: string;
  } = {},
): Run {
  const left = Math.max(1, deadline - Date.now());
  const env: NodeJS.ProcessEnv = { ...process.env, [RUNNING]: "1" };
  // A caller's GIT_DIR (a hook, a rebase) must not redirect us.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX)$/.test(key))
      delete env[key];
  }
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    timeout: Math.min(options.timeout ?? 5 * MINUTE, left),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(options.input === undefined ? {} : { input: options.input }),
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const ok = result.status === 0;
  if (options.log !== undefined) {
    appendFileSync(
      options.log,
      `$ ${[file, ...args].join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `${result.error.message}\n` : ""}`,
    );
  }
  if (Date.now() > deadline) {
    throw new Stay(
      `The rules update took longer than ${LIMIT} minutes, so it stopped and your old rules stay on, unchanged.`,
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

/** Which file or folder a path is, whatever is in it; null for none. */
function fileId(path: string): string | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : `${stat.dev}:${stat.ino}`;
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
