import type { AccessListingUnavailableReason } from "./consistent-page-types.js";
import { MAX_CANDIDATE_SCAN, MAX_OPAQUE_ID_LENGTH } from "./types.js";

/**
 * Thrown for a listing cursor that cannot be used. Core `listAccessible()` accepts only
 * `undefined` or a sealed cursor it issued for the same tenant, actor, resource type, and action,
 * under a key the instance holds; every conforming `SharingAdapter.listCandidates()` accepts only
 * `undefined` or a non-empty opaque position of at most `MAX_OPAQUE_ID_LENGTH` characters, and
 * may narrow that further for its ID type with a subclass. It extends `RangeError`, so callers
 * can map it to a client error without treating it as an authorization answer.
 */
export class InvalidCursorError extends RangeError {
	readonly code = "INVALID_CURSOR" as const;

	constructor(
		message = `cursor must be a non-empty opaque ID of at most ${MAX_OPAQUE_ID_LENGTH} characters`,
	) {
		super(message);
		this.name = "InvalidCursorError";
	}
}

/** The snapshot contains more candidates than a complete authorized key read can examine. */
export class AuthorizedKeyLimitError extends RangeError {
	readonly code = "AUTHORIZED_KEY_LIMIT_EXCEEDED" as const;
	readonly limit = MAX_CANDIDATE_SCAN;

	constructor() {
		super(`authorized key read exceeds the ${MAX_CANDIDATE_SCAN}-candidate limit`);
		this.name = "AuthorizedKeyLimitError";
	}
}

export type AccessibleListingErrorCode =
	| "INVALID_LIMIT"
	| "UNKNOWN_RESOURCE_TYPE"
	| "UNKNOWN_ACTION"
	| "TOO_MANY_ASSIGNMENTS";

/**
 * Thrown by `listAccessible()` for a request it cannot answer completely. An eligible principal
 * may receive an empty non-exhausted page after the bounded candidate scan, while an ineligible
 * principal receives an empty exhausted page. The stable `code` identifies the request cause.
 */
export class AccessibleListingError extends RangeError {
	readonly code: AccessibleListingErrorCode;

	constructor(code: AccessibleListingErrorCode, message: string) {
		super(message);
		this.name = "AccessibleListingError";
		this.code = code;
	}
}

/**
 * Thrown when an adapter violates its `listCandidates()` output contract. This is distinct from
 * an invalid client cursor: callers must fix or replace the adapter rather than retry a request.
 */
export class InvalidCandidatePageError extends TypeError {
	readonly code = "INVALID_CANDIDATE_PAGE" as const;

	constructor(message: string) {
		super(message);
		this.name = "InvalidCandidatePageError";
	}
}

/**
 * Thrown by `listAccess()` and `listAccessible()` when no strict page could be established: the
 * adapter could not read the page at one coherent point (see `AccessListingUnavailableReason`),
 * on every attempt the bounded retry allowed. No page, partial page or weaker page is returned.
 * `reason` is non-sensitive and branchable like `code`; the message names only the reason.
 */
export class AccessListingUnavailableError extends Error {
	readonly code = "ACCESS_LISTING_UNAVAILABLE" as const;
	readonly reason: AccessListingUnavailableReason;

	constructor(reason: AccessListingUnavailableReason = "changed") {
		super(`access listing unavailable: ${reason}`);
		this.name = "AccessListingUnavailableError";
		this.reason = reason;
	}
}

export type RetentionErrorCode =
	| "INVALID_INPUT"
	| "INVALID_SCOPE"
	| "INVALID_LIMIT"
	| "INVALID_RETENTION"
	| "RETENTION_TOO_SHORT";

/**
 * Thrown by an adapter's `pruneSettledRecords()` for a request it will not run, before any row is
 * deleted: `INVALID_INPUT` for an input that is not a plain object, an unknown key, an optional key
 * set to `undefined`, a malformed `kinds`, a retention given without `kinds`, or a kind named in
 * `kinds` without its retention, `INVALID_SCOPE`, `INVALID_LIMIT` for a limit outside
 * `1..MAX_PRUNE_BATCH`, `INVALID_RETENTION` for a retention that is not an integer of at most
 * `MAX_RETENTION_MS` milliseconds or is given for a kind `kinds` leaves out, and
 * `RETENTION_TOO_SHORT` for one under its one-day minimum. Every code is a bad request; a database
 * that is not ready to prune throws `RetentionSchemaError` instead.
 */
export class RetentionError extends RangeError {
	readonly code: RetentionErrorCode;

	constructor(code: RetentionErrorCode, message: string) {
		super(message);
		this.name = "RetentionError";
		this.code = code;
	}
}

/**
 * Thrown by an adapter's `pruneSettledRecords()`, before any row is deleted, when the database is
 * not ready to prune idempotency records: the table predates its `created_at` column, lacks a
 * valid index pruning walks (`created_at`, or `tenant_id, created_at`), or, on PostgreSQL, has no
 * `DEFAULT now()` on that column. A database
 * state rather than a bad request, so it is not a `RangeError`: run the adapter's migrations (after
 * dropping an `INVALID` index a failed `CREATE INDEX CONCURRENTLY` left).
 */
export class RetentionSchemaError extends Error {
	readonly code = "SCHEMA_NOT_UPGRADED" as const;

	constructor(message: string) {
		super(message);
		this.name = "RetentionSchemaError";
	}
}

export type AuditHistoryErrorCode = "INVALID_LIMIT" | "UNKNOWN_RESOURCE_TYPE";

/**
 * Thrown by `auditHistory()` for a request it cannot answer: a limit outside
 * `1..MAX_AUDIT_PAGE_LIMIT` or a resource type this instance does not configure. A resource the
 * actor may not inspect is not an error; it answers `NOT_FOUND_OR_DENIED`. The stable `code`
 * identifies the request cause.
 */
export class AuditHistoryError extends RangeError {
	readonly code: AuditHistoryErrorCode;

	constructor(code: AuditHistoryErrorCode, message: string) {
		super(message);
		this.name = "AuditHistoryError";
		this.code = code;
	}
}

export type PolicyStoreErrorCode =
	| "INVALID_OPTIONS"
	| "ADAPTER_NOT_FENCED"
	| "SEED_INVALID"
	| "NO_ACTIVE_POLICY"
	| "ACTIVE_VERSION_INVALID";

/** Thrown while constructing a versioned sharing instance. The instance is not returned. */
export class PolicyStoreError extends Error {
	readonly code: PolicyStoreErrorCode;

	constructor(code: PolicyStoreErrorCode, message: string = code) {
		super(message);
		this.name = "PolicyStoreError";
		this.code = code;
	}
}

export type PolicyUnavailableReason =
	| "STORE_UNREACHABLE"
	/**
	 * This instance knows that the state it would decide under is superseded, and every reload the
	 * operation ran (at most three) was overtaken by a further report on this instance: a tenant's
	 * custom roles were invalidated here (`customRoles.define` or `remove` applied, or an `execute`
	 * result `TENANT_ROLES_CHANGED`), or the store reported the active generation as no longer
	 * active (a publish `GENERATION_CONFLICT` naming a later generation, a custom-role generation
	 * conflict, or `POLICY_GENERATION_CHANGED`). Not sticky: the next operation loads again. A read
	 * past `maxStalenessMs` still reports `STORE_UNREACHABLE`.
	 */
	| "STALE"
	/**
	 * Refreshing the active policy or a tenant's custom roles failed for a reason other than a
	 * rejected policy-store call, for example a `TypeError` while building a tenant runtime. It is
	 * never served from cache under the staleness window and is not sticky: the operation fails
	 * closed and the next operation loads again.
	 */
	| "INTERNAL_ERROR"
	| "CLOCK_FAULT"
	| "POINTER_INVALID"
	| "POINTER_REGRESSED"
	| "POINTER_DIGEST_MISMATCH"
	| "VERSION_INVALID"
	| "REVISION_REGRESSED"
	| "TENANT_ROLES_INVALID";

/**
 * The active policy or a tenant's custom roles cannot be used. Sticky reasons stay failed until
 * the process constructs a new instance. `execute` maps this to `{ ok: false, code:
 * "POLICY_UNAVAILABLE" }`; every other operation rejects with it. When the failure came from a
 * thrown value (a policy-store rejection or an internal fault), that value is kept as `cause`.
 */
export class PolicyUnavailableError extends Error {
	readonly code = "POLICY_UNAVAILABLE" as const;
	readonly reason: PolicyUnavailableReason;

	constructor(
		reason: PolicyUnavailableReason,
		message: PolicyUnavailableReason = reason,
		options?: { readonly cause?: unknown },
	) {
		super(message, options);
		this.name = "PolicyUnavailableError";
		this.reason = reason;
	}
}

export type PolicyAdministrationErrorCode =
	| "INVALID_LIMIT"
	| "INVALID_CURSOR"
	| "INVALID_DIGEST"
	| "INVALID_TENANT"
	| "INVALID_AUDIT_EVENT";

/** A policy-administration request the module can refuse before it reads or writes. */
export class PolicyAdministrationError extends RangeError {
	readonly code: PolicyAdministrationErrorCode;

	constructor(code: PolicyAdministrationErrorCode, message: string) {
		super(message);
		this.name = "PolicyAdministrationError";
		this.code = code;
	}
}

/**
 * A first-party store's row did not decode. Sharing recognizes it by `name` so it does not import
 * the PostgreSQL or SQLite packages. Corruption, not an availability failure: no staleness grace.
 */
export function isPolicyStoreRowError(error: unknown): boolean {
	return error instanceof Error && error.name === "PolicyStoreRowError";
}

export class AuditUnavailableError extends Error {
	readonly code = "AUDIT_UNAVAILABLE" as const;
	constructor() {
		super("Decision audit unavailable");
		this.name = "AuditUnavailableError";
	}
}
