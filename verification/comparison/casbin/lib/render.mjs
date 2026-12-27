// The report as Markdown. It depends on the session files only, so the same files give the same text.
import { INCONCLUSIVE, LEAD, methodOf, noiseOf, percent } from "./stats.mjs";

const TITLES = { measure: "warm decisions", cold: "cold starts" };
const table = (header, rows) => [
	"",
	`| ${header.join(" | ")} |`,
	`| ${header.map(() => "---").join(" | ")} |`,
	...rows.map((row) => `| ${row.join(" | ")} |`),
	"",
];
const bold = (verdict) => (verdict === LEAD ? `**${verdict}**` : verdict);
const hostText = ({ idleCpu, load }) =>
	`${percent(idleCpu)} idle, load ${load === null ? "unknown" : load[0].toFixed(2)}`;

/** Warm times per operation in microseconds, cold times in milliseconds. */
const UNITS = {
	measure: (id, value, { caseOrder }) =>
		(value / 1_000 / (id.startsWith("run") ? caseOrder.length : 1)).toFixed(3),
	cold: (_id, value) => (value / 1_000_000).toFixed(3),
};
const COLUMNS = {
	measure: ["run p50", "run p95", "operation p50", "operation p95"],
	cold: ["startup p50", "startup p95"],
};

function sessionTables(kind, session, matrix) {
	const rows = matrix.flatMap((workload) =>
		workload.variants.map((variant) => {
			const summary = session.summaries[workload.id][variant];
			return [
				workload.id,
				variant,
				...COLUMNS[kind].map(
					(id) =>
						`${UNITS[kind](id, summary.main[id], workload)} (${percent(noiseOf(summary, id))})`,
				),
			];
		}),
	);
	return [
		`### ${session.session} samples`,
		"",
		session.accepted
			? "Accepted. The verdicts above decide what these numbers support."
			: `**Not accepted: ${session.rejections.join("; ")}.** These numbers support no comparison.`,
		"",
		kind === "measure"
			? "Microseconds for each decision or list, with the noise of the statistic."
			: "Milliseconds from loading the engine to the first answer, with the noise of the statistic.",
		...table(["Workload", "Variant", ...COLUMNS[kind]], rows),
	];
}

function methodTable(methods, matrix, shape) {
	const chosen = matrix.filter(({ kind }) => kind === shape);
	if (chosen.length === 0) return [];
	const names = [...new Set(chosen[0].variants.map(methodOf))];
	return table(
		["Workload", ...names],
		chosen.map(({ id }) => [
			id,
			...names.map((name) =>
				bold(methods.find((each) => each.workload === id && each.method === name).verdict),
			),
		]),
	);
}

export function renderMarkdown({ method, reports }) {
	const lines = [
		"# Rolebook and Casbin timing report",
		"",
		`Judged by the rules of \`plan.json\`, with \`pins.json\` \`${method}\`. A verdict covers only the`,
		'runtime, host and build it names. "no lead" and "inconclusive" support no claim about speed.',
	];
	for (const { runtime, kind, matrix, problems, sessions, engines, methods } of reports) {
		const recorded = Object.values(sessions);
		lines.push("", `## ${runtime}, ${TITLES[kind]}`, "");
		if (recorded.length === 0 && problems.length === 0) {
			lines.push("No session was recorded.");
			continue;
		}
		const [first] = recorded;
		if (first) {
			const { cpu, logicalCpus, memoryGiB, os, casbin, rolebookSourceTree } = first.environment;
			const { nodeOptionsSet, execArgvNonEmpty } = first.environment;
			lines.push(
				`${cpu}, ${logicalCpus} CPUs, ${memoryGiB} GiB, ${os}. Casbin ${casbin}, Rolebook source`,
				`\`${rolebookSourceTree}\`, build \`${first.environment.rolebookBuildSha256}\`.`,
				`\`NODE_OPTIONS\` ${nodeOptionsSet ? "set" : "not set"}, runtime arguments ${execArgvNonEmpty ? "given" : "not given"}.`,
				...table(
					["Session", "Pairs", "Host before", "Host after", "Accepted"],
					recorded.map(({ session, pairs, host, accepted, rejections }) => [
						session,
						pairs,
						hostText(host.started),
						hostText(host.finished),
						accepted ? "yes" : `no: ${rejections.join("; ")}`,
					]),
				),
			);
		}
		if (problems.length > 0)
			lines.push(
				"Every verdict here is inconclusive, because the evidence has problems:",
				"",
				...problems.map((problem) => `- ${problem}`),
				"",
			);
		lines.push(
			"### Verdicts",
			"",
			"An engine leads only when every pair leads on every workload.",
			...table(
				["Engine", "Verdict"],
				engines.map(({ engine, verdict }) => [engine, bold(verdict)]),
			),
			"A method leads on a workload only when it leads over every method of the other engine there. That",
			"includes both Casbin matchers.",
			...methodTable(methods, matrix, "single"),
			...methodTable(methods, matrix, "list"),
		);
		if (engines.every(({ verdict }) => verdict === INCONCLUSIVE))
			lines.push("No engine verdict could be reached.", "");
		for (const session of recorded) lines.push(...sessionTables(kind, session, matrix));
	}
	return `${lines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trimEnd()}\n`;
}
