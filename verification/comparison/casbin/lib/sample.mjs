// How samples are taken. The clock and the engines are passed in, so the tests need no wall clock.
import { isDeepStrictEqual } from "node:util";

export const ARMS = ["main", "control-1", "control-2"];

const LOADERS = {
	rolebook: () => import("./timed-rolebook.mjs"),
	casbin: () => import("./timed-casbin.mjs"),
};

/** Loads only the engine that a variant names. `loaded` runs between loading it and loading the policy. */
export async function prepareVariant(variant, world, loaded = () => {}) {
	const [engine, ...method] = variant.split("/");
	if (!Object.hasOwn(LOADERS, engine)) throw new Error(`unknown engine ${engine}`);
	const { prepare } = await LOADERS[engine]();
	loaded();
	return prepare(world, method.join("/"));
}

/** Refuses any other answer than the expected one. An exception is not caught and ends the session. */
export function verifyAnswer(engine, answer, { id, expect }) {
	const [actual, expected] = [engine.read(answer), engine.expected(expect)];
	if (!isDeepStrictEqual(actual, expected))
		throw new Error(`${id}: a timed operation answered ${actual} instead of ${expected}`);
}

/** Alternates which variant runs first, and runs each variant twice more against itself. */
export function schedule(variants, iteration) {
	const even = iteration % 2 === 0;
	const order = even ? variants : [...variants].reverse();
	const controls = even ? ["control-1", "control-2"] : ["control-2", "control-1"];
	return [
		...order.map((variant) => [variant, "main"]),
		...order.flatMap((variant) => controls.map((arm) => [variant, arm])),
	];
}

/** Warms every variant up, then keeps every observation of every pair. */
export async function sampleArms({ variants, pairs, warmups, observe }) {
	const arms = Object.fromEntries(
		variants.map((variant) => [variant, Object.fromEntries(ARMS.map((arm) => [arm, []]))]),
	);
	for (let warmup = 0; warmup < warmups; warmup += 1)
		for (const variant of variants) await observe(variant);
	for (let iteration = 0; iteration < pairs; iteration += 1)
		for (const [variant, arm] of schedule(variants, iteration))
			arms[variant][arm].push(await observe(variant));
	return arms;
}

/**
 * One observation in whole nanoseconds: a pass timed as a whole, then a pass that times each operation.
 * Both passes get new inputs, built before the clock starts. Only an asynchronous method is awaited. The
 * answers are read and verified after the last clock reading.
 */
export async function observeRun(engine, { cases, caseOrder }, now) {
	const byId = new Map(cases.map((each) => [each.id, each]));
	const inputs = () => caseOrder.map((id) => engine.input(byId.get(id).requests));
	const count = caseOrder.length;
	const [whole, each] = [inputs(), inputs()];
	const answers = [[], []];
	const operationsNs = [];
	const from = now();
	if (engine.async) for (const input of whole) answers[0].push(await engine.call(input));
	else for (const input of whole) answers[0].push(engine.call(input));
	const runNs = Number(now() - from);
	for (const input of each) {
		const start = now();
		const answer = engine.async ? await engine.call(input) : engine.call(input);
		const end = now();
		operationsNs.push(Number(end - start));
		answers[1].push(answer);
	}
	for (const pass of answers)
		for (let index = 0; index < count; index += 1)
			verifyAnswer(engine, pass[index], byId.get(caseOrder[index]));
	return { runNs, operationsNs };
}

/** One cold start: load the engine, load the policy, then build and answer the first request. */
export async function coldStart({ variant, world, first, now, prepare = prepareVariant }) {
	const from = now();
	let loaded;
	const engine = await prepare(variant, world, () => {
		loaded = now();
	});
	const ready = now();
	const input = engine.input(first.requests);
	const answer = engine.async ? await engine.call(input) : engine.call(input);
	const answered = now();
	verifyAnswer(engine, answer, first);
	return {
		loadNs: Number(loaded - from),
		policyNs: Number(ready - loaded),
		firstDecisionNs: Number(answered - ready),
		startupNs: Number(answered - from),
	};
}
