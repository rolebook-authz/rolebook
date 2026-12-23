/* global console, process */
// One cold process: load one engine, compile, set up its schema and answer one request.
import { performance } from "node:perf_hooks";
import { COLD_LOADERS, coldStart } from "./lib/cold.mjs";
import { fixtureText } from "./lib/pins.mjs";
import { record } from "./lib/records.mjs";

const [variant, policy] = process.argv.slice(2);
const cases = JSON.parse(fixtureText("cases.json"));
const { outcome, phases } = await coldStart({
	load: COLD_LOADERS[variant],
	policy,
	request: record(cases, cases.mixes[policy].fresh[0], "invoice-cold"),
	now: () => performance.now(),
});
const rssMiB = process.memoryUsage().rss / 2 ** 20;
if (outcome !== "ALLOWED") throw new Error(`Cold ${variant} answered ${outcome}`);
console.log(JSON.stringify({ ...phases, rssMiB }));
