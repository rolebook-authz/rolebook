/**
 * `@rolebook/better-auth/drizzle`: Rolebook Sharing for a Better Auth that runs on Drizzle over
 * PostgreSQL. Server only. `createDrizzlePostgresAuthBinding()` builds Better Auth's official Drizzle
 * adapter itself (provider `pg`, transactions on) and returns a branded binding: give
 * `binding.database` to `betterAuth({ database })` and the binding to the kit's storage
 * (`{ dialect: "postgres", pool, authBinding: binding }`). The kit then proves, at construction and
 * again before any migration DDL, that the Drizzle handle and the pool reach the same PostgreSQL
 * database, and that the Drizzle schema, the live catalog and the pool role agree about Better
 * Auth's user and member tables.
 */
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { getTableColumns, is, type SQL, sql, Table } from "drizzle-orm";
import { MySqlDatabase } from "drizzle-orm/mysql-core";
import { getTableConfig, PgDatabase, PgTable } from "drizzle-orm/pg-core";
import { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import {
	type DrizzleModelMapping,
	type DrizzlePostgresAuthBinding,
	type DrizzleProbe,
	type DrizzleProbeQuery,
	registerDrizzleBinding,
} from "./drizzle-binding.js";
import { RolebookConfigurationError } from "./errors.js";
import { resolveTables } from "./tables.js";

export type { DrizzlePostgresAuthBinding } from "./drizzle-binding.js";

/** Better Auth's `modelName` and `fields` renames of one model, exactly as given to Better Auth. */
export interface DrizzleModelRename<TField extends string> {
	readonly modelName?: string;
	readonly fields?: { readonly [K in TField]?: string };
}

export interface CreateDrizzlePostgresAuthBindingOptions {
	/**
	 * The application's Drizzle PostgreSQL database (`drizzle-orm/node-postgres`, `postgres-js`, ...).
	 * A SQLite or MySQL database, and a `withReplicas()` handle, are refused.
	 */
	readonly db: object;
	/**
	 * The Drizzle schema object Better Auth's adapter addresses tables through: each table under
	 * Better Auth's model name, each column under its field name. Required: Rolebook derives the
	 * physical user and member tables and columns from it.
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

function refuse(code: "ADAPTER_UNSUPPORTED" | "INVALID_OPTIONS", message: string): never {
	throw new RolebookConfigurationError(code, message);
}

function mismatch(message: string): never {
	throw new RolebookConfigurationError("IDENTITY_SCHEMA_MISMATCH", message);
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

/** The rows of a Drizzle `execute` result: node-postgres and neon carry `rows`, postgres-js is the array. */
function rowsOf(result: unknown): readonly Readonly<Record<string, unknown>>[] {
	if (Array.isArray(result)) return result as Record<string, unknown>[];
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

const USER_FIELDS = ["id", "email", "emailVerified", "name"] as const;
const MEMBER_FIELDS = ["id", "organizationId", "userId", "role"] as const;
/** The Drizzle column data type each field must have (`string` covers text, varchar and uuid). */
const DATA_TYPES: Readonly<Record<string, string>> = { emailVerified: "boolean" };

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

/** One model's Drizzle table, the column of each field, and the physical names. */
function mapModel<F extends string>(
	schema: Readonly<Record<string, unknown>>,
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
	if (is(table, Table) && !is(table, PgTable))
		refuse("ADAPTER_UNSUPPORTED", `schema.${key} is not a Drizzle PostgreSQL table`);
	if (!is(table, PgTable)) mismatch(`schema.${key} is not a Drizzle PostgreSQL table`);
	const config = getTableConfig(table);
	const declared = getTableColumns(table) as Record<string, { name: string; dataType: string }>;
	const fieldKeys: Record<string, string> = {};
	const columns = {} as Record<F, string>;
	for (const field of fields) {
		// Better Auth never renames `id`; its adapter addresses it as `id`.
		const columnKey = field === "id" ? "id" : (rename.fields[field] ?? field);
		const column = Object.hasOwn(declared, columnKey) ? declared[columnKey] : undefined;
		if (column === undefined)
			mismatch(`the Drizzle table "${key}" has no column under "${columnKey}" (${model}.${field})`);
		const expected = DATA_TYPES[field] ?? "string";
		if (column.dataType !== expected)
			mismatch(
				`the Drizzle column "${key}.${columnKey}" is declared ${column.dataType}, expected ${expected} (${model}.${field})`,
			);
		fieldKeys[field] = columnKey;
		columns[field] = column.name;
	}
	return {
		mapping: Object.freeze({ key, fieldKeys: Object.freeze(fieldKeys) }),
		table: { schema: config.schema, name: config.name },
		columns,
	};
}

/**
 * Build Better Auth's Drizzle adapter for PostgreSQL (provider `pg`, transactions on) over `db` and
 * `schema`, and return it inside a branded binding. Nothing here touches the database: the kit
 * built with `{ dialect: "postgres", pool, authBinding }` runs the same-database proof and the
 * catalog checks. Refused (`RolebookConfigurationError`): a SQLite, MySQL or replica-routing Drizzle
 * database, or SQLite/MySQL tables (`ADAPTER_UNSUPPORTED`); a missing schema or malformed option
 * (`INVALID_OPTIONS`); a schema without Better Auth's user or member table or one of the columns
 * Rolebook reads, or with a column of the wrong kind (`IDENTITY_SCHEMA_MISMATCH`).
 */
export function createDrizzlePostgresAuthBinding(
	options: CreateDrizzlePostgresAuthBindingOptions,
): DrizzlePostgresAuthBinding {
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	const db = options.db;
	if (is(db, BaseSQLiteDatabase) || is(db, MySqlDatabase))
		refuse(
			"ADAPTER_UNSUPPORTED",
			"Rolebook Sharing on Drizzle supports PostgreSQL only; this Drizzle database is SQLite or MySQL",
		);
	if (!is(db, PgDatabase))
		refuse(
			"ADAPTER_UNSUPPORTED",
			"db must be a Drizzle PostgreSQL database (a withReplicas() handle is refused: Better Auth would read sessions from a replica)",
		);
	const schema = options.schema;
	if (typeof schema !== "object" || schema === null || Object.keys(schema).length === 0)
		refuse("INVALID_OPTIONS", "schema is required: the Drizzle schema object Better Auth uses");
	if (options.usePlural !== undefined && typeof options.usePlural !== "boolean")
		refuse("INVALID_OPTIONS", "usePlural must be a boolean");
	const usePlural = options.usePlural === true;
	const models = options.models ?? {};
	if (typeof models !== "object" || models === null)
		refuse("INVALID_OPTIONS", "models must be an object");
	const user = mapModel(schema, "user", USER_FIELDS, renameOf(models.user, "user"), usePlural);
	const member = mapModel(
		schema,
		"member",
		MEMBER_FIELDS,
		renameOf(models.member, "member"),
		usePlural,
	);
	if (user.table.schema !== member.table.schema)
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
	const schemaTables: { readonly schema: string | undefined; readonly name: string }[] = [];
	for (const value of Object.values(schema)) {
		if (is(value, Table) && !is(value, PgTable))
			refuse("ADAPTER_UNSUPPORTED", "the Drizzle schema holds a SQLite or MySQL table");
		if (is(value, PgTable)) {
			const config = getTableConfig(value);
			schemaTables.push(Object.freeze({ schema: config.schema, name: config.name }));
		}
	}
	const database = drizzleAdapter(db as never, {
		provider: "pg",
		schema: schema as Record<string, unknown>,
		usePlural,
		// Better Auth's multi-row writes (an organization and its owner member, ...) are atomic.
		transaction: true,
	});
	const binding: DrizzlePostgresAuthBinding = Object.freeze({ database, provider: "pg" as const });
	registerDrizzleBinding(
		binding,
		Object.freeze({
			database,
			probe: probeOf(db as PgDatabase<never, never>),
			usePlural,
			tables,
			user: user.mapping,
			member: member.mapping,
			schemaTables: Object.freeze(schemaTables),
		}),
	);
	return binding;
}
