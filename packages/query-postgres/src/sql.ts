import type { KeyCodec, QueryTable } from "./types.js";

export function quote(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}
export function qualified(table: QueryTable): string {
	return `${quote(table.schema)}.${quote(table.table)}`;
}
export function scan(table: QueryTable, partitioned: boolean): string {
	return (partitioned ? "" : "ONLY ") + qualified(table);
}

// Cast domains away on the column as well as typing each bind. Never use a
// varchar typmod for parameters, which would silently truncate the input.
export function keyExpression(expression: string, codec: KeyCodec): string {
	return `(${expression}::pg_catalog.${codec}${codec === "text" ? ' COLLATE pg_catalog."C"' : ""})`;
}
