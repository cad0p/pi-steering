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

/** So many entries and so much text are kept; what one kind of entry fills makes room first. */
const MAX_ENTRIES = 500;
const MAX_CHARS = 256 * 1024;
/** A larger entry isn't kept. */
const MAX_ENTRY = 32 * 1024;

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

/**
 * Adds what a call's rules want remembered, on disk before the call goes on.
 * Returns the kinds of the entries that were too large to keep.
 */
export async function remember(
	harness: Harness,
	{ conversationId }: HookApi,
	added: readonly Remembered[],
	context: Context,
): Promise<string[]> {
	const small = added.filter((entry) => sizeOf(entry) <= MAX_ENTRY);
	if (small.length > 0)
		await harness.commit(async (tx) => {
			const memory = await tx.doc(MemoryDoc, conversationId);
			memory.entries = bounded([...memory.entries, ...small]);
		}, context);
	return added.filter((entry) => !small.includes(entry)).map(({ customType }) => customType);
}

const sizeOf = (entry: Remembered) => JSON.stringify(entry).length;

/** Without the oldest entries of the kind that takes the most room, for as long as there are too many. */
function bounded(entries: Remembered[]): Remembered[] {
	const kept = [...entries];
	let chars = kept.reduce((sum, entry) => sum + sizeOf(entry), 0);
	while (kept.length > MAX_ENTRIES || chars > MAX_CHARS) {
		const room = new Map<string, number>();
		for (const entry of kept) {
			const size = kept.length > MAX_ENTRIES ? 1 : sizeOf(entry);
			room.set(entry.customType, (room.get(entry.customType) ?? 0) + size);
		}
		const [[most]] = [...room].sort(([, a], [, b]) => b - a);
		const [gone] = kept.splice(kept.findIndex(({ customType }) => customType === most), 1);
		chars -= sizeOf(gone);
	}
	return kept;
}
