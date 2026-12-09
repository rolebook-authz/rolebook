/**
 * `@rolebook/better-auth/prisma`: Rolebook Sharing for a Better Auth that runs on Prisma ORM 7 over
 * PostgreSQL. Server only. `createPrismaPostgresAuthBinding()` builds Better Auth's official Prisma
 * adapter itself (provider `postgresql`, transactions on) and returns a branded binding: give
 * `binding.database` to `betterAuth({ database })` and the binding to
 * `createPrismaBetterAuthSharing({ storage: { pool, authBinding: binding } })`. The kit then proves,
 * at construction and again before any migration DDL, that the Prisma client and the pool reach the
 * same PostgreSQL database, and that the client's data model, its own model queries, the live
 * catalog and the pool role agree about Better Auth's user and member tables.
 *
 * Nothing here imports `@prisma/client`: the binding reads the generated client's runtime data
 * model and engine configuration, the same data model Better Auth's Prisma adapter reads.
 */
import type { PostgresResourceDescriptor } from "@rolebook/sharing-postgres";
import type { DBAdapterInstance } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { RolebookConfigurationError } from "./errors.js";
import type {
	BetterAuthSharingResources,
	CreateBetterAuthSharingOptions,
	PostgresStorage,
} from "./factory.js";
import {
	type OrmModelMapping,
	type OrmProbe,
	type OrmProbeQuery,
	type OrmRelation,
	PRISMA_LABELS,
	registerOrmBinding,
	type ResolvedModelTables,
} from "./orm-binding.js";
import { createOrmBetterAuthSharing } from "./orm-factory.js";
import { boundSql, proofTimeout } from "./orm-proof.js";
import type { PostgresBetterAuthSharingKit } from "./postgres.js";
import { quote, resolveTables } from "./tables.js";

/**
 * What `createPrismaPostgresAuthBinding()` returns. Pass `database` to `betterAuth({ database })`
 * and the binding itself to `createPrismaBetterAuthSharing({ storage: { pool, authBinding } })`.
 * The object is frozen and branded: the kit and `rolebook(kit)` accept only a binding that function
 * created.
 */
export interface PrismaPostgresAuthBinding {
	/**
	 * Better Auth's Prisma adapter (provider `postgresql`, transactions on). One stable function:
	 * each Better Auth instance that calls it gets its own freshly built official adapter.
	 */
	readonly database: DBAdapterInstance;
}

/** Better Auth's `modelName` and `fields` renames of one model, exactly as given to Better Auth. */
export interface PrismaModelRename<TField extends string> {
	readonly modelName?: string;
	readonly fields?: { readonly [K in TField]?: string };
}

export interface CreatePrismaPostgresAuthBindingOptions {
	/**
	 * The application's `PrismaClient` (Prisma ORM 7, `prisma-client` or `prisma-client-js`
	 * generator) for PostgreSQL over `@prisma/adapter-pg`, the client Better Auth uses for every
	 * request. Rolebook takes the physical user and member tables and columns from its generated data
	 * model (`@@map`, `@map`, `@@schema`, and the adapter's `schema` option). Refused: another
	 * provider or driver adapter, Prisma Accelerate, an extended client (`$extends`), a transaction
	 * client, a global `omit` on the user or member model, and a `userDefinedTypeParser`.
	 */
	readonly prisma: object;
	/** Better Auth's Prisma `usePlural`: client properties are model names with an `s`. */
	readonly usePlural?: boolean;
	/**
	 * The renames given to Better Auth, when any: `user` as `betterAuth({ user: { modelName, fields } })`,
	 * `member` as `organization({ schema: { member: { modelName, fields } } })`. `rolebook(kit)` checks
	 * them against Better Auth's resolved schema at init.
	 */
	readonly models?: {
		readonly user?: PrismaModelRename<"email" | "emailVerified" | "name">;
		readonly member?: PrismaModelRename<"organizationId" | "userId" | "role">;
	};
}

function refuse(code: "ADAPTER_UNSUPPORTED" | "INVALID_OPTIONS", message: string): never {
	throw new RolebookConfigurationError(code, message);
}

function mismatch(message: string): never {
	throw new RolebookConfigurationError("IDENTITY_SCHEMA_MISMATCH", message);
}

/** One field of a generated client's runtime data model. */
interface DataModelField {
	readonly name?: unknown;
	readonly kind?: unknown;
	readonly type?: unknown;
	readonly dbName?: unknown;
}

interface DataModelModel {
	readonly fields?: unknown;
	readonly dbName?: unknown;
	readonly schema?: unknown;
}

/** The parts of a Prisma 7 client (a proxy over the generated class) the binding reads. */
interface PrismaInternals {
	readonly [Symbol.toStringTag]?: unknown;
	readonly $queryRawUnsafe?: unknown;
	readonly $transaction?: unknown;
	readonly $extends?: unknown;
	readonly _clientVersion?: unknown;
	readonly _activeProvider?: unknown;
	readonly _extensions?: { readonly isEmpty?: unknown } | null;
	readonly _globalOmit?: unknown;
	readonly _runtimeDataModel?: { readonly models?: unknown } | null;
	readonly _engineConfig?: {
		readonly accelerateUrl?: unknown;
		readonly inlineSchema?: unknown;
		readonly adapter?: {
			readonly adapterName?: unknown;
			readonly provider?: unknown;
			readonly options?: { readonly schema?: unknown; readonly userDefinedTypeParser?: unknown };
		} | null;
	} | null;
}

/** Marks a Prisma interactive-transaction client (`tx`): its transaction scope. */
const TRANSACTION_SCOPE = Symbol.for("prisma.client.transaction.scope_context");

/** The only driver adapter Rolebook can reason about: `pg` pools, PostgreSQL wire protocol. */
const PRISMA_PG = "@prisma/adapter-pg";

/** What a client is checked for, and what the binding then reads from it. */
interface CheckedClient {
	readonly client: PrismaInternals;
	readonly models: Readonly<Record<string, DataModelModel>>;
	/** The schema of models without `@@schema`: the adapter's `schema` option, else `public`. */
	readonly defaultSchema: string;
	readonly globalOmit: Readonly<Record<string, unknown>> | undefined;
	/** The Prisma schema the client was generated from. */
	readonly inlineSchema: string;
}

/**
 * Refuse a Prisma client Rolebook cannot rely on: not a Prisma ORM 7 client, a transaction client,
 * an extended client (`$extends` can rewrite any query or result; Accelerate and read replicas are
 * extensions), another provider, Prisma Accelerate (`accelerateUrl`), a driver adapter other than
 * `@prisma/adapter-pg`, or a `userDefinedTypeParser` (it maps values Better Auth reads, while
 * Rolebook reads stored ones).
 */
function checkClient(value: unknown): CheckedClient {
	if ((typeof value !== "object" && typeof value !== "function") || value === null)
		refuse("ADAPTER_UNSUPPORTED", "prisma must be a PrismaClient instance");
	const client = value as PrismaInternals;
	if (client[Symbol.toStringTag] !== "PrismaClient" || typeof client.$queryRawUnsafe !== "function")
		refuse("ADAPTER_UNSUPPORTED", "prisma must be a PrismaClient instance");
	if (
		(client as { readonly [TRANSACTION_SCOPE]?: unknown })[TRANSACTION_SCOPE] !== undefined ||
		typeof client.$extends !== "function"
	)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma is an interactive-transaction client (tx); pass the PrismaClient Better Auth uses for every request",
		);
	if (typeof client.$transaction !== "function")
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma cannot run interactive transactions; Better Auth's adapter and Rolebook's proofs need them",
		);
	const version = client._clientVersion;
	const [major, minor] = typeof version === "string" ? version.split(".").map(Number) : [];
	if (major !== 7 || minor === undefined || !(minor >= 10))
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma must be a Prisma ORM 7 client (@prisma/client ^7.10.1); this one is ${typeof version === "string" ? version : "of an unknown version"}`,
		);
	const extensions = client._extensions;
	if (
		typeof extensions !== "object" ||
		extensions === null ||
		typeof extensions.isEmpty !== "function"
	)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"this Prisma Client release does not expose its extensions, so Rolebook cannot tell whether queries are rewritten",
		);
	if ((extensions.isEmpty as () => unknown).call(extensions) !== true)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma is an extended client ($extends): an extension can rewrite queries and results Better Auth relies on (Accelerate and read replicas are extensions); pass the client without extensions",
		);
	if (client._activeProvider !== "postgresql")
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma must be a PostgreSQL client; its provider is ${String(client._activeProvider)}`,
		);
	const engine = client._engineConfig;
	if (typeof engine !== "object" || engine === null)
		refuse("ADAPTER_UNSUPPORTED", "this Prisma Client release does not expose its driver adapter");
	if (engine.accelerateUrl !== undefined)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma connects through Prisma Accelerate (accelerateUrl): Rolebook cannot prove which database it reaches, and Accelerate may answer from a cache; use @prisma/adapter-pg",
		);
	const adapter = engine.adapter;
	if (typeof adapter !== "object" || adapter === null)
		refuse("ADAPTER_UNSUPPORTED", "prisma has no driver adapter; use @prisma/adapter-pg");
	if (adapter.adapterName !== PRISMA_PG || adapter.provider !== "postgres")
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma's driver adapter (${String(adapter.adapterName)}) is not supported for Sharing; use @prisma/adapter-pg over a pg pool or connection string`,
		);
	const pgOptions = adapter.options;
	if (pgOptions !== undefined && (typeof pgOptions !== "object" || pgOptions === null))
		refuse("ADAPTER_UNSUPPORTED", "prisma's @prisma/adapter-pg options are not an object");
	const schemaOption = pgOptions?.schema;
	if (schemaOption !== undefined && (typeof schemaOption !== "string" || schemaOption.length === 0))
		refuse("ADAPTER_UNSUPPORTED", "prisma's @prisma/adapter-pg schema option is not a name");
	if (pgOptions?.userDefinedTypeParser !== undefined)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma's @prisma/adapter-pg has a userDefinedTypeParser: it maps values Better Auth reads, while Rolebook reads stored ones",
		);
	const dataModel = client._runtimeDataModel;
	const models = dataModel?.models;
	if (typeof models !== "object" || models === null)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"this Prisma Client does not expose its generated data model, which the binding reads Better Auth's tables from",
		);
	const inlineSchema = engine.inlineSchema;
	if (typeof inlineSchema !== "string")
		refuse(
			"ADAPTER_UNSUPPORTED",
			"this Prisma Client does not expose the Prisma schema it was generated from, which the collision check reads",
		);
	const omit = client._globalOmit;
	return {
		inlineSchema,
		client,
		models: models as Record<string, DataModelModel>,
		defaultSchema: schemaOption ?? "public",
		globalOmit:
			typeof omit === "object" && omit !== null ? (omit as Record<string, unknown>) : undefined,
	};
}

const USER_FIELDS = ["id", "email", "emailVerified", "name"] as const;
const MEMBER_FIELDS = ["id", "organizationId", "userId", "role"] as const;
/** The Prisma scalar type each field Rolebook reads must have. */
const PRISMA_TYPES: Readonly<Record<string, string>> = {
	id: "String",
	email: "String",
	emailVerified: "Boolean",
	name: "String",
	organizationId: "String",
	userId: "String",
	role: "String",
};

function renameOf(
	rename: PrismaModelRename<string> | undefined,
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
 * The Prisma model behind client property `key`, as the generated client resolves `prisma[key]`:
 * the key with its first letter upper-cased, else the key itself.
 */
function prismaModelName(
	models: Readonly<Record<string, DataModelModel>>,
	key: string,
): string | undefined {
	const upper = key.replace(/^./, (c) => c.toUpperCase());
	if (Object.hasOwn(models, upper)) return upper;
	if (Object.hasOwn(models, key)) return key;
	return undefined;
}

function fieldsOf(model: DataModelModel): readonly DataModelField[] {
	return Array.isArray(model.fields) ? (model.fields as DataModelField[]) : [];
}

interface MappedModel<F extends string> {
	readonly mapping: OrmModelMapping;
	/** The Prisma model name (`User`). */
	readonly prismaModel: string;
	readonly table: { readonly schema: string; readonly name: string };
	readonly columns: Readonly<Record<F, string>>;
}

/**
 * One model's Prisma model, the Prisma field of each Better Auth field, and the physical names:
 * the model's `@@map` (else its name) in its `@@schema` (else the adapter's schema), and each
 * field's `@map` (else its name), exactly as the generated client's data model records them.
 */
function mapModel<F extends string>(
	checked: CheckedClient,
	model: "user" | "member",
	fields: readonly F[],
	rename: { readonly modelName: string; readonly fields: Readonly<Record<string, string>> },
	usePlural: boolean,
): MappedModel<F> {
	const key = usePlural ? `${rename.modelName}s` : rename.modelName;
	const prismaModel = prismaModelName(checked.models, key);
	if (prismaModel === undefined)
		mismatch(
			`the Prisma client has no model behind prisma.${key} (Better Auth's ${model} model); regenerate the client or pass the renames Better Auth uses`,
		);
	const definition = checked.models[prismaModel] as DataModelModel;
	const declared = fieldsOf(definition);
	const fieldKeys: Record<string, string> = {};
	const columns = {} as Record<F, string>;
	for (const field of fields) {
		// Better Auth never renames `id`; its adapter addresses it as `id`.
		const fieldKey = field === "id" ? "id" : (rename.fields[field] ?? field);
		const found = declared.find((candidate) => candidate.name === fieldKey);
		if (found === undefined || (found.kind !== "scalar" && found.kind !== "enum"))
			mismatch(
				`the Prisma model ${prismaModel} has no scalar field "${fieldKey}" (${model}.${field})`,
			);
		if (found.type !== PRISMA_TYPES[field])
			mismatch(
				`the Prisma field ${prismaModel}.${fieldKey} (${model}.${field}) is ${String(found.type)}, expected ${PRISMA_TYPES[field]}`,
			);
		const column = found.dbName ?? fieldKey;
		if (typeof column !== "string" || column.length === 0)
			mismatch(`the Prisma field ${prismaModel}.${fieldKey} has no column name`);
		fieldKeys[field] = fieldKey;
		columns[field] = column;
	}
	const name = definition.dbName ?? prismaModel;
	const schema = definition.schema ?? checked.defaultSchema;
	if (typeof name !== "string" || typeof schema !== "string")
		mismatch(`the Prisma model ${prismaModel} has no table name`);
	return {
		mapping: Object.freeze({ key, fieldKeys: Object.freeze(fieldKeys) }),
		prismaModel,
		table: { schema, name },
		columns,
	};
}

/** A double-quoted string literal of a Prisma schema. */
const PRISMA_STRING = /"((?:[^"\\\n]|\\.)*)"/g;

/**
 * What the application's Prisma schema creates by name, for the collision check: every model's table
 * with its column names (Prisma derives index, key and sequence names from them), and every string
 * literal of the schema the client was generated from (each `map:` name of an index, key or
 * constraint is one; a literal that names nothing only makes the check stricter).
 */
function relationsOf(checked: CheckedClient): readonly OrmRelation[] {
	const relations: OrmRelation[] = [];
	for (const [name, model] of Object.entries(checked.models)) {
		const table = model.dbName ?? name;
		const schema = model.schema ?? checked.defaultSchema;
		const columns = fieldsOf(model)
			.filter((field) => field.kind === "scalar" || field.kind === "enum")
			.map((field) => field.dbName ?? field.name)
			.filter((column): column is string => typeof column === "string");
		if (typeof table === "string" && typeof schema === "string")
			relations.push(Object.freeze({ schema, name: table, columns: Object.freeze(columns) }));
	}
	for (const match of checked.inlineSchema.matchAll(PRISMA_STRING))
		relations.push(
			Object.freeze({ schema: undefined, name: (match[1] ?? "").replaceAll('\\"', '"') }),
		);
	return Object.freeze(relations);
}

/**
 * With Better Auth's `experimental.joins` its Prisma adapter reads a joined model through a
 * relation field named after it (the lower-cased model key, or that with an `s`). Each such
 * relation field, on any model, must point at the very model this binding maps, or Better Auth
 * would read a joined user or member from another table than Rolebook does.
 */
function checkJoinFields(checked: CheckedClient, mapped: MappedModel<string>): void {
	const lower = mapped.mapping.key.toLowerCase();
	const names = new Set([lower, `${lower}s`]);
	for (const [modelName, model] of Object.entries(checked.models))
		for (const field of fieldsOf(model))
			if (
				field.kind === "object" &&
				typeof field.name === "string" &&
				names.has(field.name) &&
				field.type !== mapped.prismaModel
			)
				mismatch(
					`the Prisma relation field ${modelName}.${field.name} points at model ${String(field.type)}, not ${mapped.prismaModel}; Better Auth's joins would read that model as "${mapped.mapping.key}"`,
				);
}

/** A global `omit` on a mapped model hides fields from every one of Better Auth's reads. */
function checkOmit(checked: CheckedClient, mapped: MappedModel<string>): void {
	const omit = checked.globalOmit;
	if (omit === undefined) return;
	const property = mapped.prismaModel.replace(/^./, (c) => c.toLowerCase());
	for (const key of new Set([property, mapped.mapping.key])) {
		const entry = Object.hasOwn(omit, key) ? omit[key] : undefined;
		if (
			typeof entry === "object" &&
			entry !== null &&
			Object.values(entry).some((omitted) => omitted === true)
		)
			refuse(
				"ADAPTER_UNSUPPORTED",
				`prisma omits fields of ${mapped.prismaModel} globally (omit): Better Auth's reads of Better Auth's ${mapped.mapping.key} rows would lack them`,
			);
	}
}

/** Raw SQL through the client: `$queryRawUnsafe` with positional values. */
interface RawClient {
	$queryRawUnsafe(text: string, ...values: unknown[]): Promise<unknown>;
}

interface TransactionClient extends RawClient {
	readonly [model: string]: unknown;
}

interface Transacts {
	$transaction<T>(
		run: (tx: TransactionClient) => Promise<T>,
		options?: {
			readonly maxWait?: number;
			readonly timeout?: number;
			readonly isolationLevel?: string;
		},
	): Promise<T>;
}

function rowsOf(result: unknown): readonly Readonly<Record<string, unknown>>[] {
	if (Array.isArray(result)) return result as Record<string, unknown>[];
	throw new Error("the Prisma client returned no rows array");
}

/** The ORM transaction's own bound: the proof's deadline and its grace periods, then Prisma ends it. */
function transactionOptions(): { readonly maxWait: number; readonly timeout: number } {
	const ms = proofTimeout();
	return { maxWait: ms, timeout: ms + 4_000 };
}

function probeOf(client: PrismaInternals): OrmProbe {
	const bind =
		(handle: RawClient): OrmProbeQuery =>
		async (text, values = []) =>
			rowsOf(await handle.$queryRawUnsafe(text, ...values));
	return Object.freeze({
		query: bind(client as unknown as RawClient),
		transaction: <T>(run: (query: OrmProbeQuery) => Promise<T>): Promise<T> =>
			(client as unknown as Transacts).$transaction((tx) => run(bind(tx)), transactionOptions()),
	});
}

/** The tables (not indexes, not catalogs) the current transaction holds a relation lock on. */
const LOCKED_TABLES_SQL = `SELECT l.relation::text AS oid FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.granted
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)`;
/** The partitions of a partitioned table (none for a plain table): a query on it may lock them too. */
const PARTITIONS_SQL = "SELECT relid::oid::text AS oid FROM pg_partition_tree($1::oid::regclass)";
/** How many rows of each table the binding compares, read through Prisma and through SQL. */
const SAMPLE = 25;

/**
 * Prove through the Prisma client itself that Better Auth's model queries read the tables Rolebook
 * checked: in one read-only, repeatable-read Prisma transaction, each model's `findFirst` takes a
 * relation lock on exactly that table (by OID, partitions aside), and up to `SAMPLE` rows read
 * through the model hold, field by field, the values Rolebook reads from the mapped columns.
 */
function verifierOf(
	client: PrismaInternals,
	user: MappedModel<(typeof USER_FIELDS)[number]>,
	member: MappedModel<(typeof MEMBER_FIELDS)[number]>,
): (tables: ResolvedModelTables) => Promise<void> {
	return async (tables) => {
		const checks = [
			{ what: "user", mapped: user as MappedModel<string>, oid: tables.user },
			{ what: "member", mapped: member as MappedModel<string>, oid: tables.member },
		];
		try {
			await (client as unknown as Transacts).$transaction(
				async (tx) => {
					await tx.$queryRawUnsafe(boundSql(proofTimeout()));
					await tx.$queryRawUnsafe("SET TRANSACTION READ ONLY");
					const locked = async () =>
						new Set(
							rowsOf(await tx.$queryRawUnsafe(LOCKED_TABLES_SQL)).map((row) => String(row.oid)),
						);
					for (const { what, mapped, oid } of checks) {
						const delegate = tx[mapped.mapping.key] as
							| {
									findFirst(args: unknown): Promise<unknown>;
									findMany(args: unknown): Promise<unknown>;
							  }
							| undefined;
						if (delegate === undefined || typeof delegate.findFirst !== "function")
							mismatch(`the Prisma client has no model delegate prisma.${mapped.mapping.key}`);
						const fields = Object.entries(mapped.mapping.fieldKeys);
						const select = Object.fromEntries(fields.map(([, key]) => [key, true]));
						const idKey = mapped.mapping.fieldKeys.id ?? "id";
						const before = await locked();
						// A key no row has: the query reads nothing, but locks the table it reads.
						await delegate.findFirst({ where: { [idKey]: crypto.randomUUID() }, select });
						const added = [...(await locked())].filter((relation) => !before.has(relation));
						const partitions = new Set([
							oid,
							...rowsOf(await tx.$queryRawUnsafe(PARTITIONS_SQL, oid)).map((row) =>
								String(row.oid),
							),
						]);
						if (!added.includes(oid) || added.some((relation) => !partitions.has(relation)))
							mismatch(
								`Better Auth's ${what} model (prisma.${mapped.mapping.key}) reads another table than ${quote(mapped.table.schema)}.${quote(mapped.table.name)} through the Prisma client`,
							);
						const rows = rowsOf(
							await delegate.findMany({ take: SAMPLE, orderBy: { [idKey]: "asc" }, select }),
						);
						if (rows.length === 0) continue;
						const idColumn = (mapped.columns as Record<string, string>).id as string;
						const stored = rowsOf(
							await tx.$queryRawUnsafe(
								`SELECT ${fields
									.map(
										([field]) =>
											`${quote((mapped.columns as Record<string, string>)[field] as string)}::text AS ${quote(field)}`,
									)
									.join(
										", ",
									)} FROM ${quote(mapped.table.schema)}.${quote(mapped.table.name)} WHERE ${quote(idColumn)}::text IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
								JSON.stringify(rows.map((row) => String(row[idKey]))),
							),
						);
						const byId = new Map(stored.map((row) => [String(row.id), row]));
						for (const row of rows) {
							const columns = byId.get(String(row[idKey]));
							for (const [field, key] of fields) {
								const through = row[key];
								const text = through === null || through === undefined ? null : String(through);
								if (columns === undefined || (columns[field] ?? null) !== text)
									mismatch(
										`Better Auth's ${what}.${field} (prisma.${mapped.mapping.key}.${key}) reads another value through the Prisma client than Rolebook reads from ${quote(mapped.table.name)}.${quote((mapped.columns as Record<string, string>)[field] as string)}`,
									);
							}
						}
					}
				},
				{ ...transactionOptions(), isolationLevel: "RepeatableRead" },
			);
		} catch (error) {
			if (error instanceof RolebookConfigurationError) throw error;
			mismatch(
				`Better Auth's user or member model cannot be read through the Prisma client as mapped: ${(error as Error)?.message ?? String(error)}`,
			);
		}
	};
}

/**
 * Build Better Auth's Prisma adapter for PostgreSQL (provider `postgresql`, transactions on) over
 * `prisma`, and return it inside a branded binding. Nothing here touches the database:
 * `createPrismaBetterAuthSharing()` runs the same-database proof, the catalog checks and the model
 * query checks. Refused (`RolebookConfigurationError`): anything but a Prisma ORM 7 PostgreSQL
 * client over `@prisma/adapter-pg` without extensions, a transaction client, Accelerate, a global
 * `omit` on the user or member model or a `userDefinedTypeParser` (`ADAPTER_UNSUPPORTED`); a
 * malformed option (`INVALID_OPTIONS`); a data model without Better Auth's user or member model or
 * one of the fields Rolebook reads, user and member tables in different schemas, or a relation
 * field Better Auth's joins would follow to another model (`IDENTITY_SCHEMA_MISMATCH`).
 */
export function createPrismaPostgresAuthBinding(
	options: CreatePrismaPostgresAuthBindingOptions,
): PrismaPostgresAuthBinding {
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	// One read of every option.
	const o = { ...options };
	const checked = checkClient(o.prisma);
	if (o.usePlural !== undefined && typeof o.usePlural !== "boolean")
		refuse("INVALID_OPTIONS", "usePlural must be a boolean");
	const usePlural = o.usePlural === true;
	const models = o.models ?? {};
	if (typeof models !== "object" || models === null)
		refuse("INVALID_OPTIONS", "models must be an object");
	const userRename = renameOf(models.user, "user");
	const memberRename = renameOf(models.member, "member");
	const user = mapModel(checked, "user", USER_FIELDS, userRename, usePlural);
	const member = mapModel(checked, "member", MEMBER_FIELDS, memberRename, usePlural);
	if (user.prismaModel === member.prismaModel)
		mismatch(`Better Auth's user and member models are the same Prisma model ${user.prismaModel}`);
	for (const mapped of [user, member] as const) {
		checkJoinFields(checked, mapped as MappedModel<string>);
		checkOmit(checked, mapped as MappedModel<string>);
	}
	if (user.table.schema !== member.table.schema)
		mismatch("Better Auth's user and member tables must be in the same PostgreSQL schema");
	let tables: ReturnType<typeof resolveTables>;
	try {
		tables = resolveTables({
			schema: user.table.schema,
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
	const client = checked.client;
	const config = Object.freeze({
		provider: "postgresql" as const,
		usePlural,
		// Better Auth's multi-row writes (an organization and its owner member, ...) are atomic.
		transaction: true,
	});
	// One stable function for `rolebook(kit)` to recognise, but a fresh official adapter for every
	// Better Auth instance that calls it: the official factory keeps the last caller's options for
	// its transactions, so a shared one would let a second instance redirect the first's writes.
	const database = ((adapterOptions: unknown) =>
		(prismaAdapter(client as never, config) as (o: unknown) => unknown)(
			adapterOptions,
		)) as unknown as PrismaPostgresAuthBinding["database"];
	const binding: PrismaPostgresAuthBinding = Object.freeze({ database });
	registerOrmBinding(
		binding,
		Object.freeze({
			kind: "prisma" as const,
			labels: PRISMA_LABELS,
			database,
			probe: probeOf(client),
			usePlural,
			tables,
			user: user.mapping,
			member: member.mapping,
			relations: relationsOf(checked),
			verifyModels: verifierOf(client, user, member),
		}),
	);
	return binding;
}

/**
 * PostgreSQL storage for a Better Auth on Prisma. `authBinding` comes from
 * `createPrismaPostgresAuthBinding()` and its `database` is what `betterAuth({ database })`
 * receives. `pool` is a `pg` pool to the same database: the kit builds its own executor over it
 * (`createPgExecutor(pool)`). Each property is read once, when the kit is built.
 */
export interface PrismaPostgresStorage {
	readonly dialect?: "postgres";
	readonly pool: object;
	readonly authBinding: PrismaPostgresAuthBinding;
	readonly policyStore?: PostgresStorage["policyStore"];
}

export type CreatePrismaBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<
	CreateBetterAuthSharingOptions<TResources>,
	"storage" | "descriptors" | "betterAuthTables" | "teams"
> & {
	readonly storage: PrismaPostgresStorage;
	/** One `@rolebook/sharing-postgres` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: PostgresResourceDescriptor };
};

/**
 * The Sharing kit for a Better Auth on Prisma over PostgreSQL. Reads `storage.pool`,
 * `storage.authBinding` and `storage.policyStore` once, builds `createPgExecutor(pool)`, and before
 * returning proves that the binding's Prisma client and `pool` reach the same database
 * (`DATABASE_MISMATCH`), and that Better Auth's user and member tables match the catalog, the pool
 * role's privileges and the Prisma client's own model queries (`IDENTITY_SCHEMA_MISMATCH`);
 * `migrations.apply()` repeats all of it on the same pool before any DDL. Teams,
 * `betterAuthTables` and an `executor` are refused (`INVALID_OPTIONS`), and so is a Drizzle binding
 * (`ADAPTER_UNSUPPORTED`).
 */
export async function createPrismaBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePrismaBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>> {
	return createOrmBetterAuthSharing<TResources>(options, PRISMA_LABELS);
}
