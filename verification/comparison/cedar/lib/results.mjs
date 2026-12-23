import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isIdle } from "./host.mjs";
import { readText, ROOT } from "./pins.mjs";

export const RESULTS = `${ROOT}results/`;
export const RUNTIMES = ["node", "bun", "native"];
/** The matched and ledger checks of the frozen fixtures. The native companion has no ledger. */
export const PARITY_CHECKS = { node: [636, 32], bun: [636, 32], native: [32] };
const ARMS = ["main", "control-1", "control-2"];
const NATIVE_VARIANTS = ["native-fresh", "native-prebuilt"];

/**
 * One directory is one experiment. The first one is `results/` itself. A replication has its own
 * directory below it, so its sessions can never complete another experiment.
 */
export function experimentDirectory(replication) {
	if (replication === undefined) return RESULTS;
	if (!/^[a-z][a-z0-9-]*$/.test(replication))
		throw new Error("--replication needs a name of lowercase letters, digits and hyphens");
	return `${RESULTS}${replication}/`;
}

/** The names of all replications, in order. */
export const replications = (directory = RESULTS) =>
	readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map(({ name }) => name)
		.sort();

const fileName = (session, runtime) => `${session}-${runtime}.jsonl`;
const sessionNames = (plan) => [...plan.sessions, plan.confirmation];

/** Sample files that are not the one file of a session, such as a further attempt. */
function strayFiles(directory, plan) {
	const expected = sessionNames(plan).flatMap((session) =>
		RUNTIMES.map((runtime) => fileName(session, runtime)),
	);
	return existsSync(directory)
		? readdirSync(directory)
				.filter((name) => name.endsWith(".jsonl") && !expected.includes(name))
				.sort()
		: [];
}

/** Plain text so raw samples stay reviewable: one line for the session, then one per lane. */
export function parseResult(text) {
	const [head, ...lines] = text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	const lanes = {};
	for (const { lane, ...samples } of lines) {
		if (Object.hasOwn(lanes, lane)) throw new Error(`lane ${lane} is recorded twice`);
		lanes[lane] = samples;
	}
	return { ...head, lanes };
}

/** `wx` makes the write itself refuse an existing file, whatever was checked before sampling. */
export function writeResult(file, { lanes, ...session }) {
	const lines = [
		session,
		...Object.entries(lanes).map(([lane, samples]) => ({ lane, ...samples })),
	];
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { flag: "wx" });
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
const time = (sample) => (isText(sample.at) ? Date.parse(sample.at) : Number.NaN);

/** Problems with the recorded host observations themselves, before any limit is applied. */
function hostProblems({ host, environment }) {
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
const wasIdle = ({ host, environment }, plan) =>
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

/** Only Cedar has a schema phase. Results from before the single setup have no build count. */
function coldObservation(value, variant) {
	const { engineBuilds, loadMs, compileMs, schemaMs, firstRequestMs, startupMs, rssMiB } = value;
	return (
		[loadMs, compileMs, firstRequestMs].every(isAmount) &&
		(variant.startsWith("cedar") ? isAmount(schemaMs) : schemaMs === null) &&
		[startupMs, rssMiB].every((each) => isAmount(each) && each > 0) &&
		(engineBuilds === undefined || engineBuilds === 1)
	);
}

/** Compares one result with the frozen matrix. Returns every problem, or an empty list. */
export function validateResult(result, { session, runtime, plan, cases, cedar }) {
	const host = hostProblems(result);
	const problems = [...host];
	const expect = (valid, problem) => {
		if (!valid) problems.push(problem);
	};
	const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;
	const native = runtime === "native";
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
	for (const key of ["os", "cpu", "rolebookSourceTree", "rolebookRuntimeSha256"])
		expect(isText(environment[key]), `environment.${key} is missing`);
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
	const modes = native ? ["fresh"] : plan.modes;
	const expectedLanes = plan.mixes.flatMap((mix) => modes.map((mode) => `${mix}/${mode}`));
	const extra = Object.keys(lanes).filter((lane) => !expectedLanes.includes(lane));
	expect(extra.length === 0, `unexpected lanes: ${extra.join(", ")}`);
	for (const lane of expectedLanes) {
		if (!lanes[lane]) {
			problems.push(`${lane}: the lane is missing`);
			continue;
		}
		const [mixId, mode] = lane.split("/");
		const order = expectedCases(cases.mixes[mixId], mode, plan);
		expect(same(lanes[lane].caseOrder, order), `${lane}: the cases or their weights differ`);
		complete(
			lane,
			lanes[lane].arms,
			native ? NATIVE_VARIANTS : plan.variants,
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
		complete("cold", result.cold, plan.coldVariants, coldObservation);
	}
	return problems;
}

// The commit is left out: recording a session is itself a commit. The source tree and the built
// runtime identify what was measured.
const IDENTITY = [
	"runtime",
	"os",
	"cpu",
	"logicalCpus",
	"memoryGiB",
	"rolebookSourceTree",
	"rolebookRuntimeSha256",
	"cedar",
];

const digestOf = (result) =>
	createHash("sha256").update(JSON.stringify(result.lanes)).digest("hex");

/** Sessions must be separate runs of one build on one host, and the confirmation comes last. */
function setProblems(sessions, plan) {
	const problems = [];
	const digests = new Map();
	const byTime = Object.values(sessions).sort(
		(left, right) => time(left.result.host.started) - time(right.result.host.started),
	);
	for (const [index, { name, session, result }] of byTime.entries()) {
		const digest = digestOf(result);
		if (digests.has(digest))
			problems.push(`${name} holds the same samples as ${digests.get(digest)}`);
		digests.set(digest, name);
		const previous = byTime[index - 1];
		if (previous && time(result.host.started) < time(previous.result.host.finished))
			problems.push(`${name} overlaps ${previous.name}`);
		const next = byTime[index + 1];
		if (session === plan.confirmation && next)
			problems.push(`${name} was recorded before ${next.name}`);
	}
	for (const key of IDENTITY)
		if (new Set(byTime.map(({ result }) => result.environment[key])).size > 1)
			problems.push(`the sessions differ in ${key}`);
	return problems;
}

/**
 * Reads and checks one runtime of one experiment: exactly one s1, one s2 and at most one
 * confirmation. Any other sample file in the directory is a problem.
 */
export function readEvidence(runtime, { plan, cases, cedar, directory = RESULTS }) {
	const problems = strayFiles(directory, plan).map(
		(name) => `${name}: an experiment has one file for each session and runtime`,
	);
	const sessions = {};
	for (const session of sessionNames(plan)) {
		const name = fileName(session, runtime);
		if (!existsSync(`${directory}${name}`)) continue;
		try {
			const result = parseResult(readText(`${directory}${name}`));
			const found = validateResult(result, { session, runtime, plan, cases, cedar });
			problems.push(...found.map((problem) => `${name}: ${problem}`));
			const idle = hostProblems(result).length === 0 && wasIdle(result, plan);
			sessions[session] = { name, session, result, idle, valid: found.length === 0 };
		} catch (error) {
			problems.push(`${name}: unreadable evidence, ${error.message}`);
			sessions[session] = { name, session, idle: false, valid: false };
		}
	}
	if (sessions[plan.confirmation])
		for (const session of plan.sessions)
			if (!sessions[session]) problems.push(`${plan.confirmation}: ${session} was never recorded`);
	if (Object.values(sessions).every(({ valid }) => valid))
		problems.push(...setProblems(sessions, plan));
	return { problems, sessions };
}

/**
 * Every experiment of one runtime, the first one before its replications. They are judged apart. A
 * replication that repeats samples of an earlier experiment in this list is not independent.
 */
export function readExperiments(runtime, { directory = RESULTS, ...inputs }) {
	const seen = new Map();
	return [undefined, ...replications(directory)].map((replication) => {
		const evidence = readEvidence(runtime, {
			...inputs,
			directory: replication === undefined ? directory : `${directory}${replication}/`,
		});
		for (const { name, result } of Object.values(evidence.sessions)) {
			if (!result) continue;
			const digest = digestOf(result);
			const source = seen.get(digest);
			if (source && source.replication !== replication)
				evidence.problems.push(`${name} holds the same samples as ${source.label}`);
			else seen.set(digest, { replication, label: `${replication ?? "results"}/${name}` });
		}
		return { replication, ...evidence };
	});
}

/**
 * Chooses the file for a new session before anything is sampled, or throws. `environment` is the
 * build and host about to be measured.
 */
export function reserveResult(
	session,
	runtime,
	{ plan, environment, allowBusy = false, directory = RESULTS },
) {
	if (!sessionNames(plan).includes(session)) throw new Error("Unknown --session");
	if (!RUNTIMES.includes(runtime)) throw new Error(`Unknown runtime ${runtime}`);
	const file = (each) => `${directory}${fileName(each, runtime)}`;
	const recorded = sessionNames(plan).filter((each) => existsSync(file(each)));
	const stray = strayFiles(directory, plan);
	if (stray.length > 0) throw new Error(`${stray.join(", ")}: not part of one experiment`);
	if (session === plan.confirmation) {
		// The confirmation can only be spent on an idle host.
		if (allowBusy) throw new Error("The confirmation does not accept --allow-busy");
		const missing = plan.sessions.filter((each) => !recorded.includes(each));
		if (missing.length > 0)
			throw new Error(`The confirmation needs ${missing.join(" and ")} for ${runtime} first`);
	}
	if (recorded.includes(session))
		throw new Error(
			`${fileName(session, runtime)} exists, and an experiment records each session once. ` +
				"A new experiment needs --replication",
		);
	if (recorded.includes(plan.confirmation))
		throw new Error(`The ${runtime} confirmation is recorded, so no regular session can follow it`);
	if (environment.rolebookSourceClean !== true)
		throw new Error("The Rolebook source has local changes");
	for (const each of recorded) {
		const known = parseResult(readText(file(each))).environment;
		const different = IDENTITY.filter((key) => known[key] !== environment[key]);
		if (different.length > 0)
			throw new Error(
				`${fileName(each, runtime)} has another ${different.join(", ")}. ` +
					"One experiment measures one build on one host",
			);
	}
	return file(session);
}
