import type { SqlValue } from "./sql.js";

/*
 * The statement input rule every executor of this package applies (5g): the SQL and the values are
 * read once, into the executor's own array, before any of its checks.
 */

/** Boolean inputs have been converted to SQLite integers before reaching a driver. */
export type BoundSqlValue = Exclude<SqlValue, boolean>;

const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;

/**
 * A statement's SQL is not a string, or its values are not an array of strings, numbers, bigints,
 * booleans, nulls and `Uint8Array`s held as plain elements, or a bigint is outside the signed 64-bit
 * range or a `Uint8Array`'s buffer is detached. Nothing ran. Inside a transaction it fails the
 * transaction like any failed statement.
 */
export class SqliteStatementInputError extends TypeError {
	readonly code = "SQLITE_STATEMENT_INPUT" as const;

	constructor(message: string) {
		super(message);
		this.name = "SqliteStatementInputError";
	}
}

/** `%TypedArray%.prototype[Symbol.toStringTag]`: names the typed array an object really is. */
const typedArrayTag = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype) as object,
	Symbol.toStringTag,
)?.get;

/**
 * The statement's SQL and values, read once into the executor's own array before any check of the
 * transaction runs (5g). Between those checks and the statement no caller-supplied code runs: no
 * getter, iterator, Proxy trap or `toString`. Shared by every executor the package creates. A value
 * is a string, a number, a bigint from -2^63 to 2^63-1 (what SQLite stores), a boolean
 * (bound as the INTEGER 1 or 0 on every driver: node:sqlite and better-sqlite3 refuse booleans,
 * bun:sqlite binds them as 1 and 0), null, or a `Uint8Array` (a `Buffer` is one), which is copied;
 * a copy that throws (a detached or out-of-bounds buffer) is refused by name. Numbers are passed as
 * they are.
 * Everything else is refused, including `undefined`, a `Date`, an `ArrayBuffer`, another typed
 * array and any object; a lone object would otherwise be bound as named parameters, or silently
 * as NULL.
 */
export function boundStatement(sql: unknown, values: unknown): readonly BoundSqlValue[] {
	if (typeof sql !== "string") throw new SqliteStatementInputError("The SQL text must be a string");
	if (!Array.isArray(values))
		throw new SqliteStatementInputError("The values must be an array of positional values");
	const length: unknown = values.length;
	if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
		throw new SqliteStatementInputError("The values must be an array of positional values");
	const bound: BoundSqlValue[] = [];
	for (let index = 0; index < length; index += 1) {
		// The descriptor, not values[index]: a getter is refused, never called.
		const descriptor = Reflect.getOwnPropertyDescriptor(values, String(index));
		if (!descriptor || !("value" in descriptor))
			throw new SqliteStatementInputError(
				`Value ${index + 1} must be a plain array element, not a hole or a getter`,
			);
		bound.push(boundValue(descriptor.value as unknown, index));
	}
	return bound;
}

function boundValue(value: unknown, index: number): BoundSqlValue {
	if (value === null || typeof value === "string" || typeof value === "number") return value;
	// SQLite stores a signed 64-bit INTEGER; bun:sqlite would wrap a larger bigint silently.
	if (typeof value === "bigint") {
		if (value < MIN_INT64 || value > MAX_INT64)
			throw new SqliteStatementInputError(
				`Value ${index + 1} must be a bigint from -9223372036854775808 to 9223372036854775807; SQLite stores a signed 64-bit integer`,
			);
		return value;
	}
	// As a bigint: every driver binds a bigint as an INTEGER (a number 1 may be bound as REAL).
	if (typeof value === "boolean") return value ? 1n : 0n;
	if (
		typeof value === "object" &&
		ArrayBuffer.isView(value) &&
		typedArrayTag?.call(value) === "Uint8Array"
	) {
		try {
			return new Uint8Array(value as Uint8Array);
		} catch {
			// A view over a detached (transferred) or shrunk buffer: nothing left to read.
			throw new SqliteStatementInputError(
				`Value ${index + 1} is a Uint8Array whose buffer is detached or out of bounds`,
			);
		}
	}
	throw new SqliteStatementInputError(
		`Value ${index + 1} must be a string, a number, a bigint, a boolean, null or a Uint8Array; got ${describe(value)}`,
	);
}

function describe(value: unknown): string {
	if (value === undefined) return "undefined";
	if (typeof value !== "object" && typeof value !== "function") return typeof value;
	if (Array.isArray(value)) return "an array";
	if (ArrayBuffer.isView(value)) return typedArrayTag?.call(value) ?? "a DataView";
	return "an object";
}
