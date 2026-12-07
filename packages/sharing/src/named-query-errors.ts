/**
 * The two fixed errors of the named authorized query factories. Both carry a fixed code and a
 * fixed message and never a cause, so neither can carry a configuration value, a driver error or a
 * connection detail. The driver packages export these classes from their roots; one class object
 * exists per bundled copy of `@rolebook/sharing`, so `instanceof` across separately bundled
 * duplicate copies is not promised. Branch on `code`.
 */

/** A named query factory, registry or trusted tenant binding is invalid or unsupported. */
export class QueryConfigurationError extends Error {
	readonly code = "QUERY_CONFIGURATION_INVALID" as const;
	constructor() {
		super("Invalid authorized query configuration");
		this.name = "QueryConfigurationError";
	}
}

/** `close()` could not confirm, within its bound, that every owned page had been cleaned up. */
export class QueryCloseError extends Error {
	readonly code = "QUERY_CLOSE_FAILED" as const;
	constructor() {
		super("Authorized query cleanup incomplete");
		this.name = "QueryCloseError";
	}
}
