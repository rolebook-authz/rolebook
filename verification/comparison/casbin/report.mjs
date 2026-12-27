/* global console, process */
// node|bun report.mjs [--in <dir>] [--json]
// Recomputes every statistic and verdict from the recorded samples. It loads neither engine.
import { reportArguments } from "./lib/arguments.mjs";
import { readJson, ROOT, verifyMethod } from "./lib/pins.mjs";
import { renderMarkdown } from "./lib/render.mjs";
import { methodDigest, readEvidence } from "./lib/results.mjs";
import { judgeRuntime } from "./lib/stats.mjs";

const { directory, json } = reportArguments(process.argv.slice(2));
// A changed plan or judging module stops the report before it reads any evidence.
const pins = verifyMethod();
const plan = readJson(`${ROOT}plan.json`);
const method = methodDigest();
const reports = readEvidence(directory, { plan, pins, method }).map((each) => ({
	...each,
	...judgeRuntime(each.problems.length === 0 ? each.sessions : {}, each.matrix, plan),
}));
const report = { method, reports };
console.log(json ? JSON.stringify(report, null, "\t") : renderMarkdown(report).trimEnd());
if (reports.some(({ problems }) => problems.length > 0)) process.exitCode = 1;
