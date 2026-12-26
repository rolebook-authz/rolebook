import { describe, expect, spyOn, test } from "bun:test";
import * as core from "@rolebook/core";
import { definePolicy, PolicyError, type PolicyRule, trustedResource } from "@rolebook/core";
import {
	classifiedPolicy,
	classifyCustomRoles,
	customRoleDerivedName,
	customRolePermissionChanges,
	policyLimitFailure,
	policyWithCustomRoles,
} from "../src/custom-roles.js";
import { permissionsAboveTemplate, templateDerivedRules } from "../src/delegation.js";
import type { StoredCustomRole } from "../src/policy-store.js";
import type { SharingResourceConfigurations } from "../src/types.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	invitee,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const actor = owner;
const draftWhere = Object.freeze({
	fact: "resource.status",
	operator: "equals" as const,
	value: "draft",
});
const publishedWhere = Object.freeze({
	fact: "resource.status",
	operator: "equals" as const,
	value: "published",
});

const catalog = {
	project: {
		memberRoles: { editor: "project_editor", viewer: "project_viewer" },
		ownershipRole: "project_owner",
		actions: {},
		management: {},
		adapter: {},
	},
} as unknown as SharingResourceConfigurations;

function allow(permission: string, extra?: Pick<PolicyRule, "where" | "fields">): PolicyRule {
	return Object.freeze({
		effect: "allow",
		permission,
		...(extra?.where === undefined ? {} : { where: extra.where }),
		...(extra?.fields === undefined ? {} : { fields: extra.fields }),
	});
}

function stored(
	name: StoredCustomRole["name"],
	template: string,
	rules: string,
	deletedAt?: Date,
): StoredCustomRole {
	return {
		tenantId: "tenant_a",
		resourceType: "project",
		name,
		template,
		rules,
		definedAtRevision: "1",
		createdAt: new Date(0),
		createdBy: actor,
		updatedAt: new Date(0),
		updatedBy: actor,
		...(deletedAt === undefined ? {} : { deletedAt }),
	};
}

describe("custom roles", () => {
	test("permissionsAboveTemplate admits narrower conditions under an unconditional allow", () => {
		const policy = contractPolicy("contract-v1");
		const rule = allow("project:read", { where: draftWhere, fields: ["title"] });
		const carried = templateDerivedRules(policy, "project_viewer", [rule]);
		expect(carried).toBeDefined();
		expect(permissionsAboveTemplate(policy, "project_viewer", rule, carried ?? [])).toEqual([]);
	});

	test("permissionsAboveTemplate requires the identical condition and fields under a conditional allow", () => {
		const policy = definePolicy({
			resources: { project: { actions: ["read"] } },
			roles: {
				project_viewer: {
					scope: "project",
					rules: [allow("project:read", { where: draftWhere, fields: ["title"] })],
				},
			},
		} as never);
		const identical = allow("project:read", { where: draftWhere, fields: ["title"] });
		const otherWhere = allow("project:read", { where: publishedWhere, fields: ["title"] });
		const otherFields = allow("project:read", { where: draftWhere, fields: ["body"] });
		const carried = [identical];
		expect(permissionsAboveTemplate(policy, "project_viewer", identical, carried)).toEqual([]);
		expect(permissionsAboveTemplate(policy, "project_viewer", otherWhere, [otherWhere])).toEqual([
			"project:read",
		]);
		expect(permissionsAboveTemplate(policy, "project_viewer", otherFields, [otherFields])).toEqual([
			"project:read",
		]);
	});

	test("permissionsAboveTemplate expands wildcards to declared actions", () => {
		const policy = contractPolicy("contract-v1");
		const rule = allow("project:*");
		const carried = templateDerivedRules(policy, "project_editor", [rule]);
		expect(carried).toBeDefined();
		expect(permissionsAboveTemplate(policy, "project_editor", rule, carried ?? [])).toEqual([
			"project:transfer_ownership",
		]);
	});

	test("deny rules are always within the ceiling", () => {
		const policy = contractPolicy("contract-v1");
		expect(
			permissionsAboveTemplate(
				policy,
				"project_viewer",
				Object.freeze({ effect: "deny", permission: "project:export" }),
				[],
			),
		).toEqual([]);
		expect(
			permissionsAboveTemplate(policy, "missing_role", allow("project:read"), []),
		).toBeUndefined();
	});

	test("template denies are carried into the derived role", () => {
		const policy = contractPolicy("contract-v1");
		const derived = templateDerivedRules(policy, "project_editor", [allow("project:read")]);
		expect(derived?.[0]).toEqual({
			effect: "deny",
			permission: "project:export",
			where: { fact: "context.tenantId", operator: "equals", value: "tenant_b" },
		});
		expect(derived?.at(-1)).toEqual({ effect: "allow", permission: "project:read" });
		const repeated = definePolicy({
			resources: { project: { actions: ["read", "export"] } },
			roles: {
				project_viewer: {
					scope: "project",
					rules: [
						{ effect: "deny", permission: "project:export" },
						{ effect: "deny", permission: "project:export" },
						{ effect: "allow", permission: "project:read" },
					],
				},
			},
		} as never) as ReturnType<typeof contractPolicy>;
		const collapsed = templateDerivedRules(repeated, "project_viewer", [
			{ effect: "deny", permission: "project:export" },
			{ effect: "allow", permission: "project:read" },
		]);
		expect(collapsed?.filter((rule) => rule.effect === "deny")).toHaveLength(1);
	});

	test("policyLimitFailure classifies by PolicyError code, never by message text", () => {
		expect(policyLimitFailure(new PolicyError("roles are malformed", "TOO_MANY_ROLES"))).toBe(true);
		expect(policyLimitFailure(new PolicyError("too many rules", "TOO_MANY_RULES"))).toBe(true);
		expect(policyLimitFailure(new PolicyError("over", "COMPILED_LIMIT_EXCEEDED"))).toBe(true);
		// The historical substrings no longer classify anything on their own.
		expect(policyLimitFailure(new PolicyError("roles are malformed", "MALFORMED_ROLE"))).toBe(
			false,
		);
		expect(policyLimitFailure(new PolicyError("compiled limit", "MALFORMED_RULE"))).toBe(false);
		expect(policyLimitFailure(new Error("roles are malformed"))).toBe(false);
		expect(policyLimitFailure(new Error("too many rules"))).toBe(false);
		expect(policyLimitFailure(new Error("compiled policy exceeds the limit"))).toBe(false);
		expect(policyLimitFailure(new Error("objects exceed the maximum key count"))).toBe(false);
		expect(policyLimitFailure(null)).toBe(false);
	});

	test("Core reports the role-definition cap as TOO_MANY_ROLES", () => {
		const base = contractPolicy("contract-v1");
		const roles: Record<string, unknown> = { ...base.roles };
		for (let index = Object.keys(roles).length; index < 129; index += 1) {
			roles[`extra${index}`] = { scope: "project", rules: [allow("project:read")] };
		}
		let thrown: unknown;
		try {
			definePolicy({ resources: base.resources, roles } as never);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(PolicyError);
		expect((thrown as PolicyError).code).toBe("TOO_MANY_ROLES");
		expect(policyLimitFailure(thrown)).toBe(true);
	});

	test("derived role names are reserved and bounded", async () => {
		expect(customRoleDerivedName("project", "custom:reader")).toBe(
			"rolebook.custom.project.reader",
		);
		expect(customRoleDerivedName("project", "reader")).toBeUndefined();
		expect(customRoleDerivedName("project/extra", "custom:reader")).toBeUndefined();
		expect(customRoleDerivedName("project", `custom:${"a".repeat(49)}`)).toBeUndefined();
		expect(customRoleDerivedName("a".repeat(120), "custom:reader")).toBeUndefined();
		expect(customRoleDerivedName("project", `custom:${"a".repeat(48)}`)).toBe(
			`rolebook.custom.project.${"a".repeat(48)}`,
		);
		const lab = await createPolicyLab();
		const reserved = definePolicy({
			version: "reserved",
			resources: contractPolicy("contract-v1").resources,
			roles: {
				...contractPolicy("contract-v1").roles,
				"rolebook.custom.project.extra": {
					scope: "project",
					rules: [allow("project:read")],
				},
			},
		} as never);
		expect(await lab.sharing.policies.saveDraft({ policy: reserved, actor })).toMatchObject({
			ok: false,
			code: "RESERVED_ROLE_NAME",
		});
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:Bad" as "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID", reason: "name" });
	});

	test("status classification covers retired, template_missing, invalid and exceeds_template", () => {
		const policy = contractPolicy("contract-v1");
		const classified = classifyCustomRoles(
			policy,
			catalog,
			{
				revision: "1",
				roles: [
					stored("custom:exporter", "viewer", JSON.stringify([allow("project:export")])),
					stored("custom:gone", "viewer", JSON.stringify([allow("project:read")]), new Date(0)),
					stored("custom:odd", "ghost", JSON.stringify([allow("project:read")])),
					stored("custom:broken", "viewer", "{"),
				],
			},
			"1:test",
		);
		const status = (name: string) => classified.views.find((role) => role.name === name)?.status;
		expect(status("custom:gone")).toBe("retired");
		expect(status("custom:odd")).toBe("template_missing");
		expect(status("custom:broken")).toBe("invalid");
		expect(status("custom:exporter")).toBe("exceeds_template");
		expect(
			classified.views.find((role) => role.name === "custom:exporter")?.permissionsAboveTemplate,
		).toEqual(["project:export"]);
		expect(classified.available.map((role) => role.name)).toEqual([]);
	});

	test("a permission a role only denied is gained by an edit, never by losing the role", () => {
		const denied = [allow("project:read"), { effect: "deny", permission: "project:export" }];
		const view = (rules: readonly unknown[], template = "viewer", deletedAt?: Date) =>
			classifyCustomRoles(
				contractPolicy("contract-v1"),
				catalog,
				{
					revision: "1",
					roles: [stored("custom:reader", template, JSON.stringify(rules), deletedAt)],
				},
				"1:test",
			).views[0];
		const before = view(denied);
		expect(before?.status).toBe("available");
		expect(customRolePermissionChanges(before, view([allow("project:read")]))).toEqual({
			gained: ["project:export"],
			lost: [],
		});
		const unavailable = [
			["retired", view(denied, "viewer", new Date(0))],
			["template_missing", view(denied, "ghost")],
			["exceeds_template", view([allow("project:update")])],
			[undefined, undefined],
		] as const;
		for (const [status, after] of unavailable) {
			expect(after?.status).toBe(status as never);
			expect(customRolePermissionChanges(before, after)).toEqual({
				gained: [],
				lost: ["project:export", "project:read"],
			});
		}
		// One of two denies left, or a changed condition, still restricts: not a gain.
		const conditional = { effect: "deny", permission: "project:export", where: draftWhere };
		expect(
			customRolePermissionChanges(
				view([...denied, conditional]),
				view([allow("project:read"), conditional]),
			),
		).toEqual({ gained: [], lost: ["project:export"] });
	});

	test("an addition that breaks policy limits is marked invalid without dropping the others", () => {
		const policy = contractPolicy("contract-v1");
		const roles = Array.from({ length: 126 }, (_, index) =>
			stored(
				`custom:r${String(index).padStart(3, "0")}` as StoredCustomRole["name"],
				"viewer",
				JSON.stringify([allow("project:read")]),
			),
		);
		const classified = classifyCustomRoles(policy, catalog, { revision: "1", roles }, "1:test");
		const invalid = classified.views.filter((role) => role.status === "invalid");
		expect(classified.available).toHaveLength(125);
		expect(invalid).toHaveLength(1);
		expect(invalid[0]?.name).toBe("custom:r125");
		expect(classified.available.some((role) => role.name === "custom:r000")).toBe(true);
		// The policy kept from the one-at-a-time pass holds exactly the admitted roles.
		const kept = classifiedPolicy(policy, "1:test", classified);
		expect(classifiedPolicy(policy, "1:test", classified)).toBe(kept);
		expect(kept).toEqual(policyWithCustomRoles(policy, "1:test", classified.available));
	});

	test("a cold tenant load compiles its combined policy once", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "custom:reader" }]);
		const defined = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [allow("project:read")],
			expectedRevision: "0",
			actor,
		});
		expect(defined).toMatchObject({ ok: true, revision: "1" });
		const cold = await lab.open();
		const define = spyOn(core, "definePolicy");
		try {
			const decided = await cold
				.forTenant({ tenantId: "tenant_a", actor: editor })
				.authorize({ resource: projectRef, action: "read" });
			expect(decided.allowed).toBe(true);
			const combined = define.mock.calls.filter(([policy]) =>
				(policy as { version?: string }).version?.endsWith(";tenant-roles:1"),
			);
			expect(combined).toHaveLength(1);
		} finally {
			define.mockRestore();
		}
	});

	test("a policy compiled during admission is reused only for its own base, version and roles", () => {
		const base = contractPolicy("contract-v1");
		const tenant = (name: StoredCustomRole["name"], permission: string) =>
			classifyCustomRoles(
				base,
				catalog,
				{
					revision: "1",
					roles: [stored(name, "viewer", JSON.stringify([allow(permission)]))],
				},
				"1:test",
			);
		const a = tenant("custom:a", "project:read");
		const b = tenant("custom:b", "project:comment");
		const policyA = classifiedPolicy(base, "1:test", a);
		const policyB = classifiedPolicy(base, "1:test", b);
		expect(classifiedPolicy(base, "1:test", a)).toBe(policyA);
		// Two tenants under one base and version keep their own roles.
		expect(Object.keys(policyA.roles)).toContain("rolebook.custom.project.a");
		expect(Object.keys(policyA.roles)).not.toContain("rolebook.custom.project.b");
		expect(Object.keys(policyB.roles)).toContain("rolebook.custom.project.b");
		expect(Object.keys(policyB.roles)).not.toContain("rolebook.custom.project.a");
		// Another version, base or classification object compiles again.
		const relabelled = classifiedPolicy(base, "2:test", a);
		expect(relabelled).not.toBe(policyA);
		expect(relabelled.version).toBe("2:test");
		const narrower = contractPolicy("contract-v2");
		const rebased = classifiedPolicy(narrower, "1:test", a);
		expect(rebased.roles.project_viewer).toEqual(narrower.roles.project_viewer as never);
		const copied = classifiedPolicy(base, "1:test", { ...a });
		expect(copied).not.toBe(policyA);
		expect(copied).toEqual(policyA);
		// The compiled policy stays private.
		expect(Reflect.ownKeys(a).sort()).toEqual([
			"available",
			"retiredRoles",
			"unavailableRoles",
			"views",
		]);
	});

	test("tenant runtimes are evicted beyond tenantCacheSize", async () => {
		const lab = await createPolicyLab({ tenantCacheSize: 1 });
		lab.seed("project_1", [], "tenant_a");
		lab.seed("project_c", [], "tenant_c");
		expect(
			await lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
		expect(
			await lab
				.tenant(owner, "tenant_c")
				.authorize({ resource: { type: "project", id: "project_c" }, action: "read" }),
		).toMatchObject({ allowed: true });
		const reads = lab.counts.readTenantRoles ?? 0;
		expect(
			await lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
		expect(lab.counts.readTenantRoles ?? 0).toBeGreaterThan(reads);
	});

	test("unknown or ineligible tenants never evict a tenant with custom roles", async () => {
		const lab = await createPolicyLab({ tenantCacheSize: 1 });
		lab.seed("project_1", [], "tenant_a");
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true, revision: "1" });
		expect(
			await lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
		const rowReads = lab.counts.readTenantRoles ?? 0;
		const revisionReads = lab.counts.readTenantRolesRevision ?? 0;
		for (let index = 0; index < 5; index += 1) {
			expect(
				await lab
					.tenant(owner, `tenant_unknown_${index}`)
					.authorize({ resource: projectRef, action: "read" }),
			).toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		}
		// The runtime is chosen before eligibility, so each never-seen tenant still costs one
		// revision read and one rows read.
		expect((lab.counts.readTenantRolesRevision ?? 0) - revisionReads).toBe(5);
		expect((lab.counts.readTenantRoles ?? 0) - rowReads).toBe(5);
		expect(
			await lab.tenant(owner, "tenant_a").authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
		// tenant_a's custom-role runtime was not evicted: no further rows read for it.
		expect((lab.counts.readTenantRoles ?? 0) - rowReads).toBe(5);
	});

	test("a non-owner must still cover a custom role to grant it", async () => {
		const policy = definePolicy({
			version: "cover",
			resources: {
				project: {
					actions: [
						"read",
						"comment",
						"update",
						"export",
						"manage_members",
						"manage_invitations",
						"transfer_ownership",
					],
				},
			},
			roles: {
				project_owner: { scope: "project", rules: [allow("project:*")] },
				project_editor: {
					scope: "project",
					rules: [allow("project:read"), allow("project:update"), allow("project:manage_members")],
				},
				project_viewer: {
					scope: "project",
					rules: [allow("project:read"), allow("project:manage_members")],
				},
			},
		} as never);
		const lab = await createPolicyLab({
			policy: policy as ReturnType<typeof contractPolicy>,
		});
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true, code: "DEFINED", revision: "1" });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:updater",
				template: "editor",
				rules: [allow("project:update")],
				expectedRevision: "1",
				actor,
			}),
		).toMatchObject({ ok: true, code: "DEFINED" });
		expect(
			await lab.tenant(viewer).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: invitee,
				role: "custom:reader",
				idempotencyKey: "grant-reader",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await lab.tenant(viewer).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "custom:updater",
				idempotencyKey: "grant-updater",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(
			await lab.tenant(owner).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "custom:updater",
				idempotencyKey: "owner-updater",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("granting a custom role carrying a deny to a team requires ownership", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "editor" }]);
		const defined = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "editor",
			rules: [allow("project:read")],
			expectedRevision: "0",
			actor,
		});
		expect(defined.ok).toBe(true);
		const team = Object.freeze({ type: "team", id: "design" });
		expect(
			await lab.tenant(editor).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: team,
				role: "custom:reader",
				idempotencyKey: "editor-team",
			}),
		).toMatchObject({ ok: false, code: "FORBIDDEN" });
		expect(
			await lab.tenant(owner).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: team,
				role: "custom:reader",
				idempotencyKey: "owner-team",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("the ceiling holds for descendant resource types", async () => {
		const policy = definePolicy({
			version: "descendants",
			resources: {
				project: {
					actions: [
						"read",
						"comment",
						"update",
						"export",
						"manage_members",
						"manage_invitations",
						"transfer_ownership",
					],
				},
				document: { parent: "project", actions: ["read", "update"] },
			},
			roles: {
				project_owner: {
					scope: "project",
					rules: [allow("project:*"), allow("document:*")],
				},
				project_editor: {
					scope: "project",
					rules: [allow("project:read"), allow("project:manage_members"), allow("document:read")],
				},
				project_viewer: { scope: "project", rules: [allow("project:read")] },
			},
		} as never);
		const lab = await createPolicyLab({
			policy: policy as ReturnType<typeof contractPolicy>,
		});
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:docs",
				template: "editor",
				rules: [allow("document:*")],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({
			ok: false,
			code: "CEILING_EXCEEDED",
			permissions: ["document:update"],
		});
	});

	async function expectRulesRejected(rules: readonly unknown[]) {
		const lab = await createPolicyLab();
		const beforeRoles = await lab.inner.readTenantRoles({ tenantId: "tenant_a" });
		const beforeAudit = await lab.inner.listAudit({ limit: 20 });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: rules as never,
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID", reason: "rules" });
		expect(await lab.inner.readTenantRoles({ tenantId: "tenant_a" })).toEqual(beforeRoles);
		expect(await lab.inner.listAudit({ limit: 20 })).toEqual(beforeAudit);
	}

	test("defining a role past the combined role limit keeps existing roles available", async () => {
		const base = contractPolicy("contract-v1");
		const roles: Record<string, unknown> = { ...base.roles };
		for (let index = 0; index < 124; index += 1) {
			roles[`extra${index}`] = { scope: "project", rules: [allow("project:read")] };
		}
		const policy = definePolicy({
			version: "limits",
			resources: base.resources,
			roles,
		} as never);
		expect(Object.keys(policy.roles)).toHaveLength(127);
		const lab = await createPolicyLab({
			policy: policy as ReturnType<typeof contractPolicy>,
		});
		lab.seed();
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:z",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true, code: "DEFINED", revision: "1" });
		expect(
			await lab.tenant(owner).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: invitee,
				role: "custom:z",
				idempotencyKey: "grant-z",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:a",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "1",
				actor,
			}),
		).toMatchObject({ ok: false, code: "CUSTOM_ROLE_INVALID", reason: "limits" });
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed).toMatchObject({ ok: true, revision: "1" });
		if (!listed.ok) return;
		expect(listed.roles.map((role) => [role.name, role.status])).toEqual([
			["custom:z", "available"],
		]);
		const stored = await lab.inner.readTenantRoles({ tenantId: "tenant_a" });
		expect(stored.revision).toBe("1");
		expect(stored.roles.map((role) => role.name)).toEqual(["custom:z"]);
		expect(
			await lab.tenant(invitee).authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
	});

	test("define rejects an explicit undefined where without storing a role", async () => {
		await expectRulesRejected([{ effect: "allow", permission: "project:read", where: undefined }]);
	});

	test("define rejects an explicit undefined fields without storing a role", async () => {
		await expectRulesRejected([{ effect: "allow", permission: "project:read", fields: undefined }]);
	});

	test("define rejects an unknown rule property without storing a role", async () => {
		await expectRulesRejected([
			{ effect: "allow", permission: "project:read", note: "unconditional" },
		]);
	});

	test("define rejects nested condition literals that carry an own __proto__ property", async () => {
		const poisoned = JSON.parse('{"__proto__":true}') as { readonly __proto__?: boolean };
		expect(Object.hasOwn(poisoned, "__proto__")).toBe(true);
		expect(() =>
			definePolicy({
				resources: { project: { actions: ["read"] } },
				roles: {
					project_viewer: {
						scope: "project",
						rules: [
							{
								effect: "allow",
								permission: "project:read",
								where: { fact: "resource.marker", operator: "equals", value: poisoned },
							},
						],
					},
				},
			} as never),
		).toThrow(Error);
		const cases = [
			{ value: poisoned, marker: {} },
			{ value: { tag: poisoned }, marker: { tag: {} } },
			{ value: [poisoned], marker: [{}] },
		] as const;
		for (const [index, specimen] of cases.entries()) {
			const lab = await createPolicyLab();
			lab.adapter.seed({
				tenantId: "tenant_a",
				resourceId: projectRef.id,
				resource: trustedResource(projectRef, [], { marker: specimen.marker }),
				owner,
			});
			const defined = await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: { fact: "resource.marker", operator: "equals", value: specimen.value },
					},
				] as never,
				expectedRevision: "0",
				actor,
			});
			if (defined.ok) {
				expect(
					await lab.tenant(owner).execute({
						kind: "grantRole",
						resource: projectRef,
						subject: invitee,
						role: "custom:reader",
						idempotencyKey: `grant-proto-${index}`,
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(
					await lab.tenant(invitee).authorize({ resource: projectRef, action: "read" }),
				).toMatchObject({ allowed: false });
			}
			expect(defined).toMatchObject({
				ok: false,
				code: "CUSTOM_ROLE_INVALID",
				reason: "rules",
			});
			expect((await lab.inner.readTenantRoles({ tenantId: "tenant_a" })).roles).toEqual([]);
			expect(
				await lab.tenant(invitee).authorize({ resource: projectRef, action: "read" }),
			).toMatchObject({ allowed: false });
		}
	});

	test("stored rules decode through the same capture as inputs", () => {
		const policy = contractPolicy("contract-v1");
		const unsorted = JSON.stringify([{ permission: "project:read", effect: "allow" }]);
		const classified = classifyCustomRoles(
			policy,
			catalog,
			{
				revision: "1",
				roles: [
					stored("custom:reader", "viewer", unsorted),
					stored(
						"custom:broken",
						"viewer",
						JSON.stringify([{ effect: "allow", permission: null }]),
					),
				],
			},
			"1:test",
		);
		const reader = classified.views.find((role) => role.name === "custom:reader");
		expect(reader?.status).toBe("available");
		expect(reader?.rules).toEqual([{ effect: "allow", permission: "project:read" }]);
		expect(classified.views.find((role) => role.name === "custom:broken")?.status).toBe("invalid");
	});
});
