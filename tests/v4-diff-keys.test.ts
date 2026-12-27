import { describe, expect, spyOn, test } from "bun:test";
import {
	definePolicy,
	diffPolicies,
	type PolicyDiff,
	PolicyError,
	type PolicyRule,
	type RolebookPolicy,
	type RoleDefinitionChange,
} from "../src";
import * as canonical from "../src/internal/canonical";

const resources = {
	workspace: { actions: ["read"] },
	document: { parent: "workspace", actions: ["read", "update", "delete", "comment"] },
} as const;

type Roles = RolebookPolicy["roles"];

const allow = (permission: string): PolicyRule => ({ effect: "allow", permission });
const deny = (permission: string): PolicyRule => ({ effect: "deny", permission });
const read = allow("document:read");
const update = allow("document:update");
const comment = allow("document:comment");
const noDelete = deny("document:delete");

const policyOf = (roles: Roles): RolebookPolicy => ({ resources, roles });
const reader = (rules: readonly PolicyRule[]): RolebookPolicy =>
	policyOf({ reader: { scope: "workspace", rules } });

const noChange = { added: [], removed: [], changed: [] };

/** The whole diff when only the listed roles changed. */
const onlyRoles = (...changed: RoleDefinitionChange[]): PolicyDiff => ({
	identical: changed.length === 0,
	resources: noChange,
	roles: { added: [], removed: [], changed },
});

/** One changed role with every list empty except those given. */
const change = (role: string, parts: Partial<RoleDefinitionChange>): RoleDefinitionChange => ({
	role,
	inheritsAdded: [],
	inheritsRemoved: [],
	rulesAdded: [],
	rulesRemoved: [],
	rulesReordered: false,
	effectiveRulesAdded: [],
	effectiveRulesRemoved: [],
	...parts,
});

/** Distinct rules, because each requires a different title. */
const titled = (prefix: string, count: number): PolicyRule[] =>
	Array.from({ length: count }, (_, index) => ({
		effect: "allow",
		permission: "document:read",
		where: { fact: "resource.attributes.title", operator: "equals", value: `${prefix}-${index}` },
	}));

function countSerializations(from: RolebookPolicy, to: RolebookPolicy) {
	const spy = spyOn(canonical, "canonicalValueJson");
	try {
		const diff = diffPolicies(from, to);
		return { diff, calls: spy.mock.calls.length };
	} finally {
		spy.mockRestore();
	}
}

describe("policy diff rule keys", () => {
	test("an unchanged 256-rule role serializes each rule once per side and comparison", () => {
		const { diff, calls } = countSerializations(
			reader(titled("same", 256)),
			reader(titled("same", 256)),
		);
		expect(diff).toStrictEqual(onlyRoles());
		// 256 rules, two sides, direct and effective.
		expect(calls).toBe(1_024);
	});

	test("a rewritten 256-rule role costs the same number of serializations", () => {
		const before = titled("before", 256);
		const after = titled("after", 256);
		const { diff, calls } = countSerializations(reader(before), reader(after));
		expect(diff).toStrictEqual(
			onlyRoles(
				change("reader", {
					rulesAdded: after,
					rulesRemoved: before,
					effectiveRulesAdded: after,
					effectiveRulesRemoved: before,
				}),
			),
		);
		expect(calls).toBe(1_024);
	});
});

describe("policy diff output", () => {
	test("repeated equal rules are matched one for one", () => {
		const from = reader([read, read, read, update, comment, comment]);
		const to = reader([read, update, update, comment, comment, update]);
		expect(diffPolicies(from, to)).toStrictEqual(
			onlyRoles(
				change("reader", {
					rulesAdded: [update, update],
					rulesRemoved: [read, read],
					effectiveRulesAdded: [update, update],
					effectiveRulesRemoved: [read, read],
				}),
			),
		);
		expect(diffPolicies(from, from)).toStrictEqual(onlyRoles());
	});

	test("a different count of one repeated rule is a change, not a reorder", () => {
		expect(diffPolicies(reader([read, read]), reader([read]))).toStrictEqual(
			onlyRoles(change("reader", { rulesRemoved: [read], effectiveRulesRemoved: [read] })),
		);
		expect(diffPolicies(reader([read]), reader([read, read]))).toStrictEqual(
			onlyRoles(change("reader", { rulesAdded: [read], effectiveRulesAdded: [read] })),
		);
	});

	test("an order-only edit reports the reorder and nothing else", () => {
		expect(
			diffPolicies(reader([read, noDelete, read]), reader([read, read, noDelete])),
		).toStrictEqual(onlyRoles(change("reader", { rulesReordered: true })));
	});

	test("added and removed rules keep the order of their own policy", () => {
		expect(
			diffPolicies(reader([update, read, comment]), reader([noDelete, read, allow("document:*")])),
		).toStrictEqual(
			onlyRoles(
				change("reader", {
					rulesAdded: [noDelete, allow("document:*")],
					rulesRemoved: [update, comment],
					effectiveRulesAdded: [noDelete, allow("document:*")],
					effectiveRulesRemoved: [update, comment],
				}),
			),
		);
	});

	test("condition and rule key order does not matter, but a condition value does", () => {
		const from = reader([
			{
				effect: "allow",
				permission: "document:read",
				where: {
					fact: "resource.attributes.meta",
					operator: "equals",
					value: { a: 1, b: { c: 2, d: 3 } },
				},
			},
		]);
		const sameMeaning = reader([
			{
				where: {
					value: { b: { d: 3, c: 2 }, a: 1 },
					operator: "equals",
					fact: "resource.attributes.meta",
				},
				permission: "document:read",
				effect: "allow",
			},
		]);
		expect(diffPolicies(from, sameMeaning)).toStrictEqual(onlyRoles());

		const other: PolicyRule = {
			effect: "allow",
			permission: "document:read",
			where: {
				fact: "resource.attributes.meta",
				operator: "equals",
				value: { a: 1, b: { c: 2, d: 4 } },
			},
		};
		const removed = from.roles.reader?.rules ?? [];
		expect(removed).toHaveLength(1);
		expect(diffPolicies(from, reader([other]))).toStrictEqual(
			onlyRoles(
				change("reader", {
					rulesAdded: [other],
					rulesRemoved: removed,
					effectiveRulesAdded: [other],
					effectiveRulesRemoved: removed,
				}),
			),
		);
	});

	test("a scope-only change reports the scope with no rule changes", () => {
		const at = (scope: string) => policyOf({ reader: { scope, rules: [read, update] } });
		expect(diffPolicies(at("workspace"), at("document"))).toStrictEqual(
			onlyRoles(change("reader", { scope: { from: "workspace", to: "document" } })),
		);
	});

	test("the same effective rules through another parent chain change only `inherits`", () => {
		const diamond = (inherits: readonly string[]): RolebookPolicy =>
			policyOf({
				base: { scope: "workspace", rules: [read] },
				left: { scope: "workspace", inherits: ["base"], rules: [update] },
				right: { scope: "workspace", inherits: ["base"], rules: [noDelete] },
				both: { scope: "workspace", inherits, rules: [comment] },
			});
		// `both` reaches the same rules in another order: order is reported for direct rules only.
		expect(diffPolicies(diamond(["left", "right"]), diamond(["right", "left"]))).toStrictEqual(
			onlyRoles(),
		);
		// A redundant parent adds no effective rule.
		expect(
			diffPolicies(diamond(["left", "right"]), diamond(["right", "base", "left"])),
		).toStrictEqual(onlyRoles(change("both", { inheritsAdded: ["base"] })));
	});

	test("reordering a parent's rules does not mark its children as changed", () => {
		const family = (rules: readonly PolicyRule[]): RolebookPolicy =>
			policyOf({
				base: { scope: "workspace", rules },
				child: { scope: "workspace", inherits: ["base"], rules: [comment] },
			});
		expect(diffPolicies(family([read, update]), family([update, read]))).toStrictEqual(
			onlyRoles(change("base", { rulesReordered: true })),
		);
	});

	test("a rule moved from a role to its parent leaves the effective rules equal", () => {
		const from = policyOf({
			base: { scope: "workspace", rules: [read] },
			child: { scope: "workspace", inherits: ["base"], rules: [update, comment] },
		});
		const to = policyOf({
			base: { scope: "workspace", rules: [read, update] },
			child: { scope: "workspace", inherits: ["base"], rules: [comment] },
		});
		expect(diffPolicies(from, to)).toStrictEqual(
			onlyRoles(
				change("base", { rulesAdded: [update], effectiveRulesAdded: [update] }),
				change("child", { rulesRemoved: [update] }),
			),
		);
	});

	test("a mostly rewritten policy reports every part", () => {
		const from: RolebookPolicy = {
			version: "1",
			resources: { ...resources, legacy: { actions: ["read"] } },
			roles: {
				base: { scope: "workspace", rules: [read, noDelete] },
				editor: { scope: "workspace", inherits: ["base"], rules: [update, comment] },
				old: { scope: "legacy", rules: [allow("legacy:read")] },
			},
		};
		const to: RolebookPolicy = {
			version: "2",
			resources: { ...resources, note: { actions: ["read"] } },
			roles: {
				base: { scope: "workspace", rules: [allow("workspace:read"), read] },
				editor: { scope: "workspace", rules: [comment, noDelete] },
				fresh: { scope: "note", rules: [allow("note:read")] },
			},
		};
		expect(diffPolicies(from, to)).toStrictEqual({
			identical: false,
			version: { from: "1", to: "2" },
			resources: { added: ["note"], removed: ["legacy"], changed: [] },
			roles: {
				added: ["fresh"],
				removed: ["old"],
				changed: [
					change("base", {
						rulesAdded: [allow("workspace:read")],
						rulesRemoved: [noDelete],
						effectiveRulesAdded: [allow("workspace:read")],
						effectiveRulesRemoved: [noDelete],
					}),
					change("editor", {
						inheritsRemoved: ["base"],
						rulesAdded: [noDelete],
						rulesRemoved: [update],
						effectiveRulesRemoved: [read, update],
					}),
				],
			},
		});
	});

	test("direct changes return the policy's own rule objects in frozen lists", () => {
		const from = definePolicy({
			resources,
			roles: {
				reader: {
					scope: "workspace",
					rules: [
						{ effect: "allow", permission: "document:read" },
						{ effect: "allow", permission: "document:update" },
					],
				},
			},
		});
		const to = definePolicy({
			resources,
			roles: {
				reader: {
					scope: "workspace",
					rules: [
						{ effect: "allow", permission: "document:read" },
						{ effect: "allow", permission: "document:comment" },
					],
				},
			},
		});
		const [changed] = diffPolicies(from, to).roles.changed;
		expect(changed?.rulesAdded[0]).toBe(to.roles.reader.rules[1] as PolicyRule);
		expect(changed?.rulesRemoved[0]).toBe(from.roles.reader.rules[1] as PolicyRule);
		for (const list of [
			changed?.rulesAdded,
			changed?.rulesRemoved,
			changed?.effectiveRulesAdded,
			changed?.effectiveRulesRemoved,
		]) {
			expect(list).toHaveLength(1);
			expect(Object.isFrozen(list)).toBe(true);
			expect(Object.isFrozen(list?.[0])).toBe(true);
		}
	});

	test("an invalid policy on either side throws before any rule is compared", () => {
		const valid = reader([read]);
		const invalid = reader([read, allow("document:unknown")]);
		const spy = spyOn(canonical, "canonicalValueJson");
		try {
			for (const [from, to] of [
				[invalid, valid],
				[valid, invalid],
			] as const) {
				let error: unknown;
				try {
					diffPolicies(from, to);
				} catch (caught) {
					error = caught;
				}
				expect(error).toBeInstanceOf(PolicyError);
				expect((error as PolicyError).message).toBe(
					'Invalid Rolebook policy: rule permission is not declared (resource "document", role "reader", rule 1)',
				);
				expect((error as PolicyError).code).toBe("MALFORMED_RULE");
				expect((error as PolicyError).location).toEqual({
					resource: "document",
					role: "reader",
					rule: 1,
				});
			}
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});
});
