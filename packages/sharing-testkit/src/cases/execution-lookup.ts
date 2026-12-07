import type {
	SettledRecordPruner,
	SharingAdapter,
	SharingCommand,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import { type SharingAdapterContractFixture, sharingAdapterContractSubjects } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	owner,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* `TenantSharing.lookupExecution`: a pure read of an idempotent change's durable outcome. */

const DAY = 24 * 60 * 60 * 1_000;
const { outsider } = sharingAdapterContractSubjects;

type Command = SharingCommand<SharingResourceConfigurations>;
type Fixture = SharingAdapterContractFixture;
type Lookup = NonNullable<SharingAdapter["lookupMutationIdempotency"]>;

const grant = (idempotencyKey: string, role = "viewer"): Command => ({
	kind: "grantRole",
	resource: project,
	subject: viewer,
	role,
	idempotencyKey,
});

/**
 * The adapter's pure read. Required: without it `createSharing()` offers no `lookupExecution`, and
 * the contract holds every adapter to the lookup.
 */
function adapterLookup(test: Fixture): Lookup {
	const read = test.adapter.lookupMutationIdempotency;
	truthy(typeof read === "function", "the adapter must implement lookupMutationIdempotency");
	return (input) => read.call(test.adapter, input);
}

function lookupOf(
	test: Fixture,
	actor: { readonly type: string; readonly id: string },
	tenantId: string = tenantA,
) {
	const lookup = tenant(test.sharing, actor, tenantId).lookupExecution;
	truthy(typeof lookup === "function", "the fixture's tenants must offer lookupExecution");
	return lookup;
}

/**
 * What a lookup must not change. The whole store when the fixture can enumerate it; otherwise the
 * resource's revision, memberships and audit events, and every audit event the fixture records.
 */
async function observed(test: Fixture): Promise<string> {
	if (test.storeSnapshot) return test.storeSnapshot();
	const access = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [],
	});
	const events = await test.adapter.listAuditEvents({
		tenantId: tenantA,
		resourceId: project.id,
		limit: 100,
	});
	return JSON.stringify([
		access?.sharingRevision,
		access?.memberships.map((membership) => [membership.subject, membership.role]),
		events?.events.map((event) => event.id),
		await test.readAudits(),
	]);
}

/** Run `read` and require that it changed nothing the store holds. */
async function unchanged<T>(test: Fixture, read: () => Promise<T>, what: string): Promise<T> {
	const before = await observed(test);
	const result = await read();
	// Compared whole; the message names the operation, not the store's contents.
	truthy((await observed(test)) === before, `${what} must write nothing`);
	return result;
}

export const looksUpExecutionOutcomes: ContractCaseDefinition = {
	name: "looks up an idempotent change's committed outcome without executing it",
	async run(factory) {
		const test = await fixture(factory);
		const read = adapterLookup(test);
		await test.seed(project.id, [{ subject: editor, role: "editor" }]);
		const ownerLookup = lookupOf(test, owner);

		// Never executed: not found, and the lookup neither executes nor reserves the key.
		const unseen = await unchanged(test, () => ownerLookup(grant("lookup-first")), "a lookup");
		equal(unseen.status, "not_found", "a key never executed is not found");
		const applied = await tenant(test.sharing, owner).execute(grant("lookup-first"));
		truthy(applied.ok && applied.code === "APPLIED", "the looked-up command still applies");

		const committed = await unchanged(test, () => ownerLookup(grant("lookup-first")), "a lookup");
		truthy(committed.status === "committed", "the committed command is found");
		equal(committed.result.code, "ALREADY_APPLIED", "the result is the replay's code");
		equal(
			committed.result.sharingRevision,
			applied.sharingRevision,
			"the result carries the revision the commit produced",
		);
		const replay = await tenant(test.sharing, owner).execute(grant("lookup-first"));
		truthy(replay.ok, "the replay succeeds");
		equal(
			JSON.stringify(committed.result),
			JSON.stringify(replay),
			"the lookup answers exactly what a replay answers",
		);

		// The precondition is not part of the command's identity.
		const conditional = await ownerLookup({
			...grant("lookup-first"),
			expectedSharingRevision: "999",
		});
		equal(conditional.status, "committed", "expectedSharingRevision does not bind the lookup");

		// Another command under the key is a mismatch, for an actor who may see the resource.
		equal(
			(await unchanged(test, () => ownerLookup(grant("lookup-first", "editor")), "a lookup"))
				.status,
			"different_command",
			"another command recorded under the key is a mismatch",
		);
		// The fingerprint binds the actor: the same command looked up by another actor is not theirs.
		equal(
			(await lookupOf(test, editor)(grant("lookup-first"))).status,
			"different_command",
			"another actor's command under the key is a mismatch for a member who sees the resource",
		);
		// An eligible actor without access cannot learn that the key, or the resource, exists.
		equal(
			(await unchanged(test, () => lookupOf(test, invitee)(grant("lookup-first")), "a lookup"))
				.status,
			"not_found",
			"an actor without access learns nothing about another command's record",
		);
		equal(
			(await lookupOf(test, invitee)(grant("lookup-unseen"))).status,
			"not_found",
			"and the answer matches a key nobody used",
		);

		// Refused before any read.
		const elsewhere = await lookupOf(test, owner, tenantB)(grant("lookup-first"));
		equal(elsewhere.status, "refused", "an actor outside the tenant is refused");
		if (elsewhere.status === "refused")
			equal(elsewhere.code, "NOT_TENANT_MEMBER", "with the execute refusal");
		const outside = await lookupOf(test, outsider)(grant("lookup-first"));
		equal(outside.status, "refused", "an actor the identity adapter does not resolve is refused");
		if (outside.status === "refused")
			equal(outside.code, "NOT_TENANT_MEMBER", "with the execute refusal");
		const unknownType = await ownerLookup({
			...grant("lookup-first"),
			resource: { type: "unknown_type", id: project.id },
		});
		equal(unknownType.status, "refused", "an unknown resource type is refused");
		if (unknownType.status === "refused")
			equal(unknownType.code, "NOT_FOUND_OR_DENIED", "as execute refuses it");
		const malformed = await ownerLookup({ ...grant("lookup-first"), idempotencyKey: "" });
		equal(malformed.status, "refused", "a command that does not capture is refused");

		// The adapter's read writes nothing either, for a resource or a tenant with no rows at all.
		const probe = {
			idempotencyKey: "lookup-first",
			idempotencyFingerprint: "not-the-fingerprint",
		};
		equal(
			(
				await unchanged(
					test,
					() => read({ tenantId: tenantA, resourceId: "project_unseeded", ...probe }),
					"an adapter lookup of a resource with no rows",
				)
			).status,
			"missing",
			"a resource with no rows holds no record",
		);
		equal(
			(
				await unchanged(
					test,
					() => read({ tenantId: "tenant_fresh", resourceId: "project_fresh", ...probe }),
					"an adapter lookup in a tenant with no rows",
				)
			).status,
			"missing",
			"a tenant with no rows holds no record",
		);
		// Tenant-scoped at the adapter: the same resource ID and key in another tenant, where the
		// resource exists too, holds no record of this tenant's key (not even a mismatch).
		if (test.seedInTenant) await test.seedInTenant(tenantB, project.id);
		equal(
			(await read({ tenantId: tenantB, resourceId: project.id, ...probe })).status,
			"missing",
			"a key recorded in one tenant is not readable through another",
		);
		equal(
			(await read({ tenantId: tenantA, resourceId: project.id, ...probe })).status,
			"conflict",
			"while the same read in the recording tenant finds it",
		);
	},
};

function pruning(adapter: SharingAdapter): (SharingAdapter & SettledRecordPruner) | undefined {
	const candidate = adapter as Partial<SettledRecordPruner>;
	return typeof candidate.pruneSettledRecords === "function"
		? (adapter as SharingAdapter & SettledRecordPruner)
		: undefined;
}

interface LifecycleSeam {
	withLifecycleTransaction?: <T>(operation: (transaction: never) => Promise<T>) => Promise<T>;
	resourceDeletedInTransaction?: (transaction: never, input: unknown) => Promise<unknown>;
	resourceMovedInTransaction?: (transaction: never, input: unknown) => Promise<unknown>;
}

/** Delete the seeded resource: standalone, or through the lifecycle seam. `undefined`: neither. */
async function deleteResource(test: Fixture): Promise<string | undefined> {
	const standalone = await test.adapter.resourceDeleted({
		tenantId: tenantA,
		resourceId: project.id,
		actor: owner,
		idempotencyKey: "lookup-delete",
		occurredAt: test.now(),
	});
	if (standalone !== "unsupported") return standalone;
	const seam = test.adapter as SharingAdapter & LifecycleSeam;
	const withTransaction = seam.withLifecycleTransaction;
	const deleteIn = seam.resourceDeletedInTransaction;
	if (!withTransaction || !deleteIn || !test.deleteApplicationResource) return undefined;
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the resource is readable before its delete");
	return String(
		await withTransaction.call(seam, (transaction) =>
			deleteIn.call(seam, transaction, {
				tenantId: tenantA,
				resourceId: project.id,
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "lookup-delete",
				idempotencyFingerprint: "lookup-delete",
				occurredAt: test.now(),
				deleteResource: async (inner: unknown) => {
					await test.deleteApplicationResource?.(project.id, inner);
					return "applied" as const;
				},
			}),
		),
	);
}

/** Move the seeded resource to tenant_b: standalone, or through the lifecycle seam. */
async function moveResource(test: Fixture): Promise<string | undefined> {
	const standalone = await test.adapter.resourceMoved({
		fromTenantId: tenantA,
		toTenantId: tenantB,
		resourceId: project.id,
		actor: owner,
		idempotencyKey: "lookup-move",
		occurredAt: test.now(),
	});
	if (standalone !== "unsupported") return standalone;
	const seam = test.adapter as SharingAdapter & LifecycleSeam;
	const withTransaction = seam.withLifecycleTransaction;
	const moveIn = seam.resourceMovedInTransaction;
	if (!withTransaction || !moveIn || !test.moveApplicationResource || !test.grantTenantEligibility)
		return undefined;
	await test.grantTenantEligibility(tenantB, owner);
	const state = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [owner],
	});
	truthy(state, "the resource is readable before its move");
	return String(
		await withTransaction.call(seam, (transaction) =>
			moveIn.call(seam, transaction, {
				fromTenantId: tenantA,
				toTenantId: tenantB,
				resourceId: project.id,
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				resultingResourceVersion: "lookup-moved",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "lookup-move",
				idempotencyFingerprint: "lookup-move",
				occurredAt: test.now(),
				moveResource: async (inner: unknown) =>
					(await test.moveApplicationResource?.({
						resourceId: project.id,
						toTenantId: tenantB,
						resultingResourceVersion: "lookup-moved",
						transaction: inner,
					})) ?? "conflict",
			}),
		),
	);
}

export const lookupNeverReportsAbsenceAsProof: ContractCaseDefinition = {
	name: "answers not_found, never proof of absence, once a committed record is gone",
	async run(factory) {
		// Pruned by retention: the change stays applied, the record is gone, the lookup is not_found.
		const test = await fixture(factory);
		adapterLookup(test);
		await test.seed();
		const applied = await tenant(test.sharing, owner).execute(grant("lookup-pruned"));
		truthy(applied.ok, "the grant applies");
		const adapter = pruning(test.adapter);
		if (adapter) {
			test.setNow(new Date(test.now().getTime() + DAY + 1));
			const pruned = await adapter.pruneSettledRecords({
				scope: { tenantId: tenantA },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			});
			truthy(pruned.deleted.idempotency >= 1, "the record is pruned");
			equal(
				(await lookupOf(test, owner)(grant("lookup-pruned"))).status,
				"not_found",
				"a pruned record is not found",
			);
			const access = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			});
			truthy(
				access?.memberships.some(
					(membership) =>
						membership.subject.type === viewer.type && membership.subject.id === viewer.id,
				),
				"the change the pruned record described is still in place: not_found is not absence",
			);
		}

		// Removed with the resource: a delete clears the key's records.
		const deleted = await fixture(factory);
		await deleted.seed();
		truthy(
			(await tenant(deleted.sharing, owner).execute(grant("lookup-deleted"))).ok,
			"the grant applies before the delete",
		);
		const deletion = await deleteResource(deleted);
		if (deletion !== undefined) {
			equal(deletion, "applied", "the delete applies");
			equal(
				(await lookupOf(deleted, owner)(grant("lookup-deleted"))).status,
				"not_found",
				"a deleted resource's record is not found",
			);
		}

		// Moved to another tenant: the move clears the source key's records.
		const moved = await fixture(factory);
		await moved.seed();
		truthy(
			(await tenant(moved.sharing, owner).execute(grant("lookup-moved"))).ok,
			"the grant applies before the move",
		);
		const move = await moveResource(moved);
		if (move !== undefined && move !== "unsupported") {
			equal(move, "applied", "the move applies");
			equal(
				(await lookupOf(moved, owner)(grant("lookup-moved"))).status,
				"not_found",
				"a record the move cleared at the source is not found",
			);
		}
	},
};
