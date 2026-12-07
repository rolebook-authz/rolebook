/**
 * SQLite first-party bootstrap integrity provider (twin of the PostgreSQL
 * provider). ONE provider per enrolled profile shared by inherited reads (no lock, the read's own
 * snapshot), enrolled writers and the held command facade (inside the BEGIN IMMEDIATE writer
 * transaction, its slot of the canonical R set). Internal: not a package export.
 *
 * - Construction captures options once and computes the canonical digest from exactly
 *   `["sqlite", [policyStoreId, controlProfileId], resourceType, ["main", table],
 *     [["tenant", c], ["id", c], ["version", c], ["incarnation", c],
 *      ...[field, column, codec, nullable(normalized boolean)]]]`
 *   (no rootpage or other allocation identity).
 * - Per transaction (memoized) catalog proof: `main.<table>` is an ordinary table (not a view, not a
 *   virtual table), no TEMP object shadows its name, and it is none of the COMPLETE persisted
 *   profile registry's relations: every registered family's `<prefix>_rolebook_*` tables, every table
 *   its owner table references by foreign key (the resource relation) and the control tables. An
 *   incomplete registry (an owner table missing or without a foreign key) is `profile_mismatch`.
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
	DESCRIPTOR_HIERARCHY_BINDING,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-profile.js";
import { policyFamilyNames } from "./policy-catalog.js";
import { exactRowText } from "./protected-snapshot.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow } from "./sql.js";

export interface SqliteBootstrapRowDescriptor {
	readonly resourceType: string;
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

export interface SqliteBootstrapIntegrity {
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
	readonly handle: SqliteBootstrapIntegrity;
	readonly tables: HierarchyControlTableNames;
	readonly table: string;
	readonly relation: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly versionColumn: string;
	readonly incarnationColumn: string;
	readonly fields: readonly CapturedField[];
	readonly columnsSql: string;
	/** Lowercased bare names of bound adapters' relations (static check; the proof uses the registry). */
	readonly bound: Set<string>;
	readonly proofs: WeakMap<object, Promise<void>>;
	readonly policyPrefix: string;
}

const states = new WeakMap<object, ProviderState>();
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const CODECS = new Set(["text", "boolean", "safe-integer"]);

export function createSqliteBootstrapIntegrity(options: {
	/** The hierarchy control table prefix of the profile (`main`-pinned). */
	readonly controlPrefix?: string;
	readonly policyStore: { readonly tablePrefix: string };
	readonly descriptor: SqliteBootstrapRowDescriptor;
}): SqliteBootstrapIntegrity {
	const fail = (): never => {
		throw new TypeError("Invalid hierarchy bootstrap descriptor");
	};
	if (!options || typeof options !== "object") fail();
	// Every nested object is captured ONCE, then each of its primitives once (no getter flips).
	const raw = options.descriptor;
	const policyStore = options.policyStore;
	const controlPrefix: unknown = options.controlPrefix;
	if (!raw || typeof raw !== "object") fail();
	if (!policyStore || typeof policyStore !== "object") fail();
	const resourceType: unknown = raw.resourceType;
	const table: unknown = raw.table;
	const tenantColumn: unknown = raw.tenantColumn;
	const idColumn: unknown = raw.idColumn;
	const versionColumn: unknown = raw.versionColumn;
	const incarnationColumn: unknown = raw.incarnationColumn;
	const rawFields: unknown = raw.fields;
	const policyPrefix: unknown = policyStore.tablePrefix;
	if (!validOpaqueId(resourceType)) fail();
	for (const part of [table, tenantColumn, idColumn, versionColumn, incarnationColumn])
		if (typeof part !== "string" || !IDENTIFIER.test(part)) fail();
	if (typeof table === "string" && table.toLowerCase().startsWith("sqlite_")) fail();
	if (typeof policyPrefix !== "string" || policyPrefix.length === 0) fail();
	if (rawFields !== undefined && !Array.isArray(rawFields)) fail();
	const reserved = [tenantColumn, idColumn, versionColumn, incarnationColumn] as string[];
	// SQLite folds identifier case: duplicates are compared case-insensitively.
	const columns = new Set<string>(reserved.map((column) => column.toLowerCase()));
	if (columns.size !== reserved.length) fail();
	const fields: CapturedField[] = [];
	const names = new Set<string>();
	for (const item of (rawFields as readonly unknown[] | undefined) ?? []) {
		if (!item || typeof item !== "object") fail();
		const { field, column, codec, nullable } = item as Record<string, unknown>;
		if (
			typeof field !== "string" ||
			!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field) ||
			names.has(field) ||
			typeof column !== "string" ||
			!IDENTIFIER.test(column) ||
			columns.has(column.toLowerCase()) ||
			typeof codec !== "string" ||
			!CODECS.has(codec) ||
			(nullable !== undefined && typeof nullable !== "boolean")
		)
			fail();
		names.add(field as string);
		columns.add((column as string).toLowerCase());
		fields.push(
			Object.freeze({
				field: field as string,
				column: column as string,
				codec: codec as CapturedField["codec"],
				nullable: nullable === true,
			}),
		);
	}
	if (controlPrefix !== undefined && typeof controlPrefix !== "string") fail();
	const tables = hierarchyControlTables(controlPrefix as string | undefined);
	const preimage = [
		"sqlite",
		[canonicalPairId("main", policyPrefix as string), tables.profileId],
		resourceType,
		["main", table],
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
	const handle: SqliteBootstrapIntegrity = Object.freeze({
		resourceType: resourceType as string,
		descriptorDigest,
		profileId: tables.profileId,
		policyStoreId: canonicalPairId("main", policyPrefix as string),
	});
	states.set(handle, {
		handle,
		tables,
		table: table as string,
		relation: quoteIdentifier(["main", table as string]),
		tenantColumn: tenantColumn as string,
		idColumn: idColumn as string,
		versionColumn: versionColumn as string,
		incarnationColumn: incarnationColumn as string,
		fields: Object.freeze(fields),
		// Each column is aliased to the descriptor's own spelling: SQLite keys a result row by the
		// column's DECLARED name, while identifiers (and the metadata proof) are case-insensitive.
		columnsSql: [...reserved, ...fields.map((field) => field.column)]
			.map((column) => `${quoteIdentifier(column)} AS ${quoteIdentifier(column)}`)
			.join(", "),
		bound: new Set(),
		proofs: new WeakMap(),
		policyPrefix: policyPrefix as string,
	});
	return handle;
}

function stateOf(provider: unknown): ProviderState {
	const state =
		provider !== null && typeof provider === "object" ? states.get(provider) : undefined;
	if (!state) throw new TypeError("A first-party SQLite bootstrap integrity provider is required");
	return state;
}

export function isSqliteBootstrapIntegrity(value: unknown): value is SqliteBootstrapIntegrity {
	return value !== null && typeof value === "object" && states.has(value);
}

/** The bare table name of a `main`-qualified or bare quoted identifier, lowercased. */
function bareName(relation: string): string {
	const parts = relation.match(/"((?:[^"]|"")*)"/g);
	const last = parts?.at(-1);
	return (last ? last.slice(1, -1).replaceAll('""', '"') : relation).toLowerCase();
}

/** The checks of `bindSqliteBootstrapRelations`, without binding anything (preflight). */
export function checkSqliteBootstrapRelations(
	provider: SqliteBootstrapIntegrity,
	profileId: string,
	relations: readonly string[],
): void {
	const state = stateOf(provider);
	if (state.handle.profileId !== profileId)
		throw new TypeError("Bootstrap provider belongs to another hierarchy control profile");
	for (const relation of relations)
		if (bareName(relation) === state.table.toLowerCase())
			throw new TypeError("Bootstrap row must use a distinct, non-Sharing table");
}

/** Static binding of an adapter's relations (the in-transaction proof uses the full registry). */
export function bindSqliteBootstrapRelations(
	provider: SqliteBootstrapIntegrity,
	profileId: string,
	relations: readonly string[],
): void {
	const state = stateOf(provider);
	if (state.handle.profileId !== profileId)
		throw new TypeError("Bootstrap provider belongs to another hierarchy control profile");
	for (const relation of relations) {
		const name = bareName(relation);
		if (name === state.table.toLowerCase())
			throw new TypeError("Bootstrap row must use a distinct, non-Sharing table");
		state.bound.add(name);
	}
}

/** The transaction-time catalog proof (memoized per transaction object). */
export function proveSqliteBootstrapRelation(
	provider: SqliteBootstrapIntegrity,
	tx: ParameterizedSqliteExecutor,
): Promise<void> {
	const state = stateOf(provider);
	let proof = state.proofs.get(tx);
	if (!proof) {
		proof = (async () => {
			const mismatch = () => {
				throw new HierarchyUnavailableError("profile_mismatch");
			};
			const name = state.table;
			const own = await tx.query<SqlRow>(
				"SELECT type, sql FROM main.sqlite_master WHERE lower(name) = lower(?)",
				[name],
			);
			const row = own.rows[0];
			if (
				own.rows.length !== 1 ||
				row?.type !== "table" ||
				typeof row.sql !== "string" ||
				/^\s*CREATE\s+VIRTUAL\b/i.test(row.sql)
			)
				mismatch();
			const shadow = await tx.query<SqlRow>(
				"SELECT 1 AS found FROM temp.sqlite_master WHERE lower(name) = lower(?)",
				[name],
			);
			if (shadow.rows.length !== 0) mismatch();
			// Every descriptor column (tenant, id, version, incarnation and each declared field) must
			// exist on the `main` table, case-insensitively, by catalog metadata. A SELECT cannot
			// prove it: SQLite's double-quoted-string compatibility reads a missing quoted column as
			// a string literal (a profile/descriptor mismatch, never tenant corruption).
			const columns = await tx.query<SqlRow>(
				"SELECT lower(name) AS name FROM pragma_table_info(?, 'main')",
				[name],
			);
			const descriptorColumns = new Set(columns.rows.map((column) => String(column.name)));
			for (const column of [
				state.tenantColumn,
				state.idColumn,
				state.versionColumn,
				state.incarnationColumn,
				...state.fields.map((field) => field.column),
			])
				if (!descriptorColumns.has(column.toLowerCase())) mismatch();
			const tables = state.tables;
			const forbidden = new Set<string>(state.bound);
			for (const control of [
				tables.barrier,
				tables.admission,
				tables.hierarchyTenant,
				tables.link,
				tables.inventory,
				tables.authoritySemantics,
				tables.principalGeneration,
				tables.descriptorProfile,
				tables.policyIssuer,
				tables.admissionBootstrap,
				tables.controlReceipt,
				tables.verifierProgress,
				tables.groupGraph,
				tables.groupNode,
				tables.groupEdge,
				tables.groupRepair,
				DESCRIPTOR_HIERARCHY_BINDING,
				"rolebook_sharing_descriptor_binding",
				// The bound policy store's complete family (header, catalog, pointer/version/roles/audit).
				...Object.values(policyFamilyNames(state.policyPrefix)),
			])
				forbidden.add(control.toLowerCase());
			const registry = await tx.query<SqlRow>(
				`SELECT sharing_table_prefix FROM ${quoteIdentifier(["main", tables.descriptorProfile])} WHERE profile_id = ?`,
				[tables.profileId],
			);
			if (registry.rows.length === 0) mismatch();
			for (const entry of registry.rows) {
				const prefix = entry.sharing_table_prefix;
				if (typeof prefix !== "string" || prefix.length === 0) mismatch();
				const lower = `${(prefix as string).toLowerCase()}_rolebook_`;
				const family = await tx.query<SqlRow>(
					"SELECT lower(name) AS name FROM main.sqlite_master WHERE type = 'table' AND substr(lower(name), 1, length(?)) = ?",
					[lower, lower],
				);
				for (const member of family.rows) forbidden.add(String(member.name));
				// The family's complete expected Sharing relation set must exist (no partial family).
				const present = new Set(family.rows.map((member) => String(member.name)));
				for (const suffix of [
					"owner",
					"member",
					"invitation",
					"idempotency",
					"audit",
					"lifecycle",
					"revision_floor",
				])
					if (!present.has(`${lower}${suffix}`)) mismatch();
				const references = await tx.query<SqlRow>(
					"SELECT DISTINCT lower(\"table\") AS name FROM pragma_foreign_key_list(?, 'main')",
					[`${prefix}_rolebook_owner`],
				);
				// Every registered family must expose its resource relation through the owner FK.
				if (references.rows.length === 0) mismatch();
				for (const reference of references.rows) forbidden.add(String(reference.name));
			}
			if (forbidden.has(name.toLowerCase())) mismatch();
		})();
		state.proofs.set(tx, proof);
	}
	return proof;
}

async function readRow(
	state: ProviderState,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	authority: HierarchyBootstrapAuthority,
): Promise<HierarchyBootstrapRow | undefined> {
	if (authority.type !== state.handle.resourceType)
		throw new HierarchyUnavailableError("profile_mismatch");
	await proveSqliteBootstrapRelation(state.handle, tx);
	const id = authority.id;
	// Every selected column was proved present by `proveSqliteBootstrapRelation` above.
	const result = await tx.query<SqlRow>(
		`SELECT ${state.columnsSql} FROM ${state.relation} WHERE ${quoteIdentifier(state.tenantColumn)} = ? AND ${quoteIdentifier(state.idColumn)} = ?`,
		[tenantId, id],
	);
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
	// The bootstrap decision relies on this row's text: decoded text must be the stored bytes.
	if (
		!(await exactRowText(
			tx,
			state.relation,
			[
				state.tenantColumn,
				state.idColumn,
				state.versionColumn,
				state.incarnationColumn,
				...state.fields.map((field) => field.column),
			],
			`${quoteIdentifier(state.tenantColumn)} = ? AND ${quoteIdentifier(state.idColumn)} = ?`,
			[tenantId, id],
			row,
		))
	)
		return undefined;
	const attributes: Record<string, string | number | boolean | null> = {};
	for (const field of state.fields) {
		const raw = row[field.column];
		const value = typeof raw === "bigint" && Number.isSafeInteger(Number(raw)) ? Number(raw) : raw;
		if (value === null) {
			if (!field.nullable) return undefined;
			attributes[field.field] = null;
		} else if (field.codec === "text" && typeof value === "string") attributes[field.field] = value;
		else if (field.codec === "boolean" && (value === 0 || value === 1))
			attributes[field.field] = value === 1;
		else if (field.codec === "safe-integer" && Number.isSafeInteger(value))
			attributes[field.field] = value as number;
		else return undefined;
	}
	return Object.freeze({
		resource: trustedResource({ type: state.handle.resourceType, id }, [], attributes),
		version: String(row[state.versionColumn]),
		incarnation: String(row[state.incarnationColumn]),
	});
}

/**
 * Writers/commands: the bootstrap row inside the BEGIN IMMEDIATE writer transaction (SQLite has no
 * row locks; the database write lock is the R exclusion).
 */
export function lockSqliteBootstrapRow(
	provider: SqliteBootstrapIntegrity,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	authority: HierarchyBootstrapAuthority,
): Promise<HierarchyBootstrapRow | undefined> {
	return readRow(stateOf(provider), tx, tenantId, authority);
}

/**
 * C1 control enrollment (approved Q5 singleton proof; PostgreSQL twin): the tenant's
 * ONE bootstrap row of the captured relation (`idColumn` names it); BEGIN IMMEDIATE holds the write
 * lock. None, several or a malformed row ⇒ `undefined`. Never a caller-supplied id.
 */
export async function lockSqliteTenantBootstrapRow(
	provider: SqliteBootstrapIntegrity,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<HierarchyBootstrapRow | undefined> {
	const state = stateOf(provider);
	await proveSqliteBootstrapRelation(state.handle, tx);
	const ids = (
		await tx.query<SqlRow>(
			`SELECT ${quoteIdentifier(state.idColumn)} AS id FROM ${state.relation} WHERE ${quoteIdentifier(state.tenantColumn)} = ? ORDER BY 1 LIMIT 2`,
			[tenantId],
		)
	).rows;
	const id = ids.length === 1 ? ids[0]?.id : undefined;
	if (!validOpaqueId(id)) return undefined;
	return readRow(state, tx, tenantId, { type: state.handle.resourceType, id, incarnation: "" });
}

/** Reads: the no-lock view on the read's own transaction (its snapshot). */
export function sqliteBootstrapSnapshot(
	provider: SqliteBootstrapIntegrity,
	tx: ParameterizedSqliteExecutor,
): HierarchyBootstrapIntegrity {
	const state = stateOf(provider);
	return Object.freeze({
		resourceType: state.handle.resourceType,
		descriptorDigest: state.handle.descriptorDigest,
		readInSnapshot: (tenantId: string, authority: HierarchyBootstrapAuthority) =>
			readRow(state, tx, tenantId, authority),
	});
}
