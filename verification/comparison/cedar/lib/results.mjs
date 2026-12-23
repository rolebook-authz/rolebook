import { createHash } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { isIdle } from "./host.mjs";
import { readText, ROOT } from "./pins.mjs";

export const RESULTS = `${ROOT}results/`;
const ARMS = ["main", "control-1", "control-2"];
const NATIVE_VARIANTS = ["native-fresh", "native-prebuilt"];

/** The files of one session in order. A later attempt gets its own name and never replaces one. */
function attemptFiles(session, runtime, directory) {
	const pattern = new RegExp(`^${session}-${runtime}(?:-attempt-(\\d+))?\\.jsonl$`);
	return readdirSync(directory)
		.map((name) => ({ name, match: pattern.exec(name) }))
		.filter(({ match }) => match)
		.map(({ name, match }) => ({ name, attempt: Number(match[1] ?? 1) }))
		.sort((left, right) => left.attempt - right.attempt);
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

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sameSet = (left, right) => same([...left].sort(), [...right].sort());
const time = (sample) => Date.parse(sample.at);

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
			sample.idleCpu >= 0 &&
			sample.idleCpu <= 1 &&
			sample.load?.length === 3 &&
			sample.load.every((value) => Number.isFinite(value) && value >= 0);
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
	for (const key of ["os", "cpu", "memoryGiB", "rolebookSourceTree", "rolebookRuntimeSha256"])
		expect(environment[key], `environment.${key} is missing`);
	expect(
		result.parityChecks?.length === (native ? 1 : 2) &&
			result.parityChecks.every((count) => isCount(count) && count > 0),
		"the parity check counts are missing",
	);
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
				expect(observations.every(valid), `${label}/${variant}/${arm}: malformed observation`);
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
		complete("cold", result.cold, plan.coldVariants, ({ startupMs, rssMiB }) =>
			[startupMs, rssMiB].every((value) => Number.isFinite(value) && value > 0),
		);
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

/** Sessions must be separate runs of one build on one host, and the confirmation comes last. */
function setProblems(attempts, used, plan) {
	const problems = [];
	const digests = new Map();
	for (const { name, result } of attempts) {
		const digest = createHash("sha256").update(JSON.stringify(result.lanes)).digest("hex");
		if (digests.has(digest))
			problems.push(`${name} holds the same samples as ${digests.get(digest)}`);
		digests.set(digest, name);
	}
	const byTime = [...attempts].sort(
		(left, right) => time(left.result.host.started) - time(right.result.host.started),
	);
	for (const [index, { name, session, attempt, result }] of byTime.entries()) {
		const previous = byTime[index - 1];
		if (previous && time(result.host.started) < time(previous.result.host.finished))
			problems.push(`${name} overlaps ${previous.name}`);
		const later = byTime.slice(index + 1);
		if (later.some((each) => each.session === session && each.attempt < attempt))
			problems.push(`${name} was recorded before an earlier attempt`);
		if (session === plan.confirmation && later.length > 0)
			problems.push(`${name} was recorded before ${later[0].name}`);
	}
	for (const key of IDENTITY)
		if (new Set(used.map(({ result }) => result.environment[key])).size > 1)
			problems.push(`the sessions differ in ${key}`);
	return problems;
}

/**
 * Reads and checks all evidence of one runtime. The last attempt of a session is the one judged.
 * An earlier attempt is only allowed when its own observations show a busy host.
 */
export function readEvidence(runtime, { plan, cases, cedar, directory = RESULTS }) {
	const problems = [];
	const sessions = {};
	const attempts = [];
	for (const session of [...plan.sessions, plan.confirmation]) {
		const files = attemptFiles(session, runtime, directory);
		if (files.some(({ attempt }, index) => attempt !== index + 1))
			problems.push(`${session}: attempts are not numbered from 1 without gaps`);
		if (session === plan.confirmation && files.length > 1)
			problems.push(`${session}: the confirmation is allowed once`);
		const read = files.map(({ name, attempt }) => {
			try {
				const result = parseResult(readText(`${directory}${name}`));
				const found = validateResult(result, { session, runtime, plan, cases, cedar });
				problems.push(...found.map((problem) => `${name}: ${problem}`));
				const idle = hostProblems(result).length === 0 && wasIdle(result, plan);
				return { name, session, attempt, result, idle, valid: found.length === 0 };
			} catch (error) {
				problems.push(`${name}: unreadable evidence, ${error.message}`);
				return { name, session, attempt, idle: false, valid: false };
			}
		});
		for (const { name, idle } of read.slice(0, -1))
			if (idle) problems.push(`${name}: a session from an idle host was replaced`);
		attempts.push(...read);
		if (read.length > 0) sessions[session] = { ...read.at(-1), earlier: read.slice(0, -1) };
	}
	if (sessions[plan.confirmation])
		for (const session of plan.sessions)
			if (!sessions[session]) problems.push(`${plan.confirmation}: ${session} was never recorded`);
	if (attempts.every(({ valid }) => valid))
		problems.push(...setProblems(attempts, Object.values(sessions), plan));
	return { problems, sessions };
}

/**
 * Chooses the file for a new session before anything is sampled, or throws. Recorded evidence is
 * never overwritten. `retry` records a further attempt, only when every earlier one had a busy host.
 */
export function reserveResult(
	session,
	runtime,
	{ plan, retry = false, allowBusy = false, directory = RESULTS },
) {
	const files = attemptFiles(session, runtime, directory);
	const recorded = (each) => attemptFiles(each, runtime, directory).length > 0;
	if (session === plan.confirmation) {
		const missing = plan.sessions.filter((each) => !recorded(each));
		if (missing.length > 0)
			throw new Error(`The confirmation needs ${missing.join(" and ")} for ${runtime} first`);
		if (files.length > 0) throw new Error(`${files[0].name} exists. The confirmation runs once`);
	} else if (recorded(plan.confirmation))
		throw new Error(`The ${runtime} confirmation is recorded, so no regular session can follow it`);
	if (files.length === 0) {
		if (retry) throw new Error(`${session}-${runtime} has no attempt to retry`);
		return `${directory}${session}-${runtime}.jsonl`;
	}
	if (!retry) throw new Error(`${files.at(-1).name} exists and is never overwritten. See --retry`);
	if (allowBusy) throw new Error("A retry needs an idle host, so it does not accept --allow-busy");
	for (const { name } of files) {
		const result = parseResult(readText(`${directory}${name}`));
		const problems = hostProblems(result);
		if (problems.length > 0) throw new Error(`${name}: ${problems.join(", ")}`);
		if (wasIdle(result, plan))
			throw new Error(`${name} was recorded on an idle host. Only the confirmation can follow it`);
	}
	return `${directory}${session}-${runtime}-attempt-${files.at(-1).attempt + 1}.jsonl`;
}
