/* global console, process */
// Rewrites results/summary.md from the recorded runs. Works offline and loads no library.
import { writeFileSync } from "node:fs";
import { loadRuns, RESULTS, runProblems } from "./lib/evidence.mjs";
import { fixtureJson, ROOT, sha256, verifyMethod } from "./lib/pins.mjs";
import { renderSummary } from "./lib/render.mjs";

verifyMethod();
const runs = loadRuns();
const cases = fixtureJson("cases.json");
const problems = runProblems(runs, cases, sha256(`${ROOT}pins.json`));
for (const problem of problems) console.error(`FAIL ${problem}`);
if (problems.length > 0) process.exitCode = 1;
else {
	writeFileSync(`${RESULTS}summary.md`, renderSummary(runs, cases));
	console.log(`summary.md written from ${runs.length} run(s)`);
}
