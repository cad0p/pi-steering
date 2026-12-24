// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Behavior coverage for `no-commit-in-wrapper` (`./no-commit-in-wrapper.ts`),
 * the rail that keeps `no-main-commit`'s first-commit carve-out honest.
 *
 * The four shapes are the 2026-12-24 reader's findings on PR #183: an `env`
 * prefix carries a repository the argv scan cannot see, and a `sh -c` payload
 * hides the `cd` the commit lands after. Both are refused HERE, because the
 * inner `git commit` ref cannot see either.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BashToolCallEvent } from "@earendil-works/pi-coding-agent";
import { makeCtx, makeTrackedHost } from "../../../__test-helpers__.ts";
import { buildEvaluator } from "../../../evaluator.ts";
import { resolvePlugins } from "../../../plugin-merger.ts";
import gitPlugin from "../index.ts";
import { noCommitInWrapper } from "./no-commit-in-wrapper.ts";

function bashEvent(command: string): BashToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "t1",
    toolName: "bash",
    input: { command },
  };
}

function evaluator() {
  // No hook in this rule reads git, so the exec stub never answers anything
  // meaningful; the verdict has to come from the wrapper ref itself.
  const host = makeTrackedHost({
    exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false }),
  });
  const resolved = resolvePlugins([gitPlugin], {}, ["cwd"]);
  return buildEvaluator({}, resolved, host);
}

async function blocked(command: string): Promise<boolean> {
  const res = await evaluator().evaluate(
    bashEvent(command),
    makeCtx("/empty"),
    0,
  );
  return (res as { block?: boolean } | undefined)?.block === true;
}

describe("no-commit-in-wrapper: shape", () => {
  it("routes on the match-all arm with a registered predicate", () => {
    assert.equal(noCommitInWrapper.tool, "bash");
    assert.deepEqual(noCommitInWrapper.command, { any: true });
    assert.equal(
      (noCommitInWrapper.when as { carriesWrappedCommit?: unknown })
        .carriesWrappedCommit,
      true,
    );
    assert.ok(!("condition" in (noCommitInWrapper.when as object)));
  });
});

describe("no-commit-in-wrapper: the reader's wrappers are refused", () => {
  for (const command of [
    "env GIT_DIR=/victim/.git GIT_WORK_TREE=/victim git commit -m x",
    "sh -c 'cd /victim && git commit -m x'",
    "bash -lc 'git commit -m x'",
    "sudo git commit -m x",
    "xargs -n1 git commit -m x",
    "timeout 30 git commit -m x",
    "eval git commit -m x",
    "command git commit -m x",
  ]) {
    it(command, async () => {
      assert.equal(await blocked(command), true, command);
    });
  }
});

describe("no-commit-in-wrapper: everything else is not its business", () => {
  for (const command of [
    "git commit -m x",
    "git status",
    "sh -c 'make deploy'",
    "env FOO=1 python3 -m pytest",
    "bash -c 'git log --oneline'",
    "cat README.md",
  ]) {
    it(command, async () => {
      assert.equal(await blocked(command), false, command);
    });
  }
});
