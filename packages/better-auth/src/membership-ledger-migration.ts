import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import type {
	LedgerMigrationResult,
	LedgerMigrationValidation,
} from "./membership-ledger-migration-plan.js";
/**
 * Internal (no package export, no caller yet): the explicit offline ledger migration of increment
 * 1B.2b.
 *
 * It provisions, and validates, exactly the three empty ledger relations the 1B.1 binding
 * verifier reads (`membership-binding.ts`): deployment, families and bindings. Nothing calls it
 * automatically; no kit option, `getRolebookMigrations()` step or public module reaches it.
 *
 * - `statements()`: the fresh DDL, frozen and deterministic, in dependency order (deployment, its
 *   singleton index, families, bindings). A preview only: running it is not migrating, because
 *   only `apply` validates what it created before committing.
 * - `validate(connection)`: `absent`, `partial` (with the present and missing roles),
 *   `incompatible` (a reason, the relation and the catalog name concerned) or `migrated`, frozen.
 *   Its transaction is always rolled back. A catalog name longer than 128 UTF-16 code units (only
 *   SQLite allows one) is omitted from the refusal, never truncated; validation and the error
 *   `apply` throws carry the same detail.
 * - `apply(connection)`: with all three names free, creates them (no `IF NOT EXISTS`), checks the
 *   full layout and commits: `created`. With exactly the migration's three relations present,
 *   empty or not, changes nothing and rolls back: `already_migrated`. A partial or incompatible
 *   layout throws `MembershipLedgerMigrationError` (bounded structural detail) and is never
 *   repaired, completed or dropped.
 *
 * What a result means: only that, in that transaction, the three relations had (or now have)
 * exactly the migration's layout. Never that they are empty, fresh, enrolled, admitted or ready:
 * the migrator never reads application data or ledger rows, never writes a row and returns no
 * proof. A stable provisioning anchor independent of editable names, a complete catalog
 * inventory, writer fencing and enrollment are separate, later reviews. A deployment provisioned
 * here still verifies as `deployment_missing`.
 *
 * Configuration (`createMembershipLedgerMigrator({ dialect, ledger, lockTimeoutMs? })`), captured
 * once, strictly; any error is a `RolebookConfigurationError`:
 *
 * - `ledger.deployment`, `ledger.families`, `ledger.bindings`: three distinct SQL names (1 to 63
 *   ASCII letters, digits or `_`; SQLite folds ASCII case), quoted. Names starting with `rblm_`
 *   (the migration's derived names), `sqlite_` or `pg_` are reserved.
 * - PostgreSQL: `ledger.schema` is required: an existing schema, never `pg_*` or
 *   `information_schema` (no schema is created). SQLite: always `main`; no `schema` option.
 * - `lockTimeoutMs` (PostgreSQL only): 1 to 600000, default 5000, the transaction's `lock_timeout`.
 * - Derived names, short and deterministic, never truncated: `rblm_<tag>_<16 hex digits of a
 *   SHA-256 of the table name>`, for the PostgreSQL primary keys (`dpk`, `fpk`, `bpk`) and the
 *   singleton index (`one`); all names of one plan must be distinct as the dialect compares them.
 *
 * The layout (columns in this order; PostgreSQL `pg_catalog.text COLLATE pg_catalog."C"` and
 * `pg_catalog.int8` (`bigint`), spelled so in the DDL; SQLite `STRICT` rowid tables of `main` with
 * `TEXT` (BINARY) and `INTEGER`; no default, generated or identity column; every column NOT NULL
 * but the two incarnations):
 *
 * - deployment `(deployment_id, status, source, catalog)`, primary key `(deployment_id)`, and a
 *   unique index on a constant (`((true))`, SQLite `((1))`): at most one row in this table. It
 *   cannot establish one deployment across other ledger names.
 * - families `(deployment_id, family, storage, status)`, primary key the first two.
 * - bindings `(deployment_id, tenant_id, subject_type, subject_id, mode, generation, state,
 *   membership_incarnation, user_incarnation)`, primary key the first four.
 * - Named checks: non-empty identifiers, status and state (`<> ''`); `source`, `catalog` and
 *   `storage` JSON objects (PostgreSQL `IS JSON OBJECT`, SQLite `json_valid` and `json_type`);
 *   `subject_type = 'user'`; `generation >= 1`; `mode` `single` with no membership incarnation or
 *   `membership-table` with a non-empty one; a user incarnation NULL or non-empty. Families and
 *   bindings each reference the deployment's key, immediate, `ON UPDATE RESTRICT ON DELETE
 *   RESTRICT` (SQLite: within `main`, unqualified). No other index or constraint.
 *
 * Validation is of the whole layout, conservatively: an independently authored equivalent may be
 * refused. PostgreSQL 17/18: the exact schema and OIDs, ordinary permanent heap tables (no
 * partition, typed table, inheritance either way, rule, row security or user trigger), columns in
 * order with native types, collations, nullability (and PostgreSQL 18's NOT NULL constraints),
 * every constraint validated, enforced and immediate, checks compared with PostgreSQL's own
 * deparse, the foreign keys' catalog target, columns and actions and exactly their four generated
 * internal triggers (matched by side, RI routine and event, never by name: immediate, bound to
 * the key's index, enabled in origin mode on both the child and the deployment), and live, ready,
 * valid, immediate default B-tree primary keys and the singleton expression, nothing else; UTF8
 * server and client encodings. SQLite 3.54.0: `main.sqlite_schema`'s stored statements compared
 * exactly with the canonical ones (SQLite drops the `main.` qualifier), the native main-qualified
 * PRAGMAs for tables, columns, indexes and foreign keys, and the inspector's trigger rule, TEMP
 * triggers included. A namesake in another database is never consulted for the layout.
 *
 * Ownership, through the private runtime (`membership-runtime.ts`), never a caller's transaction:
 *
 * - PostgreSQL: a pool as for `withPostgresBindingWrite`; its own checkout in READ COMMITTED READ
 *   WRITE (so a catalog read after a wait sees what committed meanwhile). First a transaction-local
 *   `lock_timeout` and `search_path` (`pg_catalog, pg_temp`: no schema of the caller's path, and no
 *   temporary type, resolves a name of the migration; PostgreSQL restores the caller's own at
 *   commit, rollback or error), then transaction advisory locks of the three physical names in
 *   ascending key order (validate too), then the catalog inventory of every planned name. Present
 *   tables are locked in dependency order (`ACCESS EXCLUSIVE` to apply, `ACCESS SHARE` to
 *   validate) and their identity confirmed again after the locks. The advisory locks coordinate
 *   migrators only: no claim is made about arbitrary concurrent DDL. A lock timeout, deadlock or
 *   any other database failure propagates after the rollback; nothing retries.
 * - SQLite: a connection with no transaction open, as for the inspector (fresh statements,
 *   finalized after each use, `safeIntegers` supported); `BEGIN IMMEDIATE`; `query_only` refused;
 *   `apply` requires `PRAGMA foreign_keys` on (it never changes a connection setting; every later
 *   writer must require it too). A present layout is reported only after an empty scratch table of
 *   `main` (a fresh `rblm_probe_` name, checked free), created in a savepoint rolled back at once,
 *   proved `main` writable without opening any ledger; the outer rollback then leaves observers'
 *   schema and data versions unchanged.
 *
 * Offline assumptions: provisioning runs as a controlled maintenance step, with no application or
 * Sharing writer and no other schema change on these names. The migration needs no application
 * tables, no grants and no second transaction; it grants nothing and creates no schema.
 *
 * Errors: configuration, `RolebookConfigurationError`; a refused layout on `apply`,
 * `MembershipLedgerMigrationError`; a database or driver failure, the original error; an ownership,
 * encoding or uncertain-cleanup failure, `ConsistencyUnavailableError` (SQLite `foreign_keys` off
 * on `apply`: `unsupported_mode`).
 */

export type {
	LedgerIncompatibility,
	LedgerMigrationRefusal,
	LedgerMigrationResult,
	LedgerMigrationValidation,
	LedgerRole,
} from "./membership-ledger-migration-plan.js";
export { MembershipLedgerMigrationError } from "./membership-ledger-migration-plan.js";
export { createMembershipLedgerMigrator } from "./membership-runtime.js";

export interface MembershipLedgerMigrator {
	readonly dialect: Dialect;
	/** The fresh DDL, frozen; the same array on every call. */
	statements(): readonly string[];
	validate(
		connection: BindingPgPool | InspectionSqliteDatabase,
	): Promise<LedgerMigrationValidation>;
	apply(connection: BindingPgPool | InspectionSqliteDatabase): Promise<LedgerMigrationResult>;
}
