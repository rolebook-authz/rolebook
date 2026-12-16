import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the fixed seed and cache comparisons of the 1B.2d.3 combined
 * catalog inspection. Pure: no connection or transaction; each comparison consumes only the
 * statement function the owner of the one rollback-only transaction supplies, and nothing here
 * hands it on. Every value is compared exactly in application code and never returned.
 *
 * PostgreSQL (through the transaction's read guard, no `WHERE`):
 *
 * - `access_delivery_origin`, at most `N + 1` rows: exactly one row per planned audit table
 *   spelling, epoch `1`, and a cluster ID equal to this cluster's `system_identifier`. The rows are
 *   read and checked (keys, epoch, completeness) before the cluster is consulted, so a missing seed
 *   stays diagnosable: a proper subset (zero included) is `seed_incomplete`; any unexpected,
 *   duplicate, malformed or wrong-epoch row `seed_mismatch`. Only for a complete set is EXECUTE on
 *   `pg_control_system()` checked (denied: `privilege_missing`, never an assumed ID), then the
 *   identifier read once and compared; a foreign cluster is `seed_mismatch`.
 * - `control_tenantKeyCodec`, at most 2 rows: absent is `seed_incomplete`; exactly one row with the
 *   planned profile, version 1, `unbound` and a NULL codec is the empty baseline; a `bound` header
 *   whose codec is the planned tenant type, or `repair_required` with a NULL codec, is existing
 *   state (reported to the state phase at the codec's position); anything else `seed_mismatch`.
 *
 * SQLite: the descriptor binding registry's `collation_validation` cache must be exactly the fresh
 * v2 entry the adapter's migration writes, `JSON.stringify([2, descriptorBinding, applicationSql,
 * [owner, member, invitation, audit, idempotency, lifecycle, importReceipt, revisionFloor]])`, the
 * definitions in the adapter's `sharingTableShapes` order (import receipt before revision floor)
 * and read as stored now from `main.sqlite_schema` within 65,536 stored bytes each. Missing or NULL
 * is `cache_incomplete`; anything else that differs (stale, reordered, malformed, oversized,
 * another binding) `cache_mismatch`. One cache is read at a time, by its exact prefix, with a
 * stored-byte bound equal to the expected entry's own length (at most 1 MiB).
 */
import type { PlannedFamily } from "./membership-catalog.js";
import {
	type Column,
	type Row,
	readText,
	render,
	statementColumns,
} from "./membership-evidence.js";
import type { PgReadGuard, PgReadTarget } from "./membership-inspection-postgres-reads.js";
import { type InspectionQuery, integer } from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

export type SeedRelationRole =
	| "access_delivery_origin"
	| "control_tenantKeyCodec"
	| "sharing_descriptor_binding";

export type SeedRefusal =
	| "seed_incomplete"
	| "seed_mismatch"
	| "cache_incomplete"
	| "cache_mismatch"
	| "privilege_missing";

/** The seed phase's answer: clean (with whether the codec header is existing state), or a refusal. */
export type SeedOutcome =
	| { readonly ok: true; readonly codecState: boolean }
	| {
			readonly ok: false;
			readonly relation: SeedRelationRole;
			readonly familyIndex: number | null;
			readonly reason: SeedRefusal;
	  };

const refuse = (
	relation: SeedRelationRole,
	reason: SeedRefusal,
	familyIndex: number | null = null,
): SeedOutcome => ({ ok: false, relation, familyIndex, reason });

const encoder = new TextEncoder();
/** Bytes of `value` in UTF-8, or in UTF-16 (two per code unit), whichever is more. */
const maxBytes = (value: string) => Math.max(encoder.encode(value).length, value.length * 2);

/** A bounded text projection of column `name` of `r`, NULL when longer than `limit` bytes. */
const pgBounded = (name: string, limit: number, alias: string): Column => ({
	sql: `CASE WHEN pg_catalog.octet_length(r.${quote(name)}::pg_catalog.text) OPERATOR(pg_catalog.<=) ${limit}::pg_catalog.int4 THEN r.${quote(name)}::pg_catalog.text END`,
	alias,
});

/** The planned PostgreSQL seeds. */
export interface PgSeedSpec {
	readonly origin: PgReadTarget;
	readonly codec: PgReadTarget;
	/** The unqualified audit table spellings, one per family. */
	readonly auditTables: readonly string[];
	readonly profileId: string;
	/** The planned tenant type a bound codec must name. */
	readonly tenantType: "text" | "uuid";
}

function clusterId(value: unknown): value is string {
	if (typeof value !== "string" || !/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
	const id = BigInt(value);
	return id >= -9223372036854775808n && id <= 9223372036854775807n;
}
const FUNCTION_PRIVILEGE = `SELECT pg_catalog.has_function_privilege(
	'pg_catalog.pg_control_system()'::pg_catalog.regprocedure::pg_catalog.oid,
	'EXECUTE'::pg_catalog.text) AS allowed`;
const CLUSTER_IDENTITY =
	"SELECT p.system_identifier::pg_catalog.text AS id FROM pg_catalog.pg_control_system() AS p";

/** The origin rows: keys, epoch and completeness, then this cluster's identity. */
async function pgOrigins(
	query: InspectionQuery,
	spec: PgSeedSpec,
	guard: PgReadGuard,
): Promise<SeedOutcome | undefined> {
	const read = await guard.read(
		query,
		spec.origin,
		[
			pgBounded("audit_table", 63, "rb_audit"),
			pgBounded("cluster_id", 20, "rb_cluster"),
			{ sql: "r.epoch::pg_catalog.text", alias: "rb_epoch" },
		],
		spec.auditTables.length + 1,
	);
	if (read.refused) return refuse("access_delivery_origin", "privilege_missing");
	const expected = new Set(spec.auditTables);
	const seen = new Set<string>();
	const clusters: string[] = [];
	for (const row of read.rows) {
		const audit = row.rb_audit;
		const cluster = row.rb_cluster;
		if (
			typeof audit !== "string" ||
			!expected.has(audit) ||
			seen.has(audit) ||
			row.rb_epoch !== "1" ||
			!clusterId(cluster)
		)
			return refuse("access_delivery_origin", "seed_mismatch");
		seen.add(audit);
		clusters.push(cluster);
	}
	if (seen.size !== expected.size) return refuse("access_delivery_origin", "seed_incomplete");
	const [privilege, ...more] = await query(FUNCTION_PRIVILEGE, []);
	if (privilege === undefined || more.length > 0 || typeof privilege.allowed !== "boolean") fail();
	if (!privilege.allowed) return refuse("access_delivery_origin", "privilege_missing");
	let identity: readonly Row[];
	try {
		identity = await query(CLUSTER_IDENTITY, []);
	} catch (error) {
		if ((error as { readonly code?: unknown } | null)?.code === "42501")
			return refuse("access_delivery_origin", "privilege_missing");
		throw error;
	}
	const id = identity.length === 1 ? identity[0]?.id : undefined;
	if (!clusterId(id)) fail();
	for (const cluster of clusters)
		if (cluster !== id) return refuse("access_delivery_origin", "seed_mismatch");
	return undefined;
}

/** The codec header: the baseline, existing state, or a refusal. */
async function pgCodec(
	query: InspectionQuery,
	spec: PgSeedSpec,
	guard: PgReadGuard,
): Promise<SeedOutcome> {
	const read = await guard.read(
		query,
		spec.codec,
		[
			pgBounded("profile_id", maxBytes(spec.profileId), "rb_profile"),
			pgBounded("state", 15, "rb_state"),
			{ sql: "r.codec IS NULL", alias: "rb_codec_null" },
			pgBounded("codec", 4, "rb_codec"),
			{ sql: "r.version::pg_catalog.text", alias: "rb_version" },
		],
		2,
	);
	if (read.refused) return refuse("control_tenantKeyCodec", "privilege_missing");
	if (read.rows.length === 0) return refuse("control_tenantKeyCodec", "seed_incomplete");
	const row = read.rows[0] as Row;
	if (read.rows.length !== 1 || row.rb_profile !== spec.profileId || row.rb_version !== "1")
		return refuse("control_tenantKeyCodec", "seed_mismatch");
	const nullCodec = row.rb_codec_null;
	if (nullCodec !== true && nullCodec !== false) fail();
	const state = row.rb_state;
	if (nullCodec && row.rb_codec !== null) fail();
	if (state === "unbound" && nullCodec) return { ok: true, codecState: false };
	if (state === "repair_required" && nullCodec) return { ok: true, codecState: true };
	if (state === "bound" && !nullCodec && row.rb_codec === spec.tenantType)
		return { ok: true, codecState: true };
	return refuse("control_tenantKeyCodec", "seed_mismatch");
}

/** The PostgreSQL seeds, origin first. */
export async function checkPostgresSeeds(
	query: InspectionQuery,
	spec: PgSeedSpec,
	guard: PgReadGuard,
): Promise<SeedOutcome> {
	const origin = await pgOrigins(query, spec, guard);
	if (origin !== undefined) return origin;
	return pgCodec(query, spec, guard);
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

/** The adapter's cache version (`COLLATION_VALIDATION_VERSION`). */
const CACHE_VERSION = 2;
/** Each stored definition crosses the statement boundary within this many stored bytes. */
const DEFINITION_BYTES = 65_536;
/** The hard ceiling of one cache entry, in stored bytes. */
const CACHE_BYTES = 1_048_576;

/** The adapter's `sharingTableShapes` order: import receipt before revision floor. */
const CACHE_ORDER = [
	"owner",
	"member",
	"invitation",
	"audit",
	"idempotency",
	"lifecycle",
	"importReceipt",
	"revisionFloor",
] as const;

/** One family's cache inputs: its registry prefix, binding, and the nine `main` table names. */
export interface SqliteCacheSpec {
	readonly prefix: string;
	readonly descriptorBinding: string;
	readonly application: string;
	readonly sharing: readonly string[];
}

/** The cache inputs of every family, in sorted family order. */
export function sqliteCacheSpecs(families: readonly PlannedFamily[]): readonly SqliteCacheSpec[] {
	return Object.freeze(
		families.map((family) =>
			Object.freeze({
				prefix: family.storage.sharingTablePrefix,
				descriptorBinding: family.storage.descriptorBinding,
				application: family.resource.name,
				sharing: Object.freeze(CACHE_ORDER.map((role) => family.sharing[role].name)),
			}),
		),
	);
}

/** The SQLite encoding probe of `membership-evidence.ts`, projected in each statement. */
const ENCODING = render(statementColumns("sqlite", false));

const SQLITE_DEFINITION = `SELECT CASE WHEN typeof(sql) = 'text' AND octet_length(sql) <= ${DEFINITION_BYTES} THEN hex(CAST(sql AS BLOB)) END AS rb_sql, ${ENCODING} FROM main.sqlite_schema WHERE type = 'table' AND name = ?1 COLLATE NOCASE LIMIT 2`;

/**
 * The stored definition of one `main` table (`undefined` when unreadable or oversized) and the
 * database encoding probe answered in the same statement.
 */
async function definition(
	query: InspectionQuery,
	name: string,
): Promise<{ readonly text: string | undefined; readonly encoding: unknown }> {
	const rows = await query(SQLITE_DEFINITION, [name]);
	// Verified by the structure phase in this transaction: exactly one row.
	if (rows.length !== 1) fail();
	const row = rows[0] as Row;
	if (!("rb_sql" in row && "rb_encoding" in row)) fail();
	storedBytes("A", row.rb_encoding);
	return { text: readText(row, "sqlite", "text", "rb_sql"), encoding: row.rb_encoding };
}

/** Stored bytes of `value` in the database encoding `probe` (`hex(CAST('A' AS BLOB))`). */
function storedBytes(value: string, probe: unknown): number {
	if (probe === "41") return encoder.encode(value).length;
	if (probe === "4100" || probe === "0041") return value.length * 2;
	return fail();
}

/** The SQLite caches, one family at a time, by exact registered prefix. */
export async function checkSqliteCaches(
	query: InspectionQuery,
	registry: string,
	specs: readonly SqliteCacheSpec[],
): Promise<SeedOutcome> {
	for (const [familyIndex, spec] of specs.entries()) {
		const mismatch = refuse("sharing_descriptor_binding", "cache_mismatch", familyIndex);
		const application = await definition(query, spec.application);
		const sharing: string[] = [];
		for (const name of spec.sharing) {
			const { text } = await definition(query, name);
			if (text === undefined) return mismatch;
			sharing.push(text);
		}
		if (application.text === undefined) return mismatch;
		const expected = JSON.stringify([
			CACHE_VERSION,
			spec.descriptorBinding,
			application.text,
			sharing,
		]);
		const limit = storedBytes(expected, application.encoding);
		if (limit > CACHE_BYTES) return mismatch;
		const rows = await query(
			`SELECT r.collation_validation IS NULL AS rb_null, CASE WHEN typeof(r.collation_validation) = 'text' AND octet_length(r.collation_validation) <= ${limit} THEN hex(CAST(r.collation_validation AS BLOB)) END AS rb_cache, ${ENCODING} FROM ${registry} AS r WHERE r.sharing_table_prefix = ?1 COLLATE BINARY LIMIT 2`,
			[spec.prefix],
		);
		if (rows.length > 1) fail();
		const row = rows[0];
		if (row === undefined)
			return refuse("sharing_descriptor_binding", "cache_incomplete", familyIndex);
		if (!("rb_null" in row && "rb_cache" in row && "rb_encoding" in row)) fail();
		storedBytes("A", row.rb_encoding);
		const absent = integer(row.rb_null);
		if (absent === 1) return refuse("sharing_descriptor_binding", "cache_incomplete", familyIndex);
		if (absent !== 0) fail();
		if (readText(row, "sqlite", "text", "rb_cache") !== expected) return mismatch;
	}
	return { ok: true, codecState: false };
}
