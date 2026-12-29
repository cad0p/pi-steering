// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Tests for the git plugin's `branch` predicate handler
 * (`./branch.ts`), including the shared walkerString contract.
 *
 * Each handler is tested in isolation with a mock `PredicateContext`
 * whose `exec` records every invocation and returns a stubbed
 * `ExecResult`. This pins the shell-command shape each predicate
 * emits AND the branching logic without spawning real git. Walker-
 * state interactions for `branch` are covered here (the tracker's own
 * modifier semantics live in `../trackers/branch-tracker.test.ts`).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { patternLeaf } from "../../../__test-helpers__.ts";
import { commandFromInput } from "../../../helpers/command.ts";
import type {
  ExecResult,
  PredicateContext,
  WhenWalkerState,
} from "../../../index.ts";
import { branch } from "./branch.ts";

// ---------------------------------------------------------------------------
// Context builder
// ---------------------------------------------------------------------------

interface ExecCall {
  cmd: string;
  args: string[];
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
}

/**
 * Minimal `PredicateContext` stub for predicate unit tests.
 *
 * `exec` dispatches on the FIRST matching key in `responses` (the
 * table is consulted top-to-bottom), letting tests stub different
 * results for different commands. Unmatched calls throw so the test
 * catches accidental shell-out expansions.
 */
function makeCtx(
  responses: ReadonlyArray<{
    match: (cmd: string, args: string[]) => boolean;
    result?: ExecResult;
    throwError?: Error;
  }>,
  opts?: {
    cwd?: string;
    walkerState?: Partial<WhenWalkerState> & Record<string, unknown>;
    /** Override the tool input (basename / args) — the git-flag cases need it. */
    input?: Record<string, unknown>;
  },
): { ctx: PredicateContext; execCalls: ExecCall[] } {
  const execCalls: ExecCall[] = [];
  const input = (opts?.input ?? {
    tool: "bash",
    command: "",
  }) as unknown as PredicateContext["input"];
  const ctx: PredicateContext = {
    cwd: opts?.cwd ?? "/repo",
    tool: "bash",
    input,
    // Bound from the same input the evaluator would bind: `GIT_DIR=…` in the
    // prefix is read through `command.hasEnvAssignment`.
    command: commandFromInput(input),
    agentLoopIndex: 0,
    exec: async (cmd, args, execOpts) => {
      execCalls.push({
        cmd,
        args: [...args],
        cwd: execOpts?.cwd,
        timeoutMs: execOpts?.timeoutMs,
      });
      for (const entry of responses) {
        if (entry.match(cmd, args)) {
          if (entry.throwError) throw entry.throwError;
          if (entry.result) return entry.result;
        }
      }
      throw new Error(`unexpected exec call: ${cmd} ${args.join(" ")}`);
    },
    readFile: async () => null,
    appendEntry: () => {},
    findEntries: () => [],
    ...(opts?.walkerState !== undefined
      ? { walkerState: opts.walkerState as Readonly<WhenWalkerState> }
      : {}),
  };
  return { ctx, execCalls };
}

function execOk(stdout: string): ExecResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function execFail(exitCode: number, stderr = ""): ExecResult {
  return { stdout: "", stderr, exitCode };
}

// ---------------------------------------------------------------------------
// branch
// ---------------------------------------------------------------------------

describe("predicate: branch", () => {
  it("reads ctx.walkerState.branch when set (no exec)", async () => {
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "main" },
    });
    const matches = await branch(/^main$/, ctx);
    assert.equal(matches, true);
    assert.equal(execCalls.length, 0);
  });

  it("walkerState misses -> falls back to `git branch --show-current`", async () => {
    const { ctx, execCalls } = makeCtx([
      {
        match: (cmd, args) =>
          cmd === "git" && args[0] === "branch" && args[1] === "--show-current",
        result: execOk("feature\n"),
      },
    ]);
    const matches = await branch(/^feature$/, ctx);
    assert.equal(matches, true);
    assert.equal(execCalls.length, 1);
    assert.deepEqual(execCalls[0]!.args, ["branch", "--show-current"]);
    assert.equal(execCalls[0]!.cwd, "/repo");
  });

  it('walkerState value `"unknown"` (dynamic checkout) returns the trinary unknown: no exec fallback', async () => {
    // The walker saw something like `git checkout $VAR` - a write
    // occurred but the target branch can't be resolved statically.
    // Falling through to `git branch --show-current` would return
    // the PRE-checkout branch and silently defeat the walker's
    // whole purpose. The handler returns the engine's trinary
    // `"unknown"` and the EVALUATOR projects it (rule mode -> the
    // default `onUnknown: "block"` fires; exemptions, `not:` and an
    // explicit `onUnknown` are the evaluator's calls, not ours - F1
    // of the 2026-12-22 review).
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "unknown" },
    });
    const matches = await branch(/^main$/, ctx);
    assert.equal(matches, "unknown");
    assert.equal(
      execCalls.length,
      0,
      "exec must not be called when walker reports unknown",
    );
  });

  it('walkerState value `"unknown"` with onUnknown: "allow" - still the trinary unknown, still no exec', async () => {
    // The leaf's `onUnknown` is the evaluator's projection, so the
    // handler answers `"unknown"` either way: this pins that the
    // handler no longer swallows the value it cannot vouch for.
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "unknown" },
    });
    const matches = await branch(
      { pattern: /^main$/, onUnknown: "allow" },
      ctx,
    );
    assert.equal(matches, "unknown");
    assert.equal(execCalls.length, 0);
  });

  it("walkerState missing entirely (no in-chain checkout) -> exec fallback", async () => {
    // No `walkerState` on ctx at all: the tracker observed no git
    // checkout in this chain, so the current shell-level branch
    // value IS the predicate's answer. Exec is the right path.
    const { ctx, execCalls } = makeCtx([
      {
        match: (cmd, args) =>
          cmd === "git" && args[0] === "branch" && args[1] === "--show-current",
        result: execOk("trunk\n"),
      },
    ]);
    const matches = await branch(/^trunk$/, ctx);
    assert.equal(matches, true);
    assert.equal(execCalls.length, 1);
  });

  it("exec failure returns the trinary unknown (the evaluator blocks it by default)", async () => {
    // `git branch --show-current` fails (not a repo). The handler
    // says what it knows: `"unknown"`. Default `onUnknown: "block"`
    // then fires the rule in the evaluator.
    const { ctx } = makeCtx([
      {
        match: (cmd, args) => cmd === "git" && args[0] === "branch",
        result: execFail(128, "not a git repository"),
      },
    ]);
    const matches = await branch(/^main$/, ctx);
    assert.equal(matches, "unknown");
  });

  it('exec failure with onUnknown: "allow" is still the trinary unknown', async () => {
    const { ctx } = makeCtx([
      {
        match: (cmd, args) => cmd === "git" && args[0] === "branch",
        result: execFail(128),
      },
    ]);
    const matches = await branch(
      { pattern: /^main$/, onUnknown: "allow" },
      ctx,
    );
    assert.equal(matches, "unknown");
  });

  it("empty stdout (detached HEAD) returns the trinary unknown", async () => {
    const { ctx } = makeCtx([
      {
        match: (cmd, args) => cmd === "git" && args[0] === "branch",
        result: execOk(""),
      },
    ]);
    assert.equal(await branch(/^main$/, ctx), "unknown");
    const { ctx: ctxAllow } = makeCtx([
      {
        match: (cmd, args) => cmd === "git" && args[0] === "branch",
        result: execOk(""),
      },
    ]);
    assert.equal(
      await branch({ pattern: /^main$/, onUnknown: "allow" }, ctxAllow),
      "unknown",
    );
  });

  it("string pattern compiles as regex", async () => {
    const { ctx } = makeCtx([], { walkerState: { branch: "feat-new" } });
    assert.equal(await branch("^feat-", ctx), true);
    assert.equal(await branch("^main$", ctx), false);
  });

  it("invalid arg shape returns false", async () => {
    const { ctx } = makeCtx([], { walkerState: { branch: "main" } });
    // Numeric is not a valid pattern - predicate returns false
    // rather than throwing.
    assert.equal(await branch(42 as unknown, ctx), false);
  });

  it("a thrown exec error is a failed read: the trinary unknown", async () => {
    const { ctx } = makeCtx([
      {
        match: (cmd) => cmd === "git",
        throwError: new Error("spawn ENOENT"),
      },
    ]);
    assert.equal(await branch(/^main$/, ctx), "unknown");
  });
});

// ---------------------------------------------------------------------------
// Pattern-matcher array form (branch)
// ---------------------------------------------------------------------------
//
// Pins the array shorthand and `{ pattern: Pattern[]; onUnknown }` form
// for the `branch` predicate. (`cwd` lives in the engine's
// `evaluator-internals/predicates.ts`; its array-form tests are in
// evaluator.test.ts.)
//
// Array semantics: OR-of-matches. Empty arrays are invalid (rule skips);
// arrays with non-Pattern elements are invalid (rule skips).

describe("predicate: branch (array form)", () => {
  it("matches when walker branch matches any pattern in the array", async () => {
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "trunk" },
    });
    assert.equal(await branch([/^main$/, /^master$/, /^trunk$/], ctx), true);
    assert.equal(execCalls.length, 0);
  });

  it("skips when walker branch matches none of the array patterns", async () => {
    const { ctx } = makeCtx([], {
      walkerState: { branch: "feature-x" },
    });
    assert.equal(await branch([/^main$/, /^master$/], ctx), false);
  });

  it("accepts mixed string + RegExp Pattern[]", async () => {
    const { ctx } = makeCtx([], {
      walkerState: { branch: "main" },
    });
    assert.equal(await branch(["^main$", /^master$/], ctx), true);
  });

  it("empty array is invalid (rule skips)", async () => {
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "main" },
    });
    assert.equal(await branch([], ctx), false);
    assert.equal(execCalls.length, 0);
  });

  it("array with non-Pattern element is invalid (rule skips)", async () => {
    const { ctx, execCalls } = makeCtx([], {
      walkerState: { branch: "main" },
    });
    assert.equal(
      await branch([/^main$/, 123 as unknown as string], ctx),
      false,
    );
    assert.equal(execCalls.length, 0);
  });

  it("object form with Pattern[] + onUnknown: 'allow' - the handler still answers unknown", async () => {
    const { ctx } = makeCtx([], {
      walkerState: { branch: "unknown" },
    });
    assert.equal(
      await branch(
        { pattern: [/^main$/, /^master$/], onUnknown: "allow" },
        ctx,
      ),
      "unknown",
    );
  });

  it("object form with Pattern[] (the evaluator's default block is not the handler's)", async () => {
    const { ctx } = makeCtx([], {
      walkerState: { branch: "unknown" },
    });
    assert.equal(
      await branch(patternLeaf([/^main$/, /^master$/]), ctx),
      "unknown",
    );
  });
});

// ---------------------------------------------------------------------------
// The repository the command selects (the 2026-12-22 review's MUST 3/4, T5)
// ---------------------------------------------------------------------------

describe("predicate: branch — the repository a git command selects", () => {
  it("caps every git read with a timeout (a FIFO at .git/HEAD must not park pi)", async () => {
    // MUST 4: the read had no cap, so a `.git/HEAD` that is a FIFO
    // parked the predicate — and pi's main thread with it. `timeoutMs`
    // is the schema's own ExecOpts cap: the CLI host forwards it as
    // pi's tool timeout and the durable host SIGKILLs the child.
    const { ctx, execCalls } = makeCtx([
      {
        match: (cmd, args) => cmd === "git" && args[0] === "branch",
        result: execOk("feature\n"),
      },
    ]);
    assert.equal(await branch(/^feature$/, ctx), true);
    assert.equal(execCalls.length, 1);
    const cap = execCalls[0]!.timeoutMs;
    assert.equal(typeof cap, "number", "the branch read must carry a timeout");
    assert.ok(
      cap !== undefined && cap > 0 && cap <= 5000,
      `a bound of ${String(cap)} ms is not a bound`,
    );
  });

  it("a non-git basename is not unknown: it reads its own cwd (T5)", async () => {
    // T5: the base let a non-`git` command through; mid-PR the
    // handler returned `"unknown"` for every non-git basename, which a
    // branch-gated rule projects as a BLOCK. A command that is not git
    // was never this predicate's business.
    const { ctx, execCalls } = makeCtx(
      [
        {
          match: (cmd, args) => cmd === "git" && args[0] === "branch",
          result: execOk("feat-login\n"),
        },
      ],
      {
        walkerState: { branch: "feat-login" },
        input: {
          tool: "bash",
          command: "make deploy",
          basename: "make",
          args: [{ text: "deploy", value: "deploy" }],
          envAssignments: [],
        },
      },
    );
    assert.equal(await branch(/^feat-/, ctx), true);
    assert.equal(execCalls.length, 0, "the tracker value answers first");
  });

  it("GIT_DIR / GIT_WORK_TREE in the shell prefix is unknown, not the session branch", async () => {
    // The prefix assignment selects a repository exactly like the flags
    // do, and it is invisible to the argv scan: refuse rather than read
    // the session repo and call it the target's branch.
    for (const env of ["GIT_DIR", "GIT_WORK_TREE"]) {
      const { ctx, execCalls } = makeCtx(
        [
          {
            match: (cmd, args) => cmd === "git" && args[0] === "branch",
            result: execOk("feat-login\n"),
          },
        ],
        {
          walkerState: { branch: "main" },
          input: {
            tool: "bash",
            command: `${env}=/other/.git git commit -m x`,
            basename: "git",
            args: [
              { text: "commit", value: "commit" },
              { text: "-m", value: "-m" },
              { text: "x", value: "x" },
            ],
            envAssignments: [
              { text: `${env}=/other/.git`, value: `${env}=/other/.git` },
            ],
          },
        },
      );
      assert.equal(await branch(/^main$/, ctx), "unknown", env);
      assert.equal(
        execCalls.length,
        0,
        `${env}: nothing to read, nothing to guess`,
      );
    }
  });

  it("--work-tree never selects the repository", async () => {
    // MUST 3: `--work-tree` moves the work TREE; the repository stays
    // whatever `-C` / `--git-dir` selected. The read must never run in
    // the work-tree path.
    const { ctx, execCalls } = makeCtx(
      [
        {
          match: (cmd, args) =>
            cmd === "git" &&
            args[0] === "rev-parse" &&
            args[1] === "--absolute-git-dir",
          result: execOk("/repo/.git\n"),
        },
        {
          match: (cmd, args) =>
            cmd === "git" && args[0] === "--git-dir" && args[2] === "branch",
          result: execOk("feat-login\n"),
        },
      ],
      {
        input: {
          tool: "bash",
          command: "git --work-tree /tree commit -m x",
          basename: "git",
          args: [
            { text: "--work-tree", value: "--work-tree" },
            { text: "/tree", value: "/tree" },
            { text: "commit", value: "commit" },
          ],
          envAssignments: [],
        },
      },
    );
    assert.equal(await branch(/^feat-/, ctx), true);
    assert.ok(
      execCalls.every((call) => call.cwd !== "/tree"),
      `no read may run in the work tree: ${JSON.stringify(execCalls)}`,
    );
    assert.deepEqual(
      execCalls.map((call) => call.args),
      [
        ["rev-parse", "--absolute-git-dir"],
        ["--git-dir", "/repo/.git", "branch", "--show-current"],
      ],
      "the repository is resolved by git itself, then read through --git-dir",
    );
  });
});

// walkerString contract-assertion tests live in `./shared.test.ts`
// alongside the other cross-predicate suites.
