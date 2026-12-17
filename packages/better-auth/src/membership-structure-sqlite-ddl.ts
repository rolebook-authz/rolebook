/**
 * Internal (no package export): the bounded SQLite DDL reader of the 1B.2d.2 structure inspection
 * (`membership-structure-sqlite.ts`). Pure: it never prepares, runs or evaluates stored SQL, and
 * consumes only text the owner's transaction already read from `main.sqlite_schema`.
 *
 * It recognizes the Rolebook-owned DDL facts the native PRAGMAs omit (CHECK constraints, the
 * actual REFERENCES clauses, declared COLLATE and DEFAULT clauses, and the exact trigger bodies)
 * by comparing token sequences with the audited templates of the supported migrations. It is
 * literal recognition, never an equivalence proof: comments and whitespace are ignored, an
 * unquoted keyword compares with ASCII case folded, and every other token (quoted names, string
 * and numeric literals, punctuation) must match exactly. Anything it cannot read with certainty
 * (an unterminated token, a character outside SQLite's grammar, unbalanced parentheses, or input
 * beyond its budgets) is unreadable, which the caller refuses.
 *
 * The byte budget is the one the caller's SQL boundary enforces (`octet_length(sql) <= 65536`):
 * stored bytes in the database's text encoding, so a UTF-8 declaration of fewer than 65,536
 * characters can still exceed it, and a UTF-16 one holds at most 32,768 code units.
 */

/** The most stored bytes, tokens and parenthesis depth one declaration may use. */
export const DDL_LIMITS = Object.freeze({ bytes: 65_536, tokens: 8_192, depth: 64 });

/** A SQLite database text encoding, as the inspection reads it once per transaction. */
export type SqliteTextEncoding = "utf8" | "utf16le" | "utf16be";

/**
 * Whether `sql` fits `DDL_LIMITS.bytes` when stored in `encoding`: UTF-8 counts its encoded bytes,
 * UTF-16 two bytes per code unit. Every encoding stores at least one byte per code unit, so a
 * longer string never fits whatever it holds.
 */
export function withinByteBudget(sql: string, encoding: SqliteTextEncoding): boolean {
	if (sql.length > DDL_LIMITS.bytes) return false;
	return encoding === "utf8"
		? Buffer.byteLength(sql, "utf8") <= DDL_LIMITS.bytes
		: sql.length * 2 <= DDL_LIMITS.bytes;
}

/** One token of stored SQL. `word`: unquoted keyword or name; `quoted`: a quoted identifier. */
export interface DdlToken {
	readonly kind: "word" | "quoted" | "string" | "blob" | "number" | "punct";
	readonly text: string;
}

/** SQLite's identifier characters: ASCII letters, `_` and every non-ASCII code unit; then digits and `$`. */
const identifierStart = (code: number) =>
	(code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code >= 0x80;
const identifierPart = (code: number) =>
	identifierStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x24;
const digit = (code: number) => code >= 0x30 && code <= 0x39;
/** SQLite's whitespace: space, tab, newline, form feed and carriage return. */
const space = (code: number) =>
	code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
const BOM = 0xfeff;
/** Operators, longest first. */
const PUNCTUATION = [
	"<<",
	">>",
	"<=",
	">=",
	"==",
	"!=",
	"<>",
	"||",
	"->>",
	"->",
	"(",
	")",
	",",
	";",
	".",
	"=",
	"<",
	">",
	"+",
	"-",
	"*",
	"/",
	"%",
	"&",
	"|",
	"~",
].sort((left, right) => right.length - left.length);

/** ASCII-only case folding, as SQLite folds keywords and identifiers. */
export function foldAscii(text: string): string {
	return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * The tokens of `sql`, or `undefined` when it cannot be read with certainty: not a string, NUL,
 * an unterminated comment, string or quoted name, a character outside the grammar, unbalanced
 * parentheses, or more than `DDL_LIMITS` stored bytes (in `encoding`, UTF-8 unless given),
 * tokens or nesting levels.
 */
export function tokenizeSqlite(
	sql: unknown,
	encoding: SqliteTextEncoding = "utf8",
): readonly DdlToken[] | undefined {
	if (typeof sql !== "string" || !withinByteBudget(sql, encoding) || sql.includes("\0"))
		return undefined;
	const tokens: DdlToken[] = [];
	let depth = 0;
	let at = 0;
	const push = (token: DdlToken): boolean => {
		tokens.push(token);
		return tokens.length <= DDL_LIMITS.tokens;
	};
	while (at < sql.length) {
		const code = sql.charCodeAt(at);
		if (space(code) || code === BOM) {
			at++;
			continue;
		}
		if (code === 0x2d && sql.charCodeAt(at + 1) === 0x2d) {
			const end = sql.indexOf("\n", at + 2);
			at = end < 0 ? sql.length : end + 1;
			continue;
		}
		if (code === 0x2f && sql.charCodeAt(at + 1) === 0x2a) {
			const end = sql.indexOf("*/", at + 2);
			if (end < 0) return undefined;
			at = end + 2;
			continue;
		}
		// Quoted forms: "name", `name`, [name] and 'string' (doubled closing quotes escape).
		const close =
			code === 0x22 ? '"' : code === 0x60 ? "`" : code === 0x27 ? "'" : code === 0x5b ? "]" : "";
		if (close !== "") {
			let text = "";
			let from = at + 1;
			for (;;) {
				const end = sql.indexOf(close, from);
				if (end < 0) return undefined;
				text += sql.slice(from, end);
				if (close !== "]" && sql.charAt(end + 1) === close) {
					text += close;
					from = end + 2;
				} else {
					at = end + 1;
					break;
				}
			}
			if (!push({ kind: close === "'" ? "string" : "quoted", text })) return undefined;
			continue;
		}
		// Blob literal X'..'.
		if ((code === 0x58 || code === 0x78) && sql.charCodeAt(at + 1) === 0x27) {
			const end = sql.indexOf("'", at + 2);
			if (end < 0) return undefined;
			if (!push({ kind: "blob", text: foldAscii(sql.slice(at + 2, end)) })) return undefined;
			at = end + 1;
			continue;
		}
		if (identifierStart(code)) {
			const start = at;
			while (at < sql.length && identifierPart(sql.charCodeAt(at))) at++;
			if (!push({ kind: "word", text: sql.slice(start, at) })) return undefined;
			continue;
		}
		if (digit(code) || (code === 0x2e && digit(sql.charCodeAt(at + 1)))) {
			const start = at;
			if (code === 0x30 && (sql.charAt(at + 1) === "x" || sql.charAt(at + 1) === "X")) {
				at += 2;
				while (at < sql.length && /[0-9A-Fa-f]/.test(sql.charAt(at))) at++;
			} else {
				while (at < sql.length && (digit(sql.charCodeAt(at)) || sql.charAt(at) === "_")) at++;
				if (sql.charAt(at) === ".") {
					at++;
					while (at < sql.length && digit(sql.charCodeAt(at))) at++;
				}
				if (sql.charAt(at) === "e" || sql.charAt(at) === "E") {
					at++;
					if (sql.charAt(at) === "+" || sql.charAt(at) === "-") at++;
					if (!digit(sql.charCodeAt(at))) return undefined;
					while (at < sql.length && digit(sql.charCodeAt(at))) at++;
				}
			}
			// A number running into a name (`1abc`) is not a token SQLite reads.
			if (at < sql.length && identifierPart(sql.charCodeAt(at))) return undefined;
			if (!push({ kind: "number", text: sql.slice(start, at) })) return undefined;
			continue;
		}
		const punct = PUNCTUATION.find((candidate) => sql.startsWith(candidate, at));
		if (punct === undefined) return undefined;
		if (punct === "(" && ++depth > DDL_LIMITS.depth) return undefined;
		if (punct === ")" && --depth < 0) return undefined;
		if (!push({ kind: "punct", text: punct })) return undefined;
		at += punct.length;
	}
	return depth === 0 ? tokens : undefined;
}

/** Token equality: unquoted words compare ASCII case-folded, everything else exactly. */
function same(left: DdlToken, right: DdlToken): boolean {
	if (left.kind !== right.kind) return false;
	return left.kind === "word"
		? foldAscii(left.text) === foldAscii(right.text)
		: left.text === right.text;
}

function sameSequence(left: readonly DdlToken[], right: readonly DdlToken[]): boolean {
	return (
		left.length === right.length && left.every((token, at) => same(token, right[at] as DdlToken))
	);
}

/** A canonical key of a token sequence, for multiset comparison. */
function key(tokens: readonly DdlToken[]): string {
	return JSON.stringify(
		tokens.map((token) => [token.kind, token.kind === "word" ? foldAscii(token.text) : token.text]),
	);
}

const isWord = (token: DdlToken | undefined, ...words: string[]) =>
	token?.kind === "word" && words.includes(foldAscii(token.text));

/**
 * Whether a stored trigger's SQL is exactly the expected template: the complete statement, header
 * through `END`, token for token.
 */
export function triggerDdlMatches(
	actual: unknown,
	expected: string,
	encoding: SqliteTextEncoding = "utf8",
): boolean {
	const found = tokenizeSqlite(actual, encoding);
	const wanted = tokenizeSqlite(expected);
	return found !== undefined && wanted !== undefined && sameSequence(found, wanted);
}

/**
 * The class of a DDL difference, in the inspection's evaluation order: `relation` (header,
 * table options or an unreadable declaration), then `column` (a column added, missing, retyped
 * or with other nullability), `collation`, `default`, `primary_key`, `index` (UNIQUE),
 * `foreign_key` (REFERENCES / FOREIGN KEY) and `check`.
 */
export type DdlDifference =
	| "relation"
	| "column"
	| "collation"
	| "default"
	| "primary_key"
	| "index"
	| "foreign_key"
	| "check";

const DIFFERENCE_ORDER: readonly DdlDifference[] = [
	"relation",
	"column",
	"collation",
	"default",
	"primary_key",
	"index",
	"foreign_key",
	"check",
];

/** Keywords that begin a column constraint. */
const COLUMN_CLAUSES = [
	"constraint",
	"primary",
	"not",
	"null",
	"unique",
	"check",
	"default",
	"collate",
	"references",
	"generated",
	"as",
];

/** The parsed outline of one `CREATE TABLE` declaration. */
interface TableOutline {
	readonly name: DdlToken;
	/** Folded column name -> its clauses, each tagged with its class. */
	readonly columns: ReadonlyMap<string, readonly (readonly [DdlDifference, string])[]>;
	readonly constraints: readonly (readonly [DdlDifference, string])[];
	readonly options: string;
	/** Folded column name -> the tokens of its definition after the name, in declaration order. */
	readonly definitions: ReadonlyMap<string, readonly DdlToken[]>;
	/** The tokens of each table constraint. */
	readonly constraintTokens: readonly (readonly DdlToken[])[];
	readonly optionTokens: readonly DdlToken[];
}

/** Split `tokens` at depth-0 commas. */
function splitTopLevel(tokens: readonly DdlToken[]): DdlToken[][] {
	const items: DdlToken[][] = [[]];
	let depth = 0;
	for (const token of tokens) {
		if (token.kind === "punct" && token.text === "(") depth++;
		if (token.kind === "punct" && token.text === ")") depth--;
		if (depth === 0 && token.kind === "punct" && token.text === ",") items.push([]);
		else (items[items.length - 1] as DdlToken[]).push(token);
	}
	return items;
}

/** The class of a clause that begins with `first` (after any `CONSTRAINT name`). */
function clauseClass(first: DdlToken | undefined): DdlDifference {
	if (isWord(first, "primary")) return "primary_key";
	if (isWord(first, "unique")) return "index";
	if (isWord(first, "check")) return "check";
	if (isWord(first, "references", "foreign")) return "foreign_key";
	if (isWord(first, "default")) return "default";
	if (isWord(first, "collate")) return "collation";
	return "column";
}

/**
 * Split one column definition after its name into depth-0 clauses: the declared type, then each
 * constraint. A clause ends at the next depth-0 clause keyword, except within REFERENCES
 * (`NOT DEFERRABLE`, `SET NULL`, `SET DEFAULT`) and directly after `DEFAULT <value>` (never after
 * `ON DELETE/UPDATE SET DEFAULT`).
 */
function splitColumnClauses(tokens: readonly DdlToken[]): DdlToken[][] {
	const clauses: DdlToken[][] = [[]];
	let depth = 0;
	let inReferences = false;
	for (let at = 0; at < tokens.length; at++) {
		const token = tokens[at] as DdlToken;
		const previous = tokens[at - 1];
		const current = clauses[clauses.length - 1] as DdlToken[];
		const startsClause =
			depth === 0 &&
			token.kind === "word" &&
			COLUMN_CLAUSES.includes(foldAscii(token.text)) &&
			// `NOT NULL` starts a clause; `NOT DEFERRABLE` continues REFERENCES.
			!(inReferences && isWord(token, "not") && isWord(tokens[at + 1], "deferrable")) &&
			!(inReferences && isWord(previous, "set")) &&
			!(isWord(previous, "default") && !isWord(tokens[at - 2], "set")) &&
			// The name after CONSTRAINT and the null after NOT belong to their clause.
			!isWord(previous, "constraint") &&
			!(isWord(token, "null") && isWord(previous, "not"));
		if (startsClause && !(current.length === 1 && isWord(current[0], "constraint"))) {
			if (current.length > 0 && !(current.length === 2 && isWord(current[0], "constraint")))
				clauses.push([]);
			inReferences = isWord(token, "references");
		}
		if (token.kind === "punct" && token.text === "(") depth++;
		if (token.kind === "punct" && token.text === ")") depth--;
		(clauses[clauses.length - 1] as DdlToken[]).push(token);
	}
	return clauses.filter((clause) => clause.length > 0);
}

/** Tagged clause keys of one column definition. */
function columnClauses(tokens: readonly DdlToken[]): (readonly [DdlDifference, string])[] {
	return splitColumnClauses(tokens).map((clause, index) => {
		const body = isWord(clause[0], "constraint") ? clause.slice(2) : clause;
		// The first clause is the declared type (possibly empty), unless it is a constraint.
		const kind =
			index === 0 && !COLUMN_CLAUSES.includes(foldAscii(clause[0]?.text ?? ""))
				? "column"
				: clauseClass(body[0]);
		return [kind, key(clause)] as const;
	});
}

/** The outline of a `CREATE TABLE` declaration, or `undefined` when it is not one. */
function outline(sql: unknown, encoding: SqliteTextEncoding = "utf8"): TableOutline | undefined {
	const tokens = tokenizeSqlite(sql, encoding);
	if (tokens === undefined) return undefined;
	if (!isWord(tokens[0], "create") || !isWord(tokens[1], "table")) return undefined;
	const name = tokens[2];
	if (name === undefined || (name.kind !== "word" && name.kind !== "quoted")) return undefined;
	const open = tokens[3];
	if (open?.kind !== "punct" || open.text !== "(") return undefined;
	// The matching close parenthesis.
	let depth = 0;
	let close = -1;
	for (let at = 3; at < tokens.length; at++) {
		const token = tokens[at] as DdlToken;
		if (token.kind === "punct" && token.text === "(") depth++;
		if (token.kind === "punct" && token.text === ")" && --depth === 0) {
			close = at;
			break;
		}
	}
	if (close < 0) return undefined;
	const columns = new Map<string, (readonly [DdlDifference, string])[]>();
	const definitions = new Map<string, readonly DdlToken[]>();
	const constraints: (readonly [DdlDifference, string])[] = [];
	const constraintTokens: (readonly DdlToken[])[] = [];
	for (const item of splitTopLevel(tokens.slice(4, close))) {
		const first = item[0];
		if (first === undefined) return undefined;
		if (isWord(first, "constraint", "primary", "unique", "check", "foreign")) {
			const body = isWord(first, "constraint") ? item.slice(2) : item;
			constraints.push([clauseClass(body[0]), key(item)]);
			constraintTokens.push(body);
			continue;
		}
		if (first.kind !== "word" && first.kind !== "quoted" && first.kind !== "string")
			return undefined;
		const column = foldAscii(first.text);
		if (columns.has(column)) return undefined;
		columns.set(column, columnClauses(item.slice(1)));
		definitions.set(column, item.slice(1));
	}
	const optionTokens = tokens.slice(close + 1);
	return {
		name,
		columns,
		constraints,
		options: key(optionTokens),
		definitions,
		constraintTokens,
		optionTokens,
	};
}

/** Multiset equality of tagged clauses restricted to one class. */
function sameClass(
	left: readonly (readonly [DdlDifference, string])[],
	right: readonly (readonly [DdlDifference, string])[],
	kind: DdlDifference,
): boolean {
	const count = new Map<string, number>();
	for (const [tag, text] of left) if (tag === kind) count.set(text, (count.get(text) ?? 0) + 1);
	for (const [tag, text] of right) {
		if (tag !== kind) continue;
		const remaining = count.get(text);
		if (remaining === undefined || remaining === 0) return false;
		count.set(text, remaining - 1);
	}
	for (const remaining of count.values()) if (remaining !== 0) return false;
	return true;
}

/**
 * The first difference (in `DdlDifference` order) between a stored `CREATE TABLE` declaration and
 * the expected template, or `undefined` when they declare the same columns (each with the same
 * type and clauses) and the same table constraints, in any order, with the same table options.
 * The table name compares ASCII case-folded whatever its quoting.
 */
export function tableDdlDifference(
	actual: unknown,
	expected: string,
	encoding: SqliteTextEncoding = "utf8",
): DdlDifference | undefined {
	const found = outline(actual, encoding);
	const wanted = outline(expected);
	if (found === undefined || wanted === undefined) return "relation";
	if (
		foldAscii(found.name.text) !== foldAscii(wanted.name.text) ||
		found.options !== wanted.options
	)
		return "relation";
	const names = new Set([...found.columns.keys(), ...wanted.columns.keys()]);
	for (const kind of DIFFERENCE_ORDER) {
		if (kind === "relation") continue;
		if (kind === "column" && found.columns.size !== wanted.columns.size) return "column";
		for (const name of names) {
			const left = found.columns.get(name);
			const right = wanted.columns.get(name);
			if (left === undefined || right === undefined) return "column";
			if (!sameClass(left, right, kind)) return kind;
		}
		if (!sameClass(found.constraints, wanted.constraints, kind)) return kind;
	}
	return undefined;
}

/**
 * The declared facts of chosen columns of a stored `CREATE TABLE`, or `undefined` when it cannot be
 * read with certainty: each chosen column's definition key (its folded name, declared type,
 * COLLATE, DEFAULT, constraint and REFERENCES clauses as tokens), the keys of every table CHECK and
 * of the other table constraints that name a chosen column, and the table options. Declarations of other columns
 * are ignored, so adding one changes nothing here.
 */
export function declaredColumns(
	sql: unknown,
	columns: ReadonlySet<string>,
): readonly string[] | undefined {
	const found = outline(sql);
	if (found === undefined) return undefined;
	const facts: string[] = [];
	for (const name of [...columns].sort()) {
		const definition = found.definitions.get(name);
		if (definition === undefined) return undefined;
		facts.push(JSON.stringify(["column", name, key(definition)]));
	}
	const named = (token: DdlToken) =>
		(token.kind === "word" || token.kind === "quoted") && columns.has(foldAscii(token.text));
	const constraints = found.constraintTokens
		.filter((tokens) => isWord(tokens[0], "check") || tokens.some(named))
		.map((tokens) => JSON.stringify(["constraint", key(tokens)]));
	// Unmapped column CHECKs that name a mapped column or name no column (constant check).
	for (const [column, definition] of found.definitions) {
		if (columns.has(column)) continue;
		const own = (token: DdlToken) =>
			(token.kind === "word" || token.kind === "quoted") && foldAscii(token.text) === column;
		for (const clause of splitColumnClauses(definition)) {
			const body = isWord(clause[0], "constraint") ? clause.slice(2) : clause;
			if (!isWord(body[0], "check")) continue;
			const expr = body.slice(1);
			if (expr.some(named) || !expr.some(own))
				constraints.push(JSON.stringify(["column-check", key(body)]));
		}
	}
	constraints.sort();
	return [...facts, ...constraints, JSON.stringify(["options", found.options])];
}

/**
 * One column of an audited `CREATE TABLE` template as SQLite 3.54.0 reports it in
 * `PRAGMA table_xinfo`: its ASCII-folded name, its declared type in upper case, `notNull` (a
 * `NOT NULL` clause, or any primary-key column of a STRICT table), the literal default as SQLite
 * renders `dflt_value`, and its 1-based primary-key position (`0` outside the key).
 */
export interface SqliteColumnSpec {
	readonly name: string;
	readonly type: string;
	readonly notNull: boolean;
	readonly defaultValue: string | null;
	readonly pk: number;
}

/** A literal DEFAULT value as `dflt_value` renders it, or `undefined` for anything else. */
function literalDefault(tokens: readonly DdlToken[]): string | undefined {
	const [first, second] = tokens;
	if (first?.kind === "number" && tokens.length === 1) return first.text;
	if (first?.kind === "string" && tokens.length === 1)
		return `'${first.text.replaceAll("'", "''")}'`;
	if (
		first?.kind === "punct" &&
		(first.text === "-" || first.text === "+") &&
		second?.kind === "number" &&
		tokens.length === 2
	)
		return `${first.text}${second.text}`;
	return undefined;
}

/** The depth-0 position of the first token for which `test` holds, or `-1`. */
function topLevelIndex(tokens: readonly DdlToken[], test: (at: number) => boolean): number {
	let depth = 0;
	for (let at = 0; at < tokens.length; at++) {
		const token = tokens[at] as DdlToken;
		if (depth === 0 && test(at)) return at;
		if (token.kind === "punct" && token.text === "(") depth++;
		if (token.kind === "punct" && token.text === ")") depth--;
	}
	return -1;
}

/**
 * The `PRAGMA table_xinfo` columns an audited template declares, derived once when the plan is
 * built, or `undefined` when the template uses a form this reader does not derive (a multi-word
 * or parameterized type, an expression default, a primary key declared twice). Never applied to
 * stored SQL: only to the inspection's own templates.
 */
export function sqliteTemplateColumns(ddl: string): readonly SqliteColumnSpec[] | undefined {
	const table = outline(ddl);
	if (table === undefined) return undefined;
	const strict = table.optionTokens.some((token) => isWord(token, "strict"));
	const pk = new Map<string, number>();
	const keyed = (columns: readonly string[]): boolean => {
		if (pk.size > 0) return false;
		columns.forEach((column, at) => pk.set(column, at + 1));
		return pk.size === columns.length;
	};
	for (const body of table.constraintTokens) {
		if (!isWord(body[0], "primary")) continue;
		const open = body.findIndex((token) => token.kind === "punct" && token.text === "(");
		const close = body.findIndex((token) => token.kind === "punct" && token.text === ")");
		if (open < 0 || close < open) return undefined;
		const names = splitTopLevel(body.slice(open + 1, close)).map((item) =>
			item.length === 1 && (item[0]?.kind === "word" || item[0]?.kind === "quoted")
				? foldAscii(item[0].text)
				: "",
		);
		if (names.includes("") || !keyed(names)) return undefined;
	}
	const columns: SqliteColumnSpec[] = [];
	for (const [name, tokens] of table.definitions) {
		const clause = topLevelIndex(
			tokens,
			(at) =>
				(tokens[at] as DdlToken).kind === "word" &&
				COLUMN_CLAUSES.includes(foldAscii((tokens[at] as DdlToken).text)),
		);
		const typeTokens = clause < 0 ? tokens : tokens.slice(0, clause);
		if (typeTokens.length !== 1 || typeTokens[0]?.kind !== "word") return undefined;
		const word = (text: string) => topLevelIndex(tokens, (at) => isWord(tokens[at], text));
		const notNullAt = topLevelIndex(
			tokens,
			(at) => isWord(tokens[at], "not") && isWord(tokens[at + 1], "null"),
		);
		if (word("primary") >= 0 && !keyed([name])) return undefined;
		const defaultAt = word("default");
		let defaultValue: string | null = null;
		if (defaultAt >= 0) {
			const rest = tokens.slice(defaultAt + 1);
			const end = topLevelIndex(
				rest,
				(at) =>
					at > 0 &&
					(rest[at] as DdlToken).kind === "word" &&
					COLUMN_CLAUSES.includes(foldAscii((rest[at] as DdlToken).text)),
			);
			const literal = literalDefault(end < 0 ? rest : rest.slice(0, end));
			if (literal === undefined) return undefined;
			defaultValue = literal;
		}
		columns.push({
			name,
			type: (typeTokens[0] as DdlToken).text.toUpperCase(),
			notNull: notNullAt >= 0,
			defaultValue,
			pk: 0,
		});
	}
	if (pk.size === 0 || [...pk.keys()].some((column) => !table.definitions.has(column)))
		return undefined;
	return columns.map((column) => {
		const position = pk.get(column.name) ?? 0;
		return { ...column, pk: position, notNull: column.notNull || (strict && position > 0) };
	});
}
