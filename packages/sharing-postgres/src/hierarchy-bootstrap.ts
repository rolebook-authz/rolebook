/**
 * PostgreSQL first-party bootstrap integrity provider. ONE provider per
 * enrolled profile, shared by inherited reads (no-lock, same snapshot), enrolled writers and the
 * held command facade (`FOR SHARE` in the canonical R set). Internal: not a package export.
 *
 * - Construction captures every option ONCE, validates identifiers, duplicate/reserved columns,
 *   field names/codecs/nullability, and computes the canonical `descriptorDigest` from exactly:
 *   `["postgres", [policyStoreId, controlProfileId], resourceType, [schema, table],
 *     [["tenant", c], ["id", c], ["version", c], ["incarnation", c],
 *      ...[field, column, codec, nullable(normalized boolean)]]]`.
 *   No OID / catalog xid enters the preimage (restore/rebuild stable).
 * - Every transaction that uses it first runs the catalog proof (memoized per transaction object):
 *   the qualified name denotes an ordinary (`r`), permanent, non-partition, non-inherited relation
 *   without row security, physically distinct (OID) from every bound enrolled resource relation,
 *   every Sharing relation of the bound adapters and every control relation of the profile. A view,
 *   alias, partition, RLS indirection or a second configured resource is `profile_mismatch` before
 *   any row is read. Same database/executor stays the C1 precondition.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson, trustedResource } from "@rolebook/core";
import { validOpaqueId } from "@rolebook/sharing";
import {
	canonicalPairId,
	type HierarchyBootstrapAuthority,
	type HierarchyBootstrapIntegrity,
	type HierarchyBootstrapRow,
	HierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-profile.js";
import { policyFamilyNames, type QualifiedPolicyStoreConfig } from "./policy-catalog.js";
import { assertIdentifierPart, quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";

/** The stable, non-Sharing bootstrap authority row (managed-parent style descriptor). */
export interface PostgresBootstrapRowDescriptor {
	readonly resourceType: string;
	readonly schema: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly versionColumn: string;
	readonly incarnationColumn: string;
	readonly fields?: readonly {
		readonly field: string;
		readonly column: string;
		readonly codec: "text" | "boolean" | "safe-integer";
		readonly nullable?: boolean;
	}[];
}

/** The opaque, brand-registered provider handle. */
export interface PostgresBootstrapIntegrity {
	readonly resourceType: string;
	readonly descriptorDigest: string;
	readonly profileId: string;
	/** The canonical qualified policy store id the digest binds (stores must equal it). */
	readonly policyStoreId: string;
}

interface CapturedField {
	readonly field: string;
	readonly column: string;
	readonly codec: "text" | "boolean" | "safe-integer";
	readonly nullable: boolean;
}

interface ProviderState {
	readonly handle: PostgresBootstrapIntegrity;
	readonly tables: HierarchyControlTableNames;
	readonly relation: string;
	readonly schema: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly versionColumn: string;
	readonly incarnationColumn: string;
	readonly fields: readonly CapturedField[];
	readonly columnsSql: string;
	/** Quoted relations of every bound adapter (resource + Sharing tables); grows only. */
	readonly bound: Set<string>;
	readonly proofs: WeakMap<object, Promise<void>>;
	readonly policySchema: string;
	readonly policyPrefix: string;
}

const states = new WeakMap<object, ProviderState>();

const CODECS = new Set(["text", "boolean", "safe-integer"]);

export function createPostgresBootstrapIntegrity(options: {
	readonly profile: HierarchyControlProfile;
	readonly policyStore: QualifiedPolicyStoreConfig;
	readonly descriptor: PostgresBootstrapRowDescriptor;
}): PostgresBootstrapIntegrity {
	const fail = (): never => {
		throw new TypeError("Invalid hierarchy bootstrap descriptor");
	};
	if (!options || typeof options !== "object") fail();
	// Every nested object is captured ONCE, then each of its primitives once (no getter flips).
	const raw = options.descriptor;
	const policyStore = options.policyStore;
	const profile = options.profile;
	if (!raw || typeof raw !== "object") fail();
	if (!policyStore || typeof policyStore !== "object") fail();
	if (!profile || typeof profile !== "object") fail();
	const profileSchema: unknown = profile.schema;
	const profilePrefix: unknown = profile.prefix;
	// Read every option once into primitives.
	const resourceType: unknown = raw.resourceType;
	const schema: unknown = raw.schema;
	const table: unknown = raw.table;
	const tenantColumn: unknown = raw.tenantColumn;
	const idColumn: unknown = raw.idColumn;
	const versionColumn: unknown = raw.versionColumn;
	const incarnationColumn: unknown = raw.incarnationColumn;
	const rawFields: unknown = raw.fields;
	const policySchema: unknown = policyStore.schema;
	const policyPrefix: unknown = policyStore.tablePrefix;
	if (!validOpaqueId(resourceType)) fail();
	for (const part of [schema, table, tenantColumn, idColumn, versionColumn, incarnationColumn])
		assertIdentifierPart(part);
	assertIdentifierPart(policySchema);
	if (typeof policyPrefix !== "string" || policyPrefix.length === 0) fail();
	if (rawFields !== undefined && !Array.isArray(rawFields)) fail();
	const reserved = [tenantColumn, idColumn, versionColumn, incarnationColumn] as string[];
	if (new Set(reserved).size !== reserved.length) fail();
	const fields: CapturedField[] = [];
	const names = new Set<string>();
	const columns = new Set<string>(reserved);
	for (const item of (rawFields as readonly unknown[] | undefined) ?? []) {
		if (!item || typeof item !== "object") fail();
		const { field, column, codec, nullable } = item as Record<string, unknown>;
		if (
			typeof field !== "string" ||
			!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field) ||
			names.has(field) ||
			typeof codec !== "string" ||
			!CODECS.has(codec) ||
			(nullable !== undefined && typeof nullable !== "boolean")
		)
			fail();
		assertIdentifierPart(column);
		// A field may not alias an identity column nor another field's column.
		if (columns.has(column as string)) fail();
		names.add(field as string);
		columns.add(column as string);
		fields.push(
			Object.freeze({
				field: field as string,
				column: column as string,
				codec: codec as CapturedField["codec"],
				nullable: nullable === true,
			}),
		);
	}
	const tables = hierarchyControlTables({
		schema: profileSchema as string,
		prefix: profilePrefix as string,
	});
	const policyStoreId = canonicalPairId(policySchema as string, policyPrefix as string);
	const preimage = [
		"postgres",
		[policyStoreId, tables.profileId],
		resourceType,
		[schema, table],
		[
			["tenant", tenantColumn],
			["id", idColumn],
			["version", versionColumn],
			["incarnation", incarnationColumn],
			// Normalized nullability changes trusted decoding, so it is part of the binding.
			...fields.map((field) => [field.field, field.column, field.codec, field.nullable]),
		],
	];
	const descriptorDigest = `sha256:${createHash("sha256").update(canonicalValueJson(preimage)).digest("hex")}`;
	const handle: PostgresBootstrapIntegrity = Object.freeze({
		resourceType: resourceType as string,
		descriptorDigest,
		profileId: tables.profileId,
		policyStoreId: policyStoreId,
	});
	const relation = quoteIdentifier([schema as string, table as string]);
	states.set(handle, {
		handle,
		tables,
		relation,
		schema: schema as string,
		table: table as string,
		tenantColumn: tenantColumn as string,
		idColumn: idColumn as string,
		versionColumn: versionColumn as string,
		incarnationColumn: incarnationColumn as string,
		fields: Object.freeze(fields),
		columnsSql: [...columns].map((column) => quoteIdentifier(column)).join(", "),
		bound: new Set(),
		proofs: new WeakMap(),
		policySchema: policySchema as string,
		policyPrefix: policyPrefix as string,
	});
	return handle;
}

function stateOf(provider: unknown): ProviderState {
	const state =
		provider !== null && typeof provider === "object" ? states.get(provider) : undefined;
	if (!state)
		throw new TypeError("A first-party PostgreSQL bootstrap integrity provider is required");
	return state;
}

/** Whether `value` is a provider this module constructed (brand check). */
export function isPostgresBootstrapIntegrity(value: unknown): value is PostgresBootstrapIntegrity {
	return value !== null && typeof value === "object" && states.has(value);
}

/**
 * Binding: an adapter of this profile declares its resource and Sharing relations (quoted). The
 * bootstrap relation may never be one of them (static check now, OID check in every transaction).
 */
/** The checks of `bindPostgresBootstrapRelations`, without binding anything (preflight). */
export function checkPostgresBootstrapRelations(
	provider: PostgresBootstrapIntegrity,
	profileId: string,
	relations: readonly string[],
): void {
	const state = stateOf(provider);
	if (state.handle.profileId !== profileId)
		throw new TypeError("Bootstrap provider belongs to another hierarchy control profile");
	for (const relation of relations)
		if (relation === state.relation)
			throw new TypeError("Bootstrap row must use a distinct, non-Sharing table");
}

export function bindPostgresBootstrapRelations(
	provider: PostgresBootstrapIntegrity,
	profileId: string,
	relations: readonly string[],
): void {
	const state = stateOf(provider);
	if (state.handle.profileId !== profileId)
		throw new TypeError("Bootstrap provider belongs to another hierarchy control profile");
	for (const relation of relations) {
		if (relation === state.relation)
			throw new TypeError("Bootstrap row must use a distinct, non-Sharing table");
		state.bound.add(relation);
	}
}

/**
 * W4: distinctness against the COMPLETE persisted profile registry, not a caller adapter subset.
 * Every registered family contributes all of its `<prefix>_rolebook_*` Sharing relations (by
 * namespace + exact name prefix, no LIKE wildcards) and every relation its owner table references by
 * foreign key (the physical resource relation); the profile's control relations and the bound
 * adapters' relations are added. Every registry row must resolve an owner table carrying a foreign
 * key, else the catalog is incomplete (`profile_mismatch`).
 */
function catalogSql(registry: string): string {
	return `WITH reg AS (
  SELECT sharing_schema, sharing_table_prefix FROM ${registry} WHERE profile_id = $4
), owners AS (
  SELECT to_regclass(format('%I.%I', reg.sharing_schema, reg.sharing_table_prefix || '_rolebook_owner')) AS oid FROM reg
), expected AS (
  SELECT to_regclass(format('%I.%I', reg.sharing_schema, reg.sharing_table_prefix || suffix.name)) AS oid
  FROM reg CROSS JOIN (VALUES ('_rolebook_owner'), ('_rolebook_member'), ('_rolebook_invitation'),
    ('_rolebook_idempotency'), ('_rolebook_audit'), ('_rolebook_lifecycle'), ('_rolebook_revision_floor')) AS suffix(name)
  UNION ALL
  SELECT to_regclass(format('%I.%I', reg.sharing_schema, 'rolebook_sharing_descriptor_binding')) FROM reg
), sharing AS (
  SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN reg ON n.nspname = reg.sharing_schema AND starts_with(c.relname, reg.sharing_table_prefix || '_rolebook_')
  UNION SELECT oid FROM expected WHERE oid IS NOT NULL
), resources AS (
  SELECT con.confrelid AS oid FROM pg_catalog.pg_constraint con
  WHERE con.contype = 'f' AND con.conrelid IN (SELECT oid FROM owners WHERE oid IS NOT NULL)
), forbidden AS (
  SELECT oid FROM sharing UNION SELECT oid FROM resources
  UNION SELECT to_regclass(f.name)::oid FROM json_array_elements_text($3::text::json) AS f(name)
)
SELECT c.relkind::text AS relkind, c.relpersistence::text AS persistence,
  c.relispartition AS partition, c.relrowsecurity OR c.relforcerowsecurity AS rls,
  EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherits,
  EXISTS (SELECT 1 FROM forbidden WHERE forbidden.oid = c.oid) AS clashes,
  (SELECT count(*) FROM reg)::int AS registered,
  (SELECT count(*) FROM expected WHERE oid IS NULL)::int AS missing,
  (SELECT count(*) FROM owners o WHERE o.oid IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = o.oid AND k.contype = 'f'))::int AS linked
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2`;
}

/** A SQLSTATE among `codes` in a bounded cause chain. */
function sqlStateIn(error: unknown, codes: readonly string[]): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
		const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
		if (typeof code === "string" && codes.includes(code)) return true;
		current = cause;
	}
	return false;
}

/** The transaction-time catalog proof (memoized per transaction object). */
export function provePostgresBootstrapRelation(
	provider: PostgresBootstrapIntegrity,
	tx: ParameterizedSqlExecutor,
): Promise<void> {
	const state = stateOf(provider);
	let proof = state.proofs.get(tx);
	if (!proof) {
		const tables = state.tables;
		const forbidden = [
			...state.bound,
			...[
				tables.barrier,
				tables.admission,
				tables.hierarchyTenant,
				tables.link,
				tables.inventory,
				tables.authoritySemantics,
				tables.principalGeneration,
				tables.descriptorProfile,
				tables.policyIssuer,
				tables.tenantKeyCodec,
				tables.controlReceipt,
				tables.verifierProgress,
				tables.groupGraph,
				tables.groupNode,
				tables.groupEdge,
				tables.groupRepair,
			].map((name) => quoteIdentifier(name)),
			// The bound qualified policy store's complete family (header, catalog and the six
			// pointer/version/role/audit relations): a G/T row can never be the bootstrap R row.
			...Object.values(policyFamilyNames(state.policyPrefix)).map((name) =>
				quoteIdentifier([state.policySchema, name]),
			),
		];
		proof = (async () => {
			const result = await tx.query<SqlRow>(catalogSql(quoteIdentifier(tables.descriptorProfile)), [
				state.schema,
				state.table,
				JSON.stringify(forbidden),
				tables.profileId,
			]);
			const row = result.rows[0];
			if (
				result.rows.length !== 1 ||
				!row ||
				typeof row.registered !== "number" ||
				row.registered < 1 ||
				row.linked !== row.registered ||
				row.missing !== 0 ||
				row.relkind !== "r" ||
				row.persistence !== "p" ||
				row.partition !== false ||
				row.rls !== false ||
				row.inherits !== false ||
				row.clashes !== false
			)
				throw new HierarchyUnavailableError("profile_mismatch");
		})();
		state.proofs.set(tx, proof);
	}
	return proof;
}

/** Exactly one row, exact identity, opaque version/incarnation, typed fields; else undefined. */
async function readRow(
	state: ProviderState,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	authority: HierarchyBootstrapAuthority,
	lock: boolean,
): Promise<HierarchyBootstrapRow | undefined> {
	if (authority.type !== state.handle.resourceType)
		throw new HierarchyUnavailableError("profile_mismatch");
	await provePostgresBootstrapRelation(state.handle, tx);
	const id = authority.id;
	let result: Awaited<ReturnType<typeof tx.query<SqlRow>>>;
	try {
		result = await tx.query<SqlRow>(
			`SELECT ${state.columnsSql} FROM ONLY ${state.relation} WHERE ${quoteIdentifier(state.tenantColumn)} = $1 AND ${quoteIdentifier(state.idColumn)} = $2${lock ? " FOR SHARE" : ""}`,
			[tenantId, id],
		);
	} catch (error) {
		// A descriptor column the relation lacks (42703) or a vanished relation (42P01) is a
		// configuration mismatch: typed, never a raw driver error.
		if (sqlStateIn(error, ["42703", "42P01"]))
			throw new HierarchyUnavailableError("profile_mismatch", { cause: error });
		throw error;
	}
	if (result.rows.length !== 1) return undefined;
	const row = result.rows[0];
	if (
		!row ||
		row[state.tenantColumn] !== tenantId ||
		row[state.idColumn] !== id ||
		!validOpaqueId(row[state.versionColumn]) ||
		!validOpaqueId(row[state.incarnationColumn])
	)
		return undefined;
	const attributes: Record<string, string | number | boolean | null> = {};
	for (const field of state.fields) {
		const value = row[field.column];
		if (value === null) {
			if (!field.nullable) return undefined;
			attributes[field.field] = null;
		} else if (field.codec === "text" && typeof value === "string") attributes[field.field] = value;
		else if (field.codec === "boolean" && typeof value === "boolean")
			attributes[field.field] = value;
		else if (field.codec === "safe-integer") {
			const number =
				typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
			if (typeof number !== "number" || !Number.isSafeInteger(number)) return undefined;
			attributes[field.field] = number;
		} else return undefined;
	}
	return Object.freeze({
		resource: trustedResource({ type: state.handle.resourceType, id }, [], attributes),
		version: String(row[state.versionColumn]),
		incarnation: String(row[state.incarnationColumn]),
	});
}

/** Writers/commands: the bootstrap row `FOR SHARE` (its slot in the canonical R set). */
export function lockPostgresBootstrapRow(
	provider: PostgresBootstrapIntegrity,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	authority: HierarchyBootstrapAuthority,
): Promise<HierarchyBootstrapRow | undefined> {
	return readRow(stateOf(provider), tx, tenantId, authority, true);
}

/**
 * C1 control enrollment (approved Q5 singleton proof): the tenant's bootstrap row
 * identified by the captured descriptor's `idColumn` — exactly ONE row of the captured relation
 * for the tenant key, `FOR SHARE` in the R slot; none, several or a malformed row ⇒ `undefined`.
 * The row lock supplies the current incarnation. Never a caller-supplied id.
 */
export async function lockPostgresTenantBootstrapRow(
	provider: PostgresBootstrapIntegrity,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<HierarchyBootstrapRow | undefined> {
	const state = stateOf(provider);
	await provePostgresBootstrapRelation(state.handle, tx);
	let ids: readonly SqlRow[];
	try {
		ids = (
			await tx.query<SqlRow>(
				`SELECT ${quoteIdentifier(state.idColumn)} AS id FROM ONLY ${state.relation} WHERE ${quoteIdentifier(state.tenantColumn)} = $1 ORDER BY 1 LIMIT 2 FOR SHARE`,
				[tenantId],
			)
		).rows;
	} catch (error) {
		if (sqlStateIn(error, ["42703", "42P01"]))
			throw new HierarchyUnavailableError("profile_mismatch", { cause: error });
		throw error;
	}
	const id = ids.length === 1 ? ids[0]?.id : undefined;
	if (!validOpaqueId(id)) return undefined;
	return readRow(
		state,
		tx,
		tenantId,
		{ type: state.handle.resourceType, id, incarnation: "" },
		true,
	);
}

/** Reads: the backend-neutral no-lock view on THIS transaction (the read point's snapshot). */
export function postgresBootstrapSnapshot(
	provider: PostgresBootstrapIntegrity,
	tx: ParameterizedSqlExecutor,
): HierarchyBootstrapIntegrity {
	const state = stateOf(provider);
	return Object.freeze({
		resourceType: state.handle.resourceType,
		descriptorDigest: state.handle.descriptorDigest,
		readInSnapshot: (tenantId: string, authority: HierarchyBootstrapAuthority) =>
			readRow(state, tx, tenantId, authority, false),
	});
}
