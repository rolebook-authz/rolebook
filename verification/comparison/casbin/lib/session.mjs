/* global console, process */
// The order of one session: arguments, pins, runtime, host, parity, claim, samples, host.
import { sessionArguments } from "./arguments.mjs";
import { environment, hostSample, isIdle, runtime } from "./host.mjs";
import { readJson, ROOT, verifyPins } from "./pins.mjs";
import { checkSession, claimSession, FORMAT, methodDigest, rejections } from "./results.mjs";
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

/** `sample({ pairs, warmups })` takes the timed samples. The tests replace single steps. */
export async function runSession(kind, args, sample, steps = {}) {
	const step = { ...STEPS, ...steps };
	const plan = readJson(`${ROOT}plan.json`);
	const { session, pairs, warmups, out, allowBusyHost } = sessionArguments(args, plan);
	const pins = step.verifyPins();
	if (!plan.runtimes.includes(step.runtime))
		throw new Error(`${step.runtime} is outside the plan: ${plan.runtimes.join(", ")}`);
	const facts = step.environment(pins);
	const path = checkSession({ out, kind, session, environment: facts }, plan);
	const started = await step.hostSample();
	if (!allowBusyHost && !isIdle(started, plan.idleHost, facts.logicalCpus))
		throw new Error(`The host is not idle, nothing was timed: ${JSON.stringify(started)}`);
	const parity = await step.verifyParity(pins);
	const head = {
		format: FORMAT,
		kind,
		session,
		method: methodDigest(),
		pairs,
		warmups,
		hostCheckWaived: allowBusyHost,
		environment: facts,
		parity,
	};
	const finish = claimSession(path, head);
	const samples = await sample({ plan, pairs, warmups, log: step.log });
	const host = { started, finished: await step.hostSample() };
	const reasons = rejections({ ...head, host }, plan);
	finish({ host, accepted: reasons.length === 0, rejections: reasons, samples });
	step.log(`${step.runtime}, ${kind} ${session}: ${pairs} pairs, wrote ${path}`);
	step.log(reasons.length === 0 ? "accepted" : `not accepted: ${reasons.join("; ")}`);
}
