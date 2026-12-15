import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { SchemaInspection } from "./membership-inspection-checks.js";
/**
 * Internal (no package export, no caller yet): the offline schema inspection of increment 1B.2a.
 *
 * It answers one question about the physical configuration a binding verifier captures: in this
 * transaction, are the 1A source tables (the Better Auth user table, and the membership table in
 * membership-table mode) and the three ledger relations 1B.1 reads structurally compatible with
 * what the readers rely on? The answer is `{ compatible: true }` or the first incompatibility
 * found, as data. It is no proof, capability or readiness flag: nothing is cached, nothing is
 * written, and a later enrollment must repeat these checks inside its own fenced transaction. It
 * checks columns, keys and relations only, never stored rows, resource families, check
 * constraints, foreign keys, singleton indexes or provenance, and it certifies no unqualified
 * consumer of these tables.
 *
 * Its only runtime export is `createMembershipSchemaInspector`, the fixed entry point of the
 * shared private runtime (`membership-runtime.ts`). The checks themselves
 * (`membership-inspection-checks.ts`) are pure and never open, own or end a transaction: each
 * `inspect` call runs them in a transaction owned by the binding write runners' own ownership and
 * cleanup code, always rolled back, through a statement function that the owner revokes when they
 * settle. No export takes or returns a statement function, and nothing here touches a write lease.
 *
 * Requirements (each relation in lock order: deployment, families, membership when present, user,
 * bindings; the first failure is reported):
 *
 * - Sources: only the configured columns are checked; other columns are allowed. The user ID is
 *   non-null and unique alone; the membership tenant and subject are non-null and unique as exactly
 *   that pair, in either column order. Identifiers are text (PostgreSQL `text`, `varchar` or native
 *   `uuid`; the user ID and membership subject both `uuid` or both text). Incarnations, tenure and
 *   text eligibility are text (`text` or `varchar`); boolean eligibility `bool` (SQLite `INTEGER`).
 *   They may be nullable: the readers still refuse a row without the required evidence. No
 *   generated or hidden input.
 * - Ledgers: exactly the columns of the `membership-binding.ts` header, `text` (SQLite `TEXT`)
 *   except the generation, `int8` (SQLite `INTEGER`). Every column is non-null except
 *   `membership_incarnation` and `user_incarnation`, which must accept NULL. No default, identity or
 *   generated column, and no user trigger (SQLite: none in `main`, and no TEMP trigger of that
 *   table name unless its stored header names an attached or temporary schema explicitly; an
 *   unqualified, `main`, unreadable or over-long header is refused).
 * - Keys: (user ID), (tenant, subject), (deployment_id), (deployment_id, family) and
 *   (deployment_id, tenant_id, subject_type, subject_id). Only a full, unconditional, immediate
 *   unique index (or the primary key) on exactly those real columns proves one: INCLUDE columns
 *   and auxiliary parts are ignored; an expression, a predicate, a wider key or a prefix proves
 *   nothing; other indexes change nothing.
 * - PostgreSQL 17/18: each relation is resolved in its exact schema (a resolved schema is required
 *   for each, a configuration error otherwise), and must be an ordinary permanent table, not a
 *   partition, with no inheritance in either direction (`pg_inherits`), no rewrite rule and no row
 *   security. Native `pg_catalog` types only (a domain is not its base type). Source text uses a
 *   deterministic collation and ledger text `pg_catalog."C"`. A key's index is a live, ready, valid,
 *   immediate B-tree whose every key part (of `indnkeyatts`) is a plain column with that column's
 *   collation and the built-in default operator class for its type. A NOT NULL constraint left
 *   NOT VALID (PostgreSQL 18) does not count. The role needs USAGE on each schema, SELECT on each
 *   required column and UPDATE on some column of each relation (`FOR SHARE`), each checked
 *   separately, and then the real statements must run under it: first `LOCK TABLE ONLY ... IN
 *   ACCESS SHARE MODE` on every relation in lock order, before any statement takes a snapshot
 *   (the lock blocks DDL that needs ACCESS EXCLUSIVE, nothing else: no writer fence is claimed),
 *   last a `FOR SHARE` statement per relation shaped like 1B.1's (its columns, its order by key text
 *   and `ctid`) that matches no row. The server and client encodings must be UTF8.
 * - SQLite: each relation is an ordinary table of `main` (temporary and attached relations never
 *   stand in for it); ledgers are STRICT, sources may be ordinary tables whose rows the readers
 *   check per value. All catalog metadata comes from the native main-qualified PRAGMAs
 *   (`PRAGMA main.table_list`, `table_xinfo`, `index_list`, `index_xinfo`, with quoted literal
 *   arguments), which no table of any name can shadow. Declared types are exactly `TEXT` and
 *   `INTEGER`; nullability is read from `table_xinfo` (`notnull`), even for a TEXT PRIMARY KEY.
 *   Every participating text column is declared BINARY: read from an inherited-collation probe
 *   index (`CREATE INDEX main.<probe> ON <table> (<columns>) WHERE 0`, no COLLATE, after a
 *   collision check) inside a savepoint that is rolled back and released at once, so a BINARY
 *   index cannot hide a NOCASE column. That probe also proves `main` writable: it fails on a
 *   read-only connection, and every relation runs it, so no compatible result exists without it.
 *   Key parts come from `index_list` and `index_xinfo` (unique, not partial, key parts in `seqno`
 *   order with `cid >= 0`, the column's name and BINARY).
 *
 * Errors: a configuration error is a `RolebookConfigurationError` when the inspector is built; an
 * incompatible shape is the result; a database, driver, encoding or ownership failure throws. No
 * row value is read or reported: only relation roles, configured column names and catalog facts.
 */

export type {
	SchemaIncompatibility,
	SchemaInspection,
	SchemaRelationRole,
} from "./membership-inspection-checks.js";
export { createMembershipSchemaInspector } from "./membership-runtime.js";

/** The trusted SQLite connection of a schema inspection (bun:sqlite `Database`). */
export interface InspectionSqliteDatabase {
	/** A fresh, uncached statement; the inspection finalizes each one after its single use. */
	prepare(sql: string): { all(...parameters: never[]): unknown[]; finalize(): void };
	readonly inTransaction: boolean;
	/** bun:sqlite: `close(true)` finalizes every outstanding statement and closes at once. */
	close(throwOnError?: boolean): void;
}

export interface MembershipSchemaInspector {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/**
	 * Inspect, in a transaction this inspector owns and always rolls back: a PostgreSQL pool as for
	 * `withPostgresBindingWrite`, or a SQLite connection with no transaction open, as for
	 * `withSqliteBindingWrite`. Nothing is cached between calls.
	 */
	inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<SchemaInspection>;
}
