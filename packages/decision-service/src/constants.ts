import { P1_SCALAR_PROFILE, type P1Limits } from "@rolebook/scalars-p1";
import type { ErrorCode } from "./types.js";

// Every budget in this file was CHOSEN, NOT MEASURED (ROLEBOOK-88 §7). They are fixed for v1
// public admission and are not performance promises.

export const CONTRACT = "rolebook/decision-service/v1";
export const SEMANTIC_PROFILE = "rolebook/core-v4";
export const SCALAR_PROFILE: typeof P1_SCALAR_PROFILE = P1_SCALAR_PROFILE;
export const MEDIA_TYPE = "application/vnd.rolebook.decision-service.v1+json";

export const SINGLE_BODY_BYTES = 64 * 1024;
export const BATCH_BODY_BYTES = 256 * 1024;
export const DOCUMENT_BYTES = 1024 * 1024;
export const AUTHORIZATION_HEADER_BYTES = 8192;
export const MAX_BATCH_ITEMS = 100;
export const MAX_FACT_AGE_CEILING_MS = 60_000;

const STRUCTURE = {
	maxDepth: 32,
	maxObjectMembers: 4096,
	maxArrayEntries: 4096,
	maxStringBytes: 16384,
} as const;

export const SINGLE_BODY_LIMITS: P1Limits = Object.freeze({
	maxBytes: SINGLE_BODY_BYTES,
	maxValues: 16384,
	...STRUCTURE,
});
export const BATCH_BODY_LIMITS: P1Limits = Object.freeze({
	maxBytes: BATCH_BODY_BYTES,
	maxValues: 16384,
	...STRUCTURE,
});
export const DOCUMENT_LIMITS: P1Limits = Object.freeze({
	maxBytes: DOCUMENT_BYTES,
	maxValues: 65536,
	...STRUCTURE,
});

/** Deadlines in monotonic milliseconds from request entry (or from provider start). */
export const BODY_DEADLINE_MS = 2000;
export const SINGLE_DEADLINE_MS = 2000;
export const BATCH_DEADLINE_MS = 5000;
export const AUTH_DEADLINE_MS = 500;
export const PROVIDER_DEADLINE_MS = 1000;

export const PROCESS_REQUEST_CAP = 32;
/**
 * Credential verifications in flight per service instance, abandoned ones included until they
 * settle. Separate from PROCESS_REQUEST_CAP: an unauthenticated caller with a slow `verify()` never
 * holds one of the instance's request permits, which are taken only once a request authenticated.
 */
export const PROCESS_AUTHENTICATION_CAP = 64;
export const SCOPE_REQUEST_CAP = 8;
export const SCOPE_PROVIDER_CAP = 8;
export const BATCH_PROVIDER_CONCURRENCY = 4;

/**
 * The deadline watchdog re-reads the configured monotonic clock at least this often while it waits.
 * It never reads wall time, and it only decides on the monotonic reading.
 */
export const WATCHDOG_POLL_MS = 25;

export const REQUEST_ID_BYTES = 16;

export const STATUS: Readonly<Record<ErrorCode, number>> = Object.freeze({
	route_not_found: 404,
	method_not_allowed: 405,
	unauthenticated: 401,
	forbidden: 403,
	subject_or_resource_unavailable: 403,
	request_too_large: 413,
	unsupported_media: 415,
	malformed_input: 400,
	unsupported_profile: 400,
	unsupported_model: 400,
	unsupported_freshness: 400,
	scope_busy: 429,
	service_busy: 503,
	authentication_unavailable: 503,
	authority_unavailable: 503,
	authority_invalid: 503,
	configuration_changed: 503,
	clock_unavailable: 503,
	deadline_exceeded: 504,
	internal_fault: 500,
});
