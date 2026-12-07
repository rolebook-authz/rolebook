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
export class SqliteLifecycleConflictError extends Error {
	readonly code = "SQLITE_LIFECYCLE_CONFLICT" as const;

	constructor(message: string) {
		super(message);
		this.name = "SqliteLifecycleConflictError";
	}
}

/**
 * Thrown before SQLite sees a cursor that cannot be a text resource ID. It is the SQLite-specific
 * `InvalidCursorError`, so callers can handle every adapter's malformed cursor with one
 * `instanceof InvalidCursorError` or `code === "INVALID_CURSOR"` check.
 */
export class InvalidSqliteCursorError extends InvalidCursorError {
	constructor() {
		super(`cursor must be a non-empty opaque ID of at most ${MAX_OPAQUE_ID_LENGTH} characters`);
		this.name = "InvalidSqliteCursorError";
	}
}

/**
 * Thrown by `listAuditEvents()` for a cursor this adapter did not issue for the resource: not a
 * string of 1 to `MAX_AUDIT_CURSOR_LENGTH` characters holding a JSON `[occurred_at, event_id]`
 * pair of a safe integer and an event ID of 1 to `MAX_AUDIT_EVENT_ID_LENGTH` characters, or a pair
 * that names no audit event of this tenant and resource in its current incarnation (a cursor dies
 * with a deletion and re-creation). It is an `InvalidCursorError`, so
 * `code === "INVALID_CURSOR"` holds.
 */
export class InvalidSqliteAuditCursorError extends InvalidCursorError {
	constructor(
		message = `audit cursor must be a position this adapter issued, of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
	) {
		super(message);
		this.name = "InvalidSqliteAuditCursorError";
	}
}

/**
 * Thrown by `listPendingInvitations()` and `listAuditEvents()` when a stored row of the
 * invitation or audit table does not decode, when the resource's owner row has no incarnation
 * identifier (an install the migration has not upgraded), or when an audit page's continuation
 * cursor cannot be represented within `MAX_AUDIT_CURSOR_LENGTH`. These reads never answer a partial or empty
 * result in its place, so damaged storage cannot read as "no pending invitations" or as a
 * history that ends early. `table` is the unquoted sharing table name and `reason` says what did
 * not decode. `readAccess()` and `readAccessBatch()` keep failing closed instead.
 */
/**
 * A policy-store row that does not decode. Sharing classifies it as corruption
 * (`isPolicyStoreRowError`) from the name alone, so this class stays in the adapter package.
 */
export class PolicyStoreRowError extends Error {
	readonly table: string;
	readonly reason: string;

	constructor(table: string, reason: string) {
		super(`SQLite policy table ${table} holds a row this store cannot read: ${reason}`);
		this.name = "PolicyStoreRowError";
		this.table = table;
		this.reason = reason;
	}
}

export class SqliteSharingRowError extends Error {
	readonly code = "SQLITE_SHARING_ROW_INVALID" as const;
	readonly table: string;
	readonly reason: string;

	constructor(table: string, reason: string) {
		super(`Rolebook sharing table ${table}: ${reason}`);
		this.name = "SqliteSharingRowError";
		this.table = table;
		this.reason = reason;
	}
}

/**
 * Thrown when the database file is not in WAL mode. In rollback-journal modes an open read
 * snapshot on one connection makes another connection's COMMIT fail with SQLITE_BUSY, which the
 * adapter's deferred reads and immediate writes would turn into starvation and raw busy errors.
 * In-memory and temporary databases are exempt: no other connection can share them.
 */
export class SqliteJournalModeError extends Error {
	readonly code = "SQLITE_JOURNAL_MODE_UNSUPPORTED" as const;

	constructor() {
		super(
			"Rolebook sharing requires PRAGMA journal_mode = WAL on a file database; set it once, it persists in the file",
		);
		this.name = "SqliteJournalModeError";
	}
}

/**
 * Thrown when a sharing write transaction runs on a connection without `PRAGMA foreign_keys = ON`.
 * The composite foreign keys cascade resource deletes and moves into the live sharing tables;
 * without enforcement those cascades silently do nothing, so the adapter refuses to write.
 */
export class SqliteForeignKeysDisabledError extends Error {
	readonly code = "SQLITE_FOREIGN_KEYS_DISABLED" as const;

	constructor() {
		super(
			"Rolebook sharing requires PRAGMA foreign_keys = ON on every connection that writes sharing or application resource rows",
		);
		this.name = "SqliteForeignKeysDisabledError";
	}
}

export class ProtectedWritePostconditionError extends Error {
	readonly code = "PROTECTED_WRITE_POSTCONDITION_FAILED";
	constructor() {
		super("Protected update violated its declared postcondition");
		this.name = "ProtectedWritePostconditionError";
	}
}
