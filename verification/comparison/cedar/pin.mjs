/* global console */
// Rewrites pins.json after a reviewed change to a frozen input. Never run it to make a check pass.
import { readdirSync, writeFileSync } from "node:fs";
import { readJson, ROOT, sha256 } from "./lib/pins.mjs";

const pins = readJson(`${ROOT}pins.json`);
pins.fixtures = Object.fromEntries(
	readdirSync(`${ROOT}fixtures`)
		.sort()
		.map((name) => [name, sha256(`${ROOT}fixtures/${name}`)]),
);
pins.plan = sha256(`${ROOT}plan.json`);
writeFileSync(`${ROOT}pins.json`, `${JSON.stringify(pins, null, "\t")}\n`);
console.log("pins.json rewritten");
