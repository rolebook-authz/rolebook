import { existsSync, writeFileSync } from "node:fs";
import { readText, ROOT } from "./pins.mjs";

const path = (session, runtime) => `${ROOT}results/${session}-${runtime}.jsonl`;

/** Plain text so raw samples stay reviewable: one line for the session, then one per lane. */
export function writeResult(runtime, { lanes, ...session }) {
	const lines = [
		session,
		...Object.entries(lanes).map(([lane, samples]) => ({ lane, ...samples })),
	];
	const file = path(session.session, runtime);
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return file.slice(ROOT.length);
}

export function readResult(session, runtime) {
	const file = path(session, runtime);
	if (!existsSync(file)) return undefined;
	const [head, ...lanes] = readText(file)
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	return {
		...head,
		lanes: Object.fromEntries(lanes.map(({ lane, ...samples }) => [lane, samples])),
	};
}
