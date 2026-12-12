import type { Component, Frontier } from "./request.js";
import { quote } from "./sql.js";
import type { QueryColumn, Scalar } from "./types.js";
import { expression } from "./wire.js";

export function ordering(
	key: QueryColumn,
	parts: readonly Component[],
	enumTypes: Readonly<Record<string, string>>,
	nonNull: readonly string[],
	prefix = "",
) {
	return [...parts, { column: key, direction: "asc", nulls: "last" } as const].map(
		({ column, direction, nulls }, i) => ({
			sql: expression(prefix + quote(column.name), column.codec, enumTypes[column.name]),
			codec: column.codec,
			ascending: direction === "asc",
			first: nulls === "first",
			nullable: i < parts.length && !nonNull.includes(column.name),
			order: `${direction.toUpperCase()} NULLS ${nulls.toUpperCase()}`,
		}),
	);
}
type Order = readonly {
	sql: string;
	codec: QueryColumn["codec"] | "rank";
	ascending: boolean;
	first: boolean;
	nullable: boolean;
}[];

function bind(order: Order, frontier: Frontier, values: Scalar[]) {
	const tuple = [...frontier.values, frontier.key];
	return order.map(({ codec }, i) => {
		const value = tuple[i] ?? null;
		if (value === null) return null;
		const param = `$${values.push(value)}`;
		return codec === "rank" ? `(${param}::pg_catalog.float8)` : expression(param, codec);
	});
}

// Project membership independently of the internal scan's advancing seek.
// Strict inequalities can be UNKNOWN, so only TRUE belongs to the suffix.
export function suffix(order: Order, frontier: Frontier, values: Scalar[]) {
	const params = bind(order, frontier, values);
	const prefix: string[] = [],
		alternatives: string[] = [];
	for (const [i, { sql, ascending, first, nullable }] of order.entries()) {
		const param = params[i];
		const later =
			param === null
				? first
					? `${sql} IS NOT NULL`
					: "FALSE"
				: `(${sql} ${ascending ? ">" : "<"} ${param}${!first && nullable ? ` OR ${sql} IS NULL` : ""})`;
		alternatives.push(`(${[...prefix, later].join(" AND ")})`);
		prefix.push(`${sql} IS NOT DISTINCT FROM ${param ?? "NULL"}`);
	}
	return `(${alternatives.join(" OR ")}) IS TRUE`;
}

// Disjoint branches let each prefix use an ordered range. Keep the full
// ORDER BY even in a branch whose first component is known to be NULL.
export function ranges(order: Order, frontier: Frontier, values: Scalar[]) {
	const params = bind(order, frontier, values);
	if (order.length === 1 && order[0]) return [`${order[0].sql} > ${params[0]}`];
	if (order.every((p, i) => p.ascending && !p.nullable && params[i] !== null)) {
		return [`(${order.map((p) => p.sql).join(", ")}) > (${params.join(", ")})`];
	}
	const prefix: string[] = [],
		branches: string[] = [];
	for (const [i, { sql, ascending, first, nullable }] of order.entries()) {
		const param = params[i];
		if (param === null) {
			if (first) branches.push([...prefix, `${sql} IS NOT NULL`].join(" AND "));
			prefix.push(`${sql} IS NULL`);
		} else {
			branches.push([...prefix, `${sql} ${ascending ? ">" : "<"} ${param}`].join(" AND "));
			if (!first && nullable) branches.push([...prefix, `${sql} IS NULL`].join(" AND "));
			prefix.push(`${sql} = ${param}`);
		}
	}
	return branches;
}
