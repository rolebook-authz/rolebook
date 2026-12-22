import { predicatesFor } from "./filter.js";
import type { Snapshot } from "./lease.js";
import { readRows } from "./read.js";
import { mappedRoot, projectRelationships, rootPrefix } from "./relationship-sql.js";
import type { Frontier, Request } from "./request.js";
import { checkRow, pointColumns } from "./row.js";
import { ordering, ranges, suffix } from "./seek.js";
import { qualified, quote } from "./sql.js";
import { ListError, type Scalar } from "./types.js";
import { expression, projection } from "./wire.js";

export function root({ source, admission, int4Fact }: Snapshot, parts: Request["parts"]) {
	const name = qualified(source);
	const scan = admission.scans[name];
	const enumTypes = admission.enumTypes[name];
	if (!scan || !enumTypes) throw new ListError("SOURCE_CHANGED");
	const columns = pointColumns(source, parts, int4Fact);
	const prefix = rootPrefix(source);
	const select = columns.map((c, i) => projection(c, i, enumTypes[c.name], prefix));
	return { prefix, scan, enumTypes, columns, select };
}

export async function lookup(snapshot: Snapshot, key: string) {
	const { source, context, client } = snapshot;
	const { prefix, scan, columns, select, enumTypes } = root(snapshot, []);
	const values: Scalar[] = [context.tenant, key];
	projectRelationships(snapshot, select, values);
	const predicates = predicatesFor(source.tenant, [], enumTypes, values, prefix);
	predicates.push(
		`${expression(prefix + quote(source.key.name), source.key.codec)} = ${expression("$2", source.key.codec)}`,
	);
	const text = `SELECT ${select.join(", ")} FROM ${mappedRoot(snapshot, scan, values)} WHERE ${predicates.join(" AND ")}`;
	const rows = await readRows(client, { text, values }, select.length, "REQUEST_INVALID");
	if (rows.length > 1) throw new ListError("SOURCE_CHANGED");
	return rows[0] ? checkRow(snapshot, columns, [], rows[0]).decision : null;
}

export function scanner(
	snapshot: Snapshot,
	{ parts, terms }: Pick<Request, "parts" | "terms">,
	membership: Frontier | null,
) {
	const { context, client, source, admission } = snapshot;
	const { prefix, scan, enumTypes, columns, select } = root(snapshot, parts);
	const order = ordering(source.key, parts, enumTypes, admission.nonNull, prefix);
	const fixed: Scalar[] = [context.tenant];
	const where = predicatesFor(source.tenant, terms, enumTypes, fixed, prefix).join(" AND ");
	projectRelationships(snapshot, select, fixed);
	const from = mappedRoot(snapshot, scan, fixed);
	const width = select.length;
	if (membership) {
		const predicate = suffix(order, membership, fixed);
		select.push(`CASE WHEN ${predicate} THEN 'true' ELSE 'false' END AS "c${select.length}"`);
	}
	return async (after: Frontier | null, limit: number) => {
		const values = fixed.slice();
		const rows = await orderedRows(client, from, select, where, order, values, after, limit);
		return {
			length: rows.length,
			consume(i: number) {
				const row = rows[i];
				if (!row) throw new ListError("TRANSACTION_FAILED");
				const member = membership ? row[width] : "true";
				if (member !== "true" && member !== "false") throw new ListError("TRANSACTION_FAILED");
				return { ...checkRow(snapshot, columns, parts, row), member: member === "true" };
			},
		};
	};
}

export async function orderedRows(
	client: Snapshot["client"],
	scan: string,
	select: string[],
	where: string,
	order: ReturnType<typeof ordering>,
	values: Scalar[],
	after: Frontier | null,
	limit: number,
) {
	const branches = after ? ranges(order, after, values) : [""];
	const text = orderedStatement(scan, select, where, order, values, limit, branches);
	const rows = await readRows(client, { text, values }, select.length, "REQUEST_INVALID");
	if (rows.length > limit) throw new ListError("TRANSACTION_FAILED");
	return rows;
}

// Each disjoint range repeats the complete FROM, predicates and native order.
// A search fence, if present, belongs outside the whole statement.
export function orderedStatement(
	from: string,
	select: string[],
	where: string,
	order: readonly { sql: string; order: string }[],
	values: Scalar[],
	limit: number,
	branches: readonly string[],
) {
	const orderBy = order.map((p) => `${p.sql} ${p.order}`).join(", ");

	const bound = `LIMIT $${values.push(String(limit))}::pg_catalog.int4`;
	const merge = branches.length > 1;
	const fields = merge ? [...select, ...order.map((p, i) => `${p.sql} AS "s${i}"`)] : select;
	const queries = branches.map(
		(test) =>
			`SELECT ${fields.join(", ")} FROM ${from} WHERE ${where}${test ? ` AND ${test}` : ""} ORDER BY ${orderBy} ${bound}`,
	);
	let text = queries[0];
	if (!text) throw new ListError("TRANSACTION_FAILED");
	if (merge) {
		const wire = select.map((_, i) => `"c${i}"`).join(", ");
		const native = order.map((p, i) => `"s${i}" ${p.order}`).join(", ");
		text = `SELECT ${wire} FROM ((${queries.join(") UNION ALL (")})) AS candidates ORDER BY ${native} ${bound}`;
	}
	return text;
}
