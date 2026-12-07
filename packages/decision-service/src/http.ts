import { AUTHORIZATION_HEADER_BYTES, MEDIA_TYPE, STATUS } from "./constants.js";
import type { ErrorCode } from "./types.js";

export type Operation = "check" | "check_batch";

const ROUTE = /^\/v1\/scopes\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/decisions:(check|checkBatch)$/;

export type RouteMatch =
	| { readonly kind: "match"; readonly scopeId: string; readonly operation: Operation }
	| { readonly kind: "not_found" }
	| { readonly kind: "method_not_allowed" };

/**
 * Matches only the two exact routes on the observable URL. A query (even an empty `?`), a
 * fragment, any percent encoding, an extra or trailing slash is an unknown route. Raw
 * request-target normalization and duplicate-header refusal belong to the trusted HTTP adapter.
 */
export function matchRoute(url: string, method: string): RouteMatch {
	if (url.includes("?") || url.includes("#")) return { kind: "not_found" };
	// A Fetch Request's URL is always absolute and parseable.
	const match = ROUTE.exec(new URL(url).pathname);
	if (match === null) return { kind: "not_found" };
	if (method !== "POST") return { kind: "method_not_allowed" };
	return {
		kind: "match",
		scopeId: match[1] as string,
		operation: match[2] === "check" ? "check" : "check_batch",
	};
}

function trimOws(value: string): string {
	return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

/**
 * `application/vnd.rolebook.decision-service.v1+json`, case-insensitive, optionally followed by
 * exactly one `charset=utf-8` parameter (name and value case-insensitive, value optionally
 * quoted). Any other or repeated parameter is refused.
 */
export function acceptableMediaType(value: string | null): boolean {
	if (value === null) return false;
	const parts = value.split(";");
	if (parts.length > 2) return false;
	if (trimOws(parts[0] as string).toLowerCase() !== MEDIA_TYPE) return false;
	if (parts.length === 1) return true;
	const parameter = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)=("utf-8"|utf-8)$/i.exec(
		trimOws(parts[1] as string),
	);
	return parameter !== null && (parameter[1] as string).toLowerCase() === "charset";
}

export function acceptableContentEncoding(value: string | null): boolean {
	return value === null || trimOws(value).toLowerCase() === "identity";
}

export type DeclaredLength =
	| { readonly kind: "absent" }
	| { readonly kind: "length"; readonly value: number }
	| { readonly kind: "invalid" }
	| { readonly kind: "too_large" };

/** One nonnegative decimal. A valid decimal above `cap`, however long, is too large. */
export function declaredLength(value: string | null, cap: number): DeclaredLength {
	if (value === null) return { kind: "absent" };
	if (!/^[0-9]+$/.test(value)) return { kind: "invalid" };
	const digits = value.replace(/^0+(?=[0-9])/, "");
	if (digits.length > 15) return { kind: "too_large" };
	const length = Number(digits);
	return length > cap ? { kind: "too_large" } : { kind: "length", value: length };
}

const BEARER = /^[Bb][Ee][Aa][Rr][Ee][Rr] [A-Za-z0-9._~+/-]+=*$/;

/** Exactly one ASCII `Bearer <token68>` field of at most 8192 bytes. */
export function acceptableAuthorization(value: string | null): value is string {
	return value !== null && value.length <= AUTHORIZATION_HEADER_BYTES && BEARER.test(value);
}

export function jsonResponse(
	status: number,
	body: unknown,
	requestId: string | undefined,
	extra: Readonly<Record<string, string>> = {},
): Response {
	const headers = new Headers({
		"content-type": MEDIA_TYPE,
		"cache-control": "no-store",
		...extra,
	});
	if (requestId !== undefined) headers.set("x-request-id", requestId);
	return new Response(JSON.stringify(body), { status, headers });
}

export function noDecisionResponse(error: ErrorCode, requestId: string): Response {
	const extra: Record<string, string> = {};
	if (error === "unauthenticated") extra["www-authenticate"] = "Bearer";
	if (error === "method_not_allowed") extra["allow"] = "POST";
	return jsonResponse(STATUS[error], { kind: "no_decision", error, requestId }, requestId, extra);
}

/** The single documented exception: no request ID could be generated. */
export function noRequestIdFault(): Response {
	return jsonResponse(500, { kind: "no_decision", error: "internal_fault" }, undefined);
}
