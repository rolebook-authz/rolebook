// The timed workloads of plan.json, built from the same fixtures that parity checks. Loads no engine.
import { fixtureJson, loadCases, modelsOf } from "./fixtures.mjs";
import { buildWorld } from "./scaling.mjs";

const one = ({ request, expect }) => ({ id: request.id, requests: [request], expect: [expect] });

/** Every workload of the plan: its world, its cases, and the case of each operation of one run. */
export function planWorkloads(plan) {
	const { worlds, loops } = loadCases();
	const manifest = fixtureJson("scaling.json");
	const find = (label, list, id) => {
		const found = list.find((each) => each.id === id);
		if (!found) throw new Error(`plan.json names an unknown ${label}: ${id}`);
		return found;
	};
	const workload = (group, kind, id, world, cases) => ({
		id,
		kind,
		world,
		cases,
		caseOrder: Array.from({ length: plan.roundsPerRun[group] }, () =>
			cases.map((each) => each.id),
		).flat(),
	});
	return [
		...plan.workloads.matched.map((id) => {
			const world = find("matched world", worlds, id);
			return workload("matched", "single", id, world, world.cases.map(one));
		}),
		...plan.workloads.lists.map((id) => {
			const { world, items } = find("ordered list", loops, id);
			const list = {
				id,
				requests: items.map(({ request }) => request),
				expect: items.map(({ expect }) => expect),
			};
			return workload("lists", "list", id, world, [list]);
		}),
		...plan.workloads.scaling.map((id) => {
			const world = {
				...buildWorld(manifest, find("scaling world", manifest.worlds, id)),
				models: modelsOf(manifest.models),
			};
			return workload("scaling", "single", id, world, world.cases.map(one));
		}),
	];
}

/** The cold starts of the plan: one world and the one request that is asked first. */
export function planColdStarts(plan) {
	const workloads = planWorkloads(plan);
	return Object.entries(plan.cold).map(([id, caseId]) => {
		const { world, cases } = workloads.find((each) => each.id === id) ?? {};
		const first = cases?.find((each) => each.id === caseId);
		if (!first) throw new Error(`plan.json names an unknown cold start: ${id}, ${caseId}`);
		return { id, kind: "single", world, first };
	});
}

/** The number of parity checks the frozen fixtures ask for. */
export function expectedParity() {
	const sum = (counts) => Object.values(counts).reduce((total, count) => total + count, 0);
	return Object.fromEntries(
		[
			["matched", "cases.json"],
			["scaling", "scaling.json"],
			["ledger", "ledger.json"],
		].map(([name, file]) => [name, sum(fixtureJson(file).expectedChecks)]),
	);
}
