// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * The NO-SUBCOMMAND matrix (2026-12-22, main's ruling after the independent
 * re-check's note 1).
 *
 * A git call with no subcommand at all - `git --version`, `git --help`, a bare
 * `git`, `git --exec-path`, `git --no-pager` - is not on or off any branch in
 * any useful sense, so BOTH the plain and the negated branch form must not be
 * pulled around by it. The answer is NOT a new verdict: each leaf tells the
 * truth about its own question.
 *   - the SUBCOMMAND leaf answers `false` (there is no subcommand, so a rule
 *     naming one cannot match), and `"unknown"` only when it cannot prove
 *     that: an unreadable operand, or a flag the descriptor does not declare
 *     sitting before the operand (the `--attr-source HEAD` class), leaves the
 *     extraction uncertain.
 *   - the BRANCH leaf answers the branch of the repository the call selects,
 *     read like any other call's (cwd, `-C`, `--git-dir`), because "which
 *     branch is this repository on" has a true answer even without a
 *     subcommand. One read per call, only when a rule asks for the branch.
 *
 * Every expectation below is written from the SENTENCE the rule says, not from
 * what the code happens to do: rows 3 and 4 exist to pin that the leaves report
 * facts and the AUTHOR's negation does the rest, even when the sentence refuses
 * more than anyone would want.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  BashToolCallEvent,
  ExecResult as PiExecResult,
} from "@earendil-works/pi-coding-agent";
import { makeCtx, makeTrackedHost } from "../../__test-helpers__.ts";
import { buildEvaluator } from "../../evaluator.ts";
import { resolvePlugins } from "../../plugin-merger.ts";
import type { SteeringConfig } from "../../schema.ts";
import gitPlugin from "./index.ts";

/** What every protected-branch rule in the real sets names. */
const PROTECTED = /^(?:main|master|trunk|mainline)$/;

/** The five flag-only spellings main named. */
const FLAG_ONLY = [
  "git --version",
  "git --help",
  "git",
  "git --exec-path",
  "git --no-pager",
];

function bashEvent(command: string): BashToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: "t1",
    toolName: "bash",
    input: { command },
  };
}

function gitOk(stdout: string): PiExecResult {
  return { stdout, stderr: "", code: 0, killed: false };
}

function gitRefused(): PiExecResult {
  return { stdout: "", stderr: "not a repository", code: 128, killed: false };
}

/**
 * A session sitting in a repository on `branch`, with git answering the two
 * reads the branch leaf makes and refusing the remote read so the shipped
 * generic rule speaks instead of its github-flavored specialization.
 */
function build(branch: "main" | "feat-login", config: SteeringConfig) {
  const gitDir = branch === "main" ? "/repo/main/.git" : "/repo/feature/.git";
  const host = makeTrackedHost({
    exec: async (cmd, args): Promise<PiExecResult> => {
      if (cmd !== "git") return gitRefused();
      if (args[0] === "branch" && args[1] === "--show-current") {
        return gitOk(`${branch}\n`);
      }
      if (args.at(-2) === "rev-parse" && args.at(-1) === "--absolute-git-dir") {
        return gitOk(`${gitDir}\n`);
      }
      return gitRefused();
    },
  });
  const resolved = resolvePlugins([gitPlugin], config, ["cwd"]);
  const evaluator = buildEvaluator(config, resolved, host);
  return { evaluator, host };
}

async function verdict(
  branch: "main" | "feat-login",
  config: SteeringConfig,
  command: string,
): Promise<"allow" | "block"> {
  const { evaluator } = build(branch, config);
  const result = await evaluator.evaluate(
    bashEvent(command),
    makeCtx(branch === "main" ? "/repo/main" : "/repo/feature"),
    0,
  );
  return result && result.block === true ? "block" : "allow";
}

/** The shipped set: the git plugin's own rules, no-main-commit included. */
const SHIPPED = {} as SteeringConfig;

/** "Refuse a COMMIT whose branch is not a feature branch." */
const COMMIT_OFF_FEATURE = {
  rules: [
    {
      name: "commit-off-feature",
      tool: "bash" as const,
      command: "git" as const,
      when: { subcommand: "commit", not: { branch: /^feat-/ } },
      reason: "test: a commit whose branch is not a feature branch",
    },
  ],
} as unknown as SteeringConfig;

/** "Refuse ANY call that is not on a feature branch." */
const OFF_FEATURE = {
  rules: [
    {
      name: "off-feature",
      tool: "bash" as const,
      command: "git" as const,
      when: { not: { branch: /^feat-/ } },
      reason: "test: any call not on a feature branch",
    },
  ],
} as unknown as SteeringConfig;

/** "Refuse any call that is NOT a commit on a protected branch." */
const NOT_PROTECTED_COMMIT = {
  rules: [
    {
      name: "not-a-protected-commit",
      tool: "bash" as const,
      command: "git" as const,
      when: { not: { subcommand: "commit", branch: PROTECTED } },
      reason: "test: any call that is not a commit on a protected branch",
    },
  ],
} as unknown as SteeringConfig;

const SHAPES: ReadonlyArray<{
  /** The rule's own sentence. */
  sentence: string;
  config: SteeringConfig;
  /** What that sentence says about a flag-only call, per repository branch. */
  main: "allow" | "block";
  feature: "allow" | "block";
}> = [
  {
    sentence:
      "the shipped rule: refuse a COMMIT on a protected branch (no-main-commit)",
    config: SHIPPED,
    main: "allow",
    feature: "allow",
  },
  {
    sentence:
      "refuse a COMMIT whose branch is not a feature branch (subcommand + not branch)",
    config: COMMIT_OFF_FEATURE,
    main: "allow",
    feature: "allow",
  },
  {
    sentence:
      "refuse ANY call that is not on a feature branch (not branch alone)",
    config: OFF_FEATURE,
    main: "block",
    feature: "allow",
  },
  {
    sentence:
      "refuse any call that is NOT a commit on a protected branch (not {subcommand, branch})",
    config: NOT_PROTECTED_COMMIT,
    main: "block",
    feature: "block",
  },
];

describe("no subcommand: the five flag-only calls, by the rule's own sentence", () => {
  for (const shape of SHAPES) {
    it(shape.sentence, async () => {
      for (const command of FLAG_ONLY) {
        assert.equal(
          await verdict("main", shape.config, command),
          shape.main,
          `${command} on main: ${shape.sentence}`,
        );
        assert.equal(
          await verdict("feat-login", shape.config, command),
          shape.feature,
          `${command} on a feature branch: ${shape.sentence}`,
        );
      }
    });
  }

  it("the branch leaf reads the branch of the repository the call selects", async () => {
    // Not "nothing to judge": the answer exists, so it is read — one read, and
    // only because a rule asked for the branch.
    const { evaluator, host } = build("feat-login", OFF_FEATURE);
    await evaluator.evaluate(
      bashEvent("git --version"),
      makeCtx("/repo/feature"),
      0,
    );
    const reads = host.execCalls.filter(
      (call) => call.cmd === "git" && call.args[0] === "branch",
    );
    assert.equal(reads.length, 1, JSON.stringify(host.execCalls));
  });
});

describe("the subcommand leaf: no subcommand is NO MATCH, uncertainty is unknown", () => {
  /** A rule whose whole sentence is "refuse the subcommand named commit". */
  const COMMIT_ONLY = {
    rules: [
      {
        name: "commit-only",
        tool: "bash" as const,
        command: "git" as const,
        when: { subcommand: "commit" },
        reason: "test: the subcommand named commit",
      },
    ],
  } as unknown as SteeringConfig;

  const rows: ReadonlyArray<[string, "allow" | "block", string]> = [
    ["git --version", "allow", "no operand at all: there is no subcommand"],
    ["git --help", "allow", "same"],
    ["git", "allow", "same"],
    ["git --exec-path", "allow", "a DECLARED value-less global"],
    ["git --no-pager", "allow", "a declared value-less global"],
    ["git commit -m x", "block", "the subcommand named commit"],
    ["git --no-pager commit -m x", "block", "a declared flag does not hide it"],
    ["git status", "allow", "a different subcommand"],
    [
      "git --attr-source HEAD commit -m x",
      "block",
      "an UNDECLARED global before an operand: cannot prove there is no subcommand",
    ],
    [
      "git $CMD commit -m x",
      "block",
      "an unreadable operand: cannot prove what the subcommand is",
    ],
  ];

  for (const [command, expected, why] of rows) {
    it(`${command} -> ${expected} (${why})`, async () => {
      assert.equal(
        await verdict("feat-login", COMMIT_ONLY, command),
        expected,
        why,
      );
    });
  }
});

/**
 * The subcommand slot reads DECLARED spellings (#171). A global the descriptor
 * knows cannot be the thief of an operand, and a value-taking short in its
 * GLUED form (`-cuser.name=t`) carries its value inside the token. steer165-final
 * measured this class on a protected branch at #170's head: `no-main-commit`
 * refused all seven allow rows below on a READ-ONLY call. An UNDECLARED flag
 * still makes the slot unreadable — that is the #168 row 6 row at the bottom,
 * and it is why the table, not a wider rule, is where a missing global goes.
 */
describe("the subcommand slot: declared globals never steal the operand", () => {
  /** "Refuse the subcommand named commit", with the default onUnknown (block). */
  const COMMIT_ONLY = {
    rules: [
      {
        name: "commit-only",
        tool: "bash" as const,
        command: "git" as const,
        when: { subcommand: "commit" },
        reason: "test: the subcommand named commit",
      },
    ],
  } as unknown as SteeringConfig;

  const ALLOWED = [
    // The GLUED form of the DECLARED value-taking short -c.
    "git -cuser.name=t status",
    "git -ccore.pager=cat log -1",
    // git's own value-less globals, undeclared until #171.
    "git --glob-pathspecs status",
    "git --literal-pathspecs add -A",
    "git --icase-pathspecs status",
    "git --no-advice status",
    "git --no-lazy-fetch status",
    // Controls: declared before #171 too, and allowed before it too.
    "git -c user.name=t status",
    "git --no-optional-locks status",
  ];

  for (const command of ALLOWED) {
    it(`${command} -> allow on both branches`, async () => {
      for (const branch of ["main", "feat-login"] as const) {
        assert.equal(
          await verdict(branch, COMMIT_ONLY, command),
          "allow",
          `${command} on ${branch}`,
        );
      }
    });
  }

  it("keeps an UNDECLARED flag's value unreadable (#168 row 6 stays refused)", async () => {
    // --attr-source is NOT declared: it may have consumed HEAD, so the slot
    // cannot be proven and the leaf answers unknown -> block. This row is what
    // forbids the lazy fix of treating every undeclared flag as boolean.
    for (const branch of ["main", "feat-login"] as const) {
      assert.equal(
        await verdict(
          branch,
          COMMIT_ONLY,
          "git --attr-source HEAD commit -m x",
        ),
        "block",
        branch,
      );
    }
  });
});
