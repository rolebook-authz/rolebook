import { describe, expect, test } from "bun:test";
import {
	type BindInput,
	createAuthorizer,
	definePolicy,
	type MatchedRule,
	type ResourceRef,
	type RoleAssignment,
} from "../src";
import { type CompiledPolicy, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";

/** The documented assignment limit of one binding. */
const MAX_ASSIGNMENTS = 256;

const subject = { type: "user", id: "user-1" } as const;
const team = { type: "team", id: "team-1" } as const;
const guild = { type: "team", id: "team-2" } as const;
const workspace = (id = "workspace-1") => ({ type: "workspace", id }) as const;
const resource = (id = "document-1", workspaceId = "workspace-1") => ({
	ref: { type: "document", id } as const,
	ancestors: [workspace(workspaceId)],
	attributes: {},
});

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		base: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "deny", permission: "document:delete" },
			],
		},
		// `left` and `right` share `base`, and `both` reaches it through each of them.
		left: {
			scope: "workspace",
			inherits: ["base"],
			rules: [{ effect: "allow", permission: "document:update" }],
		},
		right: {
			scope: "workspace",
			inherits: ["base"],
			rules: [{ effect: "allow", permission: "document:delete" }],
		},
		both: { scope: "workspace", inherits: ["left", "right"], rules: [] },
		blocked: { scope: "workspace", rules: [{ effect: "deny", permission: "document:update" }] },
	},
});
type Role = keyof typeof policy.roles;
const actions = ["read", "update", "delete"] as const;

const assign = (
	role: Role,
	holder: ResourceRef = subject,
	scope: ResourceRef = workspace(),
	appliesTo: "self" | "descendants" = "descendants",
): RoleAssignment<Role> => ({ subject: holder, role, scope: { resource: scope, appliesTo } });

/** Count every rule read from a role closure while a check runs. */
function countingPolicy(compiled: CompiledPolicy) {
	const counter = { visits: 0 };
	const roles = {
		has: (role: string) => compiled.roles.has(role),
		get: (role: string) => {
			const rules = compiled.roles.get(role);
			if (rules === undefined) return undefined;
			return (function* () {
				for (const rule of rules) {
					counter.visits++;
					yield rule;
				}
			})();
		},
	};
	return { counter, compiled: { policy: compiled.policy, roles } as unknown as CompiledPolicy };
}

/** The rules a full walk of every applicable assignment collects, each kept at its first sight. */
function everyRuleOnce(input: BindInput) {
	const { roles } = compilePolicy(policy);
	const seen = new Map<string, MatchedRule>();
	const same = (left: ResourceRef, right: ResourceRef) =>
		left.type === right.type && left.id === right.id;
	const walk = (holds: (holder: ResourceRef) => ResourceRef | undefined, direct: boolean) => {
		for (const { subject: holder, role, scope } of input.assignments) {
			const via = holds(holder);
			// Only the workspace is above the document, so `self` there never reaches it.
			if (!via || !same(scope.resource, workspace()) || scope.appliesTo !== "descendants") continue;
			for (const rule of roles.get(role) ?? []) {
				if (seen.has(rule.id)) continue;
				const { effect, permission } = rule;
				seen.set(rule.id, { effect, role: rule.role, permission, ...(direct ? {} : { via }) });
			}
		}
	};
	walk((holder) => (same(holder, input.subject) ? holder : undefined), true);
	walk((holder) => input.principals?.find((principal) => same(holder, principal)), false);
	return [...seen.values()];
}

describe("applicable role expansion", () => {
	test("duplicate assignments of one role visit its rules once and change no answer", () => {
		const rules = Array.from({ length: 64 }, (_, index) => ({
			effect: "allow" as const,
			permission: index === 63 ? ("document:read" as const) : ("document:update" as const),
		}));
		const compiled = compilePolicy(
			definePolicy({
				resources: policy.resources,
				roles: { member: { scope: "workspace", rules } },
			}),
		);
		const request = { permission: "document:read", resource: resource() } as const;
		const member = { ...assign("base"), role: "member" };
		const single = createCompiledAuthorizer(compiled).bind({ subject, assignments: [member] });
		for (const count of [1, 16, MAX_ASSIGNMENTS]) {
			const counting = countingPolicy(compiled);
			const authorization = createCompiledAuthorizer(counting.compiled).bind({
				subject,
				assignments: Array.from({ length: count }, () => member),
			});
			const decision = authorization.check(request);
			expect({ count, visits: counting.counter.visits }).toEqual({ count, visits: rules.length });
			expect(decision).toEqual(single.check(request));
			expect(decision).toMatchObject({ allowed: true, matched: { role: "member" } });
			expect(authorization.explain(request)).toEqual(single.explain(request));
		}
	});

	test("alternating distinct roles visit each closure once", () => {
		const { counter, compiled } = countingPolicy(compilePolicy(policy));
		const names = ["left", "right", "blocked"] as const;
		createCompiledAuthorizer(compiled)
			.bind({
				subject,
				assignments: Array.from({ length: MAX_ASSIGNMENTS }, (_, index) =>
					assign(names[index % names.length] ?? "left"),
				),
			})
			.check({ permission: "document:read", resource: resource() });
		expect(counter.visits).toBe(3 + 3 + 1);
	});

	test("an assignment that does not apply never suppresses a later one of the same role", () => {
		const inapplicable = [
			assign("left", subject, workspace("workspace-2")),
			assign("left", subject, workspace(), "self"),
			assign("left", { type: "user", id: "user-2" }),
			assign("blocked", subject, workspace("workspace-2")),
		];
		const authorizer = createAuthorizer(policy);
		const request = { permission: "document:update", resource: resource() } as const;
		expect(authorizer.bind({ subject, assignments: inapplicable }).check(request).code).toBe(
			"NOT_GRANTED",
		);
		const granted = authorizer.bind({ subject, assignments: [...inapplicable, assign("left")] });
		expect(granted.check(request).code).toBe("ALLOWED");
		const denied = authorizer.bind({
			subject,
			assignments: [...inapplicable, assign("left"), assign("blocked")],
		});
		expect(denied.check(request).code).toBe("EXPLICIT_DENY");

		// Nothing carries over between two resources checked on one binding.
		const elsewhere = { ...request, resource: resource("document-2", "workspace-2") };
		expect(granted.check(elsewhere).code).toBe("EXPLICIT_DENY");
		expect(granted.check(request).code).toBe("ALLOWED");
	});

	test("decisions, attribution and trace order equal a full walk of every assignment", () => {
		const cases: Record<string, readonly RoleAssignment<Role>[]> = {
			"group before direct": [assign("left", team), assign("left")],
			"two groups": [assign("left", guild), assign("left", team), assign("left", guild)],
			"diamond after its parents": [assign("right"), assign("both"), assign("left", team)],
			"parent repeated through a group": [assign("base", team), assign("both"), assign("base")],
			"deny through a group": [assign("both"), assign("blocked", team), assign("both", team)],
			"mixed scopes": [
				assign("both", subject, workspace("workspace-2")),
				assign("right", team),
				assign("both", guild),
				assign("right"),
			],
		};
		for (const [name, some] of Object.entries(cases)) {
			for (const assignments of [some, some.toReversed(), [...some, ...some, ...some]]) {
				const input = { subject, principals: [team, guild], assignments };
				const authorization = createAuthorizer(policy).bind(input);
				const expected = everyRuleOnce(input);
				for (const action of actions) {
					const permission = `document:${action}` as const;
					const denies = expected.filter((rule) => rule.effect === "deny");
					const allows = expected.filter((rule) => rule.effect === "allow");
					const ordered = [...denies, ...allows];
					const winner = ordered.findIndex((rule) => rule.permission === permission);
					const explanation = authorization.explain({ permission, resource: resource() });
					expect({
						name,
						matched: explanation.matched,
						trace: explanation.trace.map(({ outcome: _, reason: __, ...entry }) => entry),
					}).toEqual({
						name,
						matched: ordered[winner],
						trace: winner === -1 ? ordered : ordered.slice(0, winner + 1),
					});
					expect(authorization.check({ permission, resource: resource() })).toMatchObject({
						allowed: explanation.allowed,
						code: explanation.code,
					});
				}
			}
		}
	});
});
