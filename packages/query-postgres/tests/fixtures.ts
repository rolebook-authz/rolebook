import { Pool } from "pg";
import type { ColumnCodec, QuerySource, QueryOptions } from "../src/types.js";

export function col(name: string, codec: ColumnCodec = "text") {
	return { name, codec };
}
export function documents(schema = "library") {
	return {
		schema,
		table: "documents",
		name: "documents",
		revision: "v1",
		tenant: col("tenant"),
		key: col("doc"),
		type: "document",
		permission: "document:read",
		ancestors: [
			{ type: "project", id: col("project_id") },
			{ type: "organization", id: col("tenant") },
		],
		facts: [
			{ fact: "visibility", value: col("visibility", "enum") },
			{ fact: "archived", value: col("archived", "boolean"), present: "has_archived" },
		],
		observable: [
			{ name: "title", column: col("title") },
			{ name: "project", column: col("project_id") },
		],
	} satisfies QuerySource;
}
export function tickets(schema = "service") {
	return {
		schema,
		table: "tickets",
		name: "tickets",
		revision: "v1",
		tenant: col("tenant", "uuid"),
		key: col("ticket", "uuid"),
		type: "ticket",
		permission: "ticket:read",
		ancestors: [{ type: "queue", id: col("queue_id", "uuid") }],
		facts: [
			{ fact: "ownerId", value: col("owner_id", "uuid"), present: "has_owner" },
			{ fact: "priority", value: col("priority", "enum") },
		],
		orders: [{ name: "newest", parts: [{ column: "created", direction: "desc", nulls: "last" }] }],
		observable: [
			{ name: "created", column: col("created_at", "timestamptz") },
			{ name: "subject", column: col("subject") },
			{ name: "priority", column: col("priority", "enum") },
		],
	} satisfies QuerySource;
}
export function simple(schema: string): QuerySource {
	return { ...documents(schema), ancestors: [], facts: [], observable: [] };
}
export function options(source: QuerySource = documents()): Omit<QueryOptions, "scanBudget"> {
	return {
		source,
		mode: "checked",
		pool: new Pool(),
		resolve: async () => {
			throw Error("unused");
		},
		authorityTables: [],
		cursorKey: crypto.getRandomValues(new Uint8Array(32)),
	};
}
