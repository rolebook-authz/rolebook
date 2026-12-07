import { SharingKitUnavailableError } from "./errors.js";

/**
 * Canonical JSON: object keys sorted by code unit, no `undefined` properties. Two values that mean
 * the same thing produce the same text, whatever their key order. Anything with no single JSON
 * meaning (a function, a symbol, a bigint, a non-finite number, a `Date` or other non-plain object,
 * an accessor, an array hole or `undefined` element, a cycle) throws `TypeError`, so an identity
 * is never derived from an ambiguous value. Dates are projected to epoch milliseconds before they
 * get here (see `projectCommand`).
 */
export function canonicalJson(value: unknown): string {
	return encode(value, new Set());
}

function encode(value: unknown, seen: Set<object>): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
		case "boolean":
			return JSON.stringify(value);
		case "number":
			if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
			return JSON.stringify(value);
		case "object":
			break;
		default:
			throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
	}
	if (seen.has(value)) throw new TypeError("canonicalJson: cycle");
	const prototype = Object.getPrototypeOf(value) as unknown;
	const isArray = Array.isArray(value);
	if (!isArray && prototype !== Object.prototype && prototype !== null) {
		throw new TypeError("canonicalJson: unsupported object");
	}
	const descriptors = Object.getOwnPropertyDescriptors(value);
	for (const key of Reflect.ownKeys(descriptors)) {
		if (typeof key === "symbol") throw new TypeError("canonicalJson: symbol key");
		const descriptor = descriptors[key] as PropertyDescriptor;
		if (!("value" in descriptor)) throw new TypeError("canonicalJson: accessor property");
		if (!isArray && !descriptor.enumerable) {
			throw new TypeError("canonicalJson: non-enumerable property");
		}
	}
	seen.add(value);
	try {
		if (isArray) {
			const length = (descriptors as unknown as { length: PropertyDescriptor }).length
				.value as number;
			const parts: string[] = [];
			for (let index = 0; index < length; index += 1) {
				const descriptor = descriptors[String(index)];
				if (descriptor === undefined || descriptor.value === undefined) {
					throw new TypeError("canonicalJson: array hole or undefined element");
				}
				parts.push(encode(descriptor.value, seen));
			}
			return `[${parts.join(",")}]`;
		}
		const keys = Object.keys(descriptors)
			.filter((key) => (descriptors[key] as PropertyDescriptor).value !== undefined)
			.sort();
		return `{${keys
			.map(
				(key) =>
					`${JSON.stringify(key)}:${encode((descriptors[key] as PropertyDescriptor).value, seen)}`,
			)
			.join(",")}}`;
	} finally {
		seen.delete(value);
	}
}

interface WebCrypto {
	readonly subtle?: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> };
	readonly randomUUID?: () => string;
}

function webCrypto(): WebCrypto | undefined {
	try {
		return (globalThis as { readonly crypto?: WebCrypto }).crypto;
	} catch {
		return undefined;
	}
}

/** Whether this runtime has the Web Crypto the kit needs to admit a mutation. */
export function hasWebCrypto(): boolean {
	const crypto = webCrypto();
	return typeof crypto?.subtle?.digest === "function" && typeof crypto.randomUUID === "function";
}

/** Lowercase hex SHA-256 of the UTF-8 text, through Web Crypto. */
export async function sha256Hex(text: string): Promise<string> {
	const subtle = webCrypto()?.subtle;
	if (subtle === undefined || typeof subtle.digest !== "function") {
		throw new SharingKitUnavailableError("CRYPTO_UNAVAILABLE", "Web Crypto is not available");
	}
	let digest: ArrayBuffer;
	try {
		digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
	} catch {
		throw new SharingKitUnavailableError("CRYPTO_UNAVAILABLE", "Web Crypto digest failed");
	}
	let hex = "";
	for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

/** A random idempotency key from `crypto.randomUUID()`. */
export function randomKey(): string {
	const crypto = webCrypto();
	if (typeof crypto?.randomUUID !== "function") {
		throw new SharingKitUnavailableError(
			"CRYPTO_UNAVAILABLE",
			"crypto.randomUUID is not available",
		);
	}
	return crypto.randomUUID();
}
