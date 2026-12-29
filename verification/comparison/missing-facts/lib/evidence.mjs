import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { ROOT } from "./pins.mjs";
import { VARIANTS } from "./variants.mjs";

export const RESULTS = `${ROOT}results/`;
const RUN_FILE = /^run-([1-9]\d*)\.jsonl$/;

/** The first line describes the run. Each other line is one answer. */
export const formatRun = ({ answers, ...header }) =>
	[
		header,
		...Object.entries(answers).flatMap(([form, byCase]) =>
			Object.entries(byCase).map(([name, answer]) => ({ form, case: name, ...answer })),
		),
	]
		.map((line) => `${JSON.stringify(line)}\n`)
		.join("");

export function parseRun(text) {
	const [header, ...rows] = text
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
	const answers = {};
	for (const { form, case: name, ...answer } of rows) {
		answers[form] ??= {};
		if (Object.hasOwn(answers[form], name)) throw new Error(`${form}/${name} is recorded twice`);
		answers[form][name] = answer;
	}
	return { ...header, answers };
}

/** Every recorded run, oldest first. */
export const loadRuns = () =>
	readdirSync(RESULTS)
		.filter((name) => RUN_FILE.test(name))
		.map((name) => ({
			...parseRun(readFileSync(`${RESULTS}${name}`, "utf8")),
			number: Number(RUN_FILE.exec(name)[1]),
		}))
		.sort((a, b) => a.number - b.number);

const sameKeys = (actual, expected) =>
	isDeepStrictEqual(Object.keys(actual ?? {}).sort(), [...expected].sort());

/** Why these answers cannot stand for the question: a gap, or a control that came out wrong. */
export function answerProblems(answers, { cases, controls }) {
	const ids = VARIANTS.map(({ id }) => id);
	if (!sameKeys(answers, ids)) return ["the answers do not cover exactly the listed forms"];
	return ids.flatMap((id) => {
		if (!sameKeys(answers[id], Object.keys(cases)))
			return [`${id}: the answers do not cover exactly the cases`];
		return Object.entries(controls)
			.filter(([name, expected]) => {
				const { decision, errors } = answers[id][name];
				return decision !== expected || errors.length > 0;
			})
			.map(([name, expected]) => {
				const { decision, errors } = answers[id][name];
				return `${id}: control ${name} must be ${expected} without errors, got ${decision} [${errors.join("; ")}]`;
			});
	});
}

/** Runs are numbered without a gap, and the latest one belongs to the current fixtures and harness. */
export function runProblems(runs, cases, pinsDigest) {
	if (runs.length === 0) return ["no run is recorded"];
	const problems = runs
		.filter(({ number }, index) => number !== index + 1)
		.map(({ number }) => `run-${number}.jsonl: a run before it is missing`);
	const latest = runs.at(-1);
	if (latest.pins !== pinsDigest)
		problems.push(
			`run-${latest.number}.jsonl was recorded with other pins. Record a new run with record.mjs`,
		);
	return [...problems, ...answerProblems(latest.answers, cases)];
}

/** Every difference between two observations. `checks` counts what was compared. */
export function compare(recorded, observed) {
	const failures = [];
	let checks = 0;
	const expect = (label, actual, expected) => {
		checks += 1;
		if (!isDeepStrictEqual(actual, expected))
			failures.push(
				`${label}: recorded ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
			);
	};
	expect("libraries", observed.libraries, recorded.libraries);
	expect("cedarValidator", observed.cedarValidator, recorded.cedarValidator);
	expect("forms", Object.keys(observed.answers).sort(), Object.keys(recorded.answers).sort());
	const keysOfBoth = (a, b) => new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
	// An answer that only one side has is a difference too.
	for (const id of keysOfBoth(recorded.answers, observed.answers)) {
		const [expected, actual] = [recorded.answers[id], observed.answers[id]];
		for (const name of keysOfBoth(expected, actual))
			expect(`${id}/${name}`, actual?.[name], expected?.[name]);
	}
	return { checks, failures };
}
