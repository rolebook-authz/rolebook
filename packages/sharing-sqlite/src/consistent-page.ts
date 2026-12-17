import type { ResourceRef } from "@rolebook/core";
/**
 * SQLite strict listing pages (ROLEBOOK-33): the backend half of
 * `SharingAdapter.runConsistentPage`, bound to the adapter's own context when the adapter is
 * created. It needs the worker query executor (`createBunSqliteQueryExecutor`, which verifies a
 * file-backed WAL database), whose query leases give one read-only `BEGIN DEFERRED` transaction
 * on one worker connection with its file snapshot opened before the operation reads anything,
 * `PRAGMA query_only` held, and a hard lifetime; writers use other connections.
 *
 * The data lease opens its snapshot before any statement of ours could read the clock, so a clock
 * read inside it would come after the snapshot. The page therefore reads `evaluatedAt` in a
 * separate, bounded clock-only lease that finishes before the data lease opens, both under the
 * page's one deadline: `evaluatedAt` precedes the snapshot point. Inside the data lease: the
 * actor's complete local identity projection through the attested resolver, the versioned policy
 * state through the original policy store, the adapter's own candidate SQL, named-query
 * hydration (strict, memberships live at `evaluatedAt`), and a seal statement that reads the
 * advancing clock once and reports lifetime and expiry separately. Expiries are exact INTEGER
 * milliseconds; anything else on an examined row is corrupt.
 */
import {
	ConsistencyUnavailableError,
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
import { readSqliteAuthorizationClock, SQLITE_CLOCK_MS } from "./authorization-clock.js";
import { isRealBunSqliteQueryExecutor } from "./bun-query-executor.js";
import {
	isBunSqliteQueryExecutor,
	QueryLeaseExpiredError,
	startSqliteQueryLease,
} from "./bun-query-executor.js";
import { eligibilityEvidenceOf, type SqliteEligibilityReader } from "./eligibility.js";
import { PolicyStoreRowError, SqliteSharingRowError } from "./errors.js";
import {
	qualifySqliteGraphPrincipal,
	qualifySqliteResolvedPrincipal,
} from "./group-graph-fence.js";
import {
	resolveSqliteLocalIdentityOnce,
	sqliteHierarchyReadConfiguration,
	sqliteTenantEnrolled,
	validateSqlitePageAdmission,
} from "./hierarchy-reads.js";
import {
	assertBoundFlatGraph,
	isBoundAdapter,
	requireBoundInvocation,
	refuseUnsupportedBoundRoute,
	readAndClearBoundScope,
} from "./membership-bridge.js";
import { getSqlitePolicyAuthority } from "./policy-store.js";
import { QueryUnavailableError } from "./query-errors.js";
import { listCandidatesInTransaction, readQueryAccessBatchInTransaction } from "./reads.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";
import { jsonArray, principalFilter, type SqliteAdapterContext } from "./statements.js";

/** The largest magnitude a valid JavaScript `Date` holds, in epoch milliseconds. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** The worker query lease's hard cap, in milliseconds. */
const MAX_LEASE_MS = 2_000;

/**
 * Strict listing identity for a SQLite adapter. `source` is the exact identity adapter object the
 * sharing instance was created with; `resolver` reads that identity's complete local projection
 * through the page transaction (`createSqliteLocalIdentityProjection().identity`). Supplying both
 * is the application's attestation that `source` answers from exactly that projection.
 */
export interface SqlitePageIdentity {
	readonly source: TenantIdentityAdapter;
	readonly resolver: QueryIdentityResolver<ParameterizedSqliteExecutor>;
}

interface CapturedPageIdentity {
	readonly source: object;
	readonly resolve: QueryIdentityResolver<ParameterizedSqliteExecutor>["resolveQueryPrincipalInTransaction"];
}

/** Capture `pageIdentity` once at adapter creation; a malformed one is a configuration error. */
export function captureSqlitePageIdentity(value: unknown): CapturedPageIdentity | undefined {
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
 * One statement, one database clock reading: lifetime and expiry reported separately, plus
 * whether any projected membership of an examined resource stores an expiry that is not an exact
 * millisecond (`exactMilliseconds`: an INTEGER inside the valid Date range). Hydration's liveness
 * filter would silently drop such a row once it compares as past, so the shape of every projected
 * expiry is checked here, past ones included.
 */
function sealStatement(memberTable: string, projection: string): string {
	return `WITH clock AS MATERIALIZED (SELECT ${SQLITE_CLOCK_MS} AS now_ms)
SELECT clock.now_ms AS now_ms,
 EXISTS (SELECT 1 FROM ${memberTable} AS membership
  WHERE membership.tenant_id COLLATE BINARY = ?
   AND membership.resource_id COLLATE BINARY IN (SELECT value FROM json_each(?))
   AND ${projection}
   AND membership.expires_at IS NOT NULL
   AND (typeof(membership.expires_at) <> 'integer'
    OR membership.expires_at < ${-MAX_DATE_MS} OR membership.expires_at > ${MAX_DATE_MS})) AS malformed,
 clock.now_ms >= ? AND clock.now_ms - ? < ? AS within_lifetime,
 NOT EXISTS (SELECT 1 FROM json_each(?) AS dependency
  WHERE dependency.value > ? AND dependency.value <= clock.now_ms)
 AND NOT EXISTS (SELECT 1 FROM json_each(?) AS dependency WHERE dependency.value <= clock.now_ms)
 AND NOT EXISTS (SELECT 1 FROM ${memberTable} AS membership
  WHERE membership.tenant_id COLLATE BINARY = ?
   AND membership.resource_id COLLATE BINARY IN (SELECT value FROM json_each(?))
   AND ${projection}
   AND membership.expires_at IS NOT NULL AND membership.expires_at > ?
   AND (typeof(membership.expires_at) <> 'integer' OR membership.expires_at <= clock.now_ms)) AS unexpired
FROM clock`;
}

/** Whole milliseconds a lease may run: never past the page deadline's timer, never over the cap. */
function leaseMs(deadline: PageDeadline): number {
	const remaining = deadline.remainingMs();
	if (!(remaining >= 1)) return pageUnavailable("session_expired");
	// One extra millisecond so the page's own timer, not the lease's, ends an expired page.
	return Math.min(MAX_LEASE_MS, remaining + 1);
}

export function sqlitePageBackend(
	context: SqliteAdapterContext,
	pageIdentity: CapturedPageIdentity | undefined,
): PageBackend {
	// Strict pages judge expiry by the database clock only (spec §4), read in a clock lease that
	// ends before the data lease opens. An adapter `clock` option never applies to them.
	// Every ordinary read fences the actor through `lockEligibleSubjects`; a strict page proves the
	// same authority in its snapshot through its evidence reader: configured explicitly, or carried
	// by a first-party fence. Without one no page can be proved.
	const eligibility: unknown =
		context.options.readEligibleSubjects ??
		eligibilityEvidenceOf(context.options.lockEligibleSubjects);
	const policyAuthority = (input: CapturedPageInput) => {
		if (input.policyStore === undefined) return undefined;
		const authority = getSqlitePolicyAuthority(input.policyStore);
		// The policy must be read through the page's own transaction: same executor, same file.
		if (!authority || authority.executor !== context.sql)
			pageUnavailable("policy_evidence_missing");
		return authority;
	};
	const assertPage = (input: CapturedPageInput) => {
		if (
			requireBoundInvocation(context) &&
			(!isRealBunSqliteQueryExecutor(context.sql) ||
				!pageIdentity ||
				pageIdentity.source !== input.identity ||
				typeof eligibility !== "function" ||
				input.policyStore !== undefined)
		)
			refuseUnsupportedBoundRoute(context, "strictPage");
	};
	return Object.freeze({
		microsecondInstants: false,
		prepare(input: CapturedPageInput) {
			assertPage(input);
			if (!isBunSqliteQueryExecutor(context.sql)) pageUnavailable("capability_missing");
			if (typeof eligibility !== "function") pageUnavailable("identity_evidence_missing");
			policyAuthority(input);
			return {
				// An adapter configured for inherited reads always resolves identity in the snapshot:
				// an enrolled tenant's page must never be bracketed by the generic callback.
				identityInSnapshot:
					(pageIdentity !== undefined && pageIdentity.source === input.identity) ||
					sqliteHierarchyReadConfiguration(context) !== undefined,
			};
		},
		open(input: CapturedPageInput, deadline: PageDeadline): PageBackendSession {
			assertPage(input);
			const policy = policyAuthority(input);
			// The page-owned read-point label: every inherited item this page hydrates shares it
			// (opaque provenance, distinct per page session; never a SQLite checkpoint).
			const readPointLabel = `sqlite-page:${crypto.randomUUID()}`;
			const attested =
				pageIdentity !== undefined && pageIdentity.source === input.identity
					? pageIdentity
					: undefined;
			const hierarchyReads = sqliteHierarchyReadConfiguration(context);
			let transaction: ParameterizedSqliteExecutor | undefined;
			let evaluatedAtMs = 0;
			let ended = false;
			let finish: { resolve(): void; reject(error: unknown): void } | undefined;
			let running: Promise<void> | undefined;
			/** Every lease this page started; the page settles once all of them have. */
			const leases: Promise<unknown>[] = [];
			let markSettled!: () => void;
			const settled = new Promise<void>((resolve) => {
				markSettled = resolve;
			});
			const settle = () => {
				void Promise.allSettled(leases).then(() => markSettled());
			};
			const examined = new Set<string>();
			const principals = new Map<string, ResourceRef>();
			const tx = () =>
				!ended && transaction ? transaction : pageUnavailable("snapshot_unavailable");
			return {
				qualifyBracketedPrincipal: (principal) =>
					qualifySqliteGraphPrincipal(context, tx(), input.tenantId, principal),
				async begin() {
					assertPage(input);
					if (ended || running) pageUnavailable("snapshot_unavailable");
					// The clock lease ends before the data lease opens its snapshot.
					const clockLease = startSqliteQueryLease(
						context.sql,
						{ remainingMs: leaseMs(deadline), signal: deadline.signal },
						readSqliteAuthorizationClock,
					);
					leases.push(clockLease.settled);
					evaluatedAtMs = (await clockLease.result).milliseconds;
					if (ended) pageUnavailable("session_expired");
					const evaluatedAt = new Date(evaluatedAtMs).toISOString();
					const operationEnd = new Promise<void>((resolve, reject) => {
						finish = { resolve, reject };
					});
					operationEnd.catch(() => undefined);
					let opened!: (value: ParameterizedSqliteExecutor) => void;
					const open = new Promise<ParameterizedSqliteExecutor>((resolve) => {
						opened = resolve;
					});
					const dataLease = startSqliteQueryLease(
						context.sql,
						{ remainingMs: leaseMs(deadline), signal: deadline.signal },
						async (leased) => {
							opened(leased);
							await operationEnd;
						},
					);
					const lease = dataLease.result;
					running = lease;
					leases.push(dataLease.settled);
					// A lease refused before its transaction opened answers here.
					transaction = await Promise.race([
						open,
						lease.then(
							() => pageUnavailable("snapshot_unavailable"),
							(error: unknown) => {
								throw error;
							},
						),
					]);
					// The attested projection read through the page transaction. A row it cannot decode
					// (or a resolver that is not one) is missing identity evidence; a database failure
					// while reading it is the snapshot's (classified below).
					// Enrollment first, from the raw actor: an enrolled tenant's page principal is ONLY the
					// complete local projection bound for inherited reads (missing/malformed:
					// identity_unavailable), never the attested generic source or a bracket.
					// Every first-party page routes first; an enrolled tenant is validated (configuration,
					// admission, receipt, policy fences) BEFORE any identity is resolved.
					const enrolled = await sqliteTenantEnrolled(context, tx(), input.tenantId);
					if (enrolled) refuseUnsupportedBoundRoute(context, "enrolled");
					await assertBoundFlatGraph(context, tx(), input.tenantId);
					// The documented page contract (adapters enabled through `enable…InheritedReads`): an enrolled
					// page is served only to the Sharing instance whose
					// identity adapter is this adapter's `pageIdentity.source` (the local projection alone would
					// serve any instance over the same store).
					if (enrolled && attested === undefined && hierarchyReads?.inheritance !== undefined)
						pageUnavailable("identity_evidence_missing");
					if (enrolled)
						await validateSqlitePageAdmission(
							context,
							tx(),
							input.policyStore,
							input.tenantId,
							evaluatedAt,
							readPointLabel,
							pageInheritance(input),
						);
					const identity: Pick<NonNullable<typeof attested>, "resolve"> | undefined =
						enrolled && hierarchyReads !== undefined
							? {
									resolve: async (request) =>
										// Validated as the inherited read validates it (throws identity_unavailable),
										// resolved once for the page and this configuration: hydration reuses it.
										(
											await resolveSqliteLocalIdentityOnce(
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
									executor: tx(),
									tenantId: input.tenantId,
									subject: input.subject,
									evaluatedAt,
								})
								.catch((error: unknown) => {
									if (error instanceof ConsistencyUnavailableError || error instanceof TypeError)
										pageUnavailable("identity_evidence_missing");
									throw error;
								})
						: undefined;
					const bound = isBoundAdapter(context);
					const boundScope = bound && resolution ? readAndClearBoundScope(resolution) : undefined;
					if (bound && resolution?.principal?.eligible === true && boundScope === undefined)
						pageUnavailable("identity_evidence_missing");
					// The adapter's own tenant eligibility authority, in the same snapshot, judged at
					// evaluatedAt; the lease holds `PRAGMA query_only`, so the reader cannot write. The
					// runner validates the evidence and seals its expiries: `eligible: false` is a valid
					// ineligible actor (an empty page), `true` eligible, and a missing or non-boolean
					// `eligible` or malformed dependency identity_evidence_missing.
					// An ENROLLED page never calls it: the complete local projection's eligible state
					// (resolved above, after admission) is that page's only identity authority.
					const evidence: unknown = enrolled
						? undefined
						: await (eligibility as SqliteEligibilityReader)({
								executor: tx(),
								tenantId: input.tenantId,
								subjects: Object.freeze([input.subject]),
								evaluatedAt,
							}).catch((error: unknown) => {
								// A row the authority cannot decode is missing eligibility evidence; a database
								// failure while reading it is the snapshot's (classified below).
								if (error instanceof ConsistencyUnavailableError || error instanceof TypeError)
									pageUnavailable("identity_evidence_missing");
								throw error;
							});
					const policyState = policy
						? await policy.readInTransaction(tx(), input.tenantId)
						: undefined;
					const qualified = await qualifySqliteResolvedPrincipal(
						context,
						tx(),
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
				async listCandidates(request) {
					// The adapter's own candidate SQL and cursor discipline, through the page transaction.
					try {
						return await listCandidatesInTransaction(context, request, tx(), "strict-page");
					} catch (error) {
						// A stored candidate ID that cannot be issued as a cursor is corrupt examined data.
						if (error instanceof Error && error.constructor === TypeError)
							throw new ConsistencyUnavailableError("dependency_unavailable");
						throw error;
					}
				},
				async hydrate(request) {
					const snapshots = await readQueryAccessBatchInTransaction(context, tx(), {
						...request,
						readPointLabel,
					});
					for (const id of request.resourceIds) examined.add(id);
					for (const principal of request.principals)
						principals.set(JSON.stringify([principal.type, principal.id]), principal);
					return snapshots;
				},
				async seal({ judged, bracketed, maxLifetimeMs }) {
					const projection = principalFilter("membership", [...principals.values()]);
					const result = await tx().query(sealStatement(context.memberTable, projection.sql), [
						input.tenantId,
						jsonArray([...examined]),
						...projection.values,
						evaluatedAtMs,
						evaluatedAtMs,
						maxLifetimeMs,
						JSON.stringify(judged.map((at) => Date.parse(at))),
						evaluatedAtMs,
						JSON.stringify(bracketed.map((at) => Date.parse(at))),
						input.tenantId,
						jsonArray([...examined]),
						...projection.values,
						evaluatedAtMs,
					]);
					const row = result.rows[0];
					if (
						result.rows.length !== 1 ||
						!Number.isSafeInteger(row?.now_ms) ||
						(row?.within_lifetime !== 0 && row?.within_lifetime !== 1) ||
						(row?.unexpired !== 0 && row?.unexpired !== 1) ||
						row?.malformed !== 0
					)
						pageUnavailable("snapshot_unavailable");
					if (row.within_lifetime !== 1) return "session_expired";
					return row.unexpired === 1 ? "sealed" : "expiry_crossed";
				},
				async commit() {
					if (ended || !running || !finish) pageUnavailable("snapshot_unavailable");
					ended = true;
					const current = finish;
					finish = undefined;
					settle();
					current.resolve();
					await running;
				},
				abort() {
					const current = finish;
					finish = undefined;
					if (!ended) settle();
					ended = true;
					current?.reject(new QueryUnavailableError());
				},
				settled,
			};
		},
		routeBeforeBracket(input: CapturedPageInput, deadline: PageDeadline) {
			// Raw routing only (no identity): an enrolled tenant is refused before the bracketed
			// generic identity is consulted. A flat tenant proceeds; a later enrollment is refused at
			// begin(), which routes again inside the page snapshot.
			// One bounded read-only query lease on the page executor (the worker host serves strict
			// pages only through leases), released before the page opens its own. Uses `leaseMs`
			// (+1ms so the page timer ends an expired page first) and exposes confirmed worker
			// cleanup via `settled`.
			if (deadline.signal.aborted) pageUnavailable("session_expired");
			const lease = startSqliteQueryLease(
				context.sql,
				{ remainingMs: leaseMs(deadline), signal: deadline.signal },
				async (leased) => {
					if (await sqliteTenantEnrolled(context, leased, input.tenantId))
						throw new HierarchyUnavailableError("enrolled");
				},
			);
			return { result: lease.result, settled: lease.settled };
		},
		classify(error: unknown) {
			// Storage-level hierarchy reasons only (tenant reasons pass through unchanged).
			if (isHierarchyUnavailableError(error)) return "snapshot_unavailable";
			if (error instanceof QueryLeaseExpiredError) return "session_expired";
			// Capacity, a closing executor or an interrupted lease; an elapsed lease carries
			// `QueryLeaseExpiredError` above.
			if (error instanceof QueryUnavailableError || error instanceof SqliteSharingRowError)
				return "snapshot_unavailable";
			if (error instanceof PolicyStoreRowError) return "policy_evidence_missing";
			// A malformed caller cursor keeps its own error, as every listing answers it.
			if (error instanceof InvalidCursorError) return undefined;
			// Every other failure of the page's own database work (a worker or statement error)
			// means the snapshot could not be opened or held.
			return "snapshot_unavailable";
		},
	});
}
