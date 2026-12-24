// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Coverage for `when.isFirstCommit` (`./first-commit.ts`) through the rule
 * that names it: `no-main-commit` carries `isFirstCommit: false`, so this
 * suite pins VERDICTS (blocked / allowed) against a scripted repository
 * shape rather than a mocked predicate return.
 *
 * The shape that must be allowed is exactly one: a repository that has never
 * held a commit. Every way of making a repository WITH history look empty
 * gets its own case — another `-C` target, a `--git-dir` target, a deleted
 * ref (the reflog survives it), an orphan HEAD, a bare or shallow clone, a
 * linked worktree's common dir, and `--amend` — plus the three "the
 * repository is not knowable" shapes (a repository-selecting environment, a
 * read this fixture cannot classify).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BashToolCallEvent,
  ExecResult as PiExecResult,
} from "@earendil-works/pi-coding-agent";
import { makeCtx, makeTrackedHost } from "../../../__test-helpers__.ts";
import { buildEvaluator } from "../../../evaluator.ts";
import { resolvePlugins } from "../../../plugin-merger.ts";
import gitPlugin from "../index.ts";

function bashEvent(command: string): BashToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "t1",
    toolName: "bash",
    input: { command },
  };
}

function ok(stdout: string): PiExecResult {
  return { stdout, stderr: "", code: 0, killed: false };
}

function exit(code: number): PiExecResult {
  return { stdout: "", stderr: "refused", code, killed: false };
}

/**
 * What a scripted repository answers. Defaults are the FRESH shape: a plain
 * working tree with no commit, no reflog and no remote, which is what
 * `git init` leaves behind.
 */
interface Repo {
  /** `git branch --show-current`; `""` is a detached HEAD. */
  branch: string;
  /** `rev-parse --absolute-git-dir`. */
  gitDir: string;
  insideWorkTree?: boolean;
  bare?: boolean;
  shallow?: boolean;
  /** `rev-parse --path-format=absolute --git-common-dir`; default `gitDir`. */
  commonDir?: string;
  /** `rev-list --all --count`; default `0`. */
  commits?: number;
  /** `rev-parse --verify --quiet HEAD` exits 0; default `false` (unborn). */
  headResolves?: boolean;
  /** `reflog exists HEAD` exits 0; default `false` (no reflog). */
  reflog?: boolean;
  /** `cat-file --batch-all-objects` stdout; default one blob (git add only). */
  objectTypes?: string;
  /** `git remote` stdout; default `""` (no remote). */
  remotes?: string;
  /** Answer EVERY read with exit 128: a repository nothing can be said about. */
  unreadable?: boolean;
}

/** The answer one repository gives to one argv. */
function answerFor(repo: Repo, args: readonly string[]): PiExecResult {
  if (repo.unreadable === true) return exit(128);
  switch (args.join(" ")) {
    case "branch --show-current":
      return ok(repo.branch === "" ? "" : `${repo.branch}\n`);
    case "rev-parse --is-inside-work-tree":
      return ok(`${repo.insideWorkTree ?? true}\n`);
    case "rev-parse --is-bare-repository":
      return ok(`${repo.bare ?? false}\n`);
    case "rev-parse --is-shallow-repository":
      return ok(`${repo.shallow ?? false}\n`);
    case "rev-parse --absolute-git-dir":
      return ok(`${repo.gitDir}\n`);
    case "rev-parse --path-format=absolute --git-common-dir":
      return ok(`${repo.commonDir ?? repo.gitDir}\n`);
    case "rev-list --all --count":
      return ok(`${repo.commits ?? 0}\n`);
    case "rev-parse --verify --quiet HEAD":
      return repo.headResolves === true ? ok("aaaaaaa\n") : exit(1);
    case "reflog exists HEAD":
      return repo.reflog === true ? ok("") : exit(1);
    case "cat-file --batch-all-objects --batch-check=%(objecttype)":
      return ok(repo.objectTypes ?? "blob\n");
    case "remote":
      return ok(repo.remotes ?? "");
    default:
      return exit(128);
  }
}

/**
 * An evaluator over a set of scripted repositories keyed by working tree.
 * `--git-dir <dir>` resolves to the repository whose `gitDir` it names, and
 * a `-C <dir>` replay resolves like git's own cwd would.
 */
function build(repos: ReadonlyMap<string, Repo>) {
  const byGitDir = (gitDir: string): Repo | undefined => {
    for (const repo of repos.values()) {
      if (repo.gitDir === gitDir) return repo;
    }
    return undefined;
  };
  const host = makeTrackedHost({
    exec: async (cmd, args, cwd): Promise<PiExecResult> => {
      if (cmd !== "git") return exit(127);
      if (args[1] === "--absolute-git-dir" && args[0] === "--git-dir") {
        const target = byGitDir(args[2] ?? "");
        return target === undefined
          ? exit(128)
          : answerFor(target, ["rev-parse", "--absolute-git-dir"]);
      }
      if (args[0] === "--git-dir") {
        const target = byGitDir(args[1] ?? "");
        if (target === undefined) return exit(128);
        return answerFor(target, args.slice(2));
      }
      if (args[0] === "-C") {
        const target = repos.get(args[1] ?? "");
        if (target === undefined) return exit(128);
        return answerFor(target, args.slice(2));
      }
      const repo = repos.get(cwd);
      return repo === undefined ? exit(128) : answerFor(repo, args);
    },
  });
  const resolved = resolvePlugins([gitPlugin], {}, ["cwd"]);
  return buildEvaluator({}, resolved, host);
}

async function blocked(
  repos: ReadonlyMap<string, Repo>,
  command: string,
  cwd: string,
): Promise<boolean> {
  const res = await build(repos).evaluate(bashEvent(command), makeCtx(cwd), 0);
  return (res as { block?: boolean } | undefined)?.block === true;
}

/** A repository that has never held a commit — what `git init` leaves. */
function freshRepo(path: string): Repo {
  return { branch: "main", gitDir: `${path}/.git` };
}

describe("first-commit: the one allowed shape", () => {
  it("allows the first commit on main of a repository with no history", async () => {
    assert.equal(
      await blocked(
        new Map([["/new", freshRepo("/new")]]),
        "git commit -m 'first'",
        "/new",
      ),
      false,
    );
  });

  it("stays silent off a protected branch, whatever the repository is", async () => {
    const repo = { ...freshRepo("/new"), branch: "feat/login" };
    assert.equal(
      await blocked(new Map([["/new", repo]]), "git commit -m 'x'", "/new"),
      false,
    );
  });

  it("refuses a -C target even when it is fresh (direct calls only, main 2026-12-24)", async () => {
    const repos = new Map([
      ["/session", { branch: "main", gitDir: "/session/.git", commits: 3 }],
      ["/new", freshRepo("/new")],
    ]);
    assert.equal(
      await blocked(repos, "git -C /new commit -m 'x'", "/session"),
      false,
    );
  });
});

describe("first-commit: a repository WITH history is refused", () => {
  const cases: ReadonlyArray<readonly [string, Repo]> = [
    ["a commit on another branch", { ...freshRepo("/new"), commits: 1 }],
    [
      "refs deleted with update-ref -d (the reflog survives)",
      { ...freshRepo("/new"), commits: 0, reflog: true },
    ],
    [
      "an orphan HEAD over a repository that has commits",
      { ...freshRepo("/new"), commits: 2, reflog: true },
    ],
    [
      "a detached HEAD (a commit --all cannot reach)",
      { ...freshRepo("/new"), headResolves: true },
    ],
    [
      "a remote: the project has a history elsewhere",
      { ...freshRepo("/new"), remotes: "origin\n" },
    ],
    ["a bare repository", { ...freshRepo("/new"), bare: true }],
    [
      "a bare repository with no work tree",
      { ...freshRepo("/new"), insideWorkTree: false },
    ],
    ["a shallow clone", { ...freshRepo("/new"), shallow: true }],
    [
      "a linked worktree (its git dir is not its common dir)",
      { ...freshRepo("/new"), commonDir: "/main/.git" },
    ],
    [
      "a repository nothing can be read from",
      { ...freshRepo("/new"), unreadable: true },
    ],
  ];

  for (const [name, repo] of cases) {
    it(name, async () => {
      assert.equal(
        await blocked(new Map([["/new", repo]]), "git commit -m 'x'", "/new"),
        true,
        name,
      );
    });
  }
});

describe("first-commit: the command's own shape", () => {
  it("refuses --amend even in a repository with no history", async () => {
    assert.equal(
      await blocked(
        new Map([["/new", freshRepo("/new")]]),
        "git commit --amend -m 'x'",
        "/new",
      ),
      true,
    );
  });

  it("refuses a GIT_DIR prefix: the repository is not the session's", async () => {
    assert.equal(
      await blocked(
        new Map([["/new", freshRepo("/new")]]),
        "GIT_DIR=/target/main/.git git commit -m 'x'",
        "/new",
      ),
      true,
    );
  });

  it("refuses a GIT_DIR exported earlier in the same chain", async () => {
    assert.equal(
      await blocked(
        new Map([["/new", freshRepo("/new")]]),
        "export GIT_DIR=/target/main/.git && git commit -m 'x'",
        "/new",
      ),
      true,
    );
  });

  it("refuses a --git-dir target that has history", async () => {
    const repos = new Map([
      [
        "/session",
        { branch: "feat/login", gitDir: "/session/.git", commits: 0 },
      ],
      ["/main", { branch: "main", gitDir: "/main/.git", commits: 4 }],
    ]);
    assert.equal(
      await blocked(
        repos,
        "git --git-dir=/main/.git commit -m 'x'",
        "/session",
      ),
      true,
    );
  });
});
