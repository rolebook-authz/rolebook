import {
	ConsistencyUnavailableError,
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	type AuthorizedQueries,
	type CandidatePosition,
	type CapturedQueryDefinition,
	type ColumnType,
	type CompiledQuery,
	createNamedQueryEngine,
	getVersionedTransactionRuntime,
	type NamedQueryPageDeadline,
	type NamedQueryPageSession,
	type NamedQuerySourceRow,
	type NormalizedPredicate,
	type QueryDefinition,
	type QueryIdentityResolver,
	QueryConfigurationError,
	type QueryScalar,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { readPostgresAuthorizationClock } from "./authorization-clock.js";
import { qualifyPostgresResolvedPrincipal } from "./group-graph-fence.js";
/**
 * PostgreSQL named authorized queries (ROLEBOOK-69): the page-session driver for the shared engine
 * in `@rolebook/sharing`. One page is one SERIALIZABLE READ ONLY transaction on the checked
 * executor's pool, opened through its internal read-page lease. Construction performs no database
 * I/O; everything a deployment must prove about its schema is either checked at page time or is a
 * documented provisioning prerequisite (indexes).
 */
import { postgresTenantEnrolled, validatePostgresQueryAdmission } from "./hierarchy-reads.js";
import { isCheckedPgExecutor, openPgReadPageLease } from "./pg-executor.js";
import { getPostgresPolicyAuthority, samePostgresPolicyFence } from "./policy-store.js";
import { MAX_QUERY_HYDRATION, readQueryAccessBatchInTransaction } from "./reads.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SerializablePostgresTransaction, SqlValue } from "./sql.js";
import type { PostgresAdapterContext } from "./statements.js";

export interface CreatePostgresAuthorizedQueriesOptions {
	/** The first-party PostgreSQL adapter that serves the queries' resource type. */
	readonly adapter: PostgresSharingAdapter;
	/** The `createVersionedSharing` instance whose policy store shares the adapter's executor. */
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	/** Resolves the actor inside the page transaction, e.g. `createPostgresLocalIdentityProjection().identity`. */
	readonly identity: QueryIdentityResolver<ParameterizedSqlExecutor>;
	/** 1 to 64 trusted query definitions over the adapter's own resource table. */
	readonly queries: readonly QueryDefinition[];
	/** One key or 1 to 8 keys: the first seals, every key opens. Required: there is no random default. */
	readonly listingCursorKey: string | Uint8Array | readonly (string | Uint8Array)[];
	/** `[A-Za-z][A-Za-z0-9_-]{0,63}`; bound into every cursor. */
	readonly environmentId: string;
}

const OPTION_KEYS = [
	"adapter",
	"sharing",
	"identity",
	"queries",
	"listingCursorKey",
	"environmentId",
] as const;

/** Capture the exact option keys from own data properties; `undefined` for anything else. */
function captureOptions(value: unknown): Record<(typeof OPTION_KEYS)[number], unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	const keys = Reflect.ownKeys(descriptors);
	if (
		keys.length !== OPTION_KEYS.length ||
		!OPTION_KEYS.every((key) => {
			const descriptor = descriptors[key];
			return !!descriptor && "value" in descriptor;
		})
	)
		return undefined;
	const captured = Object.create(null) as Record<(typeof OPTION_KEYS)[number], unknown>;
	for (const key of OPTION_KEYS) captured[key] = (descriptors[key] as PropertyDescriptor).value;
	return captured;
}

/** The PostgreSQL storage types each registered column type accepts. `char(n)` pads; never accepted. */
const STORAGE_TYPES: Readonly<Record<ColumnType, readonly string[]>> = Object.freeze({
	integer: Object.freeze(["smallint", "integer", "bigint"]),
	string: Object.freeze(["text", "character varying"]),
	boolean: Object.freeze(["boolean"]),
});

const SOURCE_SQL = `SELECT current_setting('server_encoding') AS encoding, c.relkind::text AS relkind,
 a.attname::text AS name, a.atttypid::regtype::text AS type, a.attnotnull AS not_null
FROM (SELECT to_regclass($1) AS oid) AS target
LEFT JOIN pg_catalog.pg_class AS c ON c.oid = target.oid
LEFT JOIN pg_catalog.pg_attribute AS a ON a.attrelid = target.oid AND a.attnum > 0
 AND NOT a.attisdropped AND a.attname = ANY(CAST($2 AS text[]))`;

const EXPIRY_LIVE_SQL = `SELECT NOT EXISTS (
	SELECT 1 FROM unnest(CAST($1 AS text[])) AS expiry(at)
	WHERE CAST(expiry.at AS timestamptz) <= CAST($2 AS timestamptz)
) AS live`;

const CANONICAL_INTEGER = /^(?:0|-?[1-9][0-9]*)$/;

const unavailable = (): never => {
	throw new ConsistencyUnavailableError("dependency_unavailable");
};

/** Decode one driver value of a registered column exactly, or throw; SQL NULL is `null`. */
function decodeValue(type: ColumnType, value: unknown): QueryScalar | null {
	if (value === null) return null;
	switch (type) {
		case "integer": {
			if (typeof value === "number") return Number.isSafeInteger(value) ? value : unavailable();
			if (typeof value !== "string" || !CANONICAL_INTEGER.test(value)) return unavailable();
			const parsed = Number(value);
			return Number.isSafeInteger(parsed) ? parsed : unavailable();
		}
		case "string":
			return typeof value === "string" ? value : unavailable();
		case "boolean":
			return typeof value === "boolean" ? value : unavailable();
	}
}

const SQL_TYPE: Readonly<Record<ColumnType, string>> = Object.freeze({
	integer: "int8",
	string: "text",
	boolean: "boolean",
});

/**
 * The candidate statement for one page batch. Identifiers come only from the validated registry
 * and are quoted; every caller value is a bound parameter cast to its registered SQL type. Strings
 * compare under `COLLATE "C"` (binary order of the UTF-8 database). The keyset predicate is the
 * exact total order (null rank, value in the declared direction, ID ascending).
 */
export function candidateStatement(input: {
	readonly tenantId: string;
	readonly query: CompiledQuery;
	readonly predicates: readonly NormalizedPredicate[];
	readonly after?: CandidatePosition;
	readonly limit: number;
}): { readonly sql: string; readonly values: readonly SqlValue[] } {
	const { definition, filterColumns } = input.query;
	const values: SqlValue[] = [];
	const bind = (value: QueryScalar, type: ColumnType) => {
		values.push(value);
		return `CAST($${values.length} AS ${SQL_TYPE[type]})`;
	};
	const column = (name: string) => `source.${quoteIdentifier([name])}`;
	const comparable = (name: string, type: ColumnType) =>
		type === "string" ? `${column(name)} COLLATE "C"` : column(name);
	const where = [
		`${comparable(definition.tenantColumn, "string")} = ${bind(input.tenantId, "string")}`,
	];
	for (const predicate of input.predicates) {
		const filter = definition.filters[
			predicate.field
		] as CapturedQueryDefinition["filters"][string];
		const target = comparable(filter.column, filter.type);
		switch (predicate.op) {
			case "isNull":
				where.push(`${column(filter.column)} IS ${predicate.value ? "" : "NOT "}NULL`);
				break;
			case "in":
				where.push(
					`${target} IN (${predicate.value.map((value) => bind(value, filter.type)).join(", ")})`,
				);
				break;
			default: {
				const operator = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" }[predicate.op];
				where.push(`${target} ${operator} ${bind(predicate.value, filter.type)}`);
			}
		}
	}
	const sort = definition.sort;
	const sortValue = comparable(sort.column, sort.type);
	const id = comparable(definition.idColumn, "string");
	if (input.after) {
		const afterId = `${id} > ${bind(input.after.id, "string")}`;
		const isNull = `${column(sort.column)} IS NULL`;
		if (input.after.null) {
			where.push(
				sort.nulls === "first"
					? `((${isNull} AND ${afterId}) OR ${column(sort.column)} IS NOT NULL)`
					: `(${isNull} AND ${afterId})`,
			);
		} else {
			const value = bind(input.after.value as QueryScalar, sort.type);
			const beyond = sort.direction === "asc" ? ">" : "<";
			const keyset = `(${sortValue} ${beyond} ${value} OR (${sortValue} = ${value} AND ${afterId}))`;
			where.push(sort.nulls === "last" ? `(${keyset} OR ${isNull})` : keyset);
		}
	}
	values.push(input.limit);
	const select = [
		`${column(definition.tenantColumn)} AS rolebook_tenant`,
		`${column(definition.idColumn)} AS rolebook_id`,
		`${column(sort.column)} AS rolebook_sort`,
		...filterColumns.map((entry, index) => `${column(entry.column)} AS rolebook_filter_${index}`),
	];
	const sql = `SELECT ${select.join(", ")} FROM ${quoteIdentifier([definition.table])} AS source
WHERE ${where.join(" AND ")}
ORDER BY ${sortValue} ${sort.direction === "asc" ? "ASC" : "DESC"} NULLS ${sort.nulls === "first" ? "FIRST" : "LAST"}, ${id} ASC
LIMIT CAST($${values.length} AS integer)`;
	return Object.freeze({ sql, values: Object.freeze(values) });
}

/** Whether the adapter's authoritative descriptor is exactly this query's unqualified source. */
function sameSource(context: PostgresAdapterContext, definition: CapturedQueryDefinition): boolean {
	const { descriptor } = context;
	const table: unknown = descriptor.table;
	const unqualified =
		typeof table === "string"
			? table
			: Array.isArray(table) && table.length === 1
				? table[0]
				: undefined;
	return (
		context.tenantSqlType === "text" &&
		context.resourceSqlType === "text" &&
		descriptor.resourceType === definition.resourceType &&
		unqualified === definition.table &&
		descriptor.tenantColumn === definition.tenantColumn &&
		descriptor.idColumn === definition.idColumn
	);
}

/**
 * Create the named authorized queries of one PostgreSQL adapter. Every capability is checked here,
 * without database I/O: the original adapter and checked `createPgExecutor` executor, the original
 * versioned sharing instance whose policy store uses that same executor and the adapter's enforced,
 * matching policy fence, a resolver exposing `resolveQueryPrincipalInTransaction`, text tenant and
 * resource columns, and a registry whose source mapping equals the adapter's descriptor. Anything
 * else throws `QueryConfigurationError` before any request is served.
 */
export function createPostgresAuthorizedQueries(
	options: CreatePostgresAuthorizedQueriesOptions,
): AuthorizedQueries {
	let context: PostgresAdapterContext;
	let bridge: ReturnType<typeof getVersionedTransactionRuntime>;
	let policy: ReturnType<typeof getPostgresPolicyAuthority>;
	let resolve: QueryIdentityResolver<ParameterizedSqlExecutor>["resolveQueryPrincipalInTransaction"];
	let captured: Record<(typeof OPTION_KEYS)[number], unknown>;
	try {
		const value = captureOptions(options);
		if (!value) throw new TypeError("options");
		captured = value;
		const adapter = captured.adapter as PostgresSharingAdapter;
		context = getPostgresAdapterAuthority(adapter);
		bridge = getVersionedTransactionRuntime(captured.sharing as object);
		policy = getPostgresPolicyAuthority(bridge.policyStore);
		const identity = captured.identity as QueryIdentityResolver<ParameterizedSqlExecutor> | null;
		const method = identity?.resolveQueryPrincipalInTransaction;
		if (
			typeof method !== "function" ||
			!isCheckedPgExecutor(context.sql) ||
			policy.executor !== context.sql ||
			adapter.policyFence !== "enforced" ||
			!samePostgresPolicyFence(context.options.fencePolicy, policy.fence) ||
			context.tenantSqlType !== "text" ||
			context.resourceSqlType !== "text"
		)
			throw new TypeError("capability");
		resolve = method.bind(identity);
	} catch {
		throw new QueryConfigurationError();
	}
	const sql = context.sql;

	function openPage(deadline: NamedQueryPageDeadline): NamedQueryPageSession {
		const lease = openPgReadPageLease(sql, deadline);
		if (!lease) return unavailable();
		let transaction: SerializablePostgresTransaction | undefined;
		const tx = () => transaction ?? unavailable();
		/** The catalog type of every source column, recorded by `verifySource`. */
		let storage: ReadonlyMap<string, string> | undefined;
		return {
			async begin() {
				transaction = await lease.begin();
				// The lease verified SERIALIZABLE READ ONLY isolation; the clock is the first read after
				// it and precedes every authority read. Only the lease's own `set_config` bounds
				// statement runs before it, so the snapshot is fixed before any authority data is read.
				const clock = await readPostgresAuthorizationClock(transaction);
				return { evaluatedAt: clock.evaluatedAt };
			},
			async selectRuntime({ tenantId, evaluatedAt }) {
				const stored = await policy.readInTransaction(tx(), tenantId);
				return bridge.buildFromStoredState({ ...stored, tenantId, evaluatedAt });
			},
			async resolvePrincipal({ tenantId, subject, evaluatedAt }) {
				return qualifyPostgresResolvedPrincipal(
					context,
					tx(),
					tenantId,
					await resolve({ executor: tx(), tenantId, subject, evaluatedAt }),
				);
			},
			async expiryDependenciesLive({ dependencies, evaluatedAt }) {
				const result = await tx().query(EXPIRY_LIVE_SQL, [
					Object.freeze([...dependencies]),
					evaluatedAt,
				]);
				return result.rows.length === 1 && result.rows[0]?.live === true;
			},
			async verifySource(query) {
				const { definition, filterColumns } = query;
				const expected = new Map<string, ColumnType>([
					[definition.tenantColumn, "string"],
					[definition.idColumn, "string"],
					[definition.sort.column, definition.sort.type],
				]);
				for (const entry of filterColumns) expected.set(entry.column, entry.type);
				const result = await tx().query(SOURCE_SQL, [
					quoteIdentifier([definition.table]),
					Object.freeze([...expected.keys()]),
				]);
				const found = new Map<string, string>();
				for (const row of result.rows) {
					if (row.encoding !== "UTF8" || (row.relkind !== "r" && row.relkind !== "p"))
						unavailable();
					const name = row.name;
					if (typeof name !== "string" || typeof row.type !== "string" || found.has(name))
						unavailable();
					const type = expected.get(name as string) as ColumnType;
					if (!STORAGE_TYPES[type].includes(row.type as string)) unavailable();
					if (
						(name === definition.tenantColumn || name === definition.idColumn) &&
						row.not_null !== true
					)
						unavailable();
					found.set(name as string, row.type as string);
				}
				if (found.size !== expected.size) unavailable();
				storage = found;
			},
			async fetchCandidates(input) {
				if (!storage || input.limit < 1 || input.limit > MAX_QUERY_HYDRATION) unavailable();
				// sharing.inheritance/1: route the tenant before any candidate (an inheriting recursive-
				// reaching type refuses a flat tenant here, so an empty result says nothing either).
				// An enrolled tenant's admission and binding hold before any scan, so an empty result
				// and a matching private row answer alike on a building, quarantined or mismatched one.
				if (await postgresTenantEnrolled(context, tx(), input.tenantId))
					await validatePostgresQueryAdmission(context, tx(), input.tenantId, input.hierarchy);
				const { definition, filterColumns } = input.query;
				const statement = candidateStatement(input);
				const result = await tx().query(statement.sql, statement.values);
				return result.rows.map((row): NamedQuerySourceRow => {
					const columns: Record<string, QueryScalar | null> = Object.create(null);
					filterColumns.forEach((entry, index) => {
						columns[entry.column] = decodeValue(entry.type, row[`rolebook_filter_${index}`]);
					});
					return Object.freeze({
						tenantId: decodeValue("string", row.rolebook_tenant),
						id: decodeValue("string", row.rolebook_id),
						sortValue: decodeValue(definition.sort.type, row.rolebook_sort),
						columns: Object.freeze(columns),
					});
				});
			},
			hydrate(input) {
				return readQueryAccessBatchInTransaction(context, tx(), input);
			},
			commit: () => lease.commit(),
			abort: () => lease.abort(),
			settled: lease.settled,
		};
	}

	return createNamedQueryEngine({
		queries: captured.queries,
		listingCursorKey: captured.listingCursorKey,
		environmentId: captured.environmentId,
		catalog: bridge.definitionResources,
		adapter: captured.adapter as object,
		acceptDefinition: (definition) => sameSource(context, definition),
		driver: { openPage },
	});
}
