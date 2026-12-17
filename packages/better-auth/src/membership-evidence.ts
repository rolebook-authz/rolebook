import { Buffer } from "node:buffer";
import { types } from "node:util";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { QueryExecutor } from "./directory.js";
/**
 * Internal (no package export): fresh membership evidence for the application tenancy modes.
 *
 * This is the raw data reader of increment 1A. It answers what the user and membership rows say
 * right now, through the executor the caller supplies, and nothing more: it is never final
 * authorization. A later increment binds the evidence to durable enrollment before any access is
 * decided from it.
 *
 * Two modes, both over Better Auth's own resolved `user` table and user ID column:
 *
 * - `single`: one pinned tenant. A subject is a member when exactly one user row has exactly that
 *   ID. No organization or member table is read. A foreign tenant has no evidence and runs no query.
 * - `membership-table`: an application table with explicitly declared tenant, subject (the Better
 *   Auth user ID) and tenure columns. Tenure is the membership incarnation: a permanent removal and
 *   a later rejoin must carry a new, never reused value.
 *
 * Both modes take an optional user incarnation column (for reusable account IDs) and an optional
 * exact eligibility check on each participating row (text or boolean equality, time independent).
 * No role column is read.
 *
 * The sources are the configured application tables of the database itself: on SQLite each is read
 * from the `main` schema, so a temporary or attached table of the same name is never a source (an
 * unqualified name would find a temporary one first, or an attached one when `main` has none), and
 * a table missing from `main` is a database error. The captured SQLite schema stays `null`.
 *
 * Fail closed: every candidate row is read before any eligibility check, so a duplicate, including
 * a second row that only a case-insensitive or otherwise non-exact collation matched, admits
 * nobody. Every value is compared exactly in application code, and only when the database reports
 * the expected SQL type in the same row:
 *
 * - SQLite: text must have the `text` storage class. It is read as the hex of its stored bytes and
 *   decoded strictly in the database's text encoding, so distinct stored values never collapse into
 *   one string: invalid UTF is no evidence, while a valid U+FFFD, a leading byte order mark, an
 *   embedded NUL and the empty string are kept exactly. The encoding is inferred in the same
 *   statement from the bytes of a constant, `hex(CAST('A' AS BLOB))` (`41`, `4100` or `0041` for
 *   UTF-8, UTF-16le or UTF-16be), the same conversion the values go through; no table, view or
 *   pragma relation is read for it, so a table named `pragma_encoding` cannot shadow it. Any other
 *   result is no evidence. A boolean must be the `integer` 0 or 1.
 * - PostgreSQL: identifiers matched by the query (tenant, subject, user ID) are read back as their
 *   `text` output and must equal the input exactly. Incarnations and text eligibility values must
 *   be declared `text` or `varchar`, and a boolean `bool` (`pg_typeof` in the same row), so a
 *   driver-decoded `json`, `jsonb` or numeric value never passes for one. The supported contract
 *   is a UTF8 server and a UTF8 client encoding. The driver always decodes UTF-8, so under another
 *   client encoding (`SET client_encoding TO LATIN1`) distinct valid values such as `café` and
 *   `cafè` both arrive as `caf\uFFFD`, and a `SQL_ASCII` server does not validate stored bytes.
 *   Some other server encodings can carry many values through a UTF8 client intact, but that is
 *   not verified here and is not supported. Every statement that reads evidence projects
 *   `current_setting('server_encoding')` and `pg_client_encoding()` (the canonical name: `UTF8`
 *   for each of its aliases, where `current_setting('client_encoding')` echoes the spelling that
 *   was set, such as `UNICODE`) with its rows, and a sole candidate row is trusted only when both
 *   are exactly `UTF8`. Missing or any other encoding metadata on that row throws
 *   `ConsistencyUnavailableError("dependency_unavailable")` before any of its values is
 *   interpreted: the setting belongs to the connection, not to the data, so it is an unusable
 *   dependency rather than an absence of evidence. No candidate, or a duplicate, is still no
 *   evidence, whatever the encoding: neither is ever trusted.
 *
 * SQLite lookups bind each identifier as one string, a fixed ASCII prefix followed by the
 * unmodified value, and compare the bare column with the value's database-encoded bytes after
 * exactly that prefix (see `SQLITE_LOOKUP`). A driver may drop a leading byte order mark from a
 * bound string (Bun does); behind the prefix nothing is leading, so an ID that starts with one is
 * found exactly.
 *
 * A missing row, a null, an empty incarnation, an unexpected type or any mismatch is no evidence.
 * An eligibility check compares with exact equality, so an explicitly configured empty string
 * matches exactly the empty text and nothing else. Database errors propagate.
 *
 * All columns are referenced through a table alias. SQLite resolves an unknown double-quoted bare
 * identifier as a string literal; a qualified reference to an unknown column is an error instead,
 * so a misnamed column can never read back its own name.
 *
 * Concurrency: one data statement per read. Strict page reads (`purpose: "read"`) take no lock and
 * see one statement snapshot. With `purpose: "write"`, PostgreSQL requires the caller's own
 * SERIALIZABLE transaction on one dedicated connection (as the production adapter uses): the
 * isolation level is checked first, and a weaker one is refused with
 * `ConsistencyUnavailableError("unsupported_isolation")` before any data is read, because under
 * READ COMMITTED a locking read re-checks only the rows of its own snapshot and can miss a
 * concurrently inserted duplicate. The data statement then takes `FOR SHARE` on each
 * participating row (the membership row and the user row), which blocks their update or deletion
 * until the caller's transaction ends. A conflicting concurrent change makes PostgreSQL raise a
 * serialization failure (SQLSTATE 40001), which propagates: the transaction's owner retries the
 * whole transaction. The check cannot prove that the executor is one dedicated transaction
 * connection; that remains the caller's obligation. A row lock does not prevent a concurrent
 * insertion of a duplicate, which needs a unique key on the table. SQLite takes no row locks: a
 * write relies on the caller's write transaction.
 */
import { RolebookConfigurationError } from "./errors.js";
import { quote, sqlName, type ResolvedBetterAuthTables } from "./tables.js";

/** An exact, time-independent equality check on one column of a participating row. */
export interface EligibilityCheckOptions {
	readonly column: string;
	/** A text or boolean value; the row qualifies only when its value is exactly this (so "" matches only the empty text, never a null). */
	readonly equals: string | boolean;
}

export interface UserEvidenceOptions {
	/** A column of the user table holding the account incarnation, for reusable user IDs. */
	readonly incarnation?: string;
	readonly eligibility?: EligibilityCheckOptions;
}

export interface SingleTenancyEvidenceOptions {
	readonly mode: "single";
	/** The one pinned tenant. */
	readonly tenantId: string;
	readonly user?: UserEvidenceOptions;
}

export interface MembershipTableEvidenceOptions {
	readonly mode: "membership-table";
	readonly membership: {
		/** PostgreSQL only; defaults to the Better Auth tables' schema. */
		readonly schema?: string;
		readonly table: string;
		readonly tenant: string;
		/** The Better Auth user ID of the member. */
		readonly subject: string;
		/** The membership incarnation: new and never reused for each permanent rejoin. */
		readonly tenure: string;
		readonly eligibility?: EligibilityCheckOptions;
	};
	readonly user?: UserEvidenceOptions;
}

export type MembershipEvidenceOptions =
	| SingleTenancyEvidenceOptions
	| MembershipTableEvidenceOptions;

/** Immutable evidence: exactly the identifiers the rows held, as read. Never a permission. */
export type MembershipEvidence =
	| {
			readonly mode: "single";
			readonly tenantId: string;
			readonly userId: string;
			readonly userIncarnation?: string;
	  }
	| {
			readonly mode: "membership-table";
			readonly tenantId: string;
			readonly userId: string;
			readonly membershipIncarnation: string;
			readonly userIncarnation?: string;
	  };

export interface MembershipEvidenceInput {
	readonly executor: QueryExecutor;
	readonly tenantId: string;
	readonly userId: string;
	/** `write` locks the participating rows on PostgreSQL; `read` (strict pages) never locks. */
	readonly purpose: "read" | "write";
}

export interface MembershipEvidenceReader {
	readonly mode: "single" | "membership-table";
	readEvidence(input: MembershipEvidenceInput): Promise<MembershipEvidence | undefined>;
}

export type Dialect = "postgres" | "sqlite";

interface Check {
	readonly column: string;
	readonly equals: string | boolean;
}

export type Row = Readonly<Record<string, unknown>>;

/** One projected value: an SQL expression and the alias it is read back by. */
export interface Column {
	readonly sql: string;
	readonly alias: string;
}

/** A select list: each column as `<sql> AS <alias>`, comma separated. */
export function render(columns: readonly Column[]): string {
	return columns.map((column) => `${column.sql} AS ${column.alias}`).join(", ");
}

export function invalid(message: string): never {
	throw new RolebookConfigurationError("INVALID_OPTIONS", message);
}

/**
 * A frozen null-prototype copy of a plain object's own enumerable data properties, each read once.
 * Unknown keys, accessors, symbols and non-plain objects are refused.
 */
export function capture(
	value: unknown,
	where: string,
	allowed: readonly string[],
): Readonly<Record<string, unknown>> {
	if (types.isProxy(value) || typeof value !== "object" || value === null || Array.isArray(value))
		invalid(`${where} must be a plain object`);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		invalid(`${where} must be a plain object`);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string") invalid(`${where} must have only string keys`);
		if (!allowed.includes(key)) invalid(`${where}.${key} is not a known option`);
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined) continue;
		if (!("value" in descriptor)) invalid(`${where}.${key} must be a data property`);
		if (descriptor.enumerable !== true) invalid(`${where}.${key} must be enumerable`);
		copy[key] = descriptor.value;
	}
	return Object.freeze(copy);
}

export function columnName(value: unknown, where: string): string {
	try {
		return sqlName(value, where);
	} catch (error) {
		if (error instanceof TypeError) invalid(error.message);
		throw error;
	}
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A string with a UTF-8 spelling (no lone surrogate). */
function wellFormedText(value: unknown): value is string {
	return typeof value === "string" && !LONE_SURROGATE.test(value);
}

/** A non-empty well-formed string: the only identifier text read. */
export function wellFormed(value: unknown): value is string {
	return wellFormedText(value) && value.length > 0;
}

export function identifierText(value: unknown, where: string): string {
	if (!wellFormed(value)) invalid(`${where} must be a non-empty, well-formed string`);
	return value;
}

function captureCheck(value: unknown, where: string): Check | undefined {
	if (value === undefined) return undefined;
	const check = capture(value, where, ["column", "equals"]);
	const column = columnName(check.column, `${where}.column`);
	const equals = check.equals;
	// Exact equality: an explicit empty string matches exactly the empty text, never a null.
	if (typeof equals !== "boolean" && !wellFormedText(equals))
		invalid(`${where}.equals must be a boolean or a well-formed string`);
	return Object.freeze({ column, equals });
}

/**
 * The SQL name as the database compares it: SQLite folds ASCII case, a quoted PostgreSQL name is
 * exact (`"id"` and `"ID"` are two columns).
 */
export function nameKey(name: string, dialect: Dialect): string {
	return dialect === "sqlite" ? name.toLowerCase() : name;
}

/** Refuse two options that name the same column of one table, as the dialect compares names. */
function distinct(columns: readonly (string | undefined)[], where: string, dialect: Dialect): void {
	const seen = new Set<string>();
	for (const column of columns) {
		if (column === undefined) continue;
		const key = nameKey(column, dialect);
		if (seen.has(key)) invalid(`${where} names the column "${column}" more than once`);
		seen.add(key);
	}
}

interface CapturedUser {
	readonly incarnation: string | undefined;
	readonly eligibility: Check | undefined;
}

function captureUser(value: unknown, userId: string, dialect: Dialect): CapturedUser {
	if (value === undefined) return { incarnation: undefined, eligibility: undefined };
	const user = capture(value, "user", ["incarnation", "eligibility"]);
	const incarnation =
		user.incarnation === undefined ? undefined : columnName(user.incarnation, "user.incarnation");
	const eligibility = captureCheck(user.eligibility, "user.eligibility");
	distinct([userId, incarnation, eligibility?.column], "user (with the user ID column)", dialect);
	return { incarnation, eligibility };
}

// Scan byte pairs without relying on the regex engine's repetition limit for large blobs.
function isUpperHex(value: string): boolean {
	if ((value.length & 1) !== 0) return false;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if ((code < 0x30 || code > 0x39) && (code < 0x41 || code > 0x46)) return false;
	}
	return true;
}

/**
 * `hex(CAST('A' AS BLOB))` in each SQLite text encoding, and the WHATWG label of that encoding.
 * Exactly these three results are known; anything else, or none, decodes nothing.
 */
const SQLITE_ENCODINGS: ReadonlyMap<string, string> = new Map([
	["41", "utf-8"],
	["4100", "utf-16le"],
	["0041", "utf-16be"],
]);
const decoders = new Map<string, TextDecoder | null>();

/** A strict decoder that keeps a leading byte order mark; `undefined` if the runtime has none. */
function sqliteDecoder(encoding: unknown): TextDecoder | undefined {
	const label = typeof encoding === "string" ? SQLITE_ENCODINGS.get(encoding) : undefined;
	if (label === undefined) return undefined;
	let decoder = decoders.get(label);
	if (decoder === undefined) {
		try {
			decoder = new TextDecoder(label, { fatal: true, ignoreBOM: true });
		} catch {
			decoder = null;
		}
		decoders.set(label, decoder);
	}
	return decoder ?? undefined;
}

/**
 * The stored bytes of a SQLite text value (upper-case hex, as `hex()` renders them) decoded
 * strictly in the database encoding, keeping a leading byte order mark; `undefined` for anything
 * else, including invalid UTF.
 */
function sqliteText(hex: unknown, encoding: unknown): string | undefined {
	if (typeof hex !== "string" || !isUpperHex(hex)) return undefined;
	const decoder = sqliteDecoder(encoding);
	if (decoder === undefined) return undefined;
	try {
		return decoder.decode(Buffer.from(hex, "hex"));
	} catch {
		return undefined;
	}
}

/** The database encoding, read in the same statement as the SQLite text it decodes. */
export const SQLITE_ENCODING = "rb_encoding";
const SQLITE_ENCODING_PROBE = "hex(CAST('A' AS BLOB))";

/** The fixed ASCII prefix of every bound SQLite lookup string. */
const SQLITE_PREFIX = "x";

/**
 * The right-hand side of a SQLite lookup: the bound string is `SQLITE_PREFIX` followed by the
 * value, and this is its database-encoded bytes after exactly the prefix's own encoded bytes, as
 * text.
 *
 * - Bytes, not characters: `substr` on a BLOB counts bytes and keeps every byte, while `substr` on
 *   text would count characters and stop at an embedded NUL, truncating `a\0b`. The prefix's length
 *   is measured the same way (`length` of the encoded constant), so the cut is right in UTF-8 and
 *   in both UTF-16 byte orders.
 * - No affinity: `CASE` has none, so the comparison behaves as with a plain `?` (the bare column's
 *   affinity, if any, applies to this side). A bare `CAST(... AS TEXT)` would carry TEXT affinity
 *   and could convert the other operand. The left column stays bare, so its collation and its
 *   index still decide the match and a collation-equal duplicate is still a candidate.
 */
export const SQLITE_LOOKUP = `CASE WHEN 1 THEN CAST(substr(CAST(? AS BLOB), length(CAST('${SQLITE_PREFIX}' AS BLOB)) + 1) AS TEXT) END`;

/** The one string bound for a SQLite lookup of `value` (see `SQLITE_LOOKUP`). */
export function sqliteLookup(value: string): string {
	return `${SQLITE_PREFIX}${value}`;
}

export const POSTGRES_ISOLATION = "rb_isolation";
/** The PostgreSQL server and client encodings, read in the same statement as the evidence. */
const POSTGRES_SERVER_ENCODING = "rb_server_encoding";
const POSTGRES_CLIENT_ENCODING = "rb_client_encoding";

/**
 * How one value is projected and read back. Each value has an alias; PostgreSQL type checks use
 * `<alias>_typed`.
 *
 * - `identifier`: text matched by the query. PostgreSQL reads its `text` output (so a `uuid` ID
 *   reads back canonically); SQLite requires the `text` storage class.
 * - `text`: an incarnation or text eligibility value; PostgreSQL requires `text` or `varchar`.
 * - `boolean`: PostgreSQL `bool`; SQLite the `integer` 0 or 1.
 */
export type ValueKind = "identifier" | "text" | "boolean";

export function projection(
	dialect: Dialect,
	kind: ValueKind,
	expression: string,
	alias: string,
): Column[] {
	if (dialect === "sqlite") {
		if (kind === "boolean")
			return [
				{
					sql: `CASE WHEN typeof(${expression}) = 'integer' AND ${expression} IN (0, 1) THEN ${expression} END`,
					alias,
				},
			];
		return [
			{
				sql: `CASE typeof(${expression}) WHEN 'text' THEN hex(CAST(${expression} AS BLOB)) END`,
				alias,
			},
		];
	}
	const typeOf = `pg_catalog.pg_typeof(${expression})`;
	if (kind === "boolean")
		return [
			{ sql: expression, alias },
			{ sql: `${typeOf} = 'pg_catalog.bool'::pg_catalog.regtype`, alias: `${alias}_typed` },
		];
	const value = { sql: `${expression}::pg_catalog.text`, alias };
	if (kind === "identifier") return [value];
	return [
		value,
		{
			sql: `${typeOf} IN ('pg_catalog.text'::pg_catalog.regtype, 'pg_catalog.varchar'::pg_catalog.regtype)`,
			alias: `${alias}_typed`,
		},
	];
}

/** The exact string a text value holds, or `undefined` when it is not text of the expected type. */
export function readText(
	row: Row,
	dialect: Dialect,
	kind: ValueKind,
	alias: string,
): string | undefined {
	if (dialect === "sqlite") return sqliteText(row[alias], row[SQLITE_ENCODING]);
	if (kind === "text" && row[`${alias}_typed`] !== true) return undefined;
	const value = row[alias];
	return typeof value === "string" ? value : undefined;
}

function readBoolean(row: Row, dialect: Dialect, alias: string): boolean | undefined {
	const value = row[alias];
	if (dialect === "postgres")
		return row[`${alias}_typed`] === true && typeof value === "boolean" ? value : undefined;
	if (value === 1 || value === 1n) return true;
	if (value === 0 || value === 0n) return false;
	return undefined;
}

function checkProjection(
	dialect: Dialect,
	check: Check,
	expression: string,
	alias: string,
): Column[] {
	return projection(
		dialect,
		typeof check.equals === "boolean" ? "boolean" : "text",
		expression,
		alias,
	);
}

function satisfies(check: Check | undefined, row: Row, dialect: Dialect, alias: string): boolean {
	if (check === undefined) return true;
	if (typeof check.equals === "boolean") return readBoolean(row, dialect, alias) === check.equals;
	return readText(row, dialect, "text", alias) === check.equals;
}

/** An incarnation: exact non-empty text of the expected type, else `undefined`. */
function incarnationText(row: Row, dialect: Dialect, alias: string): string | undefined {
	const value = readText(row, dialect, "text", alias);
	return value === undefined || value.length === 0 ? undefined : value;
}

interface CapturedInput {
	readonly query: QueryExecutor["query"];
	readonly executor: QueryExecutor;
	readonly tenantId: string;
	readonly userId: string;
	readonly purpose: "read" | "write";
}

/** The per-call input, each field read once. Malformed input is a `TypeError`, never evidence. */
function captureInput(value: unknown): CapturedInput {
	if (typeof value !== "object" || value === null)
		throw new TypeError("membership evidence input must be an object");
	const read = (key: string): unknown => {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor !== undefined && !("value" in descriptor))
			throw new TypeError(`membership evidence input.${key} must be a data property`);
		return descriptor?.value;
	};
	const executor = read("executor");
	const query =
		typeof executor === "object" && executor !== null
			? (executor as { readonly query?: unknown }).query
			: undefined;
	if (typeof query !== "function")
		throw new TypeError("membership evidence requires the caller's transaction executor");
	const tenantId = read("tenantId");
	const userId = read("userId");
	const purpose = read("purpose");
	for (const [key, text] of [
		["tenantId", tenantId],
		["userId", userId],
	] as const)
		if (!wellFormed(text))
			throw new TypeError(`membership evidence input.${key} must be a non-empty string`);
	if (purpose !== "read" && purpose !== "write")
		throw new TypeError('membership evidence input.purpose must be "read" or "write"');
	return {
		query: query as QueryExecutor["query"],
		executor: executor as QueryExecutor,
		tenantId: tenantId as string,
		userId: userId as string,
		purpose,
	};
}

const ISOLATION_SQL = `SELECT pg_catalog.current_setting('transaction_isolation') AS ${POSTGRES_ISOLATION}`;

export function requireSerializable(isolation: unknown): void {
	if (isolation !== "serializable") throw new ConsistencyUnavailableError("unsupported_isolation");
}

/**
 * A PostgreSQL candidate row is trusted only when the statement that read it reports a UTF8
 * server and a UTF8 client encoding. Both are canonical names: `server_encoding` is reported as
 * the database's encoding name, and `pg_client_encoding()` names the client encoding `UTF8`
 * however it was spelled when set (`UNICODE`, `utf-8`).
 */
export function requireUtf8(row: Row): void {
	if (row[POSTGRES_SERVER_ENCODING] !== "UTF8" || row[POSTGRES_CLIENT_ENCODING] !== "UTF8")
		throw new ConsistencyUnavailableError("dependency_unavailable");
}

/**
 * The one row a lookup must find, or `undefined` for none, several or a non-object. On PostgreSQL
 * that row must report UTF8 server and client encodings, else the read throws. A PostgreSQL write
 * first verifies, on the same executor, that the caller's transaction is SERIALIZABLE, and the
 * locking statement reports the isolation again with its row.
 */
async function soleRow(
	input: CapturedInput,
	dialect: Dialect,
	sql: string,
	values: readonly unknown[],
): Promise<Row | undefined> {
	const locking = dialect === "postgres" && input.purpose === "write";
	if (locking) {
		const result = await input.query.call(input.executor, ISOLATION_SQL, []);
		const rows: unknown = result?.rows;
		requireSerializable(
			Array.isArray(rows) && rows.length === 1
				? (rows[0] as Row | undefined)?.[POSTGRES_ISOLATION]
				: undefined,
		);
	}
	const result = await input.query.call(input.executor, sql, values);
	const rows: unknown = result?.rows;
	if (!Array.isArray(rows) || rows.length !== 1) return undefined;
	const row: unknown = rows[0];
	if (typeof row !== "object" || row === null) return undefined;
	if (dialect === "postgres") requireUtf8(row as Row);
	if (locking) requireSerializable((row as Row)[POSTGRES_ISOLATION]);
	return row as Row;
}

/**
 * The statement-level columns: the SQLite text encoding, or the PostgreSQL server and client
 * encodings and, for a write, the isolation.
 */
export function statementColumns(dialect: Dialect, locking: boolean): Column[] {
	if (dialect === "sqlite") return [{ sql: SQLITE_ENCODING_PROBE, alias: SQLITE_ENCODING }];
	return [
		{ sql: "pg_catalog.current_setting('server_encoding')", alias: POSTGRES_SERVER_ENCODING },
		{ sql: "pg_catalog.pg_client_encoding()::pg_catalog.text", alias: POSTGRES_CLIENT_ENCODING },
		...(locking
			? [{ sql: "pg_catalog.current_setting('transaction_isolation')", alias: POSTGRES_ISOLATION }]
			: []),
	];
}

/**
 * Lookup parameters in statement order: each `param` call binds one value (as given on PostgreSQL,
 * prefixed on SQLite) and returns its placeholder (PostgreSQL's next numbered parameter, or one
 * SQLite `SQLITE_LOOKUP`).
 */
export function binder(dialect: Dialect): {
	readonly values: readonly string[];
	param(value: string): string;
} {
	const values: string[] = [];
	return {
		values,
		param(value) {
			if (dialect === "postgres") {
				values.push(value);
				return `$${values.length}`;
			}
			values.push(sqliteLookup(value));
			return SQLITE_LOOKUP;
		},
	};
}

/** An eligibility check as captured configuration data. */
export interface EligibilityConfiguration {
	readonly column: string;
	readonly equals: string | boolean;
}

/**
 * The captured source configuration as plain frozen data: everything that decides which rows are
 * evidence. Optional parts are `null`, never absent.
 */
export interface SourceConfiguration {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	readonly tenantId: string | null;
	readonly user: {
		readonly schema: string | null;
		readonly table: string;
		readonly id: string;
		readonly incarnation: string | null;
		readonly eligibility: EligibilityConfiguration | null;
	};
	readonly membership: {
		readonly schema: string | null;
		readonly table: string;
		readonly tenant: string;
		readonly subject: string;
		readonly tenure: string;
		readonly eligibility: EligibilityConfiguration | null;
	} | null;
}

/**
 * Internal: the evidence source behind the reader, for a caller that composes the candidate
 * statement into a larger one (the binding verifier). `candidates` is exactly the reader's own
 * statement for one tenant and user, with its statement-level columns; `interpret` is exactly the
 * reader's check of the one candidate row (encodings and isolation are the caller's to check).
 */
export interface MembershipEvidenceSource {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/** The pinned tenant of single mode. */
	readonly pinnedTenantId: string | undefined;
	readonly configuration: SourceConfiguration;
	/**
	 * The source relations as captured: each table as quoted SQL and its key columns as names, for a
	 * caller that locks their rows in its own order.
	 */
	readonly relations: {
		readonly user: { readonly table: string; readonly id: string };
		readonly membership:
			| { readonly table: string; readonly tenant: string; readonly subject: string }
			| undefined;
	};
	candidates(
		tenantId: string,
		userId: string,
		param: (value: string) => string,
		locking: boolean,
	): { readonly sql: string; readonly columns: readonly Column[] };
	interpret(row: Row, tenantId: string, userId: string): MembershipEvidence | undefined;
}

/** The only parts of the resolved Better Auth tables the evidence reads, captured once. */
interface UserMapping {
	readonly schema: string | undefined;
	readonly user: string;
	readonly userId: string;
}

/**
 * The dialect and the user mapping, each an own data property read exactly once and validated.
 * Every later use (SQL, collision checks, canonical configuration, ledger defaults) reads this
 * capture, never the caller's objects again, so a later change to them changes nothing.
 */
function captureContext(context: unknown): {
	readonly dialect: Dialect;
	readonly tables: UserMapping;
} {
	const read = (value: unknown, key: string, where: string): unknown => {
		if (types.isProxy(value) || typeof value !== "object" || value === null)
			invalid(`${where} must be an object`);
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || !("value" in descriptor))
			invalid(`${where}.${key} must be an own data property`);
		return descriptor.value;
	};
	const dialect = read(context, "dialect", "membership evidence context");
	if (dialect !== "postgres" && dialect !== "sqlite")
		invalid('membership evidence dialect must be "postgres" or "sqlite"');
	const resolved = read(context, "tables", "membership evidence context");
	const schemaValue = read(resolved, "schema", "betterAuthTables");
	const schema =
		schemaValue === undefined ? undefined : columnName(schemaValue, "betterAuthTables.schema");
	if (dialect === "sqlite" && schema !== undefined)
		invalid("betterAuthTables.schema is PostgreSQL only");
	const tables = Object.freeze({
		schema,
		user: columnName(read(resolved, "user", "betterAuthTables"), "betterAuthTables.user"),
		userId: columnName(read(resolved, "userId", "betterAuthTables"), "betterAuthTables.userId"),
	});
	return { dialect, tables };
}

const frozenSource = (source: MembershipEvidenceSource): MembershipEvidenceSource =>
	Object.freeze(source);

const eligibilityData = (check: Check | undefined): EligibilityConfiguration | null =>
	check === undefined ? null : Object.freeze({ column: check.column, equals: check.equals });

/**
 * Capture and validate the evidence source configuration once, against the resolved Better Auth
 * tables. The source holds no executor.
 */
export function createMembershipEvidenceSource(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipEvidenceSource {
	const { tables, dialect } = captureContext(context);
	const root = capture(options, "tenancy", ["mode", "tenantId", "membership", "user"]);
	const user = captureUser(root.user, tables.userId, dialect);
	/**
	 * A source relation. PostgreSQL: in its captured schema, or unqualified. SQLite: always in the
	 * database's own `main` schema (the captured schema stays `null`), never a temporary or attached
	 * relation of the same name, which an unqualified name would find first (temp) or instead (an
	 * attached one, when `main` has none).
	 */
	const table = (schema: string | undefined, name: string) =>
		dialect === "sqlite"
			? `main.${quote(name)}`
			: schema === undefined
				? quote(name)
				: `${quote(schema)}.${quote(name)}`;
	const u = (column: string) => `u.${quote(column)}`;
	/** SQLite takes no row locks: a write relies on the caller's write transaction. */
	const locks = (locking: boolean) => locking && dialect === "postgres";
	const userColumns = [
		...projection(dialect, "identifier", u(tables.userId), "u_id"),
		...(user.incarnation === undefined
			? []
			: projection(dialect, "text", u(user.incarnation), "u_incarnation")),
		...(user.eligibility === undefined
			? []
			: checkProjection(dialect, user.eligibility, u(user.eligibility.column), "u_eligible")),
	];
	const userRelation = Object.freeze({
		table: table(tables.schema, tables.user),
		id: tables.userId,
	});
	const userData = Object.freeze({
		schema: tables.schema ?? null,
		table: tables.user,
		id: tables.userId,
		incarnation: user.incarnation ?? null,
		eligibility: eligibilityData(user.eligibility),
	});

	/** The user row's part of the evidence, or `undefined` when it cannot admit. */
	const readUser = (
		row: Row,
		userId: string,
	): { readonly userIncarnation?: string } | undefined => {
		if (readText(row, dialect, "identifier", "u_id") !== userId) return undefined;
		if (!satisfies(user.eligibility, row, dialect, "u_eligible")) return undefined;
		if (user.incarnation === undefined) return {};
		const userIncarnation = incarnationText(row, dialect, "u_incarnation");
		return userIncarnation === undefined ? undefined : { userIncarnation };
	};

	if (root.mode === "single") {
		if (root.membership !== undefined) invalid("tenancy.membership is not used in single mode");
		const pinned = identifierText(root.tenantId, "tenancy.tenantId");
		return frozenSource({
			dialect,
			mode: "single",
			pinnedTenantId: pinned,
			relations: Object.freeze({ user: userRelation, membership: undefined }),
			configuration: Object.freeze({
				dialect,
				mode: "single" as const,
				tenantId: pinned,
				user: userData,
				membership: null,
			}),
			candidates(_tenantId, userId, param, locking) {
				const locked = locks(locking);
				const columns = [...userColumns, ...statementColumns(dialect, locked)];
				return {
					columns,
					sql: `SELECT ${render(columns)}
FROM ${table(tables.schema, tables.user)} AS u
WHERE ${u(tables.userId)} = ${param(userId)}
LIMIT 2${locked ? " FOR SHARE OF u" : ""}`,
				};
			},
			interpret(row, tenantId, userId) {
				if (tenantId !== pinned) return undefined;
				const found = readUser(row, userId);
				if (found === undefined) return undefined;
				return Object.freeze({
					mode: "single" as const,
					tenantId: pinned,
					userId,
					...found,
				});
			},
		});
	}

	if (root.mode !== "membership-table")
		invalid('tenancy.mode must be "single" or "membership-table"');
	if (root.tenantId !== undefined)
		invalid("tenancy.tenantId is only for single mode; a membership table names its tenants");
	const membership = capture(root.membership, "tenancy.membership", [
		"schema",
		"table",
		"tenant",
		"subject",
		"tenure",
		"eligibility",
	]);
	const schema =
		membership.schema === undefined
			? tables.schema
			: columnName(membership.schema, "tenancy.membership.schema");
	if (dialect === "sqlite" && schema !== undefined)
		invalid("tenancy.membership.schema is PostgreSQL only");
	const membershipTable = columnName(membership.table, "tenancy.membership.table");
	if (
		nameKey(schema ?? "", dialect) === nameKey(tables.schema ?? "", dialect) &&
		nameKey(membershipTable, dialect) === nameKey(tables.user, dialect)
	)
		invalid("tenancy.membership.table must not be the Better Auth user table");
	const tenant = columnName(membership.tenant, "tenancy.membership.tenant");
	const subject = columnName(membership.subject, "tenancy.membership.subject");
	const tenure = columnName(membership.tenure, "tenancy.membership.tenure");
	const eligibility = captureCheck(membership.eligibility, "tenancy.membership.eligibility");
	distinct([tenant, subject, tenure, eligibility?.column], "tenancy.membership", dialect);
	const m = (column: string) => `m.${quote(column)}`;
	const membershipColumns = [
		...projection(dialect, "identifier", m(tenant), "m_tenant"),
		...projection(dialect, "identifier", m(subject), "m_subject"),
		...projection(dialect, "text", m(tenure), "m_tenure"),
		...(eligibility === undefined
			? []
			: checkProjection(dialect, eligibility, m(eligibility.column), "m_eligible")),
	];
	return frozenSource({
		dialect,
		mode: "membership-table",
		pinnedTenantId: undefined,
		relations: Object.freeze({
			user: userRelation,
			membership: Object.freeze({ table: table(schema, membershipTable), tenant, subject }),
		}),
		configuration: Object.freeze({
			dialect,
			mode: "membership-table" as const,
			tenantId: null,
			user: userData,
			membership: Object.freeze({
				schema: schema ?? null,
				table: membershipTable,
				tenant,
				subject,
				tenure,
				eligibility: eligibilityData(eligibility),
			}),
		}),
		// Every membership row of (tenant, user) times every user row of that ID: exactly one result
		// row only when each side has exactly one candidate. No eligibility condition filters here.
		candidates(tenantId, userId, param, locking) {
			const locked = locks(locking);
			const columns = [...membershipColumns, ...userColumns, ...statementColumns(dialect, locked)];
			return {
				columns,
				sql: `SELECT ${render(columns)}
FROM ${table(schema, membershipTable)} AS m CROSS JOIN ${table(tables.schema, tables.user)} AS u
WHERE ${m(tenant)} = ${param(tenantId)} AND ${m(subject)} = ${param(userId)} AND ${u(tables.userId)} = ${param(userId)}
LIMIT 2${locked ? " FOR SHARE OF m, u" : ""}`,
			};
		},
		interpret(row, tenantId, userId) {
			if (
				readText(row, dialect, "identifier", "m_tenant") !== tenantId ||
				readText(row, dialect, "identifier", "m_subject") !== userId
			)
				return undefined;
			if (!satisfies(eligibility, row, dialect, "m_eligible")) return undefined;
			const membershipIncarnation = incarnationText(row, dialect, "m_tenure");
			if (membershipIncarnation === undefined) return undefined;
			const found = readUser(row, userId);
			if (found === undefined) return undefined;
			return Object.freeze({
				mode: "membership-table" as const,
				tenantId,
				userId,
				membershipIncarnation,
				...found,
			});
		},
	});
}

/**
 * Build the membership evidence reader. `options` is captured once and validated against the
 * resolved Better Auth tables; the reader holds no executor and reads only the one supplied per
 * call.
 */
export function createMembershipEvidenceReader(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipEvidenceReader {
	const source = createMembershipEvidenceSource(options, context);
	const { dialect } = source;
	return Object.freeze({
		mode: source.mode,
		async readEvidence(value: MembershipEvidenceInput): Promise<MembershipEvidence | undefined> {
			const input = captureInput(value);
			// The pinned tenant is checked before any read: a foreign tenant has no members.
			if (source.mode === "single" && input.tenantId !== source.pinnedTenantId) return undefined;
			const { param, values } = binder(dialect);
			const { sql } = source.candidates(
				input.tenantId,
				input.userId,
				param,
				input.purpose === "write",
			);
			const row = await soleRow(input, dialect, sql, values);
			return row === undefined ? undefined : source.interpret(row, input.tenantId, input.userId);
		},
	});
}
