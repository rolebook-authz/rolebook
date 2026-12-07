/**
 * The bridge between the compiled Sharing runtime and the first-party adapters' inherited reads
 * (R6 §2 read row, §5). Package-internal registries only: a structurally similar public object is
 * never a binding.
 *
 * - `registerQualifiedPolicyIssuer`: a first-party policy store constructed with an explicit
 *   qualified identity registers its canonical `policyStoreId`. A legacy store has none, so its
 *   runtimes can never satisfy an inherited read (enrolled tenants stay unavailable).
 * - `HierarchyReadRuntime`: what the evaluating runtime actually is — its policy issuer, the active
 *   generation and digest it was compiled from, and the tenant-role revision of its custom roles —
 *   plus the policy type graph and per-type Sharing configuration it evaluates with. Built only from
 *   the runtime object, never from request input.
 * - Inherited evidence: an adapter that served a snapshot from the registered hierarchy attaches
 *   the read point and the chain snapshot; `buildAssignments` then projects ONLY from that evidence.
 */
import type { RolebookPolicy } from "@rolebook/core";
import { canonicalValueJson } from "@rolebook/core";
import { captureResolvedPrincipal } from "./access.js";
import type { AuthorityRevision } from "./decision-metadata.js";
import { authorizationFactsForMutation } from "./execution.js";
import { isInheritingScope, type InheritanceTypeConfiguration } from "./hierarchy-inheritance.js";
import type {
	InheritedReadPoint,
	InheritedResourceSnapshot,
	HierarchyAuthorizationDecisionMetadata,
} from "./hierarchy-snapshot.js";
import { type HierarchyTypeGraph, hierarchyTypeGraph } from "./hierarchy-structure.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import { type InheritanceBinding, inheritanceBindingOf } from "./inheritance-binding.js";
import type { PolicyStore } from "./policy-store.js";
import type {
	AuditEventPage,
	SharingAccessSnapshot,
	SharingResourceConfigurations,
	TenantPrincipal,
} from "./types.js";

/** The complete transaction-local identity projection an inherited read evaluates (R6 §5). */
export interface LocalIdentityResolution {
	readonly principal: TenantPrincipal;
	/** ISO 8601 instants after the read point at which identity facts expire. */
	readonly expiryDependencies: readonly string[];
	readonly revisions: readonly AuthorityRevision[];
}

const unavailable = (): never => {
	throw new HierarchyUnavailableError("identity_unavailable");
};

/**
 * An exact UTC instant in canonical ISO form with millisecond or (PostgreSQL) microsecond
 * precision — the same forms strict pages accept. Liveness is judged on the millisecond prefix,
 * which only ever ends a dependency earlier (conservative).
 */
export function exactDependencyInstant(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const millis = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
		? value
		: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)
			? `${value.slice(0, 23)}Z`
			: undefined;
	if (!millis || millis.startsWith("0000-")) return false;
	const parsed = Date.parse(millis);
	return Number.isSafeInteger(parsed) && new Date(parsed).toISOString() === millis;
}

/**
 * Validates a resolver answer under the existing complete-local-projection contract (the same rules
 * as the protected-write and named-query paths): copied once as plain JSON; authority exactly
 * `complete-local-projection`; an `identityProjection` revision present; every expiry an exact
 * instant after the read point; the principal captured with `captureResolvedPrincipal` for this
 * actor; subject and group authorization facts complete. An ineligible principal is `undefined`
 * (a closed denial); everything else malformed is `identity_unavailable`.
 */
export function captureLocalIdentity(
	raw: unknown,
	tenantId: string,
	actor: { readonly type: string; readonly id: string },
	evaluatedAt: string,
	/** `target`: an enrolled writer's non-actor seed (may be a group principal). */
	role: "actor" | "target" = "actor",
): LocalIdentityResolution | undefined {
	let copy: unknown;
	try {
		copy = JSON.parse(canonicalValueJson(raw));
	} catch {
		return unavailable();
	}
	if (copy === null || typeof copy !== "object" || Array.isArray(copy)) return unavailable();
	const record = copy as Record<string, unknown>;
	const { principal: rawPrincipal, authority, expiryDependencies, revisions } = record;
	const now = Date.parse(evaluatedAt);
	if (
		authority !== "complete-local-projection" ||
		!Array.isArray(expiryDependencies) ||
		expiryDependencies.length > 1024 ||
		!Array.isArray(revisions) ||
		revisions.length > 64
	)
		return unavailable();
	for (const at of expiryDependencies as unknown[])
		if (!exactDependencyInstant(at)) return unavailable();
	for (const revision of revisions as unknown[]) {
		const item = revision as Record<string, unknown> | null;
		if (
			item === null ||
			typeof item !== "object" ||
			(item.domain !== "identityProjection" && item.domain !== "groupMembership") ||
			typeof item.scope !== "string" ||
			typeof item.revision !== "string"
		)
			return unavailable();
	}
	if (!(revisions as { domain: string }[]).some((item) => item.domain === "identityProjection"))
		return unavailable();
	const principal = captureResolvedPrincipal(
		{ tenantId, actor },
		actor,
		rawPrincipal as TenantPrincipal,
		role,
	);
	if (!principal) {
		// A well-formed but ineligible local answer is a denial, never a remote fallback.
		const eligible = (rawPrincipal as { eligible?: unknown } | null)?.eligible;
		return eligible === false ? undefined : unavailable();
	}
	const facts = authorizationFactsForMutation(principal, tenantId, principal.groups ?? []);
	if (!facts || !facts.some((fact) => fact.group === undefined)) return unavailable();
	const live = (expiryDependencies as string[]).filter((at) => Date.parse(at) > now);
	if (live.length !== expiryDependencies.length) return undefined;
	return Object.freeze({
		principal,
		expiryDependencies: Object.freeze([...live]),
		revisions: Object.freeze(
			(revisions as AuthorityRevision[]).map((item) => Object.freeze({ ...item })),
		),
	});
}

const issuers = new WeakMap<PolicyStore, string>();

/** First-party stores only (package-internal entry): the store's explicit qualified identity. */
export function registerQualifiedPolicyIssuer(store: PolicyStore, policyStoreId: string): void {
	if (issuers.has(store)) throw new TypeError("Policy issuer already registered");
	issuers.set(store, policyStoreId);
}

export function qualifiedPolicyIssuer(store: PolicyStore | undefined): string | undefined {
	return store === undefined ? undefined : issuers.get(store);
}

/** The compiled runtime's own identity facts (no catalog: that is store state at the read point). */
export interface CompiledRuntimeIdentity {
	/** Undefined for a legacy (unqualified) policy store: never a hierarchy issuer. */
	readonly policyIssuer: string | undefined;
	readonly activeGeneration: string;
	/** `none` when the store never published. */
	readonly activeDigest: string;
	readonly tenantRolesRevision: string;
}

/** Passed by Sharing to first-party adapters' reads; third-party adapters ignore it. */
export interface HierarchyReadRuntime {
	readonly runtime: CompiledRuntimeIdentity;
	readonly graph: HierarchyTypeGraph;
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	/** The evaluating definition's opted-in types and role mapping (`sharing.inheritance/1`). */
	readonly inheritance: InheritanceBinding;
}

const graphs = new WeakMap<RolebookPolicy, HierarchyTypeGraph>();
const bindings = new WeakMap<object, ReturnType<typeof inheritanceBindingOf>>();

function graphOf(policy: RolebookPolicy): HierarchyTypeGraph {
	let graph = graphs.get(policy);
	if (!graph) {
		graph = hierarchyTypeGraph(policy.resources);
		graphs.set(policy, graph);
	}
	return graph;
}

/** The inheritance binding of a (frozen) resource catalog, computed once per catalog object. */
export function bindingOf(resources: SharingResourceConfigurations) {
	let binding = bindings.get(resources);
	if (!binding) {
		binding = inheritanceBindingOf(resources);
		bindings.set(resources, binding);
	}
	return binding;
}

/** The read runtime of a versioned access object, or undefined (plain `createSharing`). */
export function hierarchyReadRuntime(access: {
	readonly policy: RolebookPolicy;
	readonly resources: SharingResourceConfigurations;
	readonly compiledRuntime?: CompiledRuntimeIdentity;
	readonly unavailableRoles?: ReadonlyMap<string, ReadonlySet<string>>;
	readonly retiredRoles?: ReadonlyMap<string, ReadonlySet<string>>;
}): HierarchyReadRuntime | undefined {
	const runtime = access.compiledRuntime;
	if (!runtime) return undefined;
	const graph = graphOf(access.policy);
	const resources = access.resources;
	return Object.freeze({
		runtime,
		graph,
		inheritance: bindingOf(resources),
		configurations: (type: string) => {
			if (!Object.hasOwn(resources, type)) return undefined;
			const configuration = resources[type];
			if (!configuration) return undefined;
			const unavailableRoles = access.unavailableRoles?.get(type);
			const retiredRoles = access.retiredRoles?.get(type);
			return {
				actions: configuration.actions,
				management: configuration.management,
				memberRoles: configuration.memberRoles,
				ownershipRole: configuration.ownershipRole,
				...(unavailableRoles === undefined ? {} : { unavailableRoles }),
				...(retiredRoles === undefined ? {} : { retiredRoles }),
			};
		},
	});
}

/** What an adapter attaches to a snapshot it served from the registered hierarchy. */
export interface InheritedAccessEvidence {
	readonly readPoint: InheritedReadPoint;
	readonly snapshot: InheritedResourceSnapshot;
	/** The read runtime the adapter compared with the read point (the same object Sharing passed). */
	readonly runtime: HierarchyReadRuntime;
	/** schemaVersion-2 decision metadata of this read (per-link revisions, validUntil). */
	readonly metadata: HierarchyAuthorizationDecisionMetadata;
	/**
	 * The complete transaction-local principal resolved at this read point: the ONLY identity Core
	 * evaluates for this snapshot (the generic pre-read callback never contributes).
	 */
	readonly principal: TenantPrincipal;
	/** That local resolution's identity expiry dependencies (exact instants after the read point). */
	readonly expiryDependencies: readonly string[];
}

const evidence = new WeakMap<SharingAccessSnapshot, InheritedAccessEvidence>();

export function attachInheritedEvidence(
	snapshot: SharingAccessSnapshot,
	value: InheritedAccessEvidence,
): SharingAccessSnapshot {
	if (evidence.has(snapshot)) throw new TypeError("Inherited evidence already attached");
	evidence.set(snapshot, Object.freeze(value));
	return snapshot;
}

export function inheritedEvidence(
	snapshot: SharingAccessSnapshot,
): InheritedAccessEvidence | undefined {
	return evidence.get(snapshot);
}

type StorageClaimKind = "inheriting" | "managed" | "flat";

/**
 * A first-party adapter's authoritative decision read, entered with the RAW actor before any
 * generic identity callback. ONE adapter transaction: the routing probe, then for an enrolled
 * tenant admission/current policy/runtime/receipt validation, the complete local identity at that
 * read point, the selected memberships and the resource; the returned state carries the local
 * principal as inherited evidence. `flat` is only a routing token proved in that transaction:
 * it resolved no identity and decides nothing; the caller then takes the generic route and reads
 * WITHOUT the hierarchy runtime, so a tenant that enrolled in between is refused, never served
 * inherited after a generic gate. Registered at adapter construction, so an enrolled tenant on an
 * adapter without the internal read configuration is `HIERARCHY_UNAVAILABLE` before any generic
 * identity call.
 */
export type HierarchyEnteredRead =
	| { readonly kind: "flat" }
	| {
			readonly kind: "inherited";
			readonly state: SharingAccessSnapshot | undefined;
			readonly targetState?: SharingAccessSnapshot | undefined;
			readonly auditPage?: AuditEventPage | undefined;
	  };

export interface HierarchyReadEntry {
	/** Establish the tenant route before impact preview resolves any generic identity. */
	readonly previewEnrolled?: (tenantId: string) => Promise<boolean>;
	read(input: {
		readonly tenantId: string;
		readonly actor: { readonly type: string; readonly id: string };
		readonly resourceId: string;
		readonly hierarchy: HierarchyReadRuntime | undefined;
		/**
		 * `"all"` (`describeAccess` only): an inherited read selects every subject's memberships on the
		 * target and its chain, bounded; the decision still projects the actor's own principals.
		 */
		readonly members?: "all";
		readonly inspection?: {
			readonly target: TenantPrincipal["subject"];
			readonly authorized: (state: SharingAccessSnapshot) => boolean;
		};
		readonly audit?: {
			readonly limit: number;
			readonly cursor?: string;
			readonly authorized: (state: SharingAccessSnapshot) => boolean;
		};
	}): Promise<HierarchyEnteredRead>;
	/**
	 * `sharing.inheritance/1`: a Sharing instance claims this adapter's storage (its executor and
	 * tables) when it is constructed from its validated definition, as `inheriting` when the
	 * definition opts the type in, `managed` for its other ancestor sources, and `flat` otherwise.
	 * Storage claimed as inheriting never serves a
	 * flat (not enrolled) tenant, on any route; a conflicting claim throws at construction.
	 */
	readonly storageClaimable: (kind: StorageClaimKind) => boolean;
	readonly claimStorage: (kind: StorageClaimKind) => void;
	/** The identity of the storage (equal for every adapter object over the same tables). */
	readonly storageToken: () => object;
}

const entries = new WeakMap<object, HierarchyReadEntry>();

/** First-party adapters only, at construction (package-internal). */
export function registerHierarchyReadEntry(adapter: object, entry: HierarchyReadEntry): void {
	if (entries.has(adapter)) throw new TypeError("Hierarchy read entry already registered");
	entries.set(
		adapter,
		Object.freeze({
			read: entry.read,
			...(entry.previewEnrolled ? { previewEnrolled: entry.previewEnrolled } : {}),
			storageClaimable: entry.storageClaimable,
			claimStorage: entry.claimStorage,
			storageToken: entry.storageToken,
		}),
	);
}

export function hierarchyReadEntry(adapter: unknown): HierarchyReadEntry | undefined {
	return adapter !== null && typeof adapter === "object" ? entries.get(adapter) : undefined;
}

/**
 * Map a local projection resolver failure that is not a database fault (malformed row, invalid
 * instant: `TypeError` or a consistency refusal) to the closed `identity_unavailable` reason.
 */
export function localIdentityFailure(
	error: unknown,
	consistency: (error: unknown) => boolean,
): never {
	if (error instanceof TypeError || consistency(error))
		throw new HierarchyUnavailableError("identity_unavailable");
	throw error;
}

const pageBindings = new WeakMap<object, InheritanceBinding>();

/**
 * Listing only: the evaluating runtime's inheritance binding for one strict page input, so an
 * enrolled tenant's page admission compares it before any candidate is listed (an empty page and a
 * populated one then refuse alike).
 */
export function registerPageInheritance(input: object, binding: InheritanceBinding): void {
	pageBindings.set(input, binding);
}

export function pageInheritance(input: object): InheritanceBinding | undefined {
	return pageBindings.get(input);
}

/**
 * At Sharing construction, after the definition validated: claim every first-party adapter's
 * storage as inheriting, a managed ancestor, or flat. All claims are checked before any is made, so a
 * conflicting instance throws and changes nothing.
 */
export function claimDefinitionStorage(
	resources: SharingResourceConfigurations,
	policy: RolebookPolicy,
): void {
	const graph = hierarchyTypeGraph(policy.resources);
	const inheriting = new Set(
		Object.keys(resources).filter((type) => resources[type]?.inheritance === "ancestors"),
	);
	const claims: [HierarchyReadEntry, StorageClaimKind, string][] = [];
	for (const [type, configuration] of Object.entries(resources)) {
		const entry = entries.get(configuration.adapter as object);
		if (!entry) continue;
		claims.push([
			entry,
			configuration.inheritance === "ancestors"
				? "inheriting"
				: isInheritingScope(graph, inheriting, type)
					? "managed"
					: "flat",
			type,
		]);
	}
	// Two types of one definition over the same storage must claim the same kind.
	const kinds = new Map<object, StorageClaimKind>();
	for (const [entry, kind, type] of claims) {
		const token = entry.storageToken();
		const other = kinds.get(token);
		if (other !== undefined && other !== kind)
			throw new TypeError(
				`The storage of ${type} is used for both inherited and flat access in this definition; a resource's tables serve one or the other`,
			);
		kinds.set(token, kind);
	}
	for (const [entry, kind, type] of claims)
		if (!entry.storageClaimable(kind))
			throw new TypeError(
				`The storage of ${type} already serves ${kind === "inheriting" ? "flat" : "inherited"} access in this process; a resource's tables serve inherited or flat access, not both`,
			);
	for (const [entry, kind] of claims) entry.claimStorage(kind);
}
