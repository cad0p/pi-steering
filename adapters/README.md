# adapters — the same rules in the pi CLI, bb and Pi Roam

The pi CLI loads the extension in `src/index.ts`. bb (pc-agentd) and Pi Roam do
not run pi extensions: both install a `beforeTool`/`afterTool` hook on their
harness's tool task. This folder holds the thin halves that join each runtime to
**one** adapter, `src/durable.ts`, so all three refuse with the same decision
and the same words.

| runtime | entry | loaded by |
| --- | --- | --- |
| pi CLI | `src/index.ts` (the extension itself) | `~/.pi/agent/settings.json` / the release |
| bb | `adapters/pc-agentd/steering.mjs` | `/etc/pc-agentd/extensions.json` (root-owned) |
| Pi Roam | `adapters/roam/worker.ts` | an admin folder source in `/etc/pi/pi.json` |
| converge | `adapters/pc-agentd/check-engine.mjs` | the slice converge, as root |

## The tree on a slice

Main's decision (2026-12-22): the code ships in the signed slice release from a
**pinned** `cad0p/pi-config` commit and a **pinned** `@cad0p/pi-steering`
version, root-owned outside home, and the CLI, pc-agentd and Roam on the slice
all load that one copy.

```text
/opt/pc-steering/                 root:root, 0755 dirs / 0644 files, one Pi Roam repository
  package.json                    "type": "module"; @earendil-works/p4 peer+dev; jiti, unbash*, @cad0p/pi-steering
  plugin.json  plugin.ts  worker.ts   the Pi Roam plugin (layout A: facets at the top)
  engine/                         the pinned @cad0p/pi-steering build (dist/) — NO package.json here
  steering/                       the pinned pi-config agent/steering tree — the ROOT rule layer
  adapters/pc-agentd/             steering.mjs + check-engine.mjs
```

Why there and not `~/.pc-platform/pi`: that path is tenant-writable (`/home/<tenant>`
is theirs, so the tree can be swapped), and neither pc-agentd (`ProtectHome=true`,
`ProtectSystem=strict`) nor Roam (the dev zone, where `pc-home-share` denies dot
entries) can read it at all. `/opt/pc-steering` is outside home, read by all
three, and writable by root only.

Roam's rules for a plugin repository (docs/plugins.md) shape the tree: the facet
files sit at the top (layout A); `engine/` and `steering/` carry **no**
`package.json` and no facet file, or each would become a plugin of its own; a
path out of the root is a build error, so the engine lives inside it.

## What each entry does, and the one thing it must never do

A durable host has no session-start event to hang the load on, and no one
watching a log. The rule everywhere: **never run a tool call unguarded in
silence.** Every way the rules can be unknown — the working folder, the config,
the build, the engine itself — is a refusal with a plain sentence saying why,
and the read-only tools stay usable so the person can diagnose.

What the folder is: the fact that decides which rule layers apply (`cwd` →
`resolveRuleLayers`, the one function the CLI, bb and Roam share). On a slice
`projectLayer: "off"`: a repository's own `.pi/steering` never loads, because a
folder the agent can edit must not be able to replace or shadow a root rule. A
future "add only" mode belongs in `resolveRuleLayers` and nowhere else.

- **pc-agentd** reads the conversation's working folder per call from its own
  committed `pi.agent` document: pi-durable's `HookApi` carries no cwd. The
  engine is imported lazily, because pc-agentd logs and skips an extension whose
  module throws — which would mean no rules at all, looking exactly like a clean
  run.
- **Pi Roam** will do the same through its worker facet. Its file is not in the
  tree yet: the way a `beforeTool` hook reads the run's `env.cwd` in the pinned
  build (1.10.0) is not settled, and guessing it would be the one thing this
  adapter must not do. `plugin.json` and `plugin.ts` are here; `worker.ts`
  follows the answer.

## The converge must go red, not the tenant

A slice whose engine will not load still refuses changes (that is the point),
but it is a broken slice. So:

1. `check-engine.mjs` imports the engine and loads `<root>/steering` with the
   project layer off; a non-`null` `loadError` exits 1 and says not to ship the
   tree.
2. Roam's `/etc/pi/pi.json` names the plugin `required`, so a plugin folder Roam
   refuses fails its start rather than leaving the agent unsteered.
3. `extensions.json` names the pc-agentd half with `defaultOn: true`; an
   extension pc-agentd cannot load is logged, so the release check above is what
   makes that visible before a tenant sees it.

Node caches modules for the life of a process: a new version is picked up by a
restart with the release (or a versioned path), never by editing the tree under
a running daemon. A test must show the old rules are not still in use.
