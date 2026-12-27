// Builds the scaling worlds from fixtures/scaling.json. The same seed gives the same bytes on every runtime.
import { digest } from "./pins.mjs";

/** mulberry32 */
function randomFrom(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

function shuffled(count, seed) {
	const random = randomFrom(seed);
	const order = Array.from({ length: count }, (_, index) => index);
	for (let index = count - 1; index > 0; index -= 1) {
		const other = Math.floor(random() * (index + 1));
		[order[index], order[other]] = [order[other], order[index]];
	}
	return order;
}

/**
 * Four roles with an equal share of the rules. Reserved positions hold the first allow, one
 * allow and one deny for the same target, and the last allow. With one rule in each role those four
 * are the whole policy. Every other position allows a target that no request asks about.
 */
function layout(rules, seed) {
	const share = rules / 4;
	const fillers = shuffled(rules - 4, seed);
	return Array.from({ length: 4 }, (_, role) =>
		Array.from({ length: share }, (__, index) => {
			if (role === 0 && index === 0) return { effect: "allow", target: "early" };
			if (role === 1 && index === 0) return { effect: "allow", target: "conflict" };
			if (role === 2 && index === 0) return { effect: "deny", target: "conflict" };
			if (role === 3 && index === share - 1) return { effect: "allow", target: "late" };
			return { effect: "allow", target: fillers.pop() };
		}),
	);
}

/** What a target asks for: a resource type, an action and the value of the `slot` attribute. */
function place(shape, target, maxFillerTargets) {
	const reserved = typeof target === "string";
	const slot = reserved ? target : `slot-${target}`;
	if (shape === "dense-same-action") return { type: "doc", action: "read", slot };
	const name = reserved ? target : `filler-${target % maxFillerTargets}`;
	if (shape === "sparse-same-type-multi-action") return { type: "doc", action: name, slot };
	if (shape === "sparse-multi-type") return { type: name, action: "read", slot };
	throw new Error(`unknown shape ${shape}`);
}

const REQUEST_TARGETS = {
	"early-allow": "early",
	"late-allow": "late",
	deny: "conflict",
	miss: "miss",
};

export function buildWorld(manifest, spec) {
	const { tenant, user, maxFillerTargets, seed, outcomes } = manifest;
	const at = (target) => place(spec.shape, target, maxFillerTargets);
	const roles = layout(spec.rules, seed).map((rules) =>
		rules.map(({ effect, target }) => ({ effect, ...at(target) })),
	);
	const resources = { tenant: { actions: ["read"] } };
	for (const { type, action } of [...roles.flat(), at("miss")]) {
		resources[type] ??= { parent: "tenant", actions: [] };
		if (!resources[type].actions.includes(action)) resources[type].actions.push(action);
	}
	const names = roles.map((_, index) => `role-${index}`);
	const policy = {
		version: "casbin-parity-scaling",
		resources,
		roles: Object.fromEntries(
			roles.map((rules, index) => [
				names[index],
				{
					scope: "tenant",
					rules: rules.map(({ effect, type, action, slot }) => ({
						effect,
						permission: `${type}:${action}`,
						where: { fact: "resource.slot", operator: "equals", value: slot },
					})),
				},
			]),
		),
	};
	const rows = roles.flatMap((rules, index) =>
		rules.map(
			({ effect, type, action, slot }) =>
				`p, role:${names[index]}, ${tenant}, ${type}/${slot}, ${action}, ${effect}`,
		),
	);
	if (spec.inherited) {
		policy.roles.child = { scope: "tenant", inherits: names, rules: [] };
		rows.push(...names.map((name) => `g, role:child, role:${name}, ${tenant}`));
	}
	const assigned = spec.inherited ? ["child"] : names;
	rows.push(...assigned.map((name) => `g, ${user}, role:${name}, ${tenant}`));
	return {
		id: spec.id,
		policy,
		assignments: assigned.map((role) => ({
			user,
			role,
			scope: { type: "tenant", id: tenant },
			appliesTo: "descendants",
		})),
		rows: `${rows.join("\n")}\n`,
		format: "scaling",
		cases: Object.entries(outcomes).map(([id, expect]) => {
			const { type, action, slot } = at(REQUEST_TARGETS[id]);
			const request = { id, user, tenant, type, object: "item-1", action, attributes: { slot } };
			return { request, expect };
		}),
	};
}

export const worldDigest = ({ policy, assignments, rows, cases }) =>
	digest(JSON.stringify([policy, assignments, rows, cases]));

/** The rules a role holds after inheritance, counted from the policy text. */
export function effectiveRules(policy, role) {
	const collected = new Set();
	const visit = (name) => {
		for (const parent of policy.roles[name].inherits ?? []) visit(parent);
		for (const index of policy.roles[name].rules.keys()) collected.add(`${name}:${index}`);
	};
	visit(role);
	return collected.size;
}

/** What was really generated, in the terms of the manifest. The engine's own row counts are passed in. */
export function realized(spec, world, { policyRows, groupingRows }) {
	const { roles, resources } = world.policy;
	const direct = Object.values(roles).flatMap(({ rules }) => rules);
	const { tenant: _scope, ...types } = resources;
	const effects = (effect) => direct.filter((rule) => rule.effect === effect).length;
	return {
		rules: direct.length,
		rulesPerRole: Object.values(roles)
			.map(({ rules }) => rules.length)
			.join(),
		allow: effects("allow"),
		deny: effects("deny"),
		types: Object.keys(types).length,
		permissions: Object.values(types).flatMap(({ actions }) => actions).length,
		assignments: world.assignments.length,
		policyRows,
		groupingRows,
		...(spec.inherited
			? {
					childEffectiveRules: effectiveRules(world.policy, "child"),
					compiledWeight: Object.keys(roles)
						.map((role) => effectiveRules(world.policy, role))
						.reduce((sum, count) => sum + count, 0),
				}
			: {}),
	};
}

/**
 * A policy that reaches both compiled limits exactly. Its base roles hold as many rules as one role
 * may compile to, and each child inherits all of them. `extra` adds a role with one effective rule.
 */
export function limitPolicy({ compiledRulesPerRole, compiledWeight }, extra) {
	const rule = { effect: "allow", permission: "doc:read" };
	const shares = [...Array.from({ length: compiledRulesPerRole / 256 - 1 }, () => 256), 255, 1];
	const roles = Object.fromEntries(
		shares.map((share, index) => [
			`base-${index}`,
			{ scope: "doc", rules: Array.from({ length: share }, () => rule) },
		]),
	);
	const inherits = Object.keys(roles);
	for (let index = 1; index < compiledWeight / compiledRulesPerRole; index += 1)
		roles[`child-${index}`] = { scope: "doc", inherits, rules: [] };
	if (extra) roles.extra = { scope: "doc", inherits: [inherits.at(-1)], rules: [] };
	return { resources: { doc: { actions: ["read"] } }, roles };
}
