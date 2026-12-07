import type { SharingInvitation } from "@rolebook/sharing";
import { sharingAdapterContractSubjects } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	owner,
	pendingInvitations,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Who has access: pending-invitation listing and the module's access description. */

const SECOND = 1_000;
const HOUR = 60 * 60 * SECOND;
const DAY = 24 * HOUR;

/** The `(createdAt, id)` order every adapter returns pending invitations in. */
function creationOrder(invitations: readonly SharingInvitation[]): readonly string[] {
	return [...invitations]
		.sort(
			(left, right) =>
				left.createdAt.getTime() - right.createdAt.getTime() ||
				(left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
		)
		.map((invitation) => invitation.id);
}

export const listsPendingInvitations: ContractCaseDefinition = {
	name: "lists pending invitations for one resource only",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const other = Object.freeze({ ...project, id: "project_other" });
		await test.seed(other.id);
		const ownerTenant = tenant(test.sharing, owner);
		const issue = async (
			resource: { readonly type: string; readonly id: string },
			recipient: SharingInvitation["recipient"],
			key: string,
		) => {
			// Distinct creation instants keep the expected order independent of ID collation.
			test.setNow(new Date(test.now().getTime() + SECOND));
			const issued = await ownerTenant.execute({
				kind: "issueInvitation",
				resource,
				recipient,
				role: "viewer",
				expiresAt: new Date(test.now().getTime() + DAY),
				idempotencyKey: key,
			});
			truthy(issued.ok && issued.invitation, `the owner must issue ${key}`);
			return issued.invitation;
		};
		const bySubject = await issue(project, { type: "subject", subject: invitee }, "by-subject");
		const byEmail = await issue(
			project,
			{ type: "email", email: String(editor.attributes.email) },
			"by-email",
		);
		const revoked = await issue(project, { type: "subject", subject: viewer }, "revoked");
		const consumed = await issue(
			project,
			{ type: "email", email: String(invitee.attributes.email) },
			"consumed",
		);
		const elsewhere = await issue(other, { type: "subject", subject: invitee }, "elsewhere");
		equal(
			(
				await ownerTenant.execute({
					kind: "revokeInvitation",
					resource: project,
					invitationId: revoked.id,
					idempotencyKey: "revoke",
				})
			).code,
			"APPLIED",
			"the owner must revoke an invitation",
		);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: consumed.token,
					idempotencyKey: "accept",
				})
			).code,
			"APPLIED",
			"the invitee must accept an invitation",
		);
		const pending = await pendingInvitations(test.adapter, {
			tenantId: tenantA,
			resourceId: project.id,
		});
		equal(
			pending.map((invitation) => invitation.id).join(","),
			[bySubject.id, byEmail.id].join(","),
			"only unconsumed, unrevoked invitations of the resource must be listed, oldest first",
		);
		equal(
			creationOrder(pending).join(","),
			pending.map((invitation) => invitation.id).join(","),
			"pending invitations must be in (createdAt, id) order",
		);
		for (const invitation of pending) {
			truthy(
				typeof invitation.tokenDigest === "string" && invitation.tokenDigest.length > 0,
				"the adapter must return complete records, including the token digest",
			);
			equal(invitation.role, "viewer", "a pending invitation must keep its role");
			equal(invitation.createdBy.id, owner.id, "a pending invitation must keep its creator");
			truthy(
				invitation.expiresAt instanceof Date && invitation.createdAt instanceof Date,
				"a pending invitation must carry its dates",
			);
		}
		equal(
			pending[0]?.recipient.type === "subject" && pending[0].recipient.subject.id,
			invitee.id,
			"a subject recipient must be returned",
		);
		equal(
			pending[1]?.recipient.type === "email" && pending[1].recipient.email,
			editor.attributes.email,
			"an email recipient must be returned",
		);
		equal(
			(await pendingInvitations(test.adapter, { tenantId: tenantA, resourceId: other.id }))
				.map((invitation) => invitation.id)
				.join(","),
			elsewhere.id,
			"another resource must list only its own invitations",
		);
		equal(
			(await pendingInvitations(test.adapter, { tenantId: tenantB, resourceId: project.id }))
				.length,
			0,
			"another tenant must list no invitation of the resource",
		);
	},
};

export const describesAccessForInspectors: ContractCaseDefinition = {
	name: "describes access for an inspecting actor and hides it from everyone else",
	async run(factory) {
		const test = await fixture(factory);
		const viewerExpiry = new Date(test.now().getTime() + HOUR);
		await test.seed(project.id, [
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer", expiresAt: viewerExpiry },
		]);
		const invitationExpiry = new Date(test.now().getTime() + 2 * HOUR);
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: invitationExpiry,
			idempotencyKey: "invite",
		});
		truthy(issued.ok && issued.invitation, "the owner must issue the invitation");
		const state = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(state, "the resource must be readable");

		const described = await tenant(test.sharing, owner).describeAccess({ resource: project });
		truthy(described.ok, "the owner must be able to inspect the resource");
		equal(described.code, "DESCRIBED", "a description must report DESCRIBED");
		const access = described.access;
		equal(access.resource.id, project.id, "the description must name the resource");
		equal(access.sharingRevision, state.sharingRevision, "the description must carry the revision");
		equal(access.owner.subject.id, owner.id, "the description must name the owner");
		equal(access.members.length, 2, "the description must list both live members");
		const member = (id: string) => access.members.find((candidate) => candidate.subject.id === id);
		equal(member(editor.id)?.role, "editor", "the editor must be listed with its role label");
		equal(member(editor.id)?.expiresAt, undefined, "a permanent member must carry no expiry");
		equal(member(viewer.id)?.role, "viewer", "the viewer must be listed with its role label");
		equal(
			member(viewer.id)?.expiresAt?.getTime(),
			viewerExpiry.getTime(),
			"an expiring member must carry its expiry",
		);
		truthy(access.invitations, "an actor who manages invitations must see them");
		equal(access.invitations.length, 1, "the pending invitation must be listed");
		const invitation = access.invitations[0];
		truthy(invitation, "the pending invitation must be listed");
		equal(invitation.id, issued.invitation.id, "the invitation must keep its ID");
		equal(
			invitation.recipient.type === "subject" && invitation.recipient.subject.id,
			invitee.id,
			"the invitation must keep its recipient",
		);
		equal(invitation.role, "viewer", "the invitation must keep its role");
		equal(
			invitation.expiresAt.getTime(),
			invitationExpiry.getTime(),
			"the invitation must keep its expiry",
		);
		equal(
			Object.hasOwn(invitation, "tokenDigest"),
			false,
			"a described invitation must carry no token digest at all",
		);

		for (const [actor, tenantId, resource, message] of [
			[editor, tenantA, project, "a member who may not inspect"],
			[sharingAdapterContractSubjects.outsider, tenantA, project, "an outsider"],
			[owner, tenantA, { ...project, id: "project_missing" }, "a missing resource"],
			[owner, tenantB, project, "another tenant"],
		] as const) {
			const denied = await tenant(test.sharing, actor, tenantId).describeAccess({ resource });
			equal(denied.ok, false, `${message} must not get a description`);
			equal(denied.code, "NOT_FOUND_OR_DENIED", `${message} must get the uniform denial`);
		}

		test.setNow(new Date(invitationExpiry.getTime() + HOUR));
		const later = await tenant(test.sharing, owner).describeAccess({ resource: project });
		truthy(later.ok, "the owner must still be able to inspect the resource");
		equal(later.access.members.length, 1, "an expired member must leave the description");
		equal(later.access.members[0]?.subject.id, editor.id, "the live member must remain");
		truthy(later.access.invitations, "an actor who manages invitations must see the list");
		equal(later.access.invitations.length, 0, "an expired invitation must leave the description");
	},
};
