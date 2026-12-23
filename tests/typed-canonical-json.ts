export type Json =
	| null
	| boolean
	| number
	| string
	| readonly Json[]
	| { readonly [key: string]: Json };

/**
 * Rolebook canonical JSON, written for the tests and independent of `src`: keys sorted by UTF-16
 * code unit and written directly, arrays in order, no whitespace, safe integers only.
 * `JSON.stringify` escapes a lone surrogate as lowercase hex (ECMA-262, QuoteJSONString).
 */
export function encode(value: Json): string {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) throw new TypeError("not a safe integer");
		return String(value);
	}
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (isArray(value)) return `[${value.map(encode).join(",")}]`;
	const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${encode(item)}`).join(",")}}`;
}

function isArray(value: Json): value is readonly Json[] {
	return Array.isArray(value);
}

/** The same value with every object's keys inserted in the opposite order. */
export function reverseKeys(value: Json): Json {
	if (value === null || typeof value !== "object") return value;
	if (isArray(value)) return value.map(reverseKeys);
	return Object.fromEntries(
		Object.entries(value)
			.reverse()
			.map(([key, item]) => [key, reverseKeys(item)]),
	);
}
