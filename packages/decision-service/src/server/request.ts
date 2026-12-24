import type { ErrorCode } from "../types.js";

// Raw request hardening that the Fetch handler cannot do itself: Fetch has already normalized dot
// segments and joined duplicate fields by the time a `Request` exists, so these checks read the
// raw request target and the raw header list the HTTP parser produced.

/** `/` followed by RFC 3986 path characters only: no `%`, `?`, `#`, backslash, space or control. */
const TARGET = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/]*$/;
const MAX_TARGET = 2048;

/** An origin-form target with no percent encoding, query, fragment, empty or dot segment. */
export function acceptableTarget(target: string): boolean {
	if (target.length > MAX_TARGET || !TARGET.test(target) || target.includes("//")) return false;
	return target.split("/").every((segment) => segment !== "." && segment !== "..");
}

/** Fields that must appear at most once, and the refusal a repeat earns. */
const SINGLETON: Readonly<Record<string, ErrorCode>> = Object.freeze({
	authorization: "unauthenticated",
	"content-type": "unsupported_media",
	"content-encoding": "unsupported_media",
	"content-length": "malformed_input",
	host: "malformed_input",
});

/** Hop-by-hop and connection fields the host consumes; never forwarded to the service. */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"transfer-encoding",
	"te",
	"trailer",
	"upgrade",
	"host",
]);

const SPOOFABLE = new Set([
	"forwarded",
	"x-real-ip",
	"x-client-verify",
	"ssl-client-cert",
	"ssl-client-verify",
]);
const SPOOFABLE_PREFIXES = [
	"x-forwarded-",
	"x-client-cert",
	"x-ssl-client",
	"x-ssl-cert",
	"ssl-client-",
];

/**
 * Header field lines a request may carry. Node's own `maxHeadersCount` is disabled (0) because it
 * silently truncates `rawHeaders`, which would hide a repeated singleton or proxy field past the
 * cut; the limit is enforced here instead, before any other header check, as a refusal.
 */
export const MAX_HEADER_FIELDS = 128;

/**
 * Client-certificate and forwarding fields a caller could set to impersonate a proxy. They are
 * always removed; only the one configured proxy header, from a trusted proxy address, is read.
 */
export function spoofable(name: string): boolean {
	return SPOOFABLE.has(name) || SPOOFABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export type RawHeaders =
	| {
			readonly kind: "ok";
			readonly headers: Headers;
			/** The configured proxy client-certificate field, when it appeared exactly once. */
			readonly proxyValue: string | undefined;
	  }
	| { readonly kind: "refuse"; readonly error: ErrorCode }
	/** More than `MAX_HEADER_FIELDS` field lines: answered 431. */
	| { readonly kind: "too_many_fields" };

/**
 * Builds the forwarded header set from the parser's raw `[name, value, ...]` list. Refuses more
 * than `MAX_HEADER_FIELDS` field lines, then a repeated singleton field, a repeated proxy field and any `Transfer-Encoding` other than one
 * `chunked`; strips hop-by-hop, spoofable and proxy fields.
 */
export function readRawHeaders(
	raw: readonly string[],
	proxyHeader: string | undefined,
): RawHeaders {
	if (raw.length > MAX_HEADER_FIELDS * 2) return { kind: "too_many_fields" };
	const seen = new Set<string>();
	const headers = new Headers();
	const transferEncodings: string[] = [];
	let proxyValue: string | undefined;
	let proxyCount = 0;
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = (raw[index] as string).toLowerCase();
		const value = raw[index + 1] as string;
		// Own entries only: `constructor` and `__proto__` are valid field names that an inherited
		// lookup would find.
		const singleton = Object.hasOwn(SINGLETON, name) ? SINGLETON[name] : undefined;
		if (singleton !== undefined) {
			if (seen.has(name)) return { kind: "refuse", error: singleton };
			seen.add(name);
		}
		if (name === "transfer-encoding") transferEncodings.push(value);
		if (name === proxyHeader) {
			proxyCount++;
			proxyValue = value;
			continue;
		}
		if (HOP_BY_HOP.has(name) || spoofable(name)) continue;
		headers.append(name, value);
	}
	if (proxyCount > 1) return { kind: "refuse", error: "malformed_input" };
	if (transferEncodings.length > 0) {
		const coding = transferEncodings.join(",").trim().toLowerCase();
		if (coding !== "chunked" || seen.has("content-length"))
			return { kind: "refuse", error: "malformed_input" };
	}
	return { kind: "ok", headers, proxyValue };
}

/** Methods a Fetch `Request` cannot carry. */
export const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);
