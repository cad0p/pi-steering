# Verification — pi-steering

Repo-specific checklist. The pattern is inherited from the piercloud base (pc-host `docs/verification.md` at `main`: the base states the generic rules, a repo file names its own names and says which base sections do not apply). Nothing here is copied from that base — this is a public library with GitHub Actions CI and squash merges, so §2, §3 and §4 are this repo's own.

## 1. How to use

Read this before opening a PR. The evidence lives in the PR body, not in this file: each PR records the gate run, the lens verdicts and the live-proof rows **for the head it reviewed**, and a verdict applies only to that head.

## 2. CI gates (names are this repo's)

CI runs, in order: `pnpm install --frozen-lockfile`, `biome check src/ examples/ skills/ scripts/`, `tsc --noEmit`, `node --test 'src/**/*.test.ts'`, `pnpm -r test`, then `pnpm build && pnpm typecheck:examples && node scripts/smoke.mjs`.

Required to merge: the `test` job, `validate-package-version`, `validate-release-pr`. The `freeze` gate and the `memory-budget` job are blockers too. Anything other than a pass blocks — read `gh pr checks <pr>` and `gh run view <run-id> --log`.

A contributor never bumps `package.json`'s version and never edits `CHANGELOG.md` (PUBLISHING.md). `test/freeze-fixtures/**` is frozen; README text is byte-pinned by string literals in tests, so a doc change is a deliberate test update.

## 3. Review

A functional lens plus two security-family lenses on the same head, for any change touching fail-closed behaviour: `MissingDescriptorError` and its rethrow sites, `onUnknown` projections, evaluation order, the exemption registry, or load-time validation. Doubt counts as yes.

The redundancy lens applies (README): a new file or a new pin needs a PR-body justification, and a rule already covered by another is a finding, not a bonus.

## 4. Live proof — the surface is a pi process

There is no deployed service. The surface is a pi session loading this package, and it can be driven for real, isolated from the operator's own config:

```bash
pi install ./<worktree> --agent-dir /tmp/live-<pr>
pi -p --mode json --agent-dir /tmp/live-<pr> --no-session '<the scripted commands>'
```

Never against `~/.pi`. `--agent-dir` isolates settings and resources; `--no-session` keeps it ephemeral.

Mode is chosen per assertion, not per PR:

| mode | use it for |
|---|---|
| `--mode json -p` | every automated assertion: which rule fired, the exact block reason, allowed versus blocked |
| `--mode rpc` | a scenario needing controlled step order, or when the model deviates from a described sequence |
| TUI | only what a human must judge: how a multi-line block message renders, and that an allowlisted command runs without friction |

Why a live proof is feasible here: `scripts/smoke.mjs` records that an LLM-driven smoke is unreliable for `rm -rf /` and `git push --force` because the provider refuses to emit them. The commands that trigger the rails this repo ships (`mv`, `perl -pi`, `cat`) are innocuous, so the LLM-driven path is deterministic enough for them.

Rows are per change type; a PR fills the rows its change is subject to and records command, mode, output and verdict:

- **Load-time validation**: a config the change newly refuses → a fresh pi cannot load it: the session still opens, the load error is printed (transcript plus status line) and every mutating tool call is refused with that error as its reason, so the message — which must name the offending rule and basename — is what the operator is left reading.
- **Blocking behaviour**: a command the change newly blocks → `--mode json -p` reports the rule that fired and its reason, not merely "blocked".
- **Negative rows**: a command that must still pass (`git status`, `find`, `cat`) → confirmed allowed in the same session.
- **Ordering**: when two rules match the same invocation, the one that answers is the one the documented order predicts, asserted on the reason text.
- **Rendering**: the refusal as an operator sees it — one TUI spot check, human-read.

## 5. Closeout

The issue is linked and closed by the PR; follow-ups are filed rather than remembered (#149 for the deferred predicate variant); version and CHANGELOG untouched; freeze fixtures untouched; `type-budget.test.ts` green; the PR body carries the final evidence rows and the lens verdicts for the merged head.
