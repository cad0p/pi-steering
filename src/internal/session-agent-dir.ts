// SPDX-License-Identifier: MIT
// Part of pi-steering.

/**
 * Which copy of the global rules an already open pi process reads.
 *
 * pi loads the rules again for every subagent and on `/reload`, but the
 * engine itself stays in memory from the first load. After a
 * `pi-steering update` that mix is new rules on an old engine, which may
 * not load at all. So a process keeps reading the folder it started with:
 * the update leaves the old tree in place and names it in a marker file
 * inside the new one, and the folder's inode says which is which.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Written into the new `steering/` folder by `pi-steering update`. */
export const UPDATE_MARKER = ".pi-steering-update.json";

/** On globalThis: pi evaluates this module once per session, not per process. */
const FIRST_LOADS = Symbol.for("@cad0p/pi-steering/first-loads");

function folderId(agentDir: string): string | undefined {
  try {
    const { dev, ino } = statSync(join(agentDir, "steering"), { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

/**
 * `agentDir`, or the kept older tree when an update replaced the rules
 * after this process first loaded them. A tree that is gone (several
 * updates later) falls back to the live folder.
 */
export function sessionAgentDir(agentDir: string): string {
  const store = globalThis as { [FIRST_LOADS]?: Map<string, string> };
  store[FIRST_LOADS] ??= new Map();
  const loads = store[FIRST_LOADS];
  const now = folderId(agentDir);
  const first = loads.get(agentDir);
  if (first === undefined) {
    if (now !== undefined) loads.set(agentDir, now);
    return agentDir;
  }
  if (first === now) return agentDir;
  try {
    const { previous } = JSON.parse(
      readFileSync(join(agentDir, "steering", UPDATE_MARKER), "utf8"),
    ) as { previous?: unknown };
    for (const tree of Array.isArray(previous) ? previous : []) {
      if (typeof tree === "string" && folderId(tree) === first) return tree;
    }
  } catch {
    // No marker: the folder was replaced by hand, so read what is there.
  }
  return agentDir;
}
