import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the SQLite 3.54.0 checks of the 1B.2d.2 structure inspection.
 * Pure: they hold no connection or transaction and consume only the statement function the owner
 * of one `BEGIN IMMEDIATE`, rollback-only transaction supplies.
 *
 * First, once, the database text encoding (`hex(CAST('A' AS BLOB))`, the convention of
 * `membership-evidence.ts`), so stored DDL is measured in the bytes SQLite stores. Then every
 * planned relation, in the total order, gets read-only metadata checks: native `PRAGMA main.*`
 * with a quoted literal argument (never a `pragma_*` table-valued function), bounded reads of
 * `main.sqlite_schema` and `temp.sqlite_schema` with bound names, and, for Rolebook-owned tables,
 * the live `table_xinfo` columns cross-checked against the columns derived from the audited
 * template when the plan was built, and the bounded DDL comparator for the facts no PRAGMA
 * reports (CHECKs, REFERENCES clauses, declared collations, exact trigger bodies). The first
 * refusal in that order wins.
 *
 * Stored DDL crosses the statement boundary only within the 65,536-byte budget: every read of a
 * `sql` column projects `CASE WHEN typeof(sql) = 'text' AND octet_length(sql) <= 65536 THEN sql
 * END`, so an oversized declaration is still a row (an owned table's is `relation_incompatible`,
 * an expected trigger's `trigger_mismatch`, a TEMP trigger's counts as reaching `main`) and never
 * vanishes into `relation_missing`, while an unrelated permanent trigger on a resource stays
 * allowed whatever its size. The tokenizer enforces the same budget in the same encoding.
 *
 * Collation names compare with ASCII case folded, as SQLite resolves them: `binary`, `BiNaRy` and
 * `BINARY` are the one built-in BINARY collation.
 *
 * Only when every relation passes does one outer `SAVEPOINT rb_structure_collation_probe` let
 * SQLite's own schema compiler resolve each participating TEXT column's declared collation: one
 * `CREATE INDEX main."<probe>" ON <table> (<columns>) WHERE 0` per relation, read back with
 * `PRAGMA main.index_xinfo`, then always `ROLLBACK TO` and `RELEASE`. A non-BINARY declaration is
 * `collation_mismatch`. On owned tables the DDL comparator already refuses one in order; on a
 * resource the probe is the authority, so a resource's declared collation is attributed after
 * every metadata check of every relation.
 */
import { render, type Row, SQLITE_ENCODING, statementColumns } from "./membership-evidence.js";
import {
	fold,
	type InspectionQuery,
	integer,
	keyParts,
	mainPragma,
	temporaryTriggerTargetsMain,
} from "./membership-inspection-sqlite-metadata.js";
import type {
	ComposedStructureInspection,
	StructureRefusal,
	StructureSpec,
	VerifiedRelation,
} from "./membership-structure-specs.js";
import {
	DDL_LIMITS,
	type DdlDifference,
	type SqliteTextEncoding,
	tableDdlDifference,
	triggerDdlMatches,
} from "./membership-structure-sqlite-ddl.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

const text = (value: unknown): string => (typeof value === "string" ? value : fail());
const count = (value: unknown): number => integer(value) ?? fail();

/** The probe savepoint's name; it never leaves this transaction. */
const PROBE_SAVEPOINT = "rb_structure_collation_probe";
/** `rb_struct_probe_` + 28 lowercase hex digits + `_`: 45 ASCII characters. */
const PROBE_PREFIX_LENGTH = 45;

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The stored `sql` of a schema row, or `NULL` when it is not text within the byte budget. */
const BOUNDED_SQL = `CASE WHEN typeof(sql) = 'text' AND octet_length(sql) <= ${DDL_LIMITS.bytes} THEN sql END AS sql`;

/** The encoding probe's answers (`membership-evidence.ts`), by database text encoding. */
const ENCODINGS: ReadonlyMap<unknown, SqliteTextEncoding> = new Map([
	["41", "utf8"],
	["4100", "utf16le"],
	["0041", "utf16be"],
]);

/** The database text encoding, read once per inspection; anything else throws. */
async function readEncoding(query: InspectionQuery): Promise<SqliteTextEncoding> {
	const rows = await query(`SELECT ${render(statementColumns("sqlite", false))}`, []);
	if (rows.length !== 1) fail();
	return ENCODINGS.get((rows[0] as Row)[SQLITE_ENCODING]) ?? fail();
}

/** SQLite's built-in BINARY collation, whatever the ASCII case of its stored name. */
const binary = (collation: unknown) => fold(text(collation)) === "binary";

/** One relation's `table_xinfo`, by folded name. */
interface SqliteColumn {
	readonly name: string;
	readonly type: string;
	readonly notNull: boolean;
	readonly defaultValue: string | null;
	readonly pk: number;
	readonly hidden: number;
}

function readColumns(rows: readonly Row[]): Map<string, SqliteColumn> | undefined {
	const columns = new Map<string, SqliteColumn>();
	for (const row of rows) {
		const name = text(row.name);
		const key = fold(name);
		if (columns.has(key)) return undefined;
		const notNull = count(row.notnull);
		if (notNull !== 0 && notNull !== 1) fail();
		const pk = count(row.pk);
		if (pk < 0) fail();
		const dflt = row.dflt_value;
		columns.set(key, {
			name,
			type: typeof row.type === "string" ? row.type.toUpperCase() : fail(),
			notNull: notNull === 1,
			defaultValue: dflt === null ? null : text(dflt),
			pk,
			hidden: count(row.hidden),
		});
	}
	return columns;
}

/** One `index_list` entry. */
interface SqliteIndex {
	readonly name: string;
	readonly unique: boolean;
	readonly origin: string;
	readonly partial: boolean;
}

function readIndexes(rows: readonly Row[]): SqliteIndex[] {
	return rows.map((row) => {
		const unique = count(row.unique);
		const partial = count(row.partial);
		if ((unique !== 0 && unique !== 1) || (partial !== 0 && partial !== 1)) fail();
		return {
			name: text(row.name),
			unique: unique === 1,
			origin: text(row.origin),
			partial: partial === 1,
		};
	});
}

/** One key part: its column (folded), or `null` for an expression; its order; BINARY or not. */
interface KeyPart {
	readonly column: string | null;
	readonly descending: boolean;
	readonly binary: boolean;
}

async function readKey(query: InspectionQuery, index: string): Promise<KeyPart[]> {
	return (await keyParts(query, index)).map((part) => {
		const cid = count(part.cid);
		const desc = count(part.desc);
		if (desc !== 0 && desc !== 1) fail();
		return {
			column: cid >= 0 ? fold(text(part.name)) : null,
			descending: desc === 1,
			binary: binary(part.coll),
		};
	});
}

/** Exactly these columns, in order, each BINARY with the expected direction. */
const sameKey = (
	parts: readonly KeyPart[],
	expected: readonly (readonly [string, boolean])[],
): boolean =>
	parts.length === expected.length &&
	parts.every(
		(part, at) =>
			part.column === fold((expected[at] as readonly [string, boolean])[0]) &&
			part.descending === (expected[at] as readonly [string, boolean])[1] &&
			part.binary,
	);

/** One `foreign_key_list` group, its rows ordered by `seq`. */
interface SqliteForeignKey {
	readonly table: string;
	readonly from: readonly string[];
	readonly to: readonly (string | null)[];
	readonly onUpdate: string;
	readonly onDelete: string;
	readonly match: string;
}

function readForeignKeys(rows: readonly Row[]): SqliteForeignKey[] {
	const groups = new Map<number, Row[]>();
	for (const row of rows) {
		const id = count(row.id);
		const group = groups.get(id) ?? [];
		group.push(row);
		groups.set(id, group);
	}
	return [...groups.values()].map((group) => {
		const ordered = group
			.map((row) => ({ row, seq: count(row.seq) }))
			.sort((left, right) => left.seq - right.seq);
		if (ordered.some((entry, at) => entry.seq !== at)) fail();
		const first = (ordered[0] as { row: Row }).row;
		const same = (key: string) => ordered.every((entry) => entry.row[key] === first[key]);
		if (!same("table") || !same("on_update") || !same("on_delete") || !same("match")) fail();
		return {
			table: fold(text(first.table)),
			from: ordered.map((entry) => fold(text(entry.row.from))),
			to: ordered.map((entry) => (entry.row.to === null ? null : fold(text(entry.row.to)))),
			onUpdate: text(first.on_update),
			onDelete: text(first.on_delete),
			match: text(first.match),
		};
	});
}

/** The adapters' accepted resource revision default: constant zero, possibly quoted. */
const ZERO_REVISION = /^\(?'?0'?\)?$/;

/** What the probe needs of a relation that passed its metadata checks. */
interface Probed {
	readonly spec: StructureSpec;
	readonly textColumns: readonly string[];
}

/**
 * Every planned relation's structure, in the total order, inside the caller's `BEGIN IMMEDIATE`
 * transaction. Returns the verified relations, or the first refusal.
 */
export async function verifySqliteStructure(
	query: InspectionQuery,
	specs: readonly StructureSpec[],
): Promise<ComposedStructureInspection> {
	const encoding = await readEncoding(query);
	const probed: Probed[] = [];
	for (const spec of specs) {
		const outcome = await checkRelation(query, spec, specs, encoding);
		if (typeof outcome === "string") return refusal(spec, outcome);
		probed.push(outcome);
	}
	const collation = await probeCollations(query, probed);
	if (collation !== undefined) return refusal(collation, "collation_mismatch");
	const verified: VerifiedRelation[] = specs.map((spec) =>
		Object.freeze({
			relation: spec.relation,
			familyIndex: spec.familyIndex,
			schema: spec.schema,
			name: spec.name,
			sql: spec.sql,
			oid: null,
		}),
	);
	return Object.freeze({ structureMatches: true, verified: Object.freeze(verified) });
}

function refusal(spec: StructureSpec, reason: StructureRefusal): ComposedStructureInspection {
	return Object.freeze({
		structureMatches: false,
		relation: spec.relation,
		familyIndex: spec.familyIndex,
		reason,
	});
}

/** The metadata checks of one relation: its refusal, or what the probe needs of it. */
async function checkRelation(
	query: InspectionQuery,
	spec: StructureSpec,
	specs: readonly StructureSpec[],
	encoding: SqliteTextEncoding,
): Promise<StructureRefusal | Probed> {
	const name = spec.name;
	// Resolution: an ordinary `main` table, unshadowed by a TEMP table or view.
	const listed = (await mainPragma(query, "table_list", name)).filter(
		(row) => row.schema === "main" && typeof row.name === "string" && fold(row.name) === fold(name),
	);
	if (listed.length === 0) return "relation_missing";
	if (listed.length !== 1) fail();
	const table = listed[0] as Row;
	if (text(table.type) !== "table") return "relation_incompatible";
	const strict = count(table.strict);
	const withoutRowid = count(table.wr);
	if (spec.owned !== null && (strict !== 1 || withoutRowid !== 0)) return "relation_incompatible";
	const shadow = await query(
		"SELECT 1 FROM temp.sqlite_schema WHERE (type = 'table' OR type = 'view') AND name = ?1 COLLATE NOCASE LIMIT 1",
		[name],
	);
	if (shadow.length > 0) return "resolution_mismatch";

	const columns = readColumns(await mainPragma(query, "table_xinfo", name));
	if (columns === undefined) fail();
	const reason =
		spec.resource !== null
			? await checkResource(query, spec, columns)
			: await checkOwned(query, spec, specs, columns, encoding);
	if (reason !== undefined) return reason;

	// Triggers: the exact permanent set (owned) or the two family triggers (resource).
	const permanent = await query(
		`SELECT name, ${BOUNDED_SQL} FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE`,
		[name],
	);
	const expected = spec.resource?.triggers ?? spec.owned?.sqlite?.triggers ?? fail();
	const byName = new Map<string, unknown>();
	for (const row of permanent) {
		const key = fold(text(row.name));
		if (byName.has(key)) fail();
		byName.set(key, row.sql);
	}
	if (spec.owned !== null && byName.size !== expected.length) return "trigger_mismatch";
	for (const trigger of expected) {
		const sql = byName.get(fold(trigger.name));
		if (sql === undefined || !triggerDdlMatches(sql, trigger.sql, encoding))
			return "trigger_mismatch";
	}
	if (await temporaryTriggerTargetsMain(query, name, DDL_LIMITS.bytes)) return "trigger_mismatch";

	// The probe's TEXT columns: the resource's two key columns, or every TEXT column the owned
	// template declares (verified present above), never whatever `table_xinfo` happened to list.
	const textColumns = (
		spec.resource !== null
			? [spec.resource.tenantColumn, spec.resource.idColumn]
			: (spec.owned?.sqlite?.columns ?? fail())
					.filter((column) => column.type === "TEXT")
					.map((column) => column.name)
	).map((column) => (columns.get(fold(column)) ?? fail()).name);
	return { spec, textColumns };
}

/** Columns through CHECKs of a Rolebook-owned table, by PRAGMA and the DDL template. */
async function checkOwned(
	query: InspectionQuery,
	spec: StructureSpec,
	specs: readonly StructureSpec[],
	columns: ReadonlyMap<string, SqliteColumn>,
	encoding: SqliteTextEncoding,
): Promise<StructureRefusal | undefined> {
	const owned = spec.owned;
	const template = owned?.sqlite;
	if (owned == null || template == null) return fail();
	if ([...columns.values()].some((column) => column.hidden !== 0)) return "column_mismatch";
	const stored = await query(
		`SELECT ${BOUNDED_SQL} FROM main.sqlite_schema WHERE type = 'table' AND name = ?1 COLLATE NOCASE`,
		[spec.name],
	);
	if (stored.length !== 1) fail();
	const difference = tableDdlDifference((stored[0] as Row).sql, template.ddl, encoding);
	const at = (kind: DdlDifference) => difference === kind;
	if (at("relation")) return "relation_incompatible";
	if (at("column")) return "column_mismatch";
	// The live `table_xinfo` must report exactly the template's columns: never trusted alone, and
	// never contradicting the stored DDL the comparator read.
	const expected = template.columns;
	const live = (name: string) => columns.get(name) as SqliteColumn;
	if (
		columns.size !== expected.length ||
		expected.some((column) => {
			const actual = columns.get(column.name);
			return (
				actual === undefined ||
				fold(actual.name) !== column.name ||
				actual.type !== column.type ||
				actual.notNull !== column.notNull ||
				actual.hidden !== 0
			);
		})
	)
		return "column_mismatch";
	if (at("collation")) return "collation_mismatch";
	if (
		at("default") ||
		expected.some((column) => live(column.name).defaultValue !== column.defaultValue)
	)
		return "default_mismatch";

	// Primary key: the template's 1-based positions in `table_xinfo`, and exactly one `pk` index
	// on the declared key, ascending, BINARY.
	const indexes = readIndexes(await mainPragma(query, "index_list", spec.name));
	const primary = indexes.filter((index) => index.origin === "pk");
	const pk = primary[0];
	if (
		at("primary_key") ||
		expected.some((column) => live(column.name).pk !== column.pk) ||
		primary.length !== 1 ||
		pk === undefined ||
		!pk.unique ||
		pk.partial ||
		!sameKey(
			await readKey(query, pk.name),
			owned.primaryKey.map((column) => [column, false] as const),
		)
	)
		return "primary_key_mismatch";

	// Indexes: each named lookup exact; any other only a plain non-unique BINARY column index.
	const lookups = new Set<string>();
	for (const lookup of owned.lookups) {
		const index = indexes.find((candidate) => fold(candidate.name) === fold(lookup.name));
		if (
			index === undefined ||
			index.origin !== "c" ||
			index.unique ||
			index.partial ||
			!sameKey(await readKey(query, index.name), lookup.columns)
		)
			return "index_mismatch";
		lookups.add(index.name);
	}
	if (at("index")) return "index_mismatch";
	for (const index of indexes) {
		if (index === pk || lookups.has(index.name)) continue;
		if (index.origin !== "c" || index.unique || index.partial) return "index_mismatch";
		const parts = await readKey(query, index.name);
		if (parts.some((part) => part.column === null || !part.binary)) return "index_mismatch";
	}

	// Foreign keys: exactly the declared edges.
	const foreign = readForeignKeys(await mainPragma(query, "foreign_key_list", spec.name));
	if (at("foreign_key") || foreign.length !== owned.foreignKeys.length)
		return "foreign_key_mismatch";
	const unmatched = [...foreign];
	for (const key of owned.foreignKeys) {
		const target = fold((specs[key.target] as StructureSpec).name);
		const action = key.cascade ? "CASCADE" : "RESTRICT";
		const index = unmatched.findIndex(
			(candidate) =>
				candidate.table === target &&
				candidate.from.length === key.columns.length &&
				candidate.from.every(
					(column, position) => column === fold(key.columns[position] as string),
				) &&
				candidate.to.every(
					(column, position) => column === fold(key.targetColumns[position] as string),
				) &&
				candidate.onUpdate === action &&
				candidate.onDelete === action &&
				candidate.match === "NONE",
		);
		if (index < 0) return "foreign_key_mismatch";
		unmatched.splice(index, 1);
	}

	return at("check") ? "check_mismatch" : undefined;
}

/** The mapped columns and tenant-resource key of an application resource. */
async function checkResource(
	query: InspectionQuery,
	spec: StructureSpec,
	columns: ReadonlyMap<string, SqliteColumn>,
): Promise<StructureRefusal | undefined> {
	const resource = spec.resource;
	if (resource === null) return fail();
	const tenant = columns.get(fold(resource.tenantColumn));
	const id = columns.get(fold(resource.idColumn));
	const version = columns.get(fold(resource.versionColumn));
	const revision = columns.get(fold(resource.revisionColumn));
	if (
		tenant === undefined ||
		id === undefined ||
		version === undefined ||
		revision === undefined ||
		tenant.hidden !== 0 ||
		id.hidden !== 0 ||
		version.hidden !== 0 ||
		revision.hidden !== 0 ||
		tenant.type !== "TEXT" ||
		!tenant.notNull ||
		id.type !== "TEXT" ||
		!id.notNull ||
		revision.type !== "INTEGER" ||
		!revision.notNull
	)
		return "column_mismatch";
	if (revision.defaultValue === null || !ZERO_REVISION.test(revision.defaultValue))
		return "default_mismatch";

	// Any full unique, unconditional, ascending BINARY (tenant, id) index qualifies.
	const pair = [
		[resource.tenantColumn, false],
		[resource.idColumn, false],
	] as const;
	const qualifies = async (index: SqliteIndex) =>
		index.unique && !index.partial && sameKey(await readKey(query, index.name), pair);
	const indexes = readIndexes(await mainPragma(query, "index_list", spec.name));
	let keyed = false;
	for (const index of indexes)
		if (await qualifies(index)) {
			keyed = true;
			break;
		}
	if (!keyed) return "resource_key_mismatch";
	// The canonical key name, whatever holds it, must be such an index on this resource.
	const reserved = await query(
		"SELECT type, tbl_name FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE",
		[resource.reservedKey],
	);
	if (reserved.length > 1) fail();
	const holder = reserved[0];
	if (holder !== undefined) {
		const index = indexes.find((candidate) => fold(candidate.name) === fold(resource.reservedKey));
		if (
			text(holder.type) !== "index" ||
			fold(text(holder.tbl_name)) !== fold(spec.name) ||
			index === undefined ||
			!(await qualifies(index))
		)
			return "resource_key_mismatch";
	}
	return undefined;
}

/** 28 random lowercase hex digits. */
function probeToken(): string {
	const bytes = new Uint8Array(14);
	crypto.getRandomValues(bytes);
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The declared-collation probe: one savepoint around one `WHERE 0` index per relation over its
 * participating TEXT columns. Returns the first relation with a non-BINARY declaration, if any.
 * The savepoint is always rolled back to and released; a failure there never hides an earlier
 * one.
 */
async function probeCollations(
	query: InspectionQuery,
	probed: readonly Probed[],
): Promise<StructureSpec | undefined> {
	const prefix = `rb_struct_probe_${probeToken()}_`;
	if (prefix.length !== PROBE_PREFIX_LENGTH) fail();
	const taken = await query(
		`SELECT 1 FROM main.sqlite_schema WHERE substr(name, 1, ${PROBE_PREFIX_LENGTH}) = ?1 COLLATE NOCASE LIMIT 1`,
		[prefix],
	);
	if (taken.length > 0) fail();
	await query(`SAVEPOINT ${PROBE_SAVEPOINT}`, []);
	let failed = false;
	let failure: unknown;
	let found: StructureSpec | undefined;
	try {
		for (const { spec, textColumns } of probed) {
			if (textColumns.length === 0) continue;
			const probe = `${prefix}${spec.ordinal}`;
			await query(
				`CREATE INDEX main.${quoteName(probe)} ON ${quoteName(spec.name)} (${textColumns.map(quoteName).join(", ")}) WHERE 0`,
				[],
			);
			const parts = await keyParts(query, probe);
			if (parts.length !== textColumns.length) fail();
			if (parts.some((part) => !binary(part.coll))) {
				found = spec;
				break;
			}
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		await query(`ROLLBACK TO ${PROBE_SAVEPOINT}`, []);
		await query(`RELEASE ${PROBE_SAVEPOINT}`, []);
	} catch (error) {
		if (!failed) {
			failed = true;
			failure = error;
		}
	}
	if (failed) throw failure;
	return found;
}
