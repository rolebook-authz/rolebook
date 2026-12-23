/* global console, process */
// One cold process: load one engine, compile, set up its schema and answer one request.
import { performance } from "node:perf_hooks";
import { fixtureText } from "./lib/pins.mjs";
import { record } from "./lib/records.mjs";

const [variant, policy] = process.argv.slice(2);
const cases = JSON.parse(fixtureText("cases.json"));
const request = record(cases, cases.mixes[policy].fresh[0], "invoice-cold");
const marks = [performance.now()];
const mark = () => marks.push(performance.now());

let engine;
let schemaMs = null;
if (variant.startsWith("rolebook")) {
	const { rolebookAuthorizer, rolebookEngine } = await import("./lib/rolebook.mjs");
	mark();
	rolebookAuthorizer(policy);
	mark();
	engine = () => rolebookEngine(false)(policy);
} else {
	const { cedarEngine, prepareCedar, prepareCedarSchema } = await import("./lib/cedar.mjs");
	mark();
	prepareCedar(policy);
	mark();
	const start = performance.now();
	prepareCedarSchema();
	schemaMs = performance.now() - start;
	engine = () => cedarEngine(true)(policy);
}
// The factory repeats the setup, so the first request is timed after it, apart from the phases.
const ready = engine();
const start = performance.now();
const outcome = ready.outcome(ready.fresh(request));
const firstRequestMs = performance.now() - start;
if (outcome !== "ALLOWED") throw new Error(`Cold ${variant} answered ${outcome}`);
const loadMs = marks[1] - marks[0];
const compileMs = marks[2] - marks[1];
console.log(
	JSON.stringify({
		loadMs,
		compileMs,
		schemaMs,
		firstRequestMs,
		startupMs: loadMs + compileMs + (schemaMs ?? 0) + firstRequestMs,
		rssMiB: process.memoryUsage().rss / 2 ** 20,
	}),
);
