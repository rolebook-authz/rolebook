/**
 * Inherited read snapshots (R6 §2 "Read and committed-receipt lookup", §5), backend-neutral.
 *
 * One read point per check or page: the admission (state, epoch, lifecycle generation, receipt) and
 * the qualified policy identity are read at the same snapshot as every chain and membership row.
 * The receipt-bound identity, the identity at the read point and the identity of the runtime that
 * evaluates must be equal; a stale cached runtime is unavailable (the cache refresh interval never
 * extends admission validity). A page is complete or unavailable: one unusable entry makes the
 * whole page unavailable (the PR173 page contract), never a shorter page.
 *
 * Decision metadata schemaVersion 2 records the hierarchy domains (control profile, lifecycle
 * generation, receipt, qualified policy identity, per-link revisions, validUntil). schemaVersion 1
 * stays the flat profile and its capture is unchanged. schemaVersion 3 is a stored metadata
 * version for an enrolled batch of 2–32 targets: per-target hierarchy evidence, never a
 * capability and never a journal-table schema.
 */
import { canonicalValueJson, type ResourceRef, type RoleAssignment } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	type AuthorizationDecisionMetadata,
	type AuthorityRevision,
	captureAuthorizationDecisionMetadata,
} from "./decision-metadata.js";
import { type HierarchyBootstrapWitness, requireBootstrapBinding } from "./hierarchy-bootstrap.js";
import type { HierarchyAdmissionRow } from "./hierarchy-engine.js";
import {
	type InheritanceTypeConfiguration,
	projectInheritedAssignments,
	type ScopedMembership,
} from "./hierarchy-inheritance.js";
import {
	policyIdentityPreimage,
	type QualifiedTenantPolicyIdentity,
	requireIssuer,
	sameTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import {
	HIERARCHY_MAX_WALK_ROWS,
	type HierarchyRef,
	HierarchyUnavailableError,
	SUPPORTED_HIERARCHY_PROTOCOL,
	sameHierarchyRef,
} from "./hierarchy-structure.js";

/** The tenant-level evidence of one read point. */
export interface InheritedReadPoint {
	readonly tenantId: string;
	readonly controlProfileId: string;
	readonly authorityEpoch: string;
	readonly lifecycleGeneration: string;
	readonly receiptDigest: string;
	/** CURRENT A membership revision at this read point (freshness witness, never a validity test). */
	readonly membershipRevision: string;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly policyIdentity: QualifiedTenantPolicyIdentity;
	/** The captured database instant (ISO 8601 UTC, milliseconds) that judges every expiry. */
	readonly evaluatedAt: string;
}

/**
 * Establish the read point: an active admission for the configured epoch with a receipt, and the
 * same qualified policy identity at the read point and in the evaluating runtime.
 */
export function establishInheritedReadPoint(input: {
	readonly admission: HierarchyAdmissionRow | undefined;
	readonly controlProfileId: string;
	readonly authorityEpoch: string;
	readonly readIdentity: QualifiedTenantPolicyIdentity;
	readonly runtimeIdentity: QualifiedTenantPolicyIdentity;
	readonly evaluatedAt: string;
	/** The bound first-party bootstrap provider (supplement §1); digest equality precedes identity. */
	readonly bootstrap: { readonly descriptorDigest: string; readonly resourceType: string };
	/**
	 * Set only by a nested-team writer that already holds Gg in this transaction (contract v4 §4).
	 * Protocol-1 callers leave it unset and still refuse a floor above {@link SUPPORTED_HIERARCHY_PROTOCOL}.
	 */
	readonly graphHeld?: boolean;
}): InheritedReadPoint {
	const admission = input.admission;
	if (admission === undefined) throw new HierarchyUnavailableError("not_enrolled");
	if (admission.authorityEpoch !== input.authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	// Protocol-1 readers/commands never serve an admission whose floor D raised (graph hold).
	const supported = input.graphHeld === true ? 2 : SUPPORTED_HIERARCHY_PROTOCOL;
	if (!(admission.protocolFloor <= supported))
		throw new HierarchyUnavailableError("protocol_floor");
	if (admission.state !== "active")
		throw new HierarchyUnavailableError(
			admission.state === "quarantined" ? "quarantined" : "building",
		);
	if (admission.receiptDigest === null) throw new HierarchyUnavailableError("corrupt");
	// Supplement §1: provider digest == persisted A digest == receipt-bound digest.
	requireBootstrapBinding(
		admission,
		input.bootstrap.descriptorDigest,
		input.bootstrap.resourceType,
	);
	// Issuer first (v3 §4): another qualified store or profile is never equivalent.
	requireIssuer(input.readIdentity, admission.policyIssuer);
	if (
		input.runtimeIdentity.policyStoreId !== input.readIdentity.policyStoreId ||
		input.runtimeIdentity.controlProfileId !== input.readIdentity.controlProfileId
	)
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	if (
		input.readIdentity.controlProfileId !== input.controlProfileId ||
		!sameTenantPolicyIdentity(input.readIdentity, input.runtimeIdentity)
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (!validInstant(input.evaluatedAt)) throw new HierarchyUnavailableError("corrupt");
	return Object.freeze({
		tenantId: admission.tenantId,
		controlProfileId: input.controlProfileId,
		authorityEpoch: admission.authorityEpoch,
		lifecycleGeneration: admission.lifecycleGeneration,
		receiptDigest: admission.receiptDigest,
		membershipRevision: admission.membershipRevision,
		inheritingTypes: new Set(admission.inheritingTypes),
		policyIdentity: input.readIdentity,
		evaluatedAt: input.evaluatedAt,
	});
}

function validInstant(value: string): boolean {
	return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** One resolved chain link: the stored row and its per-link revision. */
export interface InheritedChainLink {
	readonly ref: HierarchyRef;
	readonly linkRevision: string;
}

/** Everything one resource's inherited check reads, from the read point. */
export interface InheritedResourceSnapshot {
	/** Target first, then its complete chain to the root (1 to 17 links). */
	readonly chain: readonly InheritedChainLink[];
	readonly owner: ResourceRef | undefined;
	/** Every membership row stored on any scope of the chain (expired included). */
	readonly memberships: readonly ScopedMembership[];
}

export type InheritedResourceProjection =
	| {
			readonly status: "ok";
			readonly assignments: readonly RoleAssignment[];
			/** Earliest future expiry of any row on the chain (ms), or null: the projection's validUntil. */
			readonly validUntil: number | null;
	  }
	| { readonly status: "unavailable"; readonly reason: string };

/** The projection for one principal and one resource at the read point. */
export function projectInheritedResource(input: {
	readonly membershipEnds?: Map<RoleAssignment, number>;
	readonly readPoint: InheritedReadPoint;
	readonly snapshot: InheritedResourceSnapshot;
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	readonly principals: readonly ResourceRef[];
	readonly subject: ResourceRef;
	readonly identityAssignments: readonly RoleAssignment[];
}): InheritedResourceProjection {
	const chain = input.snapshot.chain;
	if (chain.length < 1 || chain.length > HIERARCHY_MAX_WALK_ROWS)
		return { status: "unavailable", reason: "incomplete_chain" };
	for (const [index, link] of chain.entries()) {
		if (typeof link.linkRevision !== "string" || !/^(0|[1-9][0-9]*)$/.test(link.linkRevision))
			return { status: "unavailable", reason: "incomplete_chain" };
		if (chain.findIndex((other) => sameHierarchyRef(other.ref, link.ref)) !== index)
			return { status: "unavailable", reason: "incomplete_chain" };
	}
	const now = Date.parse(input.readPoint.evaluatedAt);
	const projected = projectInheritedAssignments({
		...(input.membershipEnds && { membershipEnds: input.membershipEnds }),
		chain: chain.map((link) => link.ref),
		inheritingTypes: input.readPoint.inheritingTypes,
		configurations: input.configurations,
		principals: input.principals,
		subject: input.subject,
		identityAssignments: input.identityAssignments,
		owner: input.snapshot.owner,
		memberships: input.snapshot.memberships,
		now,
	});
	if (projected.status !== "ok") return projected;
	// Every row on the chain was validated by the projection; the earliest future expiry bounds
	// how long this projection stays true.
	let validUntil: number | null = null;
	for (const membership of input.snapshot.memberships) {
		const at = membership.expiresAt?.getTime();
		if (at !== undefined && at > now && (validUntil === null || at < validUntil)) validUntil = at;
	}
	return { status: "ok", assignments: projected.assignments, validUntil };
}

export type InheritedPageProjection =
	| {
			readonly status: "ok";
			readonly entries: readonly {
				readonly assignments: readonly RoleAssignment[];
				readonly validUntil: number | null;
			}[];
			readonly validUntil: number | null;
	  }
	| { readonly status: "unavailable"; readonly reason: string; readonly index: number };

/** Complete-or-unavailable page projection: every entry at the same read point. */
export function projectInheritedPage(input: {
	readonly readPoint: InheritedReadPoint;
	readonly snapshots: readonly InheritedResourceSnapshot[];
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	readonly principals: readonly ResourceRef[];
	readonly subject: ResourceRef;
	readonly identityAssignments: readonly RoleAssignment[];
}): InheritedPageProjection {
	const entries: { assignments: readonly RoleAssignment[]; validUntil: number | null }[] = [];
	let validUntil: number | null = null;
	for (const [index, snapshot] of input.snapshots.entries()) {
		const projected = projectInheritedResource({ ...input, snapshot });
		if (projected.status !== "ok")
			return { status: "unavailable", reason: projected.reason, index };
		entries.push({ assignments: projected.assignments, validUntil: projected.validUntil });
		if (projected.validUntil !== null && (validUntil === null || projected.validUntil < validUntil))
			validUntil = projected.validUntil;
	}
	return { status: "ok", entries: Object.freeze(entries), validUntil };
}

/** The hierarchy domains schemaVersion 2 adds (internal/operator metadata, never a capability). */
export interface HierarchyDecisionEvidence {
	readonly controlProfileId: string;
	readonly lifecycleGeneration: string;
	readonly receiptDigest: string;
	readonly policyIdentity: QualifiedTenantPolicyIdentity;
	/** Target first; per-link revisions, never a tenant-wide hierarchy revision. */
	readonly links: readonly {
		readonly type: string;
		readonly id: string;
		readonly linkRevision: string;
	}[];
	/** ISO instant after which the decision may change by expiry alone, or null. */
	readonly validUntil: string | null;
	/** Supplement §1: the bootstrap integrity witness proved at this read point. */
	readonly bootstrap: HierarchyBootstrapWitness;
	/**
	 * IN-7: the CURRENT A membership revision (freshness evidence for later v2 consumers). The
	 * receipt's revision is historical and stays inside `receiptDigest`.
	 */
	readonly membershipRevision: string;
	/** Current principal-generation rows (P) of the evaluated principals; `0` when never written. */
	readonly principalGenerations: readonly {
		readonly type: string;
		readonly id: string;
		readonly generation: string;
	}[];
}

export interface HierarchyAuthorizationDecisionMetadata extends Omit<
	AuthorizationDecisionMetadata,
	"schemaVersion"
> {
	readonly schemaVersion: 2;
	readonly hierarchy: HierarchyDecisionEvidence;
}

export function hierarchyDecisionMetadata(input: {
	readonly base: AuthorizationDecisionMetadata;
	readonly readPoint: InheritedReadPoint;
	readonly chain: readonly InheritedChainLink[];
	readonly validUntil: number | null;
	readonly bootstrap: HierarchyBootstrapWitness;
	readonly principalGenerations: HierarchyDecisionEvidence["principalGenerations"];
}): HierarchyAuthorizationDecisionMetadata {
	if (input.base.authorityEpoch !== input.readPoint.authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	return captureHierarchyDecisionMetadata({
		...input.base,
		schemaVersion: 2,
		hierarchy: {
			controlProfileId: input.readPoint.controlProfileId,
			lifecycleGeneration: input.readPoint.lifecycleGeneration,
			receiptDigest: input.readPoint.receiptDigest,
			policyIdentity: Object.fromEntries(policyIdentityPreimage(input.readPoint.policyIdentity)),
			links: input.chain.map((link) => ({
				type: link.ref.type,
				id: link.ref.id,
				linkRevision: link.linkRevision,
			})),
			validUntil: input.validUntil === null ? null : new Date(input.validUntil).toISOString(),
			bootstrap: { ...input.bootstrap },
			membershipRevision: input.readPoint.membershipRevision,
			principalGenerations: input.principalGenerations.map((item) => ({ ...item })),
		},
	});
}

/** Capture schemaVersion 2 exactly; malformed evidence is never an allow. */
export function captureHierarchyDecisionMetadata(
	value: unknown,
): HierarchyAuthorizationDecisionMetadata {
	const fail = (): never => {
		throw new TypeError("Invalid authorization decision metadata v2");
	};
	let captured: unknown;
	try {
		captured = JSON.parse(canonicalValueJson(value));
	} catch {
		return fail();
	}
	const object = (v: unknown): Record<string, unknown> =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: fail();
	const text = (v: unknown): v is string =>
		typeof v === "string" && v.length > 0 && v.length <= 1024 && !v.includes("\0");
	const keys = (v: Record<string, unknown>, expected: readonly string[]): void => {
		if (Object.keys(v).length !== expected.length || expected.some((key) => !Object.hasOwn(v, key)))
			fail();
	};
	const row = object(captured);
	if (row.schemaVersion !== 2) fail();
	const hierarchy = object(row.hierarchy);
	keys(hierarchy, [
		"controlProfileId",
		"lifecycleGeneration",
		"receiptDigest",
		"policyIdentity",
		"links",
		"validUntil",
		"bootstrap",
		"membershipRevision",
		"principalGenerations",
	]);
	const counterText = (v: unknown) => typeof v === "string" && /^(0|[1-9][0-9]{0,18})$/.test(v);
	if (
		!text(hierarchy.controlProfileId) ||
		!text(hierarchy.lifecycleGeneration) ||
		!text(hierarchy.receiptDigest) ||
		!counterText(hierarchy.membershipRevision)
	)
		fail();
	const bootstrap = object(hierarchy.bootstrap);
	keys(bootstrap, ["type", "id", "incarnation", "version", "descriptorDigest"]);
	if (!Object.values(bootstrap).every(text)) fail();
	const generations = hierarchy.principalGenerations;
	if (!Array.isArray(generations) || generations.length > 1 + 64) fail();
	const principalKeys = new Set<string>();
	for (const entry of generations as unknown[]) {
		const item = object(entry);
		keys(item, ["type", "id", "generation"]);
		if (!text(item.type) || !text(item.id) || !counterText(item.generation)) fail();
		const key = JSON.stringify([item.type, item.id]);
		if (principalKeys.has(key)) fail();
		principalKeys.add(key);
		Object.freeze(item);
	}
	Object.freeze(generations);
	Object.freeze(bootstrap);
	const identity = object(hierarchy.policyIdentity);
	keys(identity, [
		"policyStoreId",
		"activeGeneration",
		"activeDigest",
		"catalogGeneration",
		"controlProfileId",
		"tenantRolesRevision",
	]);
	if (!Object.values(identity).every(text)) fail();
	if (identity.controlProfileId !== hierarchy.controlProfileId) fail();
	const links = hierarchy.links;
	if (!Array.isArray(links) || links.length < 1 || links.length > HIERARCHY_MAX_WALK_ROWS) fail();
	const seen = new Set<string>();
	for (const link of links as unknown[]) {
		const item = object(link);
		keys(item, ["type", "id", "linkRevision"]);
		if (!text(item.type) || !text(item.id) || !text(item.linkRevision)) fail();
		const key = JSON.stringify([item.type, item.id]);
		if (seen.has(key)) fail();
		seen.add(key);
		Object.freeze(item);
	}
	const evaluatedAt = row.evaluatedAt;
	if (hierarchy.validUntil !== null) {
		if (
			!text(hierarchy.validUntil) ||
			!validInstant(hierarchy.validUntil) ||
			!text(evaluatedAt) ||
			Date.parse(hierarchy.validUntil) <= Date.parse(evaluatedAt)
		)
			fail();
	}
	Object.freeze(links);
	Object.freeze(identity);
	Object.freeze(hierarchy);
	// The remaining fields keep the v1 rules exactly.
	const { hierarchy: _omitted, ...flat } = row;
	const v1 = captureAuthorizationDecisionMetadata({ ...flat, schemaVersion: 1 });
	return Object.freeze({
		...v1,
		schemaVersion: 2,
		hierarchy,
	}) as unknown as HierarchyAuthorizationDecisionMetadata;
}

/**
 * UTF-16 code-unit order of resource ids. Every batch capture, lock, result, target list and
 * decoder uses this comparison; locale and database collation do not.
 */
export function compareBatchResource(
	left: { readonly id: string },
	right: { readonly id: string },
): number {
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** UTF-16 order of `JSON.stringify([domain, scope])`, the persisted revision-union order. */
export function compareAuthorityRevisionIdentity(
	left: { readonly domain: string; readonly scope: string },
	right: { readonly domain: string; readonly scope: string },
): number {
	const a = JSON.stringify([left.domain, left.scope]);
	const b = JSON.stringify([right.domain, right.scope]);
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonical UTF-8 size of decision metadata. The v3 cap is this length, not the column width. */
export function decisionMetadataUtf8Bytes(value: unknown): number {
	return new TextEncoder().encode(canonicalValueJson(value)).length;
}

/** 256 KiB. 262,144 bytes passes; 262,145 fails on both write and decode. */
export const HIERARCHY_BATCH_METADATA_MAX_BYTES = 262_144;

/**
 * Stored metadata version 3: the flat base fields plus one hierarchy evidence block per target.
 * There is no top-level `hierarchy`. Evidence is not a capability.
 */
export interface HierarchyBatchAuthorizationDecisionMetadata extends Omit<
	AuthorizationDecisionMetadata,
	"schemaVersion"
> {
	readonly schemaVersion: 3;
	readonly targets: readonly {
		readonly resource: { readonly type: string; readonly id: string };
		readonly hierarchy: HierarchyDecisionEvidence;
	}[];
}

const BATCH_METADATA_KEYS = [
	"schemaVersion",
	"scopeId",
	"authorityEpoch",
	"policyVersion",
	"revisions",
	"evaluatedAt",
	"consistency",
	"targets",
] as const;

/**
 * Capture schemaVersion 3 exactly. Structural only: nested v2 evidence, canonical target and
 * revision order, and the 256 KiB canonical UTF-8 cap. It does not read admission, policy, or
 * the clock. A non-null `validUntil` is compared only with the stored `evaluatedAt`.
 */
export function captureHierarchyBatchDecisionMetadata(
	value: unknown,
): HierarchyBatchAuthorizationDecisionMetadata {
	const fail = (): never => {
		throw new TypeError("Invalid authorization decision metadata v3");
	};
	let captured: unknown;
	try {
		captured = JSON.parse(canonicalValueJson(value));
	} catch {
		return fail();
	}
	const object = (v: unknown): Record<string, unknown> =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: fail();
	const keys = (v: Record<string, unknown>, expected: readonly string[]): void => {
		if (Object.keys(v).length !== expected.length || expected.some((key) => !Object.hasOwn(v, key)))
			fail();
	};
	const row = object(captured);
	keys(row, BATCH_METADATA_KEYS);
	if (row.schemaVersion !== 3 || !Array.isArray(row.targets)) fail();
	const rawTargets = row.targets as unknown[];
	if (rawTargets.length < 2 || rawTargets.length > 32) fail();
	const { targets: _targets, ...flat } = row;
	const base = captureAuthorizationDecisionMetadata({ ...flat, schemaVersion: 1 });
	for (let index = 1; index < base.revisions.length; index += 1) {
		if (
			compareAuthorityRevisionIdentity(
				base.revisions[index - 1] as AuthorityRevision,
				base.revisions[index] as AuthorityRevision,
			) >= 0
		)
			fail();
	}
	const targets: {
		resource: { readonly type: string; readonly id: string };
		hierarchy: HierarchyDecisionEvidence;
	}[] = [];
	let sharedProfile: string | undefined;
	let sharedPolicy: string | undefined;
	for (const entry of rawTargets as unknown[]) {
		const item = object(entry);
		keys(item, ["resource", "hierarchy"]);
		const resource = object(item.resource);
		keys(resource, ["type", "id"]);
		if (
			!validOpaqueId(resource.type) ||
			!validOpaqueId(resource.id) ||
			resource.type.includes("\0") ||
			resource.id.includes("\0")
		)
			fail();
		const previous = targets.at(-1)?.resource;
		if (previous && compareBatchResource(previous, resource as { id: string }) >= 0) fail();
		const hierarchy = captureHierarchyDecisionMetadata({
			...base,
			schemaVersion: 2,
			hierarchy: item.hierarchy,
		}).hierarchy;
		const first = hierarchy.links[0];
		if (!first || first.type !== resource.type || first.id !== resource.id) fail();
		const profile = hierarchy.controlProfileId;
		const policy = canonicalValueJson(hierarchy.policyIdentity);
		if (sharedProfile === undefined) {
			sharedProfile = profile;
			sharedPolicy = policy;
		} else if (profile !== sharedProfile || policy !== sharedPolicy) fail();
		const frozenResource = Object.freeze({
			type: resource.type as string,
			id: resource.id as string,
		});
		targets.push({ resource: frozenResource, hierarchy });
		Object.freeze(targets.at(-1));
	}
	if (targets.some((target) => target.resource.type !== targets[0]?.resource.type)) fail();
	const metadata = Object.freeze({
		...base,
		schemaVersion: 3 as const,
		targets: Object.freeze(targets),
	});
	if (decisionMetadataUtf8Bytes(metadata) > HIERARCHY_BATCH_METADATA_MAX_BYTES) fail();
	return metadata;
}

/**
 * Receipt-level alignment of a stored batch result with stored v3 targets. Compares only those
 * stored values: no admission, authority, policy, issuer, clock, or target row.
 */
export function assertHierarchyBatchReceiptResult(
	result: unknown,
	metadata: HierarchyBatchAuthorizationDecisionMetadata,
): void {
	const fail = (): never => {
		throw new TypeError("Invalid hierarchy batch receipt");
	};
	const object = (v: unknown): Record<string, unknown> =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? (v as Record<string, unknown>)
			: fail();
	const keys = (v: Record<string, unknown>, expected: readonly string[]): void => {
		if (Object.keys(v).length !== expected.length || expected.some((key) => !Object.hasOwn(v, key)))
			fail();
	};
	let captured: unknown;
	try {
		captured = JSON.parse(canonicalValueJson(result));
	} catch {
		return fail();
	}
	const row = object(captured);
	keys(row, ["updates"]);
	if (!Array.isArray(row.updates) || row.updates.length !== metadata.targets.length) fail();
	for (const [index, update] of (row.updates as unknown[]).entries()) {
		const item = object(update);
		keys(item, ["resource", "version"]);
		const resource = object(item.resource);
		keys(resource, ["type", "id"]);
		if (
			!validOpaqueId(item.version) ||
			!validOpaqueId(resource.type) ||
			!validOpaqueId(resource.id)
		)
			fail();
		const target = metadata.targets[index]?.resource;
		if (!target || target.type !== resource.type || target.id !== resource.id) fail();
	}
}
