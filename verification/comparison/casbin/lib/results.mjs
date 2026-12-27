// The format of a session file and its comparison with the frozen matrix. Loads no engine.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { plannedSizes } from "./arguments.mjs";
import { isIdle } from "./host.mjs";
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

const isHostSample = (sample) =>
	Number.isFinite(Date.parse(sample?.at)) &&
	sample.idleCpu >= 0 &&
	sample.idleCpu <= 1 &&
	(sample.load === null ||
		(Array.isArray(sample.load) &&
			sample.load.length === 3 &&
			sample.load.every((value) => Number.isFinite(value) && value >= 0)));

const FACTS = [
	"runtime",
	"casbin",
	"os",
	"cpu",
	"logicalCpus",
	"memoryGiB",
	"rolebookSourceTree",
	"rolebookBuildSha256",
];
/** The build and host facts in which two sessions differ. The commit may differ, the source may not. */
export const identityDifferences = (left, right) =>
	FACTS.filter((name) => left[name] !== right[name]);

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
	for (const name of FACTS)
		expect(["string", "number"].includes(typeof environment?.[name]), `${name} is missing`);
	expect(
		isDeepStrictEqual(result.parity, expectedParity()),
		"its parity run was not the complete one",
	);
	expect(Number.isSafeInteger(result.pairs) && result.pairs > 0, "the number of pairs is missing");
	const observed = isHostSample(host?.started) && isHostSample(host?.finished);
	expect(
		observed && Date.parse(host.started.at) < Date.parse(host.finished.at),
		"the host observations are missing or malformed",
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

/** The finished regular sessions that a new one has to agree with. */
function earlierSessions(directory, kind, runtime, plan) {
	return plan.sessions
		.map((session) => join(directory, fileName(kind, session, runtime)))
		.filter((path) => existsSync(path))
		.map((path) => readJson(path));
}

/** Refuses, before anything is sampled, a session that could never be used. */
export function checkSession({ out, kind, session, environment }, plan) {
	const { runtime } = environment;
	const path = join(out, fileName(kind, session, runtime));
	if (existsSync(path)) throw new Error(`${path} exists. A session is recorded once`);
	const earlier = earlierSessions(out, kind, runtime, plan);
	const finished = earlier.filter(({ status }) => status === "finished");
	if (session === plan.confirmation && finished.length < plan.sessions.length)
		throw new Error(`The confirmation needs ${plan.sessions.join(" and ")} first`);
	for (const each of finished) {
		const differences = identityDifferences(each.environment, environment);
		if (differences.length > 0)
			throw new Error(`${each.session} was recorded with another ${differences.join(", ")}`);
	}
	return path;
}

/**
 * Creates the file before the first sample and never replaces an existing one. An interrupted session
 * therefore leaves a trace that the report shows.
 */
export function claimSession(path, head) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...head, status: "started" })}\n`, { flag: "wx" });
	return (result) =>
		writeFileSync(path, `${JSON.stringify({ ...head, status: "finished", ...result })}\n`);
}

/** Reads every session in a directory, for one entry per runtime and kind. */
export function readEvidence(directory, { plan, pins, method }) {
	const names = [...plan.sessions, plan.confirmation];
	const files = readdirSync(directory).filter((name) => name !== ".DS_Store");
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
			const copies = new Set(recorded.map(({ samples }) => digest(JSON.stringify(samples))));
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
