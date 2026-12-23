/** Nearest-rank percentile: observations 11 and 20 of 21, 51 and 96 of 101. */
export function rank(values, p) {
	if (values.length === 0) throw new Error("No observations");
	const sorted = Float64Array.from(values).sort();
	return sorted[Math.ceil(p * sorted.length) - 1];
}

export const summary = (values) => ({ p50: rank(values, 0.5), p95: rank(values, 0.95) });

/** Absolute difference between two unchanged estimates divided by their mean; two zeros give 0. */
export function noise(left, right) {
	return left === 0 && right === 0 ? 0 : Math.abs(left - right) / ((left + right) / 2);
}

const STATISTICS = [
	["run", "p50"],
	["run", "p95"],
	["request", "p50"],
	["request", "p95"],
];

/**
 * One workload, one direction. `arms` holds for both engines the comparison arm and the two
 * unchanged control arms, each as { run, request, cases: { id: summary } } summaries.
 */
export function judge(leader, other, plan) {
	const reasons = [];
	const noisy = [];
	const engineNoise = (pick) =>
		Math.max(
			noise(pick(leader.control[0]), pick(leader.control[1])),
			noise(pick(other.control[0]), pick(other.control[1])),
		);
	for (const [group, p] of STATISTICS) {
		const pick = (arm) => arm[group][p];
		const improvement = 1 - pick(leader.main) / pick(other.main);
		const level = engineNoise(pick);
		if (level >= plan.noiseCeiling) noisy.push(`${group} ${p} noise ${percent(level)}`);
		else if (improvement > 0 && level >= improvement)
			noisy.push(`${group} ${p} noise ${percent(level)} is not below the difference`);
		if (group === "run" && p === "p50" && improvement < plan.leadMargin)
			reasons.push(`run median ${percent(improvement)} lower`);
		if (group === "request" && p === "p95" && improvement <= 0)
			reasons.push(`request p95 ${percent(improvement)} lower`);
	}
	for (const id of Object.keys(leader.main.cases))
		for (const p of ["p50", "p95"]) {
			const pick = (arm) => arm.cases[id][p];
			const level = engineNoise(pick);
			if (level >= plan.noiseCeiling) noisy.push(`case ${id} ${p} noise ${percent(level)}`);
			if (pick(leader.main) > pick(other.main) * (1 + plan.caseRegressionLimit))
				reasons.push(`case ${id} ${p} is slower`);
		}
	return { ahead: reasons.length === 0, reasons, noisy };
}

export const percent = (value) => `${(value * 100).toFixed(1)}%`;
