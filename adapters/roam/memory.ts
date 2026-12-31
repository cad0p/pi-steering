// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// What the rules remember of one conversation: the entries the pi CLI writes in
// its session file. An agent is a conversation of its own, so it has its own
// memory, and a restart or a rewind loses none of it, all as in the CLI.
import type { Context } from "@earendil-works/pi-roam/v1";
import {
	defineDoc,
	type Harness,
	type HookApi,
	LiveDoc,
} from "@earendil-works/pi-roam/v1/worker";
import { steeringPlugin } from "./plugin.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One entry, as the CLI's session file has it. */
export type Remembered = {
	type: "custom";
	customType: string;
	data?: Json;
	timestamp: string;
};

/** What one call's rules are handed: the memory, and which run of the agent this is. */
export type Memory = { entries: readonly Remembered[]; agentLoop: number };

/** The newest entries are kept, up to this many and this much text. */
const MAX_ENTRIES = 500;
const MAX_CHARS = 256 * 1024;

const MemoryDoc = defineDoc<{ entries: Remembered[] }>({
	kind: steeringPlugin.id("memory"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ entries: [] }),
	checkpointWhen: () => true,
});

export async function recall(api: HookApi, context: Context): Promise<Memory> {
	const [kept, live] = await Promise.all([
		api.snapshot(MemoryDoc, api.conversationId, context),
		api.snapshot(LiveDoc, api.conversationId, context),
	]);
	return {
		entries: kept?.entries ?? [],
		agentLoop: Number(live?.run?.first ?? 0),
	};
}

/** Adds what a call's rules want remembered, on disk before the call goes on. */
export async function remember(
	harness: Harness,
	{ conversationId }: HookApi,
	added: readonly Remembered[],
	context: Context,
): Promise<void> {
	if (added.length === 0) return;
	await harness.commit(async (tx) => {
		const memory = await tx.doc(MemoryDoc, conversationId);
		memory.entries = newest([...memory.entries, ...added]);
	}, context);
}

function newest(entries: readonly Remembered[]): Remembered[] {
	let from = entries.length;
	let chars = 0;
	while (from > 0 && entries.length - from < MAX_ENTRIES) {
		chars += JSON.stringify(entries[from - 1]).length;
		if (chars > MAX_CHARS) break;
		from--;
	}
	return entries.slice(from);
}
