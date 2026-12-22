// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The Pi Roam worker facet: the same gate bb installs, in every conversation.
//
// This file is COPIED TO THE RELEASE ROOT (/opt/pc-steering/worker.ts) when the
// slice release is assembled, because Roam reads a plugin's facets from the top
// of its repository (docs/plugins.md, layout A). Its imports are written for
// that layout: ./engine/dist/durable.js is the pinned pi-steering build beside
// it, ./plugin.ts the maker of the plugin's names.
//
// Two facts of the pinned build (1.10.0) shape this file, both confirmed against
// it rather than assumed:
//
//   1. A beforeTool hook is handed { id, name, arguments } and the hook api
//      ({ conversationId, callId, taskId }) — THERE IS NO cwd. The folder lives
//      on the run's request: the environments worker's part reads `env.cwd` and
//      a section's render gets it as { env, shown, conversationId }. So a
//      section of ours records env.cwd per conversation whenever a request is
//      rendered, and the gate reads that. A conversation whose folder has not
//      been seen yet is REFUSED (never steered in some other folder): the
//      adapter's own sentence says so.
//   2. A facet may not use import() or import Chord, but for pluginFile(path),
//      which its loader binds to the plugin's own folder. The built plugin runs
//      from Roam's build cache, so import.meta.url cannot name the release tree;
//      pluginFile can, and the rule layer is <root>/steering.
import { dirname } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/p4/v1";
import {
	defineExtension,
	hook,
	section,
	ToolTask,
} from "@earendil-works/p4/v1/worker";
import { HarnessPlugins } from "@earendil-works/p4/v1/worker/harness";
import {
	createDurableSteering,
	type DurableCallContext,
	type DurableSteering,
} from "./engine/dist/durable.js";
import { steeringPlugin } from "./plugin.ts";

/**
 * The release root: the folder this plugin's files are read from, found through
 * the one name the build lets a facet use for its own folder.
 */
const AGENT_DIR =
	process.env.PC_STEERING_AGENT_DIR ?? dirname(pluginFile("plugin.json"));

/**
 * "off" (default): a repository's own .pi/steering never loads, so a folder the
 * agent can edit cannot replace or shadow a root rule. "trust" is the laptop's
 * behaviour, for a device whose folders the person chose.
 */
const PROJECT_LAYER =
	process.env.PC_STEERING_PROJECT_LAYER === "trust" ? "trust" : "off";

/** The section key that records the run's folder (tagged: kebab case). */
const FOLDER_SECTION = "steering-folder";

/** One line, where a worker's log is read (the Roam server's own output). */
function say(level: "info" | "warning" | "error", message: string): void {
	if (level === "info") console.log(message);
	else console.error(message);
}

/**
 * The worker facet. One gate for every conversation of the session: it is an
 * always-installed extension (HarnessPlugins), not a kind's part, so a place
 * cannot switch the rules off — "the rules are the release's, not a setting".
 */
export default defineFacet((host) => {
	/** Each conversation's working folder, as its last request showed it. */
	const folders = new Map<string, string>();

	let adapter: DurableSteering | null = null;
	const engine = (): DurableSteering => {
		if (adapter === null) {
			adapter = createDurableSteering({
				// The folder is never guessed: a conversation the section has not
				// seen is refused, in the adapter's own words.
				cwd: (context: DurableCallContext) => {
					const folder = folders.get(context.conversationId ?? "");
					if (folder === undefined) {
						throw new Error(
							"this conversation's working folder has not been seen yet " +
								"(no request has rendered it), and the folder is what decides " +
								"which steering rules apply",
						);
					}
					return folder;
				},
				agentDir: AGENT_DIR,
				projectLayer: PROJECT_LAYER,
				// A slice: only the rules the release ships for slices
				// (where: "slice" or "both"); a rule with no where is a laptop
				// rule and is never loaded here.
				target: "slice",
				notify: (level, message) => say(level, message),
			});
		}
		return adapter;
	};

	contribute(host, steeringPlugin.id("gate"), (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: steeringPlugin.id("gate"),
				sections: [
					// Records the run's folder and adds NO text: a section that
					// returned text would be a prompt change on every request.
					section(FOLDER_SECTION, ({ env, conversationId }) => {
						const cwd = (env as { cwd?: unknown } | undefined)?.cwd;
						if (typeof cwd === "string" && cwd !== "") {
							folders.set(String(conversationId), cwd);
						}
						return undefined;
					}),
				],
				hooks: [
					hook(ToolTask, {
						// The pinned build has no afterTool: observers are the CLI's and
						// bb's surface, and v1 on a slice runs the state-free rules.
						beforeTool: async (call, api) => {
							const cwd = folders.get(String(api.conversationId));
							return await engine().beforeTool(call, {
								conversationId: String(api.conversationId),
								...(cwd !== undefined ? { cwd } : {}),
							});
						},
					}),
				],
			}),
		]);
	});
});
