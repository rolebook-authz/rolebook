/**
 * One-read-point inherited reads (R6 §2 "Read and committed-receipt lookup", §5): no writer locks;
 * admission (A), the stored chain (H links), every membership stored on any chain scope, the
 * target's owner, the qualified policy identity (lock-free `"snapshot"` provider mode) and the
 * database instant are all read in the caller's ONE read-only transaction. The chain always comes
 * from the registered hierarchy relation, never from caller-attested ancestry.
 *
 * The read point requires an active, receipted admission for the configured epoch, the admission's
 * persisted issuer, and the SAME qualified identity in the evaluating (compiled) runtime; a stale
 * runtime or another issuer is unavailable, never a flat fallback.
 */
import type { ResourceRef } from "@rolebook/core";
import { type HierarchyBootstrapIntegrity, proveBootstrapRow } from "./hierarchy-bootstrap.js";
import type { HierarchyAdmissionRow } from "./hierarchy-engine.js";
import type { InheritanceTypeConfiguration, ScopedMembership } from "./hierarchy-inheritance.js";
import {
	type QualifiedPolicyIdentityProvider,
	type QualifiedTenantPolicyIdentity,
	requireTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import type { CompiledRuntimeIdentity, LocalIdentityResolution } from "./hierarchy-runtime.js";
import {
	establishInheritedReadPoint,
	type HierarchyAuthorizationDecisionMetadata,
	hierarchyDecisionMetadata,
	type InheritedChainLink,
	type InheritedReadPoint,
	type InheritedResourceSnapshot,
} from "./hierarchy-snapshot.js";
import {
	HIERARCHY_MAX_HEIGHT,
	HIERARCHY_MAX_WALK_ROWS,
	type HierarchyLinkRow,
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	hierarchyEdgeAllowed,
	hierarchyRootAllowed,
	sameHierarchyRef,
} from "./hierarchy-structure.js";
import { type InheritanceBinding, sameTypeSet } from "./inheritance-binding.js";
import { MAX_GROUP_PRINCIPALS } from "./types.js";

/** Lock-free reads of one read-only transaction. Implementations never take row locks. */
export interface InheritedReadSession {
	readonly controlProfileId: string;
	readAdmission(tenantId: string): Promise<HierarchyAdmissionRow | undefined | "malformed">;
	/**
	 * The stored chain from `target` upward, target first, following parent pointers; at most
	 * `limit` rows (the caller asks for one more than the cap to detect an overlong chain).
	 */
	readChain(
		tenantId: string,
		target: HierarchyRef,
		limit: number,
	): Promise<readonly HierarchyLinkRow[]>;
	/** Every stored membership (expired included) on the given scopes, read from their registered families. */
	/**
	 * Every stored membership (expired included) on the given chain scopes whose subject is EXACTLY
	 * one of `principals` (matched as (type, id) pairs, never a cross product of types and ids), read
	 * from the scopes' registered families; at most `limit` rows (one more than the natural bound).
	 */
	readScopeMemberships(
		tenantId: string,
		scopes: readonly HierarchyRef[],
		/** `null` (describe reads only): every subject's rows on the scopes, still at most `limit`. */
		principals: readonly ResourceRef[] | null,
		limit: number,
	): Promise<readonly ScopedMembership[] | "unregistered">;
	/**
	 * Tenant H health at this read point (no lock): exactly one H row with a canonical nonnegative
	 * revision. Absent/false ⇒ tenant-level `corrupt` before any chain, identity or target answer.
	 * Optional only for unit fixtures; both first-party sessions implement it.
	 */
	hierarchyRowHealthy?(tenantId: string): Promise<boolean>;
	/** The target's owner subject, or undefined (no owner row). */
	readOwner(tenantId: string, target: HierarchyRef): Promise<ResourceRef | undefined | "malformed">;
	/** The read point's database instant, ISO 8601 UTC with milliseconds. */
	readInstant(): Promise<string>;
	/** Opaque identity of this read's database snapshot (metadata only, never a capability). */
	readSnapshotId(): Promise<string>;
	/**
	 * Current principal-generation rows (P) of exactly these principals, no lock; an absent row is
	 * generation `0`. Metadata/freshness evidence only.
	 */
	readPrincipalGenerations(
		tenantId: string,
		principals: readonly ResourceRef[],
	): Promise<
		readonly { readonly type: string; readonly id: string; readonly generation: string }[]
	>;
}

/**
 * The natural finite bound on SELECTED membership rows of one inherited read: the member key allows
 * one row per (scope, principal), the actor has at most 1 + MAX_GROUP_PRINCIPALS principals and the
 * chain at most HIERARCHY_MAX_WALK_ROWS scopes. A read returning more is corrupt evidence. This is
 * NOT a sharing-population cap: unrelated principals' rows are never selected, and the only
 * semantic bound is the existing emitted-assignment cap applied after expiry/applicability.
 */
export const MAX_INHERITED_CANDIDATE_ROWS = (1 + MAX_GROUP_PRINCIPALS) * HIERARCHY_MAX_WALK_ROWS;

/**
 * `describeAccess` on an enrolled tenant reads every subject's membership rows on the chain, not
 * only the actor's. There is no natural bound then, so this one applies: a chain holding more rows
 * is `budget_exhausted`, never a shortened description.
 */
export const MAX_DESCRIBED_INHERITED_ROWS = 4096;

export interface InheritedReadInput {
	readonly tenantId: string;
	readonly authorityEpoch: string;
	readonly target: HierarchyRef;
	readonly graph: HierarchyTypeGraph;
	/** The admission's configuration generation the reader is deployed with (fence). */
	readonly configurationGeneration: string;
	/**
	 * The runtime that will evaluate the decision, from the compiled runtime object only: its
	 * qualified issuer, active generation/digest and tenant-role revision.
	 */
	readonly runtime: CompiledRuntimeIdentity;
	/**
	 * The actor's complete transaction-local identity projection, resolved on the SAME read
	 * transaction at the read point's instant (`undefined`: a closed, eligible-false denial).
	 */
	readonly identity: (evaluatedAt: string) => Promise<LocalIdentityResolution | undefined>;
	/**
	 * After the local projection is captured: replace configured team groups with the snapshot's
	 * resolved lineage. Protocol-1 validation stays on the unexpanded principal.
	 */
	readonly qualifyIdentity?: (
		identity: LocalIdentityResolution,
	) => Promise<LocalIdentityResolution>;
	/** The bound first-party bootstrap integrity provider, read without a lock in this snapshot. */
	readonly bootstrap: HierarchyBootstrapIntegrity;
	/**
	 * Set when this graph-configured adapter has observed Gg in the same snapshot. Protocol-1
	 * callers leave it unset and still refuse a floor above 1.
	 */
	readonly graphHeld?: boolean;
	/**
	 * `"all"` (describe reads only): select every subject's membership rows on the chain, bounded by
	 * `MAX_DESCRIBED_INHERITED_ROWS`. The decision still projects only the actor's own principals.
	 */
	readonly memberSelection?: "all";
	/**
	 * Present for an adapter enabled through the public `enable…InheritedReads` entry point: the
	 * binding it was enabled with and the evaluating runtime's. They must agree, and the admission's
	 * inheriting types must be exactly the runtime's opted-in types, before any ancestor row is read.
	 */
	readonly inheritanceBinding?: {
		readonly configured: InheritanceBinding;
		readonly runtime: InheritanceBinding;
	};
}

export interface InheritedRead {
	readonly readPoint: InheritedReadPoint;
	readonly snapshot: InheritedResourceSnapshot;
	/** schemaVersion-2 decision metadata: per-link revisions, validUntil, receipt, issuer. */
	readonly metadata: HierarchyAuthorizationDecisionMetadata;
	/** The local identity resolved at the read point; `undefined` when the actor is ineligible. */
	readonly identity: LocalIdentityResolution | undefined;
}

/**
 * Target classification: the physical target row is ABSENT at this read point. Decided only after the
 * tenant-level prefix (admission, epoch, policy, receipt, runtime, bootstrap) and after the actor's
 * local identity (a malformed projection still throws first). The caller answers its ordinary
 * not-found / denied outcome; it is never a tenant outage.
 */
export interface InheritedTargetMissing {
	readonly missing: true;
	readonly identity: LocalIdentityResolution | undefined;
}

export function isInheritedTargetMissing(
	read: InheritedRead | InheritedTargetMissing,
): read is InheritedTargetMissing {
	return "missing" in read && read.missing === true;
}

function corrupt(): never {
	throw new HierarchyUnavailableError("corrupt");
}

/** Validates the stored chain exactly as a bounded walk would (contiguous, declared edges, root). */
export function validateStoredChain(
	graph: HierarchyTypeGraph,
	target: HierarchyRef,
	rows: readonly HierarchyLinkRow[],
): readonly InheritedChainLink[] {
	if (rows.length === 0) throw new HierarchyUnavailableError("not_enrolled");
	if (rows.length > HIERARCHY_MAX_WALK_ROWS) corrupt();
	const first = rows[0];
	if (!first || !sameHierarchyRef(first, target)) corrupt();
	const links: InheritedChainLink[] = [];
	for (const [index, row] of rows.entries()) {
		if (!/^(0|[1-9][0-9]*)$/.test(row.linkRevision)) corrupt();
		if (links.some((link) => sameHierarchyRef(link.ref, row))) corrupt();
		const next = rows[index + 1];
		if (row.parent === null) {
			if (next !== undefined || !hierarchyRootAllowed(graph, row.type)) corrupt();
		} else {
			if (next === undefined || !sameHierarchyRef(row.parent, next)) corrupt();
			if (!hierarchyEdgeAllowed(graph, row.type, row.parent.type)) corrupt();
		}
		// HW-7, the writer's own height rules: in range, strictly above the link below it, and with
		// room for the observed depth above (`depth + height <= 16`).
		const depth = rows.length - 1 - index;
		const below = index > 0 ? rows[index - 1] : undefined;
		if (
			!Number.isSafeInteger(row.subtreeHeight) ||
			row.subtreeHeight < 0 ||
			row.subtreeHeight > HIERARCHY_MAX_HEIGHT ||
			(below !== undefined && row.subtreeHeight < below.subtreeHeight + 1) ||
			depth + row.subtreeHeight > HIERARCHY_MAX_HEIGHT
		)
			corrupt();
		links.push(
			Object.freeze({
				ref: Object.freeze({ type: row.type, id: row.id }),
				linkRevision: row.linkRevision,
			}),
		);
	}
	return Object.freeze(links);
}

/**
 * IN-1: the evaluating definition opted in exactly the admitted inheriting types, with the role,
 * action and management mapping the deployment was enabled (and the admission activated) under.
 */
function assertInheritanceBinding(
	binding: InheritedReadInput["inheritanceBinding"],
	admission: HierarchyAdmissionRow,
): void {
	if (
		binding !== undefined &&
		(binding.configured.digest !== binding.runtime.digest ||
			!sameTypeSet(binding.runtime.types, admission.inheritingTypes))
	)
		throw new HierarchyUnavailableError("policy_incompatible");
}

/**
 * The tenant-level prefix of an inherited read that needs no compiled runtime: admission (epoch,
 * lifecycle, receipt, issuer), the configuration fence and the admission receipt's policy
 * snapshot, all at this read point. A strict page runs it in its snapshot BEFORE resolving the
 * actor's local identity, so a quarantined/building/stale tenant is refused with its exact reason
 * and never answered as an ordinary ineligible (empty) page. The runtime comparison follows at
 * hydration with the page's own runtime, built from this same snapshot's policy state.
 */
export async function validateInheritedAdmission(
	session: Pick<InheritedReadSession, "controlProfileId" | "readAdmission" | "readInstant">,
	provider: QualifiedPolicyIdentityProvider,
	input: {
		readonly runtime?: CompiledRuntimeIdentity;
		readonly tenantId: string;
		readonly authorityEpoch: string;
		readonly configurationGeneration: string;
		readonly bootstrap: HierarchyBootstrapIntegrity;
		/**
		 * Set when this graph-configured adapter has observed Gg in the same snapshot. Protocol-1
		 * callers leave it unset and still refuse a floor above 1.
		 */
		readonly graphHeld?: boolean;
		/** As `InheritedReadInput.inheritanceBinding`, checked before any page work. */
		readonly inheritanceBinding?: InheritedReadInput["inheritanceBinding"];
	},
): Promise<void> {
	const admission = await session.readAdmission(input.tenantId);
	if (admission === "malformed") corrupt();
	const readIdentity = requireTenantPolicyIdentity(
		await provider.readTenantIdentity({
			tenantId: input.tenantId,
			controlProfileId: session.controlProfileId,
		}),
		session.controlProfileId,
	);
	establishInheritedReadPoint({
		admission,
		controlProfileId: session.controlProfileId,
		authorityEpoch: input.authorityEpoch,
		readIdentity,
		// The store's own identity at this read point: the compiled runtime is compared at hydration.
		runtimeIdentity: input.runtime
			? runtimeTenantIdentity({
					policyStoreId: input.runtime.policyIssuer,
					generation: input.runtime.activeGeneration,
					digest: input.runtime.activeDigest,
					tenantRolesRevision: input.runtime.tenantRolesRevision,
					controlProfileId: session.controlProfileId,
					catalogGeneration: readIdentity.catalogGeneration,
				})
			: readIdentity,
		evaluatedAt: await session.readInstant(),
		bootstrap: input.bootstrap,
		...(input.graphHeld === true ? { graphHeld: true } : {}),
	});
	if (!admission) throw new HierarchyUnavailableError("not_enrolled");
	assertInheritanceBinding(input.inheritanceBinding, admission);
	if (
		admission.configurationGeneration !== input.configurationGeneration ||
		admission.policyGeneration !== readIdentity.activeGeneration ||
		admission.tenantRolesRevision !== readIdentity.tenantRolesRevision ||
		admission.activeDigest !== readIdentity.activeDigest ||
		admission.catalogGeneration !== readIdentity.catalogGeneration
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	// The bootstrap row in this same snapshot (no lock), before any identity/resource answer.
	proveBootstrapRow(
		admission,
		await input.bootstrap.readInSnapshot(input.tenantId, admission.bootstrap),
		input.bootstrap.descriptorDigest,
	);
}

/**
 * The inherited read at one read point. Tenant-level unavailability (admission, epoch, lifecycle,
 * receipt, issuer, runtime identity) is decided before any resource fact is returned.
 */
export async function readInheritedResource(
	session: InheritedReadSession,
	provider: QualifiedPolicyIdentityProvider,
	input: InheritedReadInput,
): Promise<InheritedRead> {
	return (await readInherited(session, provider, input, undefined)) as InheritedRead;
}

/**
 * The adapter read/writer route: as `readInheritedResource`, with the target's PHYSICAL existence
 * (`targetExists`, the adapter's own resource row in this same snapshot) ALWAYS consulted alongside
 * the target link, after the tenant-level prefix and H health. An ACTIVE enrolled type's extant
 * resource is always linked and a deleted one never keeps its link, so physical present + link
 * absent and physical absent + link present are both structural corruption (`corrupt`); only both
 * absent is the ordinary `InheritedTargetMissing`. A present but malformed/broken chain stays typed
 * unavailable.
 */
export function readInheritedTarget(
	session: InheritedReadSession,
	provider: QualifiedPolicyIdentityProvider,
	input: InheritedReadInput,
	targetExists: () => Promise<boolean>,
): Promise<InheritedRead | InheritedTargetMissing> {
	return readInherited(session, provider, input, targetExists);
}

async function readInherited(
	session: InheritedReadSession,
	provider: QualifiedPolicyIdentityProvider,
	input: InheritedReadInput,
	targetExists: (() => Promise<boolean>) | undefined,
): Promise<InheritedRead | InheritedTargetMissing> {
	const admission = await session.readAdmission(input.tenantId);
	if (admission === "malformed") corrupt();
	const readIdentity = requireTenantPolicyIdentity(
		await provider.readTenantIdentity({
			tenantId: input.tenantId,
			controlProfileId: session.controlProfileId,
		}),
		session.controlProfileId,
	);
	const evaluatedAt = await session.readInstant();
	const readPoint = establishInheritedReadPoint({
		admission,
		controlProfileId: session.controlProfileId,
		authorityEpoch: input.authorityEpoch,
		readIdentity,
		// The catalog generation is store state at this same read point, not compiled runtime state.
		runtimeIdentity: runtimeTenantIdentity({
			policyStoreId: input.runtime.policyIssuer,
			generation: input.runtime.activeGeneration,
			digest: input.runtime.activeDigest,
			tenantRolesRevision: input.runtime.tenantRolesRevision,
			controlProfileId: session.controlProfileId,
			catalogGeneration: readIdentity.catalogGeneration,
		}),
		evaluatedAt,
		bootstrap: input.bootstrap,
		...(input.graphHeld === true ? { graphHeld: true } : {}),
	});
	// A definition that disagrees with the admission (another type set or mapping) is incompatible,
	// whatever the target's type: decided before the target's own enrollment.
	if (admission) assertInheritanceBinding(input.inheritanceBinding, admission);
	if (!admission || !admission.enrolledTypes.includes(input.target.type))
		throw new HierarchyUnavailableError("not_enrolled");
	// Configuration fence, then the admission receipt's policy snapshot: any policy, custom-role or
	// catalog change after activation invalidates inherited reads (no async sweep, no flat fallback).
	if (admission.configurationGeneration !== input.configurationGeneration)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (
		admission.policyGeneration !== readIdentity.activeGeneration ||
		admission.tenantRolesRevision !== readIdentity.tenantRolesRevision ||
		admission.activeDigest !== readIdentity.activeDigest ||
		admission.catalogGeneration !== readIdentity.catalogGeneration
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	// Supplement §1: the bootstrap authority row proved in this same snapshot, without a lock,
	// before any chain, identity or resource fact is read or returned.
	const bootstrapWitness = proveBootstrapRow(
		admission,
		await input.bootstrap.readInSnapshot(input.tenantId, admission.bootstrap),
		input.bootstrap.descriptorDigest,
	);
	// H health is tenant-level: decided before any chain, identity or (absent-)target answer.
	if (session.hierarchyRowHealthy && !(await session.hierarchyRowHealthy(input.tenantId)))
		corrupt();
	const rows = await session.readChain(input.tenantId, input.target, HIERARCHY_MAX_WALK_ROWS + 1);
	if (targetExists !== undefined) {
		// Orphan check: BOTH the target link and the physical row are classified, after
		// the tenant-level prefix. Only both-absent is the ordinary (privacy-mapped) missing answer;
		// physical present + link absent and physical absent + link present are both structural
		// corruption. A surviving link never bypasses the physical check.
		const physical = await targetExists();
		if (physical !== rows.length > 0) corrupt();
		if (!physical)
			// Both absent: identity precedence first (malformed ⇒ typed), then the ordinary answer.
			return Object.freeze({ missing: true as const, identity: await input.identity(evaluatedAt) });
	}
	const chain = validateStoredChain(input.graph, input.target, rows);
	for (const link of chain) if (!admission.enrolledTypes.includes(link.ref.type)) corrupt();
	// The actor's complete local identity FIRST, at this same read point and instant: its exact
	// subject and group principals select the membership rows (no other principal's rows are read).
	const resolved = await input.identity(evaluatedAt);
	const identity =
		resolved && input.qualifyIdentity ? await input.qualifyIdentity(resolved) : resolved;
	const principals: readonly ResourceRef[] = identity
		? [identity.principal.subject, ...(identity.principal.groups ?? [])]
		: [];
	const everySubject = input.memberSelection === "all";
	const selectionCap = everySubject ? MAX_DESCRIBED_INHERITED_ROWS : MAX_INHERITED_CANDIDATE_ROWS;
	const memberships =
		principals.length === 0
			? Object.freeze([] as ScopedMembership[])
			: await session.readScopeMemberships(
					input.tenantId,
					chain.map((link) => link.ref),
					everySubject ? null : principals,
					selectionCap + 1,
				);
	if (memberships === "unregistered") throw new HierarchyUnavailableError("profile_unbound");
	if (memberships.length > selectionCap)
		// The natural bound of an actor-projected read is exceeded only by corrupt evidence; the
		// describe bound is a budget a large chain can legitimately exceed.
		throw new HierarchyUnavailableError(everySubject ? "budget_exhausted" : "corrupt");
	// Every SELECTED row (expired included) is validated before any applicability filtering: on the
	// chain, an exact requested principal pair, a usable expiry. An extraneous row is corrupt.
	for (const membership of memberships) {
		if (!chain.some((link) => sameHierarchyRef(link.ref, membership.scope))) corrupt();
		if (
			!everySubject &&
			!principals.some(
				(principal) =>
					principal.type === membership.subject.type && principal.id === membership.subject.id,
			)
		)
			corrupt();
		if (membership.expiresAt !== undefined && !Number.isFinite(membership.expiresAt.getTime()))
			corrupt();
	}
	const owner = await session.readOwner(input.tenantId, input.target);
	if (owner === "malformed") corrupt();
	// Every ancestor must exist in this same snapshot, not only its link: its Sharing owner row is
	// bound to the application row by a cascading foreign key, so a surviving link whose resource is
	// gone (a damaged restore) never lets a grant stored on it apply.
	for (const link of chain.slice(1)) {
		const ancestorOwner = await session.readOwner(input.tenantId, link.ref);
		if (ancestorOwner === undefined || ancestorOwner === "malformed") corrupt();
	}
	// validUntil: the earliest future expiry of any selected chain row or identity fact.
	const now = Date.parse(evaluatedAt);
	let validUntil: number | null = null;
	for (const membership of memberships) {
		const at = membership.expiresAt?.getTime();
		if (at === undefined) continue;
		if (!Number.isFinite(at)) corrupt();
		if (at > now && (validUntil === null || at < validUntil)) validUntil = at;
	}
	for (const expiry of identity?.expiryDependencies ?? []) {
		const at = Date.parse(expiry);
		if (at > now && (validUntil === null || at < validUntil)) validUntil = at;
	}
	const metadata = hierarchyDecisionMetadata({
		base: {
			schemaVersion: 1,
			scopeId: JSON.stringify([input.tenantId, input.target.type, input.target.id]),
			authorityEpoch: input.authorityEpoch,
			policyVersion: `${readIdentity.activeGeneration}:${readIdentity.activeDigest}`,
			revisions: [
				{
					domain: "policy",
					scope: readIdentity.policyStoreId,
					revision: readIdentity.activeGeneration,
				},
				{
					domain: "tenantRoles",
					scope: input.tenantId,
					revision: readIdentity.tenantRolesRevision,
				},
				...(identity?.revisions ?? []),
			],
			evaluatedAt,
			consistency: {
				mode: "consistentLocalSnapshot",
				snapshotId: await session.readSnapshotId(),
				snapshotObservedAt: evaluatedAt,
			},
		},
		readPoint,
		chain,
		validUntil,
		bootstrap: bootstrapWitness,
		principalGenerations:
			principals.length === 0
				? []
				: await session.readPrincipalGenerations(input.tenantId, principals),
	});
	return Object.freeze({
		readPoint,
		snapshot: Object.freeze({ chain, owner, memberships: Object.freeze([...memberships]) }),
		metadata,
		identity,
	});
}

/** The runtime identity of a compiled policy runtime (its pointer and tenant-role revision). */
export function runtimeTenantIdentity(input: {
	readonly policyStoreId: string | undefined;
	readonly generation: string;
	readonly digest: string | null;
	readonly tenantRolesRevision: string;
	readonly controlProfileId: string;
	/** Catalog state is store-owned; the runtime takes it from the same read point. */
	readonly catalogGeneration: string;
}): QualifiedTenantPolicyIdentity {
	// An unknown (legacy, search-path) issuer is never a hierarchy runtime identity.
	if (input.policyStoreId === undefined)
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	return requireTenantPolicyIdentity(
		{
			policyStoreId: input.policyStoreId,
			activeGeneration: input.generation,
			activeDigest: input.digest ?? "none",
			catalogGeneration: input.catalogGeneration,
			controlProfileId: input.controlProfileId,
			tenantRolesRevision: input.tenantRolesRevision,
		},
		input.controlProfileId,
	);
}

export type { InheritanceTypeConfiguration };
