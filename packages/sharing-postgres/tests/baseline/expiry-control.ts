/**
 * TEST-ONLY helpers for the expiry controls over the GS flat fixture (`flat.ts`). Never imported by
 * production code and not exported from any package root.
 *
 * - `countingPoolSource` wraps the caller-owned test pool below `createPgExecutor`. It counts every
 *   attempted driver call once, failures included, and passes the statement, its values and its
 *   result through unchanged: it never rewrites, answers or drops a call.
 * - `originalCandidateSql` and `counterexampleCandidateSql` are hand-written copies of the legacy
 *   owner-and-membership candidate union. The counterexample adds the rejected expiry filter to
 *   the member branch. Both run only from tests, beside a listing, and never answer one.
 */
import type { PgPoolConnection, PgPoolSource } from "../../src/pg-executor.js";

/** One bucket per driver call. */
export const DRIVER_BUCKETS = [
	"transaction",
	"authority",
	"candidate",
	"hydration",
	"seal",
	"other",
	"unclassified",
] as const;
export type DriverBucket = (typeof DRIVER_BUCKETS)[number];

/** Aggregate driver counts only: no SQL text, values, rows or identifiers. */
export interface DriverCounts {
	readonly total: number;
	readonly rows: Readonly<Record<DriverBucket, number>>;
	readonly hydrationStarts: number;
	readonly failures: number;
	readonly buckets: Readonly<Record<DriverBucket, number>>;
	readonly failedBuckets: Readonly<Record<DriverBucket, number>>;
}

function zero(): Record<DriverBucket, number> {
	return Object.fromEntries(DRIVER_BUCKETS.map((bucket) => [bucket, 0])) as Record<
		DriverBucket,
		number
	>;
}

/**
 * The bucket of one statement, from its text alone:
 *
 * - transaction: transaction control, the per-statement timeout, and the page's isolation and
 *   clock checks (`transaction_timestamp()` is the page instant);
 * - authority: the identity projection (principal and eligibility), the policy store and the
 *   tenant route evidence (`rolebook_control_*` tables, relation lookups);
 * - candidate: the owner-and-membership candidate union;
 * - hydration: the application, owner and membership rows of a candidate batch;
 * - seal: the single statement that reads `clock_timestamp()` and checks crossed expiries.
 *
 * Anything else stays `unclassified`, so a new statement shape shows up in the counts.
 */
export function classifyStatement(sql: string): DriverBucket {
	const text = sql.trim().replace(/\s+/g, " ");
	if (/^(BEGIN|START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text))
		return "transaction";
	if (/^SHOW transaction_(isolation|read_only)$/i.test(text)) return "transaction";
	if (/^SELECT set_config\('statement_timeout'/i.test(text)) return "transaction";
	if (/^SELECT current_setting\('transaction_isolation'\).*transaction_timestamp\(\)/i.test(text))
		return "transaction";
	if (/^WITH seal AS MATERIALIZED \(SELECT clock_timestamp\(\)/i.test(text)) return "seal";
	if (
		/^SELECT resource_id FROM \( SELECT resource_id FROM .* UNION .*\) candidates WHERE /.test(text)
	)
		return "candidate";
	if (
		/^SELECT \* FROM "[^"]+"\."project" WHERE /.test(text) ||
		/^SELECT \* FROM "project_rolebook_(owner|member)"( AS membership)? WHERE tenant_id = CAST\(\$1 AS text\) AND resource_id = ANY\(/.test(
			text,
		)
	)
		return "hydration";
	if (
		/\b(identity_projection|rolebook_control_[a-z_]+|rolebook_policy[a-z_]*)\b/.test(text) ||
		/^SELECT to_regclass\(\$1\) AS relation$/.test(text)
	)
		return "authority";
	return "unclassified";
}

export interface CountingPoolSource {
	readonly source: PgPoolSource;
	counts(): DriverCounts;
	settledCounts(): Promise<DriverCounts>;
	reset(): void;
}

/** Count every driver call of `pool` once, at the pool boundary the test owns. */
export function countingPoolSource(pool: PgPoolSource): CountingPoolSource {
	const active = new Set<Promise<void>>();
	let total = 0;
	let rows = zero();
	let hydrationStarts = 0;
	let failures = 0;
	let buckets = zero();
	let failedBuckets = zero();
	return {
		source: {
			async connect(): Promise<PgPoolConnection> {
				const client = await pool.connect();
				let settle!: () => void;
				const released = new Promise<void>((resolve) => {
					settle = resolve;
				});
				active.add(released);
				return {
					...(client.on && { on: client.on.bind(client) }),
					...(client.removeListener && { removeListener: client.removeListener.bind(client) }),
					release(error) {
						try {
							client.release(error);
						} finally {
							active.delete(released);
							settle();
						}
					},
					async query(sql, values) {
						const bucket = classifyStatement(sql);
						total += 1;
						buckets[bucket] += 1;
						// Every flat hydration starts with an application read. A decoder
						// may fail later even though all three reads succeeded.
						if (bucket === "hydration" && /^SELECT \* FROM "[^"]+"\."project" /.test(sql.trim()))
							hydrationStarts += 1;
						let result;
						try {
							result = await client.query(sql, values);
						} catch (error) {
							failures += 1;
							failedBuckets[bucket] += 1;
							throw error;
						}
						// Simple queries may return one result per statement in a single call.
						const sets: readonly { rows: readonly unknown[] }[] = Array.isArray(result)
							? result
							: [result];
						for (const set of sets) rows[bucket] += set.rows.length;
						return result;
					},
				};
			},
		},
		counts() {
			return Object.freeze({
				total,
				rows: Object.freeze({ ...rows }),
				hydrationStarts,
				failures,
				buckets: Object.freeze({ ...buckets }),
				failedBuckets: Object.freeze({ ...failedBuckets }),
			});
		},
		async settledCounts() {
			// A refused page may return while its lease is still rolling back.
			await Promise.all(active);
			return this.counts();
		},
		reset() {
			if (active.size) throw new Error("Cannot reset driver counts during a checkout");
			total = 0;
			rows = zero();
			hydrationStarts = 0;
			failures = 0;
			buckets = zero();
			failedBuckets = zero();
		},
	};
}

/** The sum of the buckets, which must equal the total. */
export function bucketSum(counts: DriverCounts): number {
	return DRIVER_BUCKETS.reduce((sum, bucket) => sum + counts.buckets[bucket], 0);
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** `"schema"."table"` from trusted fixture names only. */
export function trustedTable(schema: string, table: string): string {
	if (!IDENTIFIER.test(schema) || !IDENTIFIER.test(table))
		throw new TypeError("trusted table names are plain lowercase identifiers");
	return `"${schema}"."${table}"`;
}

/**
 * The legacy owner-and-membership candidate union, written by hand for the text-keyed flat
 * fixture. Parameters: $1 tenant, $2 cursor or null, $3/$4 principal types and IDs, $5 hinted
 * IDs, $6 limit, $7 member roles or null.
 */
export function originalCandidateSql(schema: string): string {
	return candidateSql(schema, "");
}

/**
 * The rejected counterexample: the original union with an expiry filter on the member branch. $8
 * is the captured page instant. A membership whose resource has no owner row stays a candidate
 * through the anti-join. Never used to answer a request.
 */
export function counterexampleCandidateSql(schema: string): string {
	const ownerTable = trustedTable(schema, "project_rolebook_owner");
	return candidateSql(
		schema,
		`
 AND (membership.expires_at IS NULL
  OR membership.expires_at > $8::timestamptz
  OR NOT EXISTS (
    SELECT 1 FROM ${ownerTable} AS o
    WHERE o.tenant_id = membership.tenant_id
      AND o.resource_id = membership.resource_id))`,
	);
}

function candidateSql(schema: string, memberFilter: string): string {
	const ownerTable = trustedTable(schema, "project_rolebook_owner");
	const memberTable = trustedTable(schema, "project_rolebook_member");
	const resourceTable = trustedTable(schema, "project");
	const pair = (alias: string) =>
		`(${alias}.subject_type, ${alias}.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id))`;
	return `SELECT resource_id FROM (
  SELECT resource_id FROM ${ownerTable} AS ownership WHERE tenant_id = $1 AND ${pair("ownership")}
  UNION
  SELECT resource_id FROM ${memberTable} AS membership WHERE tenant_id = $1 AND ${pair("membership")} AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))${memberFilter}
  UNION
  SELECT id AS resource_id FROM ${resourceTable} AS hinted WHERE tenant_id = $1 AND id = ANY(CAST($5 AS text[])) AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = hinted.id)
) candidates WHERE (CAST($2 AS text) IS NULL OR resource_id > CAST($2 AS text)) ORDER BY resource_id ASC LIMIT $6`;
}
