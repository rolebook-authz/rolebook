import { rolebookOwned, unplannedIncomingSqlite } from "./membership-catalog-inventory.js";
import { fold, integer, pragmaArgument } from "./membership-inspection-sqlite-metadata.js";
import {
	digest,
	one,
	requireFact,
	sealedRelations,
	type SealedRelation,
	type Session,
} from "./membership-reconciliation-layout.js";
import { declaredColumns } from "./membership-structure-sqlite-ddl.js";

/** A PRAGMA value as canonical text: SQL NULL, integers and text stay distinct. */
function value(field: unknown): string | null {
	if (field === null) return null;
	if (typeof field === "bigint" || typeof field === "number") {
		requireFact(integer(field) !== undefined);
		return `#${String(field)}`;
	}
	requireFact(typeof field === "string");
	return `'${field}`;
}

/**
 * The canonical projection of one application relation, sealed through its mapped columns only:
 * its `table_list` flags, the mapped columns' `table_xinfo` rows and their exact declarations
 * (type, COLLATE, DEFAULT, constraint and REFERENCES clauses, read from the stored DDL without
 * running it) with every table CHECK and table constraint naming them, every index touching a
 * mapped column (or partial, or over an expression) with its parts and stored SQL, its outgoing
 * foreign keys from mapped columns, and every trigger on it. An unmapped column, an index over
 * unmapped columns only and a child table referencing it change nothing.
 */
async function applicationProjection(
	{ q, textColumns }: Session,
	relation: SealedRelation & { readonly columns: readonly string[] },
): Promise<string[]> {
	const pragma = (name: string, argument: string) =>
		q(`PRAGMA main.${name}(${pragmaArgument(argument)})`, []);
	const mapped = new Set(relation.columns.map(fold));
	const fields: string[] = [];
	const listed = one(await pragma("table_list", relation.name));
	requireFact(listed.schema === "main" && fold(String(listed.name)) === fold(relation.name));
	fields.push(
		JSON.stringify(["table", value(listed.type), value(listed.wr), value(listed.strict)]),
	);
	const columns = (await pragma("table_xinfo", relation.name)).filter((row) =>
		mapped.has(fold(String(row.name))),
	);
	requireFact(columns.length === mapped.size);
	for (const row of columns)
		fields.push(
			JSON.stringify([
				"column",
				value(row.cid),
				value(row.name),
				value(row.type),
				value(row.notnull),
				value(row.dflt_value),
				value(row.pk),
				value(row.hidden),
			]),
		);
	const table = textColumns(["name"], ["sql"]);
	const declaration = one(
		await table.query(
			`SELECT ${table.sql} FROM main.sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE LIMIT 2`,
			[relation.name],
		),
	);
	const declared = declaredColumns(declaration.sql, mapped);
	requireFact(declared);
	fields.push(...declared);
	const indexes: string[] = [];
	for (const index of await pragma("index_list", relation.name)) {
		const name = String(index.name);
		const keys = await pragma("index_xinfo", name);
		const touches =
			integer(index.partial) !== 0 ||
			keys.some(
				(part) =>
					integer(part.cid) === -2 || (part.name !== null && mapped.has(fold(String(part.name)))),
			);
		if (!touches) continue;
		const stored = textColumns(["name"], ["sql"]);
		const sql = await stored.query(
			`SELECT ${stored.sql} FROM main.sqlite_schema WHERE type='index' AND name=? LIMIT 2`,
			[name],
		);
		requireFact(sql.length <= 1);
		indexes.push(
			JSON.stringify([
				"index",
				value(name),
				value(index.unique),
				value(index.origin),
				value(index.partial),
				sql[0]?.sql ?? null,
				...keys.map((part) => [
					value(part.seqno),
					value(part.cid),
					value(part.name),
					value(part.desc),
					value(part.coll),
					value(part.key),
				]),
			]),
		);
	}
	const references = new Map<string, unknown[][]>();
	for (const key of await pragma("foreign_key_list", relation.name)) {
		const id = String(key.id);
		references.set(id, [
			...(references.get(id) ?? []),
			[key.seq, key.table, key.from, key.to, key.on_update, key.on_delete, key.match].map(value),
		]);
	}
	for (const parts of references.values())
		if (parts.some((part) => typeof part[2] === "string" && mapped.has(fold(part[2].slice(1)))))
			indexes.push(JSON.stringify(["references", ...parts]));
	const triggers = textColumns(["type", "name", "tbl_name"], ["sql"]);
	for (const row of await triggers.query(
		`SELECT ${triggers.sql} FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE ORDER BY name COLLATE BINARY LIMIT 8193`,
		[relation.name],
	))
		indexes.push(JSON.stringify([row.type, row.name, row.tbl_name, row.sql]));
	requireFact(indexes.length <= 8192);
	return [...fields, ...indexes.sort()];
}

export async function sqliteLayout(s: Session, inspection = false) {
	const { q, c, textColumns } = s;
	const files = await q("PRAGMA database_list", []);
	const main = files.find((row) => row.name === "main");
	requireFact(main?.file && files.every((row) => row.name === "main" || row.name === "temp"));
	for (const [setting, expected] of [
		["journal_mode", "wal"],
		["encoding", "UTF-8"],
		["synchronous", "2"],
		["foreign_keys", "1"],
		...(inspection ? [] : [["query_only", "0"] as const]),
		["read_uncommitted", "0"],
		["ignore_check_constraints", "0"],
		["defer_foreign_keys", "0"],
		["writable_schema", "0"],
		["busy_timeout", "0"],
	] as const) {
		requireFact(
			String(
				one(await q(`PRAGMA ${setting}`, []))[setting === "busy_timeout" ? "timeout" : setting],
			) === expected,
		);
	}
	requireFact(!(await q("SELECT 1 FROM temp.sqlite_schema LIMIT 1", [])).length);
	const ownedTables = c.catalog.relations.filter((r) => rolebookOwned(r.role)).map((r) => r.name);
	requireFact(!(await unplannedIncomingSqlite(q, ownedTables)));
	const sealed = sealedRelations(c);
	// Rolebook-owned relations: their exact stored schema rows.
	const scope = [
		"rblm_deployment_anchor",
		...sealed.filter((r) => r.columns === null).map((r) => r.name),
	];
	const fields = textColumns(["type", "name", "tbl_name"], ["sql"]);
	const rows = await fields.query(
		`SELECT ${fields.sql} FROM main.sqlite_schema
 WHERE tbl_name COLLATE NOCASE IN (${scope.map(() => "?").join(",")})
 OR lower(name) GLOB 'rblm_rec_*' OR lower(tbl_name) GLOB 'rblm_rec_*'
 ORDER BY name COLLATE BINARY,type LIMIT 8193`,
		scope,
	);
	requireFact(rows.length <= 8192);
	const owned = rows.map((r) => JSON.stringify([r.type, r.name, r.tbl_name, r.sql]));
	// Application relations: a canonical projection through their mapped columns.
	const application: string[] = [];
	for (const relation of sealed)
		if (relation.columns !== null)
			application.push(
				JSON.stringify([
					relation.name,
					...(await applicationProjection(
						s,
						relation as SealedRelation & { readonly columns: readonly string[] },
					)),
				]),
			);
	return digest("sqlite", [...owned, ...application]);
}
