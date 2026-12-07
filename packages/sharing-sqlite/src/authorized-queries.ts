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
	type NamedQueryTiming,
	type NormalizedPredicate,
	type QueryDefinition,
	type QueryIdentityResolver,
	QueryConfigurationError,
	type QueryScalar,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority, type SqliteSharingAdapter } from "./adapter.js";
import { readSqliteAuthorizationClock } from "./authorization-clock.js";
import { isBunSqliteQueryExecutor, runSqliteQueryLease } from "./bun-query-executor.js";
import { qualifySqliteResolvedPrincipal } from "./group-graph-fence.js";
/**
 * SQLite named authorized queries (ROLEBOOK-69): the page-session driver for the shared engine in
 * `@rolebook/sharing`. One page is one query lease of the worker-backed executor made by
 * `createBunSqliteQueryExecutor`: a read-only `BEGIN DEFERRED` transaction on one library-owned
 * worker connection whose file snapshot `SCHEMA_SNAPSHOT_SQL` opened before the page reads
 * anything, bounded by the page's remaining deadline. Construction performs no database I/O;
 * everything a deployment must prove about its schema is either checked at page time or is a
 * documented provisioning prerequisite (indexes).
 */
import { sqliteTenantEnrolled, validateSqliteQueryAdmission } from "./hierarchy-reads.js";
import { getSqlitePolicyAuthority, sameSqlitePolicyFence } from "./policy-store.js";
import { MAX_QUERY_HYDRATION, readQueryAccessBatchInTransaction } from "./reads.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

export interface CreateSqliteAuthorizedQueriesOptions {
	/** The first-party SQLite adapter that serves the queries' resource type. */
	readonly adapter: SqliteSharingAdapter;
	/** The `createVersionedSharing` instance whose policy store shares the adapter's executor. */
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	/** Resolves the actor inside the page transaction, e.g. `createSqliteLocalIdentityProjection().identity`. */
	readonly identity: QueryIdentityResolver<ParameterizedSqliteExecutor>;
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

/**
 * The declared SQLite column type each registered type requires. Booleans are stored as INTEGER
 * 0 or 1. The tenant and ID columns are `string`-typed TEXT and must also be `NOT NULL`.
 */
const DECLARED_TYPES: Readonly<Record<ColumnType, string>> = Object.freeze({
	integer: "INTEGER",
	string: "TEXT",
	boolean: "INTEGER",
});

const unavailable = (): never => {
	throw new ConsistencyUnavailableError("dependency_unavailable");
};

/**
 * Decode one fetched value of a registered column exactly, or throw. `storage` is the value's
 * `typeof()` storage class as SQLite reported it in the same row: an INTEGER column holding a
 * REAL, TEXT or BLOB value, or a TEXT column holding a number, is outside the storage profile.
 * SQL NULL is `null`; nothing is coerced.
 */
export function decodeStoredValue(
	type: ColumnType,
	value: unknown,
	storage: unknown,
): QueryScalar | null {
	if (storage === "null") return value === null ? null : unavailable();
	const integer =
		storage === "integer" && typeof value === "number" && Number.isSafeInteger(value)
			? value
			: storage === "integer" &&
				  typeof value === "bigint" &&
				  value >= BigInt(Number.MIN_SAFE_INTEGER) &&
				  value <= BigInt(Number.MAX_SAFE_INTEGER)
				? Number(value)
				: undefined;
	switch (type) {
		case "integer":
			return integer ?? unavailable();
		case "string":
			return storage === "text" && typeof value === "string" ? value : unavailable();
		case "boolean":
			return integer === 0 ? false : integer === 1 ? true : unavailable();
	}
}

/** A bound value of a registered type: integers as exact INTEGER, booleans as INTEGER 0 or 1. */
function bindable(type: ColumnType, value: QueryScalar): SqlValue {
	if (type === "string") return value as string;
	if (type === "boolean") return value === true ? 1n : 0n;
	return BigInt(value as number);
}

/**
 * The candidate statement for one page batch. Identifiers come only from the validated registry
 * and are quoted; the table is read from `main`, so a temporary table cannot shadow it. Every
 * caller value is a bound parameter of its registered type. Text compares and orders under
 * `COLLATE BINARY` (code point order in the UTF-8 database the worker requires). The order and
 * the keyset predicate are the exact total order: an explicit null rank (0 first, 1 last, both
 * ascending), the value in the declared direction, the ID ascending.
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
	const bind = (value: SqlValue) => {
		values.push(value);
		return "?";
	};
	const column = (name: string) => `source.${quoteIdentifier([name])}`;
	const comparable = (name: string, type: ColumnType) =>
		type === "string" ? `${column(name)} COLLATE BINARY` : column(name);
	const where = [`${comparable(definition.tenantColumn, "string")} = ${bind(input.tenantId)}`];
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
					`${target} IN (${predicate.value.map((value) => bind(bindable(filter.type, value))).join(", ")})`,
				);
				break;
			default: {
				const operator = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" }[predicate.op];
				where.push(`${target} ${operator} ${bind(bindable(filter.type, predicate.value))}`);
			}
		}
	}
	const sort = definition.sort;
	const sortValue = comparable(sort.column, sort.type);
	const id = comparable(definition.idColumn, "string");
	// The null rank: nulls first ranks NULL 0 and a value 1; nulls last ranks a value 0, NULL 1.
	const rank = `(${column(sort.column)} IS ${sort.nulls === "first" ? "NOT " : ""}NULL)`;
	const direction = sort.direction === "asc" ? "ASC" : "DESC";
	if (input.after) {
		// Every placeholder is bound in the order it appears in the text, left to right.
		const afterRank = input.after.null === (sort.nulls === "first") ? 0n : 1n;
		const laterRank = `${rank} > ${bind(afterRank)}`;
		const sameRank = `${rank} = ${bind(afterRank)}`;
		let withinRank: string;
		if (input.after.null) withinRank = `${id} > ${bind(input.after.id)}`;
		else {
			const value = bindable(sort.type, input.after.value as QueryScalar);
			const beyond = `${sortValue} ${sort.direction === "asc" ? ">" : "<"} ${bind(value)}`;
			const equal = `${sortValue} = ${bind(value)}`;
			withinRank = `${beyond} OR (${equal} AND ${id} > ${bind(input.after.id)})`;
		}
		where.push(`(${laterRank} OR (${sameRank} AND (${withinRank})))`);
	}
	values.push(BigInt(input.limit));
	const select = [
		`${column(definition.tenantColumn)} AS rolebook_tenant`,
		`typeof(${column(definition.tenantColumn)}) AS rolebook_tenant_type`,
		`${column(definition.idColumn)} AS rolebook_id`,
		`typeof(${column(definition.idColumn)}) AS rolebook_id_type`,
		`${column(sort.column)} AS rolebook_sort`,
		`typeof(${column(sort.column)}) AS rolebook_sort_type`,
		...filterColumns.flatMap((entry, index) => [
			`${column(entry.column)} AS rolebook_filter_${index}`,
			`typeof(${column(entry.column)}) AS rolebook_filter_type_${index}`,
		]),
	];
	const sql = `SELECT ${select.join(", ")} FROM ${quoteIdentifier(["main", definition.table])} AS source
WHERE ${where.join(" AND ")}
ORDER BY ${rank} ASC, ${sortValue} ${direction}, ${id} ASC
LIMIT ?`;
	return Object.freeze({ sql, values: Object.freeze(values) });
}

const SOURCE_TABLE_SQL = `SELECT t.type AS kind, (SELECT encoding FROM pragma_encoding) AS encoding
FROM pragma_table_list AS t WHERE t.schema = 'main' AND t.name = ?`;
const SOURCE_COLUMNS_SQL = `SELECT name, type, "notnull" AS not_null, hidden FROM pragma_table_xinfo(?, 'main')`;
const EXPIRY_LIVE_SQL = "SELECT NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value <= ?) AS live";

/** Exact epoch milliseconds of an ISO 8601 UTC millisecond instant, or throw. */
function exactInstant(value: unknown): number {
	const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isSafeInteger(at) && new Date(at).toISOString() === value ? at : unavailable();
}

/** Whether the adapter's authoritative descriptor is exactly this query's unqualified source. */
function sameSource(context: SqliteAdapterContext, definition: CapturedQueryDefinition): boolean {
	const { descriptor } = context;
	return (
		descriptor.resourceType === definition.resourceType &&
		context.applicationTable === definition.table &&
		descriptor.tenantColumn === definition.tenantColumn &&
		descriptor.idColumn === definition.idColumn
	);
}

/** One page's lease: the transaction executor once open, and how the lease ends. */
interface PageLease {
	readonly transaction: ParameterizedSqliteExecutor;
	/** End the read transaction cleanly; resolves once the lease released its worker. */
	finish(): Promise<void>;
}

/**
 * Create the named authorized queries of one SQLite adapter. Every capability is checked here,
 * without database I/O: the original adapter on a worker-backed executor made by
 * `createBunSqliteQueryExecutor` (by provenance), the original versioned sharing instance whose
 * policy store uses that same executor object and the adapter's enforced, matching policy fence,
 * a resolver exposing `resolveQueryPrincipalInTransaction`, and a registry whose source mapping
 * equals the adapter's descriptor. The synchronous Bun executor, libSQL and any other executor are
 * refused for this profile. Anything else throws `QueryConfigurationError` before any request is
 * served.
 */
export function createSqliteAuthorizedQueries(
	options: CreateSqliteAuthorizedQueriesOptions,
): AuthorizedQueries {
	return createSqliteAuthorizedQueriesWithTiming(options, undefined);
}

/** The constructor behind `createSqliteAuthorizedQueries`, with the engine's timing for tests. */
export function createSqliteAuthorizedQueriesWithTiming(
	options: unknown,
	timing: NamedQueryTiming | undefined,
): AuthorizedQueries {
	let context: SqliteAdapterContext;
	let bridge: ReturnType<typeof getVersionedTransactionRuntime>;
	let policy: NonNullable<ReturnType<typeof getSqlitePolicyAuthority>>;
	let resolve: QueryIdentityResolver<ParameterizedSqliteExecutor>["resolveQueryPrincipalInTransaction"];
	let captured: Record<(typeof OPTION_KEYS)[number], unknown>;
	try {
		const value = captureOptions(options);
		if (!value) throw new TypeError("options");
		captured = value;
		const adapter = captured.adapter as SqliteSharingAdapter;
		const authority = getSqliteAdapterAuthority(adapter);
		bridge = getVersionedTransactionRuntime(captured.sharing as object);
		const store = getSqlitePolicyAuthority(bridge.policyStore);
		const identity = captured.identity as QueryIdentityResolver<ParameterizedSqliteExecutor> | null;
		const method = identity?.resolveQueryPrincipalInTransaction;
		if (
			!authority ||
			!store ||
			typeof method !== "function" ||
			!isBunSqliteQueryExecutor(authority.sql) ||
			store.executor !== authority.sql ||
			adapter.policyFence !== "enforced" ||
			!authority.options.fencePolicy ||
			!sameSqlitePolicyFence(authority.options.fencePolicy, store.active)
		)
			throw new TypeError("capability");
		context = authority;
		policy = store;
		resolve = method.bind(identity);
	} catch {
		throw new QueryConfigurationError();
	}
	const executor = context.sql;

	function openPage(deadline: NamedQueryPageDeadline): NamedQueryPageSession {
		let lease: PageLease | undefined;
		let ended = false;
		let markSettled!: () => void;
		const settled = new Promise<void>((resolveSettled) => {
			markSettled = resolveSettled;
		});
		/** Ends the lease's operation: resolved to finish cleanly, rejected to abandon it. */
		let end: { resolve(): void; reject(error: unknown): void } | undefined;
		const tx = () => (!ended && lease ? lease.transaction : unavailable());
		/** Whether `verifySource` proved the source for this page. */
		let verified = false;
		return {
			async begin() {
				if (lease || ended || end) unavailable();
				// One lease per page with what is left of the page deadline; never below 1 ms.
				const remainingMs = deadline.remainingMs();
				if (!Number.isSafeInteger(remainingMs) || remainingMs < 1) unavailable();
				const operationEnd = new Promise<void>((resolveEnd, rejectEnd) => {
					end = { resolve: resolveEnd, reject: rejectEnd };
				});
				operationEnd.catch(() => undefined);
				let opened!: (transaction: ParameterizedSqliteExecutor) => void;
				const open = new Promise<ParameterizedSqliteExecutor>((resolveOpen) => {
					opened = resolveOpen;
				});
				const running = runSqliteQueryLease(executor, { remainingMs }, async (transaction) => {
					opened(transaction);
					await operationEnd;
				});
				running.then(markSettled, markSettled);
				// A lease refused before its transaction opened (capacity, closed executor, failed
				// BEGIN, elapsed deadline) answers here.
				const transaction = await Promise.race([open, running.then(unavailable, unavailable)]);
				lease = {
					transaction,
					finish: async () => {
						end?.resolve();
						await running;
					},
				};
				// The lease ran SCHEMA_SNAPSHOT_SQL right after BEGIN DEFERRED, so the file snapshot is
				// open. The database clock is the page's first statement, before any authority read.
				const clock = await readSqliteAuthorizationClock(tx());
				return { evaluatedAt: clock.evaluatedAt };
			},
			async selectRuntime({ tenantId, evaluatedAt }) {
				const stored = await policy.readInTransaction(tx(), tenantId);
				return bridge.buildFromStoredState({ ...stored, tenantId, evaluatedAt });
			},
			async resolvePrincipal({ tenantId, subject, evaluatedAt }) {
				return qualifySqliteResolvedPrincipal(
					context,
					tx(),
					tenantId,
					await resolve({ executor: tx(), tenantId, subject, evaluatedAt }),
				);
			},
			async expiryDependenciesLive({ dependencies, evaluatedAt }) {
				const at = exactInstant(evaluatedAt);
				const expiries = dependencies.map(exactInstant);
				const result = await tx().query(EXPIRY_LIVE_SQL, [JSON.stringify(expiries), at]);
				return result.rows.length === 1 && result.rows[0]?.live === 1;
			},
			async verifySource(query) {
				const { definition, filterColumns } = query;
				const table = await tx().query(SOURCE_TABLE_SQL, [definition.table]);
				const found = table.rows[0];
				if (table.rows.length !== 1 || found?.kind !== "table" || found.encoding !== "UTF-8")
					unavailable();
				const expected = new Map<string, ColumnType>([
					[definition.tenantColumn, "string"],
					[definition.idColumn, "string"],
					[definition.sort.column, definition.sort.type],
				]);
				for (const entry of filterColumns) expected.set(entry.column, entry.type);
				const columns = await tx().query(SOURCE_COLUMNS_SQL, [definition.table]);
				const seen = new Set<string>();
				for (const row of columns.rows) {
					const name = row.name;
					if (typeof name !== "string" || !expected.has(name)) continue;
					const type = expected.get(name) as ColumnType;
					if (
						seen.has(name) ||
						row.hidden !== 0 ||
						typeof row.type !== "string" ||
						row.type.toUpperCase() !== DECLARED_TYPES[type] ||
						((name === definition.tenantColumn || name === definition.idColumn) &&
							row.not_null !== 1)
					)
						unavailable();
					seen.add(name);
				}
				if (seen.size !== expected.size) unavailable();
				verified = true;
			},
			async fetchCandidates(input) {
				if (!verified || input.limit < 1 || input.limit > MAX_QUERY_HYDRATION) unavailable();
				// sharing.inheritance/1: route the tenant before any candidate (an inheriting recursive-
				// reaching type refuses a flat tenant here, so an empty result says nothing either).
				// An enrolled tenant's admission and binding hold before any scan, so an empty result
				// and a matching private row answer alike on a building, quarantined or mismatched one.
				if (await sqliteTenantEnrolled(context, tx(), input.tenantId))
					await validateSqliteQueryAdmission(
						context,
						tx(),
						input.tenantId,
						input.hierarchy,
						input.evaluatedAt,
					);
				const { definition, filterColumns } = input.query;
				const statement = candidateStatement(input);
				const result = await tx().query<SqlRow>(statement.sql, statement.values);
				return result.rows.map((row): NamedQuerySourceRow => {
					const columns: Record<string, QueryScalar | null> = Object.create(null);
					filterColumns.forEach((entry, index) => {
						columns[entry.column] = decodeStoredValue(
							entry.type,
							row[`rolebook_filter_${index}`],
							row[`rolebook_filter_type_${index}`],
						);
					});
					return Object.freeze({
						tenantId: decodeStoredValue("string", row.rolebook_tenant, row.rolebook_tenant_type),
						id: decodeStoredValue("string", row.rolebook_id, row.rolebook_id_type),
						sortValue: decodeStoredValue(
							definition.sort.type,
							row.rolebook_sort,
							row.rolebook_sort_type,
						),
						columns: Object.freeze(columns),
					});
				});
			},
			hydrate(input) {
				return readQueryAccessBatchInTransaction(context, tx(), input);
			},
			async commit() {
				const current = lease;
				if (!current || ended) unavailable();
				ended = true;
				await (current as PageLease).finish();
			},
			abort() {
				ended = true;
				if (end) end.reject(new ConsistencyUnavailableError("dependency_unavailable"));
				else markSettled();
			},
			settled,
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
		...(timing ? { timing } : {}),
	});
}
