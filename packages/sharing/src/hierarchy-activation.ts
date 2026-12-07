/**
 * IN-7 activation admission (contract §4 IN-7, R6 §5), backend-neutral over a session bound to one
 * checked transaction per step.
 *
 * Protocol:
 * 1. Inventory runs only while the tenant is `building`. In `building` every membership/ownership
 *    writer is refused (flat writers see A; enrolled writers require `active`), so no membership row
 *    can appear, change or disappear during the inventory: its evidence cannot go stale by a write.
 * 2. Each batch takes B S, A X (state building, exact lifecycle generation and epoch), reads the
 *    full policy pair at its read point, and scans a bounded number of membership rows of every
 *    registered relation in key order, EXPIRED ROWS INCLUDED. The supplied relations must equal the
 *    control profile's persisted descriptor registry: incomplete registration is unavailable. The
 *    inventory scope and the receipt bind the qualified policy identity (v3), read through the
 *    owning store's qualified provider, whose issuer must equal the admission's persisted issuer
 *    binding. Progress is server-owned and resumable; a changed policy pair, configuration
 *    generation, inheriting-type set or lifecycle restarts it. Any blocking row (a reaching allow on a
 *    would-be inheriting scope) refuses; unknown labels are unavailable.
 * 3. The final switch takes B X (a real barrier UPDATE that conflicts with every writer), A X, re-reads
 *    the full policy pair, requires a complete inventory bound to exactly the same lifecycle
 *    generation, policy pair, configuration generation, inheriting types and membership revision, and
 *    commits `active` with a receipt digest and a new lifecycle generation. Nothing else changes.
 */
import type { RolebookPolicy } from "@rolebook/core";
import {
	activationReceipt,
	compareMembershipRelations,
	authorityInventoryScope,
	type AuthorityInput,
	type PersistedAuthority,
} from "./hierarchy-authority-semantics.js";
import {
	type HierarchyAdmissionRow,
	type HierarchyStoreSession,
	requireAdmission,
	validBootstrapDescriptorDigest,
} from "./hierarchy-engine.js";
import {
	classifyInventoryRow,
	type InheritanceTypeConfiguration,
} from "./hierarchy-inheritance.js";
import {
	type QualifiedPolicyIdentityProvider,
	type QualifiedTenantPolicyIdentity,
	requireIssuer,
	requireTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import {
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	nextHierarchyLifecycleState,
} from "./hierarchy-structure.js";

/** One registered membership relation: a bound sharing family and the resource type it stores. */
export interface MembershipRelation {
	readonly resourceType: string;
	readonly sharingTablePrefix: string;
}

export interface MembershipKey {
	readonly resourceId: string;
	readonly subjectType: string;
	readonly subjectId: string;
}

export interface InventoryRow extends MembershipKey {
	readonly role: string;
	readonly expiresAt?: Date;
}

/** Persisted, server-owned inventory progress for one tenant. */
export interface InventoryProgress {
	readonly tenantId: string;
	readonly lifecycleGeneration: string;
	readonly policyGeneration: string;
	readonly tenantRolesRevision: string;
	readonly configurationGeneration: string;
	/** Canonical JSON of the sorted inheriting types and relations the inventory is bound to. */
	readonly scopeDigest: string;
	readonly relationIndex: number;
	readonly cursor: MembershipKey | null;
	readonly rowsScanned: string;
	readonly complete: boolean;
}

/** One row of the profile's immutable descriptor registry. */
export interface RegisteredRelation {
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
}

export interface ActivationSession extends HierarchyStoreSession {
	unplacedResource(tenantId: string): Promise<string | undefined>;
	/** The canonical control profile id this session's qualified names were derived from. */
	readonly controlProfileId: string;
	/** Every descriptor bound to this control profile (its qualified registry), or "malformed". */
	listRegisteredRelations(): Promise<readonly RegisteredRelation[] | "malformed">;
	/** Raw rows (expired included) of one family for the tenant, strictly after `after`, key order. */
	scanMembershipRows(
		relation: MembershipRelation,
		tenantId: string,
		after: MembershipKey | null,
		limit: number,
	): Promise<readonly InventoryRow[]>;
	readInventory(tenantId: string): Promise<InventoryProgress | undefined | "malformed">;
	writeInventory(progress: InventoryProgress): Promise<void>;
	// The policy pair is read ONLY through the qualified provider (G S, T S on captured names).
	readAuthoritySemantics(
		tenantId: string,
		generation: string,
	): Promise<PersistedAuthority | undefined>;
	activateAdmission(
		input: ReturnType<typeof activationReceipt> & {
			readonly tenantId: string;
			readonly expectedLifecycleGeneration: string;
			readonly lifecycleGeneration: string;
			readonly inheritingTypes: readonly string[];
			readonly receiptDigest: string;
			/** Supplement §1: the bootstrap descriptor digest the receipt binds (== A's, == provider's). */
			readonly receiptBootstrapDigest: string;
			/** The validated store snapshot; the immutable issuer columns are never written here. */
			readonly identity: QualifiedTenantPolicyIdentity;
		},
	): Promise<boolean>;
}

export interface ActivationInput extends AuthorityInput {
	readonly tenantId: string;
	readonly authorityEpoch: string;
	readonly policy: RolebookPolicy;
	readonly graph: HierarchyTypeGraph;
	/** The proposed inheriting types (IN-1 opt-in); every one must be enrolled. */
	readonly inheritingTypes: readonly string[];
	/** Supply the same effective runtime configuration used by control activation, including
	 * actions, management permissions and tenant custom-role mappings. Include classified
	 * customRoleViews for all inheriting custom roles in that runtime. */
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	readonly relations: readonly MembershipRelation[];
	readonly configurationGeneration: string;
	/** The policy pair the caller built `policy` from; must equal the store's pair at every step. */
	readonly expectedPolicy: { readonly generation: string; readonly tenantRolesRevision: string };
}

export type InventoryBatchResult =
	| { readonly status: "progress"; readonly rowsScanned: string }
	| { readonly status: "complete"; readonly rowsScanned: string }
	| {
			readonly status: "blocked";
			readonly scope: HierarchyRef;
			readonly subject: { readonly type: string; readonly id: string };
			readonly role: string;
	  };

export const INVENTORY_MAX_BATCH = 500;

async function validateActivationScope(
	session: ActivationSession,
	input: ActivationInput,
	admission: HierarchyAdmissionRow,
	provider: QualifiedPolicyIdentityProvider,
): Promise<QualifiedTenantPolicyIdentity> {
	if (admission.configurationGeneration !== input.configurationGeneration)
		throw new HierarchyUnavailableError("policy_incompatible");
	const inheriting = new Set(input.inheritingTypes);
	if (inheriting.size === 0 || inheriting.size !== input.inheritingTypes.length)
		throw new TypeError("Inheriting types must be a non-empty list of distinct types");
	for (const type of inheriting) {
		if (!admission.enrolledTypes.includes(type) || !input.graph.declared(type))
			throw new HierarchyUnavailableError("policy_incompatible");
	}
	// The registry is the profile's persisted descriptor registry, not the caller's list: every bound
	// family must be supplied, with exactly its persisted resource type, so mislabeling an
	// inheriting family as another type can never classify its grants as clear.
	const bound = await session.listRegisteredRelations();
	if (bound === "malformed") throw new HierarchyUnavailableError("corrupt");
	const supplied = new Map(
		input.relations.map((relation) => [relation.sharingTablePrefix, relation]),
	);
	if (supplied.size !== input.relations.length || bound.length !== supplied.size)
		throw new HierarchyUnavailableError("policy_incompatible");
	for (const relation of bound) {
		const match = supplied.get(relation.sharingTablePrefix);
		if (!match || match.resourceType !== relation.resourceType)
			throw new HierarchyUnavailableError("policy_incompatible");
		if (
			!input.configurations(relation.resourceType) ||
			!input.graph.declared(relation.resourceType)
		)
			throw new HierarchyUnavailableError("policy_incompatible");
	}
	// G S, T S through the qualified provider at this read point (header, full catalog and this
	// profile's exact descriptors validated first). The pair alone is never the identity.
	const identity = requireTenantPolicyIdentity(
		await provider.readTenantIdentity({
			tenantId: input.tenantId,
			controlProfileId: session.controlProfileId,
		}),
		session.controlProfileId,
	);
	// Another issuer is never equivalent, even with equal numbers (v3 §4).
	requireIssuer(identity, admission.policyIssuer);
	if (
		identity.activeGeneration !== input.expectedPolicy.generation ||
		identity.tenantRolesRevision !== input.expectedPolicy.tenantRolesRevision
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	return identity;
}

function sameScope(
	progress: InventoryProgress,
	input: ActivationInput,
	admission: HierarchyAdmissionRow,
	scopeDigest: string,
) {
	return (
		progress.lifecycleGeneration === admission.lifecycleGeneration &&
		progress.policyGeneration === input.expectedPolicy.generation &&
		progress.tenantRolesRevision === input.expectedPolicy.tenantRolesRevision &&
		progress.configurationGeneration === input.configurationGeneration &&
		progress.scopeDigest === scopeDigest
	);
}

/** One bounded, resumable inventory step (step 2 above). */
export async function runInventoryBatch(
	session: ActivationSession,
	input: ActivationInput,
	provider: QualifiedPolicyIdentityProvider,
	batchSize = INVENTORY_MAX_BATCH,
): Promise<InventoryBatchResult> {
	if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > INVENTORY_MAX_BATCH)
		throw new RangeError("Inventory batch size out of range");
	const admission = await requireAdmission(session, input.tenantId, "update", {
		authorityEpoch: input.authorityEpoch,
		states: ["building"],
	});
	const identity = await validateActivationScope(session, input, admission, provider);
	const scope = await authorityInventoryScope(session, input, admission, identity);
	const stored = await session.readInventory(input.tenantId);
	if (stored === "malformed") throw new HierarchyUnavailableError("corrupt");
	let progress: InventoryProgress =
		stored !== undefined && sameScope(stored, input, admission, scope.scopeDigest)
			? stored
			: {
					tenantId: input.tenantId,
					lifecycleGeneration: admission.lifecycleGeneration,
					policyGeneration: input.expectedPolicy.generation,
					tenantRolesRevision: input.expectedPolicy.tenantRolesRevision,
					configurationGeneration: input.configurationGeneration,
					scopeDigest: scope.scopeDigest,
					relationIndex: 0,
					cursor: null,
					rowsScanned: "0",
					complete: false,
				};
	if (progress.complete) return { status: "complete", rowsScanned: progress.rowsScanned };
	const relations = [...input.relations].sort(compareMembershipRelations);
	const inheriting = new Set(input.inheritingTypes);
	let budget = batchSize;
	let scanned = BigInt(progress.rowsScanned);
	while (budget > 0 && progress.relationIndex < relations.length) {
		const relation = relations[progress.relationIndex];
		if (!relation) throw new HierarchyUnavailableError("corrupt");
		const requested = budget;
		const rows = await session.scanMembershipRows(
			relation,
			input.tenantId,
			progress.cursor,
			requested,
		);
		if (rows.length > requested) throw new HierarchyUnavailableError("budget_exhausted");
		for (const row of rows) {
			const classified = classifyInventoryRow({
				policy: input.policy,
				graph: input.graph,
				inheritingTypes: inheriting,
				configuration: input.configurations(relation.resourceType),
				scopeType: relation.resourceType,
				role: row.role,
			});
			if (classified === "unavailable") throw new HierarchyUnavailableError("policy_incompatible");
			if (classified === "blocking" && !scope.matchesPrior)
				return {
					status: "blocked",
					scope: { type: relation.resourceType, id: row.resourceId },
					subject: { type: row.subjectType, id: row.subjectId },
					role: row.role,
				};
		}
		scanned += BigInt(rows.length);
		budget -= rows.length;
		const last = rows.at(-1);
		// Fewer rows than requested: this relation is exhausted. Otherwise more may follow `last`.
		progress =
			rows.length < requested || last === undefined
				? { ...progress, relationIndex: progress.relationIndex + 1, cursor: null }
				: {
						...progress,
						cursor: {
							resourceId: last.resourceId,
							subjectType: last.subjectType,
							subjectId: last.subjectId,
						},
					};
	}
	const complete = progress.relationIndex >= relations.length;
	progress = { ...progress, rowsScanned: scanned.toString(), complete };
	await session.writeInventory(progress);
	return complete
		? { status: "complete", rowsScanned: progress.rowsScanned }
		: { status: "progress", rowsScanned: progress.rowsScanned };
}

export type ActivationResult =
	| { readonly status: "unlinked_resources"; readonly type: string }
	| {
			readonly status: "activated";
			readonly lifecycleGeneration: string;
			readonly receiptDigest: string;
	  }
	| { readonly status: "inventory_incomplete" };

/** The fenced final switch (step 3 above). */
export async function activateHierarchyTenant(
	session: ActivationSession,
	input: ActivationInput,
	provider: QualifiedPolicyIdentityProvider,
	/**
	 * Supplement §1: the owning store's bound first-party bootstrap provider digest (its catalog proof
	 * already ran on this transaction). Never a caller value; absent ⇒ `profile_mismatch`.
	 */
	bootstrap:
		| {
				readonly descriptorDigest: string;
				/** R: lock + prove the admitted bootstrap row (missing/replaced ⇒ `corrupt`). */
				lockAndProve(authority: HierarchyAdmissionRow["bootstrap"]): Promise<void>;
		  }
		| undefined,
): Promise<ActivationResult> {
	const bootstrapDescriptorDigest = bootstrap?.descriptorDigest;
	const barrier = await session.ensureBarrier(input.tenantId, "exclusive");
	const admission = await session.readAdmission(input.tenantId, "update");
	if (admission === undefined) throw new HierarchyUnavailableError("not_enrolled");
	if (admission === "malformed") throw new HierarchyUnavailableError("corrupt");
	if (admission.authorityEpoch !== input.authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	const next = nextHierarchyLifecycleState(admission.state, { kind: "activate" });
	if (next !== "active") throw new HierarchyUnavailableError("lifecycle_mismatch");
	// R (after B/A, before G/T): the ACTUAL admitted bootstrap row, not only its digest. A deleted
	// or replaced row refuses `corrupt`; the admission stays building (rollback).
	if (bootstrap === undefined) throw new HierarchyUnavailableError("profile_mismatch");
	await bootstrap.lockAndProve(admission.bootstrap);
	if (typeof session.unplacedResource !== "function")
		throw new HierarchyUnavailableError("profile_mismatch");
	const identity = await validateActivationScope(session, input, admission, provider);
	// After the issuer/scope validation (another issuer reports its own exact reason): the persisted
	// A digest, written by enrollment from the same provider, must equal the bound provider's. A NULL
	// (unbound/older) row or another descriptor is never activated.
	if (
		!validBootstrapDescriptorDigest(bootstrapDescriptorDigest) ||
		admission.bootstrapDescriptorDigest !== bootstrapDescriptorDigest
	)
		throw new HierarchyUnavailableError("profile_mismatch");
	const scope = await authorityInventoryScope(session, input, admission, identity);
	const progress = await session.readInventory(input.tenantId);
	if (progress === "malformed") throw new HierarchyUnavailableError("corrupt");
	if (
		progress === undefined ||
		!progress.complete ||
		!sameScope(progress, input, admission, scope.scopeDigest)
	)
		return { status: "inventory_incomplete" };
	const type = await session.unplacedResource(input.tenantId);
	if (type !== undefined) return { status: "unlinked_resources", type };
	// Keyed, versioned preimage (v2 "Identity tuples"): a receipt from another issuer, store or
	// profile cannot match, even with equal numeric generations.
	const receipt = activationReceipt(
		admission,
		identity,
		scope,
		progress,
		barrier.revision,
		bootstrapDescriptorDigest,
	);
	const activated = await session.activateAdmission({
		tenantId: input.tenantId,
		expectedLifecycleGeneration: admission.lifecycleGeneration,
		lifecycleGeneration: barrier.revision,
		inheritingTypes: [...new Set(input.inheritingTypes)].sort(),
		...receipt,
		receiptBootstrapDigest: bootstrapDescriptorDigest,
		identity,
	});
	if (!activated) throw new HierarchyUnavailableError("lifecycle_mismatch");
	return {
		status: "activated",
		lifecycleGeneration: barrier.revision,
		receiptDigest: receipt.receiptDigest,
	};
}
