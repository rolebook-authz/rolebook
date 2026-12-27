import { type ResourceRef, trustedResource } from "@rolebook/core";
/**
 * PostgreSQL adapter side of the R6 inherited read (read row of the lock matrix): an enrolled
 * tenant's decision read is served from the registered hierarchy at the adapter transaction's one
 * read point, compared with the evaluating runtime that Sharing passed (`HierarchyReadRuntime`),
 * the admission receipt and the configured epoch/configuration generation. Flat tenants are
 * untouched. Enrolled membership/ownership/invitation writers are served only by the owning writer
 * (`hierarchy-mutations.ts`) on the sentinel's transaction, never by a generic read with a runtime.
 *
 * Readiness gate: an adapter serves inherited reads only after `configurePostgresAdapterHierarchyReads`
 * bound it, which applications reach only through the public `enablePostgresInheritedReads`
 * (sharing.inheritance/1). Without it an enrolled tenant stays `HIERARCHY_UNAVAILABLE (enrolled)`.
 */
import {
	ConsistencyUnavailableError,
	type PolicyStore,
	type SharingAccessSnapshot,
} from "@rolebook/sharing";
import {
	attachInheritedEvidence,
	type CommandLocalProjectionIssuer,
	captureLocalIdentity,
	decodeStoreId,
	type QueryIdentityResolver,
	type HierarchyAdmissionRow,
	type HierarchyLinkRow,
	type HierarchyReadRuntime,
	type HierarchyRef,
	HierarchyUnavailableError,
	type InheritedRead,
	type InheritanceBinding,
	type InheritedReadInput,
	type InheritedReadSession,
	type InheritedTargetMissing,
	isHierarchyUnavailableError,
	type LocalIdentityResolution,
	localIdentityFailure,
	qualifiedPolicyIssuer,
	readInheritedResource,
	readInheritedTarget,
	firstChainPredicate,
	type HierarchyReadOriginPredicate,
	requireAdmission,
	validateInheritedAdmission,
	validateProtocol1IssuerFacts,
	validateStoredChain,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import type { PostgresAuthorizationFactFence, PostgresEligibilityFence } from "./eligibility.js";
import {
	admitPostgresGroupGraph,
	observePostgresGroupGraph,
	qualifyPostgresGraphPrincipal,
	type PostgresGraphAdmission,
} from "./group-graph-fence.js";
import { postgresGroupGraphPresent } from "./group-graph-sql.js";
import {
	bindPostgresBootstrapRelations,
	isPostgresBootstrapIntegrity,
	type PostgresBootstrapIntegrity,
	postgresBootstrapSnapshot,
} from "./hierarchy-bootstrap.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import { postgresHierarchySession, postgresInheritedReadSession } from "./hierarchy-store.js";
import {
	postgresLocalProjectionIssuer,
	postgresLocalProjectionRelation,
} from "./local-identity-projection.js";
import { postgresQualifiedPolicyProvider } from "./policy-catalog.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";
import { canonicalPostgresId, flatReadProbe, type PostgresAdapterContext } from "./statements.js";
import { noncanonicalTenantKey } from "./tenant-key-codec.js";

export interface PostgresHierarchyReadConfiguration {
	/** The deployment's restore/authority epoch every admission must carry. */
	readonly authorityEpoch: string;
	/** The admission's configuration generation this deployment reads under. */
	readonly configurationGeneration: string;
	/**
	 * REQUIRED: the complete transaction-local identity projection (R6 §5 first profile), resolved
	 * on the read transaction at the read point. A generic/remote identity never qualifies.
	 */
	readonly identity: QueryIdentityResolver<ParameterizedSqlExecutor>;
	/**
	 * The SAME complete local projection's own writer fences (E/I S), required by the held
	 * hierarchy command facade: its eligibility lock and authorization-fact revision fence
	 * (`createPostgresLocalIdentityProjection()` supplies both). Reads never call them.
	 */
	readonly fences?: PostgresProjectionFences;
	/**
	 * REQUIRED (supplement §1): the profile's ONE first-party bootstrap integrity provider. Every
	 * adapter of the profile must bind the same provider object; inherited reads prove its digest and
	 * row in their own snapshot, writers/commands under the R lock.
	 */
	readonly bootstrap: PostgresBootstrapIntegrity;
	/**
	 * Set only by the public `enable…InheritedReads`: the opted-in types and role mapping of the
	 * definition the deployment was enabled with (`sharing.inheritance/1`). Every inherited read then
	 * requires the evaluating runtime and the admission to agree with it.
	 */
	readonly inheritance?: InheritanceBinding;
}

export interface PostgresProjectionFences {
	readonly lockEligibleSubjects: PostgresEligibilityFence;
	readonly revalidateAuthorizationFacts: PostgresAuthorizationFactFence;
}

/** What the command facade compares across adapters: one projection object and its fences. */
export interface PostgresHierarchyReadBinding {
	readonly identitySource: object;
	readonly fences: PostgresProjectionFences | undefined;
	/** Present only for a registered first-party local projection (protocol-1 commands). */
	readonly commandIssuer: CommandLocalProjectionIssuer | undefined;
}

const bindings = new WeakMap<PostgresHierarchyReadConfiguration, PostgresHierarchyReadBinding>();

export function postgresHierarchyReadBinding(
	configuration: PostgresHierarchyReadConfiguration,
): PostgresHierarchyReadBinding | undefined {
	return bindings.get(configuration);
}

// Keyed by the adapter's captured options object: page/query paths spread the context with their
// own transaction executor, but the options object is the same adapter identity.
const configurations = new WeakMap<object, PostgresHierarchyReadConfiguration>();

/** Internal readiness gate: bind the inherited read configuration to one adapter context. */
export function configurePostgresHierarchyReads(
	context: PostgresAdapterContext,
	configuration: PostgresHierarchyReadConfiguration,
): void {
	const authorityEpoch: unknown = configuration?.authorityEpoch;
	const configurationGeneration: unknown = configuration?.configurationGeneration;
	const identity: unknown = configuration?.identity;
	const resolve = (identity as { resolveQueryPrincipalInTransaction?: unknown } | null)
		?.resolveQueryPrincipalInTransaction;
	if (
		typeof resolve !== "function" ||
		typeof authorityEpoch !== "string" ||
		authorityEpoch.length === 0 ||
		authorityEpoch.length > 128 ||
		typeof configurationGeneration !== "string" ||
		configurationGeneration.length === 0 ||
		configurationGeneration.length > 128
	)
		throw new TypeError("Invalid hierarchy read configuration");
	const rawFences: unknown = configuration?.fences;
	let fences: PostgresProjectionFences | undefined;
	if (rawFences !== undefined) {
		const lock = (rawFences as { lockEligibleSubjects?: unknown } | null)?.lockEligibleSubjects;
		const facts = (rawFences as { revalidateAuthorizationFacts?: unknown } | null)
			?.revalidateAuthorizationFacts;
		if (typeof lock !== "function" || typeof facts !== "function")
			throw new TypeError("Invalid hierarchy read configuration");
		fences = Object.freeze({
			lockEligibleSubjects: lock as PostgresProjectionFences["lockEligibleSubjects"],
			revalidateAuthorizationFacts:
				facts as PostgresProjectionFences["revalidateAuthorizationFacts"],
		});
	}
	if (configurations.has(context.options))
		throw new TypeError("Hierarchy reads already configured");
	const bootstrap: unknown = configuration?.bootstrap;
	const tables = context.writerBarrier;
	if (!isPostgresBootstrapIntegrity(bootstrap) || tables === undefined)
		throw new TypeError("Hierarchy reads need the profile's first-party bootstrap provider");
	// The provider learns this adapter's relations: the bootstrap table can never be one of them.
	bindPostgresBootstrapRelations(bootstrap, tables.profileId, [
		context.resourceTable,
		context.ownerTable,
		context.memberTable,
		context.invitationTable,
		context.idempotencyTable,
		context.auditTable,
		context.lifecycleTable,
		context.revisionFloorTable,
		// The first-party local identity projection's own relation (E/I rows), when first-party.
		...(postgresLocalProjectionRelation(identity) === undefined
			? []
			: [postgresLocalProjectionRelation(identity) as string]),
	]);
	const rawInheritance: unknown = configuration?.inheritance;
	let inheritance: InheritanceBinding | undefined;
	if (rawInheritance !== undefined) {
		const types = (rawInheritance as { types?: unknown } | null)?.types;
		const digest = (rawInheritance as { digest?: unknown } | null)?.digest;
		if (
			!Array.isArray(types) ||
			types.length === 0 ||
			!types.every((type) => typeof type === "string") ||
			typeof digest !== "string"
		)
			throw new TypeError("Invalid hierarchy read configuration");
		inheritance = Object.freeze({ types: Object.freeze([...(types as string[])]), digest });
	}
	const captured: PostgresHierarchyReadConfiguration = Object.freeze({
		...(inheritance === undefined ? {} : { inheritance }),
		bootstrap,
		authorityEpoch,
		configurationGeneration,
		// Captured once: the bound method of the configured resolver object.
		identity: Object.freeze({
			resolveQueryPrincipalInTransaction: (
				resolve as QueryIdentityResolver<ParameterizedSqlExecutor>["resolveQueryPrincipalInTransaction"]
			).bind(identity),
		}) as QueryIdentityResolver<ParameterizedSqlExecutor>,
	});
	bindings.set(
		captured,
		Object.freeze({
			identitySource: identity as object,
			fences,
			// Only a first-party projection's exact identity object carries a command issuer.
			commandIssuer: postgresLocalProjectionIssuer(identity),
		}),
	);
	configurations.set(context.options, captured);
}

/** Internal readiness gate by adapter (first-party adapter objects only). */
export function configurePostgresAdapterHierarchyReads(
	adapter: PostgresSharingAdapter,
	configuration: PostgresHierarchyReadConfiguration,
): void {
	const context = getPostgresAdapterAuthority(adapter);
	configurePostgresHierarchyReads(context, configuration);
}

/** The configuration bound to this adapter context, if inherited reads are enabled. */
export function postgresHierarchyReadConfiguration(
	context: PostgresAdapterContext,
): PostgresHierarchyReadConfiguration | undefined {
	return configurations.get(context.options);
}

/**
 * The actor's complete local projection on THIS transaction at `evaluatedAt`. A malformed or
 * missing local answer is `identity_unavailable`; a well-formed ineligible one is undefined (the
 * closed denial). Database faults propagate unchanged. Never a generic/remote fallback.
 */
export async function resolvePostgresLocalIdentity(
	configuration: PostgresHierarchyReadConfiguration,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	actor: ResourceRef,
	evaluatedAt: string,
): Promise<LocalIdentityResolution | undefined> {
	return (
		await resolvePostgresLocalIdentityOnce(configuration, transaction, tenantId, actor, evaluatedAt)
	).local;
}

/**
 * Resolved ONCE per authoritative transaction (keyed by the transaction object, the actor and the
 * read instant): a strict page's begin and every hydrated item, or every item of a batch, evaluate
 * the same resolution. `raw` is the resolver's answer for the page runner's own capture.
 */
export function resolvePostgresLocalIdentityOnce(
	configuration: PostgresHierarchyReadConfiguration,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	actor: ResourceRef,
	evaluatedAt: string,
): Promise<{ readonly raw: unknown; readonly local: LocalIdentityResolution | undefined }> {
	// Isolated by the transaction object AND the captured (frozen) configuration object: two
	// adapters with distinct local resolvers in one transaction never share a resolution.
	let byConfiguration = resolutions.get(transaction);
	if (!byConfiguration) {
		byConfiguration = new WeakMap();
		resolutions.set(transaction, byConfiguration);
	}
	let memo = byConfiguration.get(configuration);
	if (!memo) {
		memo = new Map();
		byConfiguration.set(configuration, memo);
	}
	const key = JSON.stringify([tenantId, actor.type, actor.id, evaluatedAt]);
	let resolved = memo.get(key);
	if (!resolved) {
		resolved = configuration.identity
			.resolveQueryPrincipalInTransaction({
				executor: transaction,
				tenantId,
				subject: actor,
				evaluatedAt,
			})
			.catch((error: unknown) =>
				localIdentityFailure(error, (value) => value instanceof ConsistencyUnavailableError),
			)
			.then((raw) => ({ raw, local: captureLocalIdentity(raw, tenantId, actor, evaluatedAt) }));
		memo.set(key, resolved);
	}
	return resolved;
}

/**
 * A graph-configured adapter that can see Gg accepts protocol floor 2. Protocol-1 callers do not.
 * A flat adapter does not take that exemption: a Gg row is `profile_mismatch` before a direct-only
 * read can ignore an ancestor deny.
 */
async function observedPostgresGraphHold(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<boolean> {
	const tables = context.writerBarrier;
	if (!tables) return false;
	const present = await postgresGroupGraphPresent(transaction, tables, tenantId);
	if (!context.options.groupGraph) {
		if (present) throw new HierarchyUnavailableError("profile_mismatch");
		return false;
	}
	return present;
}

const resolutions = new WeakMap<
	object,
	WeakMap<
		PostgresHierarchyReadConfiguration,
		Map<
			string,
			Promise<{ readonly raw: unknown; readonly local: LocalIdentityResolution | undefined }>
		>
	>
>();

/**
 * A strict page of an ENROLLED tenant, in its snapshot, before the actor's identity is resolved:
 * the internal read configuration must exist (else `enrolled`), the page's policy store must
 * name a qualified issuer, and the runtime-independent admission prefix (epoch, lifecycle,
 * receipt, issuer, configuration and receipt policy fences) must hold. A quarantined, building or
 * stale tenant is therefore refused with its exact reason, never an ineligible (empty) page.
 */
export function validatePostgresPageAdmission(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	policyStore: PolicyStore | undefined,
	tenantId: string,
	/** The evaluating runtime's binding (`pageInheritance(input)`), when the page has one. */
	runtimeInheritance?: InheritanceBinding,
): Promise<PostgresHierarchyReadConfiguration> {
	return validatePostgresAdmissionFor(
		context,
		transaction,
		qualifiedPolicyIssuer(policyStore),
		tenantId,
		runtimeInheritance,
	);
}

/**
 * A named-query page on an enrolled tenant, before any candidate is scanned: the same admission
 * prefix as a strict page, against the evaluating runtime's issuer and inheritance binding. Without
 * an evaluating runtime the tenant is refused `enrolled`, as hydration would refuse it. So an empty
 * page and a page whose candidates exist answer alike on a building, quarantined or mismatched
 * tenant.
 */
export async function validatePostgresQueryAdmission(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<void> {
	if (hierarchy === undefined) throw new HierarchyUnavailableError("enrolled");
	await validatePostgresAdmissionFor(
		context,
		transaction,
		hierarchy.runtime.policyIssuer,
		tenantId,
		hierarchy.inheritance,
		hierarchy.runtime,
	);
}

async function validatePostgresAdmissionFor(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	issuer: string | undefined,
	tenantId: string,
	runtimeInheritance: InheritanceBinding | undefined,
	runtime?: HierarchyReadRuntime["runtime"],
): Promise<PostgresHierarchyReadConfiguration> {
	const configuration = configurations.get(context.options);
	if (configuration === undefined) throw new HierarchyUnavailableError("enrolled");
	const tables = context.writerBarrier;
	if (tables === undefined) throw new HierarchyUnavailableError("profile_unbound");
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	if (store === undefined) throw new HierarchyUnavailableError("policy_profile_mismatch");
	// Codec v3: the enrolled page reads control rows only under the exact canonical key.
	if (canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId)
		throw noncanonicalTenantKey();
	const graphHeld = await observedPostgresGraphHold(context, transaction, tenantId);
	await validateInheritedAdmission(
		postgresInheritedReadSession(transaction, tables, context.tenantSqlType),
		postgresQualifiedPolicyProvider(
			transaction,
			tables,
			{ schema: store.schema, tablePrefix: store.prefix },
			"snapshot",
		),
		{
			tenantId: canonicalPostgresId(tenantId, context.tenantSqlType),
			...(runtime ? { runtime } : {}),
			authorityEpoch: configuration.authorityEpoch,
			configurationGeneration: configuration.configurationGeneration,
			bootstrap: postgresBootstrapSnapshot(configuration.bootstrap, transaction),
			...(graphHeld ? { graphHeld: true } : {}),
			...(configuration.inheritance === undefined
				? {}
				: {
						inheritanceBinding: {
							configured: configuration.inheritance,
							// A page without a runtime binding (not a versioned instance) never matches.
							runtime: runtimeInheritance ?? { types: [], digest: "none" },
						},
					}),
		},
	);
	return configuration;
}

/** Whether this tenant's hierarchy enrollment has started (profile binding validated first). */
export async function postgresTenantEnrolled(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<boolean> {
	try {
		await flatReadProbe(context, transaction, tenantId);
		return false;
	} catch (error) {
		if (isHierarchyUnavailableError(error) && error.reason === "enrolled") return true;
		throw error;
	}
}

/** How a decision read of this tenant is served at this read point. */
export type PostgresReadMode =
	| { readonly kind: "flat" }
	| {
			readonly kind: "inherited";
			readonly hierarchy: HierarchyReadRuntime;
			readonly configuration: PostgresHierarchyReadConfiguration;
	  };

/**
 * The R6 read prefix: profile binding + the flat probe; an enrolled tenant is served inherited
 * ONLY when Sharing passed the evaluating runtime and the adapter is configured. Every other case
 * keeps the probe's refusal.
 */
export async function postgresReadMode(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<PostgresReadMode> {
	try {
		await flatReadProbe(context, transaction, tenantId);
		return { kind: "flat" };
	} catch (error) {
		const configuration = configurations.get(context.options);
		if (
			!isHierarchyUnavailableError(error) ||
			error.reason !== "enrolled" ||
			hierarchy === undefined ||
			configuration === undefined
		)
			throw error;
		return { kind: "inherited", hierarchy, configuration };
	}
}

/**
 * B2: the authorize/permissions/writer route. Physical existence first: a physically absent target
 * (`targetExists` false, decided after tenant/bootstrap/policy health and the actor's identity) is
 * `InheritedTargetMissing` (ordinary not-found); an extant target with no link row is `corrupt`.
 */
export async function postgresInheritedTargetRead(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	mode: Extract<PostgresReadMode, { kind: "inherited" }>,
	tenantId: string,
	resourceId: string,
	actor: ResourceRef,
	targetExists: (() => Promise<boolean>) | undefined,
	/** `describeAccess` only: every subject's chain memberships (bounded). */
	memberSelection?: "all",
	/**
	 * Called once the profile, issuer and tenant key are accepted. A batch supplies its own to serve
	 * every target of one attempt from one session.
	 */
	openSession: (tables: HierarchyControlTableNames) => InheritedReadSession = (tables) =>
		postgresInheritedReadSession(transaction, tables, context.tenantSqlType),
): Promise<InheritedRead | InheritedTargetMissing> {
	const tables = context.writerBarrier;
	if (tables === undefined) throw new HierarchyUnavailableError("profile_unbound");
	const issuer = mode.hierarchy.runtime.policyIssuer;
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	// A runtime without a known qualified issuer can never satisfy the read point.
	if (store === undefined) throw new HierarchyUnavailableError("policy_profile_mismatch");
	// Codec v3: inherited mode is entered only for the canonical spelling (the read probe refuses an
	// enrolled alias first); identity/policy below therefore use the same key as the control rows.
	if (canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId)
		throw noncanonicalTenantKey();
	const session = openSession(tables);
	const provider = postgresQualifiedPolicyProvider(
		transaction,
		tables,
		{ schema: store.schema, tablePrefix: store.prefix },
		"snapshot",
	);
	const graphHeld = await observedPostgresGraphHold(context, transaction, tenantId);
	const input: InheritedReadInput = {
		tenantId: canonicalPostgresId(tenantId, context.tenantSqlType),
		authorityEpoch: mode.configuration.authorityEpoch,
		configurationGeneration: mode.configuration.configurationGeneration,
		target: {
			type: context.descriptor.resourceType,
			id: canonicalPostgresId(resourceId, context.resourceSqlType),
		},
		graph: mode.hierarchy.graph,
		runtime: mode.hierarchy.runtime,
		// The actor's complete local projection on THIS transaction at the read point.
		identity: (evaluatedAt) =>
			resolvePostgresLocalIdentity(mode.configuration, transaction, tenantId, actor, evaluatedAt),
		qualifyIdentity: async (local) => {
			const principal = await qualifyPostgresGraphPrincipal(
				context,
				transaction,
				tenantId,
				local.principal,
			);
			return principal === local.principal ? local : { ...local, principal };
		},
		// The bound provider, no lock, in this read's own snapshot.
		bootstrap: postgresBootstrapSnapshot(mode.configuration.bootstrap, transaction),
		...(graphHeld ? { graphHeld: true } : {}),
		...(memberSelection === "all" ? { memberSelection } : {}),
		...(mode.configuration.inheritance === undefined
			? {}
			: {
					inheritanceBinding: {
						configured: mode.configuration.inheritance,
						runtime: mode.hierarchy.inheritance,
					},
				}),
	};
	return taggedInheritedRead(
		context.options,
		session,
		input,
		(recording, exists) =>
			exists === undefined
				? readInheritedResource(recording, provider, input)
				: readInheritedTarget(recording, provider, input, exists),
		targetExists,
	);
}

/* ------------------------------------------------------------------------------------------ */
/* C1 §E first-party read-detector confirmation. Module-private:                              */
/* no public callback, no detector payload in any result, no actor input.                      */
/* ------------------------------------------------------------------------------------------ */

/**
 * The closed tag the first-party inherited read recorded against ONE error object: the exact
 * read-origin predicate (RC1 supplement), never a generic detector kind.
 */
interface InheritedCorruptionTag {
	readonly options: object;
	readonly tenantId: string;
	readonly predicate: HierarchyReadOriginPredicate;
}

/**
 * `originalError` is the exact tagged error object (internal-only; the adapter's own registration
 * ignores it — it exists so owning tests can prove the outward rejection is that same object).
 */
type InheritedCorruptionConfirmer = (
	tenantId: string,
	predicate: HierarchyReadOriginPredicate,
	originalError: object,
) => Promise<unknown>;

const corruptionTags = new WeakMap<object, InheritedCorruptionTag>();
const confirmers = new WeakMap<object, InheritedCorruptionConfirmer>();

/**
 * Internal (the adapter's own `hierarchy-control.ts` only): binds the SAME-capture confirmation
 * operation to one adapter options identity. The first registration wins; it is never replaced.
 */
export function registerInheritedCorruptionConfirmation(
	options: object,
	confirm: InheritedCorruptionConfirmer,
): void {
	if (!confirmers.has(options)) confirmers.set(options, confirm);
}

/**
 * The structural detector a `corrupt` first-party read corresponds to, inferred ONLY from what the
 * read itself fetched on its transaction (no extra statement): an extant target without a link
 * (`walk`), or a stored chain the bounded validation / enrolled-type check refuses (`chain`).
 * Any other `corrupt` (admission decode, membership/owner rows, H health, link without a physical
 * row) is not tagged and therefore never confirmed here.
 */
function structuralKind(
	graph: HierarchyReadRuntime["graph"],
	target: HierarchyRef,
	admission: HierarchyAdmissionRow | undefined | "malformed" | null,
	rows: readonly HierarchyLinkRow[] | undefined,
	physical: boolean | undefined,
): "walk" | "chain" | undefined {
	if (
		rows === undefined ||
		admission === null ||
		admission === undefined ||
		admission === "malformed"
	)
		return undefined;
	if (physical !== true) return undefined;
	if (rows.length === 0) return "walk";
	try {
		const chain = validateStoredChain(graph, target, rows);
		return chain.some((link) => !admission.enrolledTypes.includes(link.ref.type))
			? "chain"
			: undefined;
	} catch (error) {
		return isHierarchyUnavailableError(error) && error.reason === "corrupt" ? "chain" : undefined;
	}
}

/**
 * RC1: the closed read-origin predicate of a structural first read, computed from the rows that
 * read ALREADY fetched (no extra statement) and only when the qualified physical row was present:
 * `read-walk` (start link absent) or `read-chain` with the chain's exact first predicate.
 */
async function readOriginPredicate(
	kind: "walk" | "chain",
	graph: HierarchyReadRuntime["graph"],
	target: HierarchyRef,
	admission: HierarchyAdmissionRow,
	rows: readonly HierarchyLinkRow[],
): Promise<HierarchyReadOriginPredicate | undefined> {
	const start = Object.freeze({ type: target.type, id: target.id });
	if (kind === "walk") return Object.freeze({ kind: "read-walk" as const, start });
	const recorded = new Map(rows.map((row) => [JSON.stringify([row.type, row.id]), row]));
	const first = await firstChainPredicate(graph, admission.enrolledTypes, start, async (ref) =>
		recorded.get(JSON.stringify([ref.type, ref.id])),
	);
	return first === undefined
		? undefined
		: Object.freeze({ kind: "read-chain" as const, start, reason: first.reason, at: first.at });
}

/**
 * Runs one first-party inherited read with recording wrappers around the SAME session reads, and
 * tags a structural `corrupt` error object (rethrown immediately; nothing else happens here).
 */
async function taggedInheritedRead(
	options: object,
	session: InheritedReadSession,
	input: InheritedReadInput,
	run: (
		session: InheritedReadSession,
		targetExists: (() => Promise<boolean>) | undefined,
	) => Promise<InheritedRead | InheritedTargetMissing>,
	targetExists: (() => Promise<boolean>) | undefined,
): Promise<InheritedRead | InheritedTargetMissing> {
	let admission: HierarchyAdmissionRow | undefined | "malformed" | null = null;
	let rows: readonly HierarchyLinkRow[] | undefined;
	let physical: boolean | undefined;
	const recording: InheritedReadSession = {
		...session,
		async readAdmission(tenantId) {
			admission = await session.readAdmission(tenantId);
			return admission;
		},
		async readChain(tenantId, target, limit) {
			rows = await session.readChain(tenantId, target, limit);
			return rows;
		},
	};
	const exists =
		targetExists === undefined
			? undefined
			: async () => {
					physical = await targetExists();
					return physical;
				};
	try {
		return await run(recording, exists);
	} catch (error) {
		if (isHierarchyUnavailableError(error) && error.reason === "corrupt") {
			// Secondary bookkeeping only: a failure computing the read-origin predicate or inserting the
			// tag abandons tagging (no confirmation) and never replaces the ORIGINAL read error below.
			try {
				const kind = structuralKind(input.graph, input.target, admission, rows, physical);
				const predicate =
					kind === undefined ||
					rows === undefined ||
					typeof admission !== "object" ||
					admission === null
						? undefined
						: await readOriginPredicate(kind, input.graph, input.target, admission, rows);
				if (predicate !== undefined)
					corruptionTags.set(
						error,
						Object.freeze({ options, tenantId: input.tenantId, predicate }),
					);
			} catch {
				// Abandon tagging; the original error is rethrown unchanged.
			}
		}
		throw error;
	}
}

/**
 * Internal (the adapter's OUTER, adapter-owned `reads.ts` attempts only, after the retry helper has
 * REJECTED, i.e. its final transaction attempt has settled): consumes at most one tag recorded for
 * this exact error object and this adapter's options identity, and runs the registered same-capture
 * confirmation once in its own fresh transaction. Every confirmation failure is swallowed; the
 * caller rethrows the SAME original error object.
 */
export async function confirmAfterInheritedCorruption(
	options: object,
	error: unknown,
): Promise<void> {
	if (typeof error !== "object" || error === null) return;
	const tag = corruptionTags.get(error);
	if (tag === undefined || tag.options !== options) return;
	corruptionTags.delete(error);
	const confirm = confirmers.get(options);
	if (confirm === undefined) return;
	try {
		await confirm(tag.tenantId, tag.predicate, error);
	} catch {
		// R6 §7: a failed confirmation makes no quarantine claim; a later read re-detects.
	}
}

/** The single actor an inherited read resolves locally (Sharing passes exactly the actor). */
export function inheritedActor(subjects: readonly ResourceRef[] | undefined): ResourceRef {
	const actor = subjects?.length === 1 ? subjects[0] : undefined;
	if (!actor || typeof actor.type !== "string" || typeof actor.id !== "string")
		throw new HierarchyUnavailableError("identity_unavailable");
	return Object.freeze({ type: actor.type, id: actor.id });
}

/**
 * The served snapshot: the flat row/owner/target memberships the adapter already validated, with
 * the resource's ancestry replaced by the STORED chain (never the application's row mapping) and
 * the inherited evidence attached for projection.
 */
export function inheritedSnapshot(
	flat: SharingAccessSnapshot,
	read: InheritedRead,
	hierarchy: HierarchyReadRuntime,
): SharingAccessSnapshot {
	const target = read.snapshot.chain[0];
	if (
		!target ||
		target.ref.type !== flat.resource.ref.type ||
		target.ref.id !== flat.resource.ref.id
	)
		throw new HierarchyUnavailableError("corrupt");
	const resource = trustedResource(
		flat.resource.ref,
		read.snapshot.chain.slice(1).map((link) => link.ref),
		flat.resource.attributes,
	);
	if (!read.identity) throw new HierarchyUnavailableError("identity_unavailable");
	return attachInheritedEvidence(Object.freeze({ ...flat, resource }), {
		readPoint: read.readPoint,
		snapshot: read.snapshot,
		runtime: hierarchy,
		metadata: read.metadata,
		principal: read.identity.principal,
		expiryDependencies: read.identity.expiryDependencies,
	});
}

/* ------------------------------------------------------------------------------------------ */
/* C2 protected-admission port. Backend-private: never a package                               */
/* export, never an actor-facing result. One immutable construction capture per protected      */
/* adapter; every preliminary/write transaction proves CURRENT state from it.                   */
/* ------------------------------------------------------------------------------------------ */

/**
 * The construction identity the enrolled protected path consumes: the adapter's ONE inherited
 * read configuration (epoch, configuration generation, bootstrap provider, bound local resolver),
 * its first-party protocol-1 command issuer (the ONLY E/I fences), the bound control profile and
 * the qualified policy store the protected adapter's Sharing was built with. No clock, runtime,
 * provider or generic identity callback is captured or created here.
 */
export interface PostgresProtectedAdmission {
	/**
	 * The evaluating definition's inheritance binding (`sharing.inheritance/1`), from the protected
	 * write adapter's own Sharing instance; compared before any journal or target lookup.
	 */
	readonly runtimeInheritance: InheritanceBinding | undefined;
	readonly configuration: PostgresHierarchyReadConfiguration;
	readonly issuer: CommandLocalProjectionIssuer;
	readonly tables: HierarchyControlTableNames;
	readonly store: { readonly schema: string; readonly prefix: string };
}

/**
 * Captures the port for one adapter context and the protected adapter's qualified policy store.
 * `undefined` when this adapter has no inherited read configuration or no first-party protocol-1
 * issuer: an enrolled tenant is then refused `HIERARCHY_UNAVAILABLE (enrolled)`, exactly as before.
 */
export function capturePostgresProtectedAdmission(
	context: PostgresAdapterContext,
	policyStore: PolicyStore | undefined,
	runtimeInheritance?: InheritanceBinding,
): PostgresProtectedAdmission | undefined {
	const configuration = configurations.get(context.options);
	const issuer = configuration && bindings.get(configuration)?.commandIssuer;
	const tables = context.writerBarrier;
	const issuerId = qualifiedPolicyIssuer(policyStore);
	const store = issuerId === undefined ? undefined : decodeStoreId(issuerId);
	if (!configuration || !issuer || issuer.engine !== "postgres" || !tables || !store)
		return undefined;
	return Object.freeze({
		runtimeInheritance,
		configuration,
		issuer,
		tables,
		store: Object.freeze({ schema: store.schema, prefix: store.prefix }),
	});
}

/** The flat/enrolled route of one tenant in this transaction (lock-free probe; alias refused). */
export async function postgresProtectedRoute(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<"flat" | "enrolled"> {
	return (await postgresTenantEnrolled(context, transaction, tenantId)) ? "enrolled" : "flat";
}

/**
 * The no-lock admission/bootstrap gate (v3 common prefix; v4 in-write gate): `validateInheritedAdmission`
 * with the qualified SNAPSHOT provider and the bound bootstrap provider's `readInSnapshot`. No
 * identity, no G/T/E/I lock, no target read, no clock other than the session's read instant.
 */
/** Snapshot Gg, no row lock. Quarantine, corruption and a flat adapter's row refuse here. */
async function snapshotGraphHeld(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<boolean> {
	const graph = await observePostgresGroupGraph(context, transaction, tenantId);
	return graph.kind === "nested" && graph.row !== null;
}

async function protectedAdmissionGate(
	port: PostgresProtectedAdmission,
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	graphHeld?: boolean,
): Promise<void> {
	if (port.runtimeInheritance?.types.length && !port.configuration.inheritance)
		throw new HierarchyUnavailableError("policy_incompatible");
	if (canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId)
		throw noncanonicalTenantKey();
	// A write that already holds Gg passes that locked row. A read observes the snapshot, including
	// quarantine, and does not take a Gg lock.
	const held = graphHeld ?? (await snapshotGraphHeld(context, transaction, tenantId));
	await validateInheritedAdmission(
		postgresInheritedReadSession(transaction, port.tables, context.tenantSqlType),
		postgresQualifiedPolicyProvider(
			transaction,
			port.tables,
			{ schema: port.store.schema, tablePrefix: port.store.prefix },
			"snapshot",
		),
		{
			tenantId,
			authorityEpoch: port.configuration.authorityEpoch,
			configurationGeneration: port.configuration.configurationGeneration,
			bootstrap: postgresBootstrapSnapshot(port.configuration.bootstrap, transaction),
			...(held ? { graphHeld: true } : {}),
			...(port.configuration.inheritance === undefined
				? {}
				: {
						inheritanceBinding: {
							configured: port.configuration.inheritance,
							// A protected write without its Sharing instance's binding never matches.
							runtime: port.runtimeInheritance ?? { types: [], digest: "none" },
						},
					}),
		},
	);
}

/** Preliminary checked READ transaction: the gate before any journal lookup in that same snapshot. */
export function postgresProtectedReadGate(
	port: PostgresProtectedAdmission | undefined,
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<void> {
	if (!port) throw new HierarchyUnavailableError("enrolled");
	return protectedAdmissionGate(port, context, transaction, tenantId);
}

/** What the write prefix proved (opaque to callers; consumed only by the same transaction). */
export interface PostgresProtectedWriteProof {
	readonly admission: HierarchyAdmissionRow;
	/** H at the prefix: a transaction-local equality fence only, never receipt provenance. */
	readonly hierarchyRevision: string;
	/** Current admission type split. An inheriting type is a real enrolled route. */
	readonly kind: "enrolledNonInheriting" | "enrolledInheriting";
	/** Gg S taken after H and before the journal or target R. Flat when this adapter has no graph. */
	readonly graph: PostgresGraphAdmission;
}

const writeProofs = new WeakMap<
	object,
	{ readonly transaction: object; readonly tenantId: string }
>();

/**
 * The enrolled write prefix after T0 (v4 §1–2): B S, A S (active, captured epoch), exactly one
 * canonical H S row, Gg S when this adapter is graph-configured, then the admission/bootstrap
 * gate. Then the type split: a type outside the enrolled types is `not_enrolled`. An inheriting
 * enrolled type is classified, not refused. Runs before any journal lookup, managed validation
 * or target R.
 */
export async function postgresProtectedWritePrefix(
	port: PostgresProtectedAdmission | undefined,
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	structural = false,
): Promise<PostgresProtectedWriteProof> {
	if (!port) throw new HierarchyUnavailableError("enrolled");
	if (canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId)
		throw noncanonicalTenantKey();
	const admission = await requireAdmission(
		postgresHierarchySession(transaction, port.tables, context.tenantSqlType),
		tenantId,
		structural ? "update" : "share",
		{
			authorityEpoch: port.configuration.authorityEpoch,
			states: ["active"],
			// Floor 2 is accepted only by the gate below, after Gg S, and only when that lock
			// returned a row. Protocol-1 admission still refuses the floor on its own.
			deferProtocol: !structural,
		},
	);
	const hierarchyRevision = await postgresProtectedHierarchyRevision(
		port,
		transaction,
		tenantId,
		structural,
	);
	// B/A/H are held. Gg S is next, before the gate's protocol check and before any journal or R.
	const graph = structural
		? await observePostgresGroupGraph(context, transaction, tenantId)
		: await admitPostgresGroupGraph(context, transaction, tenantId);
	if (structural && graph.kind === "nested" && graph.row)
		throw new HierarchyUnavailableError("lineage_invalid");
	await protectedAdmissionGate(
		port,
		context,
		transaction,
		tenantId,
		graph.kind === "nested" && graph.row !== null,
	);
	const resourceType = context.descriptor.resourceType;
	if (!admission.enrolledTypes.includes(resourceType))
		throw new HierarchyUnavailableError("not_enrolled");
	const kind = admission.inheritingTypes.includes(resourceType)
		? ("enrolledInheriting" as const)
		: ("enrolledNonInheriting" as const);
	const proof = Object.freeze({ admission, hierarchyRevision, kind, graph });
	writeProofs.set(proof, Object.freeze({ transaction, tenantId }));
	return proof;
}

/** The proof must come from THIS adapter's prefix on THIS transaction for THIS tenant. */
export function requirePostgresProtectedWriteProof(
	proof: PostgresProtectedWriteProof,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): void {
	const bound = writeProofs.get(proof);
	if (!bound || bound.transaction !== transaction || bound.tenantId !== tenantId)
		throw new HierarchyUnavailableError("corrupt");
}

/** H S: exactly one admitted row with a canonical nonnegative revision (else tenant `corrupt`). */
export async function postgresProtectedHierarchyRevision(
	port: PostgresProtectedAdmission,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	structural = false,
): Promise<string> {
	const rows = await transaction.query<SqlRow>(
		`SELECT revision::text AS revision FROM ${quoteIdentifier(port.tables.hierarchyTenant)} WHERE tenant_id = $1 FOR ${structural ? "UPDATE" : "SHARE"}`,
		[tenantId],
	);
	const revision = rows.rows[0]?.revision;
	if (
		rows.rows.length !== 1 ||
		typeof revision !== "string" ||
		!/^(0|[1-9][0-9]{0,18})$/.test(revision)
	)
		throw new HierarchyUnavailableError("corrupt");
	return revision;
}

/**
 * The actor's complete local projection through the bound first-party protocol-1 issuer only
 * (`resolveQueryPrincipalInTransaction` → `captureLocalIdentity` → `validateProtocol1IssuerFacts`),
 * on THIS transaction at the captured instant. `undefined` is the closed (ineligible) denial.
 */
export async function resolvePostgresProtectedIdentity(
	port: PostgresProtectedAdmission,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	actor: ResourceRef,
	evaluatedAt: string,
	role: "actor" | "target" = "actor",
): Promise<LocalIdentityResolution | undefined> {
	const raw = await port.configuration.identity
		.resolveQueryPrincipalInTransaction({
			executor: transaction,
			tenantId,
			subject: actor,
			evaluatedAt,
		})
		.catch((error: unknown) =>
			localIdentityFailure(error, (value) => value instanceof ConsistencyUnavailableError),
		);
	const local = captureLocalIdentity(raw, tenantId, actor, evaluatedAt, role);
	if (local) validateProtocol1IssuerFacts(port.issuer, tenantId, local.principal, local.revisions);
	return local;
}

/** E/I: the issuer's OWN eligibility lock and fact fence over the resolved actor (never generic). */
export async function fencePostgresProtectedIdentity(
	port: PostgresProtectedAdmission,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	local: LocalIdentityResolution,
): Promise<void> {
	const fences = port.issuer.fences as unknown as PostgresProjectionFences;
	if (
		(await fences.lockEligibleSubjects({
			executor: transaction,
			tenantId,
			subjects: [local.principal.subject],
		})) !== true
	)
		throw new HierarchyUnavailableError("identity_unavailable");
	const facts = local.principal.authorizationFacts ?? [];
	if (
		facts.length > 0 &&
		(await fences.revalidateAuthorizationFacts({ executor: transaction, tenantId, facts })) !== true
	)
		throw new HierarchyUnavailableError("identity_unavailable");
}
