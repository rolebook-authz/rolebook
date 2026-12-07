import { createHash } from "node:crypto";
/** RFC 8785: JSON primitives, UTF-16 key order, no Unicode normalization. */
export function canonicalJson(value: unknown): string {
	const ancestors = new Set<object>();
	function string(value: string) {
		if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))
			throw new TypeError("Invalid Unicode");
		return JSON.stringify(value);
	}
	function encode(value: unknown): string {
		if (value === null) return "null";
		if (typeof value === "string") return string(value);
		if (typeof value === "boolean") return String(value);
		if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
		if (typeof value !== "object") throw new TypeError("Not canonical JSON");
		if (ancestors.has(value)) throw new TypeError("Cyclic JSON");
		ancestors.add(value);
		try {
			if (Array.isArray(value)) return `[${Array.from(value, encode).join(",")}]`;
			if (
				Object.getPrototypeOf(value) !== Object.prototype &&
				Object.getPrototypeOf(value) !== null
			)
				throw new TypeError("Not a JSON object");
			const record = value as Record<string, unknown>;
			return `{${Object.keys(record)
				.sort()
				.filter((key) => record[key] !== undefined)
				.map((key) => `${string(key)}:${encode(record[key])}`)
				.join(",")}}`;
		} finally {
			ancestors.delete(value);
		}
	}
	return encode(value);
}
export function unsigned(frame: object): Record<string, unknown> {
	const { sig: _sig, ...rest } = frame as Record<string, unknown>;
	return rest;
}
export function payloadHash(frame: object): string {
	return createHash("sha256")
		.update(canonicalJson(unsigned(frame)))
		.digest("hex");
}
