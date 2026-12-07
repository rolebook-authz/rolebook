/**
 * The `sharing.explain` side of the handler: the fixed failure bodies, and the mapping from what
 * `TenantSharing.explain` returned to one HTTP response. Everything here fails closed: a result
 * that is not exactly one documented shape is the fixed 503, and no exception text, cause, or
 * library code that the wire does not carry ever reaches a response.
 */
import { isValidResult, OPERATION_KEYS, serializeResult } from "@rolebook/http";
import { errorResponse, jsonResponse } from "./respond.js";

/** The request body limit of `sharing.explain`, in bytes (8 KiB), unless `maxBodyBytes` is smaller. */
export const EXPLAIN_MAX_BODY_BYTES = 8192;

/** The failure codes `sharing.explain` sends; the library's other two collapse into these. */
export type HttpInspectionErrorCode =
	| "INVALID_REQUEST"
	| "NOT_FOUND_OR_DENIED"
	| "RATE_LIMITED"
	| "INSPECTION_UNAVAILABLE";

const FIXED: Readonly<Record<HttpInspectionErrorCode, readonly [number, string]>> = Object.freeze({
	INVALID_REQUEST: Object.freeze([400, "Invalid request"] as const),
	NOT_FOUND_OR_DENIED: Object.freeze([404, "Not found or denied"] as const),
	RATE_LIMITED: Object.freeze([429, "Rate limited"] as const),
	INSPECTION_UNAVAILABLE: Object.freeze([503, "Inspection unavailable"] as const),
});

/**
 * Each library `InspectionError` and the wire code it is sent as. A disabled instance and an
 * unavailable target are the private denial, so neither is distinguishable over HTTP.
 */
const LIBRARY_CODES: ReadonlyMap<string, HttpInspectionErrorCode> = new Map([
	["INVALID_REQUEST", "INVALID_REQUEST"],
	["INSPECTION_DISABLED", "NOT_FOUND_OR_DENIED"],
	["NOT_FOUND_OR_DENIED", "NOT_FOUND_OR_DENIED"],
	["TARGET_UNAVAILABLE", "NOT_FOUND_OR_DENIED"],
	["RATE_LIMITED", "RATE_LIMITED"],
	["INSPECTION_UNAVAILABLE", "INSPECTION_UNAVAILABLE"],
]);

const EXPLAIN_KEYS: ReadonlySet<string> = new Set(OPERATION_KEYS["sharing.explain"]);

/** The fixed response for one inspection failure: its status and `{ error: { code, message } }`. */
export function inspectionError(code: HttpInspectionErrorCode, headers: Headers): Response {
	const [status, message] = FIXED[code];
	return errorResponse(status, code, message, headers);
}

/**
 * True when every key of a decoded JSON object is an explain input key. The body is exactly the
 * library input: `tenantId`, `actor`, `context`, or any other key is refused, never dropped.
 */
export function hasOnlyExplainKeys(body: Readonly<Record<string, unknown>>): boolean {
	return Object.keys(body).every((key) => EXPLAIN_KEYS.has(key));
}

/** The wire code of a library failure `{ ok: false, code }` with no other key, else unavailable. */
function failureCode(payload: unknown): HttpInspectionErrorCode {
	if (payload === null || typeof payload !== "object" || Array.isArray(payload))
		return "INSPECTION_UNAVAILABLE";
	const record = payload as Readonly<Record<string, unknown>>;
	if (Object.keys(record).length !== 2 || record.ok !== false || typeof record.code !== "string")
		return "INSPECTION_UNAVAILABLE";
	return LIBRARY_CODES.get(record.code) ?? "INSPECTION_UNAVAILABLE";
}

/**
 * The response for what `explain` returned. The result is copied as plain JSON data and sent as
 * the 200 only when the copy matches the `ExplainResult` schema exactly; a documented failure is
 * its fixed body; anything else, including a copy that throws, is the fixed 503.
 */
export function explainResponse(result: unknown, headers: Headers): Response {
	let payload: unknown;
	try {
		payload = serializeResult("sharing.explain", result, {});
	} catch {
		return inspectionError("INSPECTION_UNAVAILABLE", headers);
	}
	if (isValidResult("sharing.explain", payload)) return jsonResponse(200, payload, headers);
	return inspectionError(failureCode(payload), headers);
}
