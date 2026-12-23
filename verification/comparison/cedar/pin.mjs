/* global console */
// Rewrites pins.json after a reviewed change to a frozen input or to the judging code. Never run it to make a check pass.
import { readdirSync, writeFileSync } from "node:fs";
import { readJson, ROOT, sha256 } from "./lib/pins.mjs";

const pins = readJson(`${ROOT}pins.json`);
pins.fixtures = Object.fromEntries(
	readdirSync(`${ROOT}fixtures`)
		.sort()
		.map((name) => [name, sha256(`${ROOT}fixtures/${name}`)]),
);
pins.plan = sha256(`${ROOT}plan.json`);
pins.originals = sha256(`${ROOT}results/originals.json`);
for (const name of Object.keys(pins.method)) pins.method[name] = sha256(`${ROOT}${name}`);
writeFileSync(`${ROOT}pins.json`, `${JSON.stringify(pins, null, "\t")}\n`);
console.log("pins.json rewritten");
