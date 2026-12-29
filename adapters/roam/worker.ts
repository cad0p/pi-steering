// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The Pi Roam worker facet: the same gate the pi CLI and bb enforce, in every
// conversation.
//
// This facet imports nothing of the engine. Pi Roam bundles a facet with
// esbuild, format cjs, and makes import.meta a build error; the engine reaches
// import.meta through jiti, the .ts rule loader. So the engine runs in a child
// process (gate.mjs, beside this file), one JSON object per line on stdin and
// stdout, started at the first call that has rules to answer to.
//
// A beforeTool hook is handed no working folder, and the folder decides which
// rules apply. The open harness answers it for each call, a conversation that
// moved or a worker that restarted included.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	defineExtension,
	hook,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	HeldThings,
	type Holding,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { steeringPlugin } from "./plugin.ts";

/** The gate process's file, next to plugin.json. */
const GATE = pluginFile("gate.mjs");

/** When a call is looked at again while Pi Roam, just started, can't say yet where its chat works. */
const LATER_MS = 500;

/** How long a call waits for that, before it is refused. */
const START_MS = 30_000;

/** How long a call waits for its verdict: starting the engine, loading rules, running predicates. */
const ANSWER_MS = 120_000;

/**
 * The tools that only read (kind "read" in the engine's DURABLE_TOOLS). No rule
 * judges them, and they stay usable while the rules can't be read.
 */
const READS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"glob",
	"pi__terminals__tools__read",
	"pi__terminals__tools__capture",
	"pi__terminals__tools__list",
]);

/** The pi CLI's folder, found as the CLI finds it. */
function agentDir(): string {
	const named = process.env.PI_CODING_AGENT_DIR;
	if (named === undefined || named === "") return join(homedir(), ".pi", "agent");
	if (named === "~") return homedir();
	return named.startsWith("~/") ? join(homedir(), named.slice(2)) : named;
}

/**
 * Whether there is any rule file for work in this folder. Without one there is
 * nothing to enforce, so no engine is needed and nothing of it can stand in the
 * way of a person who has no rules.
 */
function hasRules(folder: string | undefined): boolean {
	const places = [join(agentDir(), "steering")];
	if (folder !== undefined) places.push(join(folder, ".pi", "steering"));
	return places.some(
		(place) => existsSync(join(place, "index.ts")) || existsSync(place + ".ts"),
	);
}

/**
 * Whether this machine is the one Pi Roam runs on, where the rule files are read.
 * A location names its machine by the id Pi Roam made for it, so its kind says it.
 * One the agents don't hold is none they can run anything on.
 */
function isThisDevice(held: Holding, machine: string): boolean {
	return [...held.things.values()].some((things) =>
		things.some(({ thing, kind }) => thing === machine && kind === ThisDevice.name),
	);
}

/** What the agent reads when the gate itself gives no verdict. */
function refusal(why: string): string {
	return (
		"pi-steering could not check this call against the steering rules, so it " +
		"was refused and nothing ran: " +
		why +
		". The next call tries again. Reading and searching files still works."
	);
}

/** The gate process, started by the first call that needs it and again after it ended. */
class Gate {
	private child: (ChildProcess & { stdin: Writable }) | undefined;
	private last = 0;
	private readonly waiting = new Map<number, (block: string | undefined) => void>();

	/** Why the call may not run; undefined lets it run. */
	ask(
		call: unknown,
		context: { conversationId: string; cwd: string | undefined },
	): Promise<string | undefined> {
		const child = (this.child ??= this.start());
		return new Promise((resolve) => {
			const id = ++this.last;
			const timer = setTimeout(
				() => this.end(child, "no answer came within " + ANSWER_MS / 1000 + " seconds"),
				ANSWER_MS,
			);
			this.waiting.set(id, (block) => {
				clearTimeout(timer);
				this.waiting.delete(id);
				resolve(block);
			});
			child.stdin.write(JSON.stringify({ id, call, context }) + "\n");
		});
	}

	stop(): void {
		if (this.child !== undefined) this.end(this.child, "the plugin was stopped");
	}

	private start() {
		const child = spawn(process.execPath, [GATE, agentDir()], {
			stdio: ["pipe", "pipe", "inherit"],
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			let answer: { id: number; block?: string } | null;
			try {
				answer = JSON.parse(line);
			} catch {
				// A rule's own program can print here; it is no verdict.
				return;
			}
			if (answer !== null) this.waiting.get(answer.id)?.(answer.block);
		});
		// A write to a process that is gone: its end, below, answers the call.
		child.stdin.on("error", () => {});
		child.on("error", (error) => this.end(child, error.message));
		child.on("close", (code, signal) =>
			this.end(child, "its process ended (" + (signal ?? code) + ")"),
		);
		return child;
	}

	/** This process is over: every call it still owed a verdict is refused. */
	private end(child: ChildProcess, why: string): void {
		if (this.child !== child) return;
		this.child = undefined;
		child.kill("SIGKILL");
		for (const answer of [...this.waiting.values()]) answer(refusal(why));
	}
}

/**
 * The worker facet. One gate for every conversation of the session: it is an
 * always-installed extension (HarnessPlugins), not a kind's part.
 */
export default defineFacet((host) => {
	contribute(host, steeringPlugin.id("gate"), (self) => {
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const holding = self.registry(HeldThings);
		// Since when each call waits for Pi Roam to say where its chat works.
		const since = new Map<string, number>();
		const gate = new Gate();
		self.open(
			async () => gate,
			(held) => held.stop(),
		);
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: steeringPlugin.id("gate"),
				hooks: [
					hook(ToolTask, {
						beforeTool: async (call, api, context) => {
							if (READS.has(call.name)) return undefined;
							const open = harness.value;
							const held = holding.value;
							const conversation = conversationKey(api.conversationId);
							const waiting = conversation + " " + call.id;
							// Not "no folder": the call waits, or a folder's rules would be skipped after a restart.
							if (open === undefined || !held || settings.value?.known !== true) {
								const now = api.now();
								const start = since.get(waiting) ?? now;
								if (now - start < START_MS) {
									since.set(waiting, start);
									return { sleep: { until: now + LATER_MS } };
								}
								since.delete(waiting);
								return {
									block: refusal(
										"Pi Roam didn't say within " + START_MS / 1000 + " seconds which folder this chat works in",
									),
								};
							}
							since.delete(waiting);
							const place = await open.location(conversation, context);
							// Only the person's own rules count in a chat that works in no folder, or on another
							// machine: the same path here is another folder.
							const folder = place && isThisDevice(held, place.machine) ? place.folder : undefined;
							if (!hasRules(folder)) return undefined;
							const block = await gate.ask(call, { conversationId: conversation, cwd: folder });
							return block === undefined ? undefined : { block };
						},
					}),
				],
			}),
		]);
	});
});
