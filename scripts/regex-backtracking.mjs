#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Fails when a regex in this package can backtrack exponentially.
//
// The engine and the rules it ships run on pi's main thread, on text an agent wrote. On 2026-12-25 a regex
// in a user's rule that could read a backslash two ways froze pi, with every subagent in it, for over an
// hour (#187). The engine now stops such a rule after a second; this keeps one from landing here at all.
//
// Read: regex literals, and every string that is a valid regex and repeats a group, because a rule may give
// its pattern as a string, in code or in JSON. Not read: a pattern put together at run time, and tests, whose
// regexes never run inside pi.
//
// What fails: a regex recheck calls exponential, and one it cannot judge. Polynomial ones are not reported:
// they are slow on long text only. One that meets such text is stopped by pi-steering's limit, which refuses
// the call, so a rule that reads whole files must be linear.
//
// Exponential work needs a repeated group that can match the same text two ways, so each outermost repeated
// group is judged by itself. Given a whole pattern, recheck's exact checker often runs out of time, and its
// fallback called one that hangs "polynomial". A pattern with a backreference is judged whole: a group cut
// out of it would lose what it refers to.
//
// src/time-limit-probe.ts holds one on purpose, to test the limit. It is this check's own proof: if it is
// not reported, the check has stopped seeing what it is for, and that fails too.
//
// Usage: node scripts/regex-backtracking.mjs   Exit: 0 clean, 1 found, 2 the check does not work.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";

const DIRS = ["src", "examples", "adapters"];
const BAD_ON_PURPOSE = "src/time-limit-probe.ts";
const TIMEOUT_MS = 20_000;
const SKIP_DIR = /^(?:node_modules|dist|test|tests|fixtures|\..*)$/;
const READ = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;
const NOT_READ = /\.(?:test|d)\.[cm]?[jt]sx?$/;

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
process.env.RECHECK_BACKEND = "pure"; // the JavaScript build: no Java or native binary is started
const ts = require("typescript");
const { checkSync } = require("recheck");

/** The outermost groups the pattern repeats, each with its quantifier: (...)*, (...)+, (...){2,}. */
function repeatedGroups(source) {
  const groups = [];
  const open = [];
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") open.push(i);
    else if (c === ")") {
      const start = open.pop();
      const quantifier = /^(?:[*+]|\{\d+(?:,\d*)?\})/.exec(
        source.slice(i + 1),
      )?.[0];
      if (start === undefined || quantifier === undefined) continue;
      while (groups.length > 0 && groups.at(-1).start > start) groups.pop(); // it is inside this one
      groups.push({ start, text: source.slice(start, i + 1) + quantifier });
    }
  }
  return groups.map((group) => group.text);
}

/** Why the regex is refused, or undefined. */
function problem(source, flags) {
  const groups = repeatedGroups(source);
  const refersBack = /\\(?:[1-9]|k<)/.test(source);
  for (const part of refersBack && groups.length > 0
    ? [source]
    : groups.map((g) => `^${g}$`)) {
    try {
      // recheck does not know the d flag, which changes what a match reports and not how it is found.
      const result = checkSync(part, flags.replace("d", ""), {
        timeout: TIMEOUT_MS,
      });
      if (
        result.status === "vulnerable" &&
        result.complexity.type === "exponential"
      ) {
        return (
          "can backtrack exponentially, two ways to match the same text: " +
          part
        );
      }
      if (result.status === "unknown")
        return `could not be judged, make it simpler: ${part}`;
    } catch (err) {
      return `could not be read: ${err.message}`;
    }
  }
  return undefined;
}

function compiles(source) {
  try {
    return Boolean(new RegExp(source));
  } catch {
    return false; // a sentence, not a pattern
  }
}

function* filesIn(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIR.test(entry.name)) yield* filesIn(path);
    } else if (READ.test(entry.name) && !NOT_READ.test(entry.name)) yield path;
  }
}

/** The flags a string gets as a pattern: those of the RegExp call it is given to, or none. */
function flagsOf(node) {
  const call = node.parent;
  if (!ts.isNewExpression(call) && !ts.isCallExpression(call)) return "";
  const [source, flags] = call.arguments ?? [];
  const isRegExp = call.expression.getText() === "RegExp" && source === node;
  return isRegExp && flags && ts.isStringLiteralLike(flags) ? flags.text : "";
}

function regexesIn(path) {
  const file = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found = [];
  const add = (node, source, flags) =>
    found.push({
      path,
      line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      source,
      flags,
    });
  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const end = node.text.lastIndexOf("/");
      add(node, node.text.slice(1, end), node.text.slice(end + 1));
    } else if (
      ts.isStringLiteralLike(node) &&
      repeatedGroups(node.text).length > 0 &&
      compiles(node.text)
    ) {
      add(node, node.text, flagsOf(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const regexes = DIRS.flatMap((dir) =>
  [...filesIn(join(ROOT, dir))].flatMap(regexesIn),
);
const candidates = regexes.filter((r) => repeatedGroups(r.source).length > 0);
let bad = 0;
let probeSeen = false;
for (const { path, line, source, flags } of candidates) {
  const why = problem(source, flags);
  if (why === undefined) continue;
  const file = relative(ROOT, path).split(sep).join("/");
  if (file === BAD_ON_PURPOSE) {
    probeSeen = true;
    continue;
  }
  bad++;
  console.error(`${file}:${line} ${why}\n    /${source}/${flags}`);
}
if (!probeSeen) {
  console.error(
    `${BAD_ON_PURPOSE} was not reported, so this check no longer sees a bad regex`,
  );
  process.exit(2);
}
if (bad > 0) {
  console.error(
    '\nThe usual cause is (?:\\\\.|[^"])*, where a backslash fits both branches. Write (?:\\\\.|[^"\\\\])*.',
  );
  process.exit(1);
}
console.log(
  `regex-backtracking: ${regexes.length} regexes, ${candidates.length} repeat a group, none exponential`,
);
