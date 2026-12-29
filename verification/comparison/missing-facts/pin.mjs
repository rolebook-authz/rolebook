/* global console */
// Rewrites the digests of the frozen files after a reviewed change. Never run it to make a check pass.
// The versions, integrity values and package file digests are changed by hand. Record a new run afterwards.
import { writeFileSync } from "node:fs";
import { frozenFiles, readJson, ROOT } from "./lib/pins.mjs";

const pins = readJson(`${ROOT}pins.json`);
pins.files = frozenFiles();
writeFileSync(`${ROOT}pins.json`, `${JSON.stringify(pins, null, "\t")}\n`);
console.log("pins.json rewritten");
