import { describe, expect, test } from "bun:test";
import { definePolicy, type PolicyRule, trustedResource } from "@rolebook/core";
import { createCursorSealers } from "../src/cursors.js";
import { type CustomRoleView, customRolePermissionChanges } from "../src/custom-roles.js";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	generateListingCursorKey,
	InvalidCursorError,
	MAX_CUSTOM_ROLES_PER_TENANT,
	type TenantCustomRoles,
} from "../src/index.js";
import { listSubjectAccess, MAX_SUBJECT_ACCESS_SCAN } from "../src/subject-access.js";
import { withPageHooks } from "./page-hooks.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const tenantId = "tenant_a";
const reader = {
	resourceType: "project",
	name: "custom:reader" as const,
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
};

describe("previewCommand", () => {
	test("diffs the target's decisions and writes nothing", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1", [{ subject: editor, role: "editor" }]);
		const before = await lab.tenant(owner).describeAccess({ resource: projectRef });
		const preview = await lab.sharing.previewCommand?.({
			tenantId,
			actor: owner,
			command: { kind: "grantRole", resource: projectRef, subject: viewer, role: "viewer" },
		});
		expect(preview).toEqual({
			ok: true,
			subject: viewer,
			before: {
				role: null,
				allowed: { read: false, comment: false, update: false, export: false },
			},
			after: {
				role: "viewer",
				allowed: { read: true, comment: true, update: false, export: false },
			},
			warnings: [],
		});
		const after = await lab.tenant(owner).describeAccess({ resource: projectRef });
		expect(after).toEqual(before);
	});

	test("refuses exactly as execute does, before any diff", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		const command = {
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "editor",
			idempotencyKey: "k1",
		} as const;
		const preview = await lab.tenant(viewer).previewCommand?.(command);
		const executed = await lab.tenant(viewer).execute({ ...command, idempotencyKey: "k2" });
		expect(executed.ok).toBe(false);
		expect(preview).toEqual({ ok: false, code: (executed as { code: string }).code });
		const missing = await lab.tenant(owner).previewCommand?.({
			kind: "revokeMember",
			resource: { type: "project", id: "absent" },
			subject: viewer,
		});
		expect(missing).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("refuses every write-time check execute runs, with execute's code", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1", [{ subject: editor, role: "editor" }]);
		const team = { type: "team", id: "team_1" };
		const cases = [
			// The caller's revision precondition.
			[
				owner,
				{
					kind: "grantRole",
					resource: projectRef,
					subject: viewer,
					role: "viewer",
					expectedSharingRevision: "not-the-revision",
				},
				"SHARING_REVISION_CHANGED",
			],
			// The mutation's own preparation: a group cannot own, an expiry in the past is invalid.
			[owner, { kind: "transferOwnership", resource: projectRef, to: team }, "GROUP_CANNOT_OWN"],
			[
				owner,
				{
					kind: "grantRole",
					resource: projectRef,
					subject: viewer,
					role: "viewer",
					expiresAt: new Date("2000-01-01T00:00:00.000Z"),
				},
				"MEMBERSHIP_EXPIRY_INVALID",
			],
			// Only the owner may give a group a role that carries a deny.
			[
				editor,
				{ kind: "grantRole", resource: projectRef, subject: team, role: "editor" },
				"FORBIDDEN",
			],
		] as const;
		for (const [actor, command, code] of cases) {
			const preview = await lab.tenant(actor).previewCommand?.(command as never);
			const executed = await lab
				.tenant(actor)
				.execute({ ...(command as object), idempotencyKey: `k-${code}` } as never);
			expect(preview).toEqual({ ok: false, code });
			expect(executed).toMatchObject({ ok: false, code });
		}
		// The owner may give the group that role: the preview passes where execute would apply.
		expect(
			await lab.tenant(owner).previewCommand?.({
				kind: "grantRole",
				resource: projectRef,
				subject: team,
				role: "editor",
			}),
		).toMatchObject({ ok: true, after: { role: "editor" } });
	});

	test("revoking keeps no direct role and reports ownership loss on transfer", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1", [{ subject: editor, role: "editor" }]);
		const revoke = await lab.tenant(owner).previewCommand?.({
			kind: "revokeMember",
			resource: projectRef,
			subject: editor,
		});
		expect(revoke).toMatchObject({
			ok: true,
			before: { role: "editor", allowed: { read: true, update: true } },
			after: { role: null, allowed: { read: false, update: false } },
		});
		const transfer = await lab.tenant(owner).previewCommand?.({
			kind: "transferOwnership",
			resource: projectRef,
			to: editor,
		});
		expect(transfer).toMatchObject({
			ok: true,
			before: { role: "editor" },
			after: { role: "project_owner" },
			warnings: ["LOSES_OWNERSHIP"],
		});
	});
});

describe("a malformed tenant context", () => {
	test("previews nothing and refuses to list", async () => {
		const lab = await createPolicyLab();
		const tenant = lab.sharing.forTenant({ tenantId: "", actor: owner });
		expect(
			await tenant.previewCommand?.({
				kind: "revokeMember",
				resource: projectRef,
				subject: viewer,
			}),
		).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		await expect(
			tenant.listSubjectAccess?.({ subject: viewer, type: "project", limit: 10 }) ??
				Promise.resolve(),
		).rejects.toBeInstanceOf(AccessibleListingError);
	});
});

describe("listSubjectAccess", () => {
	test("lists the subject's resources the actor may inspect, with reasons", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		lab.seed("project_2", [{ subject: viewer, role: "viewer" }]);
		const page = await lab.sharing.listSubjectAccess?.({
			tenantId,
			actor: owner,
			subject: viewer,
			type: "project",
			limit: 10,
		});
		expect(page?.subject).toEqual(viewer);
		expect(page?.subjectEligible).toBe(true);
		expect(page?.exhausted).toBe(true);
		expect(page?.items.map((item) => item.resource.id)).toEqual(["project_1", "project_2"]);
		expect(page?.items[0]?.reasons).toEqual([{ kind: "member", role: "viewer" }]);
		expect(page?.items[0]?.allowed).toMatchObject({ read: true, update: false });
	});

	test("uses matched rules for direct, inherited-role and team reasons", async () => {
		const initial = contractPolicy("contract-v1");
		const policy = definePolicy({
			...initial,
			roles: {
				...initial.roles,
				project_auditor: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:manage_invitations" }],
				},
				project_reader: { scope: "project", inherits: ["project_viewer"], rules: [] },
			},
		} as never);
		const lab = await createPolicyLab({
			originalPolicyStore: true,
			policy,
			memberRoles: { auditor: "project_auditor", reader: "project_reader" },
		});
		const group = { type: "team", id: "editors" };
		lab.groups.set("tenant_a:viewer", [group]);
		for (const role of ["auditor", "reader"])
			lab.seed(role, [
				{ subject: viewer, role },
				{ subject: group, role: "editor" },
			]);
		const query = { subject: viewer, type: "project", limit: 10 };
		const { listSubjectAccess } = lab.tenant(owner);
		if (!listSubjectAccess) throw new Error("Missing subject listing");
		const read = () => listSubjectAccess(query);
		expect((await read()).items.map((item) => item.reasons)).toEqual([
			[{ kind: "other" }],
			[{ kind: "member", role: "reader" }, { kind: "other" }],
		]);
		lab.groups.clear();
		expect((await read()).items.map((item) => item.reasons)).toEqual([
			[{ kind: "member", role: "reader" }],
		]);
	});

	test("a direct grant expiring between the subject read and inspection changes the page", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.adapter.seed({
			tenantId,
			resourceId: projectRef.id,
			resource: trustedResource(projectRef),
			owner,
			memberships: [
				{ subject: viewer, role: "viewer", expiresAt: new Date(lab.now().getTime() + 1) },
			],
		});
		lab.hooks.onResolvePrincipal = () => lab.advance(1);
		await expect(
			lab.tenant(owner).listSubjectAccess?.({ subject: viewer, type: "project", limit: 10 }),
		).rejects.toMatchObject({ reason: "changed" });
	});

	test("a strict page retries when a precise membership end passes before the seal", async () => {
		for (const method of ["listAccess", "listAccessible"] as const)
			for (const remainder of [0, 500]) {
				let crossed = false;
				const lab = await createPolicyLab({
					originalPolicyStore: true,
					wrapAdapter: (adapter) =>
						withPageHooks(adapter, {
							afterReadAccessBatch() {
								if (!crossed) {
									crossed = true;
									lab.advance(1);
								}
							},
						}),
				});
				lab.adapter.seed({
					tenantId,
					resourceId: projectRef.id,
					resource: trustedResource(projectRef),
					owner,
					memberships: [
						{
							subject: viewer,
							role: "viewer",
							expiresAt: new Date(lab.now().getTime() + (remainder === 0 ? 1 : 0)),
							expiryRemainderMicros: remainder,
						},
					],
				});
				const query = { action: "read", type: "project", limit: 10 };
				expect((await lab.tenant(viewer)[method](query)).resources).toEqual([]);
				expect(crossed).toBe(true);
			}
	});

	test("drops every resource the actor may not inspect", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("project_1", [
			{ subject: viewer, role: "viewer" },
			{ subject: editor, role: "viewer" },
		]);
		const page = await lab.sharing.listSubjectAccess?.({
			tenantId,
			actor: editor,
			subject: viewer,
			type: "project",
			limit: 10,
		});
		expect(page?.items).toEqual([]);
	});

	test("seals its cursor to tenant, actor, subject and type", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		lab.seed("project_2", [{ subject: viewer, role: "viewer" }]);
		const query = { tenantId, actor: owner, subject: viewer, type: "project", limit: 1 };
		const first = await lab.sharing.listSubjectAccess?.(query);
		const cursor = first?.nextCursor;
		if (!cursor) throw new Error("expected a second page");
		expect(cursor).not.toContain("project_1");
		const second = await lab.sharing.listSubjectAccess?.({ ...query, cursor });
		expect(second?.items.map((item) => item.resource.id)).toEqual(["project_2"]);
		for (const other of [{ actor: editor }, { subject: editor }, { tenantId: "tenant_b" }]) {
			let error: unknown;
			try {
				await lab.sharing.listSubjectAccess?.({ ...query, ...other, cursor });
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(InvalidCursorError);
		}
	});

	test("an ineligible actor reads nothing of the subject, not even its eligibility", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		const page = await lab.sharing.listSubjectAccess?.({
			tenantId,
			actor: { type: "user", id: "mallory" },
			subject: viewer,
			type: "project",
			limit: 1,
		});
		expect(page).toEqual({ subject: viewer, items: [], exhausted: true });
	});

	test("an unpermitted viewer paging with limit 1 cannot count uninspectable resources", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		for (const id of ["project_1", "project_2", "project_3"])
			lab.seed(id, [{ subject: editor, role: "editor" }]);
		const page = await lab.sharing.listSubjectAccess?.({
			tenantId,
			actor: viewer,
			subject: editor,
			type: "project",
			limit: 1,
		});
		expect(page).toEqual({ subject: editor, subjectEligible: true, items: [], exhausted: true });
	});

	test("reports the subject's tenant eligibility whether or not it has access", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const listed = (id: string) =>
			lab.sharing.listSubjectAccess?.({
				tenantId,
				actor: owner,
				subject: { type: "user", id },
				type: "project",
				limit: 5,
			});
		expect(await listed("invitee")).toMatchObject({ subjectEligible: true, items: [] });
		expect(await listed("mallory")).toMatchObject({ subjectEligible: false, items: [] });
	});

	test("refuses an out-of-range limit before any read", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		await expect(
			lab.sharing.listSubjectAccess?.({
				tenantId,
				actor: owner,
				subject: viewer,
				type: "project",
				limit: 0,
			}) ?? Promise.resolve(),
		).rejects.toMatchObject({ code: "INVALID_LIMIT" });
	});
});

describe("listSubjectAccess over its reads", () => {
	const cursors = createCursorSealers(generateListingCursorKey());
	const context = { tenantId, actor: owner };
	const innerScope = { tenantId, subject: viewer, type: "project" };
	const entry = (id: string, sharingRevision = "r1") => ({
		resource: { type: "project", id },
		sharingRevision,
		allowed: { read: true },
		decisions: {},
	});
	const described = (sharingRevision: string, visible = true) =>
		visible
			? ({
					ok: true,
					code: "DESCRIBED",
					access: {
						resource: projectRef,
						sharingRevision,
						owner: { subject: owner, createdAt: new Date(0), createdBy: owner },
						members: [],
					},
				} as never)
			: ({ ok: false, code: "NOT_FOUND_OR_DENIED" } as never);

	test("an entry described at another sharing revision is a changed listing", async () => {
		const reads = {
			list: async () => ({
				eligible: true,
				page: { resources: [entry("project_1")], exhausted: true },
			}),
			describe: async () => described("r2"),
		};
		await expect(
			listSubjectAccess(reads as never, cursors, context, {
				subject: viewer,
				type: "project",
				limit: 5,
			}),
		).rejects.toBeInstanceOf(AccessListingUnavailableError);
	});

	test("stops at the scan cap with a cursor, and at the page bound when pages examine nothing", async () => {
		let served = 0;
		const hidden = {
			list: async (_context: unknown, input: { readonly limit: number }) => {
				if (input.limit === 1 && served === 0 && _context === context) {
					return { eligible: true, page: { resources: [], exhausted: true } };
				}
				const resources = Array.from({ length: input.limit }, () => entry(`p_${served++}`));
				return {
					eligible: true,
					page: {
						resources,
						nextCursor: cursors.access.seal(`p_${served}`, innerScope),
						exhausted: false,
					},
				};
			},
			describe: async () => described("r1", false),
		};
		const capped = await listSubjectAccess(hidden as never, cursors, context, {
			subject: viewer,
			type: "project",
			limit: 1,
		});
		expect(capped.items).toEqual([]);
		expect(capped.exhausted).toBe(false);
		expect(typeof capped.nextCursor).toBe("string");
		expect(served).toBe(MAX_SUBJECT_ACCESS_SCAN);
		let rounds = 0;
		const empty = {
			list: async () => {
				rounds += 1;
				return {
					eligible: true,
					page: {
						resources: [],
						nextCursor: cursors.access.seal("p_0", innerScope),
						exhausted: false,
					},
				};
			},
			describe: async () => described("r1"),
		};
		const bounded = await listSubjectAccess(empty as never, cursors, context, {
			subject: viewer,
			type: "project",
			limit: 1,
		});
		expect(bounded.exhausted).toBe(false);
		expect(rounds).toBe(MAX_SUBJECT_ACCESS_SCAN + 1);
	});
});

describe("customRolePermissionChanges with wildcard rules", () => {
	const allow = (permission: string): PolicyRule => ({ effect: "allow", permission });
	const deny = (permission: string): PolicyRule => ({ effect: "deny", permission });
	const view = (rules: readonly PolicyRule[]): CustomRoleView => ({
		resourceType: "project",
		name: "custom:reader",
		template: "viewer",
		rules,
		effectiveRules: rules,
		status: "available",
		definedAtRevision: "1",
		createdAt: new Date(0),
		createdBy: owner,
		updatedAt: new Date(0),
		updatedBy: owner,
	});

	const cases: readonly {
		readonly name: string;
		/** Absent for a role that does not exist yet. */
		readonly before?: readonly PolicyRule[];
		readonly after: readonly PolicyRule[];
		readonly gained: readonly string[];
		readonly lost: readonly string[];
	}[] = [
		{
			name: "a deny widened to the type's wildcard also loses the allows it now covers",
			before: [allow("project:read"), deny("project:export")],
			after: [allow("project:read"), deny("project:*")],
			gained: [],
			lost: ["project:*", "project:export", "project:read"],
		},
		{
			name: "a deny on an allowed permission widened to the wildcard is lost",
			before: [allow("project:read"), deny("project:read")],
			after: [allow("project:read"), deny("project:*")],
			gained: [],
			lost: ["project:*", "project:read"],
		},
		{
			name: "a deny on an allowed permission removed under a remaining wildcard deny is lost",
			before: [allow("project:read"), deny("project:read"), deny("project:*")],
			after: [allow("project:read"), deny("project:*")],
			gained: [],
			lost: ["project:read"],
		},
		{
			name: "lifting an exception under a kept wildcard allow is gained",
			before: [allow("project:*"), deny("project:export")],
			after: [allow("project:*")],
			gained: ["project:export"],
			lost: [],
		},
		{
			name: "a new role gains its wildcard allow and loses the exception",
			after: [allow("project:*"), deny("project:export")],
			gained: ["project:*"],
			lost: ["project:export"],
		},
		{
			name: "a wildcard allow added with an exception is gained and the exception is lost",
			before: [allow("document:read")],
			after: [allow("document:read"), allow("project:*"), deny("project:export")],
			gained: ["project:*"],
			lost: ["project:export"],
		},
		{
			name: "an exception added under a kept wildcard allow loses only that permission",
			before: [allow("project:*")],
			after: [allow("project:*"), deny("project:export")],
			gained: [],
			lost: ["project:export"],
		},
		{
			name: "lifting one of two exceptions gains only that permission",
			before: [allow("project:*"), deny("project:export"), deny("project:update")],
			after: [allow("project:*"), deny("project:update")],
			gained: ["project:export"],
			lost: [],
		},
		{
			name: "lifting a wildcard deny over a kept allow is gained",
			before: [allow("project:read"), deny("project:*")],
			after: [allow("project:read")],
			gained: ["project:*", "project:read"],
			lost: [],
		},
		{
			name: "an allow removed together with its deny is lost",
			before: [allow("project:read"), allow("project:export"), deny("project:export")],
			after: [allow("project:read")],
			gained: [],
			lost: ["project:export"],
		},
		{
			name: "a deny replaced by a new wildcard allow stays in lost",
			before: [deny("project:export")],
			after: [allow("project:*")],
			gained: ["project:*"],
			lost: ["project:export"],
		},
		{
			name: "a deny removed while a wildcard deny still covers it is lost",
			before: [deny("project:export"), deny("project:*")],
			after: [deny("project:*")],
			gained: [],
			lost: ["project:export"],
		},
		{
			name: "a deny removed together with the wildcard allow that covered it is lost",
			before: [allow("document:read"), allow("document:*"), deny("document:edit")],
			after: [allow("document:read")],
			gained: [],
			lost: ["document:*", "document:edit"],
		},
		{
			name: "a wildcard deny narrowed to one permission is lost",
			before: [deny("project:*")],
			after: [deny("project:export")],
			gained: [],
			lost: ["project:*", "project:export"],
		},
		{
			name: "removing a sole wildcard deny is gained",
			before: [deny("project:*")],
			after: [],
			gained: ["project:*"],
			lost: [],
		},
		{
			name: "a wildcard deny on another type does not overlap",
			before: [deny("project:export"), deny("document:*")],
			after: [deny("document:*")],
			gained: ["project:export"],
			lost: [],
		},
	];

	for (const { name, before, after, gained, lost } of cases) {
		test(name, () => {
			expect(customRolePermissionChanges(before && view(before), view(after))).toEqual({
				gained,
				lost,
			});
		});
	}
});

describe("customRoles.preview and customRoles.usage", () => {
	test("previews a set for one tenant and reads no other tenant's rows", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		await set({ tenantId: "tenant_b", roles: [reader], expectedRevision: "0", actor: owner });
		const reads: string[] = [];
		const original = lab.inner.readTenantRoles.bind(lab.inner);
		lab.inner.readTenantRoles = async (input: { readonly tenantId: string }) => {
			reads.push(input.tenantId);
			return original(input) as Promise<TenantCustomRoles>;
		};
		const preview = await lab.sharing.customRoles.preview?.({ tenantId, roles: [reader] });
		expect(preview).toMatchObject({
			ok: true,
			code: "PREVIEWED",
			tenantId,
			revision: "0",
			changes: [
				{ resourceType: "project", name: "custom:reader", before: "absent", after: "available" },
			],
		});
		expect(new Set(reads)).toEqual(new Set([tenantId]));
		expect(await lab.store.readTenantRolesRevision({ tenantId })).toBe("0");
	});

	test("reports a removal and refuses an invalid set like set does", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		await set({ tenantId, roles: [reader], expectedRevision: "0", actor: owner });
		expect(await lab.sharing.customRoles.preview?.({ tenantId, roles: [] })).toMatchObject({
			ok: true,
			changes: [{ name: "custom:reader", before: "available", after: "retired" }],
		});
		expect(
			await lab.sharing.customRoles.preview?.({
				tenantId,
				roles: [{ ...reader, template: "missing" }],
			}),
		).toMatchObject({ ok: false, code: "TEMPLATE_UNKNOWN" });
		expect(
			await lab.sharing.customRoles.preview?.({
				tenantId,
				roles: [{ ...reader, rules: [{ effect: "allow", permission: "project:update" }] }],
			}),
		).toMatchObject({ ok: false, code: "CEILING_EXCEEDED" });
		expect(await lab.sharing.customRoles.preview?.({ tenantId: "", roles: [] })).toEqual({
			ok: false,
			code: "INVALID_TENANT",
		});
	});

	test("lists a still-available role whose rules change, with the permissions gained and lost", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const set = lab.sharing.customRoles.set;
		if (!set) throw new Error("set is present");
		const commenter = {
			...reader,
			name: "custom:commenter" as const,
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:comment" },
			],
		};
		await set({ tenantId, roles: [commenter, reader], expectedRevision: "0", actor: owner });
		// Dropping a permission from a role that stays available is a change, not an empty preview.
		expect(
			await lab.sharing.customRoles.preview?.({
				tenantId,
				roles: [{ ...commenter, rules: [{ effect: "allow", permission: "project:read" }] }, reader],
			}),
		).toMatchObject({
			ok: true,
			changes: [
				{
					name: "custom:commenter",
					before: "available",
					after: "available",
					permissions: { gained: [], lost: ["project:comment"] },
				},
			],
		});
		// A deny withdraws, a condition change may narrow, and a new allow is gained.
		expect(
			await lab.sharing.customRoles.preview?.({
				tenantId,
				roles: [
					{
						...commenter,
						rules: [
							{ effect: "allow", permission: "project:read" },
							{ effect: "allow", permission: "project:comment" },
							{ effect: "deny", permission: "project:comment" },
						],
					},
					{
						...reader,
						rules: [
							{
								effect: "allow",
								permission: "project:read",
								where: { fact: "resource.id", operator: "equals", value: "project_1" },
							},
							{ effect: "allow", permission: "project:comment" },
						],
					},
				],
			}),
		).toMatchObject({
			ok: true,
			changes: [
				{ name: "custom:commenter", permissions: { gained: [], lost: ["project:comment"] } },
				{
					name: "custom:reader",
					permissions: { gained: ["project:comment"], lost: ["project:read"] },
				},
			],
		});
		// Retiring the role loses every permission it granted.
		expect(await lab.sharing.customRoles.preview?.({ tenantId, roles: [reader] })).toMatchObject({
			ok: true,
			changes: [
				{
					name: "custom:commenter",
					after: "retired",
					permissions: { gained: [], lost: ["project:comment", "project:read"] },
				},
			],
		});
	});

	describe("with roles that carry denies", () => {
		const read = { effect: "allow" as const, permission: "project:read" };
		const denyExport = { effect: "deny" as const, permission: "project:export" };
		const denyUpdate = { effect: "deny" as const, permission: "project:update" };

		/** Four templates that all allow read and differ only in the denies they carry. */
		async function templates() {
			const base = contractPolicy("contract-v1");
			const template = (...rules: PolicyRule[]) => ({ scope: "project", rules });
			const lab = await createPolicyLab({
				originalPolicyStore: true,
				policy: definePolicy({
					version: "templates",
					resources: base.resources,
					roles: {
						...base.roles,
						plain: template(read),
						guarded: template(read, denyExport, denyUpdate),
						reordered: template(denyUpdate, read, denyExport),
						partly: template(read, denyUpdate),
					},
				} as never) as never,
				memberRoles: {
					plain: "plain",
					guarded: "guarded",
					reordered: "reordered",
					partly: "partly",
				},
			});
			const { set, preview } = lab.sharing.customRoles;
			if (!set || !preview) throw new Error("set and preview are present");
			return { lab, set, preview };
		}

		async function changesFrom(
			from: { readonly template: string; readonly rules: readonly PolicyRule[] },
			to: { readonly template: string; readonly rules: readonly PolicyRule[] } | undefined,
		) {
			const { lab, set, preview } = await templates();
			expect(
				await set({
					tenantId,
					roles: [{ ...reader, ...from }],
					expectedRevision: "0",
					actor: owner,
				}),
			).toMatchObject({ ok: true, revision: "1" });
			const roles = to ? [{ ...reader, ...to }] : [];
			const result = await preview({ tenantId, roles });
			if (!result.ok) throw new Error(result.code);
			// The preview wrote nothing.
			expect(await lab.inner.readTenantRolesRevision({ tenantId })).toBe("1");
			return { changes: result.changes, lab, set, roles };
		}

		test("a template that adds a deny under the same operator rules is a change", async () => {
			const { changes, lab, set, roles } = await changesFrom(
				{ template: "partly", rules: [read] },
				{ template: "guarded", rules: [read] },
			);
			expect(changes).toEqual([
				{
					resourceType: "project",
					name: "custom:reader",
					before: "available",
					after: "available",
					permissions: { gained: [], lost: ["project:export"] },
				},
			]);
			// Applying the same set installs the deny the preview reported.
			expect(await set({ tenantId, roles, expectedRevision: "1", actor: owner })).toMatchObject({
				ok: true,
				code: "SET",
			});
			const listed = await lab.sharing.customRoles.list({ tenantId });
			expect(listed.ok && listed.roles[0]?.effectiveRules).toContainEqual(denyExport);
		});

		test("a template that drops a deny under the same operator rules is a change", async () => {
			const { changes } = await changesFrom(
				{ template: "guarded", rules: [read] },
				{ template: "partly", rules: [read] },
			);
			expect(changes).toMatchObject([
				{ after: "available", permissions: { gained: ["project:export"], lost: [] } },
			]);
		});

		test("a template with the same effective rules in another order is not a change", async () => {
			const { changes } = await changesFrom(
				{ template: "guarded", rules: [read] },
				{ template: "reordered", rules: [read] },
			);
			expect(changes).toEqual([]);
		});

		test("removing a deny the role never allowed is gained, and adding it is lost", async () => {
			const denied = { template: "plain", rules: [read, denyExport] };
			const open = { template: "plain", rules: [read] };
			expect((await changesFrom(denied, open)).changes).toMatchObject([
				{ permissions: { gained: ["project:export"], lost: [] } },
			]);
			expect((await changesFrom(open, denied)).changes).toMatchObject([
				{ permissions: { gained: [], lost: ["project:export"] } },
			]);
		});

		test("removing an allow together with its deny is lost", async () => {
			const { changes } = await changesFrom(
				{ template: "plain", rules: [read, { ...read, effect: "deny" }, denyExport] },
				{ template: "plain", rules: [denyExport] },
			);
			expect(changes).toMatchObject([{ permissions: { gained: [], lost: ["project:read"] } }]);
		});

		test("retiring a role never reports a permission it only denied as gained", async () => {
			const { changes } = await changesFrom(
				{ template: "plain", rules: [read, denyExport] },
				undefined,
			);
			expect(changes).toMatchObject([
				{
					after: "retired",
					permissions: { gained: [], lost: ["project:export", "project:read"] },
				},
			]);
		});
	});

	describe("with the revision and generation of a cached list", () => {
		/** Two instances on one store. `lab.sharing` has listed `roles` and does not refresh in time. */
		async function replicas(roles: readonly (typeof reader)[] = []) {
			const lab = await createPolicyLab({ originalPolicyStore: true, refreshIntervalMs: 60_000 });
			const peer = await lab.open({ refreshIntervalMs: 60_000 });
			const { set, preview } = lab.sharing.customRoles;
			if (!set || !preview) throw new Error("set and preview are present");
			if (roles.length > 0)
				expect(await set({ tenantId, roles, expectedRevision: "0", actor: owner })).toMatchObject({
					ok: true,
				});
			const list = async () => {
				const listed = await lab.sharing.customRoles.list({ tenantId });
				if (!listed.ok) throw new Error(listed.code);
				return {
					names: listed.roles.filter((role) => !role.deletedAt).map((role) => role.name),
					expected: { expectedRevision: listed.revision, expectedGeneration: listed.generation },
				};
			};
			return { lab, peer, preview, list, cached: await list() };
		}
		const named = (name: string) => ({ ...reader, name: name as typeof reader.name });
		const revisionConflict = { ok: false, code: "REVISION_CONFLICT" } as const;
		const generationConflict = { ok: false, code: "GENERATION_CONFLICT" } as const;

		test("a role removed elsewhere conflicts, and the next list reads the store", async () => {
			const { peer, preview, list, cached } = await replicas([reader]);
			expect(
				await peer.customRoles.remove({
					tenantId,
					resourceType: reader.resourceType,
					name: reader.name,
					expectedRevision: cached.expected.expectedRevision,
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			expect(await list()).toEqual(cached);
			// Without the expected values the outdated set is judged against the stored roles.
			expect(await preview({ tenantId, roles: [reader] })).toMatchObject({
				ok: false,
				code: "CUSTOM_ROLE_NAME_RETIRED",
			});
			expect(await list()).toEqual(cached);
			expect(await preview({ tenantId, roles: [reader], ...cached.expected })).toEqual(
				revisionConflict,
			);
			const fresh = await list();
			expect(fresh.names).toEqual([]);
			expect(await preview({ tenantId, roles: [], ...fresh.expected })).toMatchObject({
				ok: true,
				revision: fresh.expected.expectedRevision,
				changes: [],
			});
		});

		test("a role added elsewhere conflicts instead of being previewed as removed", async () => {
			const { peer, preview, list, cached } = await replicas();
			expect(
				await peer.customRoles.define({
					tenantId,
					...reader,
					expectedRevision: cached.expected.expectedRevision,
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			expect(await list()).toEqual(cached);
			expect(await preview({ tenantId, roles: [], ...cached.expected })).toEqual(revisionConflict);
			const fresh = await list();
			expect(fresh.names).toEqual([reader.name]);
			expect(await preview({ tenantId, roles: [reader], ...fresh.expected })).toMatchObject({
				ok: true,
				changes: [],
			});
		});

		test("a set over the live limit only because of the cached list conflicts", async () => {
			const full = Array.from({ length: MAX_CUSTOM_ROLES_PER_TENANT }, (_, index) =>
				named(`custom:role_${index}`),
			);
			const { peer, preview, list, cached } = await replicas(full);
			expect(
				await peer.customRoles.remove({
					tenantId,
					resourceType: reader.resourceType,
					name: "custom:role_0",
					expectedRevision: cached.expected.expectedRevision,
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			const added = named("custom:added");
			expect(await preview({ tenantId, roles: [...full, added], ...cached.expected })).toEqual(
				revisionConflict,
			);
			const fresh = await list();
			expect(fresh.names).toHaveLength(MAX_CUSTOM_ROLES_PER_TENANT - 1);
			expect(
				await preview({ tenantId, roles: [...full.slice(1), added], ...fresh.expected }),
			).toMatchObject({ ok: true, changes: [{ name: "custom:added", after: "available" }] });
			// Over the limit at the stored revision, it is the set that is refused.
			expect(await preview({ tenantId, roles: [...full, added], ...fresh.expected })).toEqual({
				ok: false,
				code: "TOO_MANY_CUSTOM_ROLES",
			});
		});

		test("a policy published elsewhere conflicts before any role is checked", async () => {
			const { peer, preview, list, cached } = await replicas();
			const saved = await peer.policies.saveDraft({
				policy: contractPolicy("contract-v2"),
				actor: owner,
			});
			if (!saved.ok) throw new Error(saved.code);
			expect(
				await peer.policies.publish({
					digest: saved.digest,
					expectedGeneration: cached.expected.expectedGeneration,
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			expect(await list()).toEqual(cached);
			// The new policy's viewer may not comment, so this role is over its ceiling there.
			const commenter = {
				...reader,
				rules: [{ effect: "allow" as const, permission: "project:comment" }],
			};
			expect(await preview({ tenantId, roles: [commenter], ...cached.expected })).toEqual(
				generationConflict,
			);
			const fresh = await list();
			expect(fresh.expected.expectedGeneration).not.toBe(cached.expected.expectedGeneration);
			expect(await preview({ tenantId, roles: [commenter], ...fresh.expected })).toMatchObject({
				ok: false,
				code: "CEILING_EXCEEDED",
			});
		});

		test("a policy published while the stored roles are read conflicts", async () => {
			const { lab, peer, preview, list, cached } = await replicas();
			const { expectedGeneration, expectedRevision } = cached.expected;
			const original = lab.inner.readTenantRoles.bind(lab.inner);
			let interleaved = false;
			lab.inner.readTenantRoles = async (input: { readonly tenantId: string }) => {
				// Once: the peer's own reads below go straight to the store.
				if (!interleaved) {
					interleaved = true;
					const saved = await peer.policies.saveDraft({
						policy: contractPolicy("contract-v2"),
						actor: owner,
					});
					if (!saved.ok) throw new Error(saved.code);
					expect(
						await peer.policies.publish({ digest: saved.digest, expectedGeneration, actor: owner }),
					).toMatchObject({ ok: true });
					expect(
						await peer.customRoles.define({ tenantId, ...reader, expectedRevision, actor: owner }),
					).toMatchObject({ ok: true });
				}
				return original(input) as Promise<TenantCustomRoles>;
			};
			// Without `expectedRevision`, only the generation can tell that the rows are newer.
			expect(await preview({ tenantId, roles: [], expectedGeneration })).toEqual(
				generationConflict,
			);
			expect(interleaved).toBe(true);
			const fresh = await list();
			expect(fresh.names).toEqual([reader.name]);
			expect(expectedGeneration).toBe("1");
			expect(fresh.expected.expectedGeneration).toBe("2");
		});

		test("a present value that is not a string conflicts, after the input checks", async () => {
			const { preview, cached } = await replicas();
			for (const value of [0, null, undefined]) {
				expect(await preview({ tenantId, roles: [], expectedRevision: value as never })).toEqual(
					revisionConflict,
				);
				expect(await preview({ tenantId, roles: [], expectedGeneration: value as never })).toEqual(
					generationConflict,
				);
			}
			const wrong = { expectedRevision: "9", expectedGeneration: "9" };
			expect(await preview({ tenantId: "", roles: [], ...wrong })).toEqual({
				ok: false,
				code: "INVALID_TENANT",
			});
			expect(await preview({ tenantId, roles: "x" as never, ...wrong })).toEqual({
				ok: false,
				code: "INVALID_ROLES",
			});
			expect(await preview({ tenantId, roles: [], ...wrong })).toEqual(generationConflict);
			expect(await preview({ tenantId, roles: [], ...cached.expected })).toMatchObject({
				ok: true,
			});
		});
	});

	test("descriptions and role counts agree during the final fractional millisecond", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.adapter.seed({
			tenantId,
			resourceId: projectRef.id,
			resource: trustedResource(projectRef),
			owner,
			memberships: [
				{ subject: viewer, role: "viewer", expiresAt: lab.now(), expiryRemainderMicros: 500 },
				{ subject: editor, role: "viewer", expiresAt: lab.now(), expiryRemainderMicros: 0 },
			],
		});
		for (const count of [1, 0]) {
			const description = await lab.tenant(owner).describeAccess({ resource: projectRef });
			if (!description.ok) throw new Error(description.code);
			expect(description.access.members.map((member) => member.subject)).toEqual(
				count ? [viewer] : [],
			);
			expect(
				await lab.sharing.customRoles.usage?.({
					tenantId,
					roles: [{ resourceType: "project", label: "viewer" }],
				}),
			).toMatchObject({ ok: true, usage: [{ memberships: count }] });
			lab.advance(1);
		}
	});

	test("counts live memberships per label in one tenant only", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed("project_1", [
			{ subject: viewer, role: "viewer" },
			{ subject: editor, role: "editor" },
		]);
		lab.seed("project_2", [{ subject: viewer, role: "viewer" }]);
		lab.seed("project_3", [{ subject: viewer, role: "viewer" }], "tenant_b");
		const usage = await lab.sharing.customRoles.usage?.({
			tenantId,
			roles: [
				{ resourceType: "project", label: "viewer" },
				{ resourceType: "project", label: "custom:none" },
			],
		});
		expect(usage).toEqual({
			ok: true,
			code: "COUNTED",
			tenantId,
			usage: [
				{ resourceType: "project", label: "viewer", memberships: 2, invitations: 0 },
				{ resourceType: "project", label: "custom:none", memberships: 0, invitations: 0 },
			],
		});
		expect(
			await lab.sharing.customRoles.usage?.({
				tenantId,
				roles: [{ resourceType: "folder", label: "viewer" }],
			}),
		).toEqual({ ok: false, code: "UNKNOWN_RESOURCE_TYPE" });
		expect(await lab.sharing.customRoles.usage?.({ tenantId, roles: "x" as never })).toEqual({
			ok: false,
			code: "INVALID_ROLES",
		});
	});
});
