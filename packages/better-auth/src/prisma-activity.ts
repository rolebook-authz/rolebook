/**
 * Internal: reading and recognizing the SQL a Prisma transaction's backend last ran, from
 * `pg_stat_activity`, for the Prisma binding's mapping proof. Kept apart from the `/prisma` entry so
 * the tests can check it without a server setting to vary (`track_activity_query_size` is fixed at
 * server start).
 */

/**
 * The backend's state and last statement, with the size PostgreSQL keeps of statement texts, in
 * bytes (`current_setting()` answers with a unit, such as `1kB`).
 */
export const ACTIVITY_SQL =
	"SELECT state, query, pg_size_bytes(current_setting('track_activity_query_size'))::text AS size FROM pg_stat_activity WHERE pid = $1::int";

/** What a `pg_stat_activity` row of the Prisma transaction's backend says about its last statement. */
export type ActivityText =
	| { readonly kind: "text"; readonly sql: string }
	/** No row: the backend is gone. */
	| { readonly kind: "missing" }
	/** `track_activities` is off for that backend. */
	| { readonly kind: "disabled" }
	/** The reading role may not see that backend's statement. */
	| { readonly kind: "hidden" }
	/** The statement filled the kept size, so it may be cut. */
	| { readonly kind: "truncated"; readonly size: number };

/** Classify one `ACTIVITY_SQL` row (or its absence). Anything unexpected is not text. */
export function activityText(row: Readonly<Record<string, unknown>> | undefined): ActivityText {
	if (row === undefined) return { kind: "missing" };
	if (row.state === "disabled") return { kind: "disabled" };
	const query = row.query;
	if (typeof query !== "string" || query === "<insufficient privilege>" || row.state === null)
		return { kind: "hidden" };
	const size = Number(String(row.size));
	if (!Number.isSafeInteger(size) || size <= 0) return { kind: "truncated", size: Number.NaN };
	// PostgreSQL keeps at most size - 1 bytes of a statement's text.
	if (Buffer.byteLength(query) >= size - 1) return { kind: "truncated", size };
	return { kind: "text", sql: query };
}

const IDENTIFIER = String.raw`"(?:[^"]|"")+"`;
const QUALIFIED = String.raw`${IDENTIFIER}(?:\.${IDENTIFIER}){0,2}`;
const SHAPE = new RegExp(
	String.raw`^SELECT (${QUALIFIED}(?:, ${QUALIFIED})*) FROM (${QUALIFIED}) WHERE (${QUALIFIED}) = \$1 LIMIT \$2 OFFSET \$3$`,
);

/** The statement without one trailing SQL comment (`comments`, sqlcommenter). */
function withoutComment(sql: string): string {
	return sql.replace(/\s*\/\*(?:(?!\*\/)[\s\S])*\*\/\s*$/, "");
}

/**
 * Whether `sql` has the shape Prisma 7.10's query compiler gives
 * `findFirst({ where: { <id>: $1 }, select: { <field>: true } })`, whatever tables and columns it
 * names: a statement of another shape means another compiler output, not another mapping.
 */
export function recognizedSelect(sql: string): boolean {
	return SHAPE.test(withoutComment(sql));
}

/**
 * Whether `sql` is exactly that statement for `table` (schema-qualified and quoted), its `idColumn`
 * and `column` (quoted): the primary key selected with the field, in either order, or the field
 * alone, then optionally one trailing comment.
 */
export function compiledSelect(
	sql: string,
	table: string,
	idColumn: string,
	column: string,
): boolean {
	const text = withoutComment(sql);
	const id = `${table}.${idColumn}`;
	const field = `${table}.${column}`;
	const lists = idColumn === column ? [id] : [`${id}, ${field}`, `${field}, ${id}`, field];
	return lists.some(
		(list) => text === `SELECT ${list} FROM ${table} WHERE ${id} = $1 LIMIT $2 OFFSET $3`,
	);
}
