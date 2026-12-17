import type { ResourceRef } from "@rolebook/core";
/**
 * PostgreSQL strict listing pages (ROLEBOOK-33): the backend half of
 * `SharingAdapter.runConsistentPage`, bound to the adapter's own context when the adapter is
 * created. One page is one SERIALIZABLE READ ONLY transaction on one connection of the checked
 * `createPgExecutor` pool (`openPgReadPageLease`: isolation and read-only verified inside,
 * statements sequential and bounded by the page's remaining time, abort discards the connection,
 * no retry). Inside it, in order:
 *
 * 1. `evaluatedAt` = `transaction_timestamp()` truncated to milliseconds, which precedes the
 *    snapshot point; every expiry comparison of the page uses it;
 * 2. the actor's complete local identity projection, through the attested resolver, and the
 *    adapter's own tenant eligibility authority (`lockEligibleSubjects`) through its read-only
 *    equivalent — the same check every ordinary read makes, so a page never lists for an actor
 *    `authorize()` would refuse as ineligible;
 * 3. the versioned policy pointer, version and tenant roles, through the original policy store;
 * 4. the adapter's own candidate SQL and named-query hydration (strict: a missing, duplicated or
 *    undecodable row throws), memberships filtered live at `evaluatedAt` in SQL;
 * 5. the seal: one statement reads `clock_timestamp()` once and checks, at microsecond precision
 *    in SQL, every identity expiry and the expiry of every live membership projected for the
 *    requesting principals on every examined resource, allow and deny alike.
 *
 * Capability bounds: the checked executor and supported listing columns. Named queries
 * have their own narrower construction checks.
 */
import {
	ConsistencyUnavailableError,
	type ConsistentPage,
	InvalidCursorError,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	type CapturedPageInput,
	HierarchyUnavailableError,
	isHierarchyUnavailableError,
	type PageBackend,
	type PageBackendSession,
	type PageDeadline,
	pageUnavailable,
	type QueryIdentityResolver,
	pageInheritance,
} from "@rolebook/sharing/internal/transaction-runtime";
import { readPostgresAuthorizationClock } from "./authorization-clock.js";
import { type PostgresEligibilityReader, readOnlyEligibilityOf } from "./eligibility.js";
import { PolicyStoreRowError, PostgresSharingRowError } from "./errors.js";
import {
	qualifyPostgresGraphPrincipal,
	qualifyPostgresResolvedPrincipal,
} from "./group-graph-fence.js";
import {
	postgresHierarchyReadConfiguration,
	postgresTenantEnrolled,
	resolvePostgresLocalIdentityOnce,
	validatePostgresPageAdmission,
} from "./hierarchy-reads.js";
import {
	boundAdapter,
	requireBoundInvocation,
	refuseUnsupportedBoundRoute,
	readAndClearBoundScope,
} from "./membership-bridge.js";
import { pageKey, supportsListingKeys } from "./page-keys.js";
import {
	isCheckedPgExecutor,
	openPgReadPageLease,
	PostgresTransactionRolledBackError,
} from "./pg-executor.js";
import { getPostgresPolicyAuthority, type PostgresPolicyAuthority } from "./policy-store.js";
import { listCandidatesInTransaction, readQueryAccessBatchInTransaction } from "./reads.js";
import {
	type ParameterizedSqlExecutor,
	safeInstanceOf,
	type SerializablePostgresTransaction,
} from "./sql.js";
import { assertBoundGraphAbsent } from "./statements.js";
import type { PostgresAdapterContext } from "./statements.js";
import { requireTenantKey } from "./tenant-key-codec.js";

// Only an original page from this adapter can supply the query used for an authorized key read.
const pageTransactions = new WeakMap<
	ConsistentPage,
	{
		readonly context: PostgresAdapterContext;
		readonly query: ParameterizedSqlExecutor["query"];
		readonly signal: AbortSignal;
	}
>();

export function postgresPageQuery(
	page: ConsistentPage,
	context: PostgresAdapterContext,
): { query: ParameterizedSqlExecutor["query"]; signal: AbortSignal } {
	const binding = pageTransactions.get(page);
	if (!binding || binding.context !== context) return pageUnavailable("capability_missing");
	if (binding.signal.aborted) return pageUnavailable("session_expired");
	return binding;
}

/**
 * Strict listing identity for a PostgreSQL adapter. `source` is the exact identity adapter object
 * the sharing instance was created with; `resolver` reads that identity's complete local
 * projection through the page transaction (`createPostgresLocalIdentityProjection().identity`).
 * Supplying both is the application's attestation that `source` answers from exactly that
 * projection: Rolebook checks that the sharing instance's identity is this `source` object, not
 * what a remote provider behind it would answer.
 */
export interface PostgresPageIdentity {
	readonly source: TenantIdentityAdapter;
	readonly resolver: QueryIdentityResolver<ParameterizedSqlExecutor>;
}

interface CapturedPageIdentity {
	readonly source: object;
	readonly resolve: QueryIdentityResolver<ParameterizedSqlExecutor>["resolveQueryPrincipalInTransaction"];
}

/** Capture `pageIdentity` once at adapter creation; a malformed one is a configuration error. */
export function capturePostgresPageIdentity(value: unknown): CapturedPageIdentity | undefined {
	if (value === undefined) return undefined;
	const source = (value as { source?: unknown } | null)?.source;
	const resolver = (value as { resolver?: unknown } | null)?.resolver;
	const method = (resolver as { resolveQueryPrincipalInTransaction?: unknown } | null)
		?.resolveQueryPrincipalInTransaction;
	if (
		source === null ||
		typeof source !== "object" ||
		resolver === null ||
		typeof resolver !== "object" ||
		typeof method !== "function"
	)
		throw new TypeError(
			"pageIdentity must name the sharing identity adapter (source) and its local projection resolver",
		);
	return Object.freeze({
		source,
		resolve: (method as CapturedPageIdentity["resolve"]).bind(resolver),
	});
}

/**
 * One statement, one advancing database clock reading (`clock_timestamp()`, materialized once):
 * lifetime, then every live dependency, compared at microsecond precision in SQL.
 */
function sealStatement({
	memberTable,
	tenantSqlType,
	resourceSqlType,
}: PostgresAdapterContext): string {
	const tenant = pageKey(tenantSqlType);
	const resource = pageKey(resourceSqlType);
	return `WITH seal AS MATERIALIZED (SELECT clock_timestamp() AS at)
SELECT seal.at AS sealed_at,
 seal.at >= CAST($1 AS timestamptz)
  AND seal.at < CAST($1 AS timestamptz) + (CAST($2 AS integer) * interval '1 millisecond') AS within_lifetime,
 NOT EXISTS (SELECT 1 FROM unnest(CAST($3 AS text[])) AS dependency(at)
  WHERE CAST(dependency.at AS timestamptz) > CAST($1 AS timestamptz)
   AND CAST(dependency.at AS timestamptz) <= seal.at)
 AND NOT EXISTS (SELECT 1 FROM unnest(CAST($4 AS text[])) AS dependency(at)
  WHERE CAST(dependency.at AS timestamptz) <= seal.at)
 AND NOT EXISTS (SELECT 1 FROM ${memberTable} AS membership
  WHERE membership.tenant_id = ${tenant.scalar(5)} AND membership.resource_id = ANY(${resource.array(6)})
   AND (membership.subject_type, membership.subject_id) IN (
    SELECT principal.subject_type, principal.subject_id
    FROM unnest(CAST($7 AS text[]), CAST($8 AS text[])) AS principal(subject_type, subject_id))
   AND membership.expires_at > CAST($1 AS timestamptz)
   AND membership.expires_at <= seal.at) AS unexpired
FROM seal`;
}

/** SQLSTATE of a driver error, following an ORM's `cause` chain a few links. */
function sqlState(error: unknown): string | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
		current = (current as { cause?: unknown }).cause;
	}
	return undefined;
}

/** Exactly a `TypeError`, not a subclass; a value that cannot be inspected is not one. */
function exactTypeError(error: unknown): boolean {
	try {
		return error instanceof Error && error.constructor === TypeError;
	} catch {
		return false;
	}
}

/** Whether a caller's or hook's failure is evidence the page may answer as unavailable. */
function evidenceFailure(error: unknown): boolean {
	return safeInstanceOf(error, ConsistencyUnavailableError) || safeInstanceOf(error, TypeError);
}

export function postgresPageBackend(
	context: PostgresAdapterContext,
	pageIdentity: CapturedPageIdentity | undefined,
): PageBackend {
	// Strict pages judge expiry by the database clock only (spec §4). An adapter `clock` option,
	// a test seam for ordinary reads, never selects live memberships for a strict page.
	const seal = sealStatement(context);
	// Every ordinary read fences the actor through `lockEligibleSubjects`; a strict page must prove
	// the same authority in its snapshot. `FOR SHARE` cannot run READ ONLY, so it reads the
	// read-only equivalent: configured explicitly, or carried by a first-party fence. Without one
	// no page can be proved.
	const eligibility: unknown =
		context.options.readEligibleSubjects ??
		readOnlyEligibilityOf(context.options.lockEligibleSubjects);
	const policyAuthority = (input: CapturedPageInput): PostgresPolicyAuthority | undefined => {
		if (input.policyStore === undefined) return undefined;
		let authority: PostgresPolicyAuthority;
		try {
			authority = getPostgresPolicyAuthority(input.policyStore);
		} catch {
			return pageUnavailable("policy_evidence_missing");
		}
		// The policy must be read through the page's own transaction: same executor, same database.
		if (authority.executor !== context.sql) pageUnavailable("policy_evidence_missing");
		return authority;
	};
	return Object.freeze({
		microsecondInstants: true,
		prepare(input: CapturedPageInput) {
			requireBoundInvocation(context);
			if (
				boundAdapter(context) &&
				(!pageIdentity ||
					pageIdentity.source !== input.identity ||
					typeof eligibility !== "function" ||
					!isCheckedPgExecutor(context.sql))
			)
				refuseUnsupportedBoundRoute(context);
			if (!isCheckedPgExecutor(context.sql) || !supportsListingKeys(context))
				pageUnavailable("capability_missing");
			// A UUID alias must never address canonical storage under a different identity,
			// policy, hierarchy or cursor key. Check before opening the identity bracket.
			if (context.tenantSqlType === "uuid") requireTenantKey(input.tenantId, "uuid");
			if (typeof eligibility !== "function") pageUnavailable("identity_evidence_missing");
			policyAuthority(input);
			return {
				// An adapter configured for inherited reads always resolves identity in the snapshot:
				// an enrolled tenant's page must never be bracketed by the generic callback.
				identityInSnapshot:
					(pageIdentity !== undefined && pageIdentity.source === input.identity) ||
					postgresHierarchyReadConfiguration(context) !== undefined,
			};
		},
		open(input: CapturedPageInput, deadline: PageDeadline): PageBackendSession {
			requireBoundInvocation(context);
			const lease = openPgReadPageLease(context.sql, { remainingMs: deadline.remainingMs });
			if (!lease) return pageUnavailable("capability_missing");
			const policy = policyAuthority(input);
			const attested =
				pageIdentity !== undefined && pageIdentity.source === input.identity
					? pageIdentity
					: undefined;
			const hierarchyReads = postgresHierarchyReadConfiguration(context);
			let transaction: SerializablePostgresTransaction | undefined;
			let evaluatedAt: string | undefined;
			const examined = new Set<string>();
			const principals = new Map<string, ResourceRef>();
			const keyProgress: { expectedFirst?: string } = {};
			const tx = () => transaction ?? pageUnavailable("snapshot_unavailable");
			const candidates = async (
				request: Parameters<PageBackendSession["listCandidates"]>[0],
				keys?: Parameters<typeof listCandidatesInTransaction>[2],
			) => {
				try {
					return await listCandidatesInTransaction({ ...context, sql: tx() }, request, keys, true);
				} catch (error) {
					// A stored candidate ID that cannot be issued as a cursor is corrupt examined data.
					if (exactTypeError(error))
						throw new ConsistencyUnavailableError("dependency_unavailable");
					throw error;
				}
			};
			return {
				qualifyBracketedPrincipal: (principal) =>
					qualifyPostgresGraphPrincipal(context, tx(), input.tenantId, principal),
				bindPage(page) {
					const current = tx();
					pageTransactions.set(page, {
						context,
						query: current.query.bind(current),
						signal: deadline.signal,
					});
					return () => pageTransactions.delete(page);
				},
				async begin() {
					transaction = await lease.begin();
					// The first statement after the verified BEGIN, before every authority read:
					// `transaction_timestamp()`, which precedes the snapshot point.
					evaluatedAt = (await readPostgresAuthorizationClock(transaction)).evaluatedAt;
					// The attested projection read through the page transaction. A row it cannot decode
					// (or a resolver that is not one) is missing identity evidence; a database failure
					// while reading it is the snapshot's (classified below).
					// Enrollment first, from the raw actor: an enrolled tenant's page principal is ONLY the
					// complete local projection bound for inherited reads (missing/malformed:
					// identity_unavailable), never the attested generic source or a bracket.
					// Every first-party page routes first; an enrolled tenant is validated (configuration,
					// admission, receipt, policy fences) BEFORE any identity is resolved.
					const enrolled = await postgresTenantEnrolled(context, transaction, input.tenantId);
					if (enrolled) refuseUnsupportedBoundRoute(context);
					await assertBoundGraphAbsent(context, transaction, input.tenantId);
					// The documented page contract (adapters enabled through `enable…InheritedReads`): an enrolled
					// page is served only to the Sharing instance whose
					// identity adapter is this adapter's `pageIdentity.source` (the local projection alone would
					// serve any instance over the same store).
					if (enrolled && attested === undefined && hierarchyReads?.inheritance !== undefined)
						pageUnavailable("identity_evidence_missing");
					if (enrolled)
						await validatePostgresPageAdmission(
							context,
							transaction,
							input.policyStore,
							input.tenantId,
							pageInheritance(input),
						);
					const identity: Pick<NonNullable<typeof attested>, "resolve"> | undefined =
						enrolled && hierarchyReads !== undefined
							? {
									resolve: async (request) =>
										// Validated as the inherited read validates it (throws identity_unavailable),
										// and resolved once for the page: hydration reuses this resolution.
										(
											await resolvePostgresLocalIdentityOnce(
												hierarchyReads,
												request.executor,
												request.tenantId,
												request.subject,
												request.evaluatedAt,
											)
										).raw as never,
								}
							: attested;
					if (!identity && hierarchyReads !== undefined)
						pageUnavailable("identity_evidence_missing");
					const resolution = identity
						? await identity
								.resolve({
									executor: transaction,
									tenantId: input.tenantId,
									subject: input.subject,
									evaluatedAt,
								})
								.catch((error: unknown) => {
									if (evidenceFailure(error)) pageUnavailable("identity_evidence_missing");
									throw error;
								})
						: undefined;
					const boundScope =
						boundAdapter(context) && resolution ? readAndClearBoundScope(resolution) : undefined;
					if (
						boundAdapter(context) &&
						resolution?.principal?.eligible === true &&
						boundScope === undefined
					)
						pageUnavailable("identity_evidence_missing");
					// The adapter's eligibility authority, in the same snapshot, judged at evaluatedAt.
					// The runner validates the evidence and seals its expiries: `eligible: false` is a
					// valid ineligible actor (an empty page), `true` eligible, and a missing or
					// non-boolean `eligible` or malformed dependency identity_evidence_missing.
					// An ENROLLED page never calls it: the complete local projection's eligible state
					// (resolved above, after admission) is that page's only identity authority.
					const evidence: unknown = enrolled
						? undefined
						: await (eligibility as PostgresEligibilityReader)({
								executor: transaction,
								tenantId: input.tenantId,
								subjects: Object.freeze([input.subject]),
								evaluatedAt,
							}).catch((error: unknown) => {
								// A row the authority cannot decode is missing eligibility evidence; a database
								// failure while reading it is the snapshot's (classified below).
								if (evidenceFailure(error)) pageUnavailable("identity_evidence_missing");
								throw error;
							});
					const policyState = policy
						? await policy.readInTransaction(transaction, input.tenantId)
						: undefined;
					const qualified = await qualifyPostgresResolvedPrincipal(
						context,
						transaction,
						input.tenantId,
						resolution,
					);
					return {
						evaluatedAt,
						...(boundScope === undefined ? {} : { boundScope }),
						...(enrolled ? {} : { eligibility: evidence }),
						...(identity
							? { identity: { kind: "projection" as const, resolution: qualified } }
							: {}),
						...(policyState ? { policyState } : {}),
					};
				},
				listCandidates: (request) => candidates(request),
				listKeyCandidates: (request, selection) =>
					candidates(request, {
						selection,
						progress: keyProgress,
						evaluatedAt: evaluatedAt ?? pageUnavailable("snapshot_unavailable"),
					}),
				async hydrate(request) {
					const snapshots = await readQueryAccessBatchInTransaction(context, tx(), request);
					for (const id of request.resourceIds) examined.add(id);
					for (const principal of request.principals)
						principals.set(JSON.stringify([principal.type, principal.id]), principal);
					return snapshots;
				},
				async seal({ judged, bracketed, maxLifetimeMs }) {
					const sealed = [...principals.values()];
					const result = await tx().query(seal, [
						evaluatedAt ?? pageUnavailable("snapshot_unavailable"),
						maxLifetimeMs,
						Object.freeze([...judged]),
						Object.freeze([...bracketed]),
						input.tenantId,
						Object.freeze([...examined]),
						Object.freeze(sealed.map((principal) => principal.type)),
						Object.freeze(sealed.map((principal) => principal.id)),
					]);
					const row = result.rows[0];
					if (
						result.rows.length !== 1 ||
						!(row?.sealed_at instanceof Date) ||
						typeof row.within_lifetime !== "boolean" ||
						typeof row.unexpired !== "boolean"
					)
						pageUnavailable("snapshot_unavailable");
					if (row.within_lifetime !== true) return "session_expired";
					return row.unexpired === true ? "sealed" : "expiry_crossed";
				},
				commit: () => lease.commit(),
				abort: () => lease.abort(),
				settled: lease.settled,
			};
		},
		routeBeforeBracket(input: CapturedPageInput, deadline: PageDeadline) {
			// Raw routing only (no identity): an enrolled tenant is refused before the bracketed
			// generic identity is consulted. A flat tenant proceeds; a later enrollment is refused at
			// begin(), which routes again inside the page snapshot.
			// Uses the read-page lease so late pool acquisition is discarded without BEGIN, every
			// statement gets the current remaining timeout, and slot release waits for `lease.settled`.
			if (deadline.signal.aborted || deadline.remainingMs() <= 0)
				pageUnavailable("session_expired");
			requireBoundInvocation(context);
			const lease = openPgReadPageLease(context.sql, { remainingMs: deadline.remainingMs });
			if (!lease) pageUnavailable("capability_missing");
			const onAbort = () => lease.abort();
			deadline.signal.addEventListener("abort", onAbort, { once: true });
			const result = (async () => {
				try {
					const transaction = await lease.begin();
					const enrolled = await postgresTenantEnrolled(context, transaction, input.tenantId);
					if (enrolled) refuseUnsupportedBoundRoute(context);
					await assertBoundGraphAbsent(context, transaction, input.tenantId);
					await lease.commit();
					if (enrolled) throw new HierarchyUnavailableError("enrolled");
				} catch (error) {
					lease.abort();
					throw error;
				} finally {
					deadline.signal.removeEventListener("abort", onAbort);
				}
			})();
			return { result, settled: lease.settled };
		},
		classify(error: unknown) {
			// An error that cannot be inspected is any other failure of the page's own work.
			try {
				return classifyPageError(error);
			} catch {
				return "snapshot_unavailable";
			}
		},
	});
}

function classifyPageError(error: unknown) {
	if (isHierarchyUnavailableError(error)) {
		// Only storage-level reasons reach here (tenant reasons pass through unchanged).
		if (error.reason === "serialization_conflict") return "changed";
		return "snapshot_unavailable";
	}
	if (
		error instanceof PostgresTransactionRolledBackError ||
		error instanceof PostgresSharingRowError
	)
		return "snapshot_unavailable";
	if (error instanceof PolicyStoreRowError) return "policy_evidence_missing";
	const code = sqlState(error);
	// A read-only SERIALIZABLE page can still be chosen as a serialization victim; a fresh
	// attempt reads a new snapshot.
	if (code === "40001" || code === "40P01") return "changed";
	// The lease bounds every statement by the page's remaining time.
	if (code === "57014") return "session_expired";
	// A malformed caller cursor keeps its own error, as every listing answers it.
	if (error instanceof InvalidCursorError) return undefined;
	// Every other failure of the page's own database work (pool acquisition, a dropped or
	// refused connection, a statement error) means the snapshot could not be opened or held.
	return "snapshot_unavailable";
}
