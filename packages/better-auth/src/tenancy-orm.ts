/**
 * Private bridge for application tenancy. Only the ORM constructors register bindings.
 * Neither a source configuration nor an adapter with the right properties is a binding.
 *
 * Freeze B: PhysicalModel.resolvedSchema records the expected schema without changing
 * an unqualified PostgreSQL query. tenancyOrmDatabaseOf looks up the exact registered
 * adapter. SqliteBinding is Drizzle-only, with one raw connection and a synchronous proof.
 * composeTenancyOrmKit requires the planner's explicit ownedRelations inventory, proves
 * it at construction and supplies the same check for pre-DDL use. SQLite remains gated.
 * The organization registry and its user/member proof remain independent.
 */
import { isAsyncFunction, isProxy } from "node:util/types";
import type { PgPoolSource } from "@rolebook/sharing-postgres";
import type { DBAdapterInstance } from "better-auth";
import { refuse, RolebookConfigurationError } from "./errors.js";
import type { CatalogIndex, CatalogRelation } from "./membership-catalog.js";
import type {
	Dialect,
	EligibilityConfiguration,
	SourceConfiguration,
} from "./membership-evidence.js";
import {
	DRIZZLE_LABELS,
	ormBindingDatabaseKind,
	ormBindingInternals,
	type OrmKind,
	type OrmLabels,
	type OrmProbe,
	type OrmProbeQuery,
	type OrmRelation,
} from "./orm-binding.js";
import {
	assertNoRelationCollision,
	type CreatedRelation,
	hasSqlState,
	type ProofPool,
	REGCLASS_SQL,
	sameDatabase,
	schemaMismatch,
	withinBudget,
} from "./orm-proof.js";
import {
	type BunSqliteRawDatabase,
	verifySqliteConnectionPolicy,
	verifySqliteFile,
} from "./sqlite-file.js";
import type { PostgresSqlExecutor } from "./storage-types.js";
import { quote, sqlName } from "./tables.js";

export type PhysicalField<K extends string> = Readonly<{ key: string; column: string; scalar: K }>;
export type IdField = PhysicalField<"text" | "uuid">;
export type TextField = PhysicalField<"text">;
export type BooleanField = PhysicalField<"boolean">;
export type EligibilityField = TextField | BooleanField;
export type UserFields = Readonly<{
	id: IdField;
	email: TextField;
	emailVerified: BooleanField;
	name: TextField;
	incarnation?: TextField;
	eligibility?: EligibilityField;
}>;
export type MembershipFields = Readonly<{
	tenant: IdField;
	subject: IdField;
	tenure: TextField;
	eligibility?: EligibilityField;
}>;

/** null preserves an unqualified reference in the ORM's actual query. */
export type PgNamespace = Readonly<{ schema: string | null }>;
export type SqliteNamespace = Readonly<{ schema: "main" }>;
export type PhysicalModel<Namespace, Fields> = Readonly<{
	key: string;
	namespace: Namespace;
	table: string;
	fields: Fields;
	resolvedSchema?: string;
}>;
export type SourceModels<Namespace> =
	| Readonly<{ mode: "single"; user: PhysicalModel<Namespace, UserFields>; membership?: never }>
	| Readonly<{
			mode: "membership-table";
			user: PhysicalModel<Namespace, UserFields>;
			membership: PhysicalModel<Namespace, MembershipFields>;
	  }>;
export type ModelOids =
	| Readonly<{ mode: "single"; user: string; membership?: never }>
	| Readonly<{ mode: "membership-table"; user: string; membership: string }>;
export type BindingBase<Namespace, Kind extends OrmKind> = Readonly<{
	labels: OrmLabels & { readonly kind: Kind };
	database: DBAdapterInstance;
	usePlural: boolean;
	models: SourceModels<Namespace>;
	relations: readonly OrmRelation[];
	/** Indexed by Drizzle schema keys or adapter-addressed Prisma delegate keys
	 * (e.g. profiles for model Profiles). Physical relation names never address a model. */
	nonBaseTables?: Readonly<Record<string, string>>;
}>;
export type PgBinding = BindingBase<PgNamespace, OrmKind> &
	Readonly<{
		dialect: "postgres";
		probe: OrmProbe;
		admit?: () => Promise<void>;
		verifyModels: (oids: ModelOids, ms: number, onPool: OrmProbeQuery) => Promise<void>;
	}>;
export type SqliteBinding = BindingBase<SqliteNamespace, "drizzle"> &
	Readonly<{
		dialect: "sqlite";
		raw: BunSqliteRawDatabase;
		verifyModels: () => undefined;
	}>;
export type PrivateBinding = PgBinding | SqliteBinding;

const bindings = new WeakMap<object, PrivateBinding>();
const registered = new WeakSet<PrivateBinding>();
const databases = new WeakMap<DBAdapterInstance, PrivateBinding>();

export function tenancyOrmOf(binding: unknown): PrivateBinding | undefined {
	return typeof binding === "object" && binding !== null ? bindings.get(binding) : undefined;
}

export function tenancyOrmDatabaseOf(database: unknown): PrivateBinding | undefined {
	return typeof database === "function" ? databases.get(database as DBAdapterInstance) : undefined;
}

function invalid(what: string): never {
	refuse("INVALID_OPTIONS", `Invalid tenancy ORM ${what}`);
}

/** Check descriptors before reading any field, including optional and nested fields. */
function record(
	value: unknown,
	required?: readonly string[],
	optional: readonly string[] = [],
): void {
	if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value))
		invalid("record");
	const proto = Object.getPrototypeOf(value);
	if (proto !== null && proto !== Object.prototype) invalid("record prototype");
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || (required && !required.includes(key) && !optional.includes(key)))
			invalid("record key");
		const d = Object.getOwnPropertyDescriptor(value, key);
		if (!d?.enumerable || !("value" in d) || isProxy(d.value)) invalid(`property ${key}`);
	}
	for (const key of required ?? []) if (!Object.hasOwn(value, key)) invalid(`missing ${key}`);
	for (const key of optional)
		if (key in value && (!Object.hasOwn(value, key) || Reflect.get(value, key) === undefined))
			invalid(`optional ${key}`);
}

function list<T>(values: readonly T[]): readonly T[] {
	if (
		isProxy(values) ||
		!Array.isArray(values) ||
		Reflect.ownKeys(values).length !== values.length + 1
	)
		invalid("array");
	const copy: T[] = [];
	for (let i = 0; i < values.length; i++) {
		const d = Object.getOwnPropertyDescriptor(values, i);
		if (!d?.enumerable || !("value" in d) || isProxy(d.value)) invalid("array element");
		copy.push(d.value);
	}
	return copy;
}

function text(value: string): string {
	if (typeof value !== "string" || !value.length || value.includes("\0")) invalid("name");
	return value;
}

function identifier(value: string): string {
	try {
		return sqlName(value, "mapping");
	} catch {
		invalid("SQL identifier");
	}
}

function strings(values: readonly string[]): readonly string[] {
	return Object.freeze(list(values).map(text));
}

function relation(value: OrmRelation): OrmRelation {
	record(value, ["schema", "name"], ["columns", "derived", "kind"]);
	const { schema, name, kind, derived, columns } = value;
	if (schema !== undefined) text(schema);
	if (kind !== undefined && kind !== "type") invalid("relation kind");
	if (derived !== undefined) record(derived, ["columns", "suffixes"]);
	return Object.freeze({
		schema,
		name: text(name),
		...(kind === undefined ? {} : { kind }),
		...(columns === undefined ? {} : { columns: strings(columns) }),
		...(derived === undefined
			? {}
			: {
					derived: Object.freeze({
						columns: strings(derived.columns),
						suffixes: strings(derived.suffixes),
					}),
				}),
	});
}

const userSlots = { id: "id", email: "text", emailVerified: "boolean", name: "text" };
const membershipSlots = { tenant: "id", subject: "id", tenure: "text" };

function model<N extends PgNamespace, F extends UserFields | MembershipFields>(
	input: PhysicalModel<N, F>,
	user: boolean,
	dialect: Dialect,
): PhysicalModel<N, F> {
	record(input, ["key", "namespace", "table", "fields"], ["resolvedSchema"]);
	const { key, namespace, table, fields, resolvedSchema } = input;
	record(namespace, ["schema"]);
	if (namespace.schema !== null) identifier(namespace.schema);
	if (resolvedSchema !== undefined) identifier(resolvedSchema);
	if (dialect === "sqlite" && namespace.schema !== "main") invalid("SQLite namespace");
	if (
		namespace.schema !== null &&
		resolvedSchema !== undefined &&
		namespace.schema !== resolvedSchema
	)
		invalid("inconsistent resolved schema");
	const slots: Record<string, string> = user ? userSlots : membershipSlots;
	record(fields, Object.keys(slots), user ? ["incarnation", "eligibility"] : ["eligibility"]);
	const copy: Record<string, PhysicalField<string>> = Object.create(null);
	const keys = new Set<string>();
	const columns = new Set<string>();
	for (const [slot, field] of Object.entries<PhysicalField<string>>(fields)) {
		record(field, ["key", "column", "scalar"]);
		const column = identifier(field.column);
		const scalar = field.scalar;
		const expected = slots[slot] ?? (slot === "incarnation" ? "text" : "eligibility");
		if (
			!(expected === "id"
				? scalar === "text" || (scalar === "uuid" && dialect === "postgres")
				: expected === "eligibility"
					? scalar === "text" || scalar === "boolean"
					: scalar === expected)
		)
			invalid(`scalar for ${slot}`);
		const stored = dialect === "sqlite" ? column.toLowerCase() : column;
		if (keys.has(text(field.key)) || columns.has(stored)) invalid("duplicate field mapping");
		keys.add(field.key);
		columns.add(stored);
		copy[slot] = Object.freeze({ ...field });
	}
	return Object.freeze({
		...input,
		key: text(key),
		table: identifier(table),
		namespace: Object.freeze({ ...namespace }),
		fields: Object.freeze(copy) as F,
	});
}

function modelsOf<N extends PgNamespace>(
	models: SourceModels<N>,
	dialect: Dialect,
): SourceModels<N> {
	record(models, ["mode", "user"], ["membership"]);
	const user = model(models.user, true, dialect);
	if (models.mode === "single") {
		if ("membership" in models) invalid("single mode membership");
		return Object.freeze({ mode: models.mode, user });
	}
	if (models.mode !== "membership-table") invalid("mode");
	const membership = model(models.membership, false, dialect);
	if (membership.key === user.key) invalid("duplicate model key");
	return Object.freeze({ mode: models.mode, user, membership });
}

function snapshot(input: PrivateBinding): PrivateBinding {
	record(
		input,
		["labels", "database", "usePlural", "relations", "models", "dialect", "verifyModels"],
		["nonBaseTables", "probe", "admit", "raw"],
	);
	const { labels, database, usePlural, nonBaseTables } = input;
	record(labels, Object.keys(DRIZZLE_LABELS));
	for (const value of Object.values(labels)) text(value);
	if ((labels.kind !== "drizzle" && labels.kind !== "prisma") || labels.adapterId !== labels.kind)
		invalid("kind or adapter ID");
	if (
		typeof database !== "function" ||
		typeof usePlural !== "boolean" ||
		typeof input.verifyModels !== "function"
	)
		invalid("adapter or verifier");
	if (nonBaseTables !== undefined) {
		record(nonBaseTables);
		for (const [key, reason] of Object.entries(nonBaseTables)) {
			text(key);
			text(reason);
		}
	}
	const common = {
		database,
		usePlural,
		relations: Object.freeze(list(input.relations).map(relation)),
		...(nonBaseTables === undefined ? {} : { nonBaseTables: Object.freeze({ ...nonBaseTables }) }),
	};
	if (input.dialect === "sqlite") {
		if (
			labels.kind !== "drizzle" ||
			"probe" in input ||
			"admit" in input ||
			isAsyncFunction(input.verifyModels)
		)
			invalid("SQLite adapter");
		const { raw } = input;
		if (
			typeof raw !== "object" ||
			raw === null ||
			typeof raw.query !== "function" ||
			typeof raw.close !== "function" ||
			typeof raw.filename !== "string"
		)
			invalid("SQLite database");
		return Object.freeze({
			...common,
			dialect: input.dialect,
			raw,
			labels: Object.freeze({ ...input.labels }),
			models: modelsOf(input.models, input.dialect),
			verifyModels: input.verifyModels,
		});
	}
	if (input.dialect !== "postgres" || "raw" in input) invalid("dialect");
	const { probe, admit } = input;
	record(probe, ["query", "transaction"]);
	if (
		typeof probe.query !== "function" ||
		typeof probe.transaction !== "function" ||
		(admit !== undefined && typeof admit !== "function")
	)
		invalid("PostgreSQL probe");
	return Object.freeze({
		...common,
		dialect: input.dialect,
		labels: Object.freeze({ ...labels }),
		models: modelsOf(input.models, input.dialect),
		probe: Object.freeze({ ...probe }),
		verifyModels: input.verifyModels,
		...(admit === undefined ? {} : { admit }),
	});
}

export function registerTenancyOrm(binding: object, internals: PrivateBinding): void {
	record(binding, [], ["database"]);
	const captured = snapshot(internals);
	const { database } = captured;
	if (
		("database" in binding && binding.database !== database) ||
		bindings.has(binding) ||
		databases.has(database) ||
		ormBindingInternals(binding) ||
		ormBindingDatabaseKind(database)
	)
		invalid("binding or adapter ownership");
	// The opaque handle must keep advertising the same adapter throughout its lifetime.
	Object.freeze(binding);
	bindings.set(binding, captured);
	registered.add(captured);
	databases.set(database, captured);
}

/** A source is always qualified. The model may address it through the search path. */
interface Target {
	readonly schema: string;
	readonly table: string;
	readonly qualified: string;
	readonly spelling: string;
	readonly fields: readonly PhysicalField<string>[];
	readonly key: readonly [string] | readonly [string, string];
}

function target(
	dialect: Dialect,
	model: PhysicalModel<PgNamespace, UserFields | MembershipFields>,
	source: {
		readonly schema: string | null;
		readonly table: string;
		readonly eligibility: EligibilityConfiguration | null;
	},
	key: Target["key"],
): Target {
	const schema = dialect === "sqlite" ? "main" : source.schema;
	if (
		schema === null ||
		(dialect === "sqlite" && source.schema !== null) ||
		model.table !== source.table ||
		(model.namespace.schema !== null && model.namespace.schema !== schema) ||
		(model.resolvedSchema !== undefined && model.resolvedSchema !== schema)
	)
		schemaMismatch(`The configured source does not match the ORM table ${model.table}`);
	const { eligibility } = source;
	const field = model.fields.eligibility;
	if (eligibility !== null) {
		record(eligibility, ["column", "equals"]);
		const type = typeof eligibility.equals;
		if (
			(type !== "string" && type !== "boolean") ||
			field?.column !== eligibility.column ||
			field.scalar !== (type === "string" ? "text" : "boolean")
		)
			schemaMismatch(`Eligibility mapping differs for ${model.table}`);
	} else if (field !== undefined)
		schemaMismatch(`Unexpected eligibility mapping for ${model.table}`);
	const qualified = `${quote(identifier(schema))}.${quote(model.table)}`;
	return {
		schema,
		table: model.table,
		qualified,
		spelling: model.namespace.schema === null ? quote(model.table) : qualified,
		fields: Object.values(model.fields),
		key,
	};
}

function targets(
	binding: PrivateBinding,
	source: SourceConfiguration,
	addressedModelKeys: readonly string[],
): readonly [Target, Target?] {
	record(source, ["dialect", "mode", "tenantId", "user", "membership"]);
	const { models, dialect } = binding;
	if (source.dialect !== dialect || models.mode !== source.mode) invalid("source mode or dialect");
	const addressed = new Set(strings(addressedModelKeys));
	addressed.add(models.user.key);
	if (models.membership) addressed.add(models.membership.key);
	for (const key of Object.keys(binding.nonBaseTables ?? {}))
		if (addressed.has(key)) schemaMismatch(`The ORM model ${key} is not a base table`);
	const { user, membership } = source;
	record(user, ["schema", "table", "id", "incarnation", "eligibility"]);
	const fields = models.user.fields;
	if (fields.id.column !== user.id || (fields.incarnation?.column ?? null) !== user.incarnation)
		schemaMismatch("The ORM user ID or incarnation differs from the configured source");
	const first = target(dialect, models.user, user, [user.id]);
	if (models.mode === "single") {
		if (membership !== null || typeof source.tenantId !== "string" || !source.tenantId.length)
			invalid("single source");
		return [first];
	}
	if (membership === null || source.tenantId !== null) invalid("membership source");
	record(membership, ["schema", "table", "tenant", "subject", "tenure", "eligibility"]);
	const { tenant, subject, tenure } = models.membership.fields;
	if (
		tenant.column !== membership.tenant ||
		subject.column !== membership.subject ||
		tenure.column !== membership.tenure ||
		fields.id.scalar !== subject.scalar
	)
		schemaMismatch("The ORM membership columns or subject type differ from the configured source");
	const second = target(dialect, models.membership, membership, [
		membership.tenant,
		membership.subject,
	]);
	if (
		dialect === "sqlite"
			? first.table.toLowerCase() === second.table.toLowerCase()
			: first.qualified === second.qualified
	)
		schemaMismatch("User and membership must be distinct tables");
	return [first, second];
}

/** Accept the planner's tables and indexes directly, or named migration relations. */
export type OwnedRelation = CreatedRelation | CatalogRelation | CatalogIndex;

const ownedRoles = new Set<string>([
	"ledger_deployment",
	"ledger_families",
	"ledger_bindings",
	"sharing_descriptor_binding",
	"access_delivery_origin",
	"descriptor_hierarchy_binding",
	"sharing_owner",
	"sharing_member",
	"sharing_invitation",
	"sharing_audit",
	"sharing_idempotency",
	"sharing_lifecycle",
	"sharing_revisionFloor",
	"sharing_importReceipt",
	"control_barrier",
	"control_admission",
	"control_hierarchyTenant",
	"control_link",
	"control_authoritySemantics",
	"control_inventory",
	"control_principalGeneration",
	"control_descriptorProfile",
	"control_policyIssuer",
	"control_tenantKeyCodec",
	"control_admissionBootstrap",
	"control_controlReceipt",
	"control_verifierProgress",
	"control_groupGraph",
	"control_groupNode",
	"control_groupEdge",
	"control_groupRepair",
] satisfies CatalogRelation["role"][]);

function ownedInventory(inventory: readonly OwnedRelation[]): CreatedRelation[] {
	const owned: CreatedRelation[] = [];
	for (const item of list(inventory)) {
		record(item);
		const name = text(item.name);
		if ("kind" in item) {
			record(item, ["schema", "name", "kind"]);
			if (item.kind !== "index" && item.kind !== "table") invalid("owned relation kind");
			owned.push({
				kind: item.kind,
				schema: item.schema === undefined ? undefined : text(item.schema),
				name,
			});
			continue;
		}
		const schema = text(item.schema);
		if (item.family !== null) text(item.family);
		if ("table" in item) {
			record(item, ["schema", "name", "table", "family"]);
			text(item.table);
			owned.push({ kind: "index", schema, name });
			continue;
		}
		record(item, ["schema", "name", "role", "family", "content", "resolvedUnqualified"]);
		if (
			typeof item.resolvedUnqualified !== "boolean" ||
			![
				"application_data",
				"ledger_state",
				"exact_registration",
				"migration_seed",
				"authority_state",
				"retry_state",
				"history",
			].includes(item.content)
		)
			invalid("catalog metadata");
		if (
			item.role === "resource" ||
			item.role === "source_user" ||
			item.role === "source_membership"
		) {
			if (
				item.content !== "application_data" ||
				(item.role === "resource") !== (item.family !== null)
			)
				invalid("application relation");
			continue;
		}
		if (!ownedRoles.has(item.role) || item.content === "application_data") invalid("catalog role");
		owned.push({ kind: "table", schema, name });
	}
	return owned;
}

function collisions(
	binding: PrivateBinding,
	sources: readonly Target[],
	owned: readonly CreatedRelation[],
): void {
	const relations = [
		...binding.relations,
		...sources.map(({ schema, table }) => ({ schema, name: table })),
	];
	if (binding.dialect === "postgres") {
		assertNoRelationCollision(owned, { labels: binding.labels, relations });
		return;
	}
	const declared = new Set(relations.map(({ name }) => name.toLowerCase()));
	for (const { name } of owned)
		if (declared.has(name.toLowerCase()))
			refuse("MODEL_NAME_COLLISION", `SQLite relation ${name} is owned by Rolebook`);
}

// Only the exact native types used in evidence are admissible. A domain or a similarly named
// type in another namespace has a different OID. PostgreSQL 18 can leave NOT NULL unvalidated.
const EQ = "OPERATOR(pg_catalog.=)";
const PG_FIELDS = `SELECT a.attname::pg_catalog.text AS name, a.attgenerated::pg_catalog.text AS generated,
	(a.atttypid ${EQ} 'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid
		OR a.atttypid ${EQ} 'pg_catalog.varchar'::pg_catalog.regtype::pg_catalog.oid) AND co.collisdeterministic AS text,
	a.atttypid ${EQ} 'pg_catalog.uuid'::pg_catalog.regtype::pg_catalog.oid AS uuid,
	a.atttypid ${EQ} 'pg_catalog.bool'::pg_catalog.regtype::pg_catalog.oid AS boolean,
	pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT') AS readable,
	a.attnotnull AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint k
		WHERE k.conrelid ${EQ} a.attrelid AND k.contype ${EQ} 'n' AND a.attnum ${EQ} ANY(k.conkey)
		AND (NOT k.convalidated OR pg_catalog.to_jsonb(k) OPERATOR(pg_catalog.->>) 'conenforced' ${EQ} 'false')) AS required
FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation co ON co.oid ${EQ} a.attcollation
WHERE a.attrelid ${EQ} $1::pg_catalog.oid AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped`;

// One full, immediate B-tree key, in either order. INCLUDE columns are not key parts.
const PG_KEY = `SELECT i.indexrelid FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class ic ON ic.oid ${EQ} i.indexrelid
JOIN pg_catalog.pg_am am ON am.oid ${EQ} ic.relam
CROSS JOIN LATERAL pg_catalog.generate_series(0, i.indnkeyatts OPERATOR(pg_catalog.-) 1) k
JOIN pg_catalog.pg_attribute a ON a.attrelid ${EQ} i.indrelid AND a.attnum ${EQ} i.indkey[k]
JOIN pg_catalog.pg_opclass op ON op.oid ${EQ} i.indclass[k]
WHERE i.indrelid ${EQ} $1::pg_catalog.oid AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive
	AND i.indimmediate AND i.indpred IS NULL AND i.indexprs IS NULL AND am.amname ${EQ} 'btree'
	AND i.indnkeyatts ${EQ} $2::pg_catalog.int4
	AND (a.attname::pg_catalog.text COLLATE pg_catalog."C" ${EQ} $3::pg_catalog.text
		OR a.attname::pg_catalog.text COLLATE pg_catalog."C" ${EQ} $4::pg_catalog.text)
	AND i.indcollation[k] ${EQ} a.attcollation AND op.opcdefault AND op.opcnamespace ${EQ} 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
	AND op.opcintype ${EQ} CASE WHEN a.atttypid ${EQ} 'pg_catalog.uuid'::pg_catalog.regtype::pg_catalog.oid
		THEN 'pg_catalog.uuid'::pg_catalog.regtype::pg_catalog.oid
		ELSE 'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid END
GROUP BY i.indexrelid HAVING pg_catalog.count(DISTINCT a.attnum) ${EQ} $2::pg_catalog.int4`;

const PG_SOURCE = `SELECT c.oid::pg_catalog.text AS oid FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid ${EQ} c.relnamespace
WHERE n.nspname::pg_catalog.text COLLATE pg_catalog."C" ${EQ} $1 AND c.relname::pg_catalog.text COLLATE pg_catalog."C" ${EQ} $2
	AND c.relkind ${EQ} 'r' AND c.relpersistence ${EQ} 'p' AND NOT c.relispartition
	AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
	AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class ${EQ} c.oid)
	AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits i WHERE i.inhrelid ${EQ} c.oid OR i.inhparent ${EQ} c.oid)
	AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_any_column_privilege(c.oid, 'UPDATE')
	AND pg_catalog.current_setting('server_encoding') ${EQ} 'UTF8' AND pg_catalog.pg_client_encoding() ${EQ} 'UTF8'`;

async function pgSource(query: OrmProbeQuery, source: Target): Promise<string> {
	const { schema, table, qualified, fields, key } = source;
	await query(`LOCK TABLE ONLY ${qualified} IN ACCESS SHARE MODE`);
	const rows = await query(PG_SOURCE, [schema, table]);
	const oid = rows[0]?.oid;
	if (rows.length !== 1 || typeof oid !== "string" || !/^[1-9][0-9]*$/.test(oid))
		schemaMismatch(
			`Cannot prove the ordinary source table and locking privileges for ${qualified}`,
		);
	const columns = new Map((await query(PG_FIELDS, [oid])).map((row) => [row.name, row]));
	for (const { column, scalar } of fields) {
		const live = columns.get(column);
		if (
			live?.[scalar] !== true ||
			live.generated !== "" ||
			live.readable !== true ||
			(key.includes(column) && live.required !== true)
		)
			schemaMismatch(`Missing or incompatible ${scalar} column ${qualified}.${quote(column)}`);
	}
	if (!(await query(PG_KEY, [oid, key.length, key[0], key[1] ?? null])).length)
		schemaMismatch(`${qualified} needs a full unique key on ${key.join(", ")}`);
	// Match the runtime subject/ID ordering, including SELECT on the system column.
	await query(`SELECT 1 AS rb_locked FROM ONLY ${qualified} AS u WHERE false
		ORDER BY (u.${quote(key[1] ?? key[0])})::pg_catalog.text COLLATE pg_catalog."C", u.ctid
		LIMIT 1 FOR SHARE OF u`);
	return oid;
}

async function provePostgres(
	binding: PgBinding,
	pool: ProofPool,
	user: Target,
	membership?: Target,
): Promise<void> {
	await withinBudget(pool, binding, async (session) => {
		if (binding.admit) await session.ormWork(binding.admit);
		await sameDatabase(session, binding.labels);
		const onPool: OrmProbeQuery = (sql, values = []) => session.onPool(sql, [...values]);
		try {
			const userOid = await pgSource(onPool, user);
			const oids: ModelOids =
				membership === undefined
					? Object.freeze({ mode: "single", user: userOid })
					: Object.freeze({
							mode: "membership-table",
							user: userOid,
							membership: await pgSource(onPool, membership),
						});
			const resolve = async (query: OrmProbeQuery, source: Target, expected: string) => {
				const rows = await query(REGCLASS_SQL, [source.spelling]);
				if (rows.length !== 1 || rows[0]?.oid !== expected)
					schemaMismatch(
						`${source.spelling} does not resolve to ${source.qualified} on every connection`,
					);
			};
			const check = async (query: OrmProbeQuery) => {
				await resolve(query, user, oids.user);
				if (membership && oids.mode === "membership-table")
					await resolve(query, membership, oids.membership);
			};
			await check(onPool);
			await check(session.ormQuery);
			await session.ormTransaction(check);
			await session.ormWork((ms) => binding.verifyModels(oids, ms, onPool));
		} catch (error) {
			if (["42501", "42P01", "3F000", "42809", "0A000"].some((code) => hasSqlState(error, code)))
				schemaMismatch("Cannot resolve or lock the configured ORM source tables");
			throw error;
		}
	});
}

type Row = Readonly<Record<string, unknown>>;

function isAsciiBinary(value: string): boolean {
	return /^[Bb][Ii][Nn][Aa][Rr][Yy]$/.test(value);
}

/** Read only column-level COLLATE clauses. Strings, comments and nested expressions
 * (including indexed columns in table constraints) cannot introduce a clause. */
function checkCollations(sql: unknown, table: string, fields: Target["fields"]): void {
	if (typeof sql !== "string" || sql.length > 65536 || sql.includes("\0"))
		schemaMismatch("Unreadable SQLite source declaration");
	const columns = new Map(fields.map(({ column, scalar }) => [column, scalar]));
	const pending = new Set(columns.keys());
	const tokens =
		/[ \t\r\n\f\uFEFF]+|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]|[a-zA-Z_0-9$\u0080-\uFEFE\uFF00-\uFFFF][a-zA-Z_0-9$\u0080-\uFFFF]*|[^"'\x60[]/gy;
	let depth = 0;
	let first = true;
	let mapped = false;
	let collate = false;
	let header = 0;
	while (tokens.lastIndex < sql.length) {
		const token = tokens.exec(sql)?.[0];
		if (!token) schemaMismatch("Unreadable SQLite token");
		if (/^[ \t\r\n\f\uFEFF]|^--|^\/\*/.test(token)) continue;
		const name = /^["'\x60[]/.test(token) ? token.slice(1, -1) : token;
		if (header < 3) {
			if (
				header === 2 ? name !== table : token.toUpperCase() !== (header === 0 ? "CREATE" : "TABLE")
			)
				schemaMismatch("Unexpected SQLite source declaration");
			header++;
			continue;
		}
		if (token === "(") depth++;
		else if (token === ")") {
			if (--depth === 0) break;
		} else if (depth === 1) {
			if (token === ",") first = true;
			else if (first) {
				mapped = columns.get(name) === "text";
				if (columns.has(name) && !pending.delete(name))
					schemaMismatch("Ambiguous SQLite column declaration");
				first = false;
			} else if (mapped && token.toUpperCase() === "COLLATE") collate = true;
			else if (collate) {
				if (!isAsciiBinary(name)) schemaMismatch(`Non-BINARY SQLite column collation in ${table}`);
				collate = false;
			}
		}
	}
	if (depth !== 0 || pending.size || collate)
		schemaMismatch("Incomplete SQLite source declaration");
}

function sqliteRows(raw: BunSqliteRawDatabase, sql: string): Row[] {
	const statement = raw.query(sql);
	if (!("all" in statement) || typeof statement.all !== "function") invalid("SQLite statement");
	return statement.all() as Row[];
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/** Native PRAGMAs cannot be shadowed by a table named pragma_table_list or pragma_index_list. */
function pragma(
	raw: BunSqliteRawDatabase,
	name: string,
	argument: string,
	schema: "main" | "temp" = "main",
): Row[] {
	return sqliteRows(raw, `PRAGMA ${schema}.${name}(${literal(argument)})`);
}

function sqliteSource(raw: BunSqliteRawDatabase, { table, fields, key }: Target): void {
	const main = pragma(raw, "table_list", table);
	if (
		main.length !== 1 ||
		main[0]?.schema !== "main" ||
		main[0]?.name !== table ||
		main[0]?.type !== "table"
	)
		schemaMismatch(`Missing ordinary SQLite table main.${table}`);
	const ddl = sqliteRows(
		raw,
		`SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=${literal(table)} AND length(sql)<=65536`,
	);
	checkCollations(ddl[0]?.sql, table, fields);
	const columns = new Map(pragma(raw, "table_info", table).map((row) => [row.name, row]));
	for (const { column, scalar } of fields) {
		const live = columns.get(column);
		if (
			live?.type !== (scalar === "boolean" ? "INTEGER" : "TEXT") ||
			(key.includes(column) && live.notnull !== 1)
		)
			schemaMismatch(`Missing or incompatible SQLite column ${table}.${column}`);
	}
	for (const index of pragma(raw, "index_list", table)) {
		if (index.unique !== 1 || index.partial !== 0 || typeof index.name !== "string") continue;
		const parts = pragma(raw, "index_xinfo", index.name).filter((part) => part.key === 1);
		if (
			parts.length === key.length &&
			key.every((column) =>
				parts.some(
					(part) =>
						part.name === column && typeof part.coll === "string" && isAsciiBinary(part.coll),
				),
			)
		)
			return;
	}
	schemaMismatch(`${table} needs a full unique key on ${key.join(", ")}`);
}

function proveSqlite(binding: SqliteBinding, sources: readonly Target[]): void {
	const { raw } = binding;
	try {
		verifySqliteFile(raw);
		verifySqliteConnectionPolicy(raw);
		if (raw.inTransaction !== false)
			refuse("SQLITE_CONNECTION_POLICY", "The SQLite auth connection has an open transaction");
		const names = new Set(binding.relations.map(({ name }) => name));
		for (const source of sources) names.add(source.table);
		for (const name of names)
			if (pragma(raw, "table_list", name, "temp").length)
				schemaMismatch(`A TEMP relation shadows ${name} on the SQLite auth connection`);
		for (const source of sources) sqliteSource(raw, source);
		const result: unknown = binding.verifyModels();
		if (result !== undefined) {
			// A wrapper can hide an async verifier from isAsyncFunction.
			void Promise.resolve(result).catch(() => {});
			invalid("SQLite model proof must be synchronous");
		}
	} catch (error) {
		if (error instanceof RolebookConfigurationError) throw error;
		schemaMismatch("Cannot inspect the SQLite auth connection and source models");
	}
}

export type TenancyOrmStorage =
	| Readonly<{ dialect: "postgres"; pool: ProofPool; authBinding?: object }>
	| Readonly<{
			dialect: "sqlite";
			database: BunSqliteRawDatabase;
			authBinding?: object;
			maxConnections?: number;
	  }>;

function checkStorage(
	storage: TenancyOrmStorage,
	registeredBinding?: PrivateBinding,
): PrivateBinding {
	record(storage, ["dialect"], ["authBinding", "pool", "database", "maxConnections"]);
	const binding = registeredBinding ?? tenancyOrmOf(storage.authBinding);
	if (
		!binding ||
		binding.dialect !== storage.dialect ||
		("authBinding" in storage && tenancyOrmOf(storage.authBinding) !== binding)
	)
		invalid("storage dialect or binding");
	if (storage.dialect === "postgres") {
		if (
			"database" in storage ||
			"maxConnections" in storage ||
			typeof storage.pool !== "object" ||
			storage.pool === null ||
			typeof storage.pool.connect !== "function"
		)
			invalid("storage pool");
	} else if (binding.dialect === "sqlite") {
		if (
			"pool" in storage ||
			(storage.maxConnections !== undefined &&
				(!Number.isSafeInteger(storage.maxConnections) || storage.maxConnections < 1))
		)
			invalid("SQLite storage");
		if (storage.database !== binding.raw || isProxy(binding.raw))
			refuse("DATABASE_MISMATCH", "SQLite storage requires the exact raw auth connection");
	}
	return binding;
}

/** Run at construction and again before migration DDL. Never cache a successful proof. */
export async function proveTenancyOrm(
	binding: PrivateBinding,
	storage: TenancyOrmStorage,
	source: SourceConfiguration,
	ownedRelations: readonly OwnedRelation[],
	addressedModelKeys: readonly string[] = [],
): Promise<void> {
	if (
		typeof binding !== "object" ||
		binding === null ||
		isProxy(binding) ||
		!registered.has(binding)
	)
		invalid("unregistered binding");
	checkStorage(storage, binding);
	const owned = ownedInventory(ownedRelations);
	const [user, membership] = targets(binding, source, addressedModelKeys);
	const sources = membership ? [user, membership] : [user];
	collisions(binding, sources, owned);
	if (binding.dialect === "postgres" && storage.dialect === "postgres")
		return provePostgres(binding, storage.pool, user, membership);
	if (binding.dialect === "sqlite") proveSqlite(binding, sources);
}

/** Better Auth's async signup can leave an orphan after a failed credential insert on Bun SQLite. */
function requireReleased(binding: PrivateBinding): asserts binding is PgBinding {
	if (binding.dialect === "sqlite")
		refuse("ADAPTER_UNSUPPORTED", "SQLite ORM tenancy requires atomic Better Auth signup rollback");
}

interface CapturedOptions {
	readonly storage: { readonly authBinding: object } & (
		| { readonly dialect: "postgres"; readonly pool: PgPoolSource }
		| Extract<TenancyOrmStorage, { dialect: "sqlite" }>
	);
	readonly source: SourceConfiguration;
	readonly ownedRelations: readonly OwnedRelation[];
	/** Additional Drizzle schema keys or adapter-addressed Prisma delegate keys (profiles for Profiles). */
	readonly addressedModelKeys?: readonly string[];
}

/**
 * The integration owner supplies the private options capture and kit constructor. Neither
 * callback comes from options. The same proof is handed to the constructor for pre-DDL use.
 */
export async function composeTenancyOrmKit<C extends CapturedOptions, R>(
	options: unknown,
	kind: OrmKind,
	capture: (options: unknown, kind: OrmKind) => C,
	build: (
		captured: C,
		binding: PgBinding,
		executor: PostgresSqlExecutor,
		prove: () => Promise<void>,
	) => Promise<R>,
): Promise<R> {
	const captured = capture(options, kind);
	record(captured);
	if (!Object.hasOwn(captured, "ownedRelations")) invalid("missing owned relations");
	const { storage, source, ownedRelations, addressedModelKeys } = captured;
	const owned = ownedInventory(ownedRelations);
	const addressed = strings(addressedModelKeys ?? []);
	const binding = checkStorage(storage);
	if (binding.labels.kind !== kind || tenancyOrmDatabaseOf(binding.database) !== binding)
		invalid("kit binding or kind");
	requireReleased(binding);
	if (storage.dialect !== "postgres") invalid("kit storage");
	const { pool, authBinding } = storage;
	const checked = Object.freeze({ dialect: storage.dialect, pool, authBinding });
	const prove = () => proveTenancyOrm(binding, checked, source, owned, addressed);
	await prove();
	const { createPgExecutor } = await import("@rolebook/sharing-postgres");
	return build(captured, binding, createPgExecutor(pool), prove);
}
