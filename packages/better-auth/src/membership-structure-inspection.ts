import type { BindingPgPool } from "./membership-binding.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
import type { StructureInspection } from "./membership-structure-inspection-checks.js";
/**
 * Internal (no package export, no caller yet): the offline physical structure inspection of
 * increment 1B.2d.2.
 *
 * It answers one question about the physical catalog a binding verifier captures: in this
 * transaction, does every planned Sharing catalog relation (`9 * N + 18`: each family's
 * application resource and eight Sharing tables, the two shared registries and the 16 hierarchy
 * control tables) have the physical structure the supported adapters' fresh migrations create?
 * The answer is `{ structureMatches: true }`, or `{ structureMatches: false, relation,
 * familyIndex, reason }` with the first refusal in the inspection's one total order
 * (`membership-structure-specs.ts`). A match says nothing else: not that any registration, seed
 * or row is right, that no other family or extension exists, freshness, exclusive use, effective
 * enforcement, trusted code, readiness, authorization or permission to enroll. No application,
 * Sharing, registration, seed, source or ledger row is read; nothing is cached or written; a
 * later combined inspection or writer must repeat these checks inside its own transaction.
 *
 * Its only runtime export is `createMembershipStructureInspector`, the fixed entry point of the
 * shared private runtime (`membership-runtime.ts`), built from the same binding options and
 * context as the other inspectors and captured once at construction. Each `inspect` call runs the
 * pure checks (`membership-structure-inspection-checks.ts`) in a transaction the runtime owns and
 * always rolls back.
 *
 * - PostgreSQL 18 (17 keeps working SQL; only 18 is exercised): a transaction-local
 *   `lock_timeout` of 5 s, then one `LOCK TABLE ONLY ... IN ACCESS SHARE MODE` per relation in
 *   total order before any snapshot (missing: `relation_missing`; denied: `privilege_missing`; not
 *   lockable as a table: `relation_incompatible`; a timeout throws). A refused lock ends the
 *   transaction, so such a refusal comes before every later check of the relations locked
 *   earlier. Once every lock is held, and before any other refusal, the relations must have
 *   distinct OIDs (none an earlier composed phase verified) and the locks held must be exactly the
 *   inspected relations (and that phase's): anything else throws `dependency_unavailable`, with
 *   no exception for an incompatible relation, so a view that reads an unplanned table throws
 *   while a view of nothing (`SELECT 1`) is `relation_incompatible`. Then each relation in total
 *   order is checked completely before the next: first compatibility (an ordinary permanent
 *   table, Rolebook-owned ones untyped heap tables, no partition, inheritance, rule or row
 *   security); then resolution (the Sharing relations must be what their bare names resolve to
 *   under the caller's own `search_path`); then USAGE on its schema and SELECT on `tableoid` and
 *   every participating column; then its shape. An earlier relation's defect of any kind wins
 *   over a later relation's. Owned tables need exactly the declared columns (type, nullability
 *   validated and enforced, no identity or generated form, the database's deterministic default
 *   collation on text), defaults and CHECKs matching the pinned `pg_get_expr` renderings with no
 *   dependency beyond the table (one with such a dependency is never deparsed), the exact primary
 *   key and lookup indexes on built-in operator classes, the exact foreign keys (child and parent
 *   columns in order, a sound unique B-tree of the parent supporting them, the built-in `=` at
 *   full width on the columns' own types) with their four enabled RI triggers, and exactly the
 *   adapters' triggers. A resource needs its four mapped columns, a constant zero revision default
 *   and a unique `(tenant, id)` B-tree key with no INCLUDE columns; the canonical key name, when
 *   present, must be such an index on it. Names are resolved again and the lock set checked again
 *   before a match.
 *
 *   The catalog queries read under the SERIALIZABLE snapshot their first statement takes; the
 *   name resolutions (`to_regclass`) do not: they use PostgreSQL's internal namespace lookup
 *   (`NoLock`, fresh catalog snapshots and the invalidation-driven cache), and the ACCESS SHARE
 *   locks pin the relations, not their names or schemas. The final resolution observes the
 *   namespace at one instant and promises no stability across concurrent DDL (a schema rename
 *   that commits later is not seen). A match describes the locked relations in this transaction
 *   only: a later phase that reads rows must bind every read to a verified relation (1B.2d.3:
 *   `tableoid` and the lock-set delta per read), and a writer must fence namespace changes for
 *   its whole transaction (1B.2f).
 * - SQLite 3.54.0: native `PRAGMA main.*` reads and the stored DDL decide each relation; a TEMP
 *   table or view of a planned name is `resolution_mismatch`, a TEMP trigger that can reach `main`
 *   `trigger_mismatch`. An owned table's live `table_xinfo` must report exactly the columns
 *   derived from its audited template (names, types, NOT NULL, defaults, primary-key positions).
 *   Stored DDL crosses the statement boundary only within 65,536 stored bytes in the database's
 *   text encoding; an oversized owned declaration is `relation_incompatible` and an oversized
 *   expected trigger `trigger_mismatch`. After every relation passes, one savepoint lets SQLite
 *   resolve each participating TEXT column's declared collation through a `WHERE 0` probe index,
 *   always rolled back; only BINARY (in any ASCII case) matches. The probe extracts no application
 *   column value and keeps no index, but SQLite may still walk each probed table's cursor while
 *   building it, with work proportional to the table's size.
 *
 * Errors: a configuration error is a `RolebookConfigurationError` when the inspector is built; a
 * recognized structural refusal is the result; a database, driver, encoding, timeout, busy,
 * cancellation, concurrent-change or ownership failure (an unconfirmed rollback included) throws.
 * No catalog name, value, OID or database text is ever reported.
 */

export type {
	StructureInspection,
	StructureRefusal,
	StructureRelationRole,
} from "./membership-structure-inspection-checks.js";
export { createMembershipStructureInspector } from "./membership-runtime.js";

export interface MembershipStructureInspector {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/**
	 * Inspect, in a transaction this inspector owns and always rolls back: a PostgreSQL pool as for
	 * `withPostgresBindingWrite`, or a SQLite connection with no transaction open, as for
	 * `withSqliteBindingWrite`. Nothing is cached between calls.
	 */
	inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<StructureInspection>;
}
