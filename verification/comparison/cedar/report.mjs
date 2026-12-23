/* global console */
// Recomputes every table and verdict from the stored raw samples and writes results/summary.md.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { readJson, ROOT } from "./lib/pins.mjs";
import { judge, noise, percent, summary } from "./lib/stats.mjs";

const plan = readJson(`${ROOT}plan.json`);
const sessions = [...plan.sessions, plan.confirmation];
const load = (session, runtime) => {
	const file = `${ROOT}results/${session}-${runtime}.json.gz`;
	return existsSync(file) ? JSON.parse(gunzipSync(readFileSync(file))) : undefined;
};
const micro = (value) => (value < 10 ? value.toFixed(2) : value.toFixed(1));
const lines = [
	"# Recorded results",
	"",
	"Written by `node report.mjs` from the raw samples in this directory. Do not edit by hand.",
	"Times are microseconds unless a column says otherwise. Noise compares an arm with itself.",
];
const table = (header, rows) =>
	lines.push(
		"",
		`| ${header.join(" | ")} |`,
		`| ${header.map(() => "---").join(" | ")} |`,
		...rows.map((row) => `| ${row.join(" | ")} |`),
	);

/** Run averages and individual requests stay separate statistics. */
function arm(observations, caseOrder) {
	const byCase = {};
	for (const { requests } of observations)
		for (const [index, tenths] of requests.entries())
			(byCase[caseOrder[index]] ??= []).push(tenths / 10);
	return {
		run: summary(observations.map(({ averageNs }) => averageNs / 1_000)),
		request: summary(Object.values(byCase).flat()),
		cases: Object.fromEntries(
			Object.entries(byCase).map(([id, latencies]) => [id, summary(latencies)]),
		),
	};
}
const engineOf = ({ arms, caseOrder }, variant) => ({
	main: arm(arms[variant].main, caseOrder),
	control: ["control-1", "control-2"].map((each) => arm(arms[variant][each], caseOrder)),
});
const controlNoise = ({ control }, group, p) => noise(control[0][group][p], control[1][group][p]);

function lanesTable(result) {
	const rows = [];
	for (const [lane, samples] of Object.entries(result.lanes))
		for (const variant of Object.keys(samples.arms).sort()) {
			const engine = engineOf(samples, variant);
			const cell = (group, p) =>
				`${micro(engine.main[group][p])} (${percent(controlNoise(engine, group, p))})`;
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

/** All six workloads of one session for one ordered pair of variants. */
function pairVerdict(result, leader, other) {
	const reasons = [];
	const noisy = [];
	for (const [lane, samples] of Object.entries(result.lanes)) {
		const verdict = judge(engineOf(samples, leader), engineOf(samples, other), plan);
		reasons.push(...verdict.reasons.map((reason) => `${lane}: ${reason}`));
		noisy.push(...verdict.noisy.map((reason) => `${lane}: ${reason}`));
	}
	return { ahead: reasons.length === 0, noisy };
}

function phaseTable(title, arms, fields) {
	lines.push("", `**${title}**`);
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

const verdicts = [];
for (const runtime of ["node", "bun", "native"]) {
	const results = Object.fromEntries(sessions.map((session) => [session, load(session, runtime)]));
	for (const [session, result] of Object.entries(results)) {
		lines.push("", `## ${runtime}, session ${session}`, "");
		if (!result) {
			lines.push("Unrun.");
			continue;
		}
		const { environment: host, host: samples } = result;
		const busy = (sample) =>
			`${percent(sample.idleCpu)} idle CPU, load ${sample.load[0]} on ${host.logicalCpus} CPUs`;
		lines.push(
			`${host.runtime}, Cedar ${host.cedar}, ${host.cpu}, ${host.memoryGiB} GiB, ${host.os}.`,
			`Rolebook \`${host.rolebookCommit}\`, \`src\` tree \`${host.rolebookSourceTree}\`${host.rolebookSourceClean ? "" : " with local changes"}.`,
			`${result.pairs} pairs. Before: ${busy(samples.started)}. After: ${busy(samples.finished)}.`,
			`Idle host: **${result.idle ? "yes" : "no"}**.`,
		);
		lanesTable(result);
		if (runtime === "native") continue;
		phaseTable("Rolebook decision and explanation, fresh, 16 rules", result.explanation, [
			["run average", "us", (value) => value / 1_000],
		]);
		phaseTable("Cold process, 16 rules", result.cold, [
			["load", "ms", ({ loadMs }) => loadMs],
			["compile", "ms", ({ compileMs }) => compileMs],
			["schema", "ms", ({ schemaMs }) => schemaMs],
			["first request", "ms", ({ firstRequestMs }) => firstRequestMs],
			["startup total", "ms", ({ startupMs }) => startupMs],
			["resident memory", "MiB", ({ rssMiB }) => rssMiB],
		]);
	}
	if (runtime === "native") continue;
	for (const pair of plan.pairs)
		for (const [leader, other] of [pair, [...pair].reverse()]) {
			const cells = sessions.map((session) => {
				const result = results[session];
				if (!result) return { text: "unrun" };
				const { ahead, noisy } = pairVerdict(result, leader, other);
				const accepted = result.idle && noisy.length === 0;
				return {
					lead: ahead && accepted,
					accepted,
					text: `${ahead ? "ahead" : "not ahead"}, ${noisy.length} noisy statistics, ${result.idle ? "idle" : "busy"} host`,
				};
			});
			const [first, second, confirmation] = cells;
			const settled = first.accepted && second.accepted;
			const lead = settled
				? first.lead && second.lead
				: Boolean(confirmation.lead && (first.lead || second.lead));
			const decided = settled || confirmation.accepted;
			verdicts.push([
				runtime,
				`${leader} over ${other}`,
				...cells.map(({ text }) => text),
				lead ? "**lead on this host**" : decided ? "no lead" : "inconclusive",
			]);
		}
}
lines.push(
	"",
	"## Verdicts",
	"",
	"`plan.json` states the rule. A verdict covers only the runtime and host above.",
);
table(["Runtime", "Claim", ...sessions, "Verdict"], verdicts);
writeFileSync(`${ROOT}results/summary.md`, `${lines.join("\n")}\n`);
console.log(`Wrote results/summary.md with ${verdicts.length} verdicts`);
