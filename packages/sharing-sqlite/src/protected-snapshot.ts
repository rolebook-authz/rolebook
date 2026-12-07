import { Buffer } from "node:buffer";
import { ProtectedWriteDeniedError } from "./protected-authority.js";
import { RESOURCE_VERSION_ALIAS, SHARING_REVISION_ALIAS } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "./sql.js";
import { resourceRow, type SqliteAdapterContext } from "./statements.js";
/** Preserve storage classes and exact integer/blob values; driver number rounding is never evidence. */
export async function exactTableFingerprint(
	tx: ParameterizedSqliteExecutor,
	quotedTable: string,
	tenantId: string,
	resourceId: string,
): Promise<string> {
	const columns = (
		await tx.query(`PRAGMA main.table_xinfo(${quotedTable.replace(/^(?:main|"main")\./, "")})`)
	).rows;
	if (!columns.length) throw new TypeError("Missing protected table");
	const expressions = columns.map((column) => {
		if (typeof column.name !== "string") throw new TypeError("Invalid protected column");
		const name = `"${column.name.replaceAll('"', '""')}"`;
		return `typeof(${name}), ${exactSqliteCellSql(name)}`;
	});
	const row = (
		await tx.query(
			`SELECT json_group_array(row_json) AS fingerprint FROM (SELECT json_array(${expressions.join(", ")}) AS row_json FROM ${quotedTable} WHERE tenant_id = ? AND resource_id = ? ORDER BY row_json)`,
			[tenantId, resourceId],
		)
	).rows[0];
	if (typeof row?.fingerprint !== "string") throw new TypeError("Invalid protected fingerprint");
	return row.fingerprint;
}

/** Text/blob bytes and integer digits are exact; 26 significant real digits preserve IEEE doubles. */
export function exactSqliteCellSql(column: string): string {
	return `CASE typeof(${column})
	WHEN 'text' THEN hex(CAST(${column} AS BLOB))
	WHEN 'blob' THEN hex(${column})
	WHEN 'integer' THEN CAST(${column} AS TEXT)
	WHEN 'real' THEN printf('%!.26g',${column})
	ELSE NULL
END`;
}

/** Refuse driver-decoded TEXT that differs from the exact SQL bytes, before authorization. */
export function requireExactSqliteText(
	columns: readonly string[],
	row: SqlRow,
	physical: readonly unknown[][],
	encoding: string,
): void {
	for (const [index, column] of columns.entries()) {
		const cell = physical[index];
		if (
			cell?.[0] === "text" &&
			(typeof row[column] !== "string" || decodeSqliteText(cell[1], encoding) !== row[column])
		)
			throw new ProtectedWriteDeniedError();
	}
}

/** Read hex-only SQL evidence before asking native drivers to decode stored text. */
export function requireValidSqliteTextEncoding(
	physical: readonly unknown[][],
	encoding: string,
): void {
	for (const cell of physical) {
		if (cell[0] !== "text") continue;
		if (typeof cell[1] !== "string" || !/^(?:[0-9A-F]{2})*$/.test(cell[1]))
			throw new ProtectedWriteDeniedError();
		try {
			decodeSqliteText(cell[1], encoding);
		} catch {
			throw new ProtectedWriteDeniedError();
		}
	}
}

export async function readSqliteTextEncoding(tx: ParameterizedSqliteExecutor): Promise<string> {
	const rows = (await tx.query("PRAGMA main.encoding")).rows;
	const encoding = rows[0]?.encoding;
	if (rows.length !== 1 || !["UTF-8", "UTF-16le", "UTF-16be"].includes(String(encoding)))
		throw new ProtectedWriteDeniedError();
	return String(encoding).toLowerCase();
}
function decodeSqliteText(hex: unknown, encoding: string): string {
	if (typeof hex !== "string" || !/^(?:[0-9A-F]{2})*$/.test(hex))
		throw new ProtectedWriteDeniedError();
	return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(
		Buffer.from(hex, "hex"),
	);
}

/** One JSON array of `[storage class, exact cell]` pairs for `columns`, in order. */
export function exactCellsSql(columns: readonly string[]): string {
	return `json_array(${columns
		.map((name) => {
			const quoted = `"${name.replaceAll('"', '""')}"`;
			return `json_array(typeof(${quoted}), ${exactSqliteCellSql(quoted)})`;
		})
		.join(", ")})`;
}

/**
 * Whether `row`, as the driver decoded `columns` of it, carries exactly the stored text bytes of
 * the one row `whereSql` selects in `quotedTable` (a driver that stops at an embedded NUL does
 * not). The stored cells are read by a query that returns only that expression, so no
 * application column name can collide with it. A missing row does not match.
 */
export async function exactRowText(
	tx: ParameterizedSqliteExecutor,
	quotedTable: string,
	columns: readonly string[],
	whereSql: string,
	params: readonly SqlValue[],
	row: SqlRow,
): Promise<boolean> {
	const stored = (
		await tx.query(`SELECT ${exactCellsSql(columns)} FROM ${quotedTable} WHERE ${whereSql}`, [
			...params,
		])
	).rows;
	if (stored.length !== 1) return false;
	const cells = Object.values(stored[0] ?? {})[0];
	try {
		requireExactSqliteText(
			columns,
			row,
			JSON.parse(String(cells)) as unknown[][],
			await readSqliteTextEncoding(tx),
		);
		return true;
	} catch {
		return false;
	}
}

/**
 * The resource row of `(tenantId, resourceId)` exactly as every read selects it (the configured
 * `resourceColumns` and the version/revision aliases), or `undefined` when absent; `"inexact"`
 * when a selected column's decoded text differs from its stored bytes.
 */
export async function exactResourceRow(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<SqlRow | undefined | "inexact"> {
	const row = await resourceRow(context, tx, tenantId, resourceId);
	if (!row) return undefined;
	const columns = Object.keys(row).filter(
		(name) => name !== RESOURCE_VERSION_ALIAS && name !== SHARING_REVISION_ALIAS,
	);
	return (await exactRowText(
		tx,
		context.resourceTable,
		columns,
		`${context.tenantColumn} = ? AND ${context.idColumn} = ?`,
		[tenantId, resourceId],
		row,
	))
		? row
		: "inexact";
}
