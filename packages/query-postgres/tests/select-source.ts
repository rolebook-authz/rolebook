import type { Pool } from "pg";
import type { SelectOptions } from "../src/select-types.js";
import { options, simple } from "./fixtures.js";
import { authority } from "./lease-fixtures.js";

const tenant = { name: "tenant", codec: "text" } as const;
const key = { name: "doc", codec: "int4" } as const;
const config = { schema: "pg_catalog", name: "english" } as const;
const title = {
	name: "title",
	column: { name: "title", codec: "text" },
	searchConfig: config,
} as const;
const dimension = {
	table: "labels",
	key,
	tenant,
	observable: [title],
} as const;
export function source(schema: string, pool: Pool, ids = ["1", "2", "3", "4"]) {
	return {
		cursorKey: options().cursorKey,
		pool,
		mode: "database",
		strategy: "domain",
		resolve: async () => authority(ids),
		source: {
			...simple(schema),
			tenant,
			key,
			observable: [
				{ name: "id", column: key },
				title,
				{ name: "left", column: { name: "l", codec: "int4" } },
				{ name: "right", column: { name: "r", codec: "int4" } },
				{ name: "active", column: { name: "active", codec: "boolean" } },
				{
					name: "amount",
					column: { name: "amount", codec: "numeric" },
					aggregates: ["min", "max", "sum"],
				},
				{
					name: "units",
					column: { name: "units", codec: "int8" },
					aggregates: ["min", "max", "sum"],
				},
				{ name: "time", column: { name: "at", codec: "timestamptz" }, aggregates: ["min", "max"] },
			],
		},
		authorityTables: [{ schema, name: "documents", table: "labels", tenant, columns: [key] }],
		dimensions: [
			{ ...dimension, schema, name: "documents", from: "left" },
			{ ...dimension, schema, name: "second", from: "right" },
			{ ...dimension, schema, name: "self", table: "documents", from: "id" },
		],
	} as const satisfies SelectOptions;
}
export const ddl = `create table documents(tenant text not null,doc int not null,title text,l int,r int, active boolean, amount numeric, units bigint, at timestamptz, primary key(tenant,doc));
 create table labels(tenant text not null,doc int not null,title text, primary key(tenant,doc))`;
