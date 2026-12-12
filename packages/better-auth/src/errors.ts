import { RolebookConfigurationError as SharingConfigurationError } from "@rolebook/sharing";
/**
 * Errors of the Better Auth plugin's server side. Construction and `init` failures are
 * configuration errors: they throw before any request is served, so a misconfigured deployment
 * fails closed instead of answering under the wrong database, session model or tenant source.
 */

/** Codes of `RolebookConfigurationError`, one per refused configuration. */
export type RolebookConfigurationCode =
	| "FOREIGN_KIT"
	| "DATABASE_MISMATCH"
	| "ADAPTER_UNSUPPORTED"
	| "STATELESS_SESSIONS_UNSUPPORTED"
	| "ORGANIZATION_PLUGIN_REQUIRED"
	| "MODEL_NAME_COLLISION"
	/**
	 * Member-removal cleanup is on but cannot be tied to one organization plugin: more than one is
	 * registered, or Better Auth would not run the organization plugin's own handler for an endpoint
	 * the cleanup depends on, so the cleanup could never run reliably.
	 */
	| "BETTER_AUTH_INCOMPATIBLE"
	| "TEAMS_REQUIRE_POSTGRES"
	| "SQLITE_FILE_IDENTITY"
	| "SQLITE_CONNECTION_POLICY"
	| "INVALID_OPTIONS"
	/**
	 * Drizzle or Prisma on PostgreSQL: the Drizzle schema or the Prisma client's data model and model
	 * queries, the live catalog, the pool role's privileges or Better Auth's own model and field names
	 * disagree about the user and member tables Rolebook reads.
	 */
	| "IDENTITY_SCHEMA_MISMATCH"
	/** A versioned kit used before `getRolebookMigrations(auth).apply()` has initialized it. */
	| "MIGRATIONS_PENDING"
	/** A versioned kit used after `kit.close()`. */
	| "KIT_CLOSED";

export class RolebookConfigurationError extends SharingConfigurationError<RolebookConfigurationCode> {
	constructor(code: RolebookConfigurationCode, message: string) {
		super(code, message);
		this.name = "RolebookConfigurationError";
	}
}

/** Internal: throw a `RolebookConfigurationError`. */
export function refuse(code: RolebookConfigurationCode, message: string): never {
	throw new RolebookConfigurationError(code, message);
}

/**
 * Thrown by `getRolebook(auth).forRequest()` when the request has no authenticated Better Auth
 * session, or the session has no active organization.
 */
export class RolebookUnauthenticatedError extends Error {
	readonly code = "UNAUTHENTICATED" as const;

	constructor(message = "No authenticated session with an active organization") {
		super(message);
		this.name = "RolebookUnauthenticatedError";
	}
}

/** The exact refusal of a versioned kit that `apply()` has not initialized yet. */
export function migrationsPendingError(): RolebookConfigurationError {
	return new RolebookConfigurationError(
		"MIGRATIONS_PENDING",
		"Rolebook migrations must be applied before versioned sharing is used",
	);
}

/** The exact refusal of a kit after `kit.close()`. */
export function kitClosedError(): RolebookConfigurationError {
	return new RolebookConfigurationError("KIT_CLOSED", "The Rolebook kit is closed");
}
