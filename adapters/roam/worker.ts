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
import { type Context, contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	defineExtension,
	hook,
	type ToolExecutionResult,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	HeldThings,
	type Holding,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { type Memory, recall, remember, type Remembered } from "./memory.ts";
import { steeringPlugin } from "./plugin.ts";

/** The gate process's file, next to plugin.json. */
const GATE = pluginFile("gate.mjs");

/** When a call is looked at again while Pi Roam, just started, can't say yet where its chat works. */
const LATER_MS = 500;

/** How long a call waits for that, before it is refused. */
const START_MS = 30_000;

/** How long a call waits for its verdict: starting the engine, loading rules, running predicates. */
const ANSWER_MS = 120_000;

/** How long a call that ran waits for the rules that remember its result: loading rules takes a second or two. */
const RESULT_MS = 10_000;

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

/**
 * The folder whose own rules count. Only the person's own do in a chat that works in no folder, or
 * on another machine: the same path here is another folder.
 */
function folderOf(
	place: { machine: string; folder: string } | undefined,
	held: Holding,
): string | undefined {
	return place && isThisDevice(held, place.machine) ? place.folder : undefined;
}

/** A result without its images: rules read text, and an image is megabytes. */
function textOnly(result: ToolExecutionResult) {
	const { output, details, isError, diagnostics } = result;
	return {
		output: output?.filter(({ type }) => type === "text"),
		details,
		isError,
		diagnostics,
	};
}

/** The gate's answer, or why there is none when it takes longer. */
function within(ms: number, answer: Promise<Answer>): Promise<Answer> {
	return new Promise((resolve) => {
		const timer = setTimeout(
			() => resolve({ lost: "the rules took longer than " + ms / 1000 + " seconds" }),
			ms,
		);
		void answer.then((said) => {
			clearTimeout(timer);
			resolve(said);
		});
	});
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

/** What the gate says of one call: why it may not run, what the rules want remembered, and why it said nothing. */
type Answer = { block?: string; added?: readonly Remembered[]; lost?: string };

/** The gate process, started by the first call that needs it and again after it ended. */
class Gate {
	private child: (ChildProcess & { stdin: Writable }) | undefined;
	private last = 0;
	private readonly waiting = new Map<number, (answer: Answer) => void>();

	/** Judges a call, or, given its result, has the rules look at what came back. */
	ask(
		call: unknown,
		context: { conversationId: string; cwd: string | undefined } & Memory,
		result?: unknown,
	): Promise<Answer> {
		const child = (this.child ??= this.start());
		return new Promise((resolve) => {
			const id = ++this.last;
			const timer = setTimeout(
				() => this.end(child, "no answer came within " + ANSWER_MS / 1000 + " seconds"),
				ANSWER_MS,
			);
			this.waiting.set(id, (answer) => {
				clearTimeout(timer);
				this.waiting.delete(id);
				resolve(answer);
			});
			child.stdin.write(JSON.stringify({ id, call, context, result }) + "\n");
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
			let answer: ({ id: number } & Answer) | null;
			try {
				answer = JSON.parse(line);
			} catch {
				// A rule's own program can print here; it is no verdict.
				return;
			}
			if (answer !== null) this.waiting.get(answer.id)?.(answer);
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
		for (const answer of [...this.waiting.values()]) answer({ block: refusal(why), lost: why });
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
		/** Where the chat works, once Pi Roam can say it: right after a start its settings aren't there yet. */
		const placeOf = async (conversation: ReturnType<typeof conversationKey>, context: Context) => {
			for (const end = Date.now() + RESULT_MS; ; ) {
				const open = harness.value;
				const held = holding.value;
				if (open !== undefined && held && settings.value?.known === true) {
					const place = await open.location(conversation, context);
					return { open, folder: folderOf(place, held), elsewhere: place !== undefined && !isThisDevice(held, place.machine) };
				}
				if (Date.now() > end) throw new Error("Pi Roam didn't say which folder the chat works in");
				await new Promise((resolve) => setTimeout(resolve, LATER_MS));
			}
		};
		/** The chats on another machine the log has named. */
		const named = new Set<string>();
		const unkept = (kinds: readonly string[]) => {
			if (kinds.length > 0)
				console.error("[pi-steering] too large to be remembered: " + kinds.join(", "));
		};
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
							const folder = folderOf(await open.location(conversation, context), held);
							if (!hasRules(folder)) return undefined;
							const memory = await recall(api, context);
							const { block, added = [] } = await gate.ask(call, {
								conversationId: conversation,
								cwd: folder,
								...memory,
							});
							unkept(await remember(open.durable, api, added, context));
							return block === undefined ? undefined : { block };
						},
						// The rules only look at a result, so nothing that goes wrong here may cost the agent it.
						afterTool: async (call, result, api, context) => {
							const conversation = conversationKey(api.conversationId);
							try {
								const { open, folder, elsewhere } = await placeOf(conversation, context);
								if (!hasRules(folder)) return undefined;
								if (elsewhere) {
									// The rules read files here, and the same path there is another file.
									if (!named.has(conversation))
										console.error(
											"[pi-steering] chat " + conversation + " works on another machine: no rule looks at what its calls gave back",
										);
									named.add(conversation);
									return undefined;
								}
								const memory = await recall(api, context);
								const { lost, added = [] } = await within(
									RESULT_MS,
									gate.ask(call, { conversationId: conversation, cwd: folder, ...memory }, textOnly(result)),
								);
								if (lost !== undefined) throw new Error(lost);
								unkept(await remember(open.durable, api, added, context));
							} catch (error) {
								console.error("[pi-steering] a result could not be remembered:", error);
							}
							return undefined;
						},
					}),
				],
			}),
		]);
	});
});
