// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Puts the Pi Roam plugin in the npm package: dist/roam, listed in the root
// package.json's chord.plugins. Its manifest carries package.json's version
// (npm runs this before it packs; the publish job writes the release's version
// in package.json first). The files are source: Pi Roam builds the facet.
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const from = "adapters/roam";
const to = "dist/roam";
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync(`${from}/plugin.json`, "utf8"));
writeFileSync(
  `${to}/plugin.json`,
  `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
);
console.log(`built ${to}`);
