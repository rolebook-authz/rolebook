import type {
	ApplyMutationRequest,
	SharingAdapter,
	TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	auditKeys,
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	ids,
	membershipRole,
	owner,
	project,
	tenant,
	tenantA,
	truthy,
	viewer,
} from "../support.js";

/* Fence results are booleans: anything else, including a truthy string, fails closed. */

export const failsClosedOnNonBooleanFenceResults: ContractCaseDefinition = {
	name: "treats a non-boolean fence or fact-revalidation result as ineligible on every path",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [{ subject: editor, role: "editor" }]);
		const snapshot = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(snapshot, "seeded resource must be readable before the fence misbehaves");
		// Adapters with a lifecycle transaction seam gate deletes behind the same fence. Prove the
		// seam works with an honest fence first, so the later refusal is attributable to the fence.
		// Standalone resourceDeleted/resourceMoved carry no eligibility input and are not gated.
		const lifecycle = test.adapter as SharingAdapter & {
			withLifecycleTransaction?: <T>(operation: (transaction: never) => Promise<T>) => Promise<T>;
			resourceDeletedInTransaction?: (transaction: never, input: unknown) => Promise<unknown>;
		};
		const withLifecycleTransaction = lifecycle.withLifecycleTransaction;
		const deleteInTransaction = lifecycle.resourceDeletedInTransaction;
		let deletes = 0;
		let deleting = "";
		const deleteResource = async (transaction: unknown) => {
			deletes += 1;
			await test.deleteApplicationResource?.(deleting, transaction);
			return "applied" as const;
		};
		const deleteRequest = (resourceId: string, version: string, revision: string) => ({
			tenantId: tenantA,
			resourceId,
			expectedResourceVersion: version,
			expectedSharingRevision: revision,
			actor: owner,
			requiredEligibleSubjects: [owner],
			idempotencyKey: `fence-delete-${resourceId}`,
			idempotencyFingerprint: `fence-delete-${resourceId}`,
			occurredAt: test.now(),
			deleteResource,
		});
		if (withLifecycleTransaction && deleteInTransaction && test.deleteApplicationResource) {
			await test.seed("project_2");
			deleting = "project_2";
			const second = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: "project_2",
				requiredEligibleSubjects: [owner],
			});
			truthy(second, "second seeded resource must be readable");
			equal(
				await withLifecycleTransaction((transaction) =>
					deleteInTransaction(
						transaction,
						deleteRequest("project_2", second.resourceVersion, second.sharingRevision),
					),
				),
				"applied",
				"a lifecycle delete must apply while the fence answers true",
			);
			equal(deletes, 1, "the application delete callback must run once for the applied delete");
			// An applied delete removes the sharing state too, not only the application row.
			equal(
				await test.adapter.readAccess({
					tenantId: tenantA,
					resourceId: "project_2",
					requiredEligibleSubjects: [owner],
				}),
				undefined,
				"an applied lifecycle delete must remove the resource from direct reads",
			);
			equal(
				ids(
					(
						await tenant(test.sharing, owner).listAccessible({
							type: "project",
							action: "read",
							limit: 10,
						})
					).resources,
				).join(","),
				project.id,
				"an applied lifecycle delete must remove the resource from accessible listings",
			);
		}

		await test.useNonBooleanFences();
		equal(
			await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [owner],
			}),
			undefined,
			"readAccess must fail closed on a non-boolean fence result",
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
			"readAccessBatch must fail closed on a non-boolean fence result",
		);
		const mutation = {
			tenantId: tenantA,
			resourceId: project.id,
			expectedResourceVersion: snapshot.resourceVersion,
			expectedSharingRevision: snapshot.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, viewer],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			audit: {
				id: "audit-non-boolean-grant",
				tenantId: tenantA,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: viewer,
				action: "member.granted",
				occurredAt: test.now(),
				idempotencyKey: "non-boolean-grant",
			},
			idempotencyKey: "non-boolean-grant",
			idempotencyFingerprint: "non-boolean-grant",
		} as const;
		const granted = await test.adapter.applyMutation({
			...mutation,
			requiredAuthorizationFacts: [],
		});
		equal(
			granted.status === "invalid" ? granted.reason : granted.status,
			"identity_ineligible",
			"applyMutation must fail closed on a non-boolean eligibility fence result",
		);
		const factChecked = await test.adapter.applyMutation({
			...mutation,
			requiredEligibleSubjects: [owner, viewer],
			requiredAuthorizationFacts: [
				{
					type: "contract.workspace-role",
					tenantId: tenantA,
					subject: owner,
					values: { role: "admin" },
				},
			],
			audit: {
				...mutation.audit,
				id: "audit-non-boolean-fact",
				idempotencyKey: "non-boolean-fact",
			},
			idempotencyKey: "non-boolean-fact",
			idempotencyFingerprint: "non-boolean-fact",
		});
		equal(
			factChecked.status === "invalid" ? factChecked.reason : factChecked.status,
			"identity_ineligible",
			"applyMutation must fail closed on a non-boolean fact revalidation result",
		);
		if (withLifecycleTransaction && deleteInTransaction) {
			const before = deletes;
			deleting = project.id;
			equal(
				await withLifecycleTransaction((transaction) =>
					deleteInTransaction(
						transaction,
						deleteRequest(project.id, snapshot.resourceVersion, snapshot.sharingRevision),
					),
				),
				"identity_ineligible",
				"a lifecycle delete must fail closed on a non-boolean fence result",
			);
			equal(deletes, before, "the application delete callback must not run after a failed fence");
		}
		// Nothing above may have changed storage: the snapshot before the fence misbehaved is final.
		equal(
			(await test.readAudits()).some(
				(event) =>
					event.idempotencyKey.startsWith("non-boolean") ||
					event.idempotencyKey === `fence-delete-${project.id}`,
			),
			false,
			"a non-boolean fence result must not leave audit evidence of a mutation",
		);
	},
};

/**
 * The case above flips both fences at once, and an adapter may consult the eligibility fence
 * first, so it cannot tell an adapter that revalidates facts from one that drops them. This case
 * leaves the eligibility fence honest: only the fact revalidation can refuse the fact-carrying
 * mutation, and the same mutation without facts proves nothing else was in the way.
 */
export const failsClosedOnNonBooleanFactRevalidation: ContractCaseDefinition = {
	name: "treats a non-boolean fact-revalidation result as ineligible while the eligibility fence stays honest",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const snapshot = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(snapshot, "seeded resource must be readable");
		const grant = (
			idempotencyKey: string,
			requiredAuthorizationFacts: readonly TransactionalAuthorizationFact[],
		): ApplyMutationRequest => ({
			tenantId: tenantA,
			resourceId: project.id,
			expectedResourceVersion: snapshot.resourceVersion,
			expectedSharingRevision: snapshot.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, viewer],
			requiredAuthorizationFacts,
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			audit: {
				id: `audit-${idempotencyKey}`,
				tenantId: tenantA,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: viewer,
				action: "member.granted",
				occurredAt: test.now(),
				idempotencyKey,
			},
			idempotencyKey,
			idempotencyFingerprint: idempotencyKey,
		});
		// The hook is required: without these assertions an adapter that discards every fact would
		// pass the suite, since the fact-free mutation below clears the honest eligibility fence.
		await test.useNonBooleanFactRevalidation();
		truthy(
			await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [owner, viewer],
			}),
			"the eligibility fence must keep answering true while only the fact revalidation misbehaves",
		);
		const factChecked = await test.adapter.applyMutation(
			grant("non-boolean-fact-only", [
				{
					type: "contract.workspace-role",
					tenantId: tenantA,
					subject: owner,
					values: { role: "admin" },
				},
			]),
		);
		equal(
			factChecked.status === "invalid" ? factChecked.reason : factChecked.status,
			"identity_ineligible",
			"applyMutation must fail closed on a non-boolean fact-revalidation result although every subject is eligible",
		);
		const unchanged = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(unchanged, "a fenced mutation must retain the resource");
		equal(
			unchanged.sharingRevision,
			snapshot.sharingRevision,
			"a non-boolean fact-revalidation result must not advance the sharing revision",
		);
		equal(
			membershipRole(unchanged.memberships, viewer),
			undefined,
			"a non-boolean fact-revalidation result must not add the member it was asked to grant",
		);
		equal(
			auditKeys(await test.readAudits()).includes("non-boolean-fact-only"),
			false,
			"a non-boolean fact-revalidation result must not leave audit evidence of a mutation",
		);
		const factFree = await test.adapter.applyMutation(grant("fact-free-grant", []));
		equal(
			factFree.status,
			"applied",
			"the same mutation without facts must still pass the honest eligibility fence",
		);
		const after = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(after, "the fact-free grant must retain the resource");
		equal(
			membershipRole(after.memberships, viewer),
			"viewer",
			"the fact-free grant must persist its membership",
		);
		equal(
			(await test.readAudits()).some(
				(event) => event.idempotencyKey === "fact-free-grant" && event.action === "member.granted",
			),
			true,
			"the fact-free grant must append its audit event",
		);
	},
};
