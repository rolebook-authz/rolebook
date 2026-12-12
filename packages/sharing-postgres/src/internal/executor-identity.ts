/**
 * Internal entry point for first-party Rolebook packages, not application API: whether an executor
 * is the one `createPgExecutor(pool)` built over exactly that pool. `@rolebook/better-auth` loads it
 * only for a kit that serves delegated operations, so the membership fences and grant writes run on
 * the database Better Auth authenticates against. Present from `@rolebook/sharing-postgres` 1.2.0.
 */
export { isPgExecutorForPool } from "../pg-executor.js";

/** The predicate's type, for a caller that loads this entry dynamically. */
export type PgExecutorPoolPredicate = (executor: unknown, pool: unknown) => boolean;
