import { sharingAdapterContractSubjects } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	membershipKeys,
	membershipRole,
	owner,
	project,
	sameOwnership,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Direct adapter reads: exact membership projection and the eligibility fence. */

export const projectsDirectMembershipsBySubject: ContractCaseDefinition = {
	name: "projects direct memberships by exact subject type and id without changing ownership",
	async run(factory) {
		const test = await fixture(factory);
		const projectionUser = sharingAdapterContractSubjects.projectionUser;
		const projectionService = sharingAdapterContractSubjects.projectionService;
		const projectionUnrelated = sharingAdapterContractSubjects.projectionUnrelated;
		await test.seed(project.id, [
			{ subject: projectionUser, role: "editor" },
			{ subject: projectionService, role: "viewer" },
			{ subject: projectionUnrelated, role: "viewer" },
		]);
		const full = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(full, "an unprojected scalar read must return the seeded resource");
		equal(
			membershipKeys(full.memberships).join(","),
			membershipKeys([
				{ subject: projectionUser, role: "editor" },
				{ subject: projectionService, role: "viewer" },
				{ subject: projectionUnrelated, role: "viewer" },
			]).join(","),
			"omitting requestingPrincipals must retain every direct membership",
		);
		const fullBatch = await test.adapter.readAccessBatch({
			tenantId: tenantA,
			resourceIds: [project.id],
			requiredEligibleSubjects: [owner],
		});
		equal(fullBatch.length, 1, "an unprojected batch read must return the seeded resource");
		equal(
			membershipKeys(fullBatch[0]?.memberships ?? []).join(","),
			membershipKeys(full.memberships).join(","),
			"omitting requestingPrincipals must retain every batch membership",
		);

		for (const expected of [projectionUser, projectionService, projectionUnrelated]) {
			const scalar = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [owner],
				requestingPrincipals: [expected],
			});
			truthy(scalar, "a projected scalar read must return the seeded resource");
			equal(scalar.memberships.length, 1, "a projected scalar read must return one membership");
			equal(
				scalar.memberships[0]?.subject.type,
				expected.type,
				"projection must match subject type",
			);
			equal(scalar.memberships[0]?.subject.id, expected.id, "projection must match subject id");
			equal(
				scalar.memberships[0]?.role,
				membershipRole(full.memberships, expected),
				"projection must retain the matching member role",
			);
			equal(
				sameOwnership(scalar.ownership, full.ownership),
				true,
				"projection must not change ownership",
			);

			const batch = await test.adapter.readAccessBatch({
				tenantId: tenantA,
				resourceIds: [project.id],
				requiredEligibleSubjects: [owner],
				requestingPrincipals: [expected],
			});
			equal(batch.length, 1, "a projected batch read must return the seeded resource");
			equal(batch[0]?.memberships.length, 1, "a projected batch read must return one membership");
			equal(
				batch[0]?.memberships[0]?.subject.type,
				expected.type,
				"batch projection must match subject type",
			);
			equal(
				batch[0]?.memberships[0]?.subject.id,
				expected.id,
				"batch projection must match subject id",
			);
			equal(
				batch[0]?.memberships[0]?.role,
				membershipRole(full.memberships, expected),
				"batch projection must retain the matching member role",
			);
			equal(
				sameOwnership(batch[0]?.ownership, full.ownership),
				true,
				"batch projection must not change ownership",
			);
		}

		const combined = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
			requestingPrincipals: [projectionUser, projectionService],
		});
		truthy(combined, "a multi-principal projection must return the seeded resource");
		equal(
			membershipKeys(combined.memberships).join(","),
			membershipKeys(
				full.memberships.filter((membership) => membership.subject.id !== projectionUnrelated.id),
			).join(","),
			"a multi-principal projection must return exactly the requested principals' memberships",
		);
		const combinedBatch = await test.adapter.readAccessBatch({
			tenantId: tenantA,
			resourceIds: [project.id],
			requiredEligibleSubjects: [owner],
			requestingPrincipals: [projectionService, projectionUnrelated],
		});
		equal(
			membershipKeys(combinedBatch[0]?.memberships ?? []).join(","),
			membershipKeys(
				full.memberships.filter(
					(membership) =>
						membership.subject.type !== projectionUser.type ||
						membership.subject.id !== projectionUser.id,
				),
			).join(","),
			"a multi-principal batch projection must compare exact (type, id) pairs",
		);

		const ownerScalar = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
			requestingPrincipals: [owner],
		});
		truthy(ownerScalar, "an owner projection must return the seeded resource");
		equal(
			ownerScalar.memberships.length,
			0,
			"ownership must not appear as a direct membership in a scalar projection",
		);
		equal(
			sameOwnership(ownerScalar.ownership, full.ownership),
			true,
			"an owner scalar projection must retain ownership",
		);
		const ownerBatch = await test.adapter.readAccessBatch({
			tenantId: tenantA,
			resourceIds: [project.id],
			requiredEligibleSubjects: [owner],
			requestingPrincipals: [owner],
		});
		equal(ownerBatch.length, 1, "an owner batch projection must return the seeded resource");
		equal(
			ownerBatch[0]?.memberships.length,
			0,
			"ownership must not appear as a direct membership in a batch projection",
		);
		equal(
			sameOwnership(ownerBatch[0]?.ownership, full.ownership),
			true,
			"an owner batch projection must retain ownership",
		);

		equal(
			await test.adapter.readAccess({
				tenantId: tenantB,
				resourceId: project.id,
				requiredEligibleSubjects: [],
				requestingPrincipals: [projectionUser],
			}),
			undefined,
			"a projected scalar read must remain tenant-scoped",
		);
		equal(
			(
				await test.adapter.readAccessBatch({
					tenantId: tenantB,
					resourceIds: [project.id],
					requiredEligibleSubjects: [],
					requestingPrincipals: [projectionUser],
				})
			).length,
			0,
			"a projected batch read must remain tenant-scoped",
		);
	},
};

export const failsClosedWhenRequiredSubjectLosesEligibility: ContractCaseDefinition = {
	name: "fails closed when a required subject loses tenant eligibility after the read",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: editor, role: "editor" }]);
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner, editor],
		});
		truthy(before, "seeded resource must be readable while every subject is eligible");

		await test.revokeTenantEligibility(editor);

		equal(
			await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [editor],
			}),
			undefined,
			"readAccess must fail closed once a required subject is ineligible",
		);
		equal(
			(
				await test.adapter.readAccessBatch({
					tenantId: tenantA,
					resourceIds: [project.id],
					requiredEligibleSubjects: [editor],
				})
			).length,
			0,
			"readAccessBatch must fail closed once a required subject is ineligible",
		);

		const mutated = await test.adapter.applyMutation({
			tenantId: tenantA,
			resourceId: project.id,
			expectedResourceVersion: before.resourceVersion,
			expectedSharingRevision: before.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, editor],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			audit: {
				id: "eligibility-fence-audit",
				tenantId: tenantA,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				action: "member.granted",
				subject: viewer,
				occurredAt: test.now(),
				idempotencyKey: "eligibility-fence",
			},
			idempotencyKey: "eligibility-fence",
			idempotencyFingerprint: "eligibility-fence-fingerprint",
		});
		equal(
			mutated.status,
			"invalid",
			"applyMutation must reject a stale required subject rather than commit",
		);
		equal(
			mutated.status === "invalid" ? mutated.reason : undefined,
			"identity_ineligible",
			"a stale required subject must be reported as identity_ineligible",
		);

		const after = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(after, "the resource must survive a fenced mutation");
		equal(
			after.sharingRevision,
			before.sharingRevision,
			"a fenced mutation must not advance the sharing revision",
		);
		equal(
			membershipRole(after.memberships, viewer),
			undefined,
			"a fenced mutation must not add the member it was asked to grant",
		);
	},
};
