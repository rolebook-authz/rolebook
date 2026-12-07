import { describe, expect, test } from "bun:test";
import { createCursorSealers } from "../src/cursors.js";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	generateListingCursorKey,
	InvalidCursorError,
	type TenantCustomRoles,
} from "../src/index.js";
import { listSubjectAccess, MAX_SUBJECT_ACCESS_SCAN } from "../src/subject-access.js";
import { createPolicyLab, editor, owner, projectRef, viewer } from "./policy-harness.js";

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
