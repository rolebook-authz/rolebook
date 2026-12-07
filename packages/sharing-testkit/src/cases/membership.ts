import type { ApplyMutationRequest } from "@rolebook/sharing";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	membershipRole,
	owner,
	project,
	tenant,
	tenantA,
	truthy,
	viewer,
} from "../support.js";

/* Member grants, concurrent same-version mutations, and immediate revocation. */

export const distinguishesDuplicateAndOwnerGrants: ContractCaseDefinition = {
	name: "distinguishes duplicate member grants from owner grants without mutating state",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
		const ownerTenant = tenant(test.sharing, owner);
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable");
		equal(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "editor",
					idempotencyKey: "duplicate-member",
				})
			).code,
			"MEMBER_ALREADY_EXISTS",
			"granting an existing ordinary member must report a duplicate member",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: owner,
					role: "viewer",
					idempotencyKey: "grant-owner",
				})
			).code,
			"SELF_PROMOTION",
			"owner must not grant a role to themselves",
		);
		const unchanged = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(unchanged, "failed grants must retain the resource");
		equal(
			unchanged.sharingRevision,
			before.sharingRevision,
			"failed grants must not change the sharing revision",
		);
		equal(
			unchanged.memberships.length,
			before.memberships.length,
			"failed grants must not change memberships",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "revokeMember",
					resource: project,
					subject: viewer,
					idempotencyKey: "remove-duplicate-member",
				})
			).code,
			"APPLIED",
			"owner must be able to remove the seeded member",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "editor",
					idempotencyKey: "duplicate-member",
				})
			).code,
			"APPLIED",
			"a failed duplicate grant must not reserve its idempotency key",
		);
	},
};

export const commitsOneConcurrentMutation: ContractCaseDefinition = {
	name: "commits only one concurrent mutation authorized at the same resource versions",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable");
		const requests = [editor, viewer].map((subject): ApplyMutationRequest => {
			const idempotencyKey = `concurrent-grant-${subject.id}`;
			return {
				tenantId: tenantA,
				resourceId: project.id,
				expectedResourceVersion: before.resourceVersion,
				expectedSharingRevision: before.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, subject],
				requiredAuthorizationFacts: [],
				mutation: { kind: "grantRole", subject, role: "viewer" },
				audit: {
					id: `audit-${idempotencyKey}`,
					tenantId: tenantA,
					resourceType: project.type,
					resourceId: project.id,
					actor: owner,
					subject,
					action: "member.granted",
					occurredAt: test.now(),
					idempotencyKey,
				},
				idempotencyKey,
				idempotencyFingerprint: idempotencyKey,
			};
		});
		const results = await Promise.all(
			requests.map((request) => test.adapter.applyMutation(request)),
		);
		equal(
			results.filter((result) => result.status === "applied").length,
			1,
			"same-version mutations must have exactly one winner",
		);
		equal(
			results.filter((result) => result.status === "conflict").length,
			1,
			"the losing same-version mutation must report a conflict",
		);
		const winner = requests[results.findIndex((result) => result.status === "applied")];
		truthy(winner, "the applied mutation must identify its request");
		truthy(winner.mutation.kind === "grantRole", "the winner must be a member grant");
		const after = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(after, "concurrent grants must retain the resource");
		equal(after.memberships.length, 1, "only the winning membership may persist");
		equal(
			membershipRole(after.memberships, winner.mutation.subject),
			"viewer",
			"the persisted membership must match the winner",
		);
		const events = (await test.readAudits()).filter((event) =>
			requests.some((request) => request.idempotencyKey === event.idempotencyKey),
		);
		equal(events.length, 1, "concurrent grants must produce exactly one audit event");
		equal(events[0]?.action, "member.granted", "the winner must produce a grant audit");
		equal(
			events[0]?.idempotencyKey,
			winner.idempotencyKey,
			"the audit must belong to the winning command",
		);
	},
};

export const revokesMembershipImmediately: ContractCaseDefinition = {
	name: "revokes membership immediately for checks and resource lists",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
		const viewerTenant = tenant(test.sharing, viewer);
		equal(
			(await viewerTenant.authorize({ resource: project, action: "read" })).allowed,
			true,
			"member must start with access",
		);
		equal(
			(
				await tenant(test.sharing, owner).execute({
					kind: "revokeMember",
					resource: project,
					subject: viewer,
					idempotencyKey: "revoke-member",
				})
			).ok,
			true,
			"owner must revoke member",
		);
		equal(
			(await viewerTenant.authorize({ resource: project, action: "read" })).allowed,
			false,
			"revocation must affect the next check",
		);
		equal(
			(await viewerTenant.listAccessible({ type: "project", action: "read", limit: 10 })).resources
				.length,
			0,
			"revocation must affect resource list",
		);
	},
};
