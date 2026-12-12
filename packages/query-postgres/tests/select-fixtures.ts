import { col, documents, options } from "./fixtures.js";
export const context = { tenant: "a", actor: { type: "user", id: "a" }, session: "s" };
export function dimension(name: string) {
	return {
		name,
		schema: "app",
		table: name,
		tenant: col("tenant"),
		key: col("id"),
		from: "project",
		observable: [
			{
				name: "name",
				column: col("display"),
				searchConfig: { schema: "pg_catalog", name: "simple" },
			},
			{ name: "age", column: col("age", "int4"), aggregates: ["min", "max", "sum"] },
		],
	};
}
export function registration() {
	const root = documents();
	return {
		...options(),
		mode: "database",
		strategy: "auto",
		source: {
			...root,
			observable: [
				...root.observable,
				{ name: "active", column: col("archived", "boolean") },
				{ name: "price", column: col("price", "numeric"), aggregates: ["sum"] },
				{ name: "date", column: col("date", "date"), aggregates: ["min", "max"] },
				{ name: "body", column: col("body"), searchConfig: { schema: "app", name: "search" } },
			],
		},
		dimensions: ["west", "east", "south", "north", "other"].map(dimension),
	};
}
