import { MAX_OPAQUE_ID_LENGTH } from "@rolebook/sharing";

/**
 * SQL expression: the UTF-16 code units of `bytes`, a `bytea` expression holding UTF-8.
 * Units are code points plus supplementary characters. In UTF-8 a code point starts at every
 * byte that is not a continuation byte (`80`–`bf`), and a supplementary character at every
 * four-byte lead byte (`f0`–`f7`), so both are tallied from the hex form, one comma-terminated
 * pair per byte. Nothing here reads the server's own character semantics, so the result is the
 * same in every server encoding. It does not depend on `standard_conforming_strings` either: the
 * only backslash is in an `E''` literal, which always processes escapes.
 *
 * Exported for tests only; it is not part of the package API.
 */
export function utf16UnitCountSql(bytes: string): string {
	const hexPairs = `regexp_replace(encode(${bytes}, 'hex') COLLATE "C", '(..)', E'\\\\1,', 'g')`;
	const pairsMatching = (pattern: string) =>
		`(length(${hexPairs}) - length(regexp_replace(${hexPairs}, '${pattern}', '', 'g'))) / 3`;
	return `(octet_length(${bytes}) - ${pairsMatching("[89ab].,")} + ${pairsMatching("f[0-7],")})`;
}

/**
 * SQL predicate: the text ID in `column` is a valid opaque ID, measured in UTF-16 code units
 * like `validOpaqueId`. The exact count converts the ID to UTF-8 first, so it is correct where
 * the server's `length()` is not: a `SQL_ASCII` database counts bytes, and an `EUC_JIS_2004`
 * database stores some two-code-point kana sequences as one character. Two bounds in the
 * server's own bytes settle most IDs without the exact count: every server encoding spends at
 * least one byte per unit and at most four bytes per character, and a character is at most two
 * units, so units never exceed bytes and never fall below a quarter of them.
 */
export function representableTextIdSql(column: string): string {
	const bytes = `octet_length(${column})`;
	const units = utf16UnitCountSql(`convert_to(${column}, 'UTF8')`);
	return `${bytes} BETWEEN 1 AND ${4 * MAX_OPAQUE_ID_LENGTH} AND (${bytes} <= ${MAX_OPAQUE_ID_LENGTH} OR ${units} <= ${MAX_OPAQUE_ID_LENGTH})`;
}
