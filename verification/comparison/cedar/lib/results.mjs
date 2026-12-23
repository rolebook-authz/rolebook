// The format of one result file and its comparison with the frozen matrix.
import { isIdle } from "./host.mjs";
import { canonical } from "./pins.mjs";

export const RUNTIMES = ["node", "bun", "native"];
/** The matched and ledger checks of the frozen fixtures. The native companion has no ledger. */
export const PARITY_CHECKS = { node: [636, 32], bun: [636, 32], native: [32] };
const ARMS = ["main", "control-1", "control-2"];
const NATIVE_VARIANTS = ["native-fresh", "native-prebuilt"];

/** Plain text so raw samples stay reviewable: one line for the session, then one per lane. */
export function parseResult(text) {
	const [head, ...lines] = text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	// Without a prototype, so that every lane name is an own key and none is inherited.
	const lanes = Object.create(null);
	for (const { lane, ...samples } of lines) {
		if (typeof lane !== "string") throw new Error("a lane has no name");
		if (Object.hasOwn(lanes, lane)) throw new Error(`lane ${lane} is recorded twice`);
		lanes[lane] = samples;
	}
	return { ...head, lanes };
}

export function serializeResult({ lanes, ...session }) {
	const lines = [
		session,
		...Object.entries(lanes).map(([lane, samples]) => ({ lane, ...samples })),
	];
	return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

/** The JSON text that was compressed before the samples were converted to plain text. */
export function originalPayload(result) {
	const { session, pairs, environment, host, idle, parityChecks, lanes, ...rest } = result;
	return JSON.stringify({
		session,
		pairs,
		environment,
		host,
		idle,
		parityChecks,
		lanes,
		...rest,
	});
}

const isText = (value) => typeof value === "string" && value.length > 0;
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sameSet = (left, right) => same([...left].sort(), [...right].sort());
const isAmount = (value) => Number.isFinite(value) && value >= 0;
export const time = (sample) => (isText(sample.at) ? Date.parse(sample.at) : Number.NaN);

const isNative = (runtime) => runtime === "native";
const lanesOf = (runtime, plan) =>
	plan.mixes.flatMap((mix) =>
		(isNative(runtime) ? ["fresh"] : plan.modes).map((mode) => `${mix}/${mode}`),
	);
const variantsOf = (runtime, plan) => (isNative(runtime) ? NATIVE_VARIANTS : plan.variants);

/**
 * The measured values of the frozen matrix as text. Equal values give equal text whatever the order of
 * lanes, keys and observations, and whatever else the file holds.
 */
export const measuredValues = ({ lanes }, runtime, plan) =>
	JSON.stringify(
		lanesOf(runtime, plan).map((lane) =>
			variantsOf(runtime, plan).map((variant) =>
				ARMS.map((arm) =>
					lanes[lane]?.arms?.[variant]?.[arm]
						?.map(({ averageNs, requests }) => JSON.stringify([averageNs, requests]))
						.sort(),
				),
			),
		),
	);

/** Problems with the recorded host observations themselves, before any limit is applied. */
export function hostProblems({ host, environment }) {
	const problems = [];
	if (!(isCount(environment?.logicalCpus) && environment.logicalCpus > 0))
		problems.push("the logical CPU count is missing");
	for (const when of ["started", "finished"]) {
		const sample = host?.[when];
		const valid =
			sample &&
			Number.isFinite(time(sample)) &&
			isAmount(sample.idleCpu) &&
			sample.idleCpu <= 1 &&
			Array.isArray(sample.load) &&
			sample.load.length === 3 &&
			sample.load.every(isAmount);
		if (!valid) problems.push(`the ${when} host observation is missing or malformed`);
	}
	if (problems.length === 0 && !(time(host.started) < time(host.finished)))
		problems.push("the session does not finish after it starts");
	return problems;
}

/** Recomputed from the recorded observations and CPU count, never from the stored flag. */
export const wasIdle = ({ host, environment }, plan) =>
	[host.started, host.finished].every((sample) =>
		isIdle(sample, plan.idleHost, environment.logicalCpus),
	);

/** The case of every request in a run, written independently of the sampling code. */
export function expectedCases(mix, mode, plan) {
	if (mode === "fresh")
		return Array.from(
			{ length: plan.freshRequestsPerRun },
			(_, index) => mix.fresh[index % mix.fresh.length].id,
		);
	const order = [];
	for (let group = 0; group < plan.repeatedGroupsPerRun; group += 1)
		for (let item = 0; item < plan.repeatedInvoicesPerGroup; item += 1)
			order.push(mix.repeated[(group + item) % mix.repeated.length]);
	return order;
}

/** Only Cedar has a schema phase. The original sessions predate the single setup and its count. */
const coldObservation = (original) => (value, variant) => {
	const { engineBuilds, loadMs, compileMs, schemaMs, firstRequestMs, startupMs, rssMiB } = value;
	return (
		[loadMs, compileMs, firstRequestMs].every(isAmount) &&
		(variant.startsWith("cedar") ? isAmount(schemaMs) : schemaMs === null) &&
		[startupMs, rssMiB].every((each) => isAmount(each) && each > 0) &&
		engineBuilds === (original ? undefined : 1)
	);
};

const experiment = (replication) => replication ?? "the first experiment";

/**
 * Compares one result with the frozen matrix. Returns every problem, or an empty list. `original` is
 * true only for the files listed in `originals.json`, which predate some of the recorded fields.
 */
export function validateResult(
	result,
	{ session, runtime, plan, cases, cedar, method, replication, original },
) {
	const host = hostProblems(result);
	const problems = [...host];
	const expect = (valid, problem) => {
		if (!valid) problems.push(problem);
	};
	const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;
	const native = isNative(runtime);
	const { environment = {}, lanes } = result;
	expect(result.session === session, `it is labelled ${result.session}`);
	expect(result.pairs === pairs, `it has ${result.pairs} pairs instead of ${pairs}`);
	expect(
		native
			? /^native rustc \S/.test(environment.runtime)
			: plan.runtimes.includes(environment.runtime) &&
					environment.runtime.startsWith(`${runtime} `),
		`runtime ${environment.runtime} is outside the frozen matrix`,
	);
	expect(environment.cedar === cedar, `Cedar ${environment.cedar} is not the pinned ${cedar}`);
	expect(environment.rolebookSourceClean === true, "the Rolebook source had local changes");
	const texts = ["os", "cpu", "rolebookSourceTree", "rolebookRuntimeSha256"];
	if (!original) {
		texts.push("rolebookBuildSha256", "harnessSha256");
		if (native) texts.push("companionSha256");
		expect(
			result.replication === (replication ?? null),
			`it was recorded for ${experiment(result.replication)}, not for ${experiment(replication)}`,
		);
		expect(
			canonical(result.method ?? null) === canonical(method),
			"it was recorded under another judging method",
		);
	}
	for (const key of texts) expect(isText(environment[key]), `environment.${key} is missing`);
	expect(isCount(environment.memoryGiB), "environment.memoryGiB is missing");
	const [checks, expectedChecks] = [result.parityChecks, PARITY_CHECKS[runtime]].map((each) =>
		JSON.stringify(each),
	);
	expect(checks === expectedChecks, `the parity checks are ${checks} instead of ${expectedChecks}`);
	if (host.length === 0) {
		const idle = wasIdle(result, plan);
		expect(
			result.idle === idle,
			`the stored idle flag is ${result.idle}, but the host observations give ${idle}`,
		);
	}

	const complete = (label, arms, variants, valid) => {
		if (!sameSet(Object.keys(arms ?? {}), variants)) {
			problems.push(`${label}: variants are ${Object.keys(arms ?? {}).join(", ") || "missing"}`);
			return;
		}
		for (const variant of variants) {
			expect(
				sameSet(Object.keys(arms[variant]), ARMS),
				`${label}/${variant}: the arms are not ${ARMS.join(", ")}`,
			);
			for (const arm of ARMS) {
				const observations = arms[variant][arm] ?? [];
				expect(
					observations.length === pairs,
					`${label}/${variant}/${arm}: ${observations.length} observations instead of ${pairs}`,
				);
				expect(
					observations.every((value) => valid(value, variant)),
					`${label}/${variant}/${arm}: malformed observation`,
				);
			}
		}
	};
	const expectedLanes = lanesOf(runtime, plan);
	const extra = Object.keys(lanes).filter((lane) => !expectedLanes.includes(lane));
	expect(extra.length === 0, `unexpected lanes: ${extra.join(", ")}`);
	for (const lane of expectedLanes) {
		if (!Object.hasOwn(lanes, lane)) {
			problems.push(`${lane}: the lane is missing`);
			continue;
		}
		const [mixId, mode] = lane.split("/");
		const order = expectedCases(cases.mixes[mixId], mode, plan);
		expect(same(lanes[lane].caseOrder, order), `${lane}: the cases or their weights differ`);
		complete(
			lane,
			lanes[lane].arms,
			variantsOf(runtime, plan),
			({ averageNs, requests }) =>
				isCount(averageNs) &&
				averageNs > 0 &&
				requests?.length === order.length &&
				requests.every(isCount),
		);
	}
	if (!native) {
		complete(
			"explanation",
			result.explanation,
			["check", "explain-conditions"],
			(value) => isCount(value) && value > 0,
		);
		complete("cold", result.cold, plan.coldVariants, coldObservation(original));
	}
	return problems;
}

// The commit is left out: recording a session is itself a commit. The original sessions predate the
// digests of the whole build, the harness and the companion.
const IDENTITY = [
	"runtime",
	"os",
	"cpu",
	"logicalCpus",
	"memoryGiB",
	"rolebookSourceTree",
	"rolebookRuntimeSha256",
	"rolebookBuildSha256",
	"harnessSha256",
	"companionSha256",
	"cedar",
];

/** The recorded build and host facts in which two sessions differ, as far as both record them. */
export const identityDifferences = (left, right) =>
	IDENTITY.filter((key) => key in left && key in right && left[key] !== right[key]);
