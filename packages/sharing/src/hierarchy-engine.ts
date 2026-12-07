import type { ActivationSession } from "./hierarchy-activation.js";
import {
	type PolicyIssuerBinding,
	type QualifiedPolicyIdentityProvider,
	type QualifiedTenantPolicyIdentity,
	requireTenantPolicyIdentity,
} from "./hierarchy-policy-identity.js";
/**
 * Backend-neutral orchestration of the R6 writer barrier (B), tenant admission (A) and hierarchy
 * relation (H). The SQL adapters supply a `HierarchyStoreSession` bound to ONE checked transaction
 * (PostgreSQL SERIALIZABLE, SQLite BEGIN IMMEDIATE); this module performs no I/O of its own and holds
 * no second evaluator.
 *
 * Lock order (R6 §2): B → A → H → … Every function here acquires a prefix of that order and never
 * an earlier rank after a later one.
 *
 * Not public: nothing here exposes inheritance or a public hierarchy mutation. Enrollment creates A
 * in `building` and binds the qualified policy issuer; the IN-7 activation lives in
 * `hierarchy-activation.ts`. No public inherited read consumes an active admission yet.
 */
import {
	HIERARCHY_MAX_WALK_ROWS,
	type HierarchyCommandRefusal,
	type HierarchyCorruption,
	type HierarchyLifecycleState,
	type HierarchyLinkRow,
	type HierarchyPlan,
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	type HierarchyWalk,
	InheritedScopeUnsupportedError,
	hierarchyRootAllowed,
	nextHierarchyLifecycleState,
	planHierarchyCreate,
	planHierarchyDelete,
	planHierarchyMove,
	recomputedSubtreeHeight,
	SUPPORTED_HIERARCHY_PROTOCOL,
	sameHierarchyRef,
	walkHierarchy,
} from "./hierarchy-structure.js";

/** Current protocol number every registered new writer checks (additive; never proof old code is fenced). */
export const HIERARCHY_PROTOCOL = SUPPORTED_HIERARCHY_PROTOCOL;

export interface WriterBarrierRow {
	readonly revision: string;
	/** Sticky: set by enrollment. A non-null value with no A row is corruption, never flat. */
	readonly enrollmentLifecycle: string | null;
}

export interface HierarchyBootstrapAuthority {
	readonly type: string;
	readonly id: string;
	readonly incarnation: string;
}

/** Persisted tenant admission metadata (A). */
export interface HierarchyAdmissionRow {
	readonly tenantId: string;
	readonly state: HierarchyLifecycleState;
	/** State to resume on a clean release; present only while quarantined. */
	readonly resumes: "building" | "active" | null;
	readonly lifecycleGeneration: string;
	readonly authorityEpoch: string;
	readonly protocolFloor: number;
	/**
	 * Private admission floor for enrolled batch receipt metadata. `2` keeps the legacy
	 * multi-target metadata version; `3` records per-target metadata version 3. Not the hierarchy
	 * protocol floor.
	 */
	readonly protectedBatchReceiptFloor: 2 | 3;
	readonly configurationGeneration: string;
	readonly policyGeneration: string;
	readonly tenantRolesRevision: string;
	/** Canonical sorted list of enrolled resource types. */
	readonly enrolledTypes: readonly string[];
	/** Persisted IN-1 applicability: empty until an IN-7 activation admits inheriting types. */
	readonly inheritingTypes: readonly string[];
	readonly bootstrap: HierarchyBootstrapAuthority;
	/**
	 * Supplement §1: the first-party bootstrap integrity provider's canonical descriptor digest,
	 * written once by enrollment from the owning store's provider. `null` (older rows, engine test
	 * doubles) is never servable: every inherited reader/writer/command refuses `profile_mismatch`.
	 */
	readonly bootstrapDescriptorDigest: string | null;
	/** The descriptor digest the activation receipt bound (`null` until activation). */
	readonly receiptBootstrapDigest: string | null;
	/**
	 * CURRENT nonrepeating membership revision (IN-7): advanced once per applied enrolled authority
	 * effect. The receipt's value is a historical admission witness inside `receiptDigest`, never
	 * compared with this one for validity.
	 */
	readonly membershipRevision: string;
	readonly lastAdmittedLifecycleGeneration?: string | null;
	readonly lastAdmittedReceiptDigest?: string | null;
	readonly receiptDigest: string | null;
	readonly quarantine: {
		readonly ref: HierarchyRef;
		readonly reason: HierarchyCorruption;
	} | null;
	/**
	 * Immutable issuer binding (v3 §4), persisted by enrollment from the qualified store it validated.
	 * A committed admission row without it is malformed (the SQL decoders refuse it as corrupt).
	 */
	readonly policyIssuer: PolicyIssuerBinding;
	/** Mutable version fields of the store snapshot the admission was last bound to. */
	readonly activeDigest: string;
	readonly catalogGeneration: string;
}

/** The admission fields enrollment inserts before it binds the qualified policy issuer. */
export type HierarchyAdmissionInsert = Omit<
	HierarchyAdmissionRow,
	| "policyIssuer"
	| "activeDigest"
	| "catalogGeneration"
	| "receiptBootstrapDigest"
	| "protectedBatchReceiptFloor"
>;

/** I/O of one checked transaction. Implementations never open another transaction. */
export interface HierarchyStoreSession {
	ensureBarrier(tenantId: string, mode: "shared" | "exclusive"): Promise<WriterBarrierRow>;
	markBarrierEnrolled(tenantId: string, lifecycleGeneration: string): Promise<void>;
	readAdmission(
		tenantId: string,
		lock: "none" | "share" | "update",
	): Promise<HierarchyAdmissionRow | undefined | "malformed">;
	insertAdmission(row: HierarchyAdmissionInsert): Promise<void>;
	/**
	 * Enrollment only, on the A row it just inserted (already held X): persist the immutable issuer
	 * and the validated store snapshot. False when the row is missing or already bound.
	 */
	bindAdmissionPolicy(tenantId: string, identity: QualifiedTenantPolicyIdentity): Promise<boolean>;
	updateAdmissionLifecycle(input: {
		readonly tenantId: string;
		readonly expectedLifecycleGeneration: string;
		readonly state: HierarchyLifecycleState;
		readonly resumes: "building" | "active" | null;
		readonly lifecycleGeneration: string;
		readonly quarantine: HierarchyAdmissionRow["quarantine"];
	}): Promise<boolean>;
	/** H X: create the tenant hierarchy row if missing, then advance its revision. */
	advanceHierarchyRevision(tenantId: string): Promise<string>;
	/**
	 * C0-3: H X WITHOUT advancing the revision (ensure the row, then lock it), so a pre-walk
	 * current-policy proof runs after B/A/H and before any H write or walk. Optional for unit
	 * doubles; both first-party sessions implement it.
	 */
	lockHierarchyRow?(tenantId: string): Promise<void>;
	readLink(
		tenantId: string,
		ref: HierarchyRef,
		lock?: "update",
	): Promise<HierarchyLinkRow | undefined>;
	highestChildHeight(tenantId: string, parent: HierarchyRef): Promise<number | undefined>;
	insertLink(
		tenantId: string,
		row: {
			readonly ref: HierarchyRef;
			readonly parent: HierarchyRef | null;
			readonly linkRevision: string;
		},
	): Promise<void>;
	setLinkParent(
		tenantId: string,
		ref: HierarchyRef,
		parent: HierarchyRef | null,
		linkRevision: string,
	): Promise<void>;
	setLinkHeight(tenantId: string, ref: HierarchyRef, height: number): Promise<void>;
	deleteLink(tenantId: string, ref: HierarchyRef): Promise<void>;
}

/** C1 control receipt J: the closed operation set. */
export type ControlReceiptOperation = "enroll" | "activate" | "release" | "adopt";
/** C1 control receipt J: the closed result kinds. */
export type ControlReceiptResultKind =
	| "adopted"
	| "enrolled"
	| "activated"
	| "released_active"
	| "released_building";

/** One immutable J row (decoded; a malformed stored row is `"malformed"`, never partially read). */
export interface ControlReceiptRow {
	readonly tenantId: string;
	readonly idempotencyKey: string;
	readonly operation: ControlReceiptOperation;
	/** `sha256:<64 hex>` digests. */
	readonly actorDigest: string;
	readonly requestDigest: string;
	readonly authorityEpoch: string;
	readonly lifecycleGeneration: string;
	readonly resultKind: ControlReceiptResultKind;
	readonly resultDigest: string;
	/** Canonical UTC instant of the control transaction clock. */
	readonly createdAt: string;
}

/** Server-owned resumable 17-pass verifier/repair state of one tenant (no receipt payload). */
export interface VerifierProgressRow {
	readonly tenantId: string;
	readonly authorityEpoch: string;
	readonly lifecycleGeneration: string;
	/** 1..17. */
	readonly pass: number;
	/** The last scanned link primary key of this pass; `null` at the start of a pass. */
	readonly cursor: HierarchyRef | null;
	readonly changedInPass: boolean;
	/** The H revision this progress row's batch advanced to (CAS witness). */
	readonly hRevision: string;
	readonly clean: boolean;
}

/**
 * C1 control session: the already transaction-bound store session plus
 * the control-only storage operations. I/O ONLY: no actor input, Core decision, transition choice,
 * identity callback, graph, clock or transaction start. The PG/SQLite adapters construct it from the
 * same checked transaction the command backend's session uses.
 */
export interface HierarchyControlSession
	extends
		HierarchyStoreSession,
		Omit<ActivationSession, keyof HierarchyStoreSession | "unplacedResource"> {
	deleteInventory(tenantId: string): Promise<void>;
	/**
	 * Lifecycle reset at the exact expected lifecycle generation (readmit, release-to-building,
	 * epoch rotation): sets state/resumes/lifecycle (and the epoch when given), clears the receipt
	 * digest, the receipt-bound bootstrap digest and the inheriting types, and (readmit) rebinds the
	 * mutable policy/configuration tuple of the SAME immutable issuer. `building` clears the
	 * quarantine; `quarantined` keeps it. False when the row/generation/issuer does not match.
	 */
	resetAdmission(input: {
		readonly tenantId: string;
		readonly expectedLifecycleGeneration: string;
		readonly state: "building" | "quarantined";
		readonly resumes: "building" | null;
		readonly lifecycleGeneration: string;
		readonly authorityEpoch?: string;
		readonly tuple?: {
			readonly configurationGeneration: string;
			readonly identity: QualifiedTenantPolicyIdentity;
		};
	}): Promise<boolean>;
	/** Non-locking exact-key J lookup (the caller already holds A X). */
	readControlReceipt(
		tenantId: string,
		idempotencyKey: string,
	): Promise<ControlReceiptRow | undefined | "malformed">;
	/** Immutable insert; a duplicate key is a storage error (the caller looked it up under A X). */
	insertControlReceipt(row: ControlReceiptRow): Promise<void>;
	/** Explicit cleanup primitive (codec repair; any reset path the ruling assigns it to). */
	deleteControlReceipts(tenantId: string): Promise<void>;
	readVerifierProgress(tenantId: string): Promise<VerifierProgressRow | undefined | "malformed">;
	/**
	 * Compare-and-set: with `expectedHRevision === null` inserts only when no row exists; otherwise
	 * updates only the row whose stored H revision, epoch and lifecycle equal the expectation.
	 */
	writeVerifierProgress(
		row: VerifierProgressRow,
		expected: {
			readonly hRevision: string;
			readonly authorityEpoch: string;
			readonly lifecycleGeneration: string;
		} | null,
	): Promise<boolean>;
	deleteVerifierProgress(tenantId: string): Promise<void>;
	/**
	 * H at `share` (FOR SHARE) or `exclusive` (FOR UPDATE) WITHOUT creating or advancing it: the
	 * tenant hierarchy revision, `undefined` when the row is missing (A-referential: never inserted
	 * here).
	 */
	readHierarchyRevision(tenantId: string, mode: "share" | "exclusive"): Promise<string | undefined>;
	/**
	 * Server-derived bounded link scan in primary-key order `(resource_type, resource_id)` strictly
	 * after `after`; rows are decoded loosely (the verifier's pass-1 check proves canonical form).
	 */
	scanLinks(
		tenantId: string,
		after: HierarchyRef | null,
		limit: number,
	): Promise<readonly HierarchyLinkRow[]>;
}

const COUNTER = /^(0|[1-9][0-9]*)$/;

function canonicalTenants(tenantIds: readonly string[]): readonly string[] {
	// Code-unit order: the same canonical order on every backend and in every process.
	return [...new Set(tenantIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function requireAdmissionRow(
	value: HierarchyAdmissionRow | undefined | "malformed",
): HierarchyAdmissionRow | undefined {
	if (value === "malformed") throw new HierarchyUnavailableError("corrupt");
	return value;
}

/**
 * Flat tenant, new binary (R6 §2 row 1): ensureB S, then the A-absent probe, for every tenant the
 * command touches, B rows first in canonical tenant order. Any enrolled tenant (A present, or a
 * sticky barrier mark without A) refuses: there is no flat fallback once enrollment started.
 */
export async function assertFlatTenants(
	session: HierarchyStoreSession,
	tenantIds: readonly string[],
): Promise<void> {
	const tenants = canonicalTenants(tenantIds);
	const barriers: WriterBarrierRow[] = [];
	for (const tenantId of tenants) barriers.push(await session.ensureBarrier(tenantId, "shared"));
	for (const [index, tenantId] of tenants.entries()) {
		const admission = requireAdmissionRow(await session.readAdmission(tenantId, "none"));
		if (admission !== undefined) throw new HierarchyUnavailableError("enrolled");
		// A deleted A row cannot restore the flat profile: the barrier remembers enrollment.
		if (barriers[index]?.enrollmentLifecycle !== null)
			throw new HierarchyUnavailableError("corrupt");
	}
}

/** R6 §2 lock order. Every command uses a subsequence and never takes an earlier rank after a later one. */
export const HIERARCHY_LOCK_ORDER = Object.freeze([
	"T0",
	"B",
	"A",
	"H",
	"Gg",
	"R",
	"G",
	"T",
	"E",
	"I",
	"P",
	"effects",
	"J",
] as const);

/*
 * Group graph (rank Gg) — PROTOCOL-1 HOLD (consolidated command pins §6). B+C installs NO
 * qualified Gg relation, so no B+C path acquires a Gg lock, fabricates `graph="absent"` or evaluates
 * a graph fact; graph-derived identity evidence is refused. D must raise the admission
 * `protocolFloor` to 2 under B X BEFORE creating Gg; every protocol-1 writer/read then refuses
 * (`protocol_floor`). Only D's qualified, B-fenced Gg lookup may later yield `graph="absent"`.
 */

/**
 * R6 matrix "protected content with no authority/structure effect": B S then A S. An unenrolled
 * tenant keeps its flat outcome. In an enrolled tenant, tenant-level unavailability (any state but
 * `active`) comes first; then an inheriting type refuses `INHERITED_SCOPE_UNSUPPORTED` before
 * effect. This helper is that prefix. The protected write adapter does not call it: an inheriting
 * enrolled type is classified and authorized through the locked inherited read. A non-inheriting
 * enrolled type stays unavailable (`enrolled`) on this helper until that adapter reads its chain
 * from the registered hierarchy; it never uses a caller-attested chain.
 */
export async function assertProtectedContentWritable(
	session: HierarchyStoreSession,
	tenantId: string,
	resourceType: string,
): Promise<void> {
	const barrier = await session.ensureBarrier(tenantId, "shared");
	const admission = requireAdmissionRow(await session.readAdmission(tenantId, "share"));
	if (admission === undefined) {
		if (barrier.enrollmentLifecycle !== null) throw new HierarchyUnavailableError("corrupt");
		return;
	}
	if (admission.state !== "active")
		throw new HierarchyUnavailableError(
			admission.state === "quarantined" ? "quarantined" : "building",
		);
	if (admission.inheritingTypes.includes(resourceType))
		throw new InheritedScopeUnsupportedError(resourceType);
	throw new HierarchyUnavailableError("enrolled");
}

export interface HierarchyAdmissionExpectation {
	readonly authorityEpoch: string;
	readonly protocol?: number;
	readonly states: readonly HierarchyLifecycleState[];
	/** When present, the persisted lifecycle generation must equal it (fences authorize→commit). */
	readonly lifecycleGeneration?: string;
	/**
	 * Lock B and A and check epoch, state and lifecycle, but leave the protocol floor to the
	 * caller. Protected writes set this so floor 2 is decided only after Gg S, by the admission
	 * gate that has that locked row. Protocol-1 callers leave it unset.
	 */
	readonly deferProtocol?: boolean;
}

/** Enrolled writer prefix: B S then A (S or X), checked against epoch, protocol floor, state and lifecycle. */
export async function requireAdmission(
	session: HierarchyStoreSession,
	tenantId: string,
	mode: "share" | "update",
	expectation: HierarchyAdmissionExpectation,
): Promise<HierarchyAdmissionRow> {
	const barrier = await session.ensureBarrier(tenantId, "shared");
	const admission = requireAdmissionRow(await session.readAdmission(tenantId, mode));
	if (admission === undefined) {
		throw new HierarchyUnavailableError(
			barrier.enrollmentLifecycle === null ? "not_enrolled" : "corrupt",
		);
	}
	checkAdmission(admission, expectation);
	return admission;
}

function checkAdmission(
	admission: HierarchyAdmissionRow,
	expectation: HierarchyAdmissionExpectation,
): void {
	if (admission.authorityEpoch !== expectation.authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	// A protected writer defers this until Gg S is held. Every other caller still refuses a floor
	// above the protocol it actually supports.
	if (
		expectation.deferProtocol !== true &&
		(expectation.protocol ?? HIERARCHY_PROTOCOL) < admission.protocolFloor
	)
		throw new HierarchyUnavailableError("protocol_floor");
	if (
		expectation.lifecycleGeneration !== undefined &&
		admission.lifecycleGeneration !== expectation.lifecycleGeneration
	)
		throw new HierarchyUnavailableError("lifecycle_mismatch");
	if (!expectation.states.includes(admission.state)) {
		throw new HierarchyUnavailableError(
			admission.state === "quarantined"
				? "quarantined"
				: admission.state === "building"
					? "building"
					: "lifecycle_mismatch",
		);
	}
}

/**
 * The final enrolled-batch admission fence. The floor, epoch, profile, and bootstrap authority
 * must still equal the bundle captured before the first target effect.
 */
export function assertSameProtectedAdmissionBundle(
	captured: HierarchyAdmissionRow,
	current: HierarchyAdmissionRow,
): void {
	if (current.protectedBatchReceiptFloor !== captured.protectedBatchReceiptFloor)
		throw new HierarchyUnavailableError("protocol_floor");
	if (current.authorityEpoch !== captured.authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	if (
		current.policyIssuer.policyStoreId !== captured.policyIssuer.policyStoreId ||
		current.policyIssuer.controlProfileId !== captured.policyIssuer.controlProfileId ||
		current.configurationGeneration !== captured.configurationGeneration ||
		current.policyGeneration !== captured.policyGeneration ||
		current.tenantRolesRevision !== captured.tenantRolesRevision ||
		current.activeDigest !== captured.activeDigest ||
		current.catalogGeneration !== captured.catalogGeneration
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (
		current.bootstrap.type !== captured.bootstrap.type ||
		current.bootstrap.id !== captured.bootstrap.id ||
		current.bootstrap.incarnation !== captured.bootstrap.incarnation ||
		current.bootstrapDescriptorDigest !== captured.bootstrapDescriptorDigest
	)
		throw new HierarchyUnavailableError("profile_mismatch");
}

export interface HierarchyEnrollmentInput {
	readonly tenantId: string;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly policyGeneration: string;
	readonly tenantRolesRevision: string;
	readonly enrolledTypes: readonly string[];
	readonly bootstrap: HierarchyBootstrapAuthority;
}

export type HierarchyEnrollmentResult =
	| { readonly status: "enrolled"; readonly lifecycleGeneration: string }
	| { readonly status: "already_enrolled"; readonly state: HierarchyLifecycleState };

/**
 * Validates the static enrollment configuration against the policy type graph (R6 §3): every
 * enrolled type is declared; the bootstrap authority type is declared, has no parent, is not
 * recursive, is not enrolled and is not an ancestor type of any enrolled type.
 */
export function validateHierarchyEnrollment(
	graph: HierarchyTypeGraph,
	input: HierarchyEnrollmentInput,
): readonly string[] {
	const types = [...new Set(input.enrolledTypes)].sort();
	if (types.length === 0 || types.length !== input.enrolledTypes.length)
		throw new TypeError("Enrolled hierarchy types must be a non-empty list of distinct types");
	for (const type of types) {
		if (!graph.declared(type)) throw new TypeError("Enrolled hierarchy type is not declared");
	}
	const bootstrap = input.bootstrap;
	if (
		!graph.declared(bootstrap.type) ||
		!hierarchyRootAllowed(graph, bootstrap.type) ||
		graph.recursive(bootstrap.type) ||
		types.includes(bootstrap.type)
	)
		throw new TypeError("Invalid hierarchy bootstrap authority type");
	for (const type of types) {
		const seen = new Set<string>();
		for (
			let current = graph.parentOf(type);
			current !== undefined;
			current = graph.parentOf(current)
		) {
			if (seen.has(current)) break;
			seen.add(current);
			if (current === bootstrap.type)
				throw new TypeError(
					"Hierarchy bootstrap authority type is an ancestor of an enrolled type",
				);
		}
	}
	for (const value of [
		input.authorityEpoch,
		input.configurationGeneration,
		bootstrap.id,
		bootstrap.incarnation,
	]) {
		if (typeof value !== "string" || value.length === 0 || value.length > 128)
			throw new TypeError("Invalid hierarchy enrollment identifier");
	}
	if (!COUNTER.test(input.policyGeneration) || !COUNTER.test(input.tenantRolesRevision))
		throw new TypeError("Invalid hierarchy enrollment policy pair");
	return Object.freeze(types);
}

/** The qualified policy store enrollment validates at its G S / T S slot (v3 §5 row 3). */
export interface HierarchyEnrollmentPolicy {
	/** The control profile this session's qualified names were derived from. */
	readonly controlProfileId: string;
	readonly provider: QualifiedPolicyIdentityProvider;
	/**
	 * Supplement §1: supplied ONLY by an owning store from its bound first-party bootstrap integrity
	 * provider. At the R slot (after B/A/H, before G/T) `lockAndProve` runs the provider's catalog
	 * proof and locks/validates the named bootstrap row; the digest is then persisted on A. Absent ⇒
	 * persisted `null`, which no inherited reader/writer/command ever serves.
	 */
	readonly bootstrap?: {
		readonly descriptorDigest: string;
		readonly resourceType: string;
		lockAndProve(authority: HierarchyBootstrapAuthority): Promise<void>;
	};
	/**
	 * Codec v3 (PostgreSQL profiles): the tenant-key codec header CAS of a first enrollment, run at
	 * its fixed rank after H X and before R (`T0 → B → A → H → header CAS → R → G → T`). A refusal
	 * throws, rolling A/H/B back with the transaction. Absent for backends without a codec (SQLite).
	 */
	readonly bindTenantCodec?: (tenantId: string) => Promise<void>;
}

/** Canonical descriptor digest form: `sha256:` + 64 lowercase hex. */
export function validBootstrapDescriptorDigest(value: unknown): value is string {
	return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

/**
 * First enrollment (R6 §1, §2 enrollment row): B X (real revision UPDATE, which conflicts with every
 * writer holding B S), then A created in `building`, then H created, then — at the G S / T S slot —
 * the qualified policy provider validates header, full catalog and this profile's exact descriptor
 * entries and reads the pair; the expected pair must equal it and the immutable issuer binding is
 * persisted on A before commit. Any refusal throws, so the caller's transaction rolls back A, H and
 * the barrier mark together. Never re-creates A. The lifecycle generation is the barrier revision
 * just written, so it never repeats within an epoch.
 */
export async function enrollHierarchyTenant(
	session: HierarchyStoreSession,
	graph: HierarchyTypeGraph,
	input: HierarchyEnrollmentInput,
	policy: HierarchyEnrollmentPolicy,
): Promise<HierarchyEnrollmentResult> {
	const enrolledTypes = validateHierarchyEnrollment(graph, input);
	if (
		policy.bootstrap !== undefined &&
		(!validBootstrapDescriptorDigest(policy.bootstrap.descriptorDigest) ||
			policy.bootstrap.resourceType !== input.bootstrap.type)
	)
		throw new TypeError("Bootstrap provider does not match the enrollment bootstrap authority");
	const barrier = await session.ensureBarrier(input.tenantId, "exclusive");
	const existing = requireAdmissionRow(await session.readAdmission(input.tenantId, "update"));
	if (existing !== undefined) return { status: "already_enrolled", state: existing.state };
	if (barrier.enrollmentLifecycle !== null) throw new HierarchyUnavailableError("corrupt");
	const next = nextHierarchyLifecycleState(undefined, { kind: "enroll" });
	if (next === undefined) throw new HierarchyUnavailableError("lifecycle_mismatch");
	await session.insertAdmission({
		tenantId: input.tenantId,
		state: next,
		resumes: null,
		lifecycleGeneration: barrier.revision,
		authorityEpoch: input.authorityEpoch,
		protocolFloor: HIERARCHY_PROTOCOL,
		configurationGeneration: input.configurationGeneration,
		policyGeneration: input.policyGeneration,
		tenantRolesRevision: input.tenantRolesRevision,
		enrolledTypes,
		inheritingTypes: [],
		bootstrap: input.bootstrap,
		bootstrapDescriptorDigest: policy.bootstrap?.descriptorDigest ?? null,
		membershipRevision: "0",
		receiptDigest: null,
		quarantine: null,
	});
	await session.markBarrierEnrolled(input.tenantId, barrier.revision);
	await session.advanceHierarchyRevision(input.tenantId);
	// Header CAS (codec v3): after H, before R.
	await policy.bindTenantCodec?.(input.tenantId);
	// R: the bootstrap row through the bound provider (catalog proof + row lock + incarnation).
	await policy.bootstrap?.lockAndProve(input.bootstrap);
	// G S, T S (after B/A/H): the provider's catalog and descriptor validation decides before commit.
	const identity = requireTenantPolicyIdentity(
		await policy.provider.readTenantIdentity({
			tenantId: input.tenantId,
			controlProfileId: policy.controlProfileId,
		}),
		policy.controlProfileId,
	);
	if (
		identity.activeGeneration !== input.policyGeneration ||
		identity.tenantRolesRevision !== input.tenantRolesRevision
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (!(await session.bindAdmissionPolicy(input.tenantId, identity)))
		throw new HierarchyUnavailableError("corrupt");
	return { status: "enrolled", lifecycleGeneration: barrier.revision };
}

export type HierarchyStructureCommand =
	| { readonly kind: "create"; readonly target: HierarchyRef; readonly parent: HierarchyRef | null }
	| { readonly kind: "move"; readonly target: HierarchyRef; readonly parent: HierarchyRef | null }
	| { readonly kind: "delete"; readonly target: HierarchyRef };

export type HierarchyStructureResult =
	| { readonly status: "applied"; readonly linkRevision: string }
	| { readonly status: "refused"; readonly refusal: HierarchyCommandRefusal }
	/** The command's authorization hook denied it (or a named row is not visible to it). */
	| { readonly status: "denied" }
	| {
			readonly status: "corrupt";
			readonly reason: HierarchyCorruption;
			readonly at: HierarchyRef;
			/** The bounded walk to repeat in the separate confirmation transaction. */
			readonly start: HierarchyRef;
	  };

/**
 * What a command's authorization hook sees, after every structural read under H X and before any
 * write: the persisted admission (held X), the command, the current position (move/delete) and both
 * parent chains (parent first, then its complete stored chain; empty for a root position), all from
 * this one checked transaction. `plan` is the structural outcome; a refused plan is reported only
 * if the hook allows, so an actor without the ordinary permissions never learns it.
 */
export interface HierarchyStructureAuthorizationInput {
	readonly admission: HierarchyAdmissionRow;
	readonly command: HierarchyStructureCommand;
	/** Move: the old parent; delete: the parent; create: null. */
	readonly currentParent: HierarchyRef | null;
	/** Move/delete: the target's current parent chain; create: []. */
	readonly oldChain: readonly HierarchyRef[];
	/** Create/move: the requested parent's chain; delete: []. */
	readonly newChain: readonly HierarchyRef[];
	readonly plan: "ok" | HierarchyCommandRefusal;
}

/**
 * R6 §3/§4 authorization of one structure command, run INSIDE the command transaction after B/A/H
 * and the structural reads, before any effect. It acquires the later ranks itself (Gg, R, G, T, E,
 * I, P) and may throw tenant-level unavailability. `denied` aborts the command with no effect.
 */
export interface HierarchyStructureAuthorization {
	authorize(input: HierarchyStructureAuthorizationInput): Promise<"allowed" | "denied">;
	/**
	 * C0-3: runs after B S/A X/H X and BEFORE the H revision advance and the first structural walk;
	 * throws (closed `policy_incompatible`, ...) when the caller's graph/configuration is not the
	 * current qualified policy's, so a stale graph can never classify a chain as corrupt.
	 */
	beforeWalk?(admission: HierarchyAdmissionRow): Promise<void>;
}

/**
 * C0-3 store-helper proof (the unexported PG/SQLite `structure` / `confirmQuarantine` primitives,
 * which have no compiled runtime): the admission's bound issuer and receipt policy pair/digest/
 * catalog must equal the CURRENT qualified identity, and the caller's graph must equal the active
 * stored policy's graph over every declared and enrolled type. Otherwise `policy_incompatible`.
 */
export function requireStructurePolicyCurrent(input: {
	readonly admission: HierarchyAdmissionRow;
	readonly identity: QualifiedTenantPolicyIdentity;
	readonly activeGraph: HierarchyTypeGraph;
	readonly activeTypes: readonly string[];
	readonly graph: HierarchyTypeGraph;
}): void {
	const { admission, identity } = input;
	if (
		admission.policyIssuer.policyStoreId !== identity.policyStoreId ||
		admission.policyIssuer.controlProfileId !== identity.controlProfileId ||
		admission.policyGeneration !== identity.activeGeneration ||
		admission.tenantRolesRevision !== identity.tenantRolesRevision ||
		admission.activeDigest !== identity.activeDigest ||
		admission.catalogGeneration !== identity.catalogGeneration
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	for (const type of new Set([...input.activeTypes, ...admission.enrolledTypes]))
		if (
			input.activeGraph.declared(type) !== input.graph.declared(type) ||
			input.activeGraph.parentOf(type) !== input.graph.parentOf(type) ||
			input.activeGraph.recursive(type) !== input.graph.recursive(type)
		)
			throw new HierarchyUnavailableError("policy_incompatible");
}

/** B/A held: take H X without writing it, then the caller's pre-walk proof (C0-3). */
async function proveBeforeWalk(
	session: HierarchyStoreSession,
	tenantId: string,
	admission: HierarchyAdmissionRow,
	beforeWalk: ((admission: HierarchyAdmissionRow) => Promise<void>) | undefined,
): Promise<void> {
	if (!beforeWalk) return;
	await session.lockHierarchyRow?.(tenantId);
	await beforeWalk(admission);
}

const NOT_FOUND = Object.freeze({
	status: "refused" as const,
	refusal: "hierarchy_not_found" as const,
});

const refs = (rows: readonly HierarchyLinkRow[]): readonly HierarchyRef[] =>
	Object.freeze(rows.map((row) => Object.freeze({ type: row.type, id: row.id })));

/**
 * The structural part of one hierarchy command (HW-3 + HW-4), on a transaction that has NOT yet
 * taken any rank: B S, A X (state must be one of `expectation.states`), H X, then reads and writes
 * of the relation only. With `authorization` (the configured command facade) the hook decides
 * between the structural reads and the first write; without it this is the internal, unexported
 * store primitive (test fixtures only), never a public command.
 *
 * A corruption finding is returned, never committed as quarantine here (R6 §7): the caller rolls
 * this transaction back and runs `confirmHierarchyQuarantine` in a separate one.
 */
export async function applyHierarchyStructure(
	session: HierarchyStoreSession,
	graph: HierarchyTypeGraph,
	tenantId: string,
	expectation: HierarchyAdmissionExpectation,
	command: HierarchyStructureCommand,
	authorization?: HierarchyStructureAuthorization,
	/**
	 * C0-3: the store-helper equivalent of `authorization.beforeWalk` (the unexported primitive has
	 * no authorization hook but must prove the caller's graph against the current policy too).
	 */
	beforeWalk?: (admission: HierarchyAdmissionRow) => Promise<void>,
): Promise<HierarchyStructureResult> {
	const admission = await requireAdmission(session, tenantId, "update", expectation);
	if (!admission.enrolledTypes.includes(command.target.type))
		return { status: "refused", refusal: "hierarchy_edge_refused" };
	await proveBeforeWalk(session, tenantId, admission, authorization?.beforeWalk ?? beforeWalk);
	const revision = await session.advanceHierarchyRevision(tenantId);
	const read = (ref: HierarchyRef) => session.readLink(tenantId, ref);
	const corrupt = (
		plan: Extract<HierarchyPlan, { status: "corrupt" }>,
		start: HierarchyRef,
	): HierarchyStructureResult => ({ status: "corrupt", reason: plan.reason, at: plan.at, start });
	/** Runs the hook (when configured); the structural refusal only after an allow. */
	const decide = async (
		plan: Extract<HierarchyPlan, { status: "ok" | "refused" }>,
		position: Omit<HierarchyStructureAuthorizationInput, "admission" | "command" | "plan">,
	): Promise<HierarchyStructureResult | undefined> => {
		if (authorization) {
			const outcome = await authorization.authorize({
				admission,
				command,
				plan: plan.status === "ok" ? "ok" : plan.refusal,
				...position,
			});
			if (outcome !== "allowed") return { status: "denied" };
		}
		return plan.status === "refused" ? plan : undefined;
	};
	switch (command.kind) {
		case "create": {
			if (command.parent !== null && !admission.enrolledTypes.includes(command.parent.type))
				return { status: "refused", refusal: "hierarchy_edge_refused" };
			const existing = await read(command.target);
			const walk =
				command.parent === null ? null : await walkHierarchy(graph, command.parent, read);
			const parentMissing = command.parent !== null && startMissing(walk, command.parent);
			// Without the facade hook (fixture primitive) a missing parent is answered directly; with
			// it, the hook records it and decides only after every tenant-level validation.
			if (parentMissing && !authorization) return NOT_FOUND;
			const plan = parentMissing
				? NOT_FOUND
				: planHierarchyCreate(graph, command.target, existing, walk);
			if (plan.status === "corrupt") return corrupt(plan, command.parent ?? command.target);
			const decided = await decide(plan, {
				currentParent: null,
				oldChain: Object.freeze([]),
				newChain: walk?.status === "ok" ? refs(walk.chain) : Object.freeze([]),
			});
			if (decided) return decided;
			await session.insertLink(tenantId, {
				ref: command.target,
				parent: command.parent,
				linkRevision: revision,
			});
			if (command.parent !== null) {
				const repaired = await recomputeHeights(session, tenantId, command.parent);
				if (repaired !== undefined) return corrupt(repaired, command.parent);
			}
			return { status: "applied", linkRevision: revision };
		}
		case "move": {
			if (command.parent !== null && !admission.enrolledTypes.includes(command.parent.type))
				return { status: "refused", refusal: "hierarchy_edge_refused" };
			// The moved row's own chain is validated too: its stored height and edges must be sound.
			const own = await walkHierarchy(graph, command.target, read);
			const targetMissing = startMissing(own, command.target);
			if (targetMissing && !authorization) return NOT_FOUND;
			if (own.status === "corrupt" && !targetMissing)
				return { status: "corrupt", reason: own.reason, at: own.at, start: command.target };
			const moved = own.status === "ok" ? own.chain[0] : undefined;
			// The depth cap trusts the moved row's stored subtree height, so it must agree with its
			// children: an understated height would let a descendant land below 16 ancestors.
			if (
				moved !== undefined &&
				recomputedSubtreeHeight(await session.highestChildHeight(tenantId, command.target)) !==
					moved.subtreeHeight
			)
				return {
					status: "corrupt",
					reason: "height_below_child",
					at: command.target,
					start: command.target,
				};
			const walk =
				command.parent === null ? null : await walkHierarchy(graph, command.parent, read);
			const parentMissing = command.parent !== null && startMissing(walk, command.parent);
			if (parentMissing && !authorization) return NOT_FOUND;
			let plan: HierarchyPlan =
				targetMissing || parentMissing || moved === undefined
					? NOT_FOUND
					: planHierarchyMove(graph, moved, walk);
			if (plan.status === "corrupt") return corrupt(plan, command.parent ?? command.target);
			// Moving to the current parent (including root→root) is a no-op, never a shortcut.
			if (
				plan.status === "ok" &&
				moved !== undefined &&
				(moved.parent === null
					? command.parent === null
					: command.parent !== null && sameHierarchyRef(moved.parent, command.parent))
			)
				plan = { status: "refused", refusal: "hierarchy_exists" };
			const decided = await decide(plan as Extract<HierarchyPlan, { status: "ok" | "refused" }>, {
				currentParent: moved?.parent ?? null,
				oldChain: own.status === "ok" ? refs(own.chain.slice(1)) : Object.freeze([]),
				newChain: walk?.status === "ok" ? refs(walk.chain) : Object.freeze([]),
			});
			if (decided) return decided;
			if (moved === undefined) return NOT_FOUND;
			const oldParent = moved.parent;
			await session.setLinkParent(tenantId, command.target, command.parent, revision);
			// HW-4: old path first, then the new path; a shared ancestor is recomputed again second.
			if (oldParent !== null) {
				const repaired = await recomputeHeights(session, tenantId, oldParent);
				if (repaired !== undefined) return corrupt(repaired, oldParent);
			}
			if (command.parent !== null) {
				const repaired = await recomputeHeights(session, tenantId, command.parent);
				if (repaired !== undefined) return corrupt(repaired, command.parent);
			}
			return { status: "applied", linkRevision: revision };
		}
		case "delete": {
			const own = await walkHierarchy(graph, command.target, read);
			const targetMissing = startMissing(own, command.target);
			if (targetMissing && !authorization) return NOT_FOUND;
			if (own.status === "corrupt" && !targetMissing)
				return { status: "corrupt", reason: own.reason, at: own.at, start: command.target };
			const target = own.status === "ok" ? own.chain[0] : undefined;
			const hasChild =
				target !== undefined &&
				(await session.highestChildHeight(tenantId, command.target)) !== undefined;
			const plan = planHierarchyDelete(target, hasChild);
			if (plan.status === "corrupt") return NOT_FOUND;
			const decided = await decide(plan, {
				currentParent: target?.parent ?? null,
				oldChain: own.status === "ok" ? refs(own.chain.slice(1)) : Object.freeze([]),
				newChain: Object.freeze([]),
			});
			if (decided) return decided;
			if (target === undefined) return NOT_FOUND;
			await session.deleteLink(tenantId, command.target);
			if (target.parent !== null) {
				const repaired = await recomputeHeights(session, tenantId, target.parent);
				if (repaired !== undefined) return corrupt(repaired, target.parent);
			}
			return { status: "applied", linkRevision: revision };
		}
	}
}

/** A named row that is simply absent is a lookup outcome, not corruption of the stored relation. */
function startMissing(walk: HierarchyWalk | null, start: HierarchyRef): boolean {
	return (
		walk !== null &&
		walk.status === "corrupt" &&
		walk.reason === "missing_row" &&
		sameHierarchyRef(walk.at, start)
	);
}

/**
 * HW-4 along one path: each row is one highest-child read and at most one update, stopping at the
 * first row whose height does not change. At most 17 rows; a longer or broken path is corruption.
 */
export async function recomputeHeights(
	session: HierarchyStoreSession,
	tenantId: string,
	start: HierarchyRef,
): Promise<Extract<HierarchyPlan, { status: "corrupt" }> | undefined> {
	let current: HierarchyRef | null = start;
	for (let step = 0; current !== null; step += 1) {
		if (step === HIERARCHY_MAX_WALK_ROWS)
			return { status: "corrupt", reason: "chain_too_long", at: current };
		const row = await session.readLink(tenantId, current);
		if (row === undefined) return { status: "corrupt", reason: "missing_row", at: current };
		const height = recomputedSubtreeHeight(await session.highestChildHeight(tenantId, current));
		if (height > HIERARCHY_MAX_WALK_ROWS - 1)
			return { status: "corrupt", reason: "height_out_of_range", at: current };
		if (row.subtreeHeight === height) return undefined;
		await session.setLinkHeight(tenantId, current, height);
		current = row.parent;
	}
	return undefined;
}

export type HierarchyQuarantineResult =
	| { readonly status: "quarantined"; readonly lifecycleGeneration: string }
	| { readonly status: "not_corrupt" }
	| { readonly status: "already_quarantined" };

/**
 * R6 §7 confirmation, in its own adapter-owned transaction: B X, A X, H X, then the bounded walk is
 * repeated from `start`. Quarantine commits only if the walk still finds corruption; a changed or
 * repaired path is not quarantined from stale evidence. The state change is the only effect.
 */
export async function confirmHierarchyQuarantine(
	session: HierarchyStoreSession,
	graph: HierarchyTypeGraph,
	tenantId: string,
	authorityEpoch: string,
	start: HierarchyRef,
	/**
	 * C0-3: the caller's current-policy/graph proof, after B X/A X/H X and before the H advance,
	 * the walk or any lifecycle change. A stale graph throws (`policy_incompatible`): no quarantine
	 * claim, and a later operation re-detects (R6 §7).
	 */
	beforeWalk?: (admission: HierarchyAdmissionRow) => Promise<void>,
): Promise<HierarchyQuarantineResult> {
	const barrier = await session.ensureBarrier(tenantId, "exclusive");
	const admission = requireAdmissionRow(await session.readAdmission(tenantId, "update"));
	if (admission === undefined) throw new HierarchyUnavailableError("not_enrolled");
	if (admission.authorityEpoch !== authorityEpoch)
		throw new HierarchyUnavailableError("epoch_mismatch");
	if (admission.state === "quarantined") return { status: "already_quarantined" };
	await proveBeforeWalk(session, tenantId, admission, beforeWalk);
	await session.advanceHierarchyRevision(tenantId);
	let walk: HierarchyWalk = await walkHierarchy(graph, start, (ref) =>
		session.readLink(tenantId, ref),
	);
	// A start row whose stored height disagrees with its children is the same corruption a move of
	// that row refuses on.
	if (
		walk.status === "ok" &&
		walk.chain[0] !== undefined &&
		recomputedSubtreeHeight(await session.highestChildHeight(tenantId, start)) !==
			walk.chain[0].subtreeHeight
	)
		walk = { status: "corrupt", reason: "height_below_child", at: start };
	if (walk.status === "ok") return { status: "not_corrupt" };
	const next = nextHierarchyLifecycleState(admission.state, { kind: "quarantine" });
	if (next === undefined) throw new HierarchyUnavailableError("lifecycle_mismatch");
	const updated = await session.updateAdmissionLifecycle({
		tenantId,
		expectedLifecycleGeneration: admission.lifecycleGeneration,
		state: next,
		resumes: admission.state === "active" ? "active" : "building",
		lifecycleGeneration: barrier.revision,
		quarantine: { ref: walk.at, reason: walk.reason },
	});
	if (!updated) throw new HierarchyUnavailableError("lifecycle_mismatch");
	return { status: "quarantined", lifecycleGeneration: barrier.revision };
}
