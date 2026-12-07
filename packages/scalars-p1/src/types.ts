/** The public identifier of this scalar profile. */
export const P1_SCALAR_PROFILE = "rolebook/scalars-p1/v1";

/** A numeric token longer than this many bytes (sign, digits, point and exponent) is rejected. */
export const P1_MAX_NUMBER_TOKEN_BYTES = 256;

/** An exponent with more digits than this (sign excluded) is rejected, even on a zero mantissa. */
export const P1_MAX_EXPONENT_DIGITS = 6;

/** The largest admitted numeric magnitude, 2^53 - 1, compared against the token's exact value. */
export const P1_MAX_MAGNITUDE = 9007199254740991;

/** A value decoded under P1. Objects have a null prototype and only own data properties. */
export type P1Value = null | boolean | number | string | P1Value[] | { [key: string]: P1Value };

/**
 * Caller-supplied budgets. Every field is required and must be a nonnegative safe integer; there
 * are no defaults. `maxDepth` counts the root container as depth 1. Object keys count as members
 * and against `maxStringBytes`, but are not value nodes.
 */
export interface P1Limits {
	/** Total input bytes. */
	readonly maxBytes: number;
	/** Nesting depth of containers; a scalar root has depth 0. */
	readonly maxDepth: number;
	/** Total values, containers included, keys excluded. */
	readonly maxValues: number;
	/** Members in any one object. */
	readonly maxObjectMembers: number;
	/** Entries in any one array. */
	readonly maxArrayEntries: number;
	/** Decoded UTF-8 bytes of any one string or key. */
	readonly maxStringBytes: number;
}

/** Every P1 error code, in the order the README documents them. */
export const P1_ERROR_CODES = Object.freeze([
	"input_type",
	"invalid_limits",
	"byte_limit",
	"invalid_utf8",
	"invalid_json",
	"duplicate_key",
	"invalid_unicode",
	"number_limit",
	"number_range",
	"number_underflow",
	"depth_limit",
	"value_limit",
	"member_limit",
	"array_limit",
	"string_limit",
] as const);

export type P1ErrorCode = (typeof P1_ERROR_CODES)[number];

export interface P1Error {
	readonly code: P1ErrorCode;
}

export type P1Result =
	| { readonly ok: true; readonly value: P1Value }
	| { readonly ok: false; readonly error: P1Error };
