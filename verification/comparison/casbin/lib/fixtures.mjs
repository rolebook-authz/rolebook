import { readJson, readText, ROOT } from "./pins.mjs";

export const fixtureText = (name) => readText(`${ROOT}fixtures/${name}`);
export const fixtureJson = (name) => readJson(`${ROOT}fixtures/${name}`);

/** The two matchers every matched request runs on. They are equivalent and differ in term order. */
export const MATCHERS = ["guide-order", "equality-first"];
export const OUTCOMES = ["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"];

export const modelText = (name) => fixtureText(`${name}.conf`);
export const modelsOf = (name) =>
	Object.fromEntries(MATCHERS.map((matcher) => [matcher, modelText(`${name}.${matcher}`)]));

/** An array as a map by ID. A repeated ID would silently hide a case, so it is refused. */
export function uniqueById(label, entries) {
	const byId = new Map();
	for (const [id, value] of entries) {
		if (typeof id !== "string" || id === "") throw new Error(`${label}: an entry has no ID`);
		if (byId.has(id)) throw new Error(`${label}: duplicate ID ${id}`);
		byId.set(id, value);
	}
	if (byId.size === 0) throw new Error(`${label}: empty`);
	return byId;
}

function refuseDifference(label, actual, expected) {
	const missing = [...expected].filter((id) => !actual.has(id));
	const extra = [...actual].filter((id) => !expected.has(id));
	if (missing.length + extra.length > 0)
		throw new Error(`${label}: missing [${missing.join()}], extra [${extra.join()}]`);
}

/** Loads the hand-written cases. Requests and expected outcomes must name exactly the same IDs. */
export function loadCases() {
	const cases = fixtureJson("cases.json");
	const oracle = uniqueById("oracle", cases.oracle);
	for (const [id, outcome] of oracle)
		if (!OUTCOMES.includes(outcome)) throw new Error(`oracle ${id}: unknown outcome ${outcome}`);
	const requests = uniqueById(
		"requests",
		Object.entries(cases.worlds).flatMap(([worldId, world]) =>
			world.cases.map((request) => [request.id && `${worldId}/${request.id}`, request]),
		),
	);
	refuseDifference("oracle", new Set(oracle.keys()), new Set(requests.keys()));
	const worlds = Object.entries(cases.worlds).map(([id, world]) => ({
		id,
		family: world.family,
		policy: fixtureJson(`${id}.rolebook.json`),
		assignments: world.assignments,
		models: modelsOf(world.models),
		rows: fixtureText(`${id}.csv`),
		format: world.request,
		cases: world.cases.map((request) => ({ request, expect: oracle.get(`${id}/${request.id}`) })),
	}));
	uniqueById(
		"loops",
		cases.loops.map((loop) => [loop.id, loop]),
	);
	const loops = cases.loops.map((loop) => {
		if (!Number.isInteger(loop.count) || loop.count < 1 || loop.cycle.length === 0)
			throw new Error(`loop ${loop.id}: must have at least one item`);
		const world = worlds.find(({ id }) => id === loop.world);
		const byId = new Map(world.cases.map((each) => [each.request.id, each]));
		const items = Array.from({ length: loop.count }, (_, index) => {
			const each = byId.get(loop.cycle[index % loop.cycle.length]);
			if (!each) throw new Error(`loop ${loop.id}: unknown case`);
			// Items are distinct rows. Permissions are all asked about the same row.
			if (world.format !== "abac") return each;
			return { ...each, request: { ...each.request, object: `item-${index}` } };
		});
		return { id: loop.id, world, items };
	});
	return { ...cases, worlds, loops };
}
