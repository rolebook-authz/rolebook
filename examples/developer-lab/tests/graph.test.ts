import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { closureOf, edgesOf, effectOf, inheritEdges, ruleEdges } from "../src/graph";
import { authorizer, checks, policy, roleIds } from "../src/policy";

test("the graph gives the same answer as Core for every role and check", () => {
	const subject = { type: "user", id: "someone" };
	const document = { type: "document", id: "any" };
	for (const role of roleIds) {
		const access = authorizer.bind({
			subject,
			assignments: [{ subject, role, scope: { resource: document, appliesTo: "self" } }],
		});
		for (const check of checks) {
			const decision = access.explain({
				permission: check.permission,
				resource: trustedResource(document),
				...(check.field === undefined ? {} : { field: check.field }),
			});
			const expected = { allow: "ALLOWED", deny: "EXPLICIT_DENY", none: "NOT_GRANTED" } as const;
			expect(`${role} ${check.id} ${decision.code}`).toBe(
				`${role} ${check.id} ${expected[effectOf(role, check)]}`,
			);
			if (decision.matched)
				expect(edgesOf(role).map((edge) => `${edge.role} ${edge.check.id}`)).toContain(
					`${decision.matched.role} ${check.id}`,
				);
		}
	}
});

test("every rule and every inherited role has an edge", () => {
	const declared = roleIds.flatMap((role) =>
		policy.roles[role].rules.map((rule) => `${role} ${rule.effect} ${rule.permission}`),
	);
	const drawn = ruleEdges.map(({ role, effect, check }) => `${role} ${effect} ${check.permission}`);
	expect([...new Set(drawn)].sort()).toEqual([...new Set(declared)].sort());
	expect(new Set(ruleEdges.map(({ id }) => id)).size).toBe(ruleEdges.length);
	expect(inheritEdges).toEqual([{ from: "editor", to: "viewer" }]);
	expect(closureOf("editor")).toEqual(["editor", "viewer"]);
	expect(closureOf("owner")).toEqual(["owner"]);
});
