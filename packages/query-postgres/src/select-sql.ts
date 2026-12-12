import type { authorizedRoot } from "./database.js";
import { operators, predicatesFor } from "./filter.js";
import type { Snapshot } from "./lease.js";
import type { Frontier } from "./request.js";
import { orderedStatement, root as rootScan } from "./scan.js";
import { ranges } from "./seek.js";
import type { captureSelect, Field, Order } from "./select.js";
import { qualified, quote } from "./sql.js";
import { ListError, type QueryColumn, type Scalar } from "./types.js";
import { expression } from "./wire.js";

export type Projection = Extract<ReturnType<typeof captureSelect>, { operation: "projectPage" }>;
export type Shape = Exclude<ReturnType<typeof captureSelect>, { operation: "projectPage" }>;
type Root = Awaited<ReturnType<typeof authorizedRoot>>;
type Operand = Order["expression"];

// The derived root keeps the class predicates in their own namespace.
// Track dependencies while rendering the outer statement. Only the required
// native values cross the search fence, with their original collations.
function joined(
	{ source, admission }: Snapshot,
	shape: Shape | Projection,
	root: Pick<Root, "scan" | "where">,
) {
	const search = shape.operation !== "projectPage" && shape.search;
	const columns = new Set<string>();
	const native = new Map<string, string>();
	const tables = new Map(shape.dimensions.map((d, i) => [d.name, { table: d, alias: `d${i}` }]));
	function rootColumn(column: QueryColumn) {
		const name = quote(column.name);
		columns.add(`r.${name}`);
		return `r.${name}`;
	}
	const joins: string[] = [];
	for (const { table, alias } of tables.values()) {
		const scan = admission.scans[qualified(table)];
		const fk = source.observable.find((o) => o.name === table.from)?.column;
		if (!scan || !fk) throw new ListError("SOURCE_CHANGED");
		const equal = (left: QueryColumn, right: QueryColumn) => {
			return `${expression(`${alias}.${quote(left.name)}`, left.codec)} = ${expression(rootColumn(right), right.codec)}`;
		};
		joins.push(
			`LEFT JOIN ${scan} AS ${alias} ON ${equal(table.tenant, source.tenant)} AND ${equal(table.key, fk)}`,
		);
	}
	function column(field?: Field, raw = false) {
		const dim = field && tables.get(field.namespace);
		const col = field?.observable.column ?? source.key;
		const sql = dim ? `${dim.alias}.${quote(col.name)}` : rootColumn(col);
		let ref = sql;
		if (search) {
			if (!native.has(sql)) native.set(sql, `v${native.size}`);
			ref = `j.${native.get(sql)}`;
		}
		const labels = admission.enumTypes[qualified(dim ? dim.table : source)];
		return raw ? ref : expression(ref, col.codec, labels?.[col.name]);
	}
	function relation() {
		// A global count with no joins needs no root payload.
		const select = [...columns].join(", ") || "1";
		const from = `(SELECT ${select} FROM ${root.scan} WHERE ${root.where}) AS r ${joins.join(" ")}`;
		if (!search) return { prefix: "", from };
		const payload = [...native].map(([sql, name]) => `${sql} AS ${name}`).join(", ");
		return {
			prefix: `WITH authorized_joined AS MATERIALIZED (SELECT ${payload} FROM ${from}) `,
			from: "authorized_joined AS j",
		};
	}
	return { column, relation };
}

// LEFT JOIN can null-extend even a NOT NULL column. Root proof is
// indexed by physical name and is only meaningful in its own namespace.
export function seekParts(snapshot: Snapshot, shape: Shape) {
	return shape.orders.slice(0, -1).map(({ expression: e }) => {
		if (e.kind === "rank") return { codec: e.kind, nullable: false };
		if (e.kind !== "field") throw new ListError("REQUEST_INVALID");
		const { name, codec } = e.observable.column;
		return {
			codec,
			nullable: e.namespace !== "root" || !snapshot.admission.nonNull.includes(name),
		};
	});
}

export function projectionStatement(
	snapshot: Snapshot,
	shape: Projection,
	keys: readonly string[],
) {
	const { source, context } = snapshot;
	const { scan, enumTypes } = rootScan(snapshot, []);
	const values: Scalar[] = [context.tenant];
	const predicates = predicatesFor(source.tenant, [], enumTypes, values);
	const key = source.key;
	const params = keys.map((k) => `$${values.push(k)}`);
	predicates.push(
		`${expression(quote(key.name), key.codec)} = ANY(ARRAY[${params.join(", ")}]::pg_catalog.${key.codec}[])`,
	);
	const { column, relation } = joined(snapshot, shape, {
		scan: `${scan} AS r`,
		where: predicates.join(" AND "),
	});
	const fields = shape.project.map(
		({ expression: e }, i) => `${column(e)}::pg_catalog.text AS c${i}`,
	);
	fields.push(`${column()}::pg_catalog.text AS c${fields.length}`);
	return { text: `SELECT ${fields.join(", ")} FROM ${relation().from}`, values };
}

export function statement(
	snapshot: Snapshot,
	shape: Shape,
	root: Root,
	after: Frontier | null,
	parts: ReturnType<typeof seekParts>,
) {
	const { column, relation } = joined(snapshot, shape, root);
	const values: Scalar[] = root.fixed.slice();
	const where = shape.terms.map((t) => {
		const left = column(t.field);
		if (t.op === "isNull" || t.op === "isNotNull")
			return `${left} IS ${t.op === "isNotNull" ? "NOT " : ""}NULL`;
		if ("pattern" in t)
			return `${left} ILIKE $${values.push(t.pattern)}::pg_catalog.text ESCAPE '!'`;
		const right = expression(`$${values.push(t.value)}`, t.field.observable.column.codec);
		return `${left} ${t.op === "eq" ? "=" : operators.get(t.op)} ${right}`;
	});
	let rank = "";
	if (shape.search) {
		const { config, field, text } = shape.search;
		const literal = snapshot.admission.searchLiterals[JSON.stringify([config.schema, config.name])];
		if (!literal) throw new ListError("SOURCE_CHANGED");
		const cfg = `${literal}::pg_catalog.regconfig`;
		const vector = `pg_catalog.to_tsvector(${cfg}, (${column(field, true)})::pg_catalog.text)`;
		const query = `pg_catalog.plainto_tsquery(${cfg}, $${values.push(text)}::pg_catalog.text)`;
		where.push(`${vector} @@ ${query}`);
		rank = `pg_catalog.ts_rank(${vector}, ${query})`;
	}
	function operand(e: Operand) {
		switch (e.kind) {
			case "key":
				return { sql: column(), codec: snapshot.source.key.codec };
			case "field":
				return { sql: column(e), codec: e.observable.column.codec };
			case "count":
				return { sql: "count(*)", codec: "count" as const };
			case "rank":
				return { sql: `${rank}::pg_catalog.float8`, codec: "rank" as const };
			case "sum":
				return {
					sql: `pg_catalog.sum(${column(e.field)}::pg_catalog.numeric)`,
					codec: "numeric" as const,
				};
			default:
				return {
					sql: `pg_catalog.${e.kind}(${column(e.field)})`,
					codec: e.field.observable.column.codec,
				};
		}
	}
	const order = shape.orders.map((o) => ({
		...operand(o.expression),
		order: `${o.direction.toUpperCase()} NULLS ${o.nulls.toUpperCase()}`,
	}));
	const fields = shape.project.map((p) => operand(p.expression));
	if (shape.operation === "select") fields.push(...order);
	const projection = fields.map(({ sql, codec }, i) => {
		const wire =
			codec === "rank"
				? `pg_catalog.encode(pg_catalog.float4send(${sql}::pg_catalog.float4),'hex')`
				: codec === "numeric" && shape.operation === "aggregate"
					? `pg_catalog.trim_scale(${sql})::pg_catalog.text`
					: `${sql}::pg_catalog.text`;
		return `${wire} AS c${i}`;
	});
	const group = shape.group.map((f) => column(f));
	const { prefix, from } = relation();
	if (shape.operation === "select") {
		const seek = order.map(({ sql }, i) => ({
			sql,
			codec: parts[i]?.codec ?? snapshot.source.key.codec,
			nullable: parts[i]?.nullable ?? false,
			ascending: shape.orders[i]?.direction === "asc",
			first: shape.orders[i]?.nulls === "first",
		}));
		const branch = orderedStatement(
			from,
			projection,
			where.join(" AND ") || "TRUE",
			order,
			values,
			shape.limit + 1,
			after ? ranges(seek, after, values) : [""],
		);
		const text = `${prefix}${branch}`;
		return { text, values, fields };
	}
	const filter = where.length ? ` WHERE ${where.join(" AND ")}` : "";
	const grouped = group.length ? ` GROUP BY ${group.join(", ")}` : "";
	const sorted = order.length
		? ` ORDER BY ${order.map((o) => `${o.sql} ${o.order}`).join(", ")}`
		: "";
	const limit = ` LIMIT $${values.push(String(shape.limit + 1))}::pg_catalog.int4`;
	const text = `${prefix}SELECT ${projection.join(", ")} FROM ${from}${filter}${grouped}${sorted}${limit}`;
	return { text, values, fields };
}
