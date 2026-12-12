import { type KeyCodec, ListError } from "./types.js";

export function validText(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= limit &&
		!value.includes("\0") &&
		value.isWellFormed()
	);
}

export function validKey(codec: KeyCodec, value: unknown): value is string {
	if (!validText(value, 128)) return false;
	switch (codec) {
		case "text":
			return true;
		case "uuid":
			return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
		case "int4":
		case "int8": {
			if (value.length > 20 || !/^(?:0|-?[1-9][0-9]*)$/.test(value)) return false;
			const limit = codec === "int4" ? 1n << 31n : 1n << 63n;
			const n = BigInt(value);
			return n >= -limit && n < limit;
		}
		default:
			return false;
	}
}

export function keyValue(
	codec: KeyCodec,
	value: unknown,
	code: "REQUEST_INVALID" | "AUTHORITY_INVALID" | "RESOURCE_INVALID",
): string {
	if (!validKey(codec, value)) throw new ListError(code);
	return value;
}
