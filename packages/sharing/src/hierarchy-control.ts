import { createHash } from "node:crypto";
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { ownDataRecord, validOpaqueId } from "./commands.js";
import { InvalidCursorError } from "./errors.js";
import { inheritedInvitationsSafe } from "./governance-invitations.js";
import { GROUP_LINEAGE_FACT_TYPE, GROUP_MEMBER_FACT_TYPE } from "./group-graph-facts.js";
import type { InventoryProgress } from "./hierarchy-activation.js";
import {
	activationReceipt,
	compareMembershipRelations,
	authorityInventoryScope,
	omitUndefinedOptions,
} from "./hierarchy-authority-semantics.js";
import { proveBootstrapRow } from "./hierarchy-bootstrap.js";
import { validateProtocol1IssuerFacts } from "./hierarchy-command-issuer.js";
import type {
	BoundHierarchyCommandConfiguration,
	HierarchyCommandBackend,
	HierarchyCommandFamily,
} from "./hierarchy-command-runner.js";
import {
	decideBootstrapAction,
	defineHierarchyCommands,
	type HierarchyBootstrapAction,
	type HierarchyBootstrapRow,
	type HierarchyCommands,
} from "./hierarchy-commands.js";
import {
	type ControlReceiptOperation,
	type ControlReceiptResultKind,
	type ControlReceiptRow,
	HIERARCHY_PROTOCOL,
	type HierarchyAdmissionRow,
	type HierarchyBootstrapAuthority,
	type HierarchyControlSession,
	validateHierarchyEnrollment,
	recomputeHeights,
	type WriterBarrierRow,
} from "./hierarchy-engine.js";
import { classifyInventoryRow } from "./hierarchy-inheritance.js";
import {
	type QualifiedTenantPolicyIdentity,
	requireIssuer,
	sameTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
import { runtimeTenantIdentity } from "./hierarchy-reads.js";
import { type HierarchyReadRuntime, hierarchyReadRuntime } from "./hierarchy-runtime.js";
import {
	HIERARCHY_MAX_WALK_ROWS,
	type HierarchyCorruption,
	type HierarchyLifecycleState,
	type HierarchyLinkRow,
	type HierarchyRef,
	HierarchyUnavailableError,
	nextHierarchyLifecycleState,
	planHierarchyCreate,
	recomputedSubtreeHeight,
	SUPPORTED_HIERARCHY_PROTOCOL,
	walkHierarchy,
} from "./hierarchy-structure.js";
import { currentCleanVerifier, runVerifierBatch } from "./hierarchy-verifier.js";
/**
 * Authenticated hierarchy control API — control point.
 * SEPARATE from inherited authorization (`establishInheritedReadPoint`): lifecycle-aware, so a
 * legitimate G/T change still allows readmit/activation/repair/release-to-building, while stale
 * active authority is never served.
 *
 * | A state                                 | bootstrap / receipt condition                         |
 * |-----------------------------------------|-------------------------------------------------------|
 * | absent (enroll)                         | bound provider (row proved at R by the caller)        |
 * | building; quarantined resumes=building  | provider = A digest; receipt digest AND receipt       |
 * |                                         | bootstrap digest both NULL                            |
 * | active; quarantined resumes=active      | provider = A digest = receipt bootstrap digest        |
 *
 * Every operation also requires: captured epoch (except the trusted rotation validator), protocol
 * floor ≤ 1 (protocol-1 hold), the immutable issuer equal to the G/T identity read in THIS
 * transaction, and the evaluating runtime identity equal to that same G/T identity. Absent A with a
 * sticky barrier mark is `corrupt` for every operation. Current-tuple/configuration equality with
 * the admission is required only for `structure` (release-to-active checks it itself).
 */
import { sameTypeSet } from "./inheritance-binding.js";
import { RestoreEpochUnavailableError, isLeaseGate } from "./restore-epoch.js";
import type { TransactionRuntimeBuild } from "./transaction-runtime-registry.js";

export type HierarchyControlOperation =
	| "enroll"
	| "inventory"
	| "adopt"
	| "activate"
	| "structure"
	| "quarantineRelease"
	| "heightRepair"
	/** C1 adapter-owned repeat-detector confirmation (no Core decision; never actor-triggered). */
	| "confirmation";

export type HierarchyControlPoint =
	/** No admission and no sticky mark: enroll proceeds; any other operation answers not_enrolled
	 * only after its Core decision on the stable bootstrap row (no effect). */
	| { readonly kind: "absent" }
	| {
			readonly kind: "admitted";
			readonly admission: HierarchyAdmissionRow;
			/** Whether the admission currently carries (or resumes into) an active receipt. */
			readonly receipted: boolean;
	  };

export interface HierarchyControlPointInput {
	readonly admission: HierarchyAdmissionRow | undefined | "malformed";
	/** The barrier's sticky enrollment mark (B row), `null` when never enrolled. */
	readonly enrollmentMark: string | null;
	readonly operation: HierarchyControlOperation;
	/** Captured deployment epoch. */
	readonly authorityEpoch: string;
	/** Captured configuration generation (structure only compares it). */
	readonly configurationGeneration: string;
	/** The bound first-party bootstrap provider. */
	readonly bootstrap: { readonly descriptorDigest: string; readonly resourceType: string };
	/** The qualified identity read at G/T in THIS transaction (locking provider). */
	readonly readIdentity: QualifiedTenantPolicyIdentity;
	/** The evaluating runtime's identity (compiled pointer/revision + this catalog generation). */
	readonly runtimeIdentity: QualifiedTenantPolicyIdentity;
	/**
	 * Set only after this transaction has read a qualified Gg row. Floor 2 is that graph protocol.
	 * Callers that have not proved Gg still refuse a floor above {@link SUPPORTED_HIERARCHY_PROTOCOL}.
	 */
	readonly graphHeld?: boolean;
}

const unavailable = (reason: ConstructorParameters<typeof HierarchyUnavailableError>[0]): never => {
	throw new HierarchyUnavailableError(reason);
};

/** Floor 2 is the qualified graph protocol. Without a proved Gg row the ceiling stays protocol 1. */
function protocolCeiling(graphHeld: boolean | undefined): number {
	return graphHeld === true ? 2 : SUPPORTED_HIERARCHY_PROTOCOL;
}

/** The runtime must be the G/T identity read in this transaction (never a stale cached runtime). */
function requireCurrentRuntime(input: HierarchyControlPointInput): void {
	if (
		input.runtimeIdentity.policyStoreId !== input.readIdentity.policyStoreId ||
		input.runtimeIdentity.controlProfileId !== input.readIdentity.controlProfileId
	)
		unavailable("policy_profile_mismatch");
	if (!sameTenantPolicyIdentity(input.readIdentity, input.runtimeIdentity))
		unavailable("policy_incompatible");
}

/** Digest/receipt rule of the table above (shared with the trusted rotation validator). */
function requireLifecycleBootstrap(
	admission: HierarchyAdmissionRow,
	bootstrap: HierarchyControlPointInput["bootstrap"],
): boolean {
	const priorGeneration = admission.lastAdmittedLifecycleGeneration;
	const priorDigest = admission.lastAdmittedReceiptDigest;
	if (
		(priorGeneration == null) !== (priorDigest == null) ||
		(priorGeneration != null && !/^[1-9][0-9]*$/.test(priorGeneration)) ||
		(priorDigest != null && !/^sha256:[0-9a-f]{64}$/.test(priorDigest))
	)
		unavailable("corrupt");
	if (admission.bootstrap.type !== bootstrap.resourceType) unavailable("profile_mismatch");
	if (
		admission.bootstrapDescriptorDigest === null ||
		admission.bootstrapDescriptorDigest !== bootstrap.descriptorDigest
	)
		unavailable("profile_mismatch");
	const receipted =
		admission.state === "active" ||
		(admission.state === "quarantined" && admission.resumes === "active");
	if (receipted) {
		if (admission.receiptDigest === null) unavailable("corrupt");
		if (
			admission.state === "active" &&
			admission.lastAdmittedReceiptDigest != null &&
			(admission.lastAdmittedReceiptDigest !== admission.receiptDigest ||
				admission.lastAdmittedLifecycleGeneration !== admission.lifecycleGeneration)
		)
			unavailable("corrupt");
		if (admission.receiptBootstrapDigest !== bootstrap.descriptorDigest)
			unavailable("profile_mismatch");
	} else if (admission.receiptDigest !== null || admission.receiptBootstrapDigest !== null)
		unavailable("corrupt");
	return receipted;
}

export function establishControlPoint(input: HierarchyControlPointInput): HierarchyControlPoint {
	const admission = input.admission;
	if (admission === "malformed") return unavailable("corrupt");
	if (admission === undefined) {
		// A deleted A can never restore a flat or re-enrollable profile.
		if (input.enrollmentMark !== null) unavailable("corrupt");
		requireCurrentRuntime(input);
		return { kind: "absent" };
	}
	if (admission.authorityEpoch !== input.authorityEpoch) unavailable("epoch_mismatch");
	if (!(admission.protocolFloor <= protocolCeiling(input.graphHeld))) unavailable("protocol_floor");
	requireIssuer(input.readIdentity, admission.policyIssuer);
	requireCurrentRuntime(input);
	const receipted = requireLifecycleBootstrap(admission, input.bootstrap);
	if (input.operation === "structure") {
		if (admission.state !== "active")
			unavailable(admission.state === "quarantined" ? "quarantined" : "building");
		if (
			admission.configurationGeneration !== input.configurationGeneration ||
			admission.policyGeneration !== input.readIdentity.activeGeneration ||
			admission.tenantRolesRevision !== input.readIdentity.tenantRolesRevision ||
			admission.activeDigest !== input.readIdentity.activeDigest ||
			admission.catalogGeneration !== input.readIdentity.catalogGeneration
		)
			unavailable("policy_incompatible");
	}
	return { kind: "admitted", admission, receipted };
}

/**
 * Trusted, non-exported C1 rotation validator (packet v4 §4): identical profile/bootstrap/receipt,
 * issuer, floor and runtime checks, but the epoch rule is inverted — `noop` when A already carries
 * the captured target epoch, otherwise the admission to rotate. Never used by actor APIs.
 */
export function establishRotationPoint(
	input: Omit<HierarchyControlPointInput, "operation">,
):
	| { readonly kind: "noop" }
	| { readonly kind: "rotate"; readonly admission: HierarchyAdmissionRow } {
	const admission = input.admission;
	if (admission === "malformed") return unavailable("corrupt");
	if (admission === undefined)
		return unavailable(input.enrollmentMark !== null ? "corrupt" : "not_enrolled");
	if (!(admission.protocolFloor <= protocolCeiling(input.graphHeld))) unavailable("protocol_floor");
	requireIssuer(input.readIdentity, admission.policyIssuer);
	requireCurrentRuntime({ ...input, operation: "inventory" });
	requireLifecycleBootstrap(admission, input.bootstrap);
	return admission.authorityEpoch === input.authorityEpoch
		? { kind: "noop" }
		: { kind: "rotate", admission };
}

/* ------------------------------------------------------------------------------------------ */
/* C1 authenticated control orchestration (packet v4 §§1–4; closure §§1–3)                     */
/* ------------------------------------------------------------------------------------------ */

/**
 * The per-transaction authority a first-party adapter supplies from its ONE private capture bundle:
 * the SAME issuer object, bootstrap provider, profile, executor, runtime builder, clock
 * and issuer-owned E/I fences the command facade uses on that transaction — a `Pick` of the
 * unchanged `HierarchyCommandBackend` — plus the control session and two adapter-owned ports.
 */
export interface HierarchyControlAuthority extends Pick<
	HierarchyCommandBackend,
	| "controlProfileId"
	| "issuer"
	| "bootstrap"
	| "readBootstrapRow"
	| "readPolicyIdentity"
	| "buildRuntime"
	| "listRegisteredFamilies"
	| "readInstant"
	| "resolveIdentity"
	| "fenceIdentities"
	| "seal"
> {
	readonly session: HierarchyControlSession;
	/** First enrolled type with a physical row lacking an initialized owner and incarnation. */
	uninitializedResource(tenantId: string): Promise<string | undefined>;
	/** Lock the physical row at the resource rank and retain its initialization evidence. */
	lockInitializedResource(tenantId: string, ref: HierarchyRef): Promise<boolean>;
	/** First enrolled type with a physical row missing its link, or a link missing its row. */
	unplacedResource(tenantId: string): Promise<string | undefined>;
	/**
	 * R S for an absent admission (enroll, absent-A `not_enrolled`): the tenant's bootstrap authority
	 * row through the bound provider — the approved Q5 singleton proof on the captured descriptor's
	 * `idColumn` (exactly one valid row, `LIMIT 2`; else `corrupt`).
	 */
	readTenantBootstrap(tenantId: string): Promise<HierarchyBootstrapRow | undefined>;
	/**
	 * C1 RC1 private read-origin re-proof: whether the qualified tenant/resource key has its
	 * PHYSICAL application row, on the CURRENT control transaction, through the same captured
	 * adapter context (I/O only; no lock, no caller callback).
	 */
	resourceExists(tenantId: string, ref: HierarchyRef): Promise<boolean>;
	/** Codec v3 first-enrollment header CAS at its rank (after H, before R); SQLite: no-op. */
	bindTenantCodec(tenantId: string): Promise<void>;
	/**
	 * Gg S after H and before R, once a graph admission exists. `undefined` means no row.
	 * Memory doubles may set only this port. It does not read a persisted bootstrap digest, so a
	 * returned team type cannot attest enrollment of a persistent graph, and a positive graph
	 * whose descriptor evidence was not read must not be reported as an absent row. SQL facades
	 * set {@link readGraphSnapshot} instead.
	 */
	readGraphTeamType?(tenantId: string): Promise<string | undefined>;
	/**
	 * The same Gg S, also returning the persisted bootstrap digest. SQL facades set this and
	 * lifecycle commands call it instead of {@link readGraphTeamType}, so the row is locked once.
	 * Absent Gg is `undefined`. A digest is compared only with this control's bootstrap digest.
	 * Real SQL enrollment already returns that digest from this port.
	 */
	readGraphSnapshot?(
		tenantId: string,
	): Promise<{ readonly teamType: string; readonly bootstrapDescriptor: string } | undefined>;
}

/** What one control facade captured once at construction (never caller input). */
export interface HierarchyControlCapture {
	readonly configuration: BoundHierarchyCommandConfiguration;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly families: readonly HierarchyCommandFamily[];
	/** The canonical qualified policy store id the captured issuer binds. */
	readonly policyStoreId: string;
}

export interface HierarchyControlActorRequest {
	readonly placements?: readonly AdoptionPlacement[];
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly idempotencyKey: string;
}

export type HierarchyControlResult =
	| { readonly status: "not_initialized"; readonly type: string }
	| { readonly status: "invalid_state"; readonly state: HierarchyLifecycleState }
	| { readonly status: "adopted"; readonly lifecycleGeneration: string }
	| { readonly status: "enrolled"; readonly lifecycleGeneration: string }
	| { readonly status: "already_enrolled"; readonly state: HierarchyLifecycleState }
	| { readonly status: "activated"; readonly lifecycleGeneration: string }
	| { readonly status: "inventory_incomplete" }
	| {
			readonly status: "released";
			readonly state: "active" | "building";
			readonly lifecycleGeneration: string;
	  }
	/** A committed verify-only batch inside a release call (no receipt; not replayable). */
	| { readonly status: "verifying" }
	/** A committed height-repair batch (no receipt; not replayable); `repaired` once clean. */
	| { readonly status: "repairing" }
	| { readonly status: "repaired" }
	| { readonly status: "not_enrolled" }
	| { readonly status: "denied" }
	| { readonly status: "conflict" }
	/** Public facade only: the tenant holds a resource of `type` the managed hierarchy does not place. */
	| { readonly status: "unlinked_resources"; readonly type: string };

/**
 * Rollback sentinel: thrown INSIDE the control transaction for every result that must not commit
 * (denied, conflict, replay, already_enrolled, not_enrolled, incomplete activation). Adapters map it
 * to its `result` after the rollback.
 */
/** Results of the internal server/operator jobs (never actor APIs, never receipted). */
export type HierarchyControlJobResult =
	| { readonly status: "progress" }
	| { readonly status: "complete" }
	| { readonly status: "inventory_incomplete" }
	| { readonly status: "rotated"; readonly lifecycleGeneration: string }
	| { readonly status: "noop" }
	| { readonly status: "quarantined"; readonly lifecycleGeneration: string }
	| { readonly status: "not_corrupt" }
	| { readonly status: "already_quarantined" };

export class HierarchyControlOutcome extends Error {
	constructor(
		readonly result: HierarchyControlResult | HierarchyControlJobResult | ReadmissionPreviewResult,
	) {
		super("Hierarchy control rolled back");
		this.name = "HierarchyControlOutcome";
	}
}

const rollbackWith = (
	result: HierarchyControlResult | HierarchyControlJobResult | ReadmissionPreviewResult,
): never => {
	throw new HierarchyControlOutcome(result);
};

const sha256 = (value: unknown): string =>
	`sha256:${createHash("sha256").update(canonicalValueJson(value), "utf8").digest("hex")}`;

/** `sha256:` digest of the raw actor reference (J actor binding). */
export function controlActorDigest(actor: ResourceRef): string {
	return sha256({ type: actor.type, id: actor.id });
}

/** `sha256:` digest of the bounded request, including canonical placements for adoption. */
export function controlRequestDigest(
	operation: ControlReceiptOperation,
	tenantId: string,
	placements?: readonly AdoptionPlacement[],
	forAdoption = false,
): string {
	if (operation === "adopt")
		return sha256({ operation, tenantId, placements: snapshotPlacements(placements) });
	return sha256({ version: 1, operation, tenantId, ...(forAdoption && { forAdoption }) });
}

function sameGraphOver(
	types: Iterable<string>,
	a: HierarchyReadRuntime["graph"],
	b: HierarchyReadRuntime["graph"],
): boolean {
	for (const type of types)
		if (
			a.declared(type) !== b.declared(type) ||
			a.parentOf(type) !== b.parentOf(type) ||
			a.recursive(type) !== b.recursive(type)
		)
			return false;
	return true;
}

function sameFamilySet(
	registered: readonly HierarchyCommandFamily[],
	bound: readonly HierarchyCommandFamily[],
): boolean {
	const key = (family: HierarchyCommandFamily) =>
		JSON.stringify([family.sharingTablePrefix, family.resourceType, family.descriptorBinding]);
	const left = registered.map(key).sort();
	const right = bound.map(key).sort();
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		left.every((value, index) => value === right[index])
	);
}

interface CurrentControlPolicy {
	readonly evaluatedAt: string;
	readonly build: TransactionRuntimeBuild;
	readonly hierarchy: HierarchyReadRuntime;
	readonly commands: HierarchyCommands;
	readonly runtimeIdentity: QualifiedTenantPolicyIdentity;
}

/**
 * After G S / T S: the transaction clock, the runtime built from the policy state stored at this
 * transaction, its qualified identity, and the captured command map/graph/members against it.
 */
async function currentControlPolicy(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	identity: QualifiedTenantPolicyIdentity,
): Promise<CurrentControlPolicy> {
	if (identity.policyStoreId !== capture.policyStoreId) unavailable("policy_profile_mismatch");
	const evaluatedAt = await authority.readInstant();
	const build = await authority.buildRuntime(tenantId, evaluatedAt);
	const access = build.runtime.access;
	const compiled = access.compiledRuntime;
	if (!compiled) return unavailable("policy_profile_mismatch");
	const runtimeIdentity = runtimeTenantIdentity({
		policyStoreId: compiled.policyIssuer,
		generation: compiled.activeGeneration,
		digest: compiled.activeDigest,
		tenantRolesRevision: compiled.tenantRolesRevision,
		controlProfileId: authority.controlProfileId,
		catalogGeneration: identity.catalogGeneration,
	});
	const hierarchy = hierarchyReadRuntime(access);
	if (!hierarchy) return unavailable("policy_profile_mismatch");
	const configuration = capture.configuration;
	if (
		!sameGraphOver(
			[...Object.keys(access.policy.resources), ...configuration.types],
			hierarchy.graph,
			configuration.graph,
		) ||
		Object.hasOwn(access.resources, configuration.commands.bootstrap.type)
	)
		unavailable("policy_incompatible");
	let commands: HierarchyCommands;
	try {
		commands = defineHierarchyCommands(access.policy, hierarchy.graph, configuration.commands);
	} catch {
		return unavailable("policy_incompatible");
	}
	for (const type of configuration.types) {
		const members = Object.hasOwn(access.resources, type)
			? access.resources[type]?.management.members
			: undefined;
		if (members !== configuration.members[type]) unavailable("policy_incompatible");
	}
	return { evaluatedAt, build, hierarchy, commands, runtimeIdentity };
}

/** The admission's mutable tuple equals the current qualified identity and captured configuration. */
function tupleCurrent(
	admission: HierarchyAdmissionRow,
	capture: HierarchyControlCapture,
	identity: QualifiedTenantPolicyIdentity,
): boolean {
	return (
		admission.configurationGeneration === capture.configurationGeneration &&
		admission.policyGeneration === identity.activeGeneration &&
		admission.tenantRolesRevision === identity.tenantRolesRevision &&
		admission.activeDigest === identity.activeDigest &&
		admission.catalogGeneration === identity.catalogGeneration
	);
}

/**
 * Q4 (approved): the server-derived inheriting set is exactly the admission's persisted canonical
 * enrolled types (validated captured command map at enrollment), never a caller list.
 */
export function controlInheritingTypes(admission: HierarchyAdmissionRow): readonly string[] {
	return Object.freeze([...admission.enrolledTypes].sort());
}

interface ControlPrefix {
	readonly barrier: WriterBarrierRow;
	readonly admission: HierarchyAdmissionRow | undefined;
	readonly row: HierarchyBootstrapRow | undefined;
	readonly authority: HierarchyBootstrapAuthority | undefined;
	readonly identity: QualifiedTenantPolicyIdentity;
	readonly policy: CurrentControlPolicy;
	/** Set when permanent Gg exists. Bootstrap control must not use that graph's group identity. */
	readonly graphTeamType: string | undefined;
	/**
	 * Persisted Gg bootstrap digest when this transaction's snapshot read one. Matching it is
	 * what raises the admission floor to 2. Absence leaves the protocol-1 floor.
	 */
	readonly graphBootstrapDescriptor: string | undefined;
}

/** The R S read for an admitted tenant (proved) or an absent one (the provider's tenant row). */
async function readBootstrap(
	authority: HierarchyControlAuthority,
	tenantId: string,
	admission: HierarchyAdmissionRow | undefined,
): Promise<{ row: HierarchyBootstrapRow | undefined; authority: HierarchyBootstrapAuthority }> {
	if (admission !== undefined) {
		const row = await authority.readBootstrapRow(tenantId, admission.bootstrap);
		proveBootstrapRow(admission, row, authority.bootstrap.descriptorDigest);
		return { row, authority: admission.bootstrap };
	}
	const row = await authority.readTenantBootstrap(tenantId);
	if (
		row === undefined ||
		row.resource.ref.type !== authority.bootstrap.resourceType ||
		row.resource.ancestors.length !== 0 ||
		typeof row.incarnation !== "string" ||
		row.incarnation.length === 0
	)
		return unavailable("corrupt");
	return {
		row,
		authority: Object.freeze({
			type: row.resource.ref.type,
			id: row.resource.ref.id,
			incarnation: row.incarnation,
		}),
	};
}

/**
 * The normal actor lifecycle prefix in ONE checked transaction:
 *   B X (a real revision UPDATE) → A X → H X → Gg S → [codec header CAS, first enrollment only] →
 *   bootstrap R S → G S → T S → control point.
 * H is A-referential: for an absent admission no H row can exist, so its rank is vacuous (B X
 * already serializes every enrollment of the tenant).
 */
async function lifecyclePrefix(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	operation: HierarchyControlOperation,
	batch?: { placements: readonly AdoptionPlacement[]; missing: Set<string> },
): Promise<ControlPrefix> {
	const session = authority.session;
	const barrier = await session.ensureBarrier(tenantId, "exclusive");
	const read = await session.readAdmission(tenantId, "update");
	if (read === "malformed") return unavailable("corrupt");
	if (read === undefined && barrier.enrollmentLifecycle !== null) unavailable("corrupt");
	if (
		read !== undefined &&
		(await session.readHierarchyRevision(tenantId, "exclusive")) === undefined
	)
		unavailable("corrupt");
	const graph = await readGraphHold(authority, tenantId);
	// Graph-first enrollment: a persisted digest must be this control's bootstrap digest. A
	// different digest is profile_mismatch and rolls the transaction back (B/A/H/receipt).
	// Action maps are not compared. Absent Gg keeps the protocol-1 floor. A team-type-only hold
	// has no digest: it does not attest floor 2, and missing descriptor evidence is not a mismatch.
	if (
		graph?.bootstrapDescriptor !== undefined &&
		graph.bootstrapDescriptor !== authority.bootstrap.descriptorDigest
	)
		unavailable("profile_mismatch");
	const graphTeamType = graph?.teamType;
	if (read === undefined && operation === "enroll") await authority.bindTenantCodec(tenantId);
	const bootstrapKey = refKey(
		read?.bootstrap ?? { type: authority.bootstrap.resourceType, id: "" },
	);
	if (batch && typeof authority.lockInitializedResource !== "function")
		unavailable("profile_mismatch");
	const resources = new Map<string, HierarchyRef>();
	if (batch)
		for (const { resource, parent } of batch.placements) {
			for (const ref of [resource, parent]) {
				if (ref && capture.configuration.types.includes(ref.type)) resources.set(refKey(ref), ref);
			}
		}
	let bootstrap: Awaited<ReturnType<typeof readBootstrap>> | undefined;
	for (const key of [...resources.keys(), bootstrapKey].sort()) {
		if (key === bootstrapKey) bootstrap = await readBootstrap(authority, tenantId, read);
		else if (
			batch &&
			!(await authority.lockInitializedResource(tenantId, resources.get(key) as HierarchyRef))
		)
			batch.missing.add(key);
	}
	if (!bootstrap) return unavailable("corrupt");
	const identity = await authority.readPolicyIdentity(tenantId);
	const policy = await currentControlPolicy(authority, capture, tenantId, identity);
	establishControlPoint({
		admission: read,
		enrollmentMark: barrier.enrollmentLifecycle,
		operation,
		authorityEpoch: capture.authorityEpoch,
		configurationGeneration: capture.configurationGeneration,
		bootstrap: authority.bootstrap,
		readIdentity: identity,
		runtimeIdentity: policy.runtimeIdentity,
		graphHeld: graphTeamType !== undefined,
	});
	const registered = await authority.listRegisteredFamilies();
	if (registered === "malformed" || !sameFamilySet(registered, capture.families))
		unavailable("profile_mismatch");
	return {
		barrier,
		admission: read,
		row: bootstrap.row,
		authority: bootstrap.authority,
		identity,
		policy,
		graphTeamType,
		graphBootstrapDescriptor: graph?.bootstrapDescriptor,
	};
}

/**
 * One Gg share in this transaction. A snapshot port is preferred so the team type and the
 * persisted bootstrap digest come from the same locked row. Real SQL enrollment sets that port
 * and already returns the digest.
 *
 * The team-type-only port is the memory-double fallback. It has no persisted descriptor, so a
 * returned team type cannot attest enrollment of a persistent graph. `undefined` from that port
 * is only a genuinely absent row. A positive graph whose descriptor evidence this fallback did
 * not read stays `{ teamType }` with no digest: that hold is not absence and not
 * `profile_mismatch`.
 */
async function readGraphHold(
	authority: HierarchyControlAuthority,
	tenantId: string,
): Promise<{ readonly teamType: string; readonly bootstrapDescriptor?: string } | undefined> {
	if (authority.readGraphSnapshot) return authority.readGraphSnapshot(tenantId);
	if (!authority.readGraphTeamType) return undefined;
	const teamType = await authority.readGraphTeamType(tenantId);
	return teamType === undefined ? undefined : { teamType };
}

interface ActorDecision {
	readonly principal: NonNullable<
		Awaited<ReturnType<HierarchyControlAuthority["resolveIdentity"]>>
	>["principal"];
	readonly expiries: readonly string[];
}

/**
 * E/I S, then the full Core decision for the configured bootstrap action on the R-locked row from
 * the complete local projection only. Ineligible or denied ⇒ `denied` (rolled back).
 */
/** After the actor decision only, so an unauthorized actor never learns what the tenant holds. */
async function refuseUnplaced(
	authority: HierarchyControlAuthority,
	tenantId: string,
): Promise<void> {
	if (typeof authority.unplacedResource !== "function") unavailable("profile_mismatch");
	const type = await authority.unplacedResource(tenantId);
	if (type !== undefined) rollbackWith({ status: "unlinked_resources", type });
}

async function decideActor(
	authority: HierarchyControlAuthority,
	prefix: ControlPrefix,
	request: Pick<HierarchyControlActorRequest, "tenantId" | "actor"> & {
		readonly idempotencyKey?: string;
	},
	action: HierarchyBootstrapAction | "adoption",
	alsoEnroll = false,
): Promise<ActorDecision> {
	if (prefix.policy.commands.bootstrap.actions[action] === undefined)
		unavailable("policy_incompatible");
	const { tenantId, actor } = request;
	const evaluatedAt = prefix.policy.evaluatedAt;
	const local = await authority.resolveIdentity(tenantId, actor, evaluatedAt);
	if (local) {
		// Protocol-1 graph hold: ONLY facts the registered first-party issuer emits.
		validateProtocol1IssuerFacts(authority.issuer, tenantId, local.principal, local.revisions);
		if (!(await authority.fenceIdentities(tenantId, [local.principal], [])))
			unavailable("identity_unavailable");
	}
	if (!local) return rollbackWith({ status: "denied" });
	if (prefix.graphTeamType !== undefined) {
		const groups = local.principal.groups ?? [];
		if (groups.some((group) => group.type === prefix.graphTeamType))
			unavailable("identity_unavailable");
		const facts = local.principal.authorizationFacts;
		if (Array.isArray(facts)) {
			for (const fact of facts) {
				if (typeof fact !== "object" || fact === null || !("type" in fact)) continue;
				const type = fact.type;
				if (type === GROUP_LINEAGE_FACT_TYPE || type === GROUP_MEMBER_FACT_TYPE)
					unavailable("identity_unavailable");
			}
		}
	}
	const bootstrapAuthority = prefix.authority as HierarchyBootstrapAuthority;
	const evidence = {
		authorizer: prefix.policy.build.runtime.access.authorizer,
		commands: prefix.policy.commands,
		tenantId,
		actor,
		authority: bootstrapAuthority,
		row: prefix.row,
		resolution: {
			principal: local.principal,
			authority: "complete-local-projection" as const,
			revisions: local.revisions,
			expiryDependencies: local.expiryDependencies,
		},
		action,
	};
	const actionAllowed = decideBootstrapAction(evidence).allowed;
	const enrollmentAllowed =
		!alsoEnroll || decideBootstrapAction({ ...evidence, action: "enrollment" }).allowed;
	if (!actionAllowed || !enrollmentAllowed) return rollbackWith({ status: "denied" });
	return { principal: local.principal, expiries: local.expiryDependencies };
}

/**
 * Nonlocking matching replay lookup (after the current allowed Core decision, before the state
 * precondition). A row for the key with any other operation/actor/request/epoch/lifecycle is a
 * closed `conflict`.
 */
async function replayLookup(
	session: HierarchyControlSession,
	request: HierarchyControlActorRequest,
	operation: ControlReceiptOperation,
	admission: HierarchyAdmissionRow | undefined,
	forAdoption = false,
): Promise<HierarchyControlResult | undefined> {
	if (admission === undefined) return; // J is A-referential: none can exist.
	const stored = await session.readControlReceipt(request.tenantId, request.idempotencyKey);
	if (stored === undefined) return;
	if (stored === "malformed") return unavailable("corrupt");
	// RC3: the stored result must authenticate against its own canonical replay result BEFORE any
	// comparison, so a tampered/drifted row is corrupt — never a replay, a miss or a masking conflict.
	if (sha256(resultOfReceipt(stored)) !== stored.resultDigest) return unavailable("corrupt");
	if (
		stored.operation !== operation ||
		stored.actorDigest !== controlActorDigest(request.actor) ||
		stored.requestDigest !==
			controlRequestDigest(operation, request.tenantId, request.placements, forAdoption) ||
		stored.authorityEpoch !== admission.authorityEpoch ||
		stored.lifecycleGeneration !== admission.lifecycleGeneration
	)
		return rollbackWith({ status: "conflict" });
	return resultOfReceipt(stored);
}

function resultOfReceipt(receipt: ControlReceiptRow): HierarchyControlResult {
	switch (receipt.resultKind) {
		case "adopted":
			return { status: "adopted", lifecycleGeneration: receipt.lifecycleGeneration };
		case "enrolled":
			return { status: "enrolled", lifecycleGeneration: receipt.lifecycleGeneration };
		case "activated":
			return { status: "activated", lifecycleGeneration: receipt.lifecycleGeneration };
		case "released_active":
			return {
				status: "released",
				state: "active",
				lifecycleGeneration: receipt.lifecycleGeneration,
			};
		case "released_building":
			return {
				status: "released",
				state: "building",
				lifecycleGeneration: receipt.lifecycleGeneration,
			};
	}
}

/** J: written only by enroll, adopt, final activation and completed release, last in the transaction. */
async function writeReceipt(
	authority: HierarchyControlAuthority,
	request: HierarchyControlActorRequest,
	receipt: {
		readonly operation: ControlReceiptOperation;
		readonly resultKind: ControlReceiptResultKind;
		readonly authorityEpoch: string;
		readonly lifecycleGeneration: string;
		readonly createdAt: string;
		readonly result: HierarchyControlResult;
	},
	forAdoption = false,
): Promise<void> {
	const { operation, resultKind, authorityEpoch, lifecycleGeneration, createdAt, result } = receipt;
	await authority.session.insertControlReceipt(
		Object.freeze({
			tenantId: request.tenantId,
			idempotencyKey: request.idempotencyKey,
			operation,
			actorDigest: controlActorDigest(request.actor),
			requestDigest: controlRequestDigest(
				operation,
				request.tenantId,
				request.placements,
				forAdoption,
			),
			authorityEpoch,
			lifecycleGeneration,
			resultKind,
			resultDigest: sha256(result),
			createdAt,
		}),
	);
}

/**
 * Commit fences of a committed actor result: the qualified identity (issuer/runtime/policy/
 * configuration), the bootstrap row version/incarnation, the identity facts, then the common seal
 * on the advancing clock (fact expiry).
 */
async function commitFences(
	authority: HierarchyControlAuthority,
	prefix: ControlPrefix,
	tenantId: string,
	decision: ActorDecision | undefined,
): Promise<void> {
	if (!sameTenantPolicyIdentity(await authority.readPolicyIdentity(tenantId), prefix.identity))
		unavailable("policy_incompatible");
	const bootstrapAuthority = prefix.authority as HierarchyBootstrapAuthority;
	const again = await authority.readBootstrapRow(tenantId, bootstrapAuthority);
	if (
		!again ||
		!prefix.row ||
		again.version !== prefix.row.version ||
		again.incarnation !== prefix.row.incarnation ||
		again.resource.ref.id !== bootstrapAuthority.id
	)
		unavailable("corrupt");
	if (decision) {
		if (!(await authority.fenceIdentities(tenantId, [decision.principal], [])))
			unavailable("identity_unavailable");
		await authority.seal(decision.expiries);
	}
}

function requireSafeAdmission(policy: CurrentControlPolicy): void {
	const { access } = policy.build.runtime;
	if (!inheritedInvitationsSafe(access.policy, access.resources, "tenant"))
		unavailable("policy_incompatible");
}

/** Enrollment's Core action decides on the CURRENT row of an absent tenant (`not_enrolled`). */
function requireAdmitted(prefix: ControlPrefix): HierarchyAdmissionRow {
	if (prefix.admission === undefined) return rollbackWith({ status: "not_enrolled" });
	return prefix.admission;
}

/** Enroll / `enrollment` (packet §3). */
export async function controlEnroll(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	request: HierarchyControlActorRequest,
	adoption = false,
): Promise<HierarchyControlResult> {
	if (adoption) {
		const { tenantId, actor, idempotencyKey } = request;
		if (!validAdoptionId(tenantId) || !validAdoptionId(idempotencyKey))
			throw new TypeError("Invalid adoption request");
		request = { tenantId, actor: placementRef(actor, new Map()), idempotencyKey };
	}
	const session = authority.session;
	const prefix = await lifecyclePrefix(authority, capture, request.tenantId, "enroll");
	const decision = await decideActor(
		authority,
		prefix,
		request,
		adoption ? "adoption" : "enrollment",
		adoption,
	);
	requireSafeAdmission(prefix.policy);
	const replay = await replayLookup(session, request, "enroll", prefix.admission, adoption);
	if (adoption) {
		if (typeof authority.uninitializedResource !== "function") unavailable("profile_mismatch");
		const type = await authority.uninitializedResource(request.tenantId);
		if (type !== undefined) rollbackWith({ status: "not_initialized", type });
	} else await refuseUnplaced(authority, request.tenantId);
	if (replay) return rollbackWith(replay);
	if (prefix.admission !== undefined)
		return rollbackWith({ status: "already_enrolled", state: prefix.admission.state });
	const bootstrap = prefix.authority as HierarchyBootstrapAuthority;
	let enrolledTypes: readonly string[];
	try {
		enrolledTypes = validateHierarchyEnrollment(prefix.policy.hierarchy.graph, {
			tenantId: request.tenantId,
			authorityEpoch: capture.authorityEpoch,
			configurationGeneration: capture.configurationGeneration,
			policyGeneration: prefix.identity.activeGeneration,
			tenantRolesRevision: prefix.identity.tenantRolesRevision,
			enrolledTypes: capture.configuration.types,
			bootstrap,
		});
	} catch (error) {
		throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
	}
	const lifecycleGeneration = prefix.barrier.revision;
	const next = nextHierarchyLifecycleState(undefined, { kind: "enroll" });
	if (next !== "building") return unavailable("lifecycle_mismatch");
	// Floor 2 only after the in-order snapshot proved a matching graph bootstrap digest.
	// No digest — an absent row, or the team-type-only memory fallback — stays floor 1.
	const protocolFloor = prefix.graphBootstrapDescriptor === undefined ? HIERARCHY_PROTOCOL : 2;
	await session.insertAdmission({
		tenantId: request.tenantId,
		state: next,
		resumes: null,
		lifecycleGeneration,
		authorityEpoch: capture.authorityEpoch,
		protocolFloor,
		configurationGeneration: capture.configurationGeneration,
		policyGeneration: prefix.identity.activeGeneration,
		tenantRolesRevision: prefix.identity.tenantRolesRevision,
		enrolledTypes,
		inheritingTypes: [],
		bootstrap,
		bootstrapDescriptorDigest: authority.bootstrap.descriptorDigest,
		membershipRevision: "0",
		receiptDigest: null,
		quarantine: null,
	});
	await session.markBarrierEnrolled(request.tenantId, lifecycleGeneration);
	await session.advanceHierarchyRevision(request.tenantId);
	if (!(await session.bindAdmissionPolicy(request.tenantId, prefix.identity)))
		unavailable("corrupt");
	await commitFences(authority, prefix, request.tenantId, decision);
	const result: HierarchyControlResult = { status: "enrolled", lifecycleGeneration };
	await writeReceipt(
		authority,
		request,
		{
			operation: "enroll",
			resultKind: "enrolled",
			authorityEpoch: capture.authorityEpoch,
			lifecycleGeneration,
			createdAt: prefix.policy.evaluatedAt,
			result,
		},
		adoption,
	);
	return result;
}

export interface AdoptionPlacement {
	readonly resource: HierarchyRef;
	readonly parent: HierarchyRef | null;
}
export const MAX_ADOPT_BATCH = 100;
const refKey = (ref: HierarchyRef) => JSON.stringify([ref.type, ref.id]);

function validAdoptionId(value: unknown): value is string {
	return validOpaqueId(value) && value.isWellFormed() && !value.includes("\0");
}
function placementRef(value: unknown, cache: Map<unknown, HierarchyRef>): HierarchyRef {
	const prior = cache.get(value);
	if (prior) return prior;
	const ref = ownDataRecord(value);
	if (
		!ref ||
		Object.keys(ref).length !== 2 ||
		!validAdoptionId(ref.type) ||
		!validAdoptionId(ref.id)
	)
		throw new TypeError("Invalid adoption reference");
	const snapshot = Object.freeze({ type: ref.type, id: ref.id });
	cache.set(value, snapshot);
	return snapshot;
}
export function snapshotPlacements(value: unknown): readonly AdoptionPlacement[] {
	if (!Array.isArray(value)) throw new TypeError("Invalid adoption batch");
	const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (!Number.isInteger(length) || length < 1 || length > MAX_ADOPT_BATCH)
		throw new RangeError("Invalid adoption batch size");
	const entries = new Map<string, AdoptionPlacement>();
	const refs = new Map<unknown, HierarchyRef>();
	const seen = new Set<unknown>();
	for (let i = 0; i < length; i++) {
		const entry: unknown = Object.getOwnPropertyDescriptor(value, i)?.value;
		if (seen.has(entry)) throw new TypeError("Duplicate adoption target");
		seen.add(entry);
		const placement = ownDataRecord(entry);
		if (!placement || Object.keys(placement).length !== 2)
			throw new TypeError("Invalid adoption placement");
		const resource = placementRef(placement.resource, refs);
		const key = refKey(resource);
		if (entries.has(key)) throw new TypeError("Duplicate adoption target");
		entries.set(
			key,
			Object.freeze({
				resource,
				parent: placement.parent === null ? null : placementRef(placement.parent, refs),
			}),
		);
	}
	return Object.freeze(
		[...entries.keys()].sort().map((key) => entries.get(key) as AdoptionPlacement),
	);
}
export async function controlAdoptBatch(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	input: HierarchyControlActorRequest & { readonly placements: readonly AdoptionPlacement[] },
): Promise<HierarchyControlResult> {
	const { tenantId, actor, idempotencyKey } = input;
	if (!validAdoptionId(tenantId) || !validAdoptionId(idempotencyKey))
		throw new TypeError("Invalid adoption request");
	const placements = snapshotPlacements(input.placements);
	const request = { tenantId, actor: placementRef(actor, new Map()), idempotencyKey, placements };
	const missing = new Set<string>();
	const prefix = await lifecyclePrefix(authority, capture, tenantId, "adopt", {
		placements,
		missing,
	});
	const decision = await decideActor(authority, prefix, request, "adoption");
	const admission = requireAdmitted(prefix);
	const session = authority.session;
	const replay = await replayLookup(session, request, "adopt", admission);
	if (replay) return rollbackWith(replay);
	if (admission.state !== "building")
		return rollbackWith({ status: "invalid_state", state: admission.state });
	if (
		!sameTypeSet(admission.enrolledTypes, capture.configuration.types) ||
		admission.configurationGeneration !== capture.configurationGeneration
	)
		return unavailable("policy_incompatible");
	for (const { resource, parent } of placements)
		for (const ref of [resource, parent])
			if (ref && (!admission.enrolledTypes.includes(ref.type) || missing.has(refKey(ref))))
				return rollbackWith({ status: "not_initialized", type: ref.type });
	const pending = new Map(placements.map((p) => [refKey(p.resource), p]));
	const existing = new Map<string, HierarchyLinkRow>();
	for (const [key, { resource }] of pending) {
		const row = await session.readLink(tenantId, resource, "update");
		if (row) existing.set(key, row);
	}
	const revision = await session.advanceHierarchyRevision(tenantId);
	const read = (ref: HierarchyRef) => session.readLink(tenantId, ref);
	while (pending.size) {
		const before = pending.size;
		for (const [key, { resource, parent }] of pending) {
			if (parent && pending.has(refKey(parent))) continue;
			const row = existing.get(key);
			if (row && (row.parent === null ? parent !== null : !parent || !sameRef(row.parent, parent)))
				return rollbackWith({ status: "conflict" });
			const graph = prefix.policy.hierarchy.graph;
			const walk = parent && (await walkHierarchy(graph, parent, read));
			if (walk?.status === "corrupt") {
				if (walk.reason === "missing_row" && parent && sameRef(walk.at, parent))
					return rollbackWith({ status: "conflict" });
				return unavailable("corrupt");
			}
			if (walk?.chain.some((ancestor) => !admission.enrolledTypes.includes(ancestor.type)))
				return unavailable("corrupt");
			const plan = planHierarchyCreate(graph, resource, undefined, walk);
			if (plan.status === "corrupt") return unavailable("corrupt");
			if (plan.status !== "ok") return rollbackWith({ status: "conflict" });
			if (!row) {
				await session.insertLink(tenantId, { ref: resource, parent, linkRevision: revision });
				if (parent && (await recomputeHeights(session, tenantId, parent)))
					return unavailable("corrupt");
			}
			pending.delete(key);
		}
		if (before === pending.size) return rollbackWith({ status: "conflict" });
	}
	await commitFences(authority, prefix, tenantId, decision);
	const { authorityEpoch, lifecycleGeneration } = admission;
	const result = { status: "adopted" as const, lifecycleGeneration };
	await writeReceipt(authority, request, {
		operation: "adopt",
		resultKind: "adopted",
		authorityEpoch,
		lifecycleGeneration,
		result,
		createdAt: prefix.policy.evaluatedAt,
	});
	return result;
}

/* ---------------------------------- inventory / activation ---------------------------------- */

interface ControlScope {
	readonly authority: Awaited<ReturnType<typeof authorityInventoryScope>>;
	readonly relations: readonly {
		readonly sharingTablePrefix: string;
		readonly resourceType: string;
	}[];
	readonly inheriting: readonly string[];
	readonly digest: string;
}

async function registeredRelations(session: HierarchyControlSession) {
	const registered = await session.listRegisteredRelations();
	if (registered === "malformed") return unavailable("corrupt");
	return [...registered]
		.map((relation) =>
			Object.freeze({
				sharingTablePrefix: relation.sharingTablePrefix,
				resourceType: relation.resourceType,
			}),
		)
		.sort(compareMembershipRelations);
}

/**
 * The server-derived inventory scope (packet §3): everything the inventory decided depends on —
 * epoch, lifecycle, membership revision, qualified policy identity and content, configuration
 * generation, every registered family's Sharing configuration, and the inheriting set. Any change
 * restarts the inventory; nothing is caller supplied.
 */
async function controlScope(
	session: HierarchyControlSession,
	admission: HierarchyAdmissionRow,
	identity: QualifiedTenantPolicyIdentity,
	policy: CurrentControlPolicy,
): Promise<ControlScope> {
	const relations = await registeredRelations(session);
	const hierarchy = policy.hierarchy;
	for (const relation of relations)
		if (
			!hierarchy.graph.declared(relation.resourceType) ||
			!hierarchy.configurations(relation.resourceType)
		)
			unavailable("policy_incompatible");
	const inheriting = hierarchy.inheritance.types.length
		? hierarchy.inheritance.types
		: controlInheritingTypes(admission);
	for (const type of inheriting)
		if (!hierarchy.graph.declared(type)) unavailable("policy_incompatible");
	const authority = await authorityInventoryScope(
		session,
		{
			policy: policy.build.runtime.access.policy,
			relations,
			inheritingTypes: inheriting,
			configurations: hierarchy.configurations,
			customRoleViews: policy.build.customRoleViews,
		},
		admission,
		identity,
	);
	return { relations, inheriting, digest: authority.scopeDigest, authority };
}

function sameControlScope(
	progress: InventoryProgress,
	admission: HierarchyAdmissionRow,
	capture: HierarchyControlCapture,
	identity: QualifiedTenantPolicyIdentity,
	scope: ControlScope,
): boolean {
	return (
		progress.tenantId === admission.tenantId &&
		progress.lifecycleGeneration === admission.lifecycleGeneration &&
		progress.policyGeneration === identity.activeGeneration &&
		progress.tenantRolesRevision === identity.tenantRolesRevision &&
		progress.configurationGeneration === capture.configurationGeneration &&
		progress.scopeDigest === scope.digest
	);
}

/** Inventory batch size bound (same as the IN-7 primitive). */
export const CONTROL_INVENTORY_MAX_BATCH = 500;

/**
 * Inventory: an internal server job, never caller `ActivationInput` (packet §3). Order
 * `B S → A X → H S → Gg S → bootstrap R S → G S → T S → scan`. Blocked or stale ⇒ only
 * `inventory_incomplete` (no detail); progress is server-owned and restarts on any scope change.
 */
export async function controlInventoryBatch(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	batchSize = CONTROL_INVENTORY_MAX_BATCH,
): Promise<HierarchyControlJobResult> {
	if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > CONTROL_INVENTORY_MAX_BATCH)
		throw new RangeError("Inventory batch size out of range");
	const session = authority.session;
	const barrier = await session.ensureBarrier(tenantId, "shared");
	const read = await session.readAdmission(tenantId, "update");
	if (read === "malformed") return unavailable("corrupt");
	if (read === undefined)
		return unavailable(barrier.enrollmentLifecycle === null ? "not_enrolled" : "corrupt");
	if ((await session.readHierarchyRevision(tenantId, "share")) === undefined)
		unavailable("corrupt");
	const graphTeamType = authority.readGraphTeamType
		? await authority.readGraphTeamType(tenantId)
		: undefined;
	await readBootstrap(authority, tenantId, read);
	const identity = await authority.readPolicyIdentity(tenantId);
	const policy = await currentControlPolicy(authority, capture, tenantId, identity);
	establishControlPoint({
		admission: read,
		enrollmentMark: barrier.enrollmentLifecycle,
		operation: "inventory",
		authorityEpoch: capture.authorityEpoch,
		configurationGeneration: capture.configurationGeneration,
		bootstrap: authority.bootstrap,
		readIdentity: identity,
		runtimeIdentity: policy.runtimeIdentity,
		graphHeld: graphTeamType !== undefined,
	});
	const registered = await authority.listRegisteredFamilies();
	if (registered === "malformed" || !sameFamilySet(registered, capture.families))
		unavailable("profile_mismatch");
	if (read.state !== "building")
		unavailable(read.state === "quarantined" ? "quarantined" : "lifecycle_mismatch");
	// A diverged tuple needs readmit (actor activation) first: nothing to scan under it.
	if (!tupleCurrent(read, capture, identity)) return { status: "inventory_incomplete" };
	const scope = await controlScope(session, read, identity, policy);
	const stored = await session.readInventory(tenantId);
	if (stored === "malformed") return unavailable("corrupt");
	let progress: InventoryProgress =
		stored !== undefined && sameControlScope(stored, read, capture, identity, scope)
			? stored
			: {
					tenantId,
					lifecycleGeneration: read.lifecycleGeneration,
					policyGeneration: identity.activeGeneration,
					tenantRolesRevision: identity.tenantRolesRevision,
					configurationGeneration: capture.configurationGeneration,
					scopeDigest: scope.digest,
					relationIndex: 0,
					cursor: null,
					rowsScanned: "0",
					complete: false,
				};
	if (progress.complete) return { status: "complete" };
	const inheriting = new Set(scope.inheriting);
	const access = policy.build.runtime.access;
	let budget = batchSize;
	let scanned = BigInt(progress.rowsScanned);
	while (budget > 0 && progress.relationIndex < scope.relations.length) {
		const relation = scope.relations[progress.relationIndex];
		if (!relation) return unavailable("corrupt");
		const requested = budget;
		const rows = await session.scanMembershipRows(relation, tenantId, progress.cursor, requested);
		if (rows.length > requested) unavailable("budget_exhausted");
		for (const row of rows) {
			const classified = classifyInventoryRow({
				policy: access.policy,
				graph: policy.hierarchy.graph,
				inheritingTypes: inheriting,
				configuration: policy.hierarchy.configurations(relation.resourceType),
				scopeType: relation.resourceType,
				role: row.role,
			});
			if (classified === "unavailable") unavailable("policy_incompatible");
			if (classified === "blocking" && !scope.authority.matchesPrior)
				return { status: "inventory_incomplete" };
		}
		scanned += BigInt(rows.length);
		budget -= rows.length;
		const last = rows.at(-1);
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
	const complete = progress.relationIndex >= scope.relations.length;
	progress = { ...progress, rowsScanned: scanned.toString(), complete };
	await session.writeInventory(progress);
	return { status: complete ? "complete" : "progress" };
}

/**
 * Activate / `activation` (packet §3). Building/active with a diverged qualified policy/config
 * tuple ⇒ closed READMIT (new building lifecycle, receipt/inheriting cleared, tuple rebound,
 * inventory and verifier progress deleted; committed, no J, `inventory_incomplete`). Building with
 * a current tuple and complete exactly matching progress ⇒ final activation (active, inheriting,
 * receipt-v4, J). Never from quarantined.
 */
export async function controlActivate(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	request: HierarchyControlActorRequest,
): Promise<HierarchyControlResult> {
	const session = authority.session;
	const prefix = await lifecyclePrefix(authority, capture, request.tenantId, "activate");
	const decision = await decideActor(authority, prefix, request, "activation");
	requireSafeAdmission(prefix.policy);
	// Only a closed building-to-building readmission can proceed with unplaced rows.
	if (prefix.admission?.state !== "building") await refuseUnplaced(authority, request.tenantId);
	const admission = requireAdmitted(prefix);
	// The enrolled type set is fixed at enrollment; a deployment whose command types differ cannot
	// re-admit it (it would activate the old set). Refused before any reset or progress deletion.
	if (!sameTypeSet(capture.configuration.types, admission.enrolledTypes))
		return unavailable("policy_incompatible");
	const replay = await replayLookup(session, request, "activate", admission);
	if (replay) return rollbackWith(replay);
	if (admission.state === "quarantined") return unavailable("quarantined");
	const identity = prefix.identity;
	const lifecycleGeneration = prefix.barrier.revision;
	if (!tupleCurrent(admission, capture, identity)) {
		const reset = await session.resetAdmission({
			tenantId: request.tenantId,
			expectedLifecycleGeneration: admission.lifecycleGeneration,
			state: "building",
			resumes: null,
			lifecycleGeneration,
			tuple: { configurationGeneration: capture.configurationGeneration, identity },
		});
		if (!reset) unavailable("lifecycle_mismatch");
		await session.deleteInventory(request.tenantId);
		await session.deleteVerifierProgress(request.tenantId);
		await commitFences(authority, prefix, request.tenantId, decision);
		return { status: "inventory_incomplete" };
	}
	if (admission.state !== "building") return unavailable("lifecycle_mismatch");
	await refuseUnplaced(authority, request.tenantId);
	const scope = await controlScope(session, admission, identity, prefix.policy);
	const progress = await session.readInventory(request.tenantId);
	if (progress === "malformed") return unavailable("corrupt");
	if (
		progress === undefined ||
		!progress.complete ||
		!sameControlScope(progress, admission, capture, identity, scope)
	)
		return rollbackWith({ status: "inventory_incomplete" });
	const bootstrapDescriptorDigest = authority.bootstrap.descriptorDigest;
	const receipt = activationReceipt(
		admission,
		identity,
		scope.authority,
		progress,
		lifecycleGeneration,
		bootstrapDescriptorDigest,
	);
	const activated = await session.activateAdmission({
		tenantId: request.tenantId,
		expectedLifecycleGeneration: admission.lifecycleGeneration,
		lifecycleGeneration,
		inheritingTypes: [...scope.inheriting],
		...receipt,
		receiptBootstrapDigest: bootstrapDescriptorDigest,
		identity,
	});
	if (!activated) unavailable("lifecycle_mismatch");
	await commitFences(authority, prefix, request.tenantId, decision);
	const result: HierarchyControlResult = { status: "activated", lifecycleGeneration };
	await writeReceipt(authority, request, {
		operation: "activate",
		resultKind: "activated",
		authorityEpoch: capture.authorityEpoch,
		lifecycleGeneration,
		createdAt: prefix.policy.evaluatedAt,
		result,
	});
	return result;
}

/* ------------------------------------ release / repair ------------------------------------ */

function requireQuarantined(admission: HierarchyAdmissionRow): void {
	if (admission.state !== "quarantined")
		unavailable(admission.state === "building" ? "building" : "lifecycle_mismatch");
}

/**
 * Release / `quarantineRelease` (packet §§3–4). Requires a clean CURRENT verifier; a verify-only
 * batch runs inside the call (committed without J: `verifying`). Active only for resumes=active
 * with the unchanged receipt and current witnesses; otherwise building with receipt/inheriting
 * cleared. Either outcome deletes verifier progress and writes J.
 */
export async function controlRelease(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	request: HierarchyControlActorRequest,
): Promise<HierarchyControlResult> {
	const session = authority.session;
	const prefix = await lifecyclePrefix(authority, capture, request.tenantId, "quarantineRelease");
	const decision = await decideActor(authority, prefix, request, "quarantineRelease");
	requireSafeAdmission(prefix.policy);
	const admission = requireAdmitted(prefix);
	const replay = await replayLookup(session, request, "release", admission);
	if (replay) return rollbackWith(replay);
	requireQuarantined(admission);
	await refuseUnplaced(authority, request.tenantId);
	if (!(await currentCleanVerifier(session, admission))) {
		const batch = await runVerifierBatch(session, {
			admission,
			graph: prefix.policy.hierarchy.graph,
			mode: "verify",
		});
		if (batch.status !== "clean") {
			await commitFences(authority, prefix, request.tenantId, decision);
			return { status: "verifying" };
		}
	}
	const lifecycleGeneration = prefix.barrier.revision;
	const toActive =
		admission.resumes === "active" &&
		admission.receiptDigest !== null &&
		tupleCurrent(admission, capture, prefix.identity);
	if (toActive) {
		const next = nextHierarchyLifecycleState("quarantined", { kind: "release", resumes: "active" });
		if (
			next !== "active" ||
			!(await session.updateAdmissionLifecycle({
				tenantId: request.tenantId,
				expectedLifecycleGeneration: admission.lifecycleGeneration,
				state: "active",
				resumes: null,
				lifecycleGeneration,
				quarantine: null,
			}))
		)
			unavailable("lifecycle_mismatch");
	} else if (
		!(await session.resetAdmission({
			tenantId: request.tenantId,
			expectedLifecycleGeneration: admission.lifecycleGeneration,
			state: "building",
			resumes: null,
			lifecycleGeneration,
		}))
	)
		unavailable("lifecycle_mismatch");
	await session.deleteVerifierProgress(request.tenantId);
	await commitFences(authority, prefix, request.tenantId, decision);
	const result: HierarchyControlResult = {
		status: "released",
		state: toActive ? "active" : "building",
		lifecycleGeneration,
	};
	await writeReceipt(authority, request, {
		operation: "release",
		resultKind: toActive ? "released_active" : "released_building",
		authorityEpoch: capture.authorityEpoch,
		lifecycleGeneration,
		createdAt: prefix.policy.evaluatedAt,
		result,
	});
	return result;
}

/**
 * Height repair / `heightRepair` (packet §§3–4): one bounded repair batch while quarantined; only the
 * cached subtree heights and progress change. Committed without J (`repairing` / `repaired`).
 */
export async function controlHeightRepair(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	request: Omit<HierarchyControlActorRequest, "idempotencyKey">,
): Promise<HierarchyControlResult> {
	const prefix = await lifecyclePrefix(authority, capture, request.tenantId, "heightRepair");
	const decision = await decideActor(
		authority,
		prefix,
		{ ...request, idempotencyKey: "-" },
		"heightRepair",
	);
	const admission = requireAdmitted(prefix);
	requireQuarantined(admission);
	const batch = await runVerifierBatch(authority.session, {
		admission,
		graph: prefix.policy.hierarchy.graph,
		mode: "repair",
	});
	await commitFences(authority, prefix, request.tenantId, decision);
	return { status: batch.status === "clean" ? "repaired" : "repairing" };
}

/* --------------------------------- operator / adapter jobs --------------------------------- */

/**
 * Non-exported operator-only epoch rotation (packet §4): `B X → A X → H X → bootstrap R S → G S →
 * T S → effects`, no J. Inverted epoch rule (equal ⇒ no-op, rolled back). Changes epoch/lifecycle,
 * clears receipt/inheriting, deletes inventory and verifier progress, preserves receipts as
 * epoch-scoped history, and moves to building (quarantined stays quarantined, resumes=building).
 * Never rebinds bootstrap; never reachable from an actor API.
 */
export async function controlRotateAuthorityEpoch(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	provider?: import("./restore-epoch.js").HierarchyEpochProvider,
): Promise<HierarchyControlJobResult> {
	const gate = provider && (await provider());
	if (
		provider &&
		(!gate ||
			!isLeaseGate(gate) ||
			gate.lease.authority.tenant !== tenantId ||
			gate.epoch !== capture.authorityEpoch ||
			!(await gate.admitted()))
	)
		throw new RestoreEpochUnavailableError();
	const session = authority.session;
	const barrier = await session.ensureBarrier(tenantId, "exclusive");
	const read = await session.readAdmission(tenantId, "update");
	if (read === "malformed") return unavailable("corrupt");
	if (read === undefined)
		return unavailable(barrier.enrollmentLifecycle === null ? "not_enrolled" : "corrupt");
	if ((await session.readHierarchyRevision(tenantId, "exclusive")) === undefined)
		unavailable("corrupt");
	const graphTeamType = authority.readGraphTeamType
		? await authority.readGraphTeamType(tenantId)
		: undefined;
	const bootstrap = await readBootstrap(authority, tenantId, read);
	const identity = await authority.readPolicyIdentity(tenantId);
	const policy = await currentControlPolicy(authority, capture, tenantId, identity);
	const point = establishRotationPoint({
		admission: read,
		enrollmentMark: barrier.enrollmentLifecycle,
		authorityEpoch: capture.authorityEpoch,
		configurationGeneration: capture.configurationGeneration,
		bootstrap: authority.bootstrap,
		readIdentity: identity,
		runtimeIdentity: policy.runtimeIdentity,
		graphHeld: graphTeamType !== undefined,
	});
	if (gate && !(await gate.admitted())) throw new RestoreEpochUnavailableError();
	if (point.kind === "noop") return rollbackWith({ status: "noop" });
	const quarantined = read.state === "quarantined";
	const lifecycleGeneration = barrier.revision;
	const next = nextHierarchyLifecycleState(read.state, { kind: "rotateEpoch" });
	if (next === undefined) return unavailable("lifecycle_mismatch");
	if (
		!(await session.resetAdmission({
			tenantId,
			expectedLifecycleGeneration: read.lifecycleGeneration,
			state: quarantined ? "quarantined" : "building",
			resumes: quarantined ? "building" : null,
			lifecycleGeneration,
			authorityEpoch: capture.authorityEpoch,
		}))
	)
		unavailable("lifecycle_mismatch");
	await session.deleteInventory(tenantId);
	await session.deleteVerifierProgress(tenantId);
	await commitFences(
		authority,
		{
			barrier,
			admission: read,
			row: bootstrap.row,
			authority: bootstrap.authority,
			identity,
			policy,
			graphTeamType,
			graphBootstrapDescriptor: undefined,
		},
		tenantId,
		undefined,
	);
	if (gate && !(await gate.admitted())) throw new RestoreEpochUnavailableError();
	return { status: "rotated", lifecycleGeneration };
}

/** The closed, server-derived detector tags an adapter-owned confirmation repeats (packet §3). */
export type HierarchyConfirmationDetector =
	/** The bounded HW-2 walk from `start`. */
	| { readonly kind: "walk"; readonly start: HierarchyRef }
	/** Post-write height recomputation along the path from `start` (no write). */
	| { readonly kind: "heights"; readonly start: HierarchyRef }
	/** Read-side chain/type detector: the walk plus every chain row's enrolled type. */
	| { readonly kind: "chain"; readonly start: HierarchyRef };

/** One structural finding: the corruption reason and the reference it was found at. */
export interface HierarchyStructuralFinding {
	readonly reason: HierarchyCorruption;
	readonly at: HierarchyRef;
}

/**
 * The FIRST structural predicate of a stored chain under the bounded chain/type rules: the precise
 * `walkHierarchy` corruption `(reason, at)`, else the first link whose type is not enrolled
 * `(undeclared_type, at)`, else none. Shared by the first-party read tagger (over the rows that
 * read already fetched) and the read-origin confirmation (over the current transaction).
 */
export async function firstChainPredicate(
	graph: HierarchyReadRuntime["graph"],
	enrolledTypes: readonly string[],
	start: HierarchyRef,
	readRow: (ref: HierarchyRef) => Promise<HierarchyLinkRow | undefined>,
): Promise<HierarchyStructuralFinding | undefined> {
	const walk = await walkHierarchy(graph, start, readRow);
	if (walk.status === "corrupt") return Object.freeze({ reason: walk.reason, at: walk.at });
	for (const row of walk.chain)
		if (!enrolledTypes.includes(row.type))
			return Object.freeze({
				reason: "undeclared_type" as const,
				at: Object.freeze({ type: row.type, id: row.id }),
			});
	return undefined;
}

async function detect(
	session: HierarchyControlSession,
	admission: HierarchyAdmissionRow,
	graph: HierarchyReadRuntime["graph"],
	detector: HierarchyConfirmationDetector,
): Promise<HierarchyStructuralFinding | undefined> {
	const tenantId = admission.tenantId;
	const read = (ref: HierarchyRef) => session.readLink(tenantId, ref);
	switch (detector.kind) {
		case "walk": {
			const walk = await walkHierarchy(graph, detector.start, read);
			return walk.status === "corrupt" ? { at: walk.at, reason: walk.reason } : undefined;
		}
		case "chain":
			return firstChainPredicate(graph, admission.enrolledTypes, detector.start, read);
		case "heights": {
			let current: HierarchyRef | null = detector.start;
			for (let step = 0; current !== null; step += 1) {
				if (step === HIERARCHY_MAX_WALK_ROWS) return { at: current, reason: "chain_too_long" };
				const row = await read(current);
				if (row === undefined) return { at: current, reason: "missing_row" };
				const height = recomputedSubtreeHeight(await session.highestChildHeight(tenantId, current));
				if (row.subtreeHeight < height) return { at: current, reason: "height_below_child" };
				if (row.subtreeHeight !== height) return { at: current, reason: "height_out_of_range" };
				current = row.parent;
			}
			return undefined;
		}
	}
}

export async function controlConfirmCorruption(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	detector: HierarchyConfirmationDetector,
): Promise<HierarchyControlJobResult> {
	return confirmCorruptionWith(authority, capture, tenantId, (session, admission, graph) =>
		detect(session, admission, graph, detector),
	);
}

/**
 * C1 RC1: the PRIVATE read-origin predicate a
 * first-party inherited read recorded. Constructed only by the adapter's module-private read
 * tagger; consumed only by the same-capture confirmation bridge. Never an operator/actor detector.
 *
 * - `read-walk`: the first read saw a qualified physical row whose start link was ABSENT;
 * - `read-chain`: the first read saw a physical row whose stored chain's first structural
 *   predicate (`firstChainPredicate`) was exactly `(reason, at)`.
 */
export type HierarchyReadOriginPredicate =
	| { readonly kind: "read-walk"; readonly start: HierarchyRef }
	| {
			readonly kind: "read-chain";
			readonly start: HierarchyRef;
			readonly reason: HierarchyCorruption;
			readonly at: HierarchyRef;
	  };

/**
 * The read-origin repeat (supplement "Fresh confirmation semantics"), in the fresh control
 * transaction: physical row absent ⇒ none (covers both-absent and link-without-row);
 * `read-walk` ⇒ only a STILL-absent start link; `read-chain` ⇒ a present start link whose current
 * first chain predicate equals the recorded `(reason, at)` exactly. Anything else is not a repeat.
 */
async function detectReadOrigin(
	authority: HierarchyControlAuthority,
	admission: HierarchyAdmissionRow,
	graph: HierarchyReadRuntime["graph"],
	predicate: HierarchyReadOriginPredicate,
): Promise<HierarchyStructuralFinding | undefined> {
	const tenantId = admission.tenantId;
	const session = authority.session;
	if (!(await authority.resourceExists(tenantId, predicate.start))) return undefined;
	const startLink = await session.readLink(tenantId, predicate.start);
	if (predicate.kind === "read-walk")
		return startLink === undefined
			? Object.freeze({ reason: "missing_row" as const, at: predicate.start })
			: undefined;
	// A missing start link is a `walk` condition, never a matching `read-chain`.
	if (startLink === undefined) return undefined;
	const current = await firstChainPredicate(
		graph,
		admission.enrolledTypes,
		predicate.start,
		(ref) => session.readLink(tenantId, ref),
	);
	return current !== undefined &&
		current.reason === predicate.reason &&
		sameRef(current.at, predicate.at)
		? current
		: undefined;
}

/** Read-origin confirmation (RC1): the same control transaction shape as `controlConfirmCorruption`. */
export async function controlConfirmReadCorruption(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	predicate: HierarchyReadOriginPredicate,
): Promise<HierarchyControlJobResult> {
	return confirmCorruptionWith(authority, capture, tenantId, (_session, admission, graph) =>
		detectReadOrigin(authority, admission, graph, predicate),
	);
}

const sameRef = (a: HierarchyRef, b: HierarchyRef) => a.type === b.type && a.id === b.id;

/**
 * Adapter-owned repeat-detector confirmation (packet §3): a caller-owned/dirty/read-only detection
 * only rolled back and answered unavailable; this SEPARATE B X/A X/H X transaction repeats the same
 * closed server-derived detector. Only repeated corruption quarantines; any control-point,
 * bootstrap, provider or policy error throws (no quarantine claim; a later operation re-detects).
 */
async function confirmCorruptionWith(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	find: (
		session: HierarchyControlSession,
		admission: HierarchyAdmissionRow,
		graph: HierarchyReadRuntime["graph"],
	) => Promise<HierarchyStructuralFinding | undefined>,
): Promise<HierarchyControlJobResult> {
	const session = authority.session;
	const barrier = await session.ensureBarrier(tenantId, "exclusive");
	const read = await session.readAdmission(tenantId, "update");
	if (read === "malformed") return unavailable("corrupt");
	if (read === undefined)
		return unavailable(barrier.enrollmentLifecycle === null ? "not_enrolled" : "corrupt");
	if ((await session.readHierarchyRevision(tenantId, "exclusive")) === undefined)
		unavailable("corrupt");
	const graphTeamType = authority.readGraphTeamType
		? await authority.readGraphTeamType(tenantId)
		: undefined;
	const identity = await authority.readPolicyIdentity(tenantId);
	const policy = await currentControlPolicy(authority, capture, tenantId, identity);
	establishControlPoint({
		admission: read,
		enrollmentMark: barrier.enrollmentLifecycle,
		operation: "confirmation",
		authorityEpoch: capture.authorityEpoch,
		configurationGeneration: capture.configurationGeneration,
		bootstrap: authority.bootstrap,
		readIdentity: identity,
		runtimeIdentity: policy.runtimeIdentity,
		graphHeld: graphTeamType !== undefined,
	});
	if (read.state === "quarantined") return rollbackWith({ status: "already_quarantined" });
	const finding = await find(session, read, policy.hierarchy.graph);
	if (finding === undefined) return rollbackWith({ status: "not_corrupt" });
	const lifecycleGeneration = barrier.revision;
	const next = nextHierarchyLifecycleState(read.state, { kind: "quarantine" });
	if (next !== "quarantined") return unavailable("lifecycle_mismatch");
	await session.advanceHierarchyRevision(tenantId);
	if (
		!(await session.updateAdmissionLifecycle({
			tenantId,
			expectedLifecycleGeneration: read.lifecycleGeneration,
			state: "quarantined",
			resumes: read.state === "active" ? "active" : "building",
			lifecycleGeneration,
			quarantine: { ref: finding.at, reason: finding.reason },
		}))
	)
		unavailable("lifecycle_mismatch");
	await session.deleteVerifierProgress(tenantId);
	if (!sameTenantPolicyIdentity(await authority.readPolicyIdentity(tenantId), identity))
		unavailable("policy_incompatible");
	return { status: "quarantined", lifecycleGeneration };
}

export type ReadmissionPreviewInput =
	import("./transaction-runtime-registry.js").ReadmissionCandidate & {
		readonly cursor?: string;
		readonly limit?: number;
	};
interface BlockingGrant {
	readonly scope: ResourceRef;
	readonly subject: ResourceRef;
	readonly role: string;
	readonly expired: boolean;
}
export type ReadmissionPreviewResult =
	| { readonly status: "not_enrolled" | "denied" }
	| {
			readonly status: "progress" | "blocked" | "baseline_missing" | "readmit_eligible";
			readonly blocking: readonly BlockingGrant[];
			readonly nextCursor?: string;
	  };

interface ReadmissionPosition {
	relation: number;
	after: import("./hierarchy-activation.js").MembershipKey | null;
	blocked: boolean;
	at: string;
}

function decodeReadmissionPosition(payload: string, relations: number): ReadmissionPosition {
	try {
		const value = ownDataRecord(JSON.parse(payload));
		const after = value?.after === null ? null : ownDataRecord(value?.after);
		if (
			value &&
			Object.keys(value).length === 4 &&
			typeof value.relation === "number" &&
			Number.isSafeInteger(value.relation) &&
			value.relation >= 0 &&
			value.relation < relations &&
			typeof value.blocked === "boolean" &&
			typeof value.at === "string" &&
			Date.parse(value.at) >= 0 &&
			new Date(value.at).toISOString() === value.at &&
			(after === null ||
				(after &&
					Object.keys(after).length === 3 &&
					validOpaqueId(after.resourceId) &&
					validOpaqueId(after.subjectType) &&
					validOpaqueId(after.subjectId)))
		)
			return {
				relation: value.relation,
				at: value.at,
				blocked: value.blocked,
				after:
					after === null
						? null
						: {
								resourceId: after.resourceId as string,
								subjectType: after.subjectType as string,
								subjectId: after.subjectId as string,
							},
			};
	} catch {
		/* Invalid serialized position. */
	}
	throw new InvalidCursorError();
}

export async function previewPublishReadmission(
	authority: HierarchyControlAuthority,
	capture: HierarchyControlCapture,
	tenantId: string,
	actor: ResourceRef,
	input: ReadmissionPreviewInput,
): Promise<ReadmissionPreviewResult> {
	const limit = input.limit ?? 100;
	if (!Number.isInteger(limit) || limit < 1 || limit > CONTROL_INVENTORY_MAX_BATCH)
		throw new RangeError("Invalid readmission scan limit");
	const prefix = await lifecyclePrefix(authority, capture, tenantId, "structure");
	const decision = await decideActor(authority, prefix, { tenantId, actor }, "activation");
	const admission = requireAdmitted(prefix);
	const build = prefix.policy.build;
	let candidate;
	try {
		candidate = build.previewCandidate?.(input);
	} catch {
		return unavailable("policy_incompatible");
	}
	const cursors = build.readmissionCursors;
	if (!candidate || !cursors) return unavailable("policy_incompatible");
	if (
		!inheritedInvitationsSafe(
			candidate.runtime.access.policy,
			candidate.runtime.access.resources,
			"tenant",
		)
	)
		return unavailable("policy_incompatible");
	const hierarchy = hierarchyReadRuntime(candidate.runtime.access);
	if (!hierarchy) return unavailable("policy_incompatible");
	const relations = await registeredRelations(authority.session);
	// Command enrollment supplies the persisted scope. Candidate resource definitions can
	// opt additional types into inheritance. Losing an admitted explicit opt-in needs review.
	const candidateTypes = new Set(hierarchy.inheritance.types);
	const baseline = prefix.policy.hierarchy.inheritance.types.length
		? admission.inheritingTypes
		: admission.enrolledTypes;
	const inheriting = [...new Set([...baseline, ...candidateTypes])];
	if (
		admission.inheritingTypes.some(
			(type) =>
				!inheriting.includes(type) ||
				(prefix.policy.hierarchy.inheritance.types.includes(type) && !candidateTypes.has(type)),
		)
	)
		return unavailable("policy_incompatible");
	const relevantTypes = new Set([...relations.map((r) => r.resourceType), ...inheriting]);
	if (!sameGraphOver(relevantTypes, hierarchy.graph, prefix.policy.hierarchy.graph))
		return unavailable("policy_incompatible");
	for (const type of relevantTypes)
		if (!hierarchy.graph.declared(type) || !hierarchy.configurations(type))
			return unavailable("policy_incompatible");
	const candidatePolicy = candidate.runtime.access.policy;
	const scope = await authorityInventoryScope(
		authority.session,
		{
			policy: candidatePolicy,
			customRoleViews: candidate.customRoleViews,
			configurations: hierarchy.configurations,
			relations,
			inheritingTypes: inheriting,
		},
		admission,
		prefix.identity,
	);
	const binding = sha256({
		tenantId,
		actor,
		scope: scope.scopeDigest,
		candidateConfig: omitUndefinedOptions(input.candidateConfig ?? null),
		candidateCustomRoles: omitUndefinedOptions(input.candidateCustomRoles ?? null),
	});
	const position: ReadmissionPosition =
		input.cursor === undefined
			? { relation: 0, after: null, blocked: false, at: prefix.policy.evaluatedAt }
			: decodeReadmissionPosition(cursors.unseal(input.cursor, binding), relations.length);
	const blocking: BlockingGrant[] = [];
	const types = new Set(inheriting);
	let remaining = limit;
	while (remaining > 0 && position.relation < relations.length) {
		const relation = relations[position.relation];
		if (!relation) return unavailable("corrupt");
		const rows = await authority.session.scanMembershipRows(
			relation,
			tenantId,
			position.after,
			remaining,
		);
		if (rows.length > remaining) return unavailable("budget_exhausted");
		for (const row of rows) {
			const classification = classifyInventoryRow({
				policy: candidatePolicy,
				graph: hierarchy.graph,
				inheritingTypes: types,
				configuration: hierarchy.configurations(relation.resourceType),
				scopeType: relation.resourceType,
				role: row.role,
			});
			if (classification === "unavailable") return unavailable("policy_incompatible");
			if (classification === "blocking" && !scope.matchesPrior) {
				position.blocked = true;
				blocking.push({
					scope: { type: relation.resourceType, id: row.resourceId },
					subject: { type: row.subjectType, id: row.subjectId },
					role: row.role,
					expired:
						row.expiresAt !== undefined && row.expiresAt.getTime() <= Date.parse(position.at),
				});
			}
			position.after = {
				resourceId: row.resourceId,
				subjectType: row.subjectType,
				subjectId: row.subjectId,
			};
		}
		if (rows.length < remaining) {
			position.relation++;
			position.after = null;
		}
		remaining -= rows.length;
	}
	await commitFences(authority, prefix, tenantId, decision);
	if (position.relation < relations.length)
		return rollbackWith({
			status: "progress",
			blocking,
			nextCursor: cursors.seal(JSON.stringify(position), binding),
		});
	return rollbackWith({
		status: position.blocked
			? "blocked"
			: scope.verifiedPrior
				? "readmit_eligible"
				: "baseline_missing",
		blocking,
	});
}
