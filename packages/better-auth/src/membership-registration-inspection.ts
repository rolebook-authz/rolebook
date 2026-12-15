import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import type { RegistrationInspection } from "./membership-registration-inspection-checks.js";
/**
 * Internal (no package export, no caller yet): the offline registration inspection of increment
 * 1B.2d.1.
 *
 * It answers one question about the physical catalog a binding verifier captures: in this
 * transaction, do the declared Sharing registries hold exactly the registrations the plan
 * expects? Those registries are the plan's `exact_registration` relations: on PostgreSQL the
 * Sharing descriptor binding and the control descriptor profile; on SQLite those two and the
 * descriptor hierarchy binding. The answer is `{ registrationsMatch: true }`, or
 * `{ registrationsMatch: false, relation, reason }` with the first refusal found, in that role
 * order. A match says nothing else: not that any other application, ledger, family, seed or
 * extension table exists, is valid or is empty, not freshness, exclusive use, readiness,
 * authorization or permission to enroll. Nothing is cached or written, and a later combined
 * inspection or writer must repeat these checks inside its own transaction; separate successful
 * inspections never combine into proof.
 *
 * Its only runtime export is `createMembershipRegistrationInspector`, the fixed entry point of
 * the shared private runtime (`membership-runtime.ts`), built from the same binding options and
 * context as `createMembershipSchemaInspector` and captured once at construction. The checks
 * (`membership-registration-inspection-checks.ts`) are pure and never open, own or end a
 * transaction: each `inspect` call runs them in a transaction owned by the runtime's own
 * ownership and cleanup code, always rolled back, through a statement function the owner revokes
 * when they settle. No export takes or returns a statement function or a callback.
 *
 * Requirements, checked for every registry before any registration row is read:
 *
 * - Shape: exactly the declared column names (compared by name, never by position), each a plain
 *   native text column (PostgreSQL `text`, SQLite STRICT `TEXT`) with no default, identity,
 *   generated or hidden form. Columns are NOT NULL (PostgreSQL: and validated), except the three
 *   PostgreSQL `hierarchy_control_*` columns of the Sharing descriptor binding, whose nullability
 *   is not checked, and SQLite's `collation_validation`, which must accept NULL and is never read.
 *   Missing, extra or differently shaped columns, or a wrong relation kind, are
 *   `relation_incompatible`. Keys, indexes, triggers, collations, adapter health and writability
 *   are not checked; the adapters' own triggers are allowed.
 * - PostgreSQL 17/18 (only 18 exercised by this increment's tests): a transaction-local
 *   `lock_timeout` of 5 s, then `LOCK TABLE ONLY ... IN ACCESS SHARE MODE` on each registry in
 *   role order before any statement takes a snapshot (a missing schema or table is
 *   `relation_missing`, a refused lock `privilege_missing`, a lock timeout a thrown failure). Each
 *   is an ordinary permanent table, not a partition, with no inheritance either way, no rule and
 *   no row security. The role needs USAGE on its schema and SELECT on each read column and on the
 *   `tableoid` system column: table-level SELECT grants both, with no write privilege, while
 *   column-level SELECT on the declared columns alone does not grant `tableoid` and is
 *   `privilege_missing`. The Sharing descriptor binding must also be what its quoted bare name
 *   resolves to under the caller's own `search_path` (`to_regclass`), else `resolution_mismatch`;
 *   the control registry is always read schema-qualified. Rows are read with `FROM ONLY`. Server
 *   and client encodings must be UTF8. Every catalog comparison names its built-in
 *   `pg_catalog` operator on explicitly typed operands, so the caller's `search_path` (never
 *   changed) cannot substitute another operator.
 * - PostgreSQL relation identity: the relation inspected must be one this backend locked (it
 *   holds a granted ACCESS SHARE lock on it); once all are verified, this backend's ACCESS SHARE
 *   locks outside the system catalogs must be exactly those on the verified registries (a locked
 *   view also locks every relation it reads); and each row read must come from its relation
 *   (`tableoid`) through no other relation (no new lock but on its indexes, its TOAST storage or
 *   the system catalogs), whatever the number of rows. Detected inconsistencies between the
 *   locked relation set, the verified metadata and the row read's identity throw
 *   `ConsistencyUnavailableError` (`dependency_unavailable`). An unqualified Sharing-name
 *   resolution mismatch remains `resolution_mismatch`, and insufficient privileges remain
 *   `privilege_missing`. Other database errors (such as a missing projected column, `42703`)
 *   propagate as described under Errors. Concurrent schema changes can produce any of these
 *   outcomes.
 * - SQLite: each registry is an ordinary STRICT table of `main`, found through the native
 *   main-qualified `PRAGMA main.table_list` and `table_xinfo` with quoted literal arguments, so a
 *   temporary or attached table of the same name is never read in its place. Text is read as the
 *   hex of its stored bytes and decoded strictly in the database encoding, as in
 *   `membership-evidence.ts`.
 *
 * Rows: at most one more than the number of planned families is read from each registry, with no
 * filter, join, `DISTINCT` or ordering. Each projected field is returned only when it is text of
 * at most the longest expected value of that field in bytes (in any supported encoding), so an
 * over-long value fails instead of being truncated. Each expected row is consumed once by its
 * exact prefix and every field compared exactly in application code. A missing, extra,
 * duplicate, null, malformed, over-long or different row is `registration_mismatch`.
 *
 * Errors: a configuration error is a `RolebookConfigurationError` when the inspector is built; a
 * recognized structural refusal is the result; a database, driver, encoding, timeout, busy,
 * cancellation or ownership failure (an unconfirmed rollback included) throws. No row value or
 * catalog text is ever reported.
 */

export type {
	RegistrationInspection,
	RegistrationRefusal,
	RegistrationRelationRole,
} from "./membership-registration-inspection-checks.js";
export { createMembershipRegistrationInspector } from "./membership-runtime.js";

export interface MembershipRegistrationInspector {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/**
	 * Inspect, in a transaction this inspector owns and always rolls back: a PostgreSQL pool as for
	 * `withPostgresBindingWrite`, or a SQLite connection with no transaction open, as for
	 * `withSqliteBindingWrite`. Nothing is cached between calls.
	 */
	inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<RegistrationInspection>;
}
