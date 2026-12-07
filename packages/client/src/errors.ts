import type {
	WireAccessListingUnavailableReason,
	WireErrorCode,
	WireHierarchyUnavailableReason,
	WireIssue,
} from "@rolebook/http";

export type AccessibleListingErrorCode =
	| "INVALID_LIMIT"
	| "UNKNOWN_RESOURCE_TYPE"
	| "UNKNOWN_ACTION"
	| "TOO_MANY_ASSIGNMENTS";

export type AuditHistoryErrorCode = "INVALID_LIMIT" | "UNKNOWN_RESOURCE_TYPE";

export class InvalidCursorError extends RangeError {
	readonly code = "INVALID_CURSOR" as const;

	constructor(message: string) {
		super(message);
		this.name = "InvalidCursorError";
	}
}

export class AccessibleListingError extends RangeError {
	readonly code: AccessibleListingErrorCode;

	constructor(code: AccessibleListingErrorCode, message: string) {
		super(message);
		this.name = "AccessibleListingError";
		this.code = code;
	}
}

/**
 * `sharing.listAccessible` could not read one consistent page (HTTP 503
 * `ACCESS_LISTING_UNAVAILABLE`). `reason` is the server's allowlisted cause, the same values as
 * `AccessListingUnavailableError` in `@rolebook/sharing`. No page, partial page or weaker page was
 * returned.
 */
export class AccessListingUnavailableError extends Error {
	readonly code = "ACCESS_LISTING_UNAVAILABLE" as const;
	readonly reason: WireAccessListingUnavailableReason;

	constructor(reason: WireAccessListingUnavailableReason, message: string) {
		super(message);
		this.name = "AccessListingUnavailableError";
		this.reason = reason;
	}
}

/**
 * The tenant's hierarchy state could not be used (HTTP 503 `HIERARCHY_UNAVAILABLE`), from any
 * sharing operation. `reason` is the server's allowlisted tenant-level cause, the same values as
 * `HierarchyUnavailableError` in `@rolebook/sharing`. Nothing was decided, listed or applied.
 */
export class HierarchyUnavailableError extends Error {
	readonly code = "HIERARCHY_UNAVAILABLE" as const;
	readonly reason: WireHierarchyUnavailableReason;

	constructor(reason: WireHierarchyUnavailableReason, message: string) {
		super(message);
		this.name = "HierarchyUnavailableError";
		this.reason = reason;
	}
}

export class AuditHistoryError extends RangeError {
	readonly code: AuditHistoryErrorCode;

	constructor(code: AuditHistoryErrorCode, message: string) {
		super(message);
		this.name = "AuditHistoryError";
		this.code = code;
	}
}

/**
 * Codes the client produces itself. `UNEXPECTED_RESPONSE`: the body did not match the wire
 * contract, at any status including 200. `TIMEOUT`: the call did not finish within `timeoutMs`, and
 * `status` is 0. A timed-out mutation may still have been applied; retry it with the same
 * idempotency key.
 */
export type SharingClientErrorCode = "UNEXPECTED_RESPONSE" | "TIMEOUT";

export class SharingHttpError extends Error {
	readonly status: number;
	readonly code: WireErrorCode | SharingClientErrorCode;
	readonly issues?: readonly WireIssue[];

	constructor(
		status: number,
		code: WireErrorCode | SharingClientErrorCode,
		message: string,
		issues?: readonly WireIssue[],
	) {
		super(message);
		this.name = "SharingHttpError";
		this.status = status;
		this.code = code;
		if (issues !== undefined) this.issues = issues;
	}
}

export class AuditUnavailableError extends Error {
	readonly code = "AUDIT_UNAVAILABLE" as const;
	constructor(message: string) {
		super(message);
		this.name = "AuditUnavailableError";
	}
}
