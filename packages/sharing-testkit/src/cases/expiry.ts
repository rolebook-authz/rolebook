import type { SharingAccessSnapshot } from "@rolebook/sharing";
import type { SharingAdapterContractFixture, SharingAdapterContractSubject } from "../fixtures.js";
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

/* Time-limited memberships: reads, grants, acceptance, role changes, refusal, and clean-up. */

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;

/** An instant `offset` milliseconds after the fixture's current time. */
function later(test: SharingAdapterContractFixture, offset: number): Date {
	return new Date(test.now().getTime() + offset);
}

/** The complete, unprojected sharing state of one resource, read as the owner. */
async function readAll(
	test: SharingAdapterContractFixture,
	resourceId: string = project.id,
): Promise<SharingAccessSnapshot> {
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, `the resource ${resourceId} must be readable`);
	return state;
}

/** The stored expiry of the subject's membership as epoch milliseconds, `undefined` if permanent. */
function expiryOf(
	state: SharingAccessSnapshot,
	subject: SharingAdapterContractSubject,
): number | undefined {
	const membership = state.memberships.find(
		(candidate) => candidate.subject.type === subject.type && candidate.subject.id === subject.id,
	);
	truthy(membership, `the read must contain ${subject.id}'s membership`);
	return membership.expiresAt?.getTime();
}

export const excludesExpiredMemberships: ContractCaseDefinition = {
	name: "excludes an expired membership from every read and grants nothing through it",
	async run(factory) {
		const test = await fixture(factory);
		const expiresAt = later(test, HOUR);
		await test.seed(project.id, [{ subject: editor, role: "editor", expiresAt }]);
		const reads = async () => {
			const unprojected = await readAll(test);
			const projected = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [editor],
				requestingPrincipals: [editor],
			});
			truthy(projected, "a projected read must return the resource");
			const batch = await test.adapter.readAccessBatch({
				tenantId: tenantA,
				resourceIds: [project.id],
				requiredEligibleSubjects: [editor],
				requestingPrincipals: [editor],
			});
			equal(batch.length, 1, "a batch read must return the resource");
			const batched = batch[0];
			truthy(batched, "a batch read must return the resource");
			return [unprojected, projected, batched] as const;
		};
		for (const state of await reads()) {
			equal(
				membershipRole(state.memberships, editor),
				"editor",
				"every read must include a membership before its expiry",
			);
			equal(
				expiryOf(state, editor),
				expiresAt.getTime(),
				"every read must return the membership's expiry",
			);
		}
		const editorTenant = tenant(test.sharing, editor);
		equal(
			(await editorTenant.authorize({ resource: project, action: "read" })).allowed,
			true,
			"a membership before its expiry must grant its role",
		);
		test.setNow(expiresAt);
		for (const state of await reads()) {
			equal(
				membershipRole(state.memberships, editor),
				undefined,
				"every read must omit a membership at its expiry",
			);
		}
		equal(
			(await editorTenant.authorize({ resource: project, action: "read" })).allowed,
			false,
			"an expired membership must grant nothing",
		);
		const listed = await editorTenant.listAccessible({
			type: "project",
			action: "read",
			limit: 10,
		});
		equal(listed.resources.length, 0, "an expired membership must list no resource");
		equal(listed.exhausted, true, "the listing must be exhausted");
	},
};

export const replacesExpiredMemberships: ContractCaseDefinition = {
	name: "replaces an expired membership on grant and on invitation acceptance",
	async run(factory) {
		const test = await fixture(factory);
		const expiresAt = later(test, HOUR);
		const liveExpiry = later(test, 2 * DAY);
		await test.seed(project.id, [
			{ subject: editor, role: "editor", expiresAt },
			{ subject: invitee, role: "viewer", expiresAt },
		]);
		const live = Object.freeze({ ...project, id: "project_live" });
		await test.seed(live.id, [{ subject: invitee, role: "viewer", expiresAt: liveExpiry }]);
		test.setNow(later(test, HOUR));
		const ownerTenant = tenant(test.sharing, owner);
		equal(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: editor,
					role: "viewer",
					idempotencyKey: "regrant-expired",
				})
			).code,
			"APPLIED",
			"a grant must replace an expired membership",
		);
		const regranted = await readAll(test);
		equal(membershipRole(regranted.memberships, editor), "viewer", "the grant's role must apply");
		equal(expiryOf(regranted, editor), undefined, "a permanent grant must clear the old expiry");

		for (const resource of [project, live]) {
			const issued = await ownerTenant.execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "subject", subject: invitee },
				role: "editor",
				expiresAt: later(test, DAY),
				idempotencyKey: `invite-${resource.id}`,
			});
			truthy(issued.ok && issued.invitation, "the owner must issue the invitation");
			equal(
				(
					await tenant(test.sharing, invitee).execute({
						kind: "acceptInvitation",
						resource,
						token: issued.invitation.token,
						idempotencyKey: `accept-${resource.id}`,
					})
				).code,
				"APPLIED",
				"the invitee must accept the invitation",
			);
		}
		const replaced = await readAll(test);
		equal(
			membershipRole(replaced.memberships, invitee),
			"editor",
			"acceptance must replace an expired membership with the invited role",
		);
		equal(expiryOf(replaced, invitee), undefined, "the replacing membership must be permanent");
		const kept = await readAll(test, live.id);
		equal(
			membershipRole(kept.memberships, invitee),
			"viewer",
			"acceptance must not change a live membership's role",
		);
		equal(
			expiryOf(kept, invitee),
			liveExpiry.getTime(),
			"acceptance must not change a live membership's expiry",
		);
	},
};

export const changesMembershipExpiry: ContractCaseDefinition = {
	name: "keeps, sets, and clears a membership expiry through changeRole",
	async run(factory) {
		const test = await fixture(factory);
		const first = later(test, HOUR);
		await test.seed(project.id, [{ subject: viewer, role: "viewer", expiresAt: first }]);
		const ownerTenant = tenant(test.sharing, owner);
		const change = async (
			role: "editor" | "viewer",
			expiry: Date | null | undefined,
			key: string,
		) =>
			(
				await ownerTenant.execute({
					kind: "changeRole",
					resource: project,
					subject: viewer,
					role,
					...(expiry === undefined ? {} : { expiresAt: expiry }),
					idempotencyKey: key,
				})
			).code;
		equal(await change("editor", undefined, "keep"), "APPLIED", "a change must apply");
		let state = await readAll(test);
		equal(membershipRole(state.memberships, viewer), "editor", "the new role must apply");
		equal(expiryOf(state, viewer), first.getTime(), "omitting expiresAt must keep the expiry");

		const second = later(test, 2 * HOUR);
		equal(await change("viewer", second, "set"), "APPLIED", "a change must apply");
		state = await readAll(test);
		equal(expiryOf(state, viewer), second.getTime(), "a Date must replace the expiry");

		equal(await change("editor", null, "clear"), "APPLIED", "a change must apply");
		state = await readAll(test);
		equal(expiryOf(state, viewer), undefined, "null must make the membership permanent");

		const third = later(test, 3 * HOUR);
		equal(await change("viewer", third, "expire"), "APPLIED", "a change must apply");
		test.setNow(third);
		equal(
			membershipRole((await readAll(test)).memberships, viewer),
			undefined,
			"the membership must expire at its new expiry",
		);
		equal(
			await change("viewer", null, "reinstate"),
			"APPLIED",
			"a change must reinstate an expired membership",
		);
		state = await readAll(test);
		equal(membershipRole(state.memberships, viewer), "viewer", "the reinstated role must apply");
		equal(expiryOf(state, viewer), undefined, "the reinstated membership must be permanent");
	},
};

export const refusesPastMembershipExpiry: ContractCaseDefinition = {
	name: "refuses a membership expiry that is not in the future",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
		const before = await readAll(test);
		const ownerTenant = tenant(test.sharing, owner);
		const invitationExpiry = later(test, DAY);
		for (const [command, message] of [
			[
				{
					kind: "grantRole",
					resource: project,
					subject: editor,
					role: "editor",
					expiresAt: test.now(),
					idempotencyKey: "grant-now",
				},
				"a grant expiring now must be refused",
			],
			[
				{
					kind: "issueInvitation",
					resource: project,
					recipient: { type: "subject", subject: invitee },
					role: "viewer",
					expiresAt: invitationExpiry,
					membershipExpiresAt: new Date(invitationExpiry.getTime() - 1),
					idempotencyKey: "invite-short",
				},
				"an invitation whose membership expires before the invitation must be refused",
			],
			[
				{
					kind: "changeRole",
					resource: project,
					subject: viewer,
					role: "editor",
					expiresAt: later(test, -HOUR),
					idempotencyKey: "change-past",
				},
				"a change to a past expiry must be refused",
			],
		] as const) {
			equal((await ownerTenant.execute(command)).code, "MEMBERSHIP_EXPIRY_INVALID", message);
		}
		const after = await readAll(test);
		equal(
			after.sharingRevision,
			before.sharingRevision,
			"a refused expiry must not change the sharing revision",
		);
		equal(
			membershipRole(after.memberships, editor),
			undefined,
			"a refused grant must not create a membership",
		);
		equal(expiryOf(after, viewer), undefined, "a refused change must keep the membership");
	},
};

export const carriesInvitationMembershipExpiry: ContractCaseDefinition = {
	name: "carries an invitation's membership expiry onto the accepted membership",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const membershipExpiresAt = later(test, 2 * DAY);
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: later(test, DAY),
			membershipExpiresAt,
			idempotencyKey: "invite-contractor",
		});
		truthy(issued.ok && issued.invitation, "the owner must issue the invitation");
		const stored = await test.adapter.readInvitation({
			tenantId: tenantA,
			resourceId: project.id,
			invitationId: issued.invitation.id,
		});
		equal(
			stored?.membershipExpiresAt?.getTime(),
			membershipExpiresAt.getTime(),
			"the stored invitation must carry its membership expiry",
		);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issued.invitation.token,
					idempotencyKey: "accept-contractor",
				})
			).code,
			"APPLIED",
			"the invitee must accept the invitation",
		);
		equal(
			expiryOf(await readAll(test), invitee),
			membershipExpiresAt.getTime(),
			"the accepted membership must carry the invitation's membership expiry",
		);
		const inviteeTenant = tenant(test.sharing, invitee);
		equal(
			(await inviteeTenant.authorize({ resource: project, action: "read" })).allowed,
			true,
			"the accepted membership must grant before its expiry",
		);
		test.setNow(membershipExpiresAt);
		equal(
			membershipRole((await readAll(test)).memberships, invitee),
			undefined,
			"the accepted membership must leave every read at its expiry",
		);
		equal(
			(await inviteeTenant.authorize({ resource: project, action: "read" })).allowed,
			false,
			"the accepted membership must grant nothing after its expiry",
		);
	},
};

export const revokesExpiredMemberships: ContractCaseDefinition = {
	name: "revokes an expired membership so it can be cleaned up",
	async run(factory) {
		const test = await fixture(factory);
		const start = test.now();
		await test.seed(project.id, [
			{ subject: editor, role: "editor", expiresAt: later(test, HOUR) },
		]);
		test.setNow(later(test, HOUR));
		equal(
			(
				await tenant(test.sharing, owner).execute({
					kind: "revokeMember",
					resource: project,
					subject: editor,
					idempotencyKey: "clean-up-expired",
				})
			).code,
			"APPLIED",
			"revoking an expired membership must apply",
		);
		test.setNow(start);
		equal(
			membershipRole((await readAll(test)).memberships, editor),
			undefined,
			"a revoked expired membership must be gone, not only hidden by the clock",
		);
	},
};

export const storesAndExpiresTimeLimitedGrant: ContractCaseDefinition = {
	name: "stores and expires a time-limited grant",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const expiresAt = later(test, HOUR);
		equal(
			(
				await tenant(test.sharing, owner).execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "viewer",
					expiresAt,
					idempotencyKey: "grant-time-limited",
				})
			).code,
			"APPLIED",
			"the owner must grant a time-limited membership",
		);
		const reads = async () => {
			const projected = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [viewer],
				requestingPrincipals: [viewer],
			});
			truthy(projected, "a projected read must return the resource");
			const batch = await test.adapter.readAccessBatch({
				tenantId: tenantA,
				resourceIds: [project.id],
				requiredEligibleSubjects: [owner],
			});
			equal(batch.length, 1, "an unprojected batch read must return the resource");
			const batched = batch[0];
			truthy(batched, "an unprojected batch read must return the resource");
			return [projected, await readAll(test), batched] as const;
		};
		for (const state of await reads()) {
			equal(
				membershipRole(state.memberships, viewer),
				"viewer",
				"every read must include the granted membership before its expiry",
			);
			equal(
				expiryOf(state, viewer),
				expiresAt.getTime(),
				"every read must return the exact expiry the grant stored",
			);
		}
		const viewerTenant = tenant(test.sharing, viewer);
		equal(
			(await viewerTenant.authorize({ resource: project, action: "read" })).allowed,
			true,
			"a granted membership before its expiry must allow",
		);
		test.setNow(later(test, HOUR + 1));
		for (const state of await reads()) {
			equal(
				membershipRole(state.memberships, viewer),
				undefined,
				"every read must omit the granted membership past its expiry",
			);
		}
		equal(
			(await viewerTenant.authorize({ resource: project, action: "read" })).allowed,
			false,
			"a granted membership past its expiry must grant nothing",
		);
	},
};

export const keepsLiveTimeLimitedMembershipOnRegrant: ContractCaseDefinition = {
	name: "keeps a live time-limited membership on a repeated grant",
	async run(factory) {
		const test = await fixture(factory);
		const expiresAt = later(test, HOUR);
		await test.seed(project.id, [{ subject: editor, role: "editor", expiresAt }]);
		const before = await readAll(test);
		equal(
			(
				await tenant(test.sharing, owner).execute({
					kind: "grantRole",
					resource: project,
					subject: editor,
					role: "viewer",
					idempotencyKey: "regrant-live",
				})
			).code,
			"MEMBER_ALREADY_EXISTS",
			"a grant over a live time-limited membership must be refused at the module",
		);
		const applied = await test.adapter.applyMutation({
			tenantId: tenantA,
			resourceId: project.id,
			expectedResourceVersion: before.resourceVersion,
			expectedSharingRevision: before.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, editor],
			requiredAuthorizationFacts: [],
			mutation: { kind: "grantRole", subject: editor, role: "viewer" },
			audit: {
				id: "audit-regrant-live-adapter",
				tenantId: tenantA,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: editor,
				action: "member.granted",
				occurredAt: test.now(),
				idempotencyKey: "regrant-live-adapter",
			},
			idempotencyKey: "regrant-live-adapter",
			idempotencyFingerprint: "regrant-live-adapter",
		});
		equal(applied.status, "invalid", "the adapter must refuse a grant over a live membership");
		equal(
			applied.status === "invalid" ? applied.reason : undefined,
			"member_exists",
			"the adapter must report the live membership as member_exists",
		);
		const after = await readAll(test);
		equal(
			membershipRole(after.memberships, editor),
			"editor",
			"a refused grant must keep the stored role",
		);
		equal(
			expiryOf(after, editor),
			expiresAt.getTime(),
			"a refused grant must keep the stored expiry",
		);
		equal(
			after.sharingRevision,
			before.sharingRevision,
			"a refused grant must not change the sharing revision",
		);
	},
};
