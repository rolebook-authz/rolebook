import { sharingAdapterContractSubjects } from "../fixtures.js";
import {
	auditKeys,
	type ContractCaseDefinition,
	equal,
	fixture,
	membershipRole,
	owner,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Tenant isolation, and workspace membership never becoming private-resource access. */

export const tenantScopesEveryOperation: ContractCaseDefinition = {
	name: "tenant-scopes authorization, mutation, and accessible-resource queries",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		equal(
			(
				await tenant(test.sharing, owner, tenantB).authorize({
					resource: project,
					action: "read",
				})
			).code,
			"NOT_FOUND_OR_DENIED",
			"cross-tenant read must be hidden",
		);
		equal(
			(
				await tenant(test.sharing, owner, tenantB).listAccessible({
					type: "project",
					action: "read",
					limit: 10,
				})
			).resources.length,
			0,
			"cross-tenant list must be empty",
		);
		equal(
			(
				await tenant(test.sharing, owner, tenantB).execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "viewer",
					idempotencyKey: "cross-tenant",
				})
			).code,
			"NOT_TENANT_MEMBER",
			"cross-tenant mutation must fail as an ineligible actor",
		);
		equal(
			(await tenant(test.sharing, viewer).authorize({ resource: project, action: "read" })).allowed,
			false,
			"failed cross-tenant mutation must not change source tenant",
		);

		// Everyone is ineligible in tenant_b, so the module refuses the calls above before storage
		// is consulted. The adapter must scope every read and write by tenant on its own: these are
		// the calls a module instance serving another tenant would send it.
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable in its own tenant");
		equal(
			await test.adapter.readAccess({
				tenantId: tenantB,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			}),
			undefined,
			"readAccess must not find a resource through another tenant",
		);
		equal(
			(
				await test.adapter.readAccessBatch({
					tenantId: tenantB,
					resourceIds: [project.id],
					requiredEligibleSubjects: [],
				})
			).length,
			0,
			"readAccessBatch must not find a resource through another tenant",
		);
		const crossTenant = await test.adapter.applyMutation({
			tenantId: tenantB,
			resourceId: project.id,
			expectedResourceVersion: before.resourceVersion,
			expectedSharingRevision: before.sharingRevision,
			actor: owner,
			// Nothing for the eligibility fence to refuse: the tenant scope alone must stop the write.
			requiredEligibleSubjects: [],
			requiredAuthorizationFacts: [],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			audit: {
				id: "audit-cross-tenant-direct",
				tenantId: tenantB,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: viewer,
				action: "member.granted",
				occurredAt: test.now(),
				idempotencyKey: "cross-tenant-direct",
			},
			idempotencyKey: "cross-tenant-direct",
			idempotencyFingerprint: "cross-tenant-direct",
		});
		equal(
			crossTenant.status,
			"not_found",
			"applyMutation must not find a resource through another tenant",
		);
		const after = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(after, "a cross-tenant mutation must leave the resource in its own tenant");
		equal(
			after.sharingRevision,
			before.sharingRevision,
			"a cross-tenant mutation must not advance the sharing revision",
		);
		equal(
			membershipRole(after.memberships, viewer),
			undefined,
			"a cross-tenant mutation must not change memberships in the resource's own tenant",
		);
		equal(
			auditKeys(await test.readAudits()).includes("cross-tenant-direct"),
			false,
			"a cross-tenant mutation must not leave audit evidence",
		);
		for (const [includeAllTenantResources, resourceIds] of [
			[false, []],
			[true, [project.id]],
		] as const) {
			const page = await test.adapter.listCandidates({
				tenantId: tenantB,
				principals: [owner],
				includeAllTenantResources,
				resourceIds,
				limit: 10,
			});
			equal(
				page.candidates.length,
				0,
				`listCandidates must not surface another tenant's resource${
					includeAllTenantResources ? " even when the listing is hinted with its ID" : ""
				}`,
			);
			equal(page.exhausted, true, "an empty cross-tenant candidate listing must be exhausted");
		}
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: viewer },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-in-tenant",
		});
		truthy(issued.ok && issued.invitation, "owner must issue invitation in the home tenant");
		equal(
			await test.adapter.readInvitation({
				tenantId: tenantB,
				resourceId: project.id,
				invitationId: issued.invitation.id,
			}),
			undefined,
			"readInvitation must not find an invitation through another tenant",
		);
		truthy(
			await test.adapter.readInvitation({
				tenantId: tenantA,
				resourceId: project.id,
				invitationId: issued.invitation.id,
			}),
			"the invitation must be readable in its own tenant",
		);
		// An applied idempotency key is visible only through its own tenant.
		const current = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(current, "the resource must be readable before the home-tenant grant");
		const applied = await test.adapter.applyMutation({
			tenantId: tenantA,
			resourceId: project.id,
			expectedResourceVersion: current.resourceVersion,
			expectedSharingRevision: current.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, viewer],
			requiredAuthorizationFacts: [],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			audit: {
				id: "audit-home-tenant-grant",
				tenantId: tenantA,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: viewer,
				action: "member.granted",
				occurredAt: test.now(),
				idempotencyKey: "home-tenant-grant",
			},
			idempotencyKey: "home-tenant-grant",
			idempotencyFingerprint: "home-tenant-grant",
		});
		equal(applied.status, "applied", "the home-tenant grant must apply");
		equal(
			auditKeys(await test.readAudits()).includes("home-tenant-grant"),
			true,
			"the home-tenant grant must append its audit event",
		);
		equal(
			(
				await test.adapter.readMutationIdempotency({
					tenantId: tenantB,
					resourceId: project.id,
					idempotencyKey: "home-tenant-grant",
					idempotencyFingerprint: "home-tenant-grant",
				})
			).status,
			"missing",
			"readMutationIdempotency must not find a key through another tenant",
		);
		equal(
			(
				await test.adapter.readMutationIdempotency({
					tenantId: tenantA,
					resourceId: project.id,
					idempotencyKey: "home-tenant-grant",
					idempotencyFingerprint: "home-tenant-grant",
				})
			).status,
			"already_applied",
			"the applied key must be visible in its own tenant",
		);
	},
};

export const keepsWorkspaceMembershipOutOfResourceAccess: ContractCaseDefinition = {
	name: "does not turn workspace membership into private resource access",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		equal(
			(await tenant(test.sharing, viewer).authorize({ resource: project, action: "read" })).code,
			"NOT_FOUND_OR_DENIED",
			"eligible tenant member without project membership must be denied",
		);
		equal(
			(
				await tenant(test.sharing, viewer).listAccessible({
					type: "project",
					action: "read",
					limit: 10,
				})
			).resources.length,
			0,
			"private project must not appear in member list",
		);
	},
};

export const rejectsIneligibleOutsider: ContractCaseDefinition = {
	name: "rejects an ineligible outsider in the home tenant",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const outsiderTenant = tenant(test.sharing, sharingAdapterContractSubjects.outsider);
		equal(
			(await outsiderTenant.authorize({ resource: project, action: "read" })).code,
			"NOT_FOUND_OR_DENIED",
			"ineligible outsider authorize must not distinguish a live home-tenant resource",
		);
		equal(
			(
				await outsiderTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: viewer,
					role: "viewer",
					idempotencyKey: "outsider-grant",
				})
			).code,
			"NOT_TENANT_MEMBER",
			"ineligible outsider mutation must fail closed",
		);
	},
};
