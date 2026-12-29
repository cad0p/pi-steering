#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// The Pi Roam plugin's GATE PROCESS: the durable adapter in a process of its own.
//
// WHY A PROCESS AND NOT AN IMPORT. Pi Roam bundles a facet with esbuild,
// format cjs, and refuses import.meta at build time: the engine reaches
// import.meta through jiti (createJiti(import.meta.url), for the .ts rule
// files), so a facet that imported the engine never built, and Pi Roam keeps
// serving without a facet it could not build. So the facet imports only Pi
// Roam's own entry points, and this file loads @cad0p/pi-steering's durable
// adapter (dist/durable.js beside the plugin folder in the npm package) and
// answers one JSON object per line on stdin and stdout.
//
// One line of JSON goes out on stdout and nothing else: rules are other
// people's code and some print as they load, so stdout is reserved for the
// protocol and everything else leaves on stderr (where the Roam server's log
// reads it).
import { createInterface } from "node:readline";

/** The protocol's writer: kept aside so a rule's console.log cannot corrupt it. */
const toFacet = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

function tell(message, done) {
	toFacet(JSON.stringify(message) + "\n", done);
}

/** One line on stderr, where the server's log reads it. */
function say(_level, message) {
	process.stderr.write("[pi-steering] " + message + "\n");
}

/** The read-only names used only when the engine itself cannot be imported. */
const READ_ONLY_FALLBACK = [
	"read",
	"grep",
	"find",
	"ls",
	"glob",
	"pi__terminals__tools__read",
	"pi__terminals__tools__capture",
	"pi__terminals__tools__list",
];

let adapter = null;
let failureText = null;
let startError = null;
let readOnly = READ_ONLY_FALLBACK;

try {
	// In the npm package the plugin folder is dist/roam beside dist/durable.js;
	// from a source checkout's adapters/roam the build is dist/durable.js.
	let engine;
	try {
		engine = await import(new URL("../durable.js", import.meta.url).href);
	} catch {
		engine = await import(new URL("../../dist/durable.js", import.meta.url).href);
	}
	if (typeof engine.createDurableSteering !== "function") {
		throw new Error(
			"the engine build does not export createDurableSteering; it is not a pi-steering build",
		);
	}
	if (typeof engine.durableFailureReason === "function") {
		failureText = engine.durableFailureReason;
	}
	const agentDir = process.env.PC_STEERING_AGENT_DIR || undefined;
	const projectLayer =
		process.env.PC_STEERING_PROJECT_LAYER === "off"
			? "off"
			: process.env.PC_STEERING_PROJECT_LAYER === "add-only"
				? "add-only"
				: "trust";
	adapter = engine.createDurableSteering({
		// The folder always arrives in the call context, recorded by the facet's
		// section from the run's request. A call whose folder has not been seen
		// yet is refused, never steered in some guessed folder.
		cwd: () => {
			throw new Error(
				"this conversation's working folder has not been seen yet " +
					"(no request has rendered it), and the folder is what decides " +
					"which steering rules apply",
			);
		},
		...(agentDir === undefined ? {} : { agentDir }),
		projectLayer,
		target: process.env.PC_STEERING_TARGET === "slice" ? "slice" : "laptop",
		notify: (level, message) => say(level, message),
	});
	readOnly = Object.keys(engine.DURABLE_TOOLS).filter(
		(name) => engine.DURABLE_TOOLS[name].kind === "read",
	);
} catch (error) {
	adapter = null;
	startError = error instanceof Error ? error.message : String(error);
	readOnly = READ_ONLY_FALLBACK;
	say("error", "not started: " + startError);
}

say(
	"info",
	adapter === null
		? "started WITHOUT an engine"
		: "started, read-only tools: " + readOnly.join(" "),
);
tell(
	{ ready: adapter !== null, read: readOnly, error: startError },
	adapter === null ? () => process.exit(1) : undefined,
);

/** The refusal sentence when the engine's own is not available. */
function refusal(why) {
	return (
		"pi-steering could not check this call's steering rules, so the call was " +
		"REFUSED rather than run unguarded: nothing ran. The reason is below; " +
		"fix it and the next call is steered again.\n\n" +
		why +
		"\n\nUntil then every tool that could change something stays refused; " +
		"the read-only tools stay usable so this can be diagnosed."
	);
}

async function take(line) {
	if (line.trim() === "") return;
	let request;
	try {
		request = JSON.parse(line);
	} catch (error) {
		say(
			"error",
			"unreadable request: " +
				(error instanceof Error ? error.message : String(error)),
		);
		return;
	}
	const context = request.context ?? {};
	let answer;
	let lost = null;
	if (adapter === null) {
		answer = { verdict: { block: refusal(startError ?? "the engine did not load") } };
	} else {
		try {
			const verdict = await adapter.beforeTool(request.call, context);
			answer = {
				verdict:
					typeof verdict?.block === "string"
						? { block: verdict.block }
						: null,
			};
			if (typeof context.cwd === "string" && context.cwd !== "") {
				lost = await adapter.loadError(context);
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			answer = {
				verdict: {
					block: failureText === null ? refusal(reason) : failureText(reason),
				},
			};
		}
	}
	// The engine keeps a failed load for as long as it lives, so this process
	// ends with the refusal and the facet starts a fresh one, which reads the
	// rules again once they are fixed.
	if (lost !== null) {
		say("error", "the rules did not load for " + context.cwd + ", ending: " + lost);
	}
	tell(
		{ id: request.id, ...answer },
		lost === null ? undefined : () => process.exit(1),
	);
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on(
	"line",
	(line) => void take(line),
);
