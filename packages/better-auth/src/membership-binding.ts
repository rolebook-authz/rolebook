import type { QueryExecutor } from "./directory.js";
import type { MembershipCatalogOptions } from "./membership-catalog.js";
/**
 * Internal (no package export, no caller yet): the same-snapshot binding verifier of increment
 * 1B.1.
 *
 * It answers one question through the executor supplied per call: in one committed state of the
 * database, is this deployment enrolled exactly as configured, with its complete resource family
 * catalog, and does each requested subject have exactly one eligible source (the 1A evidence) and
 * exactly one active binding whose incarnations match it? The answer is immutable evidence tied to
 * each binding's generation, or a refusal. It is never an authorization result, and it creates,
 * retires or advances nothing: no statement it runs writes.
 *
 * The durable facts are read from three ledger relations, named by the configuration. Nothing
 * creates them automatically: the internal offline ledger migration of increment 1B.2b
 * (`membership-ledger-migration.ts`) creates them empty when explicitly applied, and tests create
 * fixtures. No migration enrolls a deployment or writes a row. On SQLite every relation the verifier reads,
 * the three ledger relations and the source's user and membership tables alike, is named in the
 * durable `main` schema, on reads and writes: a temporary or attached relation of the same name is
 * never read, and a relation missing from `main` is a database error (the 1A source's own rule).
 *
 * - deployment `(deployment_id, status, source, catalog)`: one row per deployment. `status` must
 *   be `enrolled`. `source` and `catalog` hold canonical JSON (keys sorted, no whitespace) of the
 *   evidence source configuration and of the complete family catalog, compared as exact text.
 *   `catalog` is the physical catalog planner's versioned envelope (`membership-catalog.ts`,
 *   `version` 1: dialect, Sharing schema, every family's storage and the null extension slots),
 *   so any other text, including the earlier unversioned family map, is `deployment_mismatch`.
 *   The deployment identity is configured explicitly, independent of any table prefix.
 * - families `(deployment_id, family, storage, status)`: one `enrolled` row per family, `storage`
 *   the planner's canonical JSON of its physical mapping (`expectedStorage`). The rows must be
 *   exactly the configured catalog, which must also be exactly the deployment's recorded catalog:
 *   a partial configuration over a partial enrollment still fails against the recorded catalog.
 *   Under a matching envelope, a row whose storage differs, the earlier three-field storage
 *   included, is `catalog_mismatch`.
 * - bindings `(deployment_id, tenant_id, subject_type, subject_id, mode, generation, state,
 *   membership_incarnation, user_incarnation)`: the current binding of one subject in one tenant.
 *   `state` must be `active`, `mode` the configured mode, `generation` a positive `bigint`
 *   (SQLite `integer`), read as decimal text and compared as a `bigint`, never a JavaScript number.
 *   `membership_incarnation` is present exactly in membership-table mode and `user_incarnation`
 *   exactly when the user incarnation column is configured; each present one must equal the
 *   evidence, an absent one must be SQL NULL.
 *
 * Exact types throughout: ledger text must be declared `text` or `varchar` on PostgreSQL and have
 * the `text` storage class on SQLite (read as stored bytes, as in 1A), the generation `int8` or the
 * `integer` storage class. Every relation is matched by its keys and every candidate row is read
 * back exactly before any status is considered, so a duplicate, including one only a non-exact
 * collation matched, refuses. The 1A source checks apply unchanged, including duplicates where one
 * row matches and another is ineligible or mismatched.
 *
 * One statement, one snapshot: every fact (deployment, families, and for each subject its source
 * rows and its binding) is read by a single statement, each relation's candidate rows aggregated
 * as JSON text by a scalar subquery, and checked per requested key exactly as 1A does.
 *
 * - Read (`purpose: "read"`, strict pages): through the executor supplied per call (a transaction
 *   connection or a pool), exactly one statement, so one statement snapshot. No locks, no writes,
 *   valid in a READ ONLY transaction and under SQLite `query_only`.
 * - Write (`purpose: "write"`): only through a lease from `withPostgresBindingWrite` or
 *   `withSqliteBindingWrite` (below, in this module), never an executor: the runner owns the
 *   transaction and its connection, and the lease exposes neither. A missing, foreign,
 *   wrong-dialect, expired or busy lease is refused before anything is read. On PostgreSQL the
 *   transaction is SERIALIZABLE, so all its statements share one snapshot: first one locking
 *   statement per relation, awaited in this order: the deployment row, the family rows, the
 *   membership rows (membership-table mode), the user rows, the binding rows. Within a relation the
 *   rows are locked (`FOR SHARE`) in ascending byte order of their key text, then by physical
 *   position, whatever the order or repetition of the requested subjects. Then the facts statement
 *   above, without locks, in the same snapshot; it also reports the isolation. A conflicting
 *   committed change raises a serialization failure (40001), which propagates: the owner retries
 *   the whole attempt. On SQLite the runner's `BEGIN IMMEDIATE` transaction holds the database
 *   write lock and the facts statement is the only one.
 *
 * Each locking statement is bounded by `LIMIT`: one more row than the most a verified outcome can
 * use (one deployment, the catalog's families, one row per distinct subject). Should more match,
 * some key has a duplicate, and the facts statement, which reads every key separately, refuses.
 * So whenever evidence is returned, every row it rests on was locked first.
 *
 * Commit and retry belong to the runner's caller. The evidence carries each generation so a later
 * step in the same owned transaction can compare it (`expectedGeneration`).
 *
 * Refusals are data, not errors: a foreign tenant in single mode (refused before any read, even
 * for an empty subject list), a non-`user` subject, or missing, ambiguous, pending, malformed or
 * mismatched facts. Database errors, encoding and isolation failures, and a malformed driver
 * answer throw.
 *
 * The trusted write owners. A binding write verification runs only inside a transaction a runner
 * of this module opened itself, on one connection it holds exclusively, and only through the lease
 * it hands to `operation`. The lease is an opaque frozen object with no properties: no query
 * method, no transaction control and no route to the connection. It is recognized by identity in a
 * module-private `WeakMap`, so a structural look-alike, an executor, a pool, a caller-managed
 * transaction or a type assertion is never a lease. A lease is valid only while its `operation`
 * runs, for one verification at a time. The code that runs statements through a lease is private
 * to this module and reachable only through `verify({ purpose: "write" })`, which runs the fixed
 * verification statements and nothing else: no export, internal or not, turns a lease into a query
 * method, a callback or a connection.
 *
 * - PostgreSQL: a trusted driver pool without pipelining (its `options.pipeline` omitted or
 *   `false`; any other pool is refused before any checkout), and one client that pool itself
 *   announced as checked out (its `acquire` event), held by no other runner and itself not
 *   pipelining. It must report the idle status (`I`) before and again after an
 *   empty synchronizing query, which waits out anything a previous borrower left running; any other
 *   status (an open or failed transaction left on a pooled client, or an unknown one), a failed or
 *   slow synchronization refuses and the client is destroyed, never committed or rolled back. Then
 *   `BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE`, owned only once the server confirmed it and
 *   the status is `T`, checked with `SHOW` (which takes no snapshot, so a later owner can still take
 *   its own locks first in the same transaction).
 * - SQLite: one connection with no transaction open. `BEGIN IMMEDIATE` takes the database write
 *   lock before anything is read. A `query_only` connection refuses; a read-only one, where
 *   `BEGIN IMMEDIATE` opens only a read transaction, fails a zero-row write probe on the verifier's
 *   own bindings ledger table, which persists nothing (see `withSqliteBindingWrite`). No header or
 *   application value is ever assigned.
 *
 * Nothing but this module issues statements in that transaction while the lease lives: no
 * savepoint exists in it, so no rollback to an earlier point can release the verifier's locks.
 * When `operation` settles, the lease is revoked first; outstanding statements are drained; then
 * the transaction commits only if `operation` returned, no verification was still running, and no
 * statement or verification failed (a failure the operation caught is still a failure: the
 * original error is thrown). Every other path rolls back, and a connection in an unknown state is
 * discarded (a PostgreSQL client destroyed; a SQLite connection closed with `close(true)` and never
 * accepted again), the original error still the one thrown. Nothing retries: a serialization failure (40001) or `SQLITE_BUSY` reaches the caller,
 * which retries the whole attempt.
 *
 * Same-transaction resource work and Sharing's barrier, commit and retry are a later increment:
 * they will run in this same owned transaction, beside the verification, never in a second one.
 *
 * Where it runs: this module declares the contract and re-exports its runtime entry points, the
 * same six as before, from the private runtime it shares with the 1B.2a schema inspection
 * (`membership-runtime.ts`). That runtime keeps the leases, the code that runs statements through
 * them and the transaction ownership and cleanup code of both runners module-private; the
 * inspection reaches the owners only through its own fixed, always rolled back entry point and
 * never touches a lease. "This module" above means this module with that runtime: no other module
 * runs a statement in a runner's transaction. The configuration capture is shared too
 * (`membership-binding-config.ts`), and it plans the family catalog once through the physical
 * catalog planner (`membership-catalog.ts`), which this module imports for its types only.
 */

export interface BindingVerifierOptions {
	/** The 1A evidence source options (`single` or `membership-table`). */
	readonly tenancy: unknown;
	/** The stable deployment identity. */
	readonly deploymentId: string;
	readonly ledger: {
		/** PostgreSQL only; defaults to the Better Auth tables' schema. */
		readonly schema?: string;
		readonly deployment: string;
		readonly families: string;
		readonly bindings: string;
	};
	/**
	 * The complete family catalog: the physical catalog planner's input (resource types, their
	 * descriptor projections and, on PostgreSQL, the one Sharing schema), planned once at
	 * construction. Callbacks in a descriptor are never called or retained.
	 */
	readonly catalog: MembershipCatalogOptions;
}

export interface BindingSubject {
	readonly type: string;
	readonly id: string;
	/** When given, the binding's generation must be exactly this. */
	readonly expectedGeneration?: bigint;
}

interface BindingVerificationTarget {
	readonly tenantId: string;
	readonly subjects: readonly BindingSubject[];
}

/** A strict page read: one unlocked statement through the caller's executor. */
export interface BindingReadInput extends BindingVerificationTarget {
	readonly purpose: "read";
	readonly executor: QueryExecutor;
	readonly lease?: never;
}

/** A write: only through the lease of an owned write transaction, never an executor. */
export interface BindingWriteInput extends BindingVerificationTarget {
	readonly purpose: "write";
	readonly lease: BindingWriteLease;
	readonly executor?: never;
}

export type BindingVerificationInput = BindingReadInput | BindingWriteInput;

/** One subject's binding, as read in the verified snapshot. Never a permission. */
export interface BoundSubject {
	readonly type: "user";
	readonly id: string;
	readonly generation: bigint;
	readonly membershipIncarnation?: string;
	readonly userIncarnation?: string;
}

export interface BindingEvidence {
	readonly deploymentId: string;
	readonly mode: "single" | "membership-table";
	readonly tenantId: string;
	readonly subjects: readonly BoundSubject[];
}

export type BindingRefusal =
	| "foreign_tenant"
	| "subject_kind"
	| "deployment_missing"
	| "deployment_ambiguous"
	| "deployment_mismatch"
	| "deployment_pending"
	| "catalog_mismatch"
	| "catalog_pending"
	| "source_missing"
	| "binding_missing"
	| "binding_ambiguous"
	| "binding_malformed"
	| "binding_inactive"
	| "incarnation_mismatch"
	| "generation_mismatch";

export type BindingVerification =
	| { readonly verified: true; readonly evidence: BindingEvidence }
	| { readonly verified: false; readonly reason: BindingRefusal };

export interface MembershipBindingVerifier {
	readonly mode: "single" | "membership-table";
	verify(input: BindingVerificationInput): Promise<BindingVerification>;
}

export { MAX_BINDING_FAMILIES } from "./membership-binding-config.js";
export {
	BindingWriteLeaseError,
	createMembershipBindingVerifier,
	MAX_BINDING_SUBJECTS,
	withPostgresBindingWrite,
	withSqliteBindingWrite,
} from "./membership-runtime.js";

declare const leaseBrand: unique symbol;

/** An opaque write lease: no methods, no SQL. Valid only inside its runner's operation. */
export interface BindingWriteLease {
	readonly [leaseBrand]: true;
}

export type BindingWriteLeaseErrorCode = "LEASE_EXPIRED" | "LEASE_BUSY" | "LEASE_UNAWAITED";

/** A client of the trusted driver pool (pg 8), as its pool hands it out. */
export interface BindingPgClient {
	/** pg `Client.pipeline`: must be exactly `false`. */
	readonly pipeline?: boolean;
	query(
		sql: string,
		values?: unknown[],
	): Promise<{ readonly rows: readonly unknown[]; readonly command?: string | null }>;
	release(destroy?: boolean): void;
	getTransactionStatus(): string | null;
	on(event: "error", listener: (error: Error) => void): unknown;
	removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * The trusted driver pool (pg 8 `Pool`): an event emitter that announces each checkout (`acquire`)
 * and each return (`release`) with the client itself. Only a pool without pipelining is supported.
 */
export interface BindingPgPool {
	/** pg `Pool.options`: `pipeline` must be omitted or `false`. */
	readonly options: { readonly pipeline?: boolean | undefined };
	connect(): Promise<BindingPgClient>;
	on(event: "acquire", listener: (client: BindingPgClient) => void): unknown;
	on(event: "release", listener: (error: unknown, client: BindingPgClient) => void): unknown;
}

/** The trusted SQLite connection (bun:sqlite `Database`). */
export interface BindingSqliteDatabase {
	query(sql: string): { all(...parameters: never[]): unknown[] };
	readonly inTransaction: boolean;
	/** bun:sqlite: `close(true)` finalizes every outstanding statement and closes at once. */
	close(throwOnError?: boolean): void;
}
