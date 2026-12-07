/*
 * The one error of the worker executor that stays internal to this package. The shared
 * `QueryConfigurationError` and `QueryCloseError` are implemented once in `@rolebook/sharing` and
 * reached through `@rolebook/sharing/internal/transaction-runtime`; they are not defined here. This
 * module is part of the worker thread's module graph, so it imports nothing.
 */

/**
 * The worker executor cannot serve this call: it is closed, every connection is leased, a query
 * lease's deadline elapsed, a message exceeded its IPC cap, or a worker stopped or misbehaved. It
 * carries no detail. Internal to this package; the query factory maps it to `QUERY_UNAVAILABLE`.
 */
export class QueryUnavailableError extends Error {
	readonly code = "QUERY_UNAVAILABLE" as const;

	constructor() {
		super("Authorized query executor unavailable");
		this.name = "QueryUnavailableError";
	}
}
