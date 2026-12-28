/* global console, process */
// Asks every library again and compares with the latest recorded run. Writes nothing.
import { answerProblems, compare, loadRuns } from "./lib/evidence.mjs";
import { observe } from "./lib/observe.mjs";
import { fixtureJson } from "./lib/pins.mjs";

const recorded = loadRuns().at(-1);
if (!recorded) throw new Error("no run is recorded");
const observed = await observe();
const { checks, failures } = compare(recorded, observed);
failures.push(...answerProblems(observed.answers, fixtureJson("cases.json")));
for (const failure of failures) console.error(`FAIL ${failure}`);
const runtime = process.versions.bun
	? `bun ${process.versions.bun}`
	: `node ${process.versions.node}`;
console.log(
	`${runtime}: ${checks} checks against run ${recorded.number}, ${failures.length} failures`,
);
if (failures.length > 0) process.exitCode = 1;
