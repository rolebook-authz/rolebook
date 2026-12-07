import type { ApplyMutationResult } from "@rolebook/sharing";
import {
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
} from "@rolebook/sharing";

/**
 * Thrown after a lifecycle callback starts, and by an initialization that finds the key's
 * sharing-revision floor exhausted. Let this escape the caller-owned transaction so the
 * application mutation and all sharing writes roll back together. It is intentionally distinct
 * from a pre-callback conflict.
 */
export class PostgresLifecycleConflictError extends Error {
	readonly code = "POSTGRES_LIFECYCLE_CONFLICT" as const;

	constructor(message: string) {
		super(message);
		this.name = "PostgresLifecycleConflictError";
	}
}

/**
 * Thrown before PostgreSQL sees a cursor that cannot compare to its ID type. It is the
 * PostgreSQL-specific `InvalidCursorError`, so callers can handle every adapter's malformed
 * cursor with one `instanceof InvalidCursorError` or `code === "INVALID_CURSOR"` check.
 */
export class InvalidPostgresCursorError extends InvalidCursorError {
	constructor(resourceSqlType: "text" | "uuid") {
		super(
			resourceSqlType === "uuid"
				? "cursor must be a PostgreSQL UUID"
				: `cursor must be a non-empty opaque ID of at most ${MAX_OPAQUE_ID_LENGTH} characters`,
		);
		this.name = "InvalidPostgresCursorError";
	}
}

/**
 * Thrown by `listAuditEvents()` for a cursor it did not issue for this tenant and resource: not a
 * string, empty, longer than `MAX_AUDIT_CURSOR_LENGTH`, not the JSON pair of an exact timestamp
 * and an opaque event ID, or a well-formed pair that names no event of the resource. It is an
 * `InvalidCursorError`, so `code === "INVALID_CURSOR"` covers it with every other cursor.
 */
export class InvalidPostgresAuditCursorError extends InvalidCursorError {
	constructor(
		message = `audit cursor must be a position this adapter issued, of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
	) {
		super(message);
		this.name = "InvalidPostgresAuditCursorError";
	}
}

/**
 * Thrown by `listPendingInvitations()` and `listAuditEvents()` when a stored row does not decode,
 * and by `listAuditEvents()` when the position after a page's last event cannot be issued as a
 * cursor within `MAX_AUDIT_CURSOR_LENGTH` characters. Answering an empty list instead would hide
 * acceptable invitations or truncate history silently, so these reads fail loudly. `table` is
 * the sharing table the row came from; `reason` says what did not decode.
 */
/**
 * A policy-store row that does not decode. Sharing classifies it as corruption
 * (`isPolicyStoreRowError`) from the name alone, so this class stays in the adapter package.
 */
export class PolicyStoreRowError extends Error {
	readonly table: string;
	readonly reason: string;

	constructor(table: string, reason: string) {
		super(`PostgreSQL policy table ${table} holds a row this store cannot read: ${reason}`);
		this.name = "PolicyStoreRowError";
		this.table = table;
		this.reason = reason;
	}
}

export class PostgresSharingRowError extends Error {
	readonly code = "POSTGRES_SHARING_ROW_INVALID" as const;
	readonly table: string;
	readonly reason: string;

	constructor(table: string, reason: string) {
		super(`PostgreSQL sharing table ${table} holds a row this adapter cannot read: ${reason}`);
		this.name = "PostgresSharingRowError";
		this.table = table;
		this.reason = reason;
	}
}

/**
 * Carries a result other than `applied` out of the mutation transaction once a handler may have
 * written. Returning it would commit that partial write with no revision bump, idempotency record,
 * or audit event, so it is thrown to roll the transaction back and mapped to the result outside.
 */
export class StoppedMutationError extends Error {
	constructor(readonly result: ApplyMutationResult) {
		super(`Sharing mutation stopped with status ${result.status}`);
		this.name = "StoppedMutationError";
	}
}
