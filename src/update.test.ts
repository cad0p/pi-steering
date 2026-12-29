// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * `pi-steering update` on real git checkouts. The engine, pi and the
 * package manager in the fixture are small stand-ins: what is under test is
 * which files are live before, during and after, and what the owner is told.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sessionAgentDir } from "./internal/session-agent-dir.ts";
import {
  autoUpdate,
  runUpdate,
  setAutoUpdate,
  type UpdateResult,
  undoUpdate,
  updateIfAuto,
} from "./update.ts";

const RULES = "agent/steering/index.ts";
const OLD = "// rules: one\n";
const NEW = "// rules: one, two\n";

let base: string;
let mine: string;
let theirs: string;
let agentDir: string;
const saved = { ...process.env };

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

/** Commit `files` (null deletes) to the owner's repository. */
function publish(files: Record<string, string | null>): void {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(theirs, path));
    else write(theirs, { [path]: text });
  }
  git(theirs, "add", "-A");
  git(theirs, "commit", "-qm", "rules");
  git(theirs, "push", "-q", "origin", "HEAD:main");
}

function update(): UpdateResult {
  return runUpdate({ agentDir, say: () => {} });
}

function undo(): UpdateResult {
  return undoUpdate({ agentDir, say: () => {} });
}

/** An update in its own process, killed (-9) after that many moves. */
function killedUpdate(moves: number): void {
  write(base, { cut: String(moves) });
  const child = spawnSync(process.execPath, [
    ...["--input-type=module", "-e"],
    `import { runUpdate } from ${JSON.stringify(import.meta.resolve("./update.ts"))};
     console.log(runUpdate({ agentDir: ${JSON.stringify(agentDir)}, say() {} }));`,
  ]);
  assert.equal(child.signal, "SIGKILL", `${child.stdout}${child.stderr}`);
  rmSync(join(base, "cut"));
}

function live(path: string): string {
  return readFileSync(join(mine, path), "utf8");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-steering-update-")));
  mine = join(base, "mine");
  theirs = join(base, "theirs");
  agentDir = join(mine, "agent");
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] = "t";
    process.env[`GIT_${who}_EMAIL`] = "t@example.com";
  }
  // Stand-ins: "pi update" can fail, "npm run test" runs steering/check.sh.
  write(base, {
    "bin/pi": "#!/bin/sh\n[ ! -e $PI_FAILS ]\n",
    "bin/npm": "#!/bin/sh\nexec sh ./check.sh\n",
    // With a "cut" file: only so many of the moves, then the caller dies.
    // With a "lazy" file: the trial move works, the real ones only claim to.
    // /usr/bin first: Homebrew's perl on a Mac cannot exchange paths.
    "bin/perl": `#!/bin/bash
PATH="/usr/bin:${saved["PATH"]}"
[ -e ${base}/cut ] || [ -e ${base}/lazy ] || exec perl "$@"
cat > ${base}/moves
[ "$(tr -cd '\\0' < ${base}/moves | wc -c)" -gt 2 ] || exec perl "$@" < ${base}/moves
[ ! -e ${base}/lazy ] || exit 0
perl -0 -ne "print if $. <= 3 * $(cat ${base}/cut)" ${base}/moves | perl "$@"
kill -9 $PPID
`,
  });
  for (const name of ["pi", "npm", "perl"])
    execFileSync("chmod", ["+x", join(base, "bin", name)]);
  process.env["PI_FAILS"] = join(base, "pi-fails");
  process.env["PATH"] = `${join(base, "bin")}:${saved["PATH"]}`;

  git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(base, "clone", "-q", "origin.git", "theirs");
  git(theirs, "checkout", "-q", "-B", "main");
  publish({
    [RULES]: OLD,
    "agent/steering/helper.ts": "// a\n// b\n// c\n// d\n// e\n",
    "agent/steering/package.json": `{"scripts":{"test":"-"}}`,
    "agent/steering/check.sh": "exit 0\n",
    "agent/settings.json": `{"packages":["npm:@cad0p/pi-steering@next"]}`,
    "agent/npm/package.json": "{}",
    ".gitignore": "node_modules\n",
  });
  git(base, "clone", "-q", "-b", "main", "origin.git", "mine");
  const engine =
    "agent/npm/node_modules/@cad0p/pi-steering/dist/bin/pi-steering.js";
  write(mine, {
    [engine]: `
      const text = require("node:fs").readFileSync(process.env.PI_CODING_AGENT_DIR + "/steering/index.ts", "utf8");
      if (text.includes("broken")) process.exit(1);
      const userRules = text.slice(10).trim().split(", ").map((name) => ({ name }));
      console.log(JSON.stringify({ plugins: [], userRules, disabled: { rules: [], plugins: [] } }));
    `,
  });
});

afterEach(() => {
  // In place: Node 24 gives a child without an env option the original
  // process.env, not an object that replaced it.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(base, { recursive: true, force: true });
});

describe("pi-steering update", () => {
  it("brings the new rules in and keeps the owner's file and edit", () => {
    write(mine, {
      "agent/steering/own.ts": "// mine\n",
      "agent/steering/helper.ts": "// a\n// b\n// c\n// d\n// my line\n",
    });
    publish({
      [RULES]: NEW,
      "agent/steering/helper.ts": "// new line\n// b\n// c\n// d\n// e\n",
      "agent/lib/fresh.ts": "// fresh\n",
      "agent/steering/check.sh": "exit 0 #\n",
    });
    assert.equal(sessionAgentDir(agentDir), agentDir);

    const { status, message } = update();

    assert.equal(status, "done", message);
    assert.deepEqual(message.split("\n"), [
      "New steering rules are in.",
      "They pass their tests.",
      "Pi sessions that are open now keep the old rules until you close and reopen them.",
      `The rest of ${mine} came along, as with a git pull: 1 file outside the rules folder.`,
      "Your own files and edits that are not committed yet are still there.",
      "To go back to the rules you had: npx -y @cad0p/pi-steering@next update --undo",
    ]);
    assert.equal(live(RULES), NEW);
    assert.equal(live("agent/lib/fresh.ts"), "// fresh\n");
    assert.equal(live("agent/steering/own.ts"), "// mine\n");
    assert.equal(
      live("agent/steering/helper.ts"),
      "// new line\n// b\n// c\n// d\n// my line\n",
    );
    assert.equal(
      git(mine, "rev-parse", "HEAD"),
      git(theirs, "rev-parse", "HEAD"),
    );
    assert.equal(
      git(mine, "status", "--short"),
      " M agent/steering/helper.ts\n?? agent/steering/own.ts\n",
    );
    // This process loaded the rules before the update: it stays on them.
    const open = sessionAgentDir(agentDir);
    assert.notEqual(open, agentDir);
    assert.equal(readFileSync(join(open, "steering/index.ts"), "utf8"), OLD);

    assert.equal(
      update().message,
      "Your steering rules are already the newest.",
    );
  });

  it("leaves everything as it was when something new fails", () => {
    const head = git(mine, "rev-parse", "HEAD");
    const unchanged = ({ status, message }: UpdateResult, why: RegExp) => {
      assert.equal(status, "refused");
      assert.match(message, why);
      assert.match(message, /your old rules stay on, unchanged\./);
      assert.equal(live(RULES), OLD);
      assert.equal(git(mine, "rev-parse", "HEAD"), head);
      assert.equal(git(mine, "status", "--short"), "");
      assert.equal(sessionAgentDir(agentDir), agentDir);
    };
    publish({ [RULES]: "// broken\n" });
    unchanged(update(), /did not pass their tests/);

    publish({
      [RULES]: NEW,
      "agent/steering/check.sh": "echo '✖ two (1.5ms)'; exit 1\n",
    });
    unchanged(update(), /did not pass their tests/);

    publish({ "agent/steering/check.sh": "exit 0\n" });
    write(base, { "pi-fails": "" });
    unchanged(update(), /could not be downloaded/);

    git(mine, "remote", "set-url", "origin", join(base, "gone.git"));
    unchanged(update(), /could not be downloaded/);
  });

  it("does not hold a test against the new rules that failed before", () => {
    publish({ "agent/steering/check.sh": "echo '✖ here (1ms)'; exit 1\n" });
    git(mine, "pull", "-q");
    publish({ [RULES]: NEW });
    const { status, message } = update();
    assert.equal(status, "done", message);
    assert.match(message, /some tests already failed on this computer/);
    assert.equal(live(RULES), NEW);
  });

  it("never replaces a file of the owner's", () => {
    write(mine, { "agent/steering/two.ts": "// mine\n" });
    publish({ [RULES]: NEW, "agent/steering/two.ts": "// theirs\n" });
    assert.match(
      update().message,
      /Yours stays, and the rules were not changed/,
    );
    assert.equal(live("agent/steering/two.ts"), "// mine\n");
    assert.equal(live(RULES), OLD);
  });

  it("undoes the last update and keeps what the owner did since", () => {
    const head = git(mine, "rev-parse", "HEAD");
    assert.match(undo().message, /no rules update to undo/);
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    setAutoUpdate(agentDir, true);
    assert.equal(update().status, "done");
    write(mine, {
      "agent/steering/own.ts": "// mine\n",
      "agent/steering/helper.ts": "// a\n// b\n// c\n// d\n// my line\n",
    });

    const { status, message } = undo();

    assert.equal(status, "done", message);
    assert.match(
      message,
      /^The rules from before the last update are back\.$/m,
    );
    assert.match(message, /^Automatic rules updates are off now/m);
    assert.equal(autoUpdate(agentDir), false);
    assert.equal(live(RULES), OLD);
    assert.equal(existsSync(join(mine, "agent/lib/fresh.ts")), false);
    assert.equal(git(mine, "rev-parse", "HEAD"), head);
    assert.equal(
      git(mine, "status", "--short"),
      " M agent/steering/helper.ts\n?? agent/steering/own.ts\n",
    );
    assert.match(live("agent/steering/helper.ts"), /my line/);
    assert.equal(undo().status, "refused");

    assert.equal(update().status, "done");
    assert.equal(live(RULES), NEW);
    assert.match(live("agent/steering/helper.ts"), /my line/);
  });

  it("puts the old rules back after a kill halfway", () => {
    const head = git(mine, "rev-parse", "HEAD");
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(1);
    assert.equal(live(RULES), OLD);
    assert.ok(existsSync(join(mine, "agent/lib/fresh.ts")));

    write(base, { "pi-fails": "" }); // so that nothing new comes in after it
    const said: string[] = [];
    runUpdate({ agentDir, say: (line) => said.push(line) });

    assert.match(said[0] ?? "", /cut off halfway\. .* are back\./);
    assert.equal(live(RULES), OLD);
    assert.equal(git(mine, "rev-parse", "HEAD"), head);
    assert.equal(git(mine, "status", "--short"), "");
  });

  it("finishes an update that was killed at its last step", () => {
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(2);
    assert.equal(live(RULES), NEW);

    assert.match(update().message, /already the newest/);
    assert.equal(git(mine, "status", "--short"), "");
    assert.equal(undo().status, "done");
    assert.equal(live(RULES), OLD);
  });

  it("recovers from a second kill, during the recovery itself", () => {
    const head = git(mine, "rev-parse", "HEAD").trim();
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    const target = git(theirs, "rev-parse", "HEAD").trim();
    const settled = () => {
      assert.equal(git(mine, "status", "--short"), "");
      assert.equal(live(RULES), git(mine, "show", `HEAD:${RULES}`));
    };
    // Files back, HEAD not yet.
    killedUpdate(0);
    git(mine, "update-ref", "HEAD", target);
    write(base, { "pi-fails": "" });
    assert.equal(update().status, "refused");
    assert.equal(git(mine, "rev-parse", "HEAD").trim(), head);
    settled();
    // Files in, HEAD too, the index not yet.
    rmSync(join(base, "pi-fails"));
    killedUpdate(2);
    git(mine, "update-ref", "HEAD", target);
    assert.equal(update().status, "done");
    assert.equal(live(RULES), NEW);
    settled();
  });

  it("puts the old rules back when the new ones stopped loading", () => {
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(2);
    write(mine, { [RULES]: "// broken by hand\n" });
    const said: string[] = [];
    // Switched off, so nothing new comes in after it.
    setAutoUpdate(agentDir, false);
    updateIfAuto({ agentDir, say: (line) => said.push(line) });
    assert.equal(live(RULES), OLD);
    assert.equal(git(mine, "status", "--short"), "");
    const aside = /miss it, look in (.*)\.$/.exec(said[0] ?? "")?.[1] ?? "";
    assert.equal(
      readFileSync(join(aside, RULES), "utf8"),
      "// broken by hand\n",
    );
  });

  it("does not call an update finished that git took back", () => {
    const head = git(mine, "rev-parse", "HEAD");
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(2);
    assert.equal(live(RULES), NEW);
    git(mine, "checkout", "-q", ".");
    updateIfAuto({ agentDir, say: () => {} });
    assert.equal(git(mine, "rev-parse", "HEAD"), head);
    assert.equal(git(mine, "status", "--short"), "");
    assert.equal(update().status, "done");
    assert.equal(live(RULES), NEW);
  });

  it("says so when the owner committed onto a half update", () => {
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(1);
    git(mine, "commit", "-q", "--allow-empty", "-m", "mine");
    const { status, message } = update();
    assert.equal(status, "refused");
    const aside = /are in (.*)\.$/.exec(message)?.[1] ?? "";
    assert.equal(readFileSync(join(aside, RULES), "utf8"), NEW);
    assert.equal(live(RULES), OLD);
    assert.match(update().message, /not in your repository yet/);
  });

  it("keeps a file the owner made while the tests ran", () => {
    for (const path of ["agent/lib/fresh.ts", "agent/steering/own/x.ts"]) {
      write(mine, { "agent/steering/own/y.ts": "// mine\n" });
      const file = join(mine, path);
      publish({
        [RULES]: `${NEW}// ${path}\n`,
        "agent/lib/fresh.ts": "// fresh\n",
        "agent/steering/check.sh": `mkdir -p '${dirname(file)}'; echo mine > '${file}'\n`,
      });
      const { status, message } = update();
      assert.equal(status, "refused");
      assert.match(message, /^Something changed beside your rules/);
      assert.equal(readFileSync(file, "utf8"), "mine\n");
      assert.equal(live(RULES), OLD);
      rmSync(file);
    }
  });

  it("names the rules that went away, and says when nothing was tested", () => {
    publish({
      [RULES]: "// rules: two\n",
      "agent/steering/package.json": "{}",
    });
    const { message } = update();
    assert.match(message, /^They load\. They have no tests of their own\.$/m);
    assert.match(
      message,
      /^These rules are not in the new version any more: one\.$/m,
    );
  });

  it("refuses while git hides an edit from it", () => {
    write(mine, { "agent/steering/helper.ts": "// hidden\n" });
    git(mine, "update-index", "--skip-worktree", "agent/steering/helper.ts");
    publish({ [RULES]: NEW });
    assert.match(update().message, /^Git was told to overlook your changes to/);
    assert.equal(live("agent/steering/helper.ts"), "// hidden\n");
  });

  it("finds the system's perl behind one that cannot exchange paths", () => {
    write(base, { "bin/perl": "#!/bin/sh\nexit 255\n" });
    publish({ [RULES]: NEW });
    const { status, message } = update();
    assert.equal(status, "done", message);
    assert.equal(live(RULES), NEW);
  });

  it("does not believe a perl that says it moved the files", () => {
    const head = git(mine, "rev-parse", "HEAD");
    write(base, { lazy: "" });
    // Two moves: the stand-in takes a single one for the trial.
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    const { status, message } = update();
    assert.equal(status, "refused", message);
    assert.match(message, /The rules you had before it are back\./);
    assert.equal(live(RULES), OLD);
    assert.equal(git(mine, "rev-parse", "HEAD"), head);
    assert.equal(git(mine, "status", "--short"), "");
    rmSync(join(base, "lazy"));
    assert.equal(update().status, "done");
    assert.equal(live(RULES), NEW);
  });

  it("says that files may be mixed when it cannot finish a cut-off update", () => {
    publish({ [RULES]: NEW, "agent/lib/fresh.ts": "// fresh\n" });
    killedUpdate(1);
    const arch = process.arch;
    // No exchange is known for this one, whatever perl there is.
    Object.defineProperty(process, "arch", { value: "other" });
    try {
      const { status, message } = update();
      assert.equal(status, "refused", message);
      assert.match(message, /was cut off.*old and new files may be mixed/);
    } finally {
      Object.defineProperty(process, "arch", { value: arch });
    }
    assert.equal(update().status, "done");
    assert.equal(live(RULES), NEW);
  });

  it("tells a setup it cannot update from rules it refused", () => {
    rmSync(join(mine, ".git"), { recursive: true });
    const { status, message } = update();
    assert.equal(status, "unavailable");
    assert.match(message, /not kept in git.*Nothing was changed\./);
  });

  it("remembers the automatic switch without a change to commit", () => {
    assert.equal(autoUpdate(agentDir), undefined);
    assert.match(setAutoUpdate(agentDir).message, /are off\. .* --auto on$/);
    assert.match(
      setAutoUpdate(agentDir, true).message,
      /are on: .* --auto off$/,
    );
    assert.equal(autoUpdate(agentDir), true);
    assert.equal(git(mine, "status", "--short"), "");
  });

  it("never leaves a moment without rules", async () => {
    publish({ [RULES]: NEW });
    const done = join(base, "done");
    const watcher = spawn(process.execPath, [
      "-e",
      `const fs = require("node:fs"); let reads = 0; const seen = {};
       console.log("up");
       while (!fs.existsSync(${JSON.stringify(done)})) {
         let text; try { text = fs.readFileSync(${JSON.stringify(join(mine, RULES))}, "utf8"); } catch (e) { text = e.code; }
         seen[text] = true; reads++;
       }
       console.log(JSON.stringify({ reads, seen: Object.keys(seen) }));`,
    ]);
    let out = "";
    watcher.stdout.on("data", (chunk) => {
      out += chunk;
    });
    while (!out.includes("up")) await new Promise((r) => setTimeout(r, 20));
    const { status, message } = update();
    writeFileSync(done, ""); // before any assert: the watcher waits for it
    await new Promise((r) => watcher.on("close", r));
    assert.equal(status, "done", message);
    const { reads, seen } = JSON.parse(out.split("\n")[1] as string);
    assert.ok(reads > 100, `only ${reads} reads`);
    assert.deepEqual(seen, [OLD, NEW]);
    assert.ok(existsSync(join(mine, RULES)));
  });
});
