import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	MAX_PRINCIPALS,
	prepareAssignments,
	type ResourceRef,
	type RoleAssignment,
	trustedResource,
} from "../src";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		asset: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		asset_editor: {
			scope: "asset",
			rules: [
				{ effect: "allow", permission: "asset:read" },
				{ effect: "allow", permission: "asset:update" },
			],
		},
		asset_viewer: { scope: "asset", rules: [{ effect: "allow", permission: "asset:read" }] },
		asset_blocked: {
			scope: "asset",
			rules: [
				{ effect: "deny", permission: "asset:update" },
				{
					effect: "deny",
					permission: "asset:read",
					where: { fact: "resource.secret", operator: "equals", value: true },
				},
			],
		},
		workspace_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "asset:read" }],
		},
	},
});
type Role = "asset_editor" | "asset_viewer" | "asset_blocked" | "workspace_reader";
const authorizer = createAuthorizer(policy);

const alice = { type: "user", id: "alice" } as const;
const design = { type: "team", id: "design" } as const;
const marketing = { type: "team", id: "marketing" } as const;
const brandAssets = trustedResource({ type: "asset", id: "brand_assets" }, [
	{ type: "workspace", id: "ws_1" },
]);

const on = (
	subject: ResourceRef,
	role: Exclude<Role, "workspace_reader">,
	id = "brand_assets",
): RoleAssignment<Role> => ({
	subject,
	role,
	scope: { resource: { type: "asset", id }, appliesTo: "self" },
});

describe("flat group principals", () => {
	test("an assignment to a principal grants the bound subject, and explain names that principal", () => {
		const bound = authorizer.bind({
			subject: alice,
			principals: [design],
			assignments: [on(design, "asset_editor")],
		});
		const decision = bound.check({ permission: "asset:update", resource: brandAssets });
		expect(decision.allowed).toBe(true);
		expect(decision.matched).toEqual({
			effect: "allow",
			role: "asset_editor",
			permission: "asset:update",
			via: design,
		});
		const explanation = bound.explain({ permission: "asset:update", resource: brandAssets });
		expect(explanation.trace.at(-1)).toMatchObject({ outcome: "matched", via: design });
		expect(Object.isFrozen(explanation.matched?.via)).toBe(true);
	});

	test("an assignment to a group the subject was not bound with grants nothing", () => {
		const decision = authorizer
			.bind({ subject: alice, principals: [marketing], assignments: [on(design, "asset_editor")] })
			.check({ permission: "asset:read", resource: brandAssets });
		expect(decision.code).toBe("NOT_GRANTED");
		const unbound = authorizer
			.bind({ subject: alice, assignments: [on(design, "asset_editor")] })
			.check({ permission: "asset:read", resource: brandAssets });
		expect(unbound.code).toBe("NOT_GRANTED");
	});

	test("a direct assignment is attributed to the subject even when a principal also grants it", () => {
		for (const assignments of [
			[on(design, "asset_editor"), on(alice, "asset_editor")],
			[on(alice, "asset_editor"), on(design, "asset_editor")],
		]) {
			const decision = authorizer
				.bind({ subject: alice, principals: [design], assignments })
				.check({ permission: "asset:update", resource: brandAssets });
			expect(decision.allowed).toBe(true);
			expect(decision.matched?.via).toBeUndefined();
		}
	});

	test("deny wins across direct and principal assignments in every order", () => {
		const cases: readonly (readonly RoleAssignment<Role>[])[] = [
			[on(alice, "asset_editor"), on(design, "asset_blocked")],
			[on(design, "asset_blocked"), on(alice, "asset_editor")],
			[on(design, "asset_editor"), on(alice, "asset_blocked")],
			[on(alice, "asset_blocked"), on(design, "asset_editor")],
			[on(design, "asset_editor"), on(marketing, "asset_blocked")],
			[on(marketing, "asset_blocked"), on(design, "asset_editor")],
		];
		for (const assignments of cases) {
			for (const principals of [
				[design, marketing],
				[marketing, design],
			]) {
				const decision = authorizer
					.bind({ subject: alice, principals, assignments })
					.check({ permission: "asset:update", resource: brandAssets });
				expect(decision.code).toBe("EXPLICIT_DENY");
				const deniedBy = assignments.find((entry) => entry.role === "asset_blocked")?.subject;
				expect(decision.matched?.via).toEqual(deniedBy === alice ? undefined : deniedBy);
			}
		}
	});

	test("a conditional deny through a principal evaluates the bound subject's request facts", () => {
		const secret = trustedResource(
			{ type: "asset", id: "brand_assets" },
			[{ type: "workspace", id: "ws_1" }],
			{ secret: true },
		);
		const open = trustedResource(
			{ type: "asset", id: "brand_assets" },
			[{ type: "workspace", id: "ws_1" }],
			{ secret: false },
		);
		const bound = authorizer.bind({
			subject: alice,
			principals: [design],
			assignments: [on(alice, "asset_viewer"), on(design, "asset_blocked")],
		});
		expect(bound.check({ permission: "asset:read", resource: secret }).code).toBe("EXPLICIT_DENY");
		expect(bound.check({ permission: "asset:read", resource: open }).allowed).toBe(true);
		// A missing fact is unknown, so the principal's conditional deny still matches.
		expect(bound.check({ permission: "asset:read", resource: brandAssets }).code).toBe(
			"EXPLICIT_DENY",
		);
	});

	test("principal assignments respect scope and descendant applicability", () => {
		const workspaceAssignment: RoleAssignment<Role> = {
			subject: design,
			role: "workspace_reader",
			scope: { resource: { type: "workspace", id: "ws_1" }, appliesTo: "descendants" },
		};
		const bound = authorizer.bind({
			subject: alice,
			principals: [design],
			assignments: [workspaceAssignment, on(design, "asset_editor", "other_asset")],
		});
		expect(bound.check({ permission: "asset:read", resource: brandAssets }).matched?.via).toEqual(
			design,
		);
		expect(bound.check({ permission: "asset:update", resource: brandAssets }).code).toBe(
			"NOT_GRANTED",
		);
	});

	test("malformed, duplicate, self-referencing, and oversized principal lists deny the binding", () => {
		const invalid: readonly unknown[] = [
			"team:design",
			[{ type: "team" }],
			[{ type: "team", id: "" }],
			[{ type: "bad type", id: "design" }],
			[{ type: "team", id: "design", extra: true }],
			[design, { type: "team", id: "design" }],
			[{ type: "user", id: "alice" }],
			Array.from({ length: MAX_PRINCIPALS + 1 }, (_, index) => ({ type: "team", id: `t${index}` })),
			// oxlint-disable-next-line no-sparse-arrays -- sparse arrays must be rejected
			[design, , marketing],
		];
		for (const principals of invalid) {
			const decision = authorizer
				.bind({
					subject: alice,
					principals: principals as readonly ResourceRef[],
					assignments: [on(alice, "asset_editor")],
				})
				.check({ permission: "asset:read", resource: brandAssets });
			expect(decision.code).toBe("INVALID_SUBJECT");
		}
		const getter = [
			Object.defineProperty({}, "type", { enumerable: true, get: () => "team" }),
		] as unknown as readonly ResourceRef[];
		expect(
			authorizer
				.bind({ subject: alice, principals: getter, assignments: [] })
				.check({ permission: "asset:read", resource: brandAssets }).code,
		).toBe("INVALID_SUBJECT");
	});

	test("exactly MAX_PRINCIPALS principals bind, and an empty list behaves like no principals", () => {
		expect(MAX_PRINCIPALS).toBe(64);
		const principals = Array.from({ length: MAX_PRINCIPALS }, (_, index) => ({
			type: "team",
			id: `t${index}`,
		}));
		const last = principals[MAX_PRINCIPALS - 1] as ResourceRef;
		const decision = authorizer
			.bind({ subject: alice, principals, assignments: [on(last, "asset_viewer")] })
			.check({ permission: "asset:read", resource: brandAssets });
		expect(decision.matched?.via).toEqual(last);
		expect(
			authorizer
				.bind({ subject: alice, principals: [], assignments: [on(alice, "asset_viewer")] })
				.check({ permission: "asset:read", resource: brandAssets }).allowed,
		).toBe(true);
	});

	test("principals are snapshotted at bind time and never expanded further", () => {
		const principals: ResourceRef[] = [design];
		const bound = authorizer.bind({
			subject: alice,
			principals,
			assignments: [on(design, "asset_viewer"), on(marketing, "asset_editor")],
		});
		principals.push(marketing);
		expect(bound.check({ permission: "asset:update", resource: brandAssets }).code).toBe(
			"NOT_GRANTED",
		);
		// A group's own membership in another group is not a principal of the subject.
		const nested: RoleAssignment<Role> = {
			subject: design,
			role: "asset_editor",
			scope: { resource: { type: "asset", id: "brand_assets" }, appliesTo: "self" },
		};
		expect(
			authorizer
				.bind({ subject: alice, principals: [marketing], assignments: [nested] })
				.check({ permission: "asset:update", resource: brandAssets }).code,
		).toBe("NOT_GRANTED");
	});

	test("a prepared assignment collection is reused across principal bindings", () => {
		const prepared = prepareAssignments([on(design, "asset_editor"), on(alice, "asset_viewer")]);
		expect(prepared).toBeDefined();
		for (let index = 0; index < 3; index += 1) {
			const withTeam = authorizer
				.bind({ subject: alice, principals: [design], assignments: prepared ?? [] })
				.check({ permission: "asset:update", resource: brandAssets });
			expect(withTeam.matched?.via).toEqual(design);
			const withoutTeam = authorizer
				.bind({ subject: alice, assignments: prepared ?? [] })
				.check({ permission: "asset:update", resource: brandAssets });
			expect(withoutTeam.code).toBe("NOT_GRANTED");
		}
	});

	test("one-shot checks accept principals", () => {
		const decision = authorizer.explain({
			subject: alice,
			principals: [design],
			assignments: [on(design, "asset_editor")],
			permission: "asset:update",
			resource: brandAssets,
		});
		expect(decision.matched?.via).toEqual(design);
	});

	test("principals is an allowed binding key, and unknown keys beside it still fail closed", () => {
		const binding = {
			subject: alice,
			principals: [design],
			assignments: [on(design, "asset_editor")],
		};
		const request = { permission: "asset:update", resource: brandAssets } as const;
		expect(authorizer.bind(binding).check(request).allowed).toBe(true);
		expect(authorizer.check({ ...binding, ...request }).allowed).toBe(true);

		const bound = authorizer.bind({ ...binding, extra: true } as never).check(request);
		expect(bound).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		const oneShot = authorizer.check({ ...binding, ...request, extra: true } as never);
		expect(oneShot).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
		const misspelled = authorizer
			.bind({ subject: alice, principal: [design], assignments: binding.assignments } as never)
			.check(request);
		expect(misspelled).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
	});
});
