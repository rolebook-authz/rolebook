import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const tenantId = "tenant_a";
const leave = { kind: "leave", resource: projectRef, idempotencyKey: "leave" } as const;
const denied = { ok: false, code: "NOT_FOUND_OR_DENIED" } as const;
const read = { resource: projectRef, action: "read" } as const;
const direct = { subject: viewer, role: "viewer" };
const snapshot = { tenantId, resourceId: projectRef.id, requiredEligibleSubjects: [] };

describe("leave", () => {
	test("a viewer can leave once, and only the eligible actor can replay after losing access", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [direct, { subject: editor, role: "viewer" }]);
		const member = lab.tenant(viewer);
		expect((await member.authorize(read)).allowed).toBe(true);
		const command = { ...leave, expectedSharingRevision: "1" };
		const result = await member.execute(command);
		if (!result.ok) throw new Error(result.code);
		expect(result).toMatchObject({ ok: true, code: "APPLIED", sharingRevision: "2" });
		expect((await member.authorize(read)).allowed).toBe(false);
		expect(await member.execute(command)).toEqual({ ...result, code: "ALREADY_APPLIED" });
		expect(await member.execute({ ...leave, idempotencyKey: "fresh" })).toEqual(denied);
		expect(await lab.tenant(editor).execute(leave)).toEqual({ ok: false, code: "CONFLICT" });
		expect((await lab.tenant(editor).authorize(read)).allowed).toBe(true);
		lab.eligibility.delete(viewer.id);
		expect(await member.execute(command)).toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
		const audit = lab.adapter.readAudit();
		expect(audit).toHaveLength(2);
		expect(audit.at(-1)).toMatchObject({
			action: "member.left",
			actor: viewer,
			subject: viewer,
			idempotencyKey: leave.idempotencyKey,
		});
	});

	test("preview uses the actor, checks the same role and never writes", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [direct, { subject: editor, role: "editor" }]);
		const preview = { kind: "leave", resource: projectRef } as const;
		const member = lab.tenant(viewer);
		expect(await member.previewCommand?.(preview)).toMatchObject({
			ok: true,
			subject: viewer,
			before: { role: "viewer", allowed: { read: true } },
			after: { role: null, allowed: { read: false } },
		});
		expect(await lab.tenant(editor).previewCommand?.(preview)).toEqual({
			ok: false,
			code: "SELF_PROMOTION",
		});
		expect(
			await member.previewCommand?.(
				Object.defineProperty({ ...preview }, "subject", { value: editor }),
			),
		).toEqual(denied);
		expect((await member.authorize(read)).allowed).toBe(true);
		expect(lab.adapter.readAudit()).toHaveLength(1);
	});

	test("a retry after rejoining preserves the new row and cannot affect another tenant", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [direct]);
		lab.seed(undefined, [direct], "tenant_c");
		const member = lab.tenant(viewer);
		const applied = await member.execute(leave);
		if (!applied.ok) throw new Error(applied.code);
		expect(applied).toMatchObject({ ok: true, code: "APPLIED" });
		expect((await lab.tenant(viewer, "tenant_c").authorize(read)).allowed).toBe(true);
		expect(
			await lab.tenant(owner).execute({
				kind: "grantRole",
				resource: projectRef,
				...direct,
				idempotencyKey: "rejoin",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(await member.execute(leave)).toEqual({ ...applied, code: "ALREADY_APPLIED" });
		expect((await member.authorize(read)).allowed).toBe(true);
		expect(await member.execute({ ...leave, idempotencyKey: "next-leave" })).toMatchObject({
			ok: true,
			code: "APPLIED",
		});
	});

	test("a stale revision preserves the membership and leaves the key available", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [direct]);
		const member = lab.tenant(viewer);
		expect(await member.execute({ ...leave, expectedSharingRevision: "0" })).toEqual({
			ok: false,
			code: "SHARING_REVISION_CHANGED",
		});
		expect((await member.authorize(read)).allowed).toBe(true);
		expect(await member.execute({ ...leave, expectedSharingRevision: "1" })).toMatchObject({
			ok: true,
			code: "APPLIED",
		});
	});

	test("leaving requires explicit opt-in", async () => {
		for (const options of [{}, { allowLeave: false }]) {
			const lab = await createPolicyLab(options);
			lab.seed(undefined, [direct]);
			expect(await lab.tenant(viewer).execute(leave)).toEqual(denied);
			expect((await lab.tenant(viewer).authorize(read)).allowed).toBe(true);
		}
	});

	test("owners must transfer and nonmembers cannot leave", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed();
		expect(await lab.tenant(owner).execute(leave)).toEqual({
			ok: false,
			code: "OWNER_TRANSFER_REQUIRED",
		});
		expect(await lab.tenant(viewer).execute(leave)).toEqual(denied);
		expect(lab.adapter.readAudit()).toHaveLength(1);
	});

	test("a membership must still be live when the removal commits", async () => {
		let attempts = 0;
		const lab = await createPolicyLab({
			allowLeave: true,
			wrapAdapter: (adapter) => ({
				...adapter,
				applyMutation(input) {
					attempts += 1;
					lab.advance(1);
					return adapter.applyMutation(input);
				},
			}),
		});
		lab.adapter.seed({
			tenantId,
			resourceId: projectRef.id,
			resource: trustedResource(projectRef),
			owner,
			memberships: [{ ...direct, expiresAt: new Date(lab.now().getTime() + 1) }],
		});
		expect(await lab.tenant(viewer).execute(leave)).toEqual(denied);
		expect(await lab.tenant(viewer).execute({ ...leave, idempotencyKey: "expired" })).toEqual(
			denied,
		);
		expect(attempts).toBe(1);
		expect(lab.adapter.readAudit()).toHaveLength(1);
	});

	test("rejects forged targets and keeps direct self-revocation prohibited", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [direct, { subject: editor, role: "viewer" }]);
		const before = await lab.adapter.readAccess(snapshot);
		const member = lab.tenant(viewer);
		for (const forged of [
			{ ...leave, subject: editor },
			{ ...leave, target: editor },
		])
			expect(await member.execute(forged)).toEqual(denied);
		expect(await member.execute({ ...leave, kind: "revokeMember", subject: viewer })).toEqual({
			ok: false,
			code: "SELF_PROMOTION",
		});
		expect(await lab.adapter.readAccess(snapshot)).toEqual(before);
	});

	test("only the direct row is removed, even when a team has the same id", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		const team = { type: "team", id: viewer.id };
		lab.groups.set(`${tenantId}:${viewer.id}`, [team]);
		lab.seed(undefined, [{ subject: team, role: "viewer" }, direct]);
		const member = lab.tenant(viewer);
		expect(await member.execute(leave)).toMatchObject({ ok: true, code: "APPLIED" });
		expect((await member.authorize(read)).decision?.matched?.via).toEqual(team);
		expect(await member.execute({ ...leave, idempotencyKey: "team-only" })).toEqual(denied);
	});

	test("a nonmatching inherited field deny still prevents leaving", async () => {
		const base = contractPolicy("contract-v1");
		const policy = definePolicy({
			...base,
			roles: {
				...base.roles,
				restricted: {
					scope: "project",
					rules: [
						{
							effect: "deny",
							permission: "project:export",
							fields: ["private"],
							where: { fact: "subject.id", operator: "equals", value: editor.id },
						},
					],
				},
				project_viewer: { ...base.roles.project_viewer, inherits: ["restricted"] },
			},
		} as never);
		const lab = await createPolicyLab({ allowLeave: true, policy });
		lab.seed(undefined, [direct]);
		expect(await lab.tenant(viewer).execute(leave)).toEqual({ ok: false, code: "SELF_PROMOTION" });
		expect((await lab.tenant(viewer).authorize(read)).allowed).toBe(true);
	});

	test.each(["viewer", "editor"] as const)(
		"checks the denies carried from the %s template",
		async (template) => {
			const lab = await createPolicyLab({ allowLeave: true });
			const name = "custom:reader";
			expect(
				await lab.sharing.customRoles.define({
					tenantId,
					resourceType: "project",
					name,
					template,
					rules: [{ effect: "allow", permission: "project:read" }],
					expectedRevision: "0",
					actor: owner,
				}),
			).toMatchObject({ ok: true });
			lab.seed(undefined, [{ subject: viewer, role: name }]);
			const member = lab.tenant(viewer);
			expect((await member.authorize(read)).allowed).toBe(true);
			// The editor template carries a deny for tenant_b even in tenant_a.
			expect(await member.execute(leave)).toMatchObject(
				template === "viewer"
					? { ok: true, code: "APPLIED" }
					: { ok: false, code: "SELF_PROMOTION" },
			);
			expect((await member.authorize(read)).allowed).toBe(template === "editor");
		},
	);

	test("an unavailable custom role cannot be assumed to allow only", async () => {
		const lab = await createPolicyLab({ allowLeave: true });
		lab.seed(undefined, [{ subject: viewer, role: "custom:missing" }]);
		const before = await lab.adapter.readAccess(snapshot);
		expect((await lab.tenant(viewer).execute(leave)).ok).toBe(false);
		expect(await lab.adapter.readAccess(snapshot)).toEqual(before);
		expect(
			await lab.tenant(owner).execute({
				kind: "revokeMember",
				resource: projectRef,
				subject: viewer,
				idempotencyKey: "recover",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});
});
