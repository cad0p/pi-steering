# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(core)* A trusted project's rules that can't be loaded refuse, as the global ones do (closes #207)
- *(core)* A trusted project's rule without a where counts on a slice (closes #210) ([#211](https://github.com/cad0p/pi-steering/pull/211))

### ⚙️ Miscellaneous Tasks

- A new build starts pi-config's own-packages run (closes #217)


## [0.3.0] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**What you must change if you come from 0.2.0.** Change your rules before you upgrade: while the rules don't load, every `bash`, `write` and `edit` call is refused, and the refusal says why.

1. **Turn the built-in guards on yourself.** Nothing is active by default any more. 0.2.0 refused force pushes, hard resets, `rm -rf /` and dev servers without any setup. To keep the first three:

   ```ts
   import { defineConfig } from "@cad0p/pi-steering";
   import gitPlugin from "@cad0p/pi-steering/plugins/git";
   import rmPlugin from "@cad0p/pi-steering/plugins/rm";

   export default defineConfig({ plugins: [gitPlugin, rmPlugin] });
   ```

   The git plugin also refuses commits on `main`. If you don't want that, add `disabledRules: ["no-main-commit", "no-main-commit-github"]`. The guard against dev servers is gone; write your own rule if you need it.

2. **Rewrite every bash rule.** `field` and `pattern` are gone for bash. A rule names the command and says when it applies:

   ```ts
   // 0.2.0
   { name: "publish-in-ci", tool: "bash", field: "command", pattern: "^npm\\s+publish", reason: "Publishing runs in CI." }
   // 0.3.0
   { name: "publish-in-ci", tool: "bash", command: "npm", when: { subcommand: "publish" }, reason: "Publishing runs in CI." }
   ```

   The command must be known: git comes with the git plugin, others you add with `plugins: [{ name: "my-commands", cliDescriptors: { npm: {} } }]`. Rules for `write` and `edit` stay as they are.

3. **Rename `when.happened` to `when.missing`.** Its fields are the same.

4. **Remove imports that are gone:** `DEFAULT_RULES`, `DEFAULT_PLUGINS`, `GIT_COMMIT_PATTERN`. Single rules now come from `@cad0p/pi-steering/plugins/git` and `/plugins/rm`. `disableDefaults` does nothing and can go.

5. **Use Node 22.19 or newer, and pi 0.79.1 or newer.** On an older pi a project's own rules load without the question whether you trust the folder.

**What behaves differently, with nothing to change:**

- **Rules that don't load now stop the agent.** In 0.2.0 pi went on without any rules.
- **A project's own rules only count in a folder pi trusts.** Your global rules always count.
- **`no-force-push` also refuses `--force-with-lease`**, `--mirror` and `git push origin +main`.
- **`no-main-commit` can't be skipped with a comment any more.** The first commit of a new repository without a remote is allowed.
- **A rule that throws, or takes longer than a second, refuses the call.** Before, some rules that threw were skipped.

**New:**

- **It's also a Pi Roam plugin:** `pi-roam plugin install npm:@cad0p/pi-steering`. The same rules stand in front of every tool call there.
- **A project's rules can import this package without installing it** in the project.
- **`pi-steering update`** brings in the newest version of your global rules from your git repository, tests them first, and `--undo` puts the old ones back.
- **Exceptions with a name** (`exemptions`): let one case through without switching the rule off.

If you write plugins or tests for them: `buildConfig` takes no second argument, the second argument of `loadSteeringConfig` is now its options, words a predicate reads have their variables filled in (`rawText` has the original), and `loadHarness` throws on a config that doesn't load. `pi-steering import-json` no longer converts bash rules.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Exemption registry — composable carve-outs for guard rules ([#26](https://github.com/cad0p/pi-steering/pull/26)) ([#27](https://github.com/cad0p/pi-steering/pull/27))
- Clean reload via jiti evalModule — transitive config reload, drop Node 22 floor ([#23](https://github.com/cad0p/pi-steering/pull/23)) ([#31](https://github.com/cad0p/pi-steering/pull/31))
- Lazy session_start runtime build — register-only sync factory ([#9](https://github.com/cad0p/pi-steering/pull/9)) ([#30](https://github.com/cad0p/pi-steering/pull/30)) ([#37](https://github.com/cad0p/pi-steering/pull/37))
- Gate project-layer steering configs behind pi's project trust ([#22](https://github.com/cad0p/pi-steering/pull/22)) ([#40](https://github.com/cad0p/pi-steering/pull/40))
- Weekly upstream drift check for the trust gate — mirror-fidelity test + drift workflow ([#42](https://github.com/cad0p/pi-steering/pull/42)) ([#43](https://github.com/cad0p/pi-steering/pull/43))
- Compile-time detection of orphan plugin exemptions ([#29](https://github.com/cad0p/pi-steering/pull/29)) ([#46](https://github.com/cad0p/pi-steering/pull/46))
- Escalate plugin-shipped exemption orphans to error-class at merge (closes #48)
- Resolved-by-default Word.text — predicates validate what executes (closes #51)
- *(defaults)* Seal no-force-push — block --force-with-lease, +refspec force, --mirror (closes #65)
- *(git-plugin)* Make no-main-commit pair non-overridable (closes #79)
- *(defaults)* Distribute DEFAULT_RULES into git/rm/async plugins; remove engine-defaults machinery (closes #72) ([#83](https://github.com/cad0p/pi-steering/pull/83))
- Block reasons always state the tool call was not executed (closes #85)
- Re-export expandTildeIfLeading in the curated walker surface (closes #87)
- *(core)* Built-in ARGV leaves (closes #90)
- *(core)* Promote flag primitives to core root (P3, closes #99)
- *(core)* Context-provided SteeringCommand facade for flag value access (closes #101)
- *(core)* Central CLI descriptors (closes #106)
- *(core)* Positional argv view + registry-only arity (closes #107)
- *(core)* Per-binary flag table ({aliases, takesValue}) (closes #110)
- *(core)* Derive bundle matching from the flag table, remove `bundleAware` (closes #115)
- *(core)* Command-first bash filter (closes #117) (closes #75) (closes #123)
- *(core)* ReadFile capability + non-blocking readRegularFile helper (closes #133) ([#134](https://github.com/cad0p/pi-steering/pull/134))
- *(core)* A match-all bash rule arm (closes #154)
- *(core)* Host-free core + one durable adapter for bb and Roam (closes #159)
- *(core)* A rule says which machine it is for (closes #161)
- *(durable)* The subagents Agent tool is a listed mutating row, and ./durable is a specifier (closes #166)
- *(core)* A slice's project layer may only add, and the shipped guards say which machines they are for (closes #175, closes #178)
- *(cli)* Pi-steering update brings the newest rules in, tested, or leaves the old ones as they are (closes #50) ([#180](https://github.com/cad0p/pi-steering/pull/180))
- *(git)* A repository with no commits and no remote may make its FIRST commit on main (closes #182)
- A host may drop rule names for one call, and load a config from texts it holds (closes #185)
- *(core)* A rule that does not finish is stopped, and the call refused (closes #187) ([#188](https://github.com/cad0p/pi-steering/pull/188))
- In a slice's terminal a trusted folder's rules count as on a laptop (closes #196)

### 🐛 Bug Fixes

- Await async factory + re-align smoke harness to v2 loader contract ([#34](https://github.com/cad0p/pi-steering/pull/34)) ([#35](https://github.com/cad0p/pi-steering/pull/35))
- Set GH_TOKEN in drift-check Report step (e2e-caught) ([#44](https://github.com/cad0p/pi-steering/pull/44))
- Bash-faithful Word resolution — drop the same-ref prefix overlay (closes #53) ([#56](https://github.com/cad0p/pi-steering/pull/56))
- Rename when.happened to when.missing (closes #55) ([#57](https://github.com/cad0p/pi-steering/pull/57))
- Observer watch matching resolves plugin-composed env trackers (closes #54)
- Work-item-format fixture rawText shape + CI examples typecheck (closes #60)
- *(core)* Fail-closed projection for throwing requires:/unless: fns (closes #118) ([#119](https://github.com/cad0p/pi-steering/pull/119))
- *(core)* Drop the runtime import of pi from evaluator.ts (closes #130) ([#131](https://github.com/cad0p/pi-steering/pull/131))
- *(core)* Project defineConfig's name unions in constant instantiation depth (closes #139)
- *(core)* Cross-layer shadowing is non-escalating, and one config file loads once (closes #145)
- A config that will not load throws in the harness and refuses the mutating tools, never silently unsteered (closes #147)
- *(core)* Refuse an undeclared command basename at load (closes #150)
- *(core)* Print the [pi-steering] marker once on the load-failure line (closes #151)
- *(core)* A bare {} CLI descriptor never shadows a real flag table (closes #157)
- *(git)* The branch read follows the repository the flags select (closes #164)
- *(git)* A call with no subcommand is NO MATCH for a subcommand leaf, and the branch leaf still reads its repository (closes #169)
- *(git)* The subcommand slot reads declared spellings, so a glued -c and git's pathspec globals stop being refused (closes #171)
- *(core)* A global config that can't be imported refuses, whatever the project's file says (closes #192)
- *(core)* A project's link to the global config file no longer replaces the global rules (closes #194)

### 💼 Other

- The package carries and loads the Pi Roam pc.steering plugin (closes #198) ([#199](https://github.com/cad0p/pi-steering/pull/199))
- Official 0.x releases, a local clone and bb (closes #202) ([#203](https://github.com/cad0p/pi-steering/pull/203))
- What you must change when you come from 0.2.0 (closes #205)

### 🚜 Refactor

- Git plugin → per-item layout (work-item-plugin structure, zero behavior change) (closes #62)
- Drop per-folder bundles in plugins/git — top-level assembly shape (closes #64)
- *(core)* Walker locateSubcommandRun replaces scanSubcommandWords mirror (closes #91)

### 📚 Documentation

- *(schema)* State all-leaves-AND semantics in when: TSDoc (closes #78) ([#80](https://github.com/cad0p/pi-steering/pull/80))
- Walker-dependency house rule — no direct unbash-walker dep (closes #93)
- Contributor test conventions — no redundant pins (closes #97)
- Codify pre-1.0 breaking policy (closes #102)

### ⚡ Performance

- Pin jiti fsCache to package-local node_modules/.cache/jiti ([#38](https://github.com/cad0p/pi-steering/pull/38)) ([#39](https://github.com/cad0p/pi-steering/pull/39))

### ⚙️ Miscellaneous Tasks

- Modern-API budget harvest — @types/node ^22 + ES2024 lib, import.meta.main, fs.globSync, strip-types cleanup ([#32](https://github.com/cad0p/pi-steering/pull/32)) ([#33](https://github.com/cad0p/pi-steering/pull/33))
- Freeze gate + fresh memory budget (closes #135) ([#136](https://github.com/cad0p/pi-steering/pull/136))
- Adopt pi-memory-budget --warmup (closes #137) ([#138](https://github.com/cad0p/pi-steering/pull/138))
- Bump @cad0p/unbash-walker to 0.1.0-20261211.0 (closes #142)
- Build dist/ once before the example tests instead of in each pretest (closes #132)
- No regex that can backtrack exponentially (closes #189) ([#190](https://github.com/cad0p/pi-steering/pull/190))


## [0.2.0] - 2026-08-11

<!-- USER-EDITABLE SECTION START -->
### Breaking

- **Two-layer config resolution** (issue [#21](https://github.com/cad0p/pi-steering/issues/21)): the loader now mirrors pi's own settings model instead of walking up `cwd → $HOME`. Exactly two fixed layers — the project layer at `<cwd>/.pi/steering/` and the global layer at `<agentDir>/steering/` (`~/.pi/agent/steering/`, or `$PI_CODING_AGENT_DIR` when set) — merged project-first (project wins on rule-name collision). Intermediate ancestor layers no longer load, and `~/.pi/steering/` is no longer special (no alias, no deprecation diagnostic): it only works when pi is launched from `$HOME` itself, where the project layer IS that path.
- **Migration:** `mv ~/.pi/steering ~/.pi/agent/steering`. No fallback is provided — the old path stops being discovered once this version ships.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Two-layer config resolution — project `.pi/steering/` + global `agentDir/steering/`, walk-up removed ([#21](https://github.com/cad0p/pi-steering/pull/21)) ([#25](https://github.com/cad0p/pi-steering/pull/25))

### 🐛 Bug Fixes

- Approve peer-graph build scripts (@google/genai, protobufjs) in pnpm-workspace.yaml ([#17](https://github.com/cad0p/pi-steering/pull/17))

### 📚 Documentation

- PUBLISHING.md reflects scoped @cad0p publish + semver-calver-release flow ([#15](https://github.com/cad0p/pi-steering/pull/15))
- Npm install line for published scoped package ([#20](https://github.com/cad0p/pi-steering/pull/20))

### 🎨 Styling

- Biome format + organizeImports after scoped-rename edits ([#18](https://github.com/cad0p/pi-steering/pull/18))


## [0.1.0] — 2026-08-10

### Added

- First public npm release as `@cad0p/pi-steering` (scoped — reverses the ADR's unscoped-name decision per maintainer request).
- `publishConfig.access: public` for OIDC/CLI publishing.

### Changed

- `unbash-walker` dependency: `github:cad0p/unbash-walker` → `@cad0p/unbash-walker ^0.1.0`.

## [Unreleased] — pre-publish (v0.1.x)

### Changed

- Monorepo split (2026-08-10): this repo is now `cad0p/pi-steering` (renamed from `pi-steering-hooks`); `unbash-walker`, `pi-steering-commit-format`, and `pi-steering-flags` moved to their own repos. The git plugin is now **opt-in** — `DEFAULT_PLUGINS` is empty; declare `plugins: [gitPlugin]` (import from `pi-steering/plugins/git`) to register it. This restores compile-time typo-checking on `disabledRules` / `disabledPlugins` for configs that declare their plugins (runtime defaults and type-level visibility can no longer diverge).

### Breaking

- Factory-time throw on any warning-class loader/merger diagnostic by default. Opt out via `defineConfig({ failOnWarnings: false })`.
- Tracker-name collisions are now detected at config-load time and surfaced as an `error`-class diagnostic that aggregates with other diagnostics (single thrown error per factory invocation, not multiple sequential throws). Errors always throw regardless of `failOnWarnings` (see schema JSDoc).
- `disabledPlugins` / `disabledRules` are now applied BEFORE cross-layer collision detection in `buildConfig`. A user resolving a duplicate-plugin warning by adding the plugin to `disabledPlugins` now sees the warning go away.
- `loadConfigs(cwd)`, `buildConfig(layers, defaults?)`, `loadSteeringConfig(cwd, defaults?)` return shape changed (now include `diagnostics` field). Internal `buildSessionRuntime` return shape changed. Bridge default factory is now async.
- `PluginResolveWarning` interface renamed to `SteeringDiagnostic` with extended `kind` union (covers loader-side categories) and required `type: "warning" | "error"` field.

### Changed

Visibility improvement: some plugin-merger warnings (predicate / observer / rule / extension-orphan collisions) were previously collected internally and never logged. They now flow through the same `failOnWarnings` policy as loader-side warnings: aggregated into the factory throw under the default, or emitted to `console.warn` with the opt-out.
