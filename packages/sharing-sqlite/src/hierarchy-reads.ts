import { type ResourceRef, trustedResource } from "@rolebook/core";
/**
 * SQLite adapter side of the R6 inherited read (see the PostgreSQL twin): an enrolled tenant's
 * decision read is served from the registered hierarchy at the read transaction's one read point,
 * compared with the evaluating runtime Sharing passed, the admission receipt and the configured
 * epoch/configuration generation. Flat tenants are untouched; enrolled writers are served only by the owning writer
 * (`hierarchy-mutations.ts`) on the sentinel's transaction.
 *
 * Readiness gate: an adapter serves inherited reads only after `configureSqliteAdapterHierarchyReads`
 * bound it, which applications reach only through the public `enableSqliteInheritedReads`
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
import { getSqliteAdapterAuthority, type SqliteSharingAdapter } from "./adapter.js";
import type { SqliteAuthorizationFactFence, SqliteEligibilityFence } from "./eligibility.js";
import {
	admitSqliteGroupGraph,
	observeSqliteGroupGraph,
	qualifySqliteGraphPrincipal,
	type SqliteGraphAdmission,
} from "./group-graph-fence.js";
import { sqliteGroupGraphPresent } from "./group-graph-sql.js";
import {
	bindSqliteBootstrapRelations,
	isSqliteBootstrapIntegrity,
	type SqliteBootstrapIntegrity,
	sqliteBootstrapSnapshot,
} from "./hierarchy-bootstrap.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	flatReadProbe,
	sqliteHierarchySession,
	sqliteInheritedReadSession,
} from "./hierarchy-store.js";
import {
	sqliteLocalProjectionIssuer,
	sqliteLocalProjectionRelation,
} from "./local-identity-projection.js";
import { sqliteQualifiedPolicyProvider } from "./policy-catalog.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

export interface SqliteHierarchyReadConfiguration {
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	/** REQUIRED: the complete transaction-local identity projection (see the PostgreSQL twin). */
	readonly identity: QueryIdentityResolver<ParameterizedSqliteExecutor>;
	/** The SAME projection's writer fences, required by the held command facade (see PG twin). */
	readonly fences?: SqliteProjectionFences;
	/** REQUIRED: the profile's ONE first-party bootstrap integrity provider (see the PG twin). */
	readonly bootstrap: SqliteBootstrapIntegrity;
	/**
	 * Set only by the public `enable…InheritedReads`: the opted-in types and role mapping of the
	 * definition the deployment was enabled with (`sharing.inheritance/1`). Every inherited read then
	 * requires the evaluating runtime and the admission to agree with it.
	 */
	readonly inheritance?: InheritanceBinding;
}

export interface SqliteProjectionFences {
	readonly lockEligibleSubjects: SqliteEligibilityFence;
	readonly revalidateAuthorizationFacts: SqliteAuthorizationFactFence;
}

export interface SqliteHierarchyReadBinding {
	readonly identitySource: object;
	readonly fences: SqliteProjectionFences | undefined;
	/** Present only for a registered first-party local projection (protocol-1 commands). */
	readonly commandIssuer: CommandLocalProjectionIssuer | undefined;
}

const bindings = new WeakMap<SqliteHierarchyReadConfiguration, SqliteHierarchyReadBinding>();

export function sqliteHierarchyReadBinding(
	configuration: SqliteHierarchyReadConfiguration,
): SqliteHierarchyReadBinding | undefined {
	return bindings.get(configuration);
}

// Keyed by the adapter's captured options object (stable across context copies).
const configurations = new WeakMap<object, SqliteHierarchyReadConfiguration>();

/** Internal readiness gate by adapter (first-party adapter objects only). */
export function configureSqliteAdapterHierarchyReads(
	adapter: SqliteSharingAdapter,
	configuration: SqliteHierarchyReadConfiguration,
): void {
	const context = getSqliteAdapterAuthority(adapter);
	if (!context) throw new TypeError("Expected an original SQLite sharing adapter");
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
	let fences: SqliteProjectionFences | undefined;
	if (rawFences !== undefined) {
		const lock = (rawFences as { lockEligibleSubjects?: unknown } | null)?.lockEligibleSubjects;
		const facts = (rawFences as { revalidateAuthorizationFacts?: unknown } | null)
			?.revalidateAuthorizationFacts;
		if (typeof lock !== "function" || typeof facts !== "function")
			throw new TypeError("Invalid hierarchy read configuration");
		fences = Object.freeze({
			lockEligibleSubjects: lock as SqliteProjectionFences["lockEligibleSubjects"],
			revalidateAuthorizationFacts: facts as SqliteProjectionFences["revalidateAuthorizationFacts"],
		});
	}
	if (configurations.has(context.options))
		throw new TypeError("Hierarchy reads already configured");
	const bootstrap: unknown = configuration?.bootstrap;
	if (!isSqliteBootstrapIntegrity(bootstrap))
		throw new TypeError("Hierarchy reads need the profile's first-party bootstrap provider");
	bindSqliteBootstrapRelations(bootstrap, context.writerBarrier.profileId, [
		context.resourceTable,
		context.ownerTable,
		context.memberTable,
		context.invitationTable,
		context.idempotencyTable,
		context.auditTable,
		context.lifecycleTable,
		context.revisionFloorTable,
		...(sqliteLocalProjectionRelation(identity) === undefined
			? []
			: [sqliteLocalProjectionRelation(identity) as string]),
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
	const captured: SqliteHierarchyReadConfiguration = Object.freeze({
		...(inheritance === undefined ? {} : { inheritance }),
		bootstrap,
		authorityEpoch,
		configurationGeneration,
		identity: Object.freeze({
			resolveQueryPrincipalInTransaction: (
				resolve as QueryIdentityResolver<ParameterizedSqliteExecutor>["resolveQueryPrincipalInTransaction"]
			).bind(identity),
		}) as QueryIdentityResolver<ParameterizedSqliteExecutor>,
	});
	bindings.set(
		captured,
		Object.freeze({
			identitySource: identity as object,
			fences,
			// Only a first-party projection's exact identity object carries a command issuer.
			commandIssuer: sqliteLocalProjectionIssuer(identity),
		}),
	);
	configurations.set(context.options, captured);
}

/** The configuration bound to this adapter context, if inherited reads are enabled. */
export function sqliteHierarchyReadConfiguration(
	context: SqliteAdapterContext,
): SqliteHierarchyReadConfiguration | undefined {
	return configurations.get(context.options);
}

/**
 * The actor's complete local projection on THIS transaction at `evaluatedAt` (see the PostgreSQL
 * twin): malformed or missing is `identity_unavailable`, well-formed ineligible is undefined.
 */
export async function resolveSqliteLocalIdentity(
	configuration: SqliteHierarchyReadConfiguration,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	actor: ResourceRef,
	evaluatedAt: string,
): Promise<LocalIdentityResolution | undefined> {
	return (
		await resolveSqliteLocalIdentityOnce(configuration, transaction, tenantId, actor, evaluatedAt)
	).local;
}

/**
 * Resolved ONCE per authoritative transaction AND captured configuration (see the PostgreSQL
 * twin): keyed by the transaction object, then the frozen configuration object, then
 * tenant/actor/instant. Two adapters with distinct local resolvers never share a resolution.
 */
export function resolveSqliteLocalIdentityOnce(
	configuration: SqliteHierarchyReadConfiguration,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	actor: ResourceRef,
	evaluatedAt: string,
): Promise<{ readonly raw: unknown; readonly local: LocalIdentityResolution | undefined }> {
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
async function observedSqliteGraphHold(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<boolean> {
	const tables = context.writerBarrier;
	if (!tables) return false;
	const present = await sqliteGroupGraphPresent(transaction, tables, tenantId);
	if (!context.options.groupGraph) {
		if (present) throw new HierarchyUnavailableError("profile_mismatch");
		return false;
	}
	return present;
}

const resolutions = new WeakMap<
	object,
	WeakMap<
		SqliteHierarchyReadConfiguration,
		Map<
			string,
			Promise<{ readonly raw: unknown; readonly local: LocalIdentityResolution | undefined }>
		>
	>
>();

/**
 * A strict page of an ENROLLED tenant, in its snapshot, before the actor's identity is resolved
 * (see the PostgreSQL twin): configuration present (else `enrolled`), a qualified `main`
 * issuer, and the runtime-independent admission prefix at the page's instant.
 */
export function validateSqlitePageAdmission(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	policyStore: PolicyStore | undefined,
	tenantId: string,
	instant: string,
	readPointLabel: string,
	/** The evaluating runtime's binding (`pageInheritance(input)`), when the page has one. */
	runtimeInheritance?: InheritanceBinding,
): Promise<SqliteHierarchyReadConfiguration> {
	return validateSqliteAdmissionFor(
		context,
		transaction,
		qualifiedPolicyIssuer(policyStore),
		tenantId,
		instant,
		readPointLabel,
		runtimeInheritance,
	);
}

async function validateSqliteAdmissionFor(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	issuer: string | undefined,
	tenantId: string,
	instant: string,
	readPointLabel: string,
	runtimeInheritance: InheritanceBinding | undefined,
	runtime?: HierarchyReadRuntime["runtime"],
): Promise<SqliteHierarchyReadConfiguration> {
	const configuration = configurations.get(context.options);
	if (configuration === undefined) throw new HierarchyUnavailableError("enrolled");
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	if (store === undefined || store.schema !== "main")
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	const tables = context.writerBarrier;
	const graphHeld = await observedSqliteGraphHold(context, transaction, tenantId);
	await validateInheritedAdmission(
		sqliteInheritedReadSession(transaction, tables, instant, readPointLabel),
		sqliteQualifiedPolicyProvider(transaction, tables, { tablePrefix: store.prefix }, "snapshot"),
		{
			tenantId,
			...(runtime ? { runtime } : {}),
			authorityEpoch: configuration.authorityEpoch,
			configurationGeneration: configuration.configurationGeneration,
			bootstrap: sqliteBootstrapSnapshot(configuration.bootstrap, transaction),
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

/**
 * A named-query page on an enrolled tenant, before any candidate is scanned (see the PostgreSQL
 * twin): the strict page's admission prefix against the evaluating runtime's issuer and binding;
 * without an evaluating runtime the tenant is refused `enrolled`, as hydration would refuse it.
 */
export async function validateSqliteQueryAdmission(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	hierarchy: HierarchyReadRuntime | undefined,
	instant: string,
): Promise<void> {
	if (hierarchy === undefined) throw new HierarchyUnavailableError("enrolled");
	await validateSqliteAdmissionFor(
		context,
		transaction,
		hierarchy.runtime.policyIssuer,
		tenantId,
		instant,
		`sqlite-query:${crypto.randomUUID()}`,
		hierarchy.inheritance,
		hierarchy.runtime,
	);
}

/**
 * Whether the flat probe refused the read because its tenant is enrolled. An error that throws when
 * it is read (a proxy) is the driver's own, which the caller passes on.
 */
function refusedAsEnrolled(error: unknown): boolean {
	try {
		return isHierarchyUnavailableError(error) && error.reason === "enrolled";
	} catch {
		return false;
	}
}

/** Whether this tenant's hierarchy enrollment has started (profile binding validated first). */
export async function sqliteTenantEnrolled(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<boolean> {
	try {
		await flatReadProbe(context, transaction, tenantId);
		return false;
	} catch (error) {
		if (refusedAsEnrolled(error)) return true;
		throw error;
	}
}

export type SqliteReadMode =
	| { readonly kind: "flat" }
	| {
			readonly kind: "inherited";
			readonly hierarchy: HierarchyReadRuntime;
			readonly configuration: SqliteHierarchyReadConfiguration;
			/** One opaque label for this transaction attempt (see `sqliteInheritedReadSession`). */
			readonly readPointLabel: string;
	  };

/** The R6 read prefix; an enrolled tenant is served inherited only with a runtime and the gate. */
export async function sqliteReadMode(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<SqliteReadMode> {
	try {
		await flatReadProbe(context, transaction, tenantId);
		return { kind: "flat" };
	} catch (error) {
		const configuration = configurations.get(context.options);
		if (!refusedAsEnrolled(error) || hierarchy === undefined || configuration === undefined)
			throw error;
		return {
			kind: "inherited",
			hierarchy,
			configuration,
			readPointLabel: `sqlite-attempt:${crypto.randomUUID()}`,
		};
	}
}

/**
 * B2 (see the PostgreSQL twin): physical existence first — a physically absent target is
 * `InheritedTargetMissing` (ordinary not-found) after tenant health and identity; an extant
 * link-less target is `corrupt`. `targetExists` undefined ⇒ the strict read (page hydration).
 */
export async function sqliteInheritedTargetRead(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	mode: Extract<SqliteReadMode, { kind: "inherited" }>,
	tenantId: string,
	resourceId: string,
	instant: string,
	actor: ResourceRef,
	targetExists: (() => Promise<boolean>) | undefined,
	pageLabel?: string,
	/** `describeAccess` only: every subject's chain memberships (bounded). */
	memberSelection?: "all",
	/**
	 * Called once the issuer is accepted. A batch supplies its own to serve every target of one
	 * attempt from one session.
	 */
	openSession: () => InheritedReadSession = () =>
		sqliteInheritedReadSession(
			transaction,
			context.writerBarrier,
			instant,
			pageLabel ?? mode.readPointLabel,
		),
): Promise<InheritedRead | InheritedTargetMissing> {
	const issuer = mode.hierarchy.runtime.policyIssuer;
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	if (store === undefined || store.schema !== "main")
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	const tables = context.writerBarrier;
	const session = openSession();
	const provider = sqliteQualifiedPolicyProvider(
		transaction,
		tables,
		{ tablePrefix: store.prefix },
		"snapshot",
	);
	const graphHeld = await observedSqliteGraphHold(context, transaction, tenantId);
	const input: InheritedReadInput = {
		tenantId,
		authorityEpoch: mode.configuration.authorityEpoch,
		configurationGeneration: mode.configuration.configurationGeneration,
		target: { type: context.descriptor.resourceType, id: resourceId },
		graph: mode.hierarchy.graph,
		runtime: mode.hierarchy.runtime,
		identity: (evaluatedAt) =>
			resolveSqliteLocalIdentity(mode.configuration, transaction, tenantId, actor, evaluatedAt),
		qualifyIdentity: async (local) => {
			const principal = await qualifySqliteGraphPrincipal(
				context,
				transaction,
				tenantId,
				local.principal,
			);
			return principal === local.principal ? local : { ...local, principal };
		},
		bootstrap: sqliteBootstrapSnapshot(mode.configuration.bootstrap, transaction),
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

/** The served snapshot: stored chain as ancestry, inherited evidence attached. */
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
/* C2 protected-admission port (PostgreSQL twin). Backend-private.                            */
/* ------------------------------------------------------------------------------------------ */

/** The construction identity the enrolled protected path consumes (see the PostgreSQL twin). */
export interface SqliteProtectedAdmission {
	/**
	 * The evaluating definition's inheritance binding (`sharing.inheritance/1`), from the protected
	 * write adapter's own Sharing instance; compared before any journal or target lookup.
	 */
	readonly runtimeInheritance: InheritanceBinding | undefined;
	readonly configuration: SqliteHierarchyReadConfiguration;
	readonly issuer: CommandLocalProjectionIssuer;
	readonly tables: HierarchyControlTableNames;
	readonly store: { readonly prefix: string };
}

/** `undefined` without an inherited read configuration or a first-party protocol-1 issuer. */
export function captureSqliteProtectedAdmission(
	context: SqliteAdapterContext,
	policyStore: PolicyStore | undefined,
	runtimeInheritance?: InheritanceBinding,
): SqliteProtectedAdmission | undefined {
	const configuration = configurations.get(context.options);
	const issuer = configuration && bindings.get(configuration)?.commandIssuer;
	const issuerId = qualifiedPolicyIssuer(policyStore);
	const store = issuerId === undefined ? undefined : decodeStoreId(issuerId);
	if (!configuration || !issuer || issuer.engine !== "sqlite" || !store || store.schema !== "main")
		return undefined;
	return Object.freeze({
		runtimeInheritance,
		configuration,
		issuer,
		tables: context.writerBarrier,
		store: Object.freeze({ prefix: store.prefix }),
	});
}

/** The flat/enrolled route of one tenant in this transaction (lock-free probe). */
export async function sqliteProtectedRoute(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<"flat" | "enrolled"> {
	return (await sqliteTenantEnrolled(context, transaction, tenantId)) ? "enrolled" : "flat";
}

/** Snapshot Gg. Quarantine, corruption and a flat adapter's row refuse here. No row lock. */
async function snapshotGraphHeld(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<boolean> {
	const graph = await observeSqliteGroupGraph(context, transaction, tenantId);
	return graph.kind === "nested" && graph.row !== null;
}

/** The no-lock admission/bootstrap gate: SNAPSHOT provider and bootstrap `readInSnapshot`. */
async function protectedAdmissionGate(
	port: SqliteProtectedAdmission,
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	graphHeld?: boolean,
): Promise<void> {
	if (port.runtimeInheritance?.types.length && !port.configuration.inheritance)
		throw new HierarchyUnavailableError("policy_incompatible");
	const held = graphHeld ?? (await snapshotGraphHeld(context, transaction, tenantId));
	await validateInheritedAdmission(
		sqliteInheritedReadSession(transaction, port.tables),
		sqliteQualifiedPolicyProvider(
			transaction,
			port.tables,
			{ tablePrefix: port.store.prefix },
			"snapshot",
		),
		{
			tenantId,
			authorityEpoch: port.configuration.authorityEpoch,
			configurationGeneration: port.configuration.configurationGeneration,
			bootstrap: sqliteBootstrapSnapshot(port.configuration.bootstrap, transaction),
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

/** Preliminary checked READ transaction: the gate before any journal lookup in that snapshot. */
export function sqliteProtectedReadGate(
	port: SqliteProtectedAdmission | undefined,
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<void> {
	if (!port) throw new HierarchyUnavailableError("enrolled");
	return protectedAdmissionGate(port, context, transaction, tenantId);
}

/** What the write prefix proved (consumed only by the same transaction). */
export interface SqliteProtectedWriteProof {
	readonly admission: HierarchyAdmissionRow;
	/** H at the prefix: a transaction-local equality fence only, never receipt provenance. */
	readonly hierarchyRevision: string;
	/** Current admission type split. An inheriting type is a real enrolled route. */
	readonly kind: "enrolledNonInheriting" | "enrolledInheriting";
	/** Gg read after H and before the journal or target. Flat when this adapter has no graph. */
	readonly graph: SqliteGraphAdmission;
}

const writeProofs = new WeakMap<
	object,
	{ readonly transaction: object; readonly tenantId: string }
>();

/**
 * The enrolled write prefix after T0 (see the PostgreSQL twin): B, A (active, captured epoch),
 * exactly one canonical H row, Gg when this adapter is graph-configured, the admission gate,
 * then the type split.
 */
export async function sqliteProtectedWritePrefix(
	port: SqliteProtectedAdmission | undefined,
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	structural = false,
): Promise<SqliteProtectedWriteProof> {
	if (!port) throw new HierarchyUnavailableError("enrolled");
	const admission = await requireAdmission(
		sqliteHierarchySession(transaction, port.tables),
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
	const hierarchyRevision = await sqliteProtectedHierarchyRevision(port, transaction, tenantId);
	const graph = structural
		? await observeSqliteGroupGraph(context, transaction, tenantId)
		: await admitSqliteGroupGraph(context, transaction, tenantId);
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
export function requireSqliteProtectedWriteProof(
	proof: SqliteProtectedWriteProof,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): void {
	const bound = writeProofs.get(proof);
	if (!bound || bound.transaction !== transaction || bound.tenantId !== tenantId)
		throw new HierarchyUnavailableError("corrupt");
}

/** H: exactly one admitted row with a canonical nonnegative INTEGER revision (else `corrupt`). */
export async function sqliteProtectedHierarchyRevision(
	port: SqliteProtectedAdmission,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<string> {
	const rows = await transaction.query<SqlRow>(
		`SELECT CAST(revision AS TEXT) AS revision, typeof(revision) AS kind FROM ${quoteIdentifier(["main", port.tables.hierarchyTenant])} WHERE tenant_id = ?`,
		[tenantId],
	);
	const revision = rows.rows[0]?.revision;
	if (
		rows.rows.length !== 1 ||
		rows.rows[0]?.kind !== "integer" ||
		typeof revision !== "string" ||
		!/^(0|[1-9][0-9]{0,18})$/.test(revision)
	)
		throw new HierarchyUnavailableError("corrupt");
	return revision;
}

/** The actor through the bound first-party protocol-1 issuer only (see the PostgreSQL twin). */
export async function resolveSqliteProtectedIdentity(
	port: SqliteProtectedAdmission,
	transaction: ParameterizedSqliteExecutor,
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

/** E/I: the issuer's OWN eligibility lock and fact fence over the resolved actor. */
export async function fenceSqliteProtectedIdentity(
	port: SqliteProtectedAdmission,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	local: LocalIdentityResolution,
): Promise<void> {
	const fences = port.issuer.fences as unknown as SqliteProjectionFences;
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
