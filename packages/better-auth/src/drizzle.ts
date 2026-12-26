/**
 * `@rolebook/better-auth/drizzle`: Rolebook Sharing for a Better Auth that runs on Drizzle over
 * PostgreSQL. Server only. `createDrizzlePostgresAuthBinding()` builds Better Auth's official Drizzle
 * adapter itself (provider `pg`, transactions on) and returns a branded binding: give
 * `binding.database` to `betterAuth({ database })` and the binding to
 * `createDrizzleBetterAuthSharing({ storage: { pool, authBinding: binding } })`. The kit then
 * proves, at construction and again before any migration DDL, that the Drizzle handle and the pool
 * reach the same PostgreSQL database, and that the Drizzle schema, the live catalog and the pool
 * role agree about Better Auth's user and member tables.
 */
import { types } from "node:util";
import type { PostgresResourceDescriptor } from "@rolebook/sharing-postgres";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { entityKind, getTableColumns, is, type SQL, sql, Table } from "drizzle-orm";
import {
	getMaterializedViewConfig,
	getTableConfig,
	getViewConfig,
	isPgEnum,
	isPgSequence,
	PgDatabase,
	PgCustomColumn,
	PgMaterializedView,
	PgTable,
	PgView,
} from "drizzle-orm/pg-core";
import {
	type DrizzleModelMapping,
	type DrizzlePostgresAuthBinding,
	type DrizzleProbe,
	type DrizzleProbeQuery,
	type DrizzleRelation,
	registerDrizzleBinding,
} from "./drizzle-binding.js";
import { RolebookConfigurationError, refuse } from "./errors.js";
import type {
	BetterAuthSharingResources,
	CreateBetterAuthSharingOptions,
	PostgresStorage,
} from "./factory.js";
import { DRIZZLE_LABELS } from "./orm-binding.js";
import { createOrmBetterAuthSharing } from "./orm-factory.js";
import { pgObjectName, pgSchema } from "./pg-identifier.js";
import type { PostgresBetterAuthSharingKit } from "./postgres.js";
import { resolveTables } from "./tables.js";

export type { DrizzlePostgresAuthBinding } from "./drizzle-binding.js";

/** Better Auth's `modelName` and `fields` renames of one model, exactly as given to Better Auth. */
export interface DrizzleModelRename<TField extends string> {
	readonly modelName?: string;
	readonly fields?: { readonly [K in TField]?: string };
}

export interface CreateDrizzlePostgresAuthBindingOptions {
	/**
	 * The application's Drizzle PostgreSQL database over a `pg` pool: `drizzle-orm/node-postgres`
	 * with a `pg.Pool` client, on drizzle-orm 0.45 or 1.0. Refused: any other driver, a node-postgres database over a single
	 * `pg.Client`, a SQLite or MySQL database, a `withReplicas()` handle, a transaction handle and a
	 * database with a Drizzle query cache.
	 */
	readonly db: object;
	/**
	 * The Drizzle schema object Better Auth's adapter addresses tables through: each table under
	 * Better Auth's model name, each column under its field name. Required: Rolebook derives the
	 * physical user and member tables and columns from it. Its entries are read once; later changes
	 * to the object reach neither Rolebook nor Better Auth's adapter.
	 */
	readonly schema: Readonly<Record<string, unknown>>;
	/** Better Auth's Drizzle `usePlural`: schema keys are model names with an `s`. */
	readonly usePlural?: boolean;
	/**
	 * The renames given to Better Auth, when any: `user` as `betterAuth({ user: { modelName, fields } })`,
	 * `member` as `organization({ schema: { member: { modelName, fields } } })`. `rolebook(kit)` checks
	 * them against Better Auth's resolved schema at init.
	 */
	readonly models?: {
		readonly user?: DrizzleModelRename<"email" | "emailVerified" | "name">;
		readonly member?: DrizzleModelRename<"organizationId" | "userId" | "role">;
	};
}

function mismatch(message: string): never {
	refuse("IDENTITY_SCHEMA_MISMATCH", message);
}

/** `text` with `$1`, `$2`, ... placeholders as one Drizzle SQL value with bound parameters. */
function statement(text: string, values: readonly unknown[]): SQL {
	const chunks: SQL[] = [];
	let last = 0;
	for (const match of text.matchAll(/\$(\d+)/g)) {
		const index = Number(match[1]) - 1;
		if (!(index >= 0 && index < values.length))
			throw new RangeError(`placeholder ${match[0]} has no value`);
		chunks.push(sql.raw(text.slice(last, match.index)), sql`${values[index]}`);
		last = (match.index ?? 0) + match[0].length;
	}
	chunks.push(sql.raw(text.slice(last)));
	return sql.join(chunks);
}

/** The rows of a node-postgres Drizzle `execute` result. */
function rowsOf(result: unknown): readonly Readonly<Record<string, unknown>>[] {
	const rows = (result as { readonly rows?: unknown } | null | undefined)?.rows;
	if (Array.isArray(rows)) return rows as Record<string, unknown>[];
	throw new Error("the Drizzle database returned no rows array");
}

interface Executes {
	execute(query: SQL): Promise<unknown>;
}

function probeOf(db: PgDatabase<never, never>): DrizzleProbe {
	const bind =
		(handle: Executes): DrizzleProbeQuery =>
		async (text, values = []) =>
			rowsOf(await handle.execute(statement(text, values)));
	return Object.freeze({
		query: bind(db as unknown as Executes),
		transaction: <T>(run: (query: DrizzleProbeQuery) => Promise<T>): Promise<T> =>
			(db as unknown as { transaction(fn: (tx: Executes) => Promise<T>): Promise<T> }).transaction(
				(tx) => run(bind(tx)),
			),
	});
}

/** The `entityKind` names of `value`'s class and its ancestors. */
function kinds(value: unknown): Set<string> {
	const names = new Set<string>();
	let proto = typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : null;
	while (proto !== null && proto !== Object.prototype) {
		const kind = (proto.constructor as { readonly [entityKind]?: unknown } | undefined)?.[
			entityKind
		];
		if (typeof kind === "string") names.add(kind);
		proto = Object.getPrototypeOf(proto);
	}
	return names;
}

/** Drizzle PostgreSQL sessions whose `transaction()` always throws: no interactive transactions. */
const NO_TRANSACTION_SESSIONS = ["NeonHttpSession", "XataHttpSession", "PgRemoteSession"];

/**
 * drizzle-orm's own pool test in `NodePgSession.transaction()`, narrowed: the client's own class
 * name contains `Pool` (`pg.Pool` is `BoundPool`). Drizzle also treats a renamed subclass of
 * `pg.Pool` as a pool; that one is refused here, which only refuses more.
 */
function isPool(client: unknown): boolean {
	if (typeof client !== "object" || client === null) return false;
	const name = (
		Object.getPrototypeOf(client)?.constructor as { readonly name?: unknown } | undefined
	)?.name;
	return (
		typeof name === "string" &&
		name.includes("Pool") &&
		typeof (client as { readonly connect?: unknown }).connect === "function"
	);
}

/** What decides the name and the value Drizzle sends for a column, by release. */
interface ColumnDialect {
	/** drizzle-orm 0.45: the dialect names key-named columns per query, after `casing`. */
	readonly casing?: { getColumnCasing(column: unknown): string } | undefined;
	/**
	 * drizzle-orm 1.0: a column carries its final name, and the dialect converts values by the
	 * column's type. `codecsOf` lists every conversion of a column, `undefined` where there is none.
	 */
	readonly codecs?: { codecsOf(column: unknown): Readonly<Record<string, unknown>> } | undefined;
}

/** The dialect's column naming, refused unless it is one of the two known kinds. */
function columnDialect(dialect: unknown): ColumnDialect {
	const { casing, codecs } = (dialect ?? {}) as ColumnDialect;
	if (
		codecs === undefined &&
		kinds(casing).has("CasingCache") &&
		typeof casing?.getColumnCasing === "function"
	)
		return { casing };
	if (
		casing === undefined &&
		kinds(codecs).has("CodecsCollection") &&
		typeof codecs?.codecsOf === "function"
	)
		return { codecs };
	return refuse(
		"ADAPTER_UNSUPPORTED",
		"db's Drizzle dialect does not show how it names and converts columns; use drizzle-orm 0.45 or 1.0",
	);
}

/**
 * Whether `session` may answer a read from a query cache. drizzle-orm 0.45 always sets
 * `session.cache`, by default to a `NoopCache` itself (not a subclass, which could cache).
 * drizzle-orm 1.0.0-rc.6 has no query cache, so there any member named like one is refused.
 */
function mayCache(db: object, session: object, dialect: object): boolean {
	if ("cache" in session) {
		const cache = session.cache;
		const cacheClass =
			typeof cache === "object" && cache !== null
				? (Object.getPrototypeOf(cache)?.constructor as object | undefined)
				: undefined;
		const noop =
			cacheClass !== undefined &&
			Object.hasOwn(cacheClass, entityKind) &&
			(cacheClass as { readonly [entityKind]?: unknown })[entityKind] === "NoopCache";
		const $cache = (db as { readonly $cache?: { readonly strategy?: unknown } }).$cache;
		return !noop || typeof $cache?.strategy === "function";
	}
	const options = (session as { readonly options?: object }).options ?? {};
	for (const holder of [db, session, options, dialect])
		for (const member in holder) if (/cache/i.test(member)) return true;
	return false;
}

/**
 * Refuse a Drizzle handle Rolebook cannot rely on: not PostgreSQL, a `withReplicas()` handle (not a
 * `PgDatabase` on drizzle-orm 0.45, an object inheriting from the primary on 1.0), a transaction handle, a driver other than node-postgres, a
 * node-postgres database over one `pg.Client` (Drizzle then runs `transaction()` on that same
 * connection, so another request's autocommit write lands inside an open transaction and is lost
 * when it rolls back), or a configured query cache (Better Auth's session reads could be answered
 * from it after a revocation). Returns how Drizzle names and converts columns.
 */
function checkDatabase(db: unknown): ColumnDialect {
	// A database sets its own `session`; a handle that inherits one routes some calls elsewhere.
	if (!is(db, PgDatabase) || !Object.hasOwn(db, "session") || "$replicas" in db)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"db must be a Drizzle PostgreSQL database; SQLite, MySQL and withReplicas() handles are refused (Better Auth would read sessions from a replica)",
		);
	const dbKinds = kinds(db);
	// `PgTransaction` on drizzle-orm 0.45, `PgAsyncTransaction` on 1.0; both count their savepoints.
	if (dbKinds.has("PgTransaction") || dbKinds.has("PgAsyncTransaction") || "nestedIndex" in db)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"db is a Drizzle transaction; pass the database Better Auth uses for every request",
		);
	const { session, dialect } = db as unknown as {
		readonly session?: { readonly client?: unknown };
		readonly dialect?: object;
	};
	const sessionKinds = kinds(session);
	if (!sessionKinds.has("PgSession"))
		refuse("ADAPTER_UNSUPPORTED", "db has no Drizzle PostgreSQL session");
	for (const kind of NO_TRANSACTION_SESSIONS)
		if (sessionKinds.has(kind))
			refuse(
				"ADAPTER_UNSUPPORTED",
				`db's driver (${kind}) has no interactive transactions; Better Auth's adapter and Rolebook's proofs need them (use drizzle-orm/node-postgres over a pg.Pool)`,
			);
	if (!sessionKinds.has("NodePgSession"))
		refuse(
			"ADAPTER_UNSUPPORTED",
			`db's driver (${[...sessionKinds][0] ?? "unknown"}) is not supported for Sharing; use drizzle-orm/node-postgres over a pg.Pool`,
		);
	if (session === undefined || !isPool(session.client))
		refuse(
			"ADAPTER_UNSUPPORTED",
			"db runs on a single pg.Client: Drizzle would run every transaction on that one connection, so a concurrent request's write could join an open transaction and be rolled back with it; build db over a pg.Pool",
		);
	if (mayCache(db, session, dialect ?? {}))
		refuse(
			"ADAPTER_UNSUPPORTED",
			"db has a Drizzle query cache; Better Auth's session and member reads must reach the database, so build the binding over a Drizzle database without `cache`",
		);
	return columnDialect(dialect);
}

/**
 * Whether a `customType` column maps values between Better Auth and PostgreSQL, or `undefined` when
 * this drizzle-orm release does not show it. drizzle-orm 0.45 keeps `toDriver` and `fromDriver` as
 * the column's `mapTo` and `mapFrom` (private in its types, public at run time). drizzle-orm 1.0
 * sets them as the column's own `mapToDriverValue` and `mapFromDriverValue`, whose default is a
 * function marked `isNoop`, and adds two mappers for values read through JSON.
 */
function mapsValues(column: object): boolean | undefined {
	const mappers = column as {
		readonly mapTo?: unknown;
		readonly mapFrom?: unknown;
		readonly mapToDriverValue?: { readonly isNoop?: unknown };
		readonly mapFromDriverValue?: { readonly isNoop?: unknown };
		readonly mapFromJsonValue?: unknown;
		readonly jsonSelectIdentifier?: unknown;
	};
	if (Object.hasOwn(column, "mapTo") && Object.hasOwn(column, "mapFrom"))
		return typeof mappers.mapTo === "function" || typeof mappers.mapFrom === "function";
	if (!Object.hasOwn(column, "mapToDriverValue") || !Object.hasOwn(column, "mapFromDriverValue"))
		return undefined;
	return (
		mappers.mapToDriverValue?.isNoop !== true ||
		mappers.mapFromDriverValue?.isNoop !== true ||
		mappers.mapFromJsonValue !== undefined ||
		mappers.jsonSelectIdentifier !== undefined
	);
}

/**
 * The tables Drizzle's `db.query` reads under `key`: from the schema given to `drizzle()` on
 * drizzle-orm 0.45, from its relations on 1.0 (which look a table up again by the relation's name).
 */
function queryTables(db: object, key: string): readonly unknown[] {
	const { fullSchema, relations } = ((db as { readonly _?: unknown })._ ?? {}) as {
		readonly fullSchema?: Readonly<Record<string, unknown>> | null;
		readonly relations?: Readonly<Record<string, { name?: string; table?: unknown }>> | null;
	};
	const tables: unknown[] = [];
	if (typeof fullSchema === "object" && fullSchema !== null) {
		if (Object.hasOwn(fullSchema, key)) tables.push(fullSchema[key]);
	} else if (typeof relations !== "object" || relations === null)
		refuse("ADAPTER_UNSUPPORTED", "db does not show which tables its db.query reads");
	if (typeof relations === "object" && relations !== null && Object.hasOwn(relations, key)) {
		const relation = relations[key];
		tables.push(relation?.table, relations[relation?.name ?? key]?.table);
	}
	return tables;
}

const USER_FIELDS = ["id", "email", "emailVerified", "name"] as const;
const MEMBER_FIELDS = ["id", "organizationId", "userId", "role"] as const;

function renameOf(
	rename: DrizzleModelRename<string> | undefined,
	model: string,
): { readonly modelName: string; readonly fields: Readonly<Record<string, string>> } {
	if (rename === undefined) return { modelName: model, fields: {} };
	if (typeof rename !== "object" || rename === null)
		refuse("INVALID_OPTIONS", `models.${model} must be an object`);
	const modelName = rename.modelName ?? model;
	if (typeof modelName !== "string" || modelName.length === 0)
		refuse("INVALID_OPTIONS", `models.${model}.modelName must be a non-empty string`);
	const fields: Record<string, string> = {};
	for (const [field, name] of Object.entries(rename.fields ?? {})) {
		if (typeof name !== "string" || name.length === 0)
			refuse("INVALID_OPTIONS", `models.${model}.fields.${field} must be a non-empty string`);
		fields[field] = name;
	}
	return { modelName, fields };
}

/**
 * Why `table` is not a plain base `pgTable()`, or `undefined` when it is one: an
 * `alias(table, "x")` (a Proxy whose `getTableConfig()` name is the alias, while Better Auth's
 * adapter writes and reads the underlying table) or any other Proxy over a table. drizzle-orm marks
 * a base table with an own `Table.Symbol.IsAlias` of `false` and its alias Proxy answers `true`; a
 * release without those symbols cannot show the difference, so it is refused too.
 */
function baseTableProblem(table: object): string | undefined {
	const symbols = (Table as unknown as { readonly Symbol?: Readonly<Record<string, unknown>> })
		.Symbol;
	const isAlias = symbols?.IsAlias;
	const name = symbols?.Name;
	const originalName = symbols?.OriginalName;
	if (typeof isAlias !== "symbol" || typeof name !== "symbol" || typeof originalName !== "symbol")
		return "cannot be told apart from an alias: this drizzle-orm release does not mark aliased tables";
	const read = table as Readonly<Record<symbol, unknown>>;
	const own = Object.getOwnPropertyDescriptor(table, isAlias);
	if (
		types.isProxy(table) ||
		own === undefined ||
		!("value" in own) ||
		own.value !== false ||
		read[isAlias] !== false ||
		typeof read[name] !== "string" ||
		read[name] !== read[originalName]
	)
		return "is an aliased or wrapped Drizzle table";
	return undefined;
}

/**
 * Run `inspect` over a schema entry; when the entry is a Proxy (an `alias()`, any other wrapper, or
 * a revoked Proxy whose every trap throws), an error from its traps is `IDENTITY_SCHEMA_MISMATCH`
 * instead of a raw `TypeError`. A Rolebook configuration error passes through unchanged.
 */
function inspectEntry<T>(key: string, value: unknown, inspect: () => T): T {
	if (!types.isProxy(value)) return inspect();
	try {
		return inspect();
	} catch (error) {
		if (error instanceof RolebookConfigurationError) throw error;
		return mismatch(
			`schema.${key} is a Proxy that cannot be inspected (${error instanceof Error ? error.message : String(error)}); give the base pgTable() itself`,
		);
	}
}

/** Refuse a user or member table that is not a plain base `pgTable()` (`baseTableProblem`). */
function assertBaseTable(table: object, key: string): void {
	const problem = baseTableProblem(table);
	if (problem !== undefined)
		mismatch(
			`schema.${key} ${problem}; Better Auth's adapter would read the underlying table while Rolebook checked the alias's name. Give the base pgTable() itself`,
		);
}

/**
 * Every key of the binding's schema whose entry is not a plain base `pgTable()` (a view, a
 * subquery, an alias or other Proxy over a table, an enum, ...), with why. `rolebook(kit)` refuses
 * any of them that Better Auth addresses as one of its models: Better Auth's Drizzle adapter would
 * select through one relation and delete through another, so a revoked session could stay readable.
 */
function nonBaseTablesOf(schema: Readonly<Record<string, unknown>>): ReadonlyMap<string, string> {
	const problems = new Map<string, string>();
	for (const [key, value] of Object.entries(schema)) {
		// Every Proxy is a problem; it is named without running any of its traps.
		const problem = types.isProxy(value)
			? "is an aliased or wrapped Drizzle table"
			: is(value, PgTable)
				? baseTableProblem(value)
				: "is not a Drizzle PostgreSQL base table (a view, subquery or other value)";
		if (problem !== undefined) problems.set(key, problem);
	}
	return problems;
}

/**
 * One model's Drizzle table, the column of each field, and the physical names: each column's name
 * as Drizzle sends it, after the `casing` of the database (drizzle-orm 0.45) or table (1.0). Column types are not judged here: the live
 * catalog check decides (so `citext` and other custom types are judged by what PostgreSQL holds).
 */
function mapModel<F extends string>(
	schema: Readonly<Record<string, unknown>>,
	dialect: ColumnDialect,
	model: "user" | "member",
	fields: readonly F[],
	rename: { readonly modelName: string; readonly fields: Readonly<Record<string, string>> },
	usePlural: boolean,
): {
	readonly mapping: DrizzleModelMapping;
	readonly table: { readonly schema: string | undefined; readonly name: string };
	readonly columns: Readonly<Record<F, string>>;
} {
	const key = usePlural ? `${rename.modelName}s` : rename.modelName;
	const table = Object.hasOwn(schema, key) ? schema[key] : undefined;
	if (table === undefined)
		mismatch(`the Drizzle schema has no table under "${key}" (Better Auth's ${model} model)`);
	if (types.isProxy(table))
		mismatch(
			`schema.${key} is an aliased or wrapped Drizzle table; Better Auth's adapter would read the underlying table while Rolebook checked the alias's name. Give the base pgTable() itself`,
		);
	if (is(table, Table) && !is(table, PgTable))
		refuse("ADAPTER_UNSUPPORTED", `schema.${key} is not a Drizzle PostgreSQL table`);
	if (!is(table, PgTable)) mismatch(`schema.${key} is not a Drizzle PostgreSQL table`);
	assertBaseTable(table, key);
	const config = getTableConfig(table);
	const declared = getTableColumns(table);
	const fieldKeys: Record<string, string> = {};
	const columns = {} as Record<F, string>;
	for (const field of fields) {
		// Better Auth never renames `id`; its adapter addresses it as `id`.
		const columnKey = field === "id" ? "id" : (rename.fields[field] ?? field);
		const column = Object.hasOwn(declared, columnKey) ? declared[columnKey] : undefined;
		if (column === undefined)
			mismatch(`the Drizzle table "${key}" has no column under "${columnKey}" (${model}.${field})`);
		// Rolebook reads the stored value; a custom type that maps values would show Better Auth another.
		const mapped = is(column, PgCustomColumn) ? mapsValues(column) : false;
		if (mapped === undefined)
			mismatch(
				`the Drizzle column "${key}.${columnKey}" (${model}.${field}) is a customType whose value mappers this drizzle-orm release does not expose, so Rolebook cannot tell that it stores values unchanged`,
			);
		if (mapped)
			mismatch(
				`the Drizzle column "${key}.${columnKey}" (${model}.${field}) is a customType with toDriver or fromDriver: Rolebook reads the stored value, so Better Auth and Rolebook would see different values; declare it without value mappers`,
			);
		// So would a codec. drizzle-orm's own table has none for the column types Rolebook accepts.
		if (dialect.codecs !== undefined) {
			const conversions: unknown = dialect.codecs.codecsOf(column);
			if (typeof conversions !== "object" || conversions === null)
				refuse(
					"ADAPTER_UNSUPPORTED",
					`db's Drizzle dialect does not show the codecs of the column "${key}.${columnKey}" (${model}.${field}); use drizzle-orm 0.45 or 1.0`,
				);
			for (const conversion of Object.values(conversions))
				if (conversion !== undefined)
					mismatch(
						`the Drizzle column "${key}.${columnKey}" (${model}.${field}) has a codec that converts its values: Rolebook reads the stored value, so Better Auth and Rolebook would see different values; declare it as text, varchar, uuid or boolean, without a custom codec`,
					);
		}
		fieldKeys[field] = columnKey;
		columns[field] = dialect.casing?.getColumnCasing(column) ?? column.name;
	}
	return {
		mapping: Object.freeze({ key, fieldKeys: Object.freeze(fieldKeys) }),
		table: { schema: config.schema, name: config.name },
		columns,
	};
}

/**
 * Every relation name the schema declares: tables, their named indexes and keys, views, sequences,
 * and enum types, marked `kind: "type"` (PostgreSQL gives each table a row type of its name, so an
 * enum named like a table the migrations create makes that CREATE TABLE fail; an index of the
 * enum's name does not collide). `drizzle1` says the database is drizzle-orm 1.0, whose Drizzle Kit
 * names an unnamed primary key differently.
 */
function relationsOf(
	schema: Readonly<Record<string, unknown>>,
	drizzle1: boolean,
): readonly DrizzleRelation[] {
	const relations: DrizzleRelation[] = [];
	const add = (schemaName: string | undefined, name: string | undefined, kind?: "type") => {
		if (typeof name === "string" && name.length > 0)
			relations.push(
				Object.freeze(
					kind === undefined ? { schema: schemaName, name } : { schema: schemaName, name, kind },
				),
			);
	};
	for (const [key, value] of Object.entries(schema))
		inspectEntry(key, value, () => addRelationsOf(value, drizzle1, add));
	return Object.freeze(relations);
}

/** Add the relation names one schema entry declares (`relationsOf`). */
function addRelationsOf(
	value: unknown,
	drizzle1: boolean,
	add: (schemaName: string | undefined, name: string | undefined, kind?: "type") => void,
): void {
	if (is(value, Table) && !is(value, PgTable))
		refuse("ADAPTER_UNSUPPORTED", "the Drizzle schema holds a SQLite or MySQL table");
	if (is(value, PgTable)) {
		const config = getTableConfig(value);
		add(config.schema, config.name);
		for (const index of config.indexes) add(config.schema, index.config.name);
		for (const key of config.primaryKeys) {
			if (!drizzle1) {
				add(config.schema, key.getName());
				continue;
			}
			// Drizzle Kit 1.0 does not use `getName()`: it names an unnamed key `<table>_pkey`, and
			// writes one of a single column inline, which leaves the name to PostgreSQL.
			const unnamed =
				key.columns.length === 1
					? pgObjectName(config.name, undefined, "pkey")
					: `${config.name}_pkey`;
			add(config.schema, (key as { readonly name?: string }).name ?? unnamed);
		}
		for (const unique of config.uniqueConstraints) add(config.schema, unique.getName());
		for (const column of config.columns) {
			if (!column.isUnique) continue;
			if (column.uniqueName !== undefined) {
				add(config.schema, column.uniqueName);
				continue;
			}
			// drizzle-orm 1.0 leaves the key unnamed. PostgreSQL names it in a CREATE TABLE, Drizzle Kit
			// in an ALTER TABLE; the two shorten a long name differently, so both count.
			const generated = pgObjectName(config.name, column.name, "key");
			const explicit = `${config.name}_${column.name}_key`;
			add(config.schema, generated);
			if (explicit !== generated) add(config.schema, explicit);
		}
	} else if (is(value, PgMaterializedView)) {
		const config = getMaterializedViewConfig(value);
		add(config.schema, config.name);
	} else if (is(value, PgView)) {
		const config = getViewConfig(value);
		add(config.schema, config.name);
	} else if (isPgSequence(value)) {
		add(value.schema, value.seqName);
	} else if (isPgEnum(value)) {
		add(value.schema, value.enumName, "type");
	}
}

/**
 * Build Better Auth's Drizzle adapter for PostgreSQL (provider `pg`, transactions on) over `db` and
 * `schema`, and return it inside a branded binding. Nothing here touches the database:
 * `createDrizzleBetterAuthSharing()` runs the same-database proof and the catalog checks.
 * Refused (`RolebookConfigurationError`): a database other than a Drizzle PostgreSQL database, a
 * transaction handle, a driver other than node-postgres, a node-postgres database over a single
 * `pg.Client`, a configured query cache, or SQLite/MySQL tables (`ADAPTER_UNSUPPORTED`); a missing
 * schema or malformed option (`INVALID_OPTIONS`); a schema without Better Auth's user or member
 * table or one of the columns Rolebook reads, a user or member entry that is an `alias()` or other
 * wrapper of a table rather than the base `pgTable()`, a `customType` with value mappers on such a
 * column, or a `drizzle()` schema or relations holding another user or member table (`IDENTITY_SCHEMA_MISMATCH`).
 */
export function createDrizzlePostgresAuthBinding(
	options: CreateDrizzlePostgresAuthBindingOptions,
): DrizzlePostgresAuthBinding {
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	// One read of every option.
	const o = { ...options };
	const db = o.db;
	const dialect = checkDatabase(db);
	const given = o.schema;
	if (typeof given !== "object" || given === null)
		refuse("INVALID_OPTIONS", "schema is required: the Drizzle schema object Better Auth uses");
	// One snapshot of the entries, shared by Rolebook's mapping and Better Auth's adapter.
	const schema: Readonly<Record<string, unknown>> = Object.freeze(
		Object.fromEntries(Object.entries(given)),
	);
	if (Object.keys(schema).length === 0)
		refuse("INVALID_OPTIONS", "schema is required: the Drizzle schema object Better Auth uses");
	if (o.usePlural !== undefined && typeof o.usePlural !== "boolean")
		refuse("INVALID_OPTIONS", "usePlural must be a boolean");
	const usePlural = o.usePlural === true;
	const models = o.models ?? {};
	if (typeof models !== "object" || models === null)
		refuse("INVALID_OPTIONS", "models must be an object");
	const userRename = renameOf(models.user, "user");
	const memberRename = renameOf(models.member, "member");
	const user = mapModel(schema, dialect, "user", USER_FIELDS, userRename, usePlural);
	const member = mapModel(schema, dialect, "member", MEMBER_FIELDS, memberRename, usePlural);
	// With Better Auth's `advanced.database.joins` its adapter reads through `db.query`, which is keyed by
	// the schema or relations given to `drizzle()`: it tries the model name, then the plural key. Each of
	// those keys present there must hold the very table this binding maps.
	for (const [rename, mapped] of [
		[userRename, user],
		[memberRename, member],
	] as const)
		for (const candidate of new Set([rename.modelName, mapped.mapping.key]))
			for (const table of queryTables(db, candidate))
				if (table !== schema[mapped.mapping.key])
					mismatch(
						`the schema or relations given to drizzle() hold another table under "${candidate}" than the binding's schema.${mapped.mapping.key}; Better Auth's joins (db.query) would read that table`,
					);
	// Compared as PostgreSQL stores the names (a lone surrogate is IDENTITY_SCHEMA_MISMATCH).
	if (pgSchema(user.table.schema) !== pgSchema(member.table.schema))
		mismatch("Better Auth's user and member tables must be in the same PostgreSQL schema");
	let tables: ReturnType<typeof resolveTables>;
	try {
		tables = resolveTables({
			...(user.table.schema === undefined ? {} : { schema: user.table.schema }),
			user: user.table.name,
			member: member.table.name,
			fields: {
				userId: user.columns.id,
				userEmail: user.columns.email,
				userEmailVerified: user.columns.emailVerified,
				userName: user.columns.name,
				memberId: member.columns.id,
				memberOrganizationId: member.columns.organizationId,
				memberUserId: member.columns.userId,
				memberRole: member.columns.role,
			},
		});
	} catch (error) {
		mismatch(
			`a Better Auth user or member table or column name is not a plain SQL identifier: ${(error as Error).message}`,
		);
	}
	const relations = relationsOf(schema, dialect.codecs !== undefined);
	const config = Object.freeze({
		provider: "pg" as const,
		schema: schema as Record<string, unknown>,
		usePlural,
		// Better Auth's multi-row writes (an organization and its owner member, ...) are atomic.
		transaction: true,
	});
	// One stable function for `rolebook(kit)` to recognise, but a fresh official adapter for every
	// Better Auth instance that calls it: the official factory keeps the last caller's options for
	// its transactions, so a shared one would let a second instance redirect the first's writes.
	const database = ((adapterOptions: unknown) =>
		(drizzleAdapter(db as never, config) as (o: unknown) => unknown)(
			adapterOptions,
		)) as unknown as DrizzlePostgresAuthBinding["database"];
	const binding: DrizzlePostgresAuthBinding = Object.freeze({ database });
	registerDrizzleBinding(
		binding,
		Object.freeze({
			labels: DRIZZLE_LABELS,
			database,
			probe: probeOf(db as PgDatabase<never, never>),
			usePlural,
			tables,
			user: user.mapping,
			member: member.mapping,
			relations,
			nonBaseTables: nonBaseTablesOf(schema),
		}),
	);
	return binding;
}

/**
 * PostgreSQL storage for a Better Auth on Drizzle. `authBinding` comes from
 * `createDrizzlePostgresAuthBinding()` and its `database` is what `betterAuth({ database })`
 * receives. `pool` is a `pg` pool to the same database: the kit builds its own executor over it
 * (`createPgExecutor(pool)`). Each property is read once, when the kit is built.
 */
export interface DrizzlePostgresStorage {
	readonly pool: object;
	readonly authBinding: DrizzlePostgresAuthBinding;
	readonly policyStore?: PostgresStorage["policyStore"];
}

export type CreateDrizzleBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<
	CreateBetterAuthSharingOptions<TResources>,
	"storage" | "descriptors" | "betterAuthTables" | "teams" | "delegated"
> & {
	readonly storage: DrizzlePostgresStorage;
	/** One `@rolebook/sharing-postgres` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: PostgresResourceDescriptor };
	/**
	 * Not available on a Drizzle kit: delegated operations need `createBetterAuthSharing()` over Better
	 * Auth's built-in Kysely database on PostgreSQL. A value is also refused at runtime
	 * (`INVALID_OPTIONS`).
	 */
	readonly delegated?: never;
};

/**
 * The Sharing kit for a Better Auth on Drizzle over PostgreSQL. Reads `storage.pool`,
 * `storage.authBinding` and `storage.policyStore` once, builds `createPgExecutor(pool)`, and before
 * returning proves that the binding's Drizzle `db` and `pool` reach the same database
 * (`DATABASE_MISMATCH`) and that Better Auth's user and member tables match the catalog and the
 * pool role's privileges (`IDENTITY_SCHEMA_MISMATCH`); `migrations.apply()` repeats both on the same
 * pool before any DDL. Teams, `betterAuthTables` and an `executor` are refused (`INVALID_OPTIONS`).
 */
export async function createDrizzleBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreateDrizzleBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>> {
	return createOrmBetterAuthSharing<TResources>(options, DRIZZLE_LABELS);
}
