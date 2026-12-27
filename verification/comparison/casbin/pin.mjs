/* global console */
// Rewrites the digests of the frozen inputs after a reviewed change. Never run it to make a check pass.
// The Casbin versions, integrity values and installed file digests are changed by hand.
import { writeFileSync } from "node:fs";
import { pinnedFiles, readJson, ROOT, sha256 } from "./lib/pins.mjs";
import { buildWorld, worldDigest } from "./lib/scaling.mjs";

const pins = readJson(`${ROOT}pins.json`);
const manifest = readJson(`${ROOT}fixtures/scaling.json`);
pins.files = Object.fromEntries(pinnedFiles().map((name) => [name, sha256(`${ROOT}${name}`)]));
pins.scaling = Object.fromEntries(
	manifest.worlds.map((spec) => [spec.id, worldDigest(buildWorld(manifest, spec))]),
);
writeFileSync(`${ROOT}pins.json`, `${JSON.stringify(pins, null, "\t")}\n`);
console.log("pins.json rewritten");
