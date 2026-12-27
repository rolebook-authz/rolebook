/* global console, process */
// The order of one session: arguments, pins, runtime, lock, host, parity, claim, samples, host, pins again.
import { sessionArguments } from "./arguments.mjs";
import { environment, hostSample, isIdle, runtime } from "./host.mjs";
import { readJson, ROOT, verifyPins } from "./pins.mjs";
import {
	checkSession,
	claimSession,
	factDifferences,
	FORMAT,
	lockDirectory,
	methodDigest,
	rejections,
} from "./results.mjs";
import { expectedParity } from "./workloads.mjs";

export const now = () => process.hrtime.bigint();

/** Runs every parity check on both engines and returns the counts. Any mismatch throws. */
export async function verifyParity(pins) {
	// Loaded only after the pins were verified, so no unverified engine decides anything.
	const { ledgerCases, matchedCases, scalingCases } = await import("./parity.mjs");
	const tallies = {
		matched: await matchedCases(),
		scaling: await scalingCases(pins.scaling),
		ledger: await ledgerCases(),
	};
	const failures = Object.values(tallies).flatMap((tally) => tally.failures);
	if (failures.length > 0)
		throw new Error(`Parity failed, nothing was timed:\n${failures.join("\n")}`);
	const counts = Object.fromEntries(
		Object.entries(tallies).map(([name, { checks }]) => [
			name,
			Object.values(checks).reduce((sum, count) => sum + count, 0),
		]),
	);
	if (JSON.stringify(counts) !== JSON.stringify(expectedParity()))
		throw new Error(`Parity was incomplete, nothing was timed: ${JSON.stringify(counts)}`);
	return counts;
}

const STEPS = { runtime, verifyPins, verifyParity, hostSample, environment, log: console.log };

/**
 * Compares the pins, the build and the source after the samples with those before them. A difference
 * throws, so the claimed file stays unfinished and can never be accepted.
 */
function refuseDrift(step, before) {
	const changed = "The session stays unfinished, because something changed while it ran";
	let pins;
	try {
		pins = step.verifyPins();
	} catch (error) {
		throw new Error(`${changed}. ${error.message}`, { cause: error });
	}
	const differences = factDifferences(before.environment, step.environment(pins));
	if (methodDigest() !== before.method) differences.unshift("pins.json");
	if (differences.length > 0) throw new Error(`${changed}: ${differences.join(", ")}`);
}

/** `sample({ pairs, warmups })` takes the timed samples. The tests replace single steps. */
export async function runSession(kind, args, sample, steps = {}) {
	const step = { ...STEPS, ...steps };
	const plan = readJson(`${ROOT}plan.json`);
	const { session, pairs, warmups, out, allowBusyHost } = sessionArguments(args, plan);
	const pins = step.verifyPins();
	if (!plan.runtimes.includes(step.runtime))
		throw new Error(`${step.runtime} is outside the plan: ${plan.runtimes.join(", ")}`);
	const facts = step.environment(pins);
	const method = methodDigest();
	const check = () => checkSession({ out, kind, session, environment: facts, method }, plan);
	check();
	// Held from here to the end, so a second session cannot even run its parity checks beside this one.
	const unlock = lockDirectory(out);
	try {
		const started = await step.hostSample();
		if (!allowBusyHost && !isIdle(started, plan.idleHost, facts.logicalCpus))
			throw new Error(`The host is not idle, nothing was timed: ${JSON.stringify(started)}`);
		const parity = await step.verifyParity(pins);
		const head = {
			format: FORMAT,
			kind,
			session,
			method,
			pairs,
			warmups,
			hostCheckWaived: allowBusyHost,
			environment: facts,
			parity,
		};
		// Files may have changed during the host check and the parity run.
		const path = check();
		const finish = claimSession(path, head);
		const samples = await sample({ plan, pairs, warmups, log: step.log });
		const host = { started, finished: await step.hostSample() };
		refuseDrift(step, head);
		const reasons = rejections({ ...head, host }, plan);
		finish({ host, accepted: reasons.length === 0, rejections: reasons, samples });
		step.log(`${step.runtime}, ${kind} ${session}: ${pairs} pairs, wrote ${path}`);
		step.log(reasons.length === 0 ? "accepted" : `not accepted: ${reasons.join("; ")}`);
	} finally {
		unlock();
	}
}
