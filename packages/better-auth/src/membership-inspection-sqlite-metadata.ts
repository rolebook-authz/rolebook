import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the SQLite metadata primitives shared by the offline inspections
 * (1B.2a `membership-inspection-checks.ts`, 1B.2d.1 `membership-registration-inspection-checks.ts`
 * and 1B.2d.2 `membership-structure-sqlite.ts`). Pure: no connection, transaction or lease. Each
 * operation consumes only the statement function its caller's owner supplies, and issues exactly
 * the statements it documents, so moving a check here never changes its statement trace.
 */
import type { Row } from "./membership-evidence.js";

/** Rows of one statement. Supplied by the owner of the transaction, never by these modules. */
export type InspectionQuery = (sql: string, values: readonly string[]) => Promise<readonly Row[]>;

/** A SQLite integer as read with or without `safeIntegers`; anything else is `undefined`. */
export function integer(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value)) return value;
	if (typeof value === "bigint") return Number(value);
	return undefined;
}

/** SQLite compares identifiers folding ASCII case only. */
export function fold(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The `code` of a driver error, if it has one. */
export function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null
		? (error as { readonly code?: unknown }).code
		: undefined;
}

/**
 * The literal argument of a native `PRAGMA main.<name>(...)`, as a single-quoted SQL string.
 * Native PRAGMAs take no bound parameters, and the `pragma_*` table-valued functions, which do,
 * are shadowed by any ordinary table of that name in any schema. A name holding NUL cannot be
 * passed faithfully: a dependency failure, never a guess.
 */
export function pragmaArgument(value: string): string {
	if (value.includes("\0")) throw new ConsistencyUnavailableError("dependency_unavailable");
	return `'${value.replaceAll("'", "''")}'`;
}

/** One native catalog PRAGMA of `main`, with one literal argument. */
export function mainPragma(
	query: InspectionQuery,
	pragma: "table_list" | "table_xinfo" | "index_list" | "index_xinfo" | "foreign_key_list",
	argument: string,
): Promise<readonly Row[]> {
	return query(`PRAGMA main.${pragma}(${pragmaArgument(argument)})`, []);
}

/** The key parts (`key` 1) of a `main` index, in index order (`seqno`). */
export async function keyParts(query: InspectionQuery, index: string): Promise<readonly Row[]> {
	const parts = (await mainPragma(query, "index_xinfo", index)).filter(
		(part) => integer(part.key) === 1,
	);
	const ranks = parts.map((part) => integer(part.seqno));
	if (ranks.some((rank) => rank === undefined))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return parts
		.map((part, at) => ({ part, rank: ranks[at] as number }))
		.sort((left, right) => left.rank - right.rank)
		.map(({ part }) => part);
}

/** The most characters and tokens of a stored TEMP trigger's header read before giving up. */
const TRIGGER_HEADER_CHARS = 4_096;
const TRIGGER_HEADER_TOKENS = 128;

/** A header token: an unquoted word (keyword or name), a quoted name, or punctuation. */
interface HeaderToken {
	readonly kind: "word" | "quoted" | "dot" | "comma";
	readonly text: string;
}

/** SQLite's identifier characters: ASCII letters, `_` and every non-ASCII code unit; then digits and `$`. */
const identifierStart = (code: number) =>
	(code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code >= 0x80;
const identifierPart = (code: number) =>
	identifierStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x24;
/** SQLite's whitespace: space, tab, newline, form feed and carriage return. */
const space = (code: number) =>
	code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
/**
 * A byte-order mark (U+FEFF), which SQLite (3.36.0 on) skips as whitespace only where a token
 * starts; inside a name it is an identifier character, and inside quotes it is text.
 */
const BOM = 0xfeff;

/**
 * The target a stored TEMP trigger names after `ON`, from its header alone, or `undefined` when
 * that cannot be read with certainty. A small bounded scanner, no regular expression: comments,
 * SQLite whitespace (and a byte-order mark where a token starts), the four quoting forms
 * (`"..."`, `` `...` ``, `'...'` with doubled quotes, and `[...]`), qualified names, an optional
 * timing, `UPDATE OF` lists; keywords only unquoted, folded as SQLite folds (ASCII). It stops at
 * the `FOR`, `WHEN` or `BEGIN` after the target and never reads the body. Anything else (another
 * shape, an unterminated token, a header beyond the bounds) is `undefined`, which the caller
 * refuses.
 */
export function triggerTarget(
	sql: unknown,
): { readonly schema?: string; readonly table: string } | undefined {
	if (typeof sql !== "string") return undefined;
	const limit = Math.min(sql.length, TRIGGER_HEADER_CHARS);
	let at = 0;
	let count = 0;
	let failed = false;
	const fail = (): undefined => {
		failed = true;
		return undefined;
	};
	const next = (): HeaderToken | undefined => {
		if (failed) return undefined;
		for (;;) {
			if (at >= limit) return fail();
			const code = sql.charCodeAt(at);
			if (space(code) || code === BOM) {
				at++;
			} else if (code === 0x2d && sql.charCodeAt(at + 1) === 0x2d) {
				const end = sql.indexOf("\n", at + 2);
				if (end < 0 || end >= limit) return fail();
				at = end + 1;
			} else if (code === 0x2f && sql.charCodeAt(at + 1) === 0x2a) {
				const end = sql.indexOf("*/", at + 2);
				if (end < 0 || end + 2 > limit) return fail();
				at = end + 2;
			} else break;
		}
		if (++count > TRIGGER_HEADER_TOKENS) return fail();
		const code = sql.charCodeAt(at);
		if (code === 0x2e || code === 0x2c) {
			at++;
			return { kind: code === 0x2e ? "dot" : "comma", text: sql.charAt(at - 1) };
		}
		const close =
			code === 0x22 ? '"' : code === 0x60 ? "`" : code === 0x27 ? "'" : code === 0x5b ? "]" : "";
		if (close !== "") {
			let text = "";
			let from = at + 1;
			for (;;) {
				const end = sql.indexOf(close, from);
				// A header continues after every name: a close at the bound is not certain.
				if (end < 0 || end + 1 >= limit) return fail();
				text += sql.slice(from, end);
				if (close !== "]" && sql.charAt(end + 1) === close) {
					text += close;
					from = end + 2;
				} else {
					at = end + 1;
					return { kind: "quoted", text };
				}
			}
		}
		if (!identifierStart(code)) return fail();
		const start = at;
		while (at < limit && identifierPart(sql.charCodeAt(at))) at++;
		if (at >= limit) return fail();
		return { kind: "word", text: sql.slice(start, at) };
	};
	const is = (token: HeaderToken | undefined, keyword: string) =>
		token?.kind === "word" && fold(token.text) === keyword;
	const named = (token: HeaderToken | undefined): token is HeaderToken =>
		token?.kind === "word" || token?.kind === "quoted";

	let token = next();
	if (!is(token, "create")) return undefined;
	token = next();
	if (is(token, "temp") || is(token, "temporary")) token = next();
	if (!is(token, "trigger")) return undefined;
	token = next();
	if (is(token, "if")) {
		// Only `IF NOT EXISTS` (SQLite stores the header without it); a trigger named `if` is refused.
		if (!is(next(), "not") || !is(next(), "exists")) return undefined;
		token = next();
	}
	if (!named(token)) return undefined;
	token = next();
	if (token?.kind === "dot") {
		if (!named(next())) return undefined;
		token = next();
	}
	if (is(token, "before") || is(token, "after")) token = next();
	else if (is(token, "instead")) {
		if (!is(next(), "of")) return undefined;
		token = next();
	}
	if (is(token, "update")) {
		token = next();
		if (is(token, "of"))
			do {
				if (!named(next())) return undefined;
				token = next();
			} while (token?.kind === "comma");
	} else if (is(token, "delete") || is(token, "insert")) token = next();
	else return undefined;
	if (!is(token, "on")) return undefined;
	const first = next();
	if (!named(first)) return undefined;
	token = next();
	let target: { readonly schema?: string; readonly table: string } = { table: first.text };
	if (token?.kind === "dot") {
		const second = next();
		if (!named(second)) return undefined;
		target = { schema: first.text, table: second.text };
		token = next();
	}
	if (!is(token, "for") && !is(token, "when") && !is(token, "begin")) return undefined;
	return target;
}

/**
 * Whether a TEMP trigger may fire on the `main` table `name`. TEMP triggers record only the bare
 * table name, whatever schema their target is in, so each one of that name (`tbl_name`, ASCII case
 * folded) counts unless its stored header names a schema explicitly and that schema is an attached
 * or temporary database, never `main`. An unqualified target can be reattached to `main` by a
 * later schema change (SQLite's CREATE TRIGGER, section 7), so it counts, as does any header the
 * scanner cannot read with certainty. Every candidate is examined; an exempt one never ends the
 * scan early. Issues one bounded `temp.sqlite_schema` read, then `PRAGMA database_list` at most
 * once, only when a qualified candidate needs it.
 *
 * `maxStoredBytes` (the 1B.2d.2 structure inspection only): each stored header crosses the
 * statement boundary only when it is text of at most that many stored bytes; any other is read as
 * `NULL`, which counts. Without it the statement is exactly the one 1B.2a issues.
 */
export async function temporaryTriggerTargetsMain(
	query: InspectionQuery,
	name: string,
	maxStoredBytes?: number,
): Promise<boolean> {
	const sql =
		maxStoredBytes === undefined
			? "sql"
			: `CASE WHEN typeof(sql) = 'text' AND octet_length(sql) <= ${Math.trunc(maxStoredBytes)} THEN sql END AS sql`;
	const temporary = await query(
		`SELECT ${sql} FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE`,
		[name],
	);
	let elsewhere: ReadonlySet<string> | undefined;
	for (const trigger of temporary) {
		const target = triggerTarget(trigger.sql);
		if (target?.schema === undefined || fold(target.table) !== fold(name)) return true;
		// The databases other than `main` (sequence 0, whatever its name), as SQLite names them.
		elsewhere ??= new Set(
			(await query("PRAGMA database_list", []))
				.filter((database) => integer(database.seq) !== 0)
				.map((database) => (typeof database.name === "string" ? fold(database.name) : "")),
		);
		const schema = fold(target.schema);
		if (schema === "main" || !elsewhere.has(schema)) return true;
	}
	return false;
}
