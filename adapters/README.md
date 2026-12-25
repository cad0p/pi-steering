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
- **Pi Roam** (`adapters/roam/`, copied to the release root as Roam's layout A
  requires) has no `api.cwd` in its `beforeTool` hook: the folder lives on the
  run's request, where a section's render receives `{ env, conversationId }`.
  So one section of the plugin records `env.cwd` per conversation and adds no
  text, and the gate reads that map; a conversation whose folder has not been
  seen is refused, never steered in some other folder. The release root is found
  through `pluginFile("plugin.json")` — the built plugin runs from Roam's build
  cache, so `import.meta.url` cannot name the tree, and `pluginFile` is the one
  name the build lets a facet use for its own folder. The gate is contributed to
  `HarnessPlugins` (an always-installed extension), so a place cannot switch the
  rules off. The pinned build has no `afterTool`; observers are the CLI's and
  bb's surface, and v1 runs the state-free rules.

## Which machine a call runs on, and why that is not the model's word

A slice's agent can hand a command to Pier's laptop. The rules that must judge
that command are the LAPTOP's — they are the strictest, and a command running
under his own account must be judged by the set his CLI enforces. So the target
is a fact of the CALL, not of the host:

- `target` is the machine this host's own rules are for (a slice: `"slice"`).
- `targets` lists every machine whose rules this host carries. `PC_STEERING_TARGETS`
  sets it: `slice` on every slice, `slice,laptop` only on Pier's own (the laptop
  set names his machine, so it ships nowhere else).
- `route` answers where ONE call runs, from the host's routing: pc-agentd asks
  the daemon for the conversation's execution environment (`HarnessOptions.env`,
  kind `ssh` for the laptop), Roam reads the env kind its own section recorded
  when the request rendered. **Never from the call's arguments**: a model that
  writes `{"target": "slice"}` is not believed.
- an answer that is absent, or a machine this version does not know, is
  `"laptop"` — the strictest set. A routing nobody taught the adapter cannot
  pick the lighter one.
- a call routed to a machine the host carries no rules for is REFUSED
  (`targetRefusalReason`), never judged by the other machine's rules.

A runtime with no second machine installs no route at all, and then every call
is its own: that is the default, and the release is what turns the route on.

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
