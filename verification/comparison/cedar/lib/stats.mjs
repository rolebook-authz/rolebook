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

export const percent = (value) => `${(value * 100).toFixed(1)}%`;

/** `left <= right * ratio` in thousandths, so whole nanoseconds are exact at the boundary. */
const atMost = (left, right, ratio) => left * 1_000 <= right * Math.round(ratio * 1_000);

const STATISTICS = [
	["run", "p50"],
	["run", "p95"],
	["request", "p50"],
	["request", "p95"],
];

/**
 * One workload, one direction. `leader` and `other` hold the comparison arm and the two unchanged
 * control arms, each as { run, request, cases: { id: summary } } summaries.
 *
 * - `thresholds`: raw differences that miss the margin, the p95 rule or the case limit.
 * - `noisy`: statistics with noise at or above the ceiling. The same in both directions.
 * - `unresolved`: statistics whose noise is not below the improvement. Noise is never below zero,
 *   so a statistic that is equal or slower is always listed.
 *
 * A lead needs all three to be empty.
 */
export function judge(leader, other, plan) {
	const thresholds = [];
	const noisy = [];
	const unresolved = [];
	const inspect = (label, pick) => {
		const [ours, theirs] = [pick(leader.main), pick(other.main)];
		const improvement = (theirs - ours) / theirs;
		const level = Math.max(...[leader, other].map(({ control }) => noise(...control.map(pick))));
		if (!(level < plan.noiseCeiling)) noisy.push(`${label} noise ${percent(level)}`);
		if (!(level < improvement))
			unresolved.push(
				`${label} noise ${percent(level)} is not below the improvement of ${percent(improvement)}`,
			);
		return { ours, theirs, improvement };
	};
	for (const [group, p] of STATISTICS) {
		const { ours, theirs, improvement } = inspect(`${group} ${p}`, (arm) => arm[group][p]);
		if (group === "run" && p === "p50" && !atMost(ours, theirs, 1 - plan.leadMargin))
			thresholds.push(`run median ${percent(improvement)} lower`);
		if (group === "request" && p === "p95" && !(ours < theirs))
			thresholds.push(`request p95 ${percent(improvement)} lower`);
	}
	for (const id of Object.keys(leader.main.cases))
		for (const p of ["p50", "p95"]) {
			const { ours, theirs } = inspect(`case ${id} ${p}`, (arm) => arm.cases[id][p]);
			if (!atMost(ours, theirs, 1 + plan.caseRegressionLimit))
				thresholds.push(`case ${id} ${p} is slower`);
		}
	return {
		ahead: thresholds.length + noisy.length + unresolved.length === 0,
		thresholds,
		noisy,
		unresolved,
		statistics: STATISTICS.length + Object.keys(leader.main.cases).length * 2,
	};
}

/** Nanoseconds. Run averages and individual requests stay separate statistics. */
function arm(observations, caseOrder) {
	const byCase = {};
	for (const { requests } of observations)
		for (const [index, tenths] of requests.entries())
			(byCase[caseOrder[index]] ??= []).push(tenths * 100);
	return {
		run: summary(observations.map(({ averageNs }) => averageNs)),
		request: summary(Object.values(byCase).flat()),
		cases: Object.fromEntries(
			Object.entries(byCase).map(([id, latencies]) => [id, summary(latencies)]),
		),
	};
}

export const engineOf = ({ arms, caseOrder }, variant) => ({
	main: arm(arms[variant].main, caseOrder),
	control: ["control-1", "control-2"].map((each) => arm(arms[variant][each], caseOrder)),
});

/**
 * Every workload of one session, one direction. A session is accepted for a pair of variants when
 * the host was idle and no statistic reached the noise ceiling, whichever variant is faster.
 */
export function judgeSession({ result, idle }, leader, other, plan) {
	const all = { thresholds: [], noisy: [], unresolved: [] };
	let statistics = 0;
	for (const [lane, samples] of Object.entries(result.lanes)) {
		const verdict = judge(engineOf(samples, leader), engineOf(samples, other), plan);
		statistics += verdict.statistics;
		for (const [kind, reasons] of Object.entries(all))
			reasons.push(...verdict[kind].map((reason) => `${lane}: ${reason}`));
	}
	const accepted = idle && statistics > 0 && all.noisy.length === 0;
	return {
		...all,
		idle,
		statistics,
		accepted,
		ahead: accepted && all.thresholds.length + all.unresolved.length === 0,
	};
}

/** One session of one pair in words. A raw threshold ignores the noise and host rules. */
export function describeSession({
	accepted,
	ahead,
	idle,
	thresholds,
	noisy,
	unresolved,
	statistics,
}) {
	const raw = `raw threshold ${thresholds.length === 0 ? "met" : "not met"}`;
	if (!accepted)
		return (
			`${raw}, session rejected (${idle ? "idle" : "busy"} host, ` +
			`${noisy.length} of ${statistics} statistics at or above the noise ceiling)`
		);
	if (ahead) return "ahead";
	const reasons = [
		thresholds.length > 0 && raw,
		unresolved.length > 0 &&
			`${unresolved.length} of ${statistics} statistics not improved beyond noise`,
	];
	return `not ahead (${reasons.filter(Boolean).join(", ")})`;
}

export const LEAD = "lead";
export const NO_LEAD = "no lead";
export const INCONCLUSIVE = "inconclusive";

/**
 * Two regular sessions and the confirmation, each `undefined` when unrun. Two accepted sessions
 * settle the pair. Otherwise the confirmation decides, and a lead still needs one accepted session
 * that agrees with it.
 */
export function combineSessions(first, second, confirmation) {
	if (!first || !second) return INCONCLUSIVE;
	const accepted = [first, second].filter((session) => session.accepted);
	const agree = accepted.every(({ ahead }) => ahead);
	if (accepted.length === 2) return agree ? LEAD : NO_LEAD;
	if (!confirmation?.accepted) return INCONCLUSIVE;
	if (!confirmation.ahead || !agree) return NO_LEAD;
	return accepted.length === 1 ? LEAD : INCONCLUSIVE;
}

/** An engine leads only with all four of its variant pairs, so one pair without a lead decides. */
export function combinePairs(verdicts, plan) {
	if (verdicts.includes(NO_LEAD)) return NO_LEAD;
	return verdicts.length === plan.pairs.length && verdicts.every((verdict) => verdict === LEAD)
		? LEAD
		: INCONCLUSIVE;
}

/**
 * One runtime on one host. `evidence` comes from `readEvidence`. Any problem with the evidence makes
 * every verdict inconclusive, because the plan has no rule for a partial matrix.
 */
export function judgeRuntime({ problems, sessions }, plan) {
	const names = [...plan.sessions, plan.confirmation];
	const usable = problems.length === 0;
	return ["rolebook", "cedar"].map((engine, side) => {
		const pairs = plan.pairs.map((pair) => {
			const [leader, other] = [pair[side], pair[1 - side]];
			const judged = names.map((name) =>
				usable && sessions[name] ? judgeSession(sessions[name], leader, other, plan) : undefined,
			);
			return { leader, other, sessions: judged, verdict: combineSessions(...judged) };
		});
		const verdict = combinePairs(
			pairs.map((pair) => pair.verdict),
			plan,
		);
		return { engine, pairs, verdict };
	});
}
