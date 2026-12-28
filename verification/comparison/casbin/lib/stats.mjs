// The rules of plan.json as arithmetic. Every value is in whole nanoseconds.

/** Nearest-rank percentile: observations 11 and 20 of 21, 51 and 96 of 101. */
export function rank(values, p) {
	if (values.length === 0) throw new Error("No observations");
	const sorted = Float64Array.from(values).sort();
	return sorted[Math.ceil(p * sorted.length) - 1];
}

/** Absolute difference between two unchanged estimates divided by their mean. Two zeros give 0. */
export const noise = (left, right) =>
	left === 0 && right === 0 ? 0 : Math.abs(left - right) / ((left + right) / 2);

export const percent = (value) => `${(value * 100).toFixed(1)}%`;

const summary = (name, values) => ({
	[`${name} p50`]: rank(values, 0.5),
	[`${name} p95`]: rank(values, 0.95),
});

/** The statistics of one arm. The first one is the median that needs the lead margin. */
export const STATISTICS = {
	measure(observations, { caseOrder }) {
		const byCase = new Map();
		for (const { operationsNs } of observations)
			for (const [index, value] of operationsNs.entries()) {
				const id = caseOrder[index];
				if (!byCase.has(id)) byCase.set(id, []);
				byCase.get(id).push(value);
			}
		const statistics = {
			...summary(
				"run",
				observations.map(({ runNs }) => runNs),
			),
			...summary("operation", [...byCase.values()].flat()),
		};
		for (const [id, values] of byCase) Object.assign(statistics, summary(`case ${id}`, values));
		return statistics;
	},
	cold: (observations) =>
		summary(
			"startup",
			observations.map(({ startupNs }) => startupNs),
		),
};

export const summarize = (kind, arms, workload) => ({
	main: STATISTICS[kind](arms.main, workload),
	controls: ["control-1", "control-2"].map((arm) => STATISTICS[kind](arms[arm], workload)),
});

export const noiseOf = ({ controls: [first, second] }, id) => noise(first[id], second[id]);

/**
 * One workload, one direction.
 *
 * - `margin`: why the median misses the lead margin.
 * - `noisy`: statistics with noise at or above the ceiling. The same in both directions.
 * - `unresolved`: statistics whose noise is not below the improvement. Noise is never below zero, so a
 *   statistic that is equal or slower is always listed.
 */
export function judge(leader, other, plan) {
	const verdict = { margin: [], noisy: [], unresolved: [] };
	for (const [index, id] of Object.keys(leader.main).entries()) {
		const [ours, theirs] = [leader.main[id], other.main[id]];
		const improvement = (theirs - ours) / theirs;
		const level = Math.max(noiseOf(leader, id), noiseOf(other, id));
		if (!(level < plan.noiseCeiling)) verdict.noisy.push(`${id}: noise ${percent(level)}`);
		if (!(level < improvement))
			verdict.unresolved.push(
				`${id}: noise ${percent(level)}, improvement ${percent(improvement)}`,
			);
		// In thousandths, so that whole nanoseconds are exact at the boundary.
		if (index === 0 && !(ours * 1_000 <= theirs * Math.round((1 - plan.leadMargin) * 1_000)))
			verdict.margin.push(`${id}: ${percent(improvement)} lower`);
	}
	return verdict;
}

export const LEAD = "lead";
export const NO_LEAD = "no lead";
export const INCONCLUSIVE = "inconclusive";

/**
 * Both regular sessions and the confirmation, each `undefined` when missing or unusable. Two sessions
 * that count settle a pair. Otherwise the confirmation decides, and a lead still needs one session that
 * counts and agrees with it.
 */
export function combineSessions(first, second, confirmation) {
	if (!first || !second) return INCONCLUSIVE;
	const counted = [first, second].filter(({ counts }) => counts);
	const agree = counted.every(({ ahead }) => ahead);
	if (counted.length === 2) return agree ? LEAD : NO_LEAD;
	if (!confirmation?.counts) return INCONCLUSIVE;
	if (!confirmation.ahead || !agree) return NO_LEAD;
	return counted.length === 1 ? LEAD : INCONCLUSIVE;
}

/** One pair without a lead decides, and a lead needs all of them. */
export function combineVerdicts(verdicts) {
	if (verdicts.includes(NO_LEAD)) return NO_LEAD;
	return verdicts.length > 0 && verdicts.every((verdict) => verdict === LEAD) ? LEAD : INCONCLUSIVE;
}

/** `casbin/guide-order/enforceSync` is the method `casbin/enforceSync`: a claim covers both matchers. */
export function methodOf(variant) {
	const parts = variant.split("/");
	return `${parts[0]}/${parts.at(-1)}`;
}

function judgePair(sessions, names, workload, [leader, other], plan) {
	const judged = names.map((name) => {
		const session = sessions[name];
		if (!session) return undefined;
		const summaries = session.summaries[workload.id];
		const { margin, noisy, unresolved } = judge(summaries[leader], summaries[other], plan);
		const counts = session.accepted && noisy.length === 0;
		return {
			session: name,
			accepted: session.accepted,
			counts,
			ahead: counts && margin.length + unresolved.length === 0,
			margin,
			noisy,
			unresolved,
		};
	});
	return {
		workload: workload.id,
		leader,
		other,
		sessions: judged.filter(Boolean),
		verdict: combineSessions(...judged),
	};
}

/**
 * Every verdict of one runtime and one kind of session. `sessions` holds what `readEvidence` could use.
 * It is empty when there was any problem, which makes every verdict inconclusive.
 */
export function judgeRuntime(sessions, matrix, plan) {
	const names = [...plan.sessions, plan.confirmation];
	const pairs = matrix.flatMap((workload) =>
		plan.pairs[workload.kind].flatMap((pair) =>
			[pair, [...pair].reverse()].map((direction) =>
				judgePair(sessions, names, workload, direction, plan),
			),
		),
	);
	const combine = (chosen) => combineVerdicts(chosen.map(({ verdict }) => verdict));
	const methods = matrix.flatMap(({ id }) => {
		const here = pairs.filter(({ workload }) => workload === id);
		return [...new Set(here.map(({ leader }) => methodOf(leader)))].map((method) => ({
			workload: id,
			method,
			verdict: combine(here.filter(({ leader }) => methodOf(leader) === method)),
		}));
	});
	const engines = ["rolebook", "casbin"].map((engine) => ({
		engine,
		verdict: combine(pairs.filter(({ leader }) => leader.startsWith(`${engine}/`))),
	}));
	return { engines, methods, pairs };
}
