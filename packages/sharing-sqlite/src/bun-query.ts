/*
 * `@rolebook/sharing-sqlite/bun-query`: the worker-backed SQLite executor, Bun only. Its query-lease
 * capability is internal to this package and is not exported.
 */
export { createBunSqliteQueryExecutor, type SqliteQueryExecutor } from "./bun-query-executor.js";
export { QueryCloseError } from "@rolebook/sharing/internal/transaction-runtime";
