import { type P1Limits, type P1Value, parseP1 } from "@rolebook/scalars-p1";
import { refuse } from "./failure.js";
import type { OfflineFailure } from "./types.js";

export type { P1Value };
export type JsonObject = { readonly [key: string]: P1Value };

/** The profile v1 structural budgets; only the byte budget differs per boundary. */
function limits(maxBytes: number): P1Limits {
	return {
		maxBytes,
		maxDepth: 64,
		maxValues: 32_768,
		maxObjectMembers: 8_192,
		maxArrayEntries: 4_096,
		maxStringBytes: 16_384,
	};
}

/**
 * Parses exact bytes under the shared P1 profile. Every P1 failure, at every boundary of this
 * package, is the caller-chosen failure: there is no second parser and no lenient fallback.
 */
export function parseJson(bytes: Uint8Array, maxBytes: number, fail: OfflineFailure): P1Value {
	const result = parseP1(bytes, limits(maxBytes));
	if (!result.ok) refuse(fail);
	return result.value;
}

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An own member, or `undefined` when absent. P1 values are never `undefined`. */
export function member(object: JsonObject, key: string): P1Value | undefined {
	return Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * The object when every own key is in `required` or `optional` and every `required` key is
 * present; otherwise `undefined`.
 */
export function closedObject(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): JsonObject | undefined {
	if (!isObject(value)) return undefined;
	for (const key of Object.keys(value))
		if (!required.includes(key) && !optional.includes(key)) return undefined;
	for (const key of required) if (!Object.hasOwn(value, key)) return undefined;
	return value;
}

/** An administrative integer: safe, non-negative, never negative zero. */
export function isNonNegativeInteger(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
	);
}

export function isPositiveInteger(value: unknown): value is number {
	return isNonNegativeInteger(value) && value >= 1;
}

export function matches(value: unknown, pattern: RegExp): value is string {
	return typeof value === "string" && pattern.test(value);
}
