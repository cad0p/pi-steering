// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Tests for the git plugin's `no-main-commit` rule
 * (`./no-main-commit.ts`).
 *
 * These verify the rule definition itself - pattern shape, `when`
 * wiring, `noOverride` semantics, dynamic reason text - against the
 * evaluator pipeline. Each test constructs a minimal config with the
 * plugin loaded and runs a bash tool_call through `buildEvaluator`.
 *
 * End-to-end wiring (walker branch state driving predicate behavior,
 * plugin registration) is in `../integration.test.ts`; the
 * github-flavored specialization lives in `./no-main-commit-github.test.ts`.
 */

import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { describe, it } from "node:test";
import type {
  BashToolCallEvent,
  ExecResult as PiExecResult,
} from "@earendil-works/pi-coding-agent";
import {
  makeCtx,
  makeTrackedHost,
  patternLeaf,
} from "../../../__test-helpers__.ts";
import { buildEvaluator } from "../../../evaluator.ts";
import { resolvePlugins } from "../../../plugin-merger.ts";
import { PROTECTED_BRANCH_PATTERN } from "../helpers/patterns.ts";
import gitPlugin from "../index.ts";
import { noMainCommit } from "./no-main-commit.ts";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function bashEvent(command: string): BashToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "t1",
    toolName: "bash",
    input: { command },
  };
}

/**
 * Build an evaluator that includes the git plugin with a stub `exec`
 * returning the given fake branch on `git branch --show-current`.
 * Every other `git` call (including `git config --get
 * remote.origin.url`) returns exit 1, so predicates fall back to
 * their `onUnknown` policy. The github-flavored
 * `noMainCommitGithub` specialization (more specific via
 * `remote: { pattern: ..., onUnknown: "allow" }`) skips on the
 * resulting no-origin signal, and tests in this scope cleanly
 * exercise the generic `noMainCommit` rule.
 *
 * Tests that need to exercise the github-flavored rule (or the
 * non-github fall-through path) use {@link buildWithBranchAndRemote}
 * in `./no-main-commit-github.test.ts` — it parameterizes the origin
 * URL.
 */
function buildWithBranch(
  branchName: string,
  config: Parameters<typeof buildEvaluator>[0] = {},
) {
  const host = makeTrackedHost({
    exec: async (cmd, args): Promise<PiExecResult> => {
      if (
        cmd === "git" &&
        args[0] === "branch" &&
        args[1] === "--show-current"
      ) {
        return {
          stdout: `${branchName}\n`,
          stderr: "",
          code: 0,
          killed: false,
        };
      }
      // The same-repository check asks git for its git dir; one repo, one dir.
      if (
        cmd === "git" &&
        args.at(-2) === "rev-parse" &&
        args.at(-1) === "--absolute-git-dir"
      ) {
        return gitOk("/repo/.git\n");
      }
      return gitRefused();
    },
  });
  const plugins = [gitPlugin, ...(config.plugins ?? [])];
  const resolved = resolvePlugins(plugins, config, ["cwd"]);
  const evaluator = buildEvaluator(config, resolved, host);
  return { evaluator, host };
}

/** A git read this fixture cannot answer: not a repository, or not modelled. */
function gitRefused(): PiExecResult {
  return { stdout: "", stderr: "not a repository", code: 128, killed: false };
}

function gitOk(stdout: string): PiExecResult {
  return { stdout, stderr: "", code: 0, killed: false };
}

/**
 * The git dir a fixture path carries: a repository's `<path>/.git`, or the
 * path itself when the fixture already names a git dir.
 */
function gitDirOf(path: string): string {
  return path.endsWith("/.git") ? path : `${path}/.git`;
}

/** The fixture repository a git dir names, if the map holds one. */
function repoOfGitDir(
  branchAt: ReadonlyMap<string, string>,
  gitDir: string,
): string | undefined {
  for (const path of branchAt.keys()) {
    if (gitDirOf(path) === gitDir) return path;
  }
  return undefined;
}

/**
 * The git dir git itself would resolve for a `-C` / `--git-dir` replay run in
 * `cwd` — the mini-model behind the predicate's `rev-parse
 * --absolute-git-dir` read. A relative value resolves against the running dir,
 * exactly as git does; `null` means a path this fixture does not model.
 */
function resolveGitDir(
  replay: readonly string[],
  cwd: string,
  branchAt: ReadonlyMap<string, string>,
): string | null {
  let dir = cwd;
  let gitDir: string | null = null;
  for (let i = 0; i < replay.length; i += 1) {
    const token = replay[i] ?? "";
    if (token === "-C") {
      i += 1;
      const value = replay[i] ?? "";
      dir = isAbsolute(value) ? value : join(dir, value);
      continue;
    }
    if (token === "--git-dir" || token.startsWith("--git-dir=")) {
      let value = token.slice("--git-dir=".length);
      if (token === "--git-dir") {
        i += 1;
        value = replay[i] ?? "";
      }
      gitDir = isAbsolute(value) ? value : join(dir, value);
      continue;
    }
    return null;
  }
  if (gitDir !== null) {
    // A git dir names a repository the fixture may hold by its WORK TREE.
    return repoOfGitDir(branchAt, gitDir) === undefined ? null : gitDir;
  }
  return branchAt.has(dir) ? gitDirOf(dir) : null;
}

/**
 * Build an evaluator over a set of FIXTURE REPOSITORIES: `branchAt` maps a
 * repository path (a working tree, or a git dir when the key ends `/.git`) to
 * the branch it carries (`""` = detached). It answers the three reads the
 * branch predicate makes — the branch in a cwd, the branch through
 * `--git-dir`, and `rev-parse --absolute-git-dir` for a `-C`/`--git-dir`
 * replay — so a test can pin WHICH repository a commit is judged against.
 */
function buildWithBranches(
  branchAt: ReadonlyMap<string, string>,
  config: Parameters<typeof buildEvaluator>[0] = {},
) {
  const answerBranch = (path: string | undefined): PiExecResult => {
    const branchName = path === undefined ? undefined : branchAt.get(path);
    if (branchName === undefined) return gitRefused();
    return gitOk(branchName === "" ? "" : `${branchName}\n`);
  };
  const host = makeTrackedHost({
    exec: async (cmd, args, cwd): Promise<PiExecResult> => {
      if (cmd !== "git") return gitRefused();
      if (args[0] === "branch" && args[1] === "--show-current") {
        return answerBranch(branchAt.has(cwd) ? cwd : undefined);
      }
      if (
        args[0] === "--git-dir" &&
        args[2] === "branch" &&
        args[3] === "--show-current"
      ) {
        return answerBranch(repoOfGitDir(branchAt, args[1] ?? ""));
      }
      if (args.at(-2) === "rev-parse" && args.at(-1) === "--absolute-git-dir") {
        const gitDir = resolveGitDir(args.slice(0, -2), cwd, branchAt);
        return gitDir === null ? gitRefused() : gitOk(`${gitDir}\n`);
      }
      return gitRefused();
    },
  });
  const plugins = [gitPlugin, ...(config.plugins ?? [])];
  const resolved = resolvePlugins(plugins, config, ["cwd"]);
  const evaluator = buildEvaluator(config, resolved, host);
  return { evaluator, host };
}

// ---------------------------------------------------------------------------
// no-main-commit
// ---------------------------------------------------------------------------

describe("rules: no-main-commit shape", () => {
  it("exists on the plugin with the expected routing + strict flag", () => {
    const rule = gitPlugin.rules?.find((r) => r.name === "no-main-commit");
    assert.ok(rule);
    assert.equal(rule.tool, "bash");
    if (rule.tool !== "bash") throw new Error("narrow");
    assert.equal(rule.command, "git");
    assert.equal(rule.noOverride, true);
    const when = rule.when as Record<string, unknown>;
    assert.equal(when["subcommand"], "commit");
    assert.ok("branch" in when);
    // The one carve-out, named as a REGISTERED predicate (never an inline
    // `condition:` closure): a repository with no commits may make its
    // first one here. `false` is what the rule fires ON, so the exemption
    // is the value the leaf reports only when every clause holds.
    assert.equal(when["isFirstCommit"], false);
    assert.ok(
      !("condition" in when),
      "a shipped rule names a registered predicate, not an inline condition:",
    );
  });

  it("fires on `git commit` when branch predicate resolves to main", async () => {
    const { evaluator } = buildWithBranch("main");
    const res = await evaluator.evaluate(
      bashEvent("git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.match(res.reason!, /\[steering:no-main-commit@[^\]]+\]/);
  });

  it("allows `git commit` on a feature branch", async () => {
    const { evaluator } = buildWithBranch("feat-login");
    const res = await evaluator.evaluate(
      bashEvent("git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.equal(res, undefined);
  });

  it("fires on each protected-branch alias (master / mainline / trunk)", async () => {
    for (const branchName of ["master", "mainline", "trunk"]) {
      const { evaluator } = buildWithBranch(branchName);
      const res = await evaluator.evaluate(
        bashEvent("git commit -m 'x'"),
        makeCtx("/repo"),
        0,
      );
      assert.ok(
        res && res.block === true,
        `expected block for branch=${branchName}`,
      );
    }
  });

  it("does NOT fire on git log (non-commit subcommand) even on main", async () => {
    const { evaluator } = buildWithBranch("main");
    const res = await evaluator.evaluate(
      bashEvent("git log --oneline"),
      makeCtx("/repo"),
      0,
    );
    assert.equal(res, undefined);
  });

  it("catches `git -C /other commit` via pre-subcommand flag slot", async () => {
    const { evaluator } = buildWithBranch("main");
    const res = await evaluator.evaluate(
      bashEvent("git -C /other commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
  });

  it("uses the repository named by git -C, and fails closed when that path is unreadable", async () => {
    const branchAt = new Map([
      ["/session/main", "main"],
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
      ["/target/feature", "feat-login"],
      ["/target/detached", ""],
    ]);
    const host = makeTrackedHost({
      exec: async (cmd, args, cwd): Promise<PiExecResult> => {
        if (
          cmd === "git" &&
          args[0] === "branch" &&
          args[1] === "--show-current"
        ) {
          const branchName = branchAt.get(cwd);
          return branchName === undefined
            ? {
                stdout: "",
                stderr: "not a repository",
                code: 128,
                killed: false,
              }
            : {
                stdout: branchName === "" ? "" : `${branchName}\n`,
                stderr: "",
                code: 0,
                killed: false,
              };
        }
        return { stdout: "", stderr: "unavailable", code: 1, killed: false };
      },
    });
    const evaluator = buildEvaluator(
      {},
      resolvePlugins([gitPlugin], {}, ["cwd"]),
      host,
    );
    const evaluate = (cwd: string, command: string) =>
      evaluator.evaluate(bashEvent(command), makeCtx(cwd), 0);

    // Session cwd is protected, but the explicit target is a feature repo.
    // The branch query must follow -C, not the session's branch.
    assert.equal(
      await evaluate("/session/main", "git -C /target/feature commit -m 'x'"),
      undefined,
    );

    // Conversely, a main target is blocked even from a feature-branch session.
    const mainTarget = await evaluate(
      "/session/feature",
      "git -C /target/main commit -m 'x'",
    );
    assert.ok(
      mainTarget && mainTarget.block === true,
      `main -C target should block; exec calls: ${JSON.stringify(host.execCalls)}`,
    );

    // A detached target has no branch name to confirm, so it remains fail-closed.
    const detachedTarget = await evaluate(
      "/session/feature",
      "git -C /target/detached commit -m 'x'",
    );
    assert.ok(detachedTarget && detachedTarget.block === true);

    // The walker cannot resolve this target. It must not fall back to the
    // feature branch of the session cwd and allow a commit whose repo is unknown.
    const unreadableTarget = await evaluate(
      "/session/feature",
      "git -C $TARGET commit -m 'x'",
    );
    assert.ok(unreadableTarget && unreadableTarget.block === true);

    const branchQueries = host.execCalls.filter(
      (call) =>
        call.cmd === "git" &&
        call.args[0] === "branch" &&
        call.args[1] === "--show-current",
    );
    assert.deepEqual(
      branchQueries.map((call) => call.cwd),
      ["/target/feature", "/target/main", "/target/detached"],
      "static -C targets get branch reads in their own repository; the dynamic target is never guessed from the session cwd",
    );
  });

  it("folds repeated -C targets in order; a later absolute target resets the cwd", async () => {
    const branchAt = new Map([
      ["/session/main", "main"],
      ["/session/main/a/b", "feat-login"],
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
      ["/target/feature", "feat-login"],
    ]);
    const { evaluator } = buildWithBranches(branchAt);
    const evaluate = (cwd: string, command: string) =>
      evaluator.evaluate(bashEvent(command), makeCtx(cwd), 0);

    // Relative targets extend the previous -C target left-to-right.
    assert.equal(
      await evaluate("/session/main", "git -C a -C b commit -m 'x'"),
      undefined,
    );

    // Relative then absolute: the last absolute target replaces the path.
    assert.equal(
      await evaluate(
        "/session/feature",
        "git -C nested -C /target/feature commit -m 'x'",
      ),
      undefined,
    );

    // A final absolute -C resets an earlier dynamic target; the final target is
    // a feature branch, even though the session and the first target are main.
    assert.equal(
      await evaluate(
        "/session/main",
        "git -C $TARGET -C /target/feature commit -m 'x'",
      ),
      undefined,
    );

    // Two literal absolute targets: the last one decides, not the first.
    assert.equal(
      await evaluate(
        "/session/main",
        "git -C /target/main -C /target/feature commit -m 'x'",
      ),
      undefined,
    );
    const protectedFinalTarget = await evaluate(
      "/session/feature",
      "git -C /target/feature -C /target/main commit -m 'x'",
    );
    assert.ok(protectedFinalTarget && protectedFinalTarget.block === true);
  });

  it("keeps an absolute -C unknown when a later dynamic -C replaces it", async () => {
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/feature", "feat-login"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent("git -C /target/feature -C $TARGET commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(
      result && result.block === true,
      "a dynamic final -C is not proven to be a feature repository",
    );
    assert.equal(
      host.execCalls.filter(
        (call) =>
          call.cmd === "git" &&
          call.args[0] === "branch" &&
          call.args[1] === "--show-current",
      ).length,
      0,
      "do not query either the earlier target or the session repo",
    );
  });

  it("reads an explicit -C target instead of a prior checkout's session branch", async () => {
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/feature", "feat-login"],
      ["/target/main", "main"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);

    // Checkout updates the session repo's tracker. The following explicit
    // target is a separate repository and its on-disk branch wins.
    const featureTarget = await evaluator.evaluate(
      bashEvent("git checkout main && git -C /target/feature commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(featureTarget, undefined);

    const mainTarget = await evaluator.evaluate(
      bashEvent("git checkout feature && git -C /target/main commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(mainTarget && mainTarget.block === true);

    const branchQueries = host.execCalls.filter(
      (call) =>
        call.cmd === "git" &&
        call.args[0] === "branch" &&
        call.args[1] === "--show-current",
    );
    assert.deepEqual(
      branchQueries.map((call) => call.cwd),
      ["/target/feature", "/target/main"],
    );
  });

  it("reads a relative --git-dir from the -C cwd, and never the --work-tree", async () => {
    // MUST 3 of the 2026-12-22 review: `--work-tree` moves the work TREE, not
    // the repository. The old model read the branch at the folded work-tree
    // path, which is a DIFFERENT repository as far as git is concerned.
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      // The repository `-C a` selects, on the feature branch ...
      ["/session/feature/a", "feat-login"],
      // ... the git dir a relative `--git-dir=b/.git` selects under it ...
      ["/session/feature/a/b/.git", "main"],
      // ... and a work tree that is on main: reading IT would block wrongly.
      ["/session/feature/a/tree", "main"],
      ["/target/main/b/.git", "main"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);
    const evaluate = (cwd: string, command: string) =>
      evaluator.evaluate(bashEvent(command), makeCtx(cwd), 0);

    // A relative --git-dir resolves against the -C cwd, so the read inspects
    // a/b/.git, which is on main.
    const gitDir = await evaluate(
      "/session/feature",
      "git -C a --git-dir=b/.git commit -m 'x'",
    );
    assert.ok(gitDir && gitDir.block === true, "a/b/.git is on main");

    // The same command with --work-tree: the repository is still `a` (feature),
    // so this commit is allowed even though `a/tree` is on main.
    assert.equal(
      await evaluate(
        "/session/feature",
        "git -C a --work-tree=tree commit -m 'x'",
      ),
      undefined,
      "a work tree is not the repository; a/tree's branch is not the commit's",
    );

    // If the walker stopped at an unreadable -C, a later absolute -C recovers
    // the path; replay the relative git-dir against that recovered cwd.
    const recovered = await evaluate(
      "/session/feature",
      "git -C $TARGET -C /target/main --git-dir=b/.git commit -m 'x'",
    );
    assert.ok(recovered && recovered.block === true);

    const gitDirReads = host.execCalls.filter(
      (call) =>
        call.cmd === "git" &&
        call.args[0] === "--git-dir" &&
        call.args[2] === "branch",
    );
    assert.deepEqual(
      gitDirReads.map((call) => call.args[1]),
      [
        "/session/feature/a/b/.git",
        "/session/feature/a/.git",
        "/target/main/b/.git",
      ],
      "each read names the repository git itself resolves; none names a work tree",
    );
  });

  it("sees an unreadable -C after a value-taking global such as --git-dir", async () => {
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent("git --git-dir /target/main/.git -C $TARGET commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(
      result && result.block === true,
      `unknown -C after --git-dir must block; exec calls: ${JSON.stringify(host.execCalls)}`,
    );
    assert.equal(
      host.execCalls.filter(
        (call) =>
          call.cmd === "git" &&
          call.args[0] === "branch" &&
          call.args[1] === "--show-current",
      ).length,
      0,
      "do not ask the session repo when the target repo is unknown",
    );
  });

  it("uses the value the walker already resolved for a variable -C target", async () => {
    const branchAt = new Map([
      ["/session/main", "main"],
      ["/target/feature", "feat-login"],
    ]);
    const { evaluator } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent("TARGET=/target/feature && git -C \"$TARGET\" commit -m 'x'"),
      makeCtx("/session/main"),
      0,
    );
    assert.equal(
      result,
      undefined,
      "a resolved feature target must not be refused just because its source used an expansion",
    );
  });

  it("keeps the tracker when the commit targets the repository the checkout ran in", async () => {
    // MUST 2 of the 2026-12-22 review. `git checkout main && git commit` is
    // blocked (the tracker saw the checkout). Adding a `-C` used to send the
    // read to DISK, which still says the pre-checkout branch - so the same
    // commit was allowed just by spelling out `-C .`.
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);

    const onMain = await evaluator.evaluate(
      bashEvent("git checkout main && git -C . commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(
      onMain && onMain.block === true,
      `a checkout to main followed by '-C .' must still block; exec: ${JSON.stringify(host.execCalls)}`,
    );

    // The mirror hole: a feature checkout was wrongly refused because the read
    // went to disk, which still said main.
    const onFeature = await evaluator.evaluate(
      bashEvent("git -C . checkout -b feat/n && git -C . commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(
      onFeature,
      undefined,
      "a fresh feature branch in the same repository must be allowed",
    );
  });

  it("an unreadable repository identity stays unknown, never a tracker guess", async () => {
    // Same repository means the git dirs are equal. When either read fails we
    // cannot know that, and a guess here is a commit on main. The fixture does
    // not model /session/feature as a repository, so both reads fail.
    const { evaluator } = buildWithBranches(new Map());
    const result = await evaluator.evaluate(
      bashEvent("git checkout main && git -C . commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(result && result.block === true);
  });

  it("--work-tree is not the repository: --git-dir and the work tree disagree only if git says so", async () => {
    // MUST 3. `git --git-dir=<main>/.git --work-tree=<feature>` commits to the
    // MAIN repository: the work tree only decided where files would be read.
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
      ["/target/feature", "feat-login"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent(
        "git --git-dir=/target/main/.git --work-tree=/target/feature commit -m 'x'",
      ),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(
      result && result.block === true,
      `the repository is main, whatever the work tree says; exec: ${JSON.stringify(host.execCalls)}`,
    );
    const read = host.execCalls.find(
      (call) => call.args[0] === "--git-dir" && call.args[2] === "branch",
    );
    assert.deepEqual(read?.args, [
      "--git-dir",
      "/target/main/.git",
      "branch",
      "--show-current",
    ]);
  });

  it("a separate --work-tree on its own reads the session repository (allowed on a feature branch)", async () => {
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/tree", "main"],
    ]);
    const { evaluator, host } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent("git --work-tree /tree commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(
      result,
      undefined,
      `a lone work tree selects no repository; exec: ${JSON.stringify(host.execCalls)}`,
    );
    const read = host.execCalls.find(
      (call) => call.args[0] === "--git-dir" && call.args[2] === "branch",
    );
    assert.deepEqual(read?.args, [
      "--git-dir",
      "/session/feature/.git",
      "branch",
      "--show-current",
    ]);
  });

  it("attached and separate --git-dir name the same repository", async () => {
    // MUST 6: `--git-dir=X` and `--git-dir X` are one flag in two spellings.
    const branchAt = new Map([
      ["/session/feature", "feat-login"],
      ["/target/main", "main"],
    ]);
    const reads: Array<readonly string[] | undefined> = [];
    for (const command of [
      "git --git-dir=/target/main/.git commit -m 'x'",
      "git --git-dir /target/main/.git commit -m 'x'",
    ]) {
      const { evaluator, host } = buildWithBranches(branchAt);
      const result = await evaluator.evaluate(
        bashEvent(command),
        makeCtx("/session/feature"),
        0,
      );
      assert.ok(result && result.block === true, command);
      reads.push(
        host.execCalls.find(
          (call) => call.args[0] === "--git-dir" && call.args[2] === "branch",
        )?.args,
      );
    }
    assert.deepEqual(
      reads[0],
      reads[1],
      "both spellings must resolve to the same repository read",
    );
  });

  it("GIT_DIR / GIT_WORK_TREE as a prefix assignment is refused, not guessed", async () => {
    // The prefix selects a repository the argv scan cannot see. Reading the
    // session repo instead would tell the rule "you are on a feature branch"
    // about a commit that lands somewhere else.
    for (const env of ["GIT_DIR", "GIT_WORK_TREE"]) {
      const { evaluator, host } = buildWithBranches(
        new Map([["/session/feature", "feat-login"]]),
      );
      const result = await evaluator.evaluate(
        bashEvent(`${env}=/target/main/.git git commit -m 'x'`),
        makeCtx("/session/feature"),
        0,
      );
      assert.ok(
        result && result.block === true,
        `${env} in the prefix must be refused; exec: ${JSON.stringify(host.execCalls)}`,
      );
    }
  });

  it("every git read the rule makes is capped (MUST 4)", async () => {
    const { evaluator, host } = buildWithBranches(
      new Map([["/session/feature", "feat-login"]]),
    );
    const result = await evaluator.evaluate(
      bashEvent("git commit -m 'x'"),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(result, undefined);
    const reads = host.execCalls.filter(
      (call) =>
        call.cmd === "git" &&
        (call.args[0] === "branch" ||
          call.args.at(-1) === "--absolute-git-dir"),
    );
    assert.ok(reads.length > 0, "expected at least one git read");
    for (const read of reads) {
      assert.equal(
        typeof read.timeoutMs,
        "number",
        `${JSON.stringify(read.args)} has no cap`,
      );
    }
  });

  it("a command that is not git is not refused by a branch rule (T5)", async () => {
    // T5: the base allowed it, and mid-PR the predicate answered "unknown"
    // for every non-git basename, which a branch-gated rule projects as a
    // block. `make deploy` says nothing about main.
    const config = {
      plugins: [{ name: "make-facts", cliDescriptors: { make: {} } }],
      rules: [
        {
          name: "only-on-feature",
          tool: "bash",
          command: "make",
          when: { branch: /^main$/ },
          reason: "the deploy recipe is not for main",
        },
      ],
    } as Parameters<typeof buildEvaluator>[0];
    const { evaluator } = buildWithBranches(
      new Map([["/session/feature", "feat-login"]]),
      config,
    );
    const result = await evaluator.evaluate(
      bashEvent("make deploy"),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(
      result,
      undefined,
      "a non-git command reads its own branch; it must not be unknown",
    );
  });

  it("ignores `# steering-override: no-main-commit` comment — rule is strict", async () => {
    // noOverride: true on the rule (issue #79) — an inline override
    // comment no longer suppresses the block. The command still
    // blocks with the standard reason, no steering-override audit
    // entry is recorded, and the message carries no "To override"
    // hint.
    const { evaluator, host } = buildWithBranch("main");
    const res = await evaluator.evaluate(
      bashEvent(
        "git commit -m 'release' # steering-override: no-main-commit - release bump",
      ),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.match(res.reason!, /\[steering:no-main-commit@[^\]]+\]/);
    assert.doesNotMatch(res.reason!, /To override/);
    assert.ok(
      !host.appended.some((e) => e.type === "steering-override"),
      "strict rule must not record a steering-override audit entry",
    );
  });
});

// ---------------------------------------------------------------------------
// no-main-commit: dynamic reason (Item 1 of PR #5 scope expansion)
//
// When the branch tracker has resolved the current branch statically
// (from a `git checkout <name>` earlier in the chain), the rule's
// reason text injects the branch name so the agent sees
// "You are on 'main'" instead of a generic reminder. When tracker
// state is missing (no checkout in chain, exec fallback) or the value
// is the walker's `"unknown"` sentinel (dynamic checkout), the
// dynamic clause is omitted — the static actionable tail still
// guides the agent to a feature branch.
// ---------------------------------------------------------------------------

describe("rules: branch unknown projection in composed clauses", () => {
  it("does not let an unknown -C target trigger a feature-only exemption", async () => {
    const config = {
      exemptions: [{ rule: "no-main-commit", when: { branch: /^feat-/ } }],
    } as Parameters<typeof buildEvaluator>[0];
    const { evaluator } = buildWithBranch("main", config);
    const result = await evaluator.evaluate(
      bashEvent("git -C $TARGET commit -m 'x'"),
      makeCtx("/session/main"),
      0,
    );
    assert.ok(
      result && result.block === true,
      "unknown target is not evidence that the branch is feature/*",
    );
  });

  it("projects an unknown branch through not: using the block-level default", async () => {
    const config = {
      rules: [
        {
          name: "block-merge-unless-feature",
          tool: "bash",
          command: "git",
          when: {
            subcommand: "merge",
            not: { branch: /^feat-/ },
          },
          reason: "merge target is not known to be a feature branch",
        },
      ],
    } as Parameters<typeof buildEvaluator>[0];
    const { evaluator } = buildWithBranch("main", config);
    const result = await evaluator.evaluate(
      bashEvent("git -C $TARGET merge origin/main"),
      makeCtx("/session/main"),
      0,
    );
    assert.ok(
      result && result.block === true,
      "unknown branch in not: must be projected fail-closed",
    );
  });

  it("preserves an explicit onUnknown: allow on a rule branch leaf", async () => {
    const config = {
      rules: [
        {
          name: "block-known-main-merge",
          tool: "bash",
          command: "git",
          when: {
            subcommand: "merge",
            // Assembled, not spelled out: src/command-filter.test.ts pins the
            // literal object-leaf keys by (file, line), and a new rule test does
            // not get an entry (main's 2026-12-22 ruling).
            branch: patternLeaf(/^main$/, "allow"),
          },
          reason: "known main branch",
        },
      ],
    } as Parameters<typeof buildEvaluator>[0];
    const { evaluator } = buildWithBranch("main", config);
    const result = await evaluator.evaluate(
      bashEvent("git -C $TARGET merge origin/main"),
      makeCtx("/session/main"),
      0,
    );
    assert.equal(result, undefined);
  });
});

describe("rules: no-main-commit dynamic reason", () => {
  it("`git checkout main && git commit` - reason injects 'You are on main'", async () => {
    // Walker folds the checkout into the branch state seen by the
    // commit ref; the ReasonFn reads `ctx.walkerState.branch` and
    // sees the concrete value `main`.
    const { evaluator } = buildWithBranch("feature");
    const res = await evaluator.evaluate(
      bashEvent("git checkout main && git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.match(
      res.reason!,
      /You are on 'main'/,
      "reason must include the walker-resolved branch name",
    );
    // Prefix and static tail still present - the dynamic clause
    // is additive, not a replacement.
    assert.match(res.reason!, /\[steering:no-main-commit@[^\]]+\]/);
    assert.match(res.reason!, /Create a feature branch first/);
  });

  it("`git checkout master && git commit` - injects the concrete protected branch name", async () => {
    // Pin that the injected name is the tracker-resolved value,
    // not a hardcoded "main" — master / trunk / mainline all get
    // the same dynamic treatment.
    const { evaluator } = buildWithBranch("feature");
    const res = await evaluator.evaluate(
      bashEvent("git checkout master && git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.match(res.reason!, /You are on 'master'/);
  });

  it("no in-chain checkout + exec fallback - reason omits the dynamic clause", async () => {
    // Exec reports `main` via `git branch --show-current`, so the
    // rule fires — but the BRANCH TRACKER didn't see an in-chain
    // checkout, so `ctx.walkerState.branch` is the tracker's
    // `NO_CHECKOUT_IN_CHAIN` sentinel (not a real branch name).
    // The ReasonFn must NOT leak that sentinel into the reason
    // text; it falls back to the static form.
    const { evaluator } = buildWithBranch("main");
    const res = await evaluator.evaluate(
      bashEvent("git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.doesNotMatch(
      res.reason!,
      /You are on '/,
      "reason must not include the dynamic clause when walker state is missing",
    );
    // Static tail still present.
    assert.match(res.reason!, /Create a feature branch first/);
  });

  it("`git checkout $VAR && git commit` - walker-unknown branch - reason omits the dynamic clause", async () => {
    // The branch tracker collapses `checkout $VAR` to its
    // `"unknown"` sentinel. The predicate's onUnknown="block"
    // default still fires, and the ReasonFn treats `"unknown"`
    // as a non-concrete value — the dynamic clause is omitted
    // rather than leaking the sentinel string into the message.
    const { evaluator } = buildWithBranch("feature");
    const res = await evaluator.evaluate(
      bashEvent("git checkout $VAR && git commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(res && res.block === true);
    assert.doesNotMatch(
      res.reason!,
      /You are on '/,
      "reason must not include the dynamic clause when walker state is 'unknown'",
    );
    assert.doesNotMatch(
      res.reason!,
      /unknown/,
      "reason must not leak the walker sentinel string",
    );
  });
});

// ---------------------------------------------------------------------------
// steer165-final at d415b20 (2026-12-22) — the two findings
// ---------------------------------------------------------------------------

describe("rules: a git call with no subcommand changes nothing", () => {
  // FINDING 1, a REGRESSION this PR introduced. selectionOf() answered a
  // command with no subcommand run with null, effectiveGitRepository() read
  // that as "no repository", and the branch predicate answered "unknown" —
  // which a branch-gated rule projects as a block (the fail-closed default).
  // At the base (git show 95af66c:src/plugins/git/predicates/branch.ts) the
  // predicate read the session branch with no selection at all, so a FEATURE
  // branch allowed all of these and main refused them. An all-flags call runs
  // no git command, so it changes no branch: it is allowed on EVERY branch,
  // main included — which is stricter than the base in one direction (the
  // feature-branch regression) and deliberately better in the other (main).
  const PROBES = [
    "git --version",
    "git --help",
    "git",
    "git --exec-path",
    "git --no-pager",
  ];

  it("allows them on main, the strictest branch", async () => {
    for (const command of PROBES) {
      const { evaluator, host } = buildWithBranch("main");
      const result = await evaluator.evaluate(
        bashEvent(command),
        makeCtx("/repo"),
        0,
      );
      assert.equal(
        result,
        undefined,
        `${command}: ${JSON.stringify(host.execCalls)}`,
      );
    }
  });

  it("allows them on a feature branch too", async () => {
    for (const command of PROBES) {
      const { evaluator, host } = buildWithBranch("feat-login");
      const result = await evaluator.evaluate(
        bashEvent(command),
        makeCtx("/repo"),
        0,
      );
      assert.equal(result, undefined, command);
      // These rules never ask for the branch (`subcommand: "commit"` already
      // fails), so a no-subcommand call costs them no git read. The branch
      // LEAF still answers its own question when something asks — see
      // src/plugins/git/no-subcommand-matrix.test.ts.
      assert.deepEqual(host.execCalls, [], `${command} asked git something`);
    }
  });

  it("keeps 'unknown' for a call that HAS a subcommand whose repository cannot be resolved", async () => {
    // The other half of the ruling. This one is a COMMIT, and its repository
    // is a variable: nothing about it may be inferred.
    const { evaluator } = buildWithBranch("feat-login");
    const result = await evaluator.evaluate(
      bashEvent("git -C $TARGET commit -m 'x'"),
      makeCtx("/repo"),
      0,
    );
    assert.ok(result && result.block === true, JSON.stringify(result));
  });
});

describe("rules: an unresolved --git-dir is never re-anchored by a later -C", () => {
  // FINDING 2, a BYPASS. With X naming a main clone's git dir in the
  // ENVIRONMENT (not set in the chain), 'git --git-dir=$X -C <feature> commit'
  // commits to MAIN: git keeps --git-dir, and the -C only moves the working
  // directory. replayOf() used to drop the unresolved --git-dir because an
  // absolute -C followed, and then read the feature clone.
  const branchAt = new Map([
    ["/session/feature", "feat-login"],
    ["/target/main", "main"],
  ]);
  const UNRESOLVED = [
    "git --git-dir=$X -C /session/feature commit -m 'x'",
    "git --git-dir $X -C /session/feature commit -m 'x'",
    "git -C /session/feature --git-dir=$X commit -m 'x'",
    "git -C /session/feature --git-dir $X commit -m 'x'",
  ];

  it("refuses every order and every spelling", async () => {
    for (const command of UNRESOLVED) {
      const { evaluator, host } = buildWithBranches(branchAt);
      const result = await evaluator.evaluate(
        bashEvent(command),
        makeCtx("/session/feature"),
        0,
      );
      assert.ok(
        result && result.block === true,
        `${command}: exec ${JSON.stringify(host.execCalls)}`,
      );
    }
  });

  it("a later READABLE --git-dir wins, as it does in git", async () => {
    // git honours the LAST --git-dir, so this one commits to main even though
    // the -C that follows names the feature clone. (Confirmed against real
    // git; see the note beside replayOf.)
    const { evaluator } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent(
        "git --git-dir=$X --git-dir=/target/main/.git -C /session/feature commit -m 'x'",
      ),
      makeCtx("/session/feature"),
      0,
    );
    assert.ok(result && result.block === true, JSON.stringify(result));
  });

  it("and the same shape naming a feature repository is allowed", async () => {
    const { evaluator } = buildWithBranches(branchAt);
    const result = await evaluator.evaluate(
      bashEvent(
        "git --git-dir=$X --git-dir=/session/feature/.git -C /target/main commit -m 'x'",
      ),
      makeCtx("/session/feature"),
      0,
    );
    assert.equal(result, undefined, JSON.stringify(result));
  });
});
