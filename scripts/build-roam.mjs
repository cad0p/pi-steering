// SPDX-License-Identifier: MIT
// Part of pi-steering.
//
// Puts the Pi Roam plugin in the npm package: dist/roam, listed in the root
// package.json's chord.plugins. Its manifest carries package.json's version
// (npm runs this before it packs; the publish job writes the release's version
// in package.json first). The files are source: Pi Roam builds the facet.
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const folder = "dist/roam";
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
for (const file of ["gate.mjs", "plugin.ts", "worker.ts", "README.md"]) {
	copyFileSync("adapters/roam/" + file, folder + "/" + file);
}
const manifest = JSON.parse(readFileSync("adapters/roam/plugin.json", "utf8"));
writeFileSync(
	folder + "/plugin.json",
	JSON.stringify({ ...manifest, version }, null, 2) + "\n",
);
console.log("built " + folder);
