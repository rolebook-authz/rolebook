// The format of a session file and its comparison with the frozen matrix. Loads no engine.
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { plannedSizes } from "./arguments.mjs";
import { isCount, isIdle, isLoad, isShare, isWindows } from "./host.mjs";
import { digest, readJson, ROOT, sha256 } from "./pins.mjs";
import { ARMS } from "./sample.mjs";
import { summarize } from "./stats.mjs";
import { expectedParity, planColdStarts, planWorkloads } from "./workloads.mjs";

export const FORMAT = 1;
export const KINDS = ["measure", "cold"];
/** `pins.json` covers the plan, the fixtures and every script, so its digest names the whole method. */
export const methodDigest = () => sha256(`${ROOT}pins.json`);
export const runtimeName = (runtime) => runtime.split(" ")[0];
export const fileName = (kind, session, runtime) =>
	`${kind}-${session}-${runtimeName(runtime)}.json`;

/** Exists in an output directory only while a session is being recorded there. */
export const LOCK = ".recording.lock";

/** What every session of one kind must contain. */
export const matrixOf = (kind, plan) =>
	(kind === "cold" ? planColdStarts(plan) : planWorkloads(plan)).map((each) => ({
		id: each.id,
		kind: each.kind,
		caseOrder: each.caseOrder,
		variants: plan.variants[each.kind],
	}));

/** Why a complete session supports no comparison. A session is accepted when this list is empty. */
export function rejections({ session, pairs, warmups, hostCheckWaived, host, environment }, plan) {
	const planned = plannedSizes(plan, session);
	const reasons = [];
	if (hostCheckWaived !== false) reasons.push("the idle host check was waived");
	for (const [name, sample] of Object.entries(host))
		if (!isIdle(sample, plan.idleHost, environment.logicalCpus))
			reasons.push(`the host was not idle when the session ${name}`);
	if (pairs !== planned.pairs) reasons.push(`${pairs} pairs instead of ${planned.pairs}`);
	if (warmups !== planned.warmups) reasons.push(`${warmups} warmups instead of ${planned.warmups}`);
	if (environment.rolebookSourceClean !== true)
		reasons.push("the Rolebook source had local changes");
	return reasons;
}

const isAmount = (value) => Number.isSafeInteger(value) && value >= 0;
const OBSERVATION = {
	measure: ({ runNs, operationsNs }, { caseOrder }) =>
		isAmount(runNs) &&
		runNs > 0 &&
		Array.isArray(operationsNs) &&
		operationsNs.length === caseOrder.length &&
		operationsNs.every(isAmount),
	cold: ({ loadNs, policyNs, firstDecisionNs, startupNs }) =>
		[loadNs, policyNs, firstDecisionNs].every(isAmount) &&
		startupNs > 0 &&
		startupNs === loadNs + policyNs + firstDecisionNs,
};

/** Exactly what `toISOString` writes. Runtimes may read any other text differently. */
const isTimestamp = (value) =>
	typeof value === "string" &&
	Number.isFinite(Date.parse(value)) &&
	new Date(value).toISOString() === value;
const isHostSample = (sample) =>
	isTimestamp(sample?.at) &&
	isShare(sample.idleCpu) &&
	(sample.load === null || isLoad(sample.load));

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isFlag = (value) => typeof value === "boolean";
const isObjectId = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
/** Every fact of `environment()` and its only accepted form. */
const FACTS = {
	runtime: isText,
	casbin: isText,
	os: isText,
	cpu: isText,
	logicalCpus: isCount,
	memoryGiB: isCount,
	rolebookCommit: isObjectId,
	rolebookSourceTree: isObjectId,
	rolebookSourceClean: isFlag,
	rolebookBuildSha256: isSha256,
	nodeOptionsSet: isFlag,
	execArgvNonEmpty: isFlag,
};
export const factDifferences = (left, right) =>
	Object.keys(FACTS).filter((name) => left?.[name] !== right?.[name]);
/**
 * The build and host facts in which two sessions differ. The commit may differ, the source may not. A
 * source with local changes is a rejection of its own.
 */
export const identityDifferences = (left, right) =>
	factDifferences(left, right).filter(
		(name) => name !== "rolebookCommit" && name !== "rolebookSourceClean",
	);

/** Compares one session with the frozen matrix. Returns every problem, or an empty list. */
export function validateSession(result, { kind, session, runtime, plan, pins, matrix, method }) {
	if (result?.format !== FORMAT) return ["it has an unknown format"];
	if (result.status !== "finished") return ["it was started and never finished"];
	const problems = [];
	const expect = (valid, problem) => {
		if (!valid) problems.push(problem);
	};
	const { environment, host, samples } = result;
	expect(result.kind === kind && result.session === session, "its name and its content differ");
	expect(result.method === method, "it was recorded with other pins, another plan or other code");
	expect(environment?.runtime === runtime, `it was recorded on ${environment?.runtime}`);
	expect(
		environment?.casbin === pins.packages.casbin.version,
		`it was recorded with Casbin ${environment?.casbin}`,
	);
	for (const [name, isValid] of Object.entries(FACTS))
		expect(isValid(environment?.[name]), `${name} is missing or malformed`);
	expect(
		isDeepStrictEqual(result.parity, expectedParity()),
		"its parity run was not the complete one",
	);
	expect(isCount(result.pairs), "the number of pairs is missing");
	expect(isAmount(result.warmups), "the number of warmups is missing or malformed");
	expect(isFlag(result.hostCheckWaived), "hostCheckWaived is missing or malformed");
	const observed = isHostSample(host?.started) && isHostSample(host?.finished);
	expect(
		observed && Date.parse(host.started.at) < Date.parse(host.finished.at),
		"the host observations are missing or malformed",
	);
	expect(
		!observed ||
			!isWindows(environment?.os) ||
			[host.started, host.finished].every(({ load }) => load === null),
		"it holds a load average, and Windows has none",
	);
	if (problems.length > 0) return problems;

	// The stored flag is never trusted, only compared.
	const reasons = rejections(result, plan);
	expect(
		result.accepted === (reasons.length === 0) && isDeepStrictEqual(result.rejections, reasons),
		"its stored acceptance does not follow from its own observations",
	);
	const sameNames = (value, names) =>
		isDeepStrictEqual(Object.keys(value ?? {}).sort(), [...names].sort());
	expect(
		sameNames(
			samples,
			matrix.map(({ id }) => id),
		),
		"its workloads are not the planned ones",
	);
	for (const workload of matrix) {
		const { arms, caseOrder } = samples?.[workload.id] ?? {};
		expect(
			isDeepStrictEqual(caseOrder, workload.caseOrder),
			`${workload.id}: the cases or their weights differ`,
		);
		if (!sameNames(arms, workload.variants)) {
			problems.push(`${workload.id}: the variants are not the planned ones`);
			continue;
		}
		for (const variant of workload.variants)
			expect(
				sameNames(arms[variant], ARMS) &&
					ARMS.every(
						(arm) =>
							arms[variant][arm].length === result.pairs &&
							arms[variant][arm].every((each) => OBSERVATION[kind](each, workload)),
					),
				`${workload.id}: ${variant} has missing or malformed observations`,
			);
	}
	return problems;
}

/** Every recorded session of one runtime and kind, finished or not, as pairs of name and content. */
function earlierSessions(directory, kind, runtime, plan) {
	return [...plan.sessions, plan.confirmation]
		.map((session) => [session, join(directory, fileName(kind, session, runtime))])
		.filter(([, path]) => existsSync(path))
		.map(([session, path]) => [session, readJson(path)]);
}

/** Refuses, before anything is sampled, a session that could never be used. */
export function checkSession({ out, kind, session, environment, method }, plan) {
	const { runtime } = environment;
	const path = join(out, fileName(kind, session, runtime));
	if (existsSync(path)) throw new Error(`${path} exists. A session is recorded once`);
	const earlier = earlierSessions(out, kind, runtime, plan);
	for (const [name, each] of earlier) {
		if (each?.status !== "finished")
			throw new Error(`${name} is still running or was interrupted. Use a new directory`);
		if (each.method !== method)
			throw new Error(`${name} was recorded with other pins, another plan or other code`);
		const differences = identityDifferences(each.environment, environment);
		if (differences.length > 0)
			throw new Error(`${name} was recorded with another ${differences.join(", ")}`);
	}
	if (session === plan.confirmation && earlier.length < plan.sessions.length)
		throw new Error(`The confirmation needs ${plan.sessions.join(" and ")} first`);
	return path;
}

/**
 * Lets one session at a time record in a directory, whatever its name, kind or runtime. Creating the
 * lock is atomic, so of two simultaneous attempts one is refused. Returns the function that removes it.
 */
export function lockDirectory(directory) {
	const path = join(directory, LOCK);
	mkdirSync(directory, { recursive: true });
	try {
		writeFileSync(path, "", { flag: "wx" });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		throw new Error(
			`${path} exists. Another session is running there or was interrupted. Wait for it, or use a new directory`,
			{ cause: error },
		);
	}
	return () => {
		try {
			unlinkSync(path);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	};
}

/**
 * Creates the file before the first sample and never replaces an existing one. An interrupted session
 * therefore leaves a trace that the report shows.
 */
export function claimSession(path, head) {
	writeFileSync(path, `${JSON.stringify({ ...head, status: "started" })}\n`, { flag: "wx" });
	return (result) =>
		writeFileSync(path, `${JSON.stringify({ ...head, status: "finished", ...result })}\n`);
}

const FIELDS = {
	measure: ["runNs", "operationsNs"],
	cold: ["loadNs", "policyNs", "firstDecisionNs", "startupNs"],
};
/**
 * The digest of validated samples, read in the order of the plan. The order of the keys in a file, or a
 * key that is not part of an observation, therefore cannot hide a copy.
 */
const samplesDigest = (kind, samples, matrix) =>
	digest(
		JSON.stringify(
			matrix.map(({ id, variants }) =>
				variants.map((variant) =>
					ARMS.map((arm) =>
						samples[id].arms[variant][arm].map((each) => FIELDS[kind].map((name) => each[name])),
					),
				),
			),
		),
	);

/** Sessions are independent only when they ran one after the other, the confirmation last. */
function orderProblems(recorded, plan) {
	const spans = recorded.map(({ session, host }) => ({
		session,
		from: Date.parse(host.started.at),
		to: Date.parse(host.finished.at),
	}));
	return spans.flatMap((later, index) =>
		spans.slice(0, index).flatMap((earlier) => {
			if (later.session === plan.confirmation)
				return later.from > earlier.to
					? []
					: [`${later.session} did not start after ${earlier.session} had finished`];
			return later.from > earlier.to || earlier.from > later.to
				? []
				: [`${earlier.session} and ${later.session} overlap in time`];
		}),
	);
}

/** Reads every session in a directory, for one entry per runtime and kind. */
export function readEvidence(directory, { plan, pins, method }) {
	const names = [...plan.sessions, plan.confirmation];
	const files = readdirSync(directory).filter((name) => ![".DS_Store", LOCK].includes(name));
	const known = new Set();
	const evidence = [];
	for (const runtime of plan.runtimes)
		for (const kind of KINDS) {
			const matrix = matrixOf(kind, plan);
			const problems = [];
			const recorded = [];
			for (const session of names) {
				const name = fileName(kind, session, runtime);
				known.add(name);
				if (!files.includes(name)) continue;
				const context = { kind, session, runtime, plan, pins, matrix, method };
				let result;
				let found;
				try {
					result = readJson(join(directory, name));
					found = validateSession(result, context);
				} catch (error) {
					found = [`it is malformed (${error.constructor.name})`];
				}
				problems.push(...found.map((problem) => `${name}: ${problem}`));
				if (found.length === 0) recorded.push(result);
			}
			const [first, ...others] = recorded;
			for (const other of others) {
				const differences = identityDifferences(first.environment, other.environment);
				if (differences.length > 0)
					problems.push(
						`${first.session} and ${other.session} differ in ${differences.join(", ")}`,
					);
			}
			problems.push(...orderProblems(recorded, plan));
			const copies = new Set(recorded.map(({ samples }) => samplesDigest(kind, samples, matrix)));
			if (copies.size < recorded.length) problems.push("two sessions hold the same samples");
			evidence.push({
				runtime,
				kind,
				matrix,
				problems,
				sessions: Object.fromEntries(
					recorded.map(({ samples, ...head }) => [
						head.session,
						{ ...head, summaries: summarizeSamples(kind, samples, matrix) },
					]),
				),
			});
		}
	const unexpected = files.filter((name) => !known.has(name));
	if (unexpected.length > 0) throw new Error(`Unexpected files: ${unexpected.join(", ")}`);
	if (files.length === 0) throw new Error(`${directory} holds no session`);
	return evidence;
}

const summarizeSamples = (kind, samples, matrix) =>
	Object.fromEntries(
		matrix.map((workload) => [
			workload.id,
			Object.fromEntries(
				workload.variants.map((variant) => [
					variant,
					summarize(kind, samples[workload.id].arms[variant], workload),
				]),
			),
		]),
	);
