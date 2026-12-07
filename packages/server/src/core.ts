/**
 * `@rolebook/server/core`: the authenticated, decoded Sharing-operation response core, for hosts that
 * own their own HTTP admission. The caller authenticates, derives the `TenantContext`, routes, and
 * owns CORS and CSRF policy; `run` then answers one admitted operation exactly as
 * `createSharingHandler` does after its own checks.
 */
import { DEFAULT_MAX_BODY_BYTES } from "@rolebook/http";
import type { ResourceSharing, SharingResourceConfigurations } from "@rolebook/sharing";
import type { DelegatedDispatchHandler } from "./delegated.js";
import { buildSharingCore, defaultReporter, type SharingCore } from "./sharing-core.js";

export { csrfAllowed } from "./csrf.js";
export { EXPLAIN_MAX_BODY_BYTES } from "./inspection.js";
export { errorResponse } from "./respond.js";
export type { SharingCore, SharingOperationInput } from "./sharing-core.js";

/** The fixed non-CORS response headers: `cache-control: no-store`, `x-content-type-options: nosniff`. */
export function createResponseHeaders(): Headers {
	const headers = new Headers();
	headers.set("cache-control", "no-store");
	headers.set("x-content-type-options", "nosniff");
	return headers;
}

/** A `charset` value without the one pair of quotes it may be sent in (`"utf-8"`). */
function charsetValue(raw: string): string {
	const value = raw.trim();
	return /^"[^"\\]*"$/.test(value) ? value.slice(1, -1) : value;
}

/**
 * True for `application/json`, with no `charset` parameter other than `utf-8`, compared without
 * case and with or without quotes (`charset=UTF-8`, `charset="utf-8"`).
 */
export function isJsonContentType(value: string | null): boolean {
	if (value === null) return false;
	const [media, ...parameters] = value.split(";");
	if (media === undefined || media.trim().toLowerCase() !== "application/json") return false;
	for (const parameter of parameters) {
		const separator = parameter.indexOf("=");
		if (separator === -1) continue;
		const name = parameter.slice(0, separator).trim().toLowerCase();
		if (name !== "charset") continue;
		if (charsetValue(parameter.slice(separator + 1)).toLowerCase() !== "utf-8") return false;
	}
	return true;
}

export interface SharingCoreOptions<
	R extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly delegatedDispatch?: DelegatedDispatchHandler;
	sharing: ResourceSharing<R>;
	/** Default DEFAULT_MAX_BODY_BYTES, integer 1..1_048_576. */
	maxBodyBytes?: number;
	/** Defaults to console.error. Its own failures, sync or async, are swallowed. */
	onInternalError?: (error: unknown, request: Request) => void;
}

/** Validates exactly as `createSharingHandler` does for these three options. */
export function createSharingCore<
	R extends SharingResourceConfigurations = SharingResourceConfigurations,
>(o: SharingCoreOptions<R>): SharingCore {
	const sharing = o.sharing;
	if (typeof sharing?.forTenant !== "function")
		throw new TypeError("sharing must be a ResourceSharing");
	const maxBodyBytes = o.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 1_048_576) {
		throw new TypeError("maxBodyBytes must be an integer from 1 to 1048576");
	}
	const onInternalError = o.onInternalError;
	if (onInternalError !== undefined && typeof onInternalError !== "function") {
		throw new TypeError("onInternalError must be a function");
	}
	return buildSharingCore(
		sharing,
		maxBodyBytes,
		onInternalError ?? defaultReporter,
		o.delegatedDispatch,
	);
}
