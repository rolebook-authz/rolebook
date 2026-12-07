import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	owner,
	project,
	sameOwnership,
	tenant,
	tenantA,
	tenantB,
	truthy,
} from "../support.js";

/* Resource deletion and cross-tenant moves outside a lifecycle transaction. */

const decimalRevision = /^\d+$/;

/**
 * Sharing revisions are opaque decimal strings (`SharingAccessSnapshot.sharingRevision`), and an
 * adapter's revision floor keeps every revision it writes above the ones a key has held, so a
 * post-move revision must compare greater than the last pre-move one, not merely differ from it.
 */
function revisionAdvanced(before: string, after: string): boolean {
	return (
		decimalRevision.test(before) && decimalRevision.test(after) && BigInt(after) > BigInt(before)
	);
}

export const failsClosedAfterDeletionAndMove: ContractCaseDefinition = {
	name: "fails closed after resource deletion and rejects non-atomic tenant moves by default",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const deletion = await test.adapter.resourceDeleted({
			tenantId: tenantA,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: test.now(),
		});
		if (deletion !== "unsupported") {
			equal(deletion, "applied", "deletion must remove sharing state");
			equal(
				await test.adapter.readAccess({
					tenantId: tenantA,
					resourceId: project.id,
					requiredEligibleSubjects: [owner],
				}),
				undefined,
				"deletion must remove the resource from direct reads",
			);
			equal(
				(
					await test.adapter.readAccessBatch({
						tenantId: tenantA,
						resourceIds: [project.id],
						requiredEligibleSubjects: [owner],
					})
				).length,
				0,
				"deletion must remove the resource from batch reads",
			);
		}
		equal(
			(await tenant(test.sharing, owner).authorize({ resource: project, action: "read" })).code,
			deletion === "unsupported" ? "ALLOWED" : "NOT_FOUND_OR_DENIED",
			"standalone deletion must either fail closed or remove sharing state",
		);
		equal(
			(
				await tenant(test.sharing, owner).listAccessible({
					type: "project",
					action: "read",
					limit: 10,
				})
			).resources.length,
			deletion === "unsupported" ? 1 : 0,
			"standalone deletion must either fail closed or remove sharing state",
		);

		// A cross-tenant move re-attaches only the owner at the destination: the source's ordinary
		// memberships and invitations are dropped, so an old-tenant member or invitee never gains
		// access in the new tenant. Seed both so an applied move has something to leave behind.
		const moved = await fixture(factory);
		await moved.seed(project.id, [{ subject: editor, role: "editor" }]);
		const issued = await tenant(moved.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-before-move",
		});
		truthy(issued.ok && issued.invitation, "owner must issue an invitation before the move");
		const invitationId = issued.invitation.id;
		const before = await moved.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		truthy(before, "seeded resource must be readable before the move");
		const result = await moved.adapter.resourceMoved({
			fromTenantId: tenantA,
			toTenantId: tenantB,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "move",
			occurredAt: moved.now(),
		});
		if (result === "applied") {
			equal(
				(
					await tenant(moved.sharing, owner, tenantA).authorize({
						resource: project,
						action: "read",
					})
				).allowed,
				false,
				"atomic move must remove source-tenant access",
			);
			// At the adapter, with no eligibility input: the source key itself must be empty, not
			// merely fenced off from the owner.
			equal(
				await moved.adapter.readAccess({
					tenantId: tenantA,
					resourceId: project.id,
					requiredEligibleSubjects: [],
				}),
				undefined,
				"an applied move must leave no sharing state at the source key",
			);
			equal(
				(
					await moved.adapter.readAccessBatch({
						tenantId: tenantA,
						resourceIds: [project.id],
						requiredEligibleSubjects: [],
					})
				).length,
				0,
				"an applied move must remove the resource from source-tenant batch reads",
			);
			equal(
				await moved.adapter.readInvitation({
					tenantId: tenantA,
					resourceId: project.id,
					invitationId,
				}),
				undefined,
				"an applied move must leave no invitation at the source key",
			);
			equal(
				(
					await tenant(moved.sharing, owner, tenantA).listAccessible({
						type: "project",
						action: "read",
						limit: 10,
					})
				).resources.length,
				0,
				"an applied move must remove the resource from source-tenant listings",
			);
			// A delete that reports itself as a move satisfies everything above; the destination
			// tells the two apart. Nothing is eligible in tenant_b, so read it without a fence.
			const after = await moved.adapter.readAccess({
				tenantId: tenantB,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			});
			truthy(after, "an applied move must place the resource at the destination tenant");
			equal(after.tenantId, tenantB, "the moved resource must report the destination tenant");
			truthy(
				sameOwnership(after.ownership, before.ownership),
				"an applied move must keep the resource's owner",
			);
			truthy(
				revisionAdvanced(before.sharingRevision, after.sharingRevision),
				`an applied move must advance the sharing revision past the source's ${before.sharingRevision}, received ${after.sharingRevision}`,
			);
			equal(
				after.memberships.length,
				0,
				"an applied move must not carry the source's ordinary memberships to the destination",
			);
			equal(
				await moved.adapter.readInvitation({
					tenantId: tenantB,
					resourceId: project.id,
					invitationId,
				}),
				undefined,
				"an applied move must not carry the source's invitations to the destination",
			);
		} else {
			equal(
				result,
				"unsupported",
				"cross-tenant move must fail closed unless adapter atomically supports it",
			);
		}
	},
};
