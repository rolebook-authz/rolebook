import { Buffer } from "node:buffer";
import { isAbsolute, resolve } from "node:path";
import { QueryUnavailableError } from "./query-errors.js";
import type { SqlRow, SqlValue } from "./sql.js";

/*
 * The message protocol between the worker executor (parent) and its fixed worker module. Every
 * message is one JSON string, so its size is the UTF-8 byte length of that string and is checked
 * before it is sent and before it is parsed. SQL text and bound values only ever travel from the
 * parent to the worker as data; the worker never receives code.
 */

/** Cap for one message in either direction: 2 MiB of UTF-8. */
export const MAX_QUERY_IPC_BYTES = 2 * 1024 * 1024;

/** A per-transaction capability: 128 random bits, lowercase hex. */
const TOKEN_PATTERN = /^[0-9a-f]{32}$/;
const MAX_FILENAME_LENGTH = 4096;
const MAX_ERROR_MESSAGE_LENGTH = 1024;
// oxlint-disable-next-line no-control-regex -- a filename must not hold C0 controls or DEL.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const SQLITE_CODE = /^SQLITE_[A-Z0-9_]{1,48}$/;
const BIGINT_TEXT = /^-?(0|[1-9][0-9]{0,19})$/;
const BASE64_TEXT = /^[A-Za-z0-9+/]*={0,2}$/;

export function utf8Length(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Whether a JSON message string fits the cap. A UTF-16 unit is never fewer than one UTF-8 byte. */
export function withinIpcCap(text: string): boolean {
	return text.length <= MAX_QUERY_IPC_BYTES && utf8Length(text) <= MAX_QUERY_IPC_BYTES;
}

/**
 * An absolute local file path in canonical form: no URI, no `:memory:` or empty (temporary)
 * database, no relative path, no `.`/`..` or repeated separators, no UNC or `//` network root, and
 * no control characters or surrounding whitespace (bun:sqlite trims the filename).
 */
export function isQueryDatabaseFilename(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_FILENAME_LENGTH &&
		value.trim() === value &&
		!CONTROL_CHARACTER.test(value) &&
		!/^file:/i.test(value) &&
		!value.startsWith("//") &&
		!value.startsWith("\\\\") &&
		isAbsolute(value) &&
		resolve(value) === value
	);
}

export function isQueryToken(value: unknown): value is string {
	return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/** A bound or returned value as JSON: special numbers, integers and bytes are tagged. */
export type EncodedSqlValue =
	| null
	| string
	| number
	| readonly ["f", "Infinity" | "-Infinity" | "NaN" | "-0"]
	| readonly ["i", string]
	| readonly ["u", string];

export function encodeSqlValue(value: unknown): EncodedSqlValue {
	if (value === null || typeof value === "string") return value;
	if (typeof value === "number") {
		if (Number.isNaN(value)) return ["f", "NaN"];
		if (value === Number.POSITIVE_INFINITY) return ["f", "Infinity"];
		if (value === Number.NEGATIVE_INFINITY) return ["f", "-Infinity"];
		if (Object.is(value, -0)) return ["f", "-0"];
		return value;
	}
	if (typeof value === "bigint") return ["i", value.toString()];
	if (value instanceof Uint8Array) {
		return ["u", Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64")];
	}
	throw new TypeError("SQLite values must be strings, numbers, bigints, Uint8Arrays, or null");
}

const SPECIAL_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
	Infinity: Number.POSITIVE_INFINITY,
	"-Infinity": Number.NEGATIVE_INFINITY,
	NaN: Number.NaN,
	"-0": -0,
});

const INVALID = Symbol("invalid");

function decodeSqlValue(value: unknown): SqlValue | typeof INVALID {
	if (value === null || typeof value === "string") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : INVALID;
	if (!Array.isArray(value) || value.length !== 2) return INVALID;
	const [tag, text] = value as [unknown, unknown];
	if (typeof text !== "string") return INVALID;
	if (tag === "f" && Object.hasOwn(SPECIAL_NUMBERS, text)) return SPECIAL_NUMBERS[text] ?? INVALID;
	if (tag === "i" && BIGINT_TEXT.test(text)) return BigInt(text);
	if (tag === "u" && text.length % 4 === 0 && BASE64_TEXT.test(text)) {
		return new Uint8Array(Buffer.from(text, "base64"));
	}
	return INVALID;
}

function decodeValues(value: unknown): SqlValue[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const values: SqlValue[] = [];
	for (const item of value) {
		const decoded = decodeSqlValue(item);
		if (decoded === INVALID) return undefined;
		values.push(decoded);
	}
	return values;
}

export type QueryTransactionMode = "immediate" | "deferred" | "lease";

export type QueryWorkerRequest =
	| { readonly id: number; readonly op: "query"; readonly sql: string; readonly values: SqlValue[] }
	| {
			readonly id: number;
			readonly op: "begin";
			readonly token: string;
			readonly mode: QueryTransactionMode;
	  }
	| {
			readonly id: number;
			readonly op: "tx-query";
			readonly token: string;
			readonly sql: string;
			readonly values: SqlValue[];
	  }
	| { readonly id: number; readonly op: "commit" | "rollback"; readonly token: string };

/** A statement request as the parent builds it, before its values are encoded. */
export type QueryWorkerRequestInput =
	| {
			readonly id: number;
			readonly op: "query";
			readonly sql: string;
			readonly values: readonly unknown[];
	  }
	| {
			readonly id: number;
			readonly op: "begin";
			readonly token: string;
			readonly mode: QueryTransactionMode;
	  }
	| {
			readonly id: number;
			readonly op: "tx-query";
			readonly token: string;
			readonly sql: string;
			readonly values: readonly unknown[];
	  }
	| { readonly id: number; readonly op: "commit" | "rollback"; readonly token: string };

/**
 * Encode a request. An unsupported value is a `TypeError`; a message over the cap is a
 * `QueryUnavailableError`, raised before anything is sent.
 */
export function encodeWorkerRequest(request: QueryWorkerRequestInput): string {
	// Array.from visits holes, so a sparse array fails like any other unsupported value.
	const encoded =
		request.op === "query" || request.op === "tx-query"
			? JSON.stringify({ ...request, values: Array.from(request.values, encodeSqlValue) })
			: JSON.stringify(request);
	if (!withinIpcCap(encoded)) throw new QueryUnavailableError();
	return encoded;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseObject(raw: unknown): Record<string, unknown> | undefined {
	if (typeof raw !== "string" || !withinIpcCap(raw)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: undefined;
}

function validId(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** The worker's strict reading of one request; `undefined` for anything malformed or oversized. */
export function decodeWorkerRequest(raw: unknown): QueryWorkerRequest | undefined {
	const message = parseObject(raw);
	if (!message || !validId(message.id)) return undefined;
	const { id, op } = message;
	if (op === "query" || op === "tx-query") {
		const keys =
			op === "query" ? ["id", "op", "sql", "values"] : ["id", "op", "token", "sql", "values"];
		const values = decodeValues(message.values);
		if (!exactKeys(message, keys) || typeof message.sql !== "string" || !values) return undefined;
		if (op === "query") return { id, op, sql: message.sql, values };
		return isQueryToken(message.token)
			? { id, op, token: message.token, sql: message.sql, values }
			: undefined;
	}
	if (op === "begin") {
		const { mode, token } = message;
		return exactKeys(message, ["id", "op", "token", "mode"]) &&
			isQueryToken(token) &&
			(mode === "immediate" || mode === "deferred" || mode === "lease")
			? { id, op, token, mode }
			: undefined;
	}
	if (op === "commit" || op === "rollback") {
		return exactKeys(message, ["id", "op", "token"]) && isQueryToken(message.token)
			? { id, op, token: message.token }
			: undefined;
	}
	return undefined;
}

/** A driver error as it crosses the boundary: bounded text and the codes the busy retry reads. */
export interface QueryWorkerSqlError {
	readonly type: "sql";
	readonly name: "SQLiteError" | "TypeError" | "RangeError" | "Error";
	readonly message: string;
	readonly code?: string;
	readonly errno?: number;
}

export type QueryWorkerError =
	| QueryWorkerSqlError
	| {
			readonly type: "cleanup";
			readonly original: QueryWorkerSqlError;
			readonly rollback: QueryWorkerSqlError;
	  }
	| { readonly type: "too_large" | "token" | "state" | "protocol" };

const ERROR_NAMES = new Set(["SQLiteError", "TypeError", "RangeError", "Error"]);

/** Capture a thrown driver error without its stack or arbitrary properties. */
export function captureSqlError(error: unknown): QueryWorkerSqlError {
	const source = (error !== null && typeof error === "object" ? error : {}) as {
		readonly name?: unknown;
		readonly message?: unknown;
		readonly code?: unknown;
		readonly errno?: unknown;
	};
	const name =
		typeof source.name === "string" && ERROR_NAMES.has(source.name) ? source.name : "Error";
	const message =
		typeof source.message === "string"
			? source.message.slice(0, MAX_ERROR_MESSAGE_LENGTH)
			: "SQLite statement failed";
	return {
		type: "sql",
		name: name as QueryWorkerSqlError["name"],
		message,
		...(typeof source.code === "string" && SQLITE_CODE.test(source.code)
			? { code: source.code }
			: {}),
		...(Number.isSafeInteger(source.errno) ? { errno: source.errno as number } : {}),
	};
}

/** The rows of one statement, already encoded as JSON arrays by the worker. */
export interface EncodedQueryResult {
	readonly rowCount: number;
	readonly columns: readonly string[];
	readonly rows: readonly string[];
}

export const EMPTY_RESULT: EncodedQueryResult = Object.freeze({
	rowCount: 0,
	columns: Object.freeze([]),
	rows: Object.freeze([]),
});

/** A success response; `undefined` when it would exceed the cap. */
export function encodeSuccess(id: number, result: EncodedQueryResult): string | undefined {
	const encoded = `{"id":${id},"ok":true,"rowCount":${result.rowCount},"columns":${JSON.stringify(result.columns)},"rows":[${result.rows.join(",")}]}`;
	return withinIpcCap(encoded) ? encoded : undefined;
}

export function encodeFailure(
	id: number | null,
	error: QueryWorkerError,
	inTransaction: boolean,
): string {
	return JSON.stringify({ id, ok: false, error, inTransaction });
}

export type QueryWorkerResponse =
	| {
			readonly id: number;
			readonly ok: true;
			readonly rowCount: number;
			readonly rows: readonly SqlRow[];
	  }
	| {
			readonly id: number;
			readonly ok: false;
			readonly error: QueryWorkerError;
			readonly inTransaction: boolean;
	  };

function decodeError(value: unknown): QueryWorkerError | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const error = value as Record<string, unknown>;
	if (error.type === "sql") return decodeSqlError(error);
	if (error.type === "cleanup" && exactKeys(error, ["type", "original", "rollback"])) {
		const original = decodeSqlError(error.original);
		const rollback = decodeSqlError(error.rollback);
		return original && rollback ? { type: "cleanup", original, rollback } : undefined;
	}
	return exactKeys(error, ["type"]) &&
		(error.type === "too_large" ||
			error.type === "token" ||
			error.type === "state" ||
			error.type === "protocol")
		? { type: error.type }
		: undefined;
}

function decodeSqlError(value: unknown): QueryWorkerSqlError | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const error = value as Record<string, unknown>;
	if (error.type !== "sql") return undefined;
	const { name, message, code, errno } = error;
	const keys = ["type", "name", "message"];
	if (code !== undefined) keys.push("code");
	if (errno !== undefined) keys.push("errno");
	if (
		!exactKeys(error, keys) ||
		typeof name !== "string" ||
		!ERROR_NAMES.has(name) ||
		typeof message !== "string" ||
		message.length > MAX_ERROR_MESSAGE_LENGTH ||
		(code !== undefined && (typeof code !== "string" || !SQLITE_CODE.test(code))) ||
		(errno !== undefined && !Number.isSafeInteger(errno))
	)
		return undefined;
	return {
		type: "sql",
		name: name as QueryWorkerSqlError["name"],
		message,
		...(code === undefined ? {} : { code: code as string }),
		...(errno === undefined ? {} : { errno: errno as number }),
	};
}

function decodeRows(columns: unknown, rows: unknown): SqlRow[] | undefined {
	if (!Array.isArray(columns) || !Array.isArray(rows)) return undefined;
	if (!columns.every((column) => typeof column === "string")) return undefined;
	if (new Set(columns).size !== columns.length) return undefined;
	const decoded: SqlRow[] = [];
	for (const row of rows) {
		const values = decodeValues(row);
		if (!values || values.length !== columns.length) return undefined;
		// fromEntries defines own data properties, so a column named __proto__ stays a column.
		decoded.push(Object.fromEntries(columns.map((column, index) => [column, values[index]])));
	}
	return decoded;
}

/** The parent's strict reading of one response; `undefined` for anything malformed or oversized. */
export function decodeWorkerResponse(raw: unknown): QueryWorkerResponse | undefined {
	const message = parseObject(raw);
	if (!message || !validId(message.id)) return undefined;
	const { id } = message;
	if (message.ok === true) {
		const rows = decodeRows(message.columns, message.rows);
		const { rowCount } = message;
		if (
			!exactKeys(message, ["id", "ok", "rowCount", "columns", "rows"]) ||
			!rows ||
			!Number.isSafeInteger(rowCount) ||
			(rowCount as number) < 0
		)
			return undefined;
		return { id, ok: true, rowCount: rowCount as number, rows };
	}
	if (message.ok !== false || !exactKeys(message, ["id", "ok", "error", "inTransaction"]))
		return undefined;
	const error = decodeError(message.error);
	if (!error || typeof message.inTransaction !== "boolean") return undefined;
	return { id, ok: false, error, inTransaction: message.inTransaction };
}

export type QueryWorkerReady =
	| { readonly type: "ready" }
	| { readonly type: "provision_failed"; readonly error: QueryWorkerSqlError | undefined };

export function encodeReady(): string {
	return JSON.stringify({ type: "ready" });
}

/** A provisioning failure: a configuration failure, or a driver error (a busy database). */
export function encodeProvisionFailure(error: QueryWorkerSqlError | undefined): string {
	return JSON.stringify(error ? { type: "provision_failed", error } : { type: "provision_failed" });
}

export function decodeWorkerReady(raw: unknown): QueryWorkerReady | undefined {
	const message = parseObject(raw);
	if (!message) return undefined;
	if (message.type === "ready" && exactKeys(message, ["type"])) return { type: "ready" };
	if (message.type !== "provision_failed") return undefined;
	if (exactKeys(message, ["type"])) return { type: "provision_failed", error: undefined };
	if (!exactKeys(message, ["type", "error"])) return undefined;
	const error = decodeError(message.error);
	return error?.type === "sql" ? { type: "provision_failed", error } : undefined;
}

/** The parent's error for a driver failure, shaped like bun's `SQLiteError`. */
export class SqliteWorkerStatementError extends Error {
	readonly code: string | undefined;
	readonly errno: number | undefined;

	constructor(error: QueryWorkerSqlError) {
		super(error.message);
		this.name = error.name;
		this.code = error.code;
		this.errno = error.errno;
	}
}
