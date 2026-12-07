import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	membershipRole,
	owner,
	project,
	tenant,
	tenantA,
	truthy,
	viewer,
} from "../support.js";

/* Self-promotion, the dedicated owner-transfer path, and the single-owner invariant. */

export const blocksSelfPromotion: ContractCaseDefinition = {
	name: "blocks self-promotion and requires the dedicated owner-transfer path",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: editor, role: "editor" }]);
		const editorTenant = tenant(test.sharing, editor);
		equal(
			(
				await editorTenant.execute({
					kind: "changeRole",
					resource: project,
					subject: editor,
					role: "viewer",
					idempotencyKey: "self-change",
				})
			).code,
			"SELF_PROMOTION",
			"member cannot change their own role",
		);
		equal(
			(
				await editorTenant.execute({
					kind: "changeRole",
					resource: project,
					subject: editor,
					role: "owner" as never,
					idempotencyKey: "fake-owner-role",
				})
			).code,
			"ROLE_NOT_ALLOWED",
			"owner role must not be an ordinary member role",
		);
		equal(
			(
				await editorTenant.execute({
					kind: "transferOwnership",
					resource: project,
					to: editor,
					idempotencyKey: "editor-takeover",
				})
			).code,
			"FORBIDDEN",
			"non-owner cannot use transfer endpoint",
		);
		const transferred = await tenant(test.sharing, owner).execute({
			kind: "transferOwnership",
			resource: project,
			to: editor,
			formerOwnerRole: "viewer",
			idempotencyKey: "owner-transfer",
		});
		equal(transferred.ok, true, "current owner must be able to transfer ownership");
		const state = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(state, "the transferred resource must remain readable");
		equal(state.ownership.subject.type, editor.type, "ownership must name the new owner's type");
		equal(state.ownership.subject.id, editor.id, "ownership must name the new owner");
		equal(
			membershipRole(state.memberships, owner),
			"viewer",
			"the former owner must hold exactly the requested role",
		);
		equal(
			(
				await editorTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: invitee,
					role: "viewer",
					idempotencyKey: "new-owner-grant",
				})
			).ok,
			true,
			"new owner must receive management authority",
		);
		const formerOwner = tenant(test.sharing, owner);
		equal(
			(await formerOwner.authorize({ resource: project, action: "read" })).allowed,
			true,
			"former owner role must be retained when requested",
		);
		equal(
			(
				await formerOwner.execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "viewer",
					idempotencyKey: "former-owner-grant",
				})
			).code,
			"FORBIDDEN",
			"a former owner must lose management authority with the transfer",
		);
		equal(
			(
				await formerOwner.execute({
					kind: "transferOwnership",
					resource: project,
					to: owner,
					idempotencyKey: "former-owner-reclaim",
				})
			).code,
			"FORBIDDEN",
			"a former owner must not reclaim ownership through the transfer endpoint",
		);
	},
};

export const preservesSingleOwner: ContractCaseDefinition = {
	name: "preserves the single-owner invariant and cannot remove the last owner",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const ownerTenant = tenant(test.sharing, owner);
		equal(
			(
				await ownerTenant.execute({
					kind: "revokeMember",
					resource: project,
					subject: owner,
					idempotencyKey: "remove-owner",
				})
			).ok,
			false,
			"owner is not an ordinary membership row",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "changeRole",
					resource: project,
					subject: owner,
					role: "viewer",
					idempotencyKey: "demote-owner",
				})
			).ok,
			false,
			"owner cannot be demoted via role mutation",
		);
		const snapshot = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(snapshot, "seeded resource must be readable");
		for (const [idempotencyKey, action, mutation] of [
			[
				"adapter-demote-owner",
				"member.role_changed",
				{ kind: "changeRole", subject: owner, role: "viewer" },
			],
			["adapter-revoke-owner", "member.revoked", { kind: "revokeMember", subject: owner }],
		] as const) {
			const outcome = await test.adapter.applyMutation({
				tenantId: tenantA,
				resourceId: project.id,
				expectedResourceVersion: snapshot.resourceVersion,
				expectedSharingRevision: snapshot.sharingRevision,
				actor: editor,
				requiredEligibleSubjects: [editor],
				requiredAuthorizationFacts: [],
				mutation,
				audit: {
					id: `audit-${idempotencyKey}`,
					tenantId: tenantA,
					resourceType: project.type,
					resourceId: project.id,
					actor: editor,
					subject: owner,
					action,
					occurredAt: test.now(),
					idempotencyKey,
				},
				idempotencyKey,
				idempotencyFingerprint: idempotencyKey,
			});
			equal(
				outcome.status === "invalid" ? outcome.reason : outcome.status,
				"last_owner",
				`adapter ${mutation.kind} on the owner must report last_owner`,
			);
		}
		equal(
			(await ownerTenant.authorize({ resource: project, action: "read" })).allowed,
			true,
			"failed owner mutations must retain an owner",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "transferOwnership",
					resource: project,
					to: invitee,
					idempotencyKey: "transfer-single-owner",
				})
			).ok,
			true,
			"ownership transfer is the only replacement operation",
		);
		equal(
			(await tenant(test.sharing, invitee).authorize({ resource: project, action: "read" }))
				.allowed,
			true,
			"replacement owner must have access immediately",
		);
		const replaced = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(replaced, "the transferred resource must remain readable");
		equal(replaced.ownership.subject.id, invitee.id, "ownership must name the replacement owner");
		equal(
			membershipRole(replaced.memberships, owner),
			undefined,
			"a transfer without a former-owner role must leave the former owner no membership",
		);
		equal(
			(await ownerTenant.authorize({ resource: project, action: "read" })).code,
			"NOT_FOUND_OR_DENIED",
			"a former owner without a retained role must lose access",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "viewer",
					idempotencyKey: "former-owner-grant",
				})
			).code,
			"NOT_FOUND_OR_DENIED",
			"a former owner must lose management authority with the transfer",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "transferOwnership",
					resource: project,
					to: owner,
					idempotencyKey: "former-owner-reclaim",
				})
			).code,
			"NOT_FOUND_OR_DENIED",
			"a former owner must not reclaim ownership through the transfer endpoint",
		);
	},
};
