/* global console, process */
// node originals.mjs [directory with the original .json.gz files]
// Rebuilds the JSON each plain-text result was converted from and compares it with the recorded
// digest. With a directory, it also checks the original files themselves.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { readJson, readText } from "./lib/pins.mjs";
import { originalPayload, parseResult, RESULTS } from "./lib/results.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const directory = process.argv[2];
const { files } = readJson(`${RESULTS}originals.json`);
for (const [name, { gzipSha256, payloadSha256 }] of Object.entries(files)) {
	const checks = [
		[
			"rebuilt JSON",
			digest(originalPayload(parseResult(readText(`${RESULTS}${name}.jsonl`)))),
			payloadSha256,
		],
	];
	if (directory) {
		const original = readFileSync(`${directory}/${name}.json.gz`);
		checks.push(["gzip file", digest(original), gzipSha256]);
		checks.push(["gzip content", digest(gunzipSync(original)), payloadSha256]);
	}
	for (const [label, actual, expected] of checks) {
		if (actual !== expected) process.exitCode = 1;
		console.log(`${actual === expected ? "ok" : "FAIL"} ${name} ${label}`);
	}
}
