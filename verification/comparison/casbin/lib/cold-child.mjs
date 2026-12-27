/* global console, process */
// One cold process. cold.mjs starts it after the pins and the parity run have passed. The fixtures are read
// before the clock starts, and neither engine is loaded by then.
import { readJson, ROOT } from "./pins.mjs";
import { coldStart } from "./sample.mjs";
import { planColdStarts } from "./workloads.mjs";

const [variant, id] = process.argv.slice(2);
const start = planColdStarts(readJson(`${ROOT}plan.json`)).find((each) => each.id === id);
console.log(
	JSON.stringify(await coldStart({ variant, ...start, now: () => process.hrtime.bigint() })),
);
