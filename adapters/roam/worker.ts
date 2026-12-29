// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The Pi Roam worker facet: the same gate the pi CLI and bb enforce, in every
// conversation.
//
// This facet imports nothing of the engine. Pi Roam bundles a facet with
// esbuild, format cjs, and makes import.meta a build error; the engine reaches
// import.meta through jiti, the .ts rule loader. A facet that imported the
// engine therefore never built, and Pi Roam keeps serving without a facet it
// could not build. So the engine runs in a child process of its own
// (gate.mjs, beside this file), started once and kept, speaking one JSON
// object per line on stdin and stdout.
//
// Two facts of the runtime shape this file:
//
//   1. A beforeTool hook is handed { id, name, arguments } and the hook api
//      ({ conversationId, callId, taskId }) — THERE IS NO cwd. The folder lives
//      on the run's request: a section's render gets { env, shown,
//      conversationId }, so a section of ours records env.cwd per conversation
//      whenever a request is rendered, and the gate reads that. A conversation
//      whose folder has not been seen yet is REFUSED (never steered in some
//      other folder): the engine's own sentence says so.
//   2. A facet may not use import() or import Chord, but for pluginFile(path),
//      which its loader binds to the plugin's own folder. In the npm package
//      the plugin folder is dist/roam beside dist/durable.js; gate.mjs is next
//      to plugin.json.
import {
	spawn,
	type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
	defineExtension,
	hook,
	section,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { steeringPlugin } from "./plugin.ts";

/** This plugin's folder: where gate.mjs lives. */
const PLUGIN_DIR = dirname(pluginFile("plugin.json"));
const GATE = join(PLUGIN_DIR, "gate.mjs");

/** The section key that records the run's folder (tagged: kebab case). */
const FOLDER_SECTION = "steering-folder";

/** How long a call waits for the gate to start and load the engine. */
const READY_MS = 30_000;

/** How long a call waits for one verdict (loading rules and running predicates). */
const ANSWER_MS = 120_000;

/** One line, where a worker's log is read (the Roam server's own output). */
function say(level: "info" | "warning" | "error", message: string): void {
	if (level === "info") console.log(message);
	else console.error(message);
}

/** The refusal sentence when the gate itself cannot be reached. */
function refusal(why: string): string {
	return (
		"pi-steering could not check this call's steering rules, so the call was " +
		"REFUSED rather than run unguarded: nothing ran. The reason is below; " +
		"fix it and the next call is steered again.\n\n" +
		why +
		"\n\nUntil then every tool that could change something stays refused; " +
		"the read-only tools stay usable so this can be diagnosed."
	);
}

/** undefined: allowed; { block }: refused, with the sentence the model reads. */
type Verdict = { readonly block: string } | undefined;

interface GateMessage {
	readonly ready?: boolean;
	readonly read?: readonly unknown[];
	readonly error?: string | null;
	readonly id?: number;
	readonly verdict?: { readonly block?: unknown } | null;
}

/**
 * The gate process: one per facet (session worker), restarted on the next call
 * when it died, with the engine's rules reloaded as they are now.
 */
class Gate {
	private child: ChildProcessWithoutNullStreams | null = null;
	private loading = false;
	private ready = false;
	private error: string | null = null;
	private buffer = "";
	private seq = 0;
	private readonly readOnly = new Set<string>();
	private readonly pending = new Map<
		number,
		{ done: (answer: Verdict) => void; timer: NodeJS.Timeout }
	>();
	private readonly waiters: Array<(ready: boolean) => void> = [];

	/** Starts the child once. A child that cannot spawn is recorded, not thrown. */
	start(): void {
		if (this.child !== null || this.loading) return;
		this.loading = true;
		this.ready = false;
		this.error = null;
		this.buffer = "";
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(process.execPath, [GATE], {
				stdio: ["pipe", "pipe", "pipe"],
			}) as ChildProcessWithoutNullStreams;
		} catch (error) {
			this.loading = false;
			this.error = error instanceof Error ? error.message : String(error);
			for (const wake of this.waiters.splice(0)) wake(false);
			return;
		}
		this.child = child;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.take(chunk, child));
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => process.stderr.write(chunk));
		child.on("error", (error: Error) => this.end(child, error.message));
		child.on("exit", (code, signal) =>
			this.end(child, "the gate process ended (" + String(signal ?? code) + ")"),
		);
	}

	/** One call put to the gate; a call no rule judges and reads never wait. */
	async ask(call: unknown, context: Record<string, unknown>): Promise<Verdict> {
		const rawName = (call as { name?: unknown } | undefined)?.name;
		const name = typeof rawName === "string" ? rawName : "";
		if (this.readOnly.has(name)) return undefined;
		const isReady = await this.waitReady();
		if (!isReady) {
			if (this.readOnly.has(name)) return undefined;
			return { block: refusal(this.error ?? "the steering gate did not start") };
		}
		if (this.readOnly.has(name)) return undefined;
		const child = this.child;
		if (child === null || child.stdin.destroyed) {
			return { block: refusal(this.error ?? "the steering gate is not running") };
		}
		const id = ++this.seq;
		return await new Promise<Verdict>((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve({
					block: refusal(
						"the steering gate did not answer within " +
							String(ANSWER_MS / 1000) +
							" s",
					),
				});
			}, ANSWER_MS);
			timer.unref?.();
			this.pending.set(id, { done: resolve, timer });
			try {
				child.stdin.write(JSON.stringify({ id, call, context }) + "\n");
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve({
					block: refusal(
						error instanceof Error ? error.message : String(error),
					),
				});
			}
		});
	}

	/** Waits for the gate's READY line, or says it is not up. */
	private waitReady(): Promise<boolean> {
		if (this.ready) return Promise.resolve(true);
		if (!this.loading && this.error !== null) return Promise.resolve(false);
		if (this.child === null && !this.loading) this.start();
		if (this.ready) return Promise.resolve(true);
		if (!this.loading && this.error !== null) return Promise.resolve(false);
		return new Promise((resolve) => {
			let done = false;
			const finish = (value: boolean): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve(value);
			};
			this.waiters.push(finish);
			const timer = setTimeout(() => finish(false), READY_MS);
			timer.unref?.();
		});
	}

	/** Every line the child says: READY, then one answer per request. */
	private take(chunk: string, child: ChildProcessWithoutNullStreams): void {
		if (this.child !== child) return;
		this.buffer += chunk;
		for (;;) {
			const at = this.buffer.indexOf("\n");
			if (at < 0) return;
			const line = this.buffer.slice(0, at);
			this.buffer = this.buffer.slice(at + 1);
			if (line.trim() === "") continue;
			let message: GateMessage;
			try {
				message = JSON.parse(line) as GateMessage;
			} catch {
				say(
					"warning",
					"the gate wrote a line that is not its protocol: " +
						line.slice(0, 200),
				);
				continue;
			}
			if (typeof message.ready === "boolean") {
				if (Array.isArray(message.read)) {
					this.readOnly.clear();
					for (const name of message.read) {
						if (typeof name === "string") this.readOnly.add(name);
					}
				}
				if (message.ready) {
					this.ready = true;
					this.loading = false;
					this.error = null;
				} else {
					this.loading = false;
					this.error =
						typeof message.error === "string" && message.error !== ""
							? message.error
							: "the gate could not load the steering engine";
				}
				for (const wake of this.waiters.splice(0)) wake(message.ready);
				if (!message.ready) this.end(child, "the gate could not start");
				continue;
			}
			if (typeof message.id === "number") {
				const held = this.pending.get(message.id);
				if (held === undefined) continue;
				this.pending.delete(message.id);
				clearTimeout(held.timer);
				const block = message.verdict?.block;
				held.done(typeof block === "string" ? { block } : undefined);
			}
		}
	}

	/** This child is over: every waiting call is refused, the next call starts a new one. */
	private end(child: ChildProcessWithoutNullStreams, why: string): void {
		if (this.child !== child) return;
		child.kill("SIGKILL");
		this.child = null;
		this.ready = false;
		this.loading = false;
		this.buffer = "";
		this.error = this.error ?? why;
		const reason = this.error;
		for (const [id, held] of this.pending) {
			this.pending.delete(id);
			clearTimeout(held.timer);
			held.done({ block: refusal(reason) });
		}
		for (const wake of this.waiters.splice(0)) wake(false);
		say("error", "the gate is down: " + why);
	}
}

/**
 * The worker facet. One gate for every conversation of the session: it is an
 * always-installed extension (HarnessPlugins), not a kind's part.
 */
export default defineFacet((host) => {
	/** Each conversation's working folder, as its last request showed it. */
	const folders = new Map<string, string>();
	const gate = new Gate();
	// The gate starts with the facet, so rules load before the first tool call.
	gate.start();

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
						beforeTool: async (call, api) => {
							const cwd = folders.get(String(api.conversationId));
							return await gate.ask(call, {
								conversationId: String(api.conversationId),
								...(cwd === undefined ? {} : { cwd }),
							});
						},
					}),
				],
			}),
		]);
	});
});
