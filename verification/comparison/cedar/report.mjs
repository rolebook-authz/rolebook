/* global console */
// Recomputes every table and verdict from the stored raw samples. Every experiment is judged alone and
// gets its own summary.md: results/ itself, and each replication in a directory below it.
import { writeFileSync } from "node:fs";
import { fixtureJson, readJson, ROOT } from "./lib/pins.mjs";
import { experimentDirectory, readExperiments, RUNTIMES } from "./lib/results.mjs";
import {
	describeSession,
	engineOf,
	INCONCLUSIVE,
	judgeRuntime,
	LEAD,
	noise,
	percent,
	summary,
} from "./lib/stats.mjs";

const plan = readJson(`${ROOT}plan.json`);
const inputs = {
	plan,
	cases: fixtureJson("cases.json"),
	cedar: readJson(`${ROOT}pins.json`).cedarWasm.version,
};
const names = [...plan.sessions, plan.confirmation];
const micro = (value) => (value < 10 ? value.toFixed(2) : value.toFixed(1));
const heading = [
	"# Recorded results",
	"",
	"Written by `node report.mjs` from the raw samples in this directory. Do not edit by hand.",
	"Times are microseconds unless a column says otherwise. Noise compares an arm with itself.",
	"The [verdicts](#verdicts) are at the end. Tables of a rejected session are kept as a record and",
	"support no comparison between the engines.",
];
let lines;
const table = (header, rows) =>
	lines.push(
		"",
		`| ${header.join(" | ")} |`,
		`| ${header.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.join(" | ")} |`),
	);

const controlNoise = ({ control }, group, p) => noise(control[0][group][p], control[1][group][p]);

function lanesTable(result) {
	const rows = [];
	for (const [lane, samples] of Object.entries(result.lanes))
		for (const variant of Object.keys(samples.arms).sort()) {
			const engine = engineOf(samples, variant);
			const cell = (group, p) =>
				`${micro(engine.main[group][p] / 1_000)} (${percent(controlNoise(engine, group, p))})`;
			rows.push([
				lane,
				variant,
				cell("run", "p50"),
				cell("run", "p95"),
				cell("request", "p50"),
				cell("request", "p95"),
			]);
		}
	table(
		[
			"Lane",
			"Variant",
			"Run p50 (noise)",
			"Run p95 (noise)",
			"Request p50 (noise)",
			"Request p95 (noise)",
		],
		rows,
	);
}

function phaseTable(title, arms, fields, note) {
	lines.push("", `**${title}**`);
	if (note) lines.push("", note);
	const rows = [];
	for (const [variant, { main, "control-1": first, "control-2": second }] of Object.entries(arms))
		for (const [field, unit, pick] of fields) {
			if (pick(main[0]) === null) {
				rows.push([variant, field, "none", "", ""]);
				continue;
			}
			const [all, left, right] = [main, first, second].map((each) => summary(each.map(pick)));
			rows.push([
				variant,
				field,
				`${micro(all.p50)} ${unit} (${percent(noise(left.p50, right.p50))})`,
				`${micro(all.p95)} ${unit} (${percent(noise(left.p95, right.p95))})`,
				String(main.length),
			]);
		}
	table(["Variant", "Phase", "p50 (noise)", "p95 (noise)", "Observations"], rows);
}

/** Results from before the cold start was corrected have no build count. */
const coldNote = ({ cold }) =>
	Object.values(cold).every(({ main }) => main.every(({ engineBuilds }) => engineBuilds === 1))
		? undefined
		: "Taken with earlier code that set the engine up twice, before the first request and the memory " +
			"reading. Not comparable until rerun.";

function sessionSection(runtime, name, evidence) {
	lines.push("", `## ${runtime}, session ${name}`, "");
	const session = evidence.sessions[name];
	if (!session) {
		lines.push("Unrun.");
		return;
	}
	if (!session.valid) {
		lines.push(`\`${session.name}\` is incomplete or inconsistent and is not shown.`);
		return;
	}
	const { result, idle } = session;
	const { environment: host, host: samples } = result;
	const busy = (sample) =>
		`${percent(sample.idleCpu)} idle CPU, load ${sample.load[0]} on ${host.logicalCpus} CPUs`;
	lines.push(
		`${host.runtime}, Cedar ${host.cedar}, ${host.cpu}, ${host.memoryGiB} GiB, ${host.os}.`,
		`Rolebook \`${host.rolebookCommit}\`, \`src\` tree \`${host.rolebookSourceTree}\`.`,
		`${result.pairs} pairs. Before: ${busy(samples.started)}. After: ${busy(samples.finished)}.`,
		`Idle host: **${idle ? "yes" : "no, session rejected"}**.`,
	);
	lanesTable(result);
	if (runtime === "native") return;
	phaseTable("Rolebook decision and explanation, fresh, 16 rules", result.explanation, [
		["run average", "us", (value) => value / 1_000],
	]);
	phaseTable(
		"Cold process, 16 rules",
		result.cold,
		[
			["load", "ms", ({ loadMs }) => loadMs],
			["compile", "ms", ({ compileMs }) => compileMs],
			["schema", "ms", ({ schemaMs }) => schemaMs],
			["first request", "ms", ({ firstRequestMs }) => firstRequestMs],
			["startup total", "ms", ({ startupMs }) => startupMs],
			["resident memory", "MiB", ({ rssMiB }) => rssMiB],
		],
		coldNote(result),
	);
}

const sessionCell = (judged, recorded) =>
	!recorded ? "unrun" : judged ? describeSession(judged) : "not judged";
const bold = (verdict) => (verdict === LEAD ? "**lead on this host**" : verdict);
const label = (replication) => replication ?? "first experiment";

/** The judged runtimes of every experiment, the first one before its replications. */
const evidenceOf = Object.fromEntries(
	RUNTIMES.map((runtime) => [runtime, readExperiments(runtime, inputs)]),
);
const experiments = evidenceOf.node.map(({ replication }, index) => ({
	replication,
	runtimes: RUNTIMES.map((runtime) => {
		const evidence = evidenceOf[runtime][index];
		return {
			runtime,
			evidence,
			// The native companion has no paired Rolebook lane, so there is nothing to judge.
			engines: runtime === "native" ? [] : judgeRuntime(evidence, plan),
		};
	}),
}));

function writeSummary({ replication, runtimes }) {
	lines = [...heading];
	const pairRows = [];
	const engineRows = [];
	const problems = [];
	for (const { runtime, evidence, engines } of runtimes) {
		problems.push(...evidence.problems.map((problem) => `${runtime}: ${problem}`));
		for (const name of names) sessionSection(runtime, name, evidence);
		const host = Object.values(evidence.sessions).find(({ valid }) => valid)?.result.environment;
		for (const { engine, pairs, verdict } of engines) {
			for (const { leader, other, sessions, verdict: pairVerdict } of pairs)
				pairRows.push([
					runtime,
					`${leader} over ${other}`,
					...sessions.map((judged, index) => sessionCell(judged, evidence.sessions[names[index]])),
					pairVerdict === LEAD ? "pair requirement met" : pairVerdict,
				]);
			const met = pairs.filter((pair) => pair.verdict === LEAD).length;
			engineRows.push([
				host?.runtime ?? runtime,
				host ? `${host.cpu}, ${host.os}` : "unknown",
				engine,
				`${met} of ${pairs.length}`,
				bold(verdict),
			]);
		}
	}
	lines.push(
		"",
		"## Verdicts",
		"",
		"`plan.json` states the rule. A verdict covers only the runtime and host it names.",
		"",
		"### Evidence check",
		"",
		...(problems.length === 0
			? [
					"Every recorded session holds the complete frozen matrix, and the sessions agree on build and host.",
				]
			: [
					"Every verdict of a runtime listed here is inconclusive.",
					"",
					...problems.map((each) => `- ${each}`),
				]),
		"",
		"### Engines",
		"",
		"A lead needs all four variant pairs of the engine. This is the only table that can state one.",
	);
	table(["Runtime", "Host", "Engine", "Pairs that meet the rule", "Verdict"], engineRows);
	lines.push(
		"",
		"### Variant pairs",
		"",
		"Intermediate evidence. A raw threshold compares the numbers without the noise and host rules, so",
		"in a rejected session it says nothing about the engines.",
	);
	table(["Runtime", "Claim", ...names, "Pair result"], pairRows);
	if (experiments.length > 1) {
		lines.push(
			"",
			"### All experiments",
			"",
			"Each is judged alone. A verdict from one must be quoted together with the others.",
		);
		table(
			["Experiment", "Runtime", "Engine", "Verdict"],
			experiments.flatMap((each) =>
				each.runtimes.flatMap(({ runtime, engines }) =>
					engines.map(({ engine, verdict }) => [label(each.replication), runtime, engine, verdict]),
				),
			),
		);
	}
	const file = `${experimentDirectory(replication)}summary.md`;
	writeFileSync(file, `${lines.join("\n")}\n`);
	const inconclusive = (rows) => rows.filter((row) => row.at(-1) === INCONCLUSIVE).length;
	for (const problem of problems) console.log(`Evidence problem: ${problem}`);
	console.log(
		`Wrote ${file.slice(ROOT.length)}: ${inconclusive(pairRows)} of ${pairRows.length} pair verdicts ` +
			`and ${inconclusive(engineRows)} of ${engineRows.length} engine verdicts are inconclusive`,
	);
}

for (const experiment of experiments) writeSummary(experiment);
