import type { BindingPgPool } from "./membership-binding.js";
import type { CatalogInspection } from "./membership-catalog-inspection-checks.js";
import type { Dialect } from "./membership-evidence.js";
import type { InspectionSqliteDatabase } from "./membership-inspection.js";
/**
 * Internal (no package export, no caller yet): the combined live catalog inspection of increment
 * 1B.2d.3.
 *
 * It answers one narrow question in one owned, always rolled-back transaction: is the inspected
 * database, as visible to this connection and transaction, an empty baseline for the captured
 * binding? `{ catalogMatches: true, resourceRows: false }` means all of the following held in that
 * one transaction, and nothing more:
 *
 * - the source and ledger relations met the 1B.2a schema requirements, with the membership tenant
 *   column's native type matching the plan's tenant type (`tenant_type_mismatch` otherwise);
 * - every planned Sharing catalog relation met the 1B.2d.2 structure requirements;
 * - the registries held exactly the planned registrations (1B.2d.1);
 * - the migration seeds were exact (PostgreSQL: one delivery origin per family audit table for
 *   this cluster, an unbound codec header) and each SQLite collation cache was the fresh v2 entry;
 * - the bounded inventory found no table-like object it could not account for;
 * - every planned resource and state table (ledgers, controls, each family's Sharing tables) held
 *   no row. Users and memberships may exist.
 *
 * It says nothing about history before the snapshot, another database, arbitrary application
 * stores, writer coordination, readiness, authorization or permission to enroll; no success here is
 * reusable as input to a first-enrollment decision, which only 1B.2f may make under its own fence.
 *
 * A refusal is `{ catalogMatches: false, phase, relation, familyIndex, reason }`: the first finding
 * in schema, structure, registration, seed, inventory and state order on SQLite. PostgreSQL takes
 * pre-snapshot locks first, checks source and ledger identities, then verifies structure before
 * source and ledger metadata and the tenant type. The remaining phases follow in the same order. `relation` is a catalog
 * role (or `null` for an inventory-wide finding), `familyIndex` the zero-based index in the sorted
 * captured families for a family relation, else `null`. Only the state phase reports
 * `resourceRows`: `state_nonempty` (the first nonempty state role, with whether any resource held
 * a row) or `resource_rows_present` (resources populated, no other state seen). No row, count,
 * name, prefix, SQL, OID, encoding, registry or cache text, cluster identity or error escapes.
 *
 * Its only runtime export is `createMembershipCatalogInspector`, the fixed entry point of the shared
 * private runtime (`membership-runtime.ts`), built from the same binding options and context as the
 * other inspectors and captured once at construction. Each `inspect` call runs the pure plan
 * (`membership-catalog-inspection-checks.ts`) in a transaction the runtime owns:
 *
 * - PostgreSQL 18 (only 18 exercised): the pool's own unpipelined checkout in SERIALIZABLE READ
 *   WRITE; `SET LOCAL lock_timeout = '5s'` once, then `LOCK TABLE ONLY ... IN ACCESS SHARE MODE` on
 *   the four or five source and ledger relations and the `9 * N + 18` catalog relations before any
 *   snapshot; identity, structure, metadata and privilege probes; then every row read bound to its
 *   verified relation (`tableoid`, row type and per-read lock delta,
 *   `membership-inspection-postgres-reads.ts`), the inventory, and a final resolution.
 * - SQLite 3.54.0: `BEGIN IMMEDIATE` with `query_only` off and fresh finalized statements; native
 *   `PRAGMA main.*` metadata, each data read from a verified `main` identity re-quoted here.
 *
 * Errors: a configuration error is a `RolebookConfigurationError` when the inspector is built; a
 * recognized refusal is the result; a database, driver, encoding, timeout, busy, cancellation,
 * serialization, concurrent-change or ownership failure (an unconfirmed rollback included) throws.
 */

export type {
	CatalogInspection,
	CatalogSchemaRole,
} from "./membership-catalog-inspection-checks.js";
export { createMembershipCatalogInspector } from "./membership-runtime.js";

export interface MembershipCatalogInspector {
	readonly dialect: Dialect;
	readonly mode: "single" | "membership-table";
	/**
	 * Inspect, in a transaction this inspector owns and always rolls back: a PostgreSQL pool as for
	 * `withPostgresBindingWrite`, or a SQLite connection with no transaction open, as for
	 * `withSqliteBindingWrite`. Nothing is cached between calls.
	 */
	inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<CatalogInspection>;
}
