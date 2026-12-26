/**
 * How PostgreSQL and Prisma shorten identifiers, for the collision check. PostgreSQL keeps at most
 * `NAMEDATALEN - 1` (63) bytes of an identifier's UTF-8 and never splits a character: it clips at
 * the last whole character that fits (`pg_mbcliplen`). Every model here works on whole code
 * points; a name holding a lone surrogate (no UTF-8 spelling) is refused, never guessed.
 */
import { RolebookConfigurationError } from "./errors.js";

/** PostgreSQL's identifier limit (`NAMEDATALEN - 1`), in bytes. */
export const MAX_IDENTIFIER_BYTES = 63;

/** The UTF-8 length of the code point `point`. */
export function utf8Width(point: number): number {
	return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}

/**
 * The whole code points of `text`. A lone surrogate is `IDENTITY_SCHEMA_MISMATCH`: PostgreSQL could
 * not store the name as written, and no clipping of it is the one PostgreSQL would make.
 */
function codePoints(text: string): number[] {
	const points: number[] = [];
	for (const char of text) {
		const point = char.codePointAt(0) as number;
		if (point >= 0xd800 && point <= 0xdfff)
			throw new RolebookConfigurationError(
				"IDENTITY_SCHEMA_MISMATCH",
				`the identifier ${JSON.stringify(text)} holds a lone UTF-16 surrogate, which has no UTF-8 spelling: PostgreSQL cannot store it as written; rename it`,
			);
		points.push(point);
	}
	return points;
}

/** The UTF-8 length of `text`, which must hold no lone surrogate. */
export function utf8Bytes(text: string): number {
	let bytes = 0;
	for (const point of codePoints(text)) bytes += utf8Width(point);
	return bytes;
}

/**
 * `text` cut to at most `max` UTF-8 bytes at the last whole character that fits, as PostgreSQL
 * clips an identifier (`pg_mbcliplen`) and as Prisma cuts the part of a derived name before its
 * suffix. A lone surrogate is refused.
 */
export function clipBytes(text: string, max: number): string {
	let bytes = 0;
	let out = "";
	for (const point of codePoints(text)) {
		bytes += utf8Width(point);
		if (bytes > max) break;
		out += String.fromCodePoint(point);
	}
	return out;
}

/** The name PostgreSQL stores for the identifier `name`: at most 63 bytes, whole characters. */
export function pgIdentifier(name: string): string {
	return clipBytes(name, MAX_IDENTIFIER_BYTES);
}

/**
 * The schema name PostgreSQL stores for `schema` (`pgIdentifier`), or `undefined` for a name whose
 * schema is not known. Schema names are compared as stored: a 64-byte name and its first 63 bytes
 * are the same namespace. A lone surrogate is refused (`IDENTITY_SCHEMA_MISMATCH`).
 */
export function pgSchema(schema: string | undefined): string | undefined {
	return schema === undefined ? undefined : pgIdentifier(schema);
}

/** The first `count` code points of `text` (Prisma 7.10 cuts a join table's index prefix so). */
export function clipCodePoints(text: string, count: number): string {
	return String.fromCodePoint(...codePoints(text).slice(0, count));
}

/**
 * The name PostgreSQL picks for an object of a table (`makeObjectName(table, column, label)`):
 * `<table>_<column>_<label>`, or `<table>_<label>` without a column. While the parts together exceed
 * the bytes left beside the label and underscores, the longer part loses a byte (the column on a
 * tie); then each part is clipped back to a whole character.
 */
export function pgObjectName(
	table: string,
	column: string | undefined,
	label: "seq" | "key" | "pkey",
): string {
	const suffix = `_${label}`;
	const available = MAX_IDENTIFIER_BYTES - suffix.length - (column === undefined ? 0 : "_".length);
	let tableBytes = utf8Bytes(table);
	let columnBytes = column === undefined ? 0 : utf8Bytes(column);
	while (tableBytes + columnBytes > available) {
		if (tableBytes > columnBytes) tableBytes--;
		else columnBytes--;
	}
	const middle = column === undefined ? "" : `_${clipBytes(column, columnBytes)}`;
	return `${clipBytes(table, tableBytes)}${middle}${suffix}`;
}

/** The name PostgreSQL gives the sequence of a `serial` column (`pgObjectName`). */
export function pgSerialSequenceName(table: string, column: string): string {
	return pgObjectName(table, column, "seq");
}
