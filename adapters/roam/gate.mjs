// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The Pi Roam plugin's gate process: the durable adapter in a process of its
// own (worker.ts says why). It reads one call per line on stdin and answers it
// with one line on stdout: { id } lets the call run, { id, block } refuses it.
// A line with a result is a call that ran: the rules that remember look at it.
// The chat's memory comes with every line, and what they add to it goes back as
// "added", for the worker to keep.
//
//   node gate.mjs <the pi CLI's folder>
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const agentDir = process.argv[2];

// Rules are other people's code and some print as they load: stdout is kept for
// the answers, everything else goes to stderr, the server's log.
const answer = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

function real(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Whether both paths name one place, by the pi CLI's rule (its utils/paths.ts): Windows ignores case. */
function samePath(one, other) {
	const [a, b] = [resolve(one), resolve(other)];
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The folder and every folder above it. */
function upFrom(folder) {
	const up = dirname(folder);
	return up === folder ? [folder] : [folder, ...upFrom(up)];
}

/** A JSON object the CLI keeps in its folder; {} when there is none. */
function kept(name) {
	const path = join(agentDir, name);
	if (!existsSync(path)) return {};
	try {
		const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
		if (typeof value !== "object" || value === null || Array.isArray(value))
			throw new Error("it isn't a JSON object");
		return value;
	} catch (error) {
		throw new Error(path + " can't be read: " + error.message);
	}
}

/** The answers saved with /trust, by folder. One bad value spoils the file, as in the CLI. */
function savedTrust() {
	const saved = kept("trust.json");
	for (const [folder, value] of Object.entries(saved)) {
		if (value !== null && typeof value !== "boolean")
			throw new Error(
				join(agentDir, "trust.json") + " can't be read: the value for " + folder + " must be true, false or null",
			);
	}
	return saved;
}

/** What makes the pi CLI ask before it trusts a folder (its trust-manager.ts). */
const ASKED_FOR = [
	"settings.json",
	"mcp.json",
	"extensions",
	"skills",
	"prompts",
	"themes",
	"SYSTEM.md",
	"APPEND_SYSTEM.md",
];

/**
 * Whether the folder's own rules count: the pi CLI's answer where it can't ask
 * (docs/security.md, "Project trust without an interactive prompt"). The
 * decision saved with /trust for the folder or the nearest one above it; else
 * yes for a folder the CLI would not ask about, and defaultProjectTrust for one
 * it would.
 */
function isTrusted({ cwd }) {
	// A chat that works in no folder has no folder's rules.
	if (cwd === undefined) return false;
	const folders = upFrom(real(cwd));
	const saved = Object.entries(savedTrust()).filter(([, trusted]) => trusted !== null);
	for (const folder of folders) {
		const found = saved.find(([path]) => samePath(path, folder));
		if (found !== undefined) return found[1];
	}
	// By its path, not where a link leads: a folder's link to these skills is still the folder's own.
	const own = join(real(homedir()), ".agents", "skills");
	const asks =
		ASKED_FOR.some((name) => existsSync(join(folders[0], ".pi", name))) ||
		folders.some((folder) => {
			const skills = join(folder, ".agents", "skills");
			return !samePath(skills, own) && existsSync(skills);
		});
	return !asks || kept("settings.json").defaultProjectTrust === "always";
}

let engine;
let missing;
try {
	// dist/roam/gate.mjs in the npm package, beside dist/durable.js.
	engine = await import(new URL("../durable.js", import.meta.url).href);
} catch (error) {
	missing =
		"pi-steering's engine did not start, so this call was refused and nothing " +
		"ran. Installing the plugin again may help. The reason: " +
		error.message;
	console.error("[pi-steering] " + missing);
}

let adapter;

async function judge(call, context, result) {
	if (engine === undefined) return missing;
	const current = (adapter ??= engine.createDurableSteering({
		// For a chat that works in no folder; every other call brings its own.
		cwd: homedir(),
		agentDir,
		isTrusted,
		projectLayer: "trust",
		target: "laptop",
		notify: (_level, message) => console.error(message),
	}));
	const verdict =
		result === undefined
			? await current.beforeTool(call, context)
			: await current.afterTool(call, result, context);
	// An adapter keeps a failed load. A new one reads the rules again, so the
	// call after the person fixed them runs.
	if ((await current.loadError(context)) !== null && adapter === current)
		adapter = undefined;
	return verdict?.block;
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	const { id, call, context, result } = JSON.parse(line);
	const added = [];
	const entries = {
		list: () => [...context.entries, ...added],
		append: (customType, data) =>
			added.push({ type: "custom", customType, data, timestamp: new Date().toISOString() }),
	};
	let block;
	try {
		block = await judge(call, { ...context, entries }, result);
	} catch (error) {
		block = engine.durableFailureReason(error.message);
	}
	answer(JSON.stringify({ id, block, added }) + "\n");
});
