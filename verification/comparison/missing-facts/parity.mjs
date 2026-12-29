/* global console, process */
// Asks every library again and compares with the latest recorded run. Writes nothing.
import { answerProblems, compare, loadRuns, runProblems } from "./lib/evidence.mjs";
import { observe } from "./lib/observe.mjs";
import { fixtureJson, ROOT, sha256 } from "./lib/pins.mjs";

const cases = fixtureJson("cases.json");
const runs = loadRuns();
// An incomplete run, or one of other pins, is nothing to compare with.
const problems = runProblems(runs, cases, sha256(`${ROOT}pins.json`));
if (problems.length > 0) throw new Error(`The recorded runs are invalid:\n${problems.join("\n")}`);
const recorded = runs.at(-1);
const observed = await observe();
const { checks, failures } = compare(recorded, observed);
failures.push(...answerProblems(observed.answers, cases));
for (const failure of failures) console.error(`FAIL ${failure}`);
const runtime = process.versions.bun
	? `bun ${process.versions.bun}`
	: `node ${process.versions.node}`;
console.log(
	`${runtime}: ${checks} checks against run ${recorded.number}, ${failures.length} failures`,
);
if (failures.length > 0) process.exitCode = 1;
