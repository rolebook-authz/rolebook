import type { PolicyRule } from "@rolebook/core";
import {
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../fixtures.js";
import { type PolicyVersionsContractFactory, policyContractPolicies } from "../policy-fixtures.js";
import { equal, truthy } from "../support.js";

const { owner, editor, viewer, invitee } = sharingAdapterContractSubjects;
const { primary: tenantA, secondary: tenantB } = sharingAdapterContractTenants;
const tenantC = "tenant_c" as const;
const project = sharingAdapterContractProject;
const actor = { type: owner.type, id: owner.id };
const expiresAt = new Date("2025-01-15T00:00:00.000Z");

type Sharing = Awaited<ReturnType<PolicyVersionsContractFactory["create"]>>["sharing"];

function session(
	sharing: Sharing,
	actorRef: { readonly type: string; readonly id: string },
	tenantId: string = tenantA,
) {
	return sharing.forTenant({ tenantId, actor: actorRef });
}

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

async function defined(
	sharing: Sharing,
	input: {
		readonly tenantId?: string;
		readonly name:
			| "custom:commenter"
			| "custom:reader"
			| "custom:exporter"
			| "custom:x"
			| "custom:y";
		readonly template: string;
		readonly rules: readonly PolicyRule[];
		readonly expectedRevision: string;
	},
) {
	const result = await sharing.customRoles.define({
		tenantId: input.tenantId ?? tenantA,
		resourceType: "project",
		name: input.name,
		template: input.template,
		rules: input.rules,
		expectedRevision: input.expectedRevision,
		actor,
	});
	equal(result.ok, true, `${input.name} is defined`);
	if (!result.ok) throw new Error(result.code);
	return result.revision;
}

export interface CustomRolesCase {
	readonly name: string;
	run(factory: PolicyVersionsContractFactory): Promise<void>;
}

export const customRolesCases: readonly CustomRolesCase[] = [
	{
		name: "defines a custom role within the template ceiling and grants it",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: editor, role: "editor" }]);
			const revision = await defined(test.sharing, {
				name: "custom:commenter",
				template: "viewer",
				rules: [allow("project:read"), allow("project:comment")],
				expectedRevision: "0",
			});
			equal(revision, "1", "the first custom role is revision 1");
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "custom:commenter",
				idempotencyKey: "grant-commenter",
			});
			equal(granted.ok, true, "the owner grants the custom role");
			if (granted.ok) {
				equal(
					granted.policyVersion?.includes(";tenant-roles:1"),
					true,
					"the grant reports the tenant-role revision",
				);
			}
			const comment = await session(test.sharing, viewer).authorize({
				resource: project,
				action: "comment",
			});
			equal(comment.allowed, true, "the holder can comment");
			equal(
				comment.decision?.policyVersion?.endsWith(";tenant-roles:1"),
				true,
				"the decision reports tenant-roles:1",
			);
			await defined(test.sharing, {
				name: "custom:reader",
				template: "editor",
				rules: [allow("project:read")],
				expectedRevision: "1",
			});
			const byEditor = await session(test.sharing, editor).execute({
				kind: "grantRole",
				resource: project,
				subject: invitee,
				role: "custom:reader",
				idempotencyKey: "grant-reader",
			});
			equal(byEditor.ok, true, "a non-owner editor can grant a role inside the editor template");
		},
	},
	{
		name: "refuses a custom role above the template ceiling",
		async run(factory) {
			const test = await factory.create();
			const exporter = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:exporter",
				template: "viewer",
				rules: [allow("project:export")],
				expectedRevision: "0",
				actor,
			});
			equal(exporter.ok, false, "export is above the viewer template");
			if (!exporter.ok && exporter.code === "CEILING_EXCEEDED") {
				equal(
					exporter.permissions.join(","),
					"project:export",
					"the uncovered permission is export",
				);
			} else {
				throw new Error("expected CEILING_EXCEEDED");
			}
			const wildcard = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:exporter",
				template: "editor",
				rules: [allow("project:*")],
				expectedRevision: "0",
				actor,
			});
			equal(wildcard.ok, false, "a project wildcard is above the editor template");
			if (!wildcard.ok && wildcard.code === "CEILING_EXCEEDED") {
				equal(
					wildcard.permissions.join(","),
					"project:transfer_ownership",
					"the editor template does not cover ownership transfer",
				);
			} else {
				throw new Error("expected CEILING_EXCEEDED");
			}
		},
	},
	{
		name: "carries every template deny into the custom role",
		async run(factory) {
			const test = await factory.create();
			await defined(test.sharing, {
				name: "custom:reader",
				template: "editor",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			const listed = await test.sharing.customRoles.list({ tenantId: tenantA });
			equal(listed.ok, true, "the tenant lists its custom roles");
			if (!listed.ok) return;
			const role = listed.roles.find((item) => item.name === "custom:reader");
			truthy(role, "custom:reader is listed");
			equal(
				role.effectiveRules.some(
					(rule) =>
						rule.effect === "deny" &&
						rule.permission === "project:export" &&
						JSON.stringify(rule.where ?? null).includes("tenant_b"),
				),
				true,
				"the editor template's tenant_b export deny is carried",
			);
		},
	},
	{
		name: "isolates custom roles per tenant",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			await defined(test.sharing, {
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			const listed = await test.sharing.customRoles.list({ tenantId: tenantB });
			equal(listed.ok, true, "tenant_b lists");
			if (listed.ok) equal(listed.roles.length, 0, "tenant_b has no custom roles");
			const granted = await session(test.sharing, owner, tenantB).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "custom:reader",
				idempotencyKey: "grant-other-tenant",
			});
			equal(granted.ok, false, "tenant_b cannot grant tenant_a's custom role");
			if (!granted.ok) {
				equal(
					granted.code === "ROLE_NOT_ALLOWED" || granted.code === "NOT_TENANT_MEMBER",
					true,
					"the grant fails closed",
				);
			}
			const rows = await test.store.readTenantRoles({ tenantId: tenantB });
			equal(rows.roles.length, 0, "tenant_b stores no custom roles");
		},
	},
	{
		name: "fails memberships closed when their custom role is deleted",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: editor, role: "editor" }]);
			const revision = await defined(test.sharing, {
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			equal(
				(
					await session(test.sharing, owner).execute({
						kind: "grantRole",
						resource: project,
						subject: viewer,
						role: "custom:reader",
						idempotencyKey: "grant-then-delete",
					})
				).ok,
				true,
				"the holder receives the custom role",
			);
			const removed = await test.sharing.customRoles.remove({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: revision,
				actor,
			});
			equal(removed.ok, true, "the role is deleted");
			equal(
				(await session(test.sharing, viewer).authorize({ resource: project, action: "read" }))
					.allowed,
				false,
				"the holder is denied",
			);
			const described = await session(test.sharing, owner).describeAccess({ resource: project });
			equal(described.ok, true, "the owner can still describe the resource");
			if (described.ok) {
				equal(
					described.access.members.some(
						(member) => member.subject.id === viewer.id && member.roleUnavailable === true,
					),
					true,
					"the deleted role is listed as unavailable",
				);
			}
			const changed = await session(test.sharing, editor).execute({
				kind: "changeRole",
				resource: project,
				subject: viewer,
				role: "editor",
				idempotencyKey: "change-unavailable",
			});
			equal(changed.ok, false, "a non-owner cannot change the unavailable membership");
			if (!changed.ok) equal(changed.code, "FORBIDDEN", "the change is forbidden");
			const revoked = await session(test.sharing, owner).execute({
				kind: "revokeMember",
				resource: project,
				subject: viewer,
				idempotencyKey: "revoke-unavailable",
			});
			equal(revoked.ok, true, "the owner revokes the unavailable membership");
			const retired = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: removed.ok ? removed.revision : "0",
				actor,
			});
			equal(retired.ok, false, "the retired name cannot be reused");
			if (!retired.ok) equal(retired.code, "CUSTOM_ROLE_NAME_RETIRED", "the name stays retired");
		},
	},
	{
		name: "narrows holders immediately when a custom role is narrowed",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const revision = await defined(test.sharing, {
				name: "custom:commenter",
				template: "viewer",
				rules: [allow("project:read"), allow("project:comment")],
				expectedRevision: "0",
			});
			equal(
				(
					await session(test.sharing, owner).execute({
						kind: "grantRole",
						resource: project,
						subject: viewer,
						role: "custom:commenter",
						idempotencyKey: "grant-wide",
					})
				).ok,
				true,
				"the holder receives comment",
			);
			const peer = await test.createPeer();
			equal(
				(await session(peer, viewer).authorize({ resource: project, action: "comment" })).allowed,
				true,
				"the peer caches the wide role",
			);
			const narrowed = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: revision,
				actor,
			});
			equal(narrowed.ok, true, "the role drops comment");
			equal(
				(await session(test.sharing, viewer).authorize({ resource: project, action: "comment" }))
					.allowed,
				false,
				"this instance denies the holder on the next request",
			);
			equal(
				(await session(peer, viewer).authorize({ resource: project, action: "comment" })).allowed,
				true,
				"the peer still serves the previous revision inside the refresh interval",
			);
			test.setNow(new Date(test.now().getTime() + 1_000));
			equal(
				(await session(peer, viewer).authorize({ resource: project, action: "comment" })).allowed,
				false,
				"the peer denies comment after refreshIntervalMs",
			);
		},
	},
	{
		name: "fails a mutation closed when tenant custom roles change before commit",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			test.beforeNextApply(async () => {
				await defined(test.sharing, {
					name: "custom:reader",
					template: "viewer",
					rules: [allow("project:read")],
					expectedRevision: "0",
				});
			});
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-during-define",
			});
			equal(granted.ok, false, "the grant loses the revision race");
			if (!granted.ok)
				equal(granted.code, "TENANT_ROLES_CHANGED", "the fence reports the new revision");
		},
	},
	{
		name: "makes custom roles above a narrowed template unavailable after publish",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			await defined(test.sharing, {
				name: "custom:commenter",
				template: "viewer",
				rules: [allow("project:read"), allow("project:comment")],
				expectedRevision: "0",
			});
			equal(
				(
					await session(test.sharing, owner).execute({
						kind: "grantRole",
						resource: project,
						subject: viewer,
						role: "custom:commenter",
						idempotencyKey: "grant-before-publish",
					})
				).ok,
				true,
				"the holder receives the role",
			);
			const saved = await test.sharing.policies.saveDraft({
				policy: policyContractPolicies.v2,
				actor,
			});
			equal(saved.ok, true, "v2 is drafted");
			if (!saved.ok) return;
			const preview = await test.sharing.policies.previewCustomRoles({
				candidate: saved.digest,
				limit: 10,
			});
			equal(preview.ok, true, "preview reports the tenant");
			if (preview.ok) {
				const change = preview.tenants
					.flatMap((tenant) => tenant.roles)
					.find((role) => role.name === "custom:commenter");
				truthy(change, "preview reports the role that would lose availability");
				equal(
					change.candidateStatus,
					"exceeds_template",
					"the candidate marks the role above the template",
				);
				equal(
					change.permissionsAboveTemplate?.join(","),
					"project:comment",
					"comment is above the narrowed viewer template",
				);
			}
			const published = await test.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			});
			equal(published.ok, true, "v2 activates");
			const listed = await test.sharing.customRoles.list({ tenantId: tenantA });
			equal(listed.ok, true, "the role is still listed");
			if (listed.ok) {
				const role = listed.roles.find((item) => item.name === "custom:commenter");
				equal(
					role?.status,
					"exceeds_template",
					"the published template makes the role unavailable",
				);
				equal(role?.permissionsAboveTemplate?.join(","), "project:comment", "comment is uncovered");
			}
			equal(
				(await session(test.sharing, viewer).authorize({ resource: project, action: "comment" }))
					.allowed,
				false,
				"the holder's binding fails closed",
			);
			equal(
				(await session(test.sharing, viewer).authorize({ resource: project, action: "read" }))
					.allowed,
				false,
				"an unavailable custom role grants nothing",
			);
		},
	},
	{
		name: "accepts invitations to available custom roles and refuses deleted ones",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const revision = await defined(test.sharing, {
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			const issued = await session(test.sharing, owner).execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "custom:reader",
				expiresAt,
				idempotencyKey: "issue-live",
			});
			equal(issued.ok, true, "the owner invites the custom role");
			if (!issued.ok || !issued.invitation) return;
			const accepted = await session(test.sharing, invitee).execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "accept-live",
			});
			equal(accepted.ok, true, "an available custom role can be accepted");
			const second = await session(test.sharing, owner).execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: editor },
				role: "custom:reader",
				expiresAt,
				idempotencyKey: "issue-doomed",
			});
			equal(second.ok, true, "a second invitation is issued while the role is available");
			if (!second.ok || !second.invitation) return;
			const removed = await test.sharing.customRoles.remove({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: revision,
				actor,
			});
			equal(removed.ok, true, "the role is deleted");
			const refused = await session(test.sharing, editor).execute({
				kind: "acceptInvitation",
				resource: project,
				token: second.invitation.token,
				idempotencyKey: "accept-deleted",
			});
			equal(refused.ok, false, "acceptance fails after the role is deleted");
			if (!refused.ok) {
				equal(
					refused.code,
					"INVITATION_UNAVAILABLE",
					"deletion closes the invitation even for the owner who created it",
				);
			}
		},
	},
	{
		name: "bounds custom roles per tenant",
		async run(factory) {
			const test = await factory.create();
			let revision = "0";
			for (let index = 0; index < 32; index += 1) {
				revision = await defined(test.sharing, {
					name: `custom:r${index}` as "custom:reader",
					template: "viewer",
					rules: [allow("project:read")],
					expectedRevision: revision,
				});
			}
			const overflow = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:overflow",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: revision,
				actor,
			});
			equal(overflow.ok, false, "the 33rd custom role is refused");
			if (!overflow.ok)
				equal(overflow.code, "TOO_MANY_CUSTOM_ROLES", "a tenant holds at most 32 live roles");
		},
	},
	{
		name: "rejects stale revisions",
		async run(factory) {
			const test = await factory.create();
			await defined(test.sharing, {
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			const stale = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			});
			equal(stale.ok, false, "a stale revision is refused");
			if (!stale.ok)
				equal(stale.code, "REVISION_CONFLICT", "the write reports a revision conflict");
		},
	},
	{
		name: "fails closed on a custom label the tenant never defined",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "custom:ghost" }]);
			equal(
				(await session(test.sharing, viewer).authorize({ resource: project, action: "read" }))
					.allowed,
				false,
				"the holder of an undefined custom role is denied",
			);
			const described = await session(test.sharing, owner).describeAccess({ resource: project });
			equal(described.ok, false, "describing an undefined custom role fails closed");
			if (!described.ok) equal(described.code, "NOT_FOUND_OR_DENIED", "the description is denied");
			const revoked = await session(test.sharing, owner).execute({
				kind: "revokeMember",
				resource: project,
				subject: viewer,
				idempotencyKey: "revoke-ghost",
			});
			equal(revoked.ok, true, "the owner can revoke the undefined membership");
		},
	},
	{
		name: "fences on the revision of a tenant whose only custom role is unavailable",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const revision = await defined(test.sharing, {
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			const removed = await test.sharing.customRoles.remove({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: revision,
				actor,
			});
			equal(removed.ok, true, "the only custom role is deleted");
			const decision = await session(test.sharing, owner).authorize({
				resource: project,
				action: "read",
			});
			equal(
				decision.decision?.policyVersion?.includes(";tenant-roles:"),
				false,
				"no available role adds a tenant suffix",
			);
			test.beforeNextApply(async () => {
				await defined(test.sharing, {
					name: "custom:commenter",
					template: "viewer",
					rules: [allow("project:read")],
					expectedRevision: removed.ok ? removed.revision : "0",
				});
			});
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-after-empty",
			});
			equal(granted.ok, false, "the grant sees the revision change");
			if (!granted.ok)
				equal(granted.code, "TENANT_ROLES_CHANGED", "an empty tenant still fences its revision");
		},
	},
	{
		name: "keeps identical labels with different definitions apart across tenants",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [], tenantA);
			await test.seed("project_c", [], tenantC);
			await defined(test.sharing, {
				tenantId: tenantA,
				name: "custom:x",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
			});
			await defined(test.sharing, {
				tenantId: tenantA,
				name: "custom:y",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "1",
			});
			await defined(test.sharing, {
				tenantId: tenantC,
				name: "custom:x",
				template: "editor",
				rules: [allow("project:read"), allow("project:update")],
				expectedRevision: "0",
			});
			const resourceC = { type: "project" as const, id: "project_c" };
			equal(
				(
					await session(test.sharing, owner, tenantA).execute({
						kind: "grantRole",
						resource: project,
						subject: viewer,
						role: "custom:x",
						idempotencyKey: "grant-a",
					})
				).ok,
				true,
				"tenant_a grants its own definition",
			);
			equal(
				(
					await session(test.sharing, owner, tenantC).execute({
						kind: "grantRole",
						resource: resourceC,
						subject: viewer,
						role: "custom:x",
						idempotencyKey: "grant-c",
					})
				).ok,
				true,
				"tenant_c grants its own definition",
			);
			equal(
				(
					await session(test.sharing, viewer, tenantA).authorize({
						resource: project,
						action: "update",
					})
				).allowed,
				false,
				"tenant_a's custom:x cannot update",
			);
			equal(
				(
					await session(test.sharing, viewer, tenantC).authorize({
						resource: resourceC,
						action: "update",
					})
				).allowed,
				true,
				"tenant_c's custom:x can update",
			);
			const versionA = (
				await session(test.sharing, viewer, tenantA).authorize({
					resource: project,
					action: "read",
				})
			).decision?.policyVersion;
			const versionC = (
				await session(test.sharing, viewer, tenantC).authorize({
					resource: resourceC,
					action: "read",
				})
			).decision?.policyVersion;
			equal(versionA?.endsWith(";tenant-roles:2"), true, "tenant_a is on its own revision");
			equal(versionC?.endsWith(";tenant-roles:1"), true, "tenant_c is on its own revision");
		},
	},
];
