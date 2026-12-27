import { configure, createEnforcer, isSync, ORDERED, SINGLE } from "./casbin.mjs";
import {
	fixtureJson,
	fixtureText,
	loadCases,
	MATCHERS,
	modelsOf,
	modelText,
	OUTCOMES,
	uniqueById,
} from "./fixtures.mjs";
import { casbinRequest, loadRow, settle } from "./records.mjs";
import { definePolicy, rolebookArms, rolebookRaw } from "./rolebook.mjs";
import { buildWorld, limitPolicy, realized, worldDigest } from "./scaling.mjs";

/** Counts checks by group and keeps every mismatch. It never stops at the first one. */
export function createTally() {
	const checks = {};
	const failures = [];
	return {
		checks,
		failures,
		expectEqual(group, label, actual, expected) {
			checks[group] = (checks[group] ?? 0) + 1;
			if (actual !== expected)
				failures.push(`${group}/${label}: expected ${expected}, got ${actual}`);
		},
		/** The fixture states how many checks each group has, so a loop that ran empty fails. */
		expectCounts(expected) {
			for (const group of new Set([...Object.keys(expected), ...Object.keys(checks)]))
				if (!expected[group] || checks[group] !== expected[group])
					failures.push(`${group}: expected ${expected[group]} checks, ran ${checks[group] ?? 0}`);
		},
	};
}

/** Casbin answers with a boolean. Only an expected allow is `true`. */
const booleanOf = (outcome) => {
	if (!OUTCOMES.includes(outcome)) throw new Error(`unknown outcome ${outcome}`);
	return String(outcome === "ALLOWED");
};

async function enforcersOf({ models, rows }) {
	const enforcers = {};
	for (const matcher of MATCHERS) enforcers[matcher] = await createEnforcer(models[matcher], rows);
	return enforcers;
}

function compareList(tally, group, label, actual, expected) {
	tally.expectEqual(group, `${label}/length`, actual.length, expected.length);
	for (const [index, value] of expected.entries())
		tally.expectEqual(group, `${label}/${index}`, actual[index], value);
}

async function compareOrdered(tally, group, label, world, items, arms, enforcers) {
	const requests = items.map(({ request }) => request);
	for (const { variant, ordered } of arms)
		compareList(
			tally,
			group,
			`${label}/${variant}`,
			ordered(requests),
			items.map(({ expect }) => expect),
		);
	await compareCasbinOrdered(tally, group, label, world, items, enforcers);
}

async function compareCasbinOrdered(tally, group, label, world, items, enforcers) {
	const list = items.map(({ request }) => casbinRequest(world.format, request));
	for (const matcher of MATCHERS)
		for (const [arm, run] of Object.entries(ORDERED))
			compareList(
				tally,
				group,
				`${label}/casbin/${matcher}/${arm}`,
				await run(enforcers[matcher], list),
				items.map(({ expect }) => booleanOf(expect)),
			);
}

/** Every request of one world on every arm of both engines, one at a time and as one Casbin list. */
async function compareWorld(tally, group, world) {
	const arms = rolebookArms(world.policy, world.assignments);
	const enforcers = await enforcersOf(world);
	for (const { request, expect } of world.cases) {
		const label = `${world.id}/${request.id}`;
		for (const { variant, single } of arms)
			for (const [arm, run] of Object.entries(single))
				tally.expectEqual(group, `${label}/${variant}/${arm}`, run(request), expect);
		const args = casbinRequest(world.format, request);
		for (const matcher of MATCHERS)
			for (const [arm, run] of Object.entries(SINGLE))
				tally.expectEqual(
					group,
					`${label}/casbin/${matcher}/${arm}`,
					await run(enforcers[matcher], args),
					booleanOf(expect),
				);
	}
	await compareCasbinOrdered(tally, group, world.id, world, world.cases, enforcers);
	return enforcers;
}

/** Revoke, grant again and reset. A decision or link left over from an earlier step shows up here. */
async function compareRevocation(tally, world, { user, tenant, object, links, steps }) {
	const group = "revocation";
	const base = { user, tenant, type: "report", object };
	const rowsOf = async (enforcer) =>
		(await enforcer.getGroupingPolicy())
			.map((row) => row.join())
			.sort()
			.join(";");
	const fresh = async () => {
		const enforcers = await enforcersOf(world);
		for (const enforcer of Object.values(enforcers)) enforcer.enableAutoSave(false);
		return enforcers;
	};
	const pristine = await fresh();
	const original = await rowsOf(pristine[MATCHERS[0]]);
	let enforcers = await fresh();
	let assignments = world.assignments;
	for (const step of uniqueById(
		"revocation",
		steps.map((each) => [each.id, each]),
	).values()) {
		const role = step.add ?? step.remove;
		const isRow = (row) => row.user === user && row.scope.tenant === tenant && row.role === role;
		if (step.reset) {
			enforcers = await fresh();
			assignments = world.assignments;
		} else if (step.add) assignments = [...assignments, world.assignments.find(isRow)];
		else if (step.remove) assignments = assignments.filter((row) => !isRow(row));
		for (const matcher of MATCHERS) {
			const enforcer = enforcers[matcher];
			if (role !== undefined) {
				const method = step.add ? "addGroupingPolicy" : "removeGroupingPolicy";
				tally.expectEqual(
					group,
					`${step.id}/casbin/${matcher}/${method}`,
					await enforcer[method](...links[role]),
					true,
				);
			}
			// Only the granted, regranted and reset states hold the original links again.
			tally.expectEqual(
				group,
				`${step.id}/casbin/${matcher}/links-restored`,
				(await rowsOf(enforcer)) === original,
				!step.remove,
			);
		}
		for (const action of ["read", "edit"]) {
			const request = { ...base, action };
			const label = `${step.id}/${action}`;
			for (const { variant, single } of rolebookArms(world.policy, assignments))
				for (const [arm, run] of Object.entries(single))
					tally.expectEqual(group, `${label}/${variant}/${arm}`, run(request), step[action]);
			const args = casbinRequest(world.format, request);
			for (const matcher of MATCHERS)
				for (const [arm, run] of Object.entries(SINGLE))
					tally.expectEqual(
						group,
						`${label}/casbin/${matcher}/${arm}`,
						await run(enforcers[matcher], args),
						booleanOf(step[action]),
					);
		}
	}
	// An enforcer that was never changed keeps its links while others change theirs.
	for (const matcher of MATCHERS)
		tally.expectEqual(
			group,
			`pristine/casbin/${matcher}`,
			await rowsOf(pristine[matcher]),
			original,
		);
}

/** The hand-written families, the ordered loops, the tenant check and the revocation steps. */
export async function matchedCases(cases = loadCases()) {
	const tally = createTally();
	for (const world of cases.worlds) await compareWorld(tally, world.family, world);
	for (const { id, world, items } of cases.loops)
		await compareOrdered(
			tally,
			"loops",
			id,
			world,
			items,
			rolebookArms(world.policy, world.assignments),
			await enforcersOf(world),
		);
	const { rows, cases: gate } = cases.tenantGate;
	for (const { session, key, expect, id } of uniqueById(
		"tenantGate",
		gate.map((each) => [each.id, each]),
	).values())
		tally.expectEqual("tenant-gate", id, loadRow(rows, session, key), expect);
	const { world, ...revocation } = cases.revocation;
	await compareRevocation(
		tally,
		cases.worlds.find(({ id }) => id === world),
		revocation,
	);
	tally.expectCounts(cases.expectedChecks);
	return tally;
}

/** The generated worlds. Their real sizes are checked before their decisions. */
export async function scalingCases(digests, manifest = fixtureJson("scaling.json")) {
	const tally = createTally();
	const models = modelsOf(manifest.models);
	const specs = uniqueById(
		"scaling",
		manifest.worlds.map((spec) => [spec.id, spec]),
	);
	tally.expectEqual("sizes", "pinned-worlds", Object.keys(digests).length, specs.size);
	for (const [id, spec] of specs) {
		const world = { ...buildWorld(manifest, spec), models };
		tally.expectEqual("sizes", `${id}/digest`, worldDigest(world), digests[id]);
		const group = spec.inherited ? "inherited-closure" : "matrix";
		const enforcers = await compareWorld(tally, group, world);
		for (const matcher of MATCHERS) {
			const counts = realized(spec, world, {
				policyRows: (await enforcers[matcher].getPolicy()).length,
				groupingRows: (await enforcers[matcher].getGroupingPolicy()).length,
			});
			for (const [name, count] of Object.entries(counts))
				tally.expectEqual("sizes", `${id}/${matcher}/${name}`, String(count), String(spec[name]));
		}
	}
	// The public API accepts a policy at both limits and refuses one more effective rule.
	const compiles = (extra) =>
		settle(
			() => definePolicy(limitPolicy(manifest.limits, extra)),
			() => "ACCEPTED",
		);
	const code = () => {
		try {
			definePolicy(limitPolicy(manifest.limits, true));
			return "ACCEPTED";
		} catch (error) {
			return error.code;
		}
	};
	tally.expectEqual("limits", "at-limit", compiles(false), "ACCEPTED");
	tally.expectEqual("limits", "above-limit", code(), manifest.limits.rejection);
	tally.expectCounts(manifest.expectedChecks);
	return tally;
}

/** The documented differences. Their recorded outcomes are checked so the ledger cannot go stale. */
export async function ledgerCases(ledger = fixtureJson("ledger.json")) {
	const tally = createTally();
	for (const [id, entry] of uniqueById(
		"ledger",
		ledger.entries.map((each) => [each.id, each]),
	)) {
		for (const [index, setup] of entry.casbin.entries()) {
			const rows = setup.policy === null ? null : fixtureText(`${setup.policy}.csv`);
			const enforcer = await createEnforcer(modelText(setup.model), rows, setup.enforcer);
			for (const [step, { request, expect, arms, ...call }] of setup.steps.entries()) {
				if (request === undefined) {
					await configure(enforcer, call);
					continue;
				}
				for (const arm of arms ?? Object.keys(SINGLE))
					tally.expectEqual(
						"casbin",
						`${id}/${index}/${step}/${arm}`,
						await SINGLE[arm](enforcer, request),
						typeof expect === "string" ? expect : expect[isSync(arm) ? "sync" : "async"],
					);
			}
		}
		for (const [index, { policy, expect, ...request }] of entry.rolebook.entries())
			for (const [variant, outcome] of rolebookRaw(fixtureJson(`${policy}.rolebook.json`), request))
				tally.expectEqual("rolebook", `${id}/${index}/${variant}`, outcome, expect);
	}
	tally.expectCounts(ledger.expectedChecks);
	return tally;
}
