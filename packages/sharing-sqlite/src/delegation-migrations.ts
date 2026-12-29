/**
 * ROLEBOOK-76 delegated-authority schema for SQLite: the same logical tables, keys, foreign keys
 * and CHECK constraints as the PostgreSQL twin (`<prefix>_delegation_grant_v1`,
 * `<prefix>_delegated_outcome_v1`, `<prefix>_delegation_audit_v1`). STRICT tables, so a stored
 * value can never silently change type.
 *
 * Explicit owner-run migration inside one IMMEDIATE transaction on a writable connection (foreign
 * keys enforced, WAL). The installation is all-or-nothing and every object must match exactly
 * (whitespace-normalized `main.sqlite_schema.sql`). SQLite names are case-insensitive and a
 * connection's TEMP schema shadows `main` for unqualified names, so admission compares names with
 * NOCASE across BOTH `main` and `temp`: no trigger on these tables in either schema, no TEMP
 * object named like any of them, and no extra index. The store repeats the same admission in
 * every transaction (`admitSqliteDelegationSchema`) and qualifies every statement with `main.`.
 */
import { assertWritableConnection } from "./connection.js";
import { quoteIdentifier, type ResourceSharingMigration } from "./schema.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";

export interface SqliteDelegationTableNames {
	readonly grant: string;
	readonly outcome: string;
	readonly audit: string;
	readonly writeIdempotency: string;
	readonly decisionEvent: string;
	readonly decisionPageIndex: string;
	readonly decisionRetentionIndex: string;
	readonly grantRootIndex: string;
	readonly grantParentIndex: string;
	readonly grantRootPageIndex: string;
	readonly grantIssuerPageIndex: string;
	/** Mandated live-leaf lookup index `(tenant_id, id, revision, revoked_at, expires_at)`. */
	readonly grantLiveIndex: string;
	/** Mandated partial unique receipt key: `UNIQUE (lookup_key) WHERE kind = 'receipt'`. */
	readonly outcomeReceiptIndex: string;
}

const PREFIX = /^[a-z_][a-z0-9_]*$/;

export function sqliteDelegationTables(tablePrefix: string): SqliteDelegationTableNames {
	// Same lowercase rule as the sharing table prefix: names compare case-insensitively.
	if (typeof tablePrefix !== "string" || !PREFIX.test(tablePrefix))
		throw new Error("Delegation table prefix must use only lowercase letters, digits, and '_'");
	const names = Object.freeze({
		grant: `${tablePrefix}_delegation_grant_v1`,
		outcome: `${tablePrefix}_delegated_outcome_v1`,
		audit: `${tablePrefix}_delegation_audit_v1`,
		writeIdempotency: `${tablePrefix}_delegation_write_idempotency_v1`,
		decisionEvent: `${tablePrefix}_decision_event_v1`,
		decisionPageIndex: `${tablePrefix}_decision_page_idx`,
		decisionRetentionIndex: `${tablePrefix}_decision_retention_idx`,
		grantRootIndex: `${tablePrefix}_delegation_grant_root_idx`,
		grantParentIndex: `${tablePrefix}_delegation_grant_parent_idx`,
		grantRootPageIndex: `${tablePrefix}_delegation_grant_root_page_idx`,
		grantIssuerPageIndex: `${tablePrefix}_delegation_grant_issuer_page_idx`,
		grantLiveIndex: `${tablePrefix}_delegation_grant_live_idx`,
		outcomeReceiptIndex: `${tablePrefix}_delegated_outcome_receipt_key`,
	});
	for (const name of Object.values(names)) quoteIdentifier(name);
	return names;
}

const PROFILES =
	"'check', 'protected.update', 'managed.update', 'managed.updates', 'managed.delete', 'managed.move'";

export function createSqliteDecisionEventMigrations(options: {
	readonly tablePrefix: string;
}): readonly ResourceSharingMigration[] {
	const t = sqliteDelegationTables(options.tablePrefix);
	const steps: readonly [string, string][] = [
		[
			t.decisionEvent,
			`CREATE TABLE ${quoteIdentifier(t.decisionEvent)} (tenant_id TEXT NOT NULL,
decision_id TEXT NOT NULL,
evaluated_at INTEGER NOT NULL,
surface TEXT NOT NULL,
guarantee TEXT NOT NULL,
actor_type TEXT NOT NULL,
actor_id TEXT NOT NULL,
credential_id TEXT,
subject_type TEXT,
subject_id TEXT,
operation TEXT NOT NULL,
resource_type TEXT,
resource_id TEXT,
outcome TEXT NOT NULL,
code TEXT NOT NULL,
payload TEXT NOT NULL,
created_at INTEGER NOT NULL,PRIMARY KEY(tenant_id,decision_id)) STRICT`,
		],
		[
			t.decisionPageIndex,
			`CREATE INDEX ${quoteIdentifier(t.decisionPageIndex)} ON ${quoteIdentifier(t.decisionEvent)} (tenant_id,evaluated_at,decision_id)`,
		],
		[
			t.decisionRetentionIndex,
			`CREATE INDEX ${quoteIdentifier(t.decisionRetentionIndex)} ON ${quoteIdentifier(t.decisionEvent)} (evaluated_at)`,
		],
	];
	return steps.map(([name, sql]) => ({ name: `decision-events:${name}`, sql }));
}
export function createSqliteDelegationMigrations(options: {
	readonly tablePrefix: string;
}): readonly ResourceSharingMigration[] {
	const t = sqliteDelegationTables(options.tablePrefix);
	const grant = quoteIdentifier(t.grant);
	const steps: readonly [string, string][] = [
		[
			t.grant,
			`CREATE TABLE ${grant} (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  root_id TEXT NOT NULL,
  parent_id TEXT,
  root_subject_type TEXT NOT NULL,
  root_subject_id TEXT NOT NULL,
  issuer_type TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  delegate_type TEXT NOT NULL,
  delegate_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  bounds TEXT NOT NULL,
  not_before INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  max_onward_hops INTEGER,
  depth INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, root_id) REFERENCES ${grant} (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES ${grant} (tenant_id, id),
  CONSTRAINT delegation_grant_shape CHECK ((depth = 0 AND parent_id IS NULL AND root_id = id AND max_onward_hops IS NOT NULL AND max_onward_hops IN (0, 1) AND issuer_type = root_subject_type AND issuer_id = root_subject_id) OR (depth = 1 AND parent_id IS NOT NULL AND parent_id = root_id AND root_id <> id AND max_onward_hops IS NULL)),
  CONSTRAINT delegation_grant_revision CHECK (revision >= 1),
  CONSTRAINT delegation_grant_validity CHECK (not_before >= 0 AND not_before < expires_at AND created_at >= 0 AND (revoked_at IS NULL OR revoked_at >= 0)),
  CONSTRAINT delegation_grant_parties CHECK ((delegate_type <> root_subject_type OR delegate_id <> root_subject_id) AND (delegate_type <> issuer_type OR delegate_id <> issuer_id))
) STRICT`,
		],
		[
			t.grantRootIndex,
			`CREATE INDEX ${quoteIdentifier(t.grantRootIndex)} ON ${grant} (tenant_id, root_id)`,
		],
		[
			t.grantParentIndex,
			`CREATE INDEX ${quoteIdentifier(t.grantParentIndex)} ON ${grant} (tenant_id, parent_id)`,
		],
		[
			t.grantLiveIndex,
			`CREATE INDEX ${quoteIdentifier(t.grantLiveIndex)} ON ${grant} (tenant_id, id, revision, revoked_at, expires_at)`,
		],
		[
			t.grantRootPageIndex,
			`CREATE INDEX ${quoteIdentifier(t.grantRootPageIndex)} ON ${grant} (tenant_id, audience, root_subject_type, root_subject_id, id)`,
		],
		[
			t.grantIssuerPageIndex,
			`CREATE INDEX ${quoteIdentifier(t.grantIssuerPageIndex)} ON ${grant} (tenant_id, audience, issuer_type, issuer_id, id)`,
		],
		[
			t.outcome,
			`CREATE TABLE ${quoteIdentifier(t.outcome)} (
  lookup_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  profile TEXT NOT NULL,
  intent_digest TEXT NOT NULL,
  kind TEXT NOT NULL,
  authority_epoch TEXT NOT NULL,
  receipt TEXT,
  witness TEXT,
  effect_deadline INTEGER,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (lookup_key, attempt),
  CONSTRAINT delegated_outcome_attempt CHECK (attempt = 0),
  CONSTRAINT delegated_outcome_mode CHECK (mode = 'delegated'),
  CONSTRAINT delegated_outcome_profile CHECK (profile IN (${PROFILES})),
  CONSTRAINT delegated_outcome_kind CHECK ((kind = 'receipt' AND receipt IS NOT NULL AND witness IS NOT NULL AND effect_deadline IS NOT NULL) OR (kind = 'void' AND receipt IS NULL AND witness IS NULL AND effect_deadline IS NULL)),
  CONSTRAINT delegated_outcome_recorded CHECK (recorded_at >= 0)
) STRICT`,
		],
		[
			t.outcomeReceiptIndex,
			`CREATE UNIQUE INDEX ${quoteIdentifier(t.outcomeReceiptIndex)} ON ${quoteIdentifier(t.outcome)} (lookup_key) WHERE kind = 'receipt'`,
		],
		[
			t.writeIdempotency,
			`CREATE TABLE ${quoteIdentifier(t.writeIdempotency)} (
  tenant_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  op TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) > 0),
  intent_digest TEXT NOT NULL CHECK (length(CAST(intent_digest AS BLOB)) = 71 AND substr(intent_digest,1,7) = 'sha256:' AND substr(intent_digest,8) NOT GLOB '*[^0-9a-f]*'),
  grant_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, actor_type, actor_id, op, idempotency_key)
) STRICT`,
		],
		[
			t.audit,
			`CREATE TABLE ${quoteIdentifier(t.audit)} (
  tenant_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, event_id),
  CONSTRAINT delegation_audit_kind CHECK (kind IN ('grant.issued', 'grant.narrowed', 'grant.revoked') AND revision >= 1 AND occurred_at >= 0)
) STRICT`,
		],
	];
	return Object.freeze([
		...createSqliteDecisionEventMigrations(options),
		...steps.map(([name, sql]) => Object.freeze({ name: `delegated-authority:${name}`, sql })),
	]);
}

const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();

function incompatible(name: string): never {
	throw new TypeError(`Incompatible delegated-authority schema: ${name}`);
}

/**
 * Exact admission of the delegation schema on THIS connection, inside the caller's transaction.
 * Returns `"absent"` when none of the objects exists in `main` (and nothing shadows them), or
 * `"admitted"` when every object exists exactly; anything else throws. Names are compared NOCASE
 * over both `main` and `temp`.
 */
export async function admitSqliteDelegationSchema(
	tx: ParameterizedSqliteExecutor,
	tablePrefix: string,
): Promise<"absent" | "admitted"> {
	const state = await inspectDelegationSchema(tx, tablePrefix);
	if (state === "v1") incompatible(tablePrefix);
	return state;
}

async function inspectDelegationSchema(
	tx: ParameterizedSqliteExecutor,
	tablePrefix: string,
): Promise<"absent" | "v1" | "admitted"> {
	const t = sqliteDelegationTables(tablePrefix);
	return inspectSchema(
		tx,
		createSqliteDelegationMigrations({ tablePrefix }).filter((step) =>
			step.name.startsWith("delegated-authority:"),
		),
		[t.grant, t.outcome, t.audit, t.writeIdempotency],
		[t.grantRootPageIndex, t.grantIssuerPageIndex],
		t.writeIdempotency,
	);
}
/** `inspectDelegationSchema` for any table family, given its creation steps. */
export async function inspectSchema(
	tx: ParameterizedSqliteExecutor,
	steps: readonly ResourceSharingMigration[],
	tables: readonly string[],
	pageIndexes: readonly string[],
	writeTable?: string,
) {
	const owned = steps.map((step) => step.name.slice(step.name.indexOf(":") + 1));
	const ownedLower = new Set(owned.map((name) => name.toLowerCase()));
	// SQLite applies the LEFT operand's collation to `x IN (...)`, so NOCASE belongs on the column.
	const tableList = tables.map(() => "?").join(", ");
	const ownedList = owned.map(() => "?").join(", ");
	// TEMP: any object named like an owned object, or any trigger on an owned table, is a shadow.
	const temp = (
		await tx.query(
			`SELECT type, name FROM temp.sqlite_schema WHERE name COLLATE NOCASE IN (${ownedList}) OR (type = 'trigger' AND tbl_name COLLATE NOCASE IN (${tableList}))`,
			[...owned, ...tables],
		)
	).rows;
	if (temp.length) incompatible(String(temp[0]?.name));
	const main = (
		await tx.query(
			`SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name COLLATE NOCASE IN (${ownedList}) OR tbl_name COLLATE NOCASE IN (${tableList})`,
			[...owned, ...tables],
		)
	).rows;
	for (const row of main) {
		const name = String(row.name);
		if (row.type === "trigger") incompatible(name);
		if (
			!ownedLower.has(name.toLowerCase()) &&
			!(row.type === "index" && name.startsWith("sqlite_autoindex_"))
		)
			incompatible(name);
	}
	const present = steps.filter((step) =>
		main.some(
			(row) =>
				String(row.name).toLowerCase() ===
				step.name.slice(step.name.indexOf(":") + 1).toLowerCase(),
		),
	);
	if (present.length === 0) return "absent";

	const missingWriteTable =
		writeTable !== undefined && !main.some((row) => String(row.name).toLowerCase() === writeTable);
	const legacy =
		pageIndexes.length > 0 &&
		!main.some((row) => pageIndexes.includes(String(row.name).toLowerCase()));
	for (const step of steps) {
		const name = step.name.slice(step.name.indexOf(":") + 1);
		if ((legacy && pageIndexes.includes(name)) || (missingWriteTable && name === writeTable))
			continue;
		const rows = main.filter((row) => String(row.name).toLowerCase() === name.toLowerCase());
		if (
			rows.length !== 1 ||
			rows[0]?.name !== name ||
			typeof rows[0]?.sql !== "string" ||
			normalize(rows[0].sql) !== normalize(step.sql)
		)
			incompatible(name);
	}
	return legacy || missingWriteTable ? "v1" : "admitted";
}

export async function inspectDecisionEvents(tx: ParameterizedSqliteExecutor, tablePrefix: string) {
	return inspectSchema(
		tx,
		createSqliteDecisionEventMigrations({ tablePrefix }),
		[sqliteDelegationTables(tablePrefix).decisionEvent],
		[],
	);
}
async function applyDecisionEvents(tx: ParameterizedSqliteExecutor, tablePrefix: string) {
	const state = await inspectDecisionEvents(tx, tablePrefix);
	if (state === "admitted") return;
	for (const step of createSqliteDecisionEventMigrations({ tablePrefix })) await tx.query(step.sql);
	if ((await inspectDecisionEvents(tx, tablePrefix)) !== "admitted") incompatible(tablePrefix);
}
export async function applySqliteDecisionEventMigrations(
	executor: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
) {
	const { tablePrefix } = options;
	await executor.transaction({ behavior: "immediate" }, async (tx) => {
		await assertWritableConnection(tx);
		await applyDecisionEvents(tx, tablePrefix);
	});
}
/** Applies or validates the delegation schema inside an open IMMEDIATE transaction. */
export async function applySqliteDelegationMigrationsInTransaction(
	tx: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	const steps = createSqliteDelegationMigrations(options).filter((step) =>
		step.name.startsWith("delegated-authority:"),
	);
	await assertWritableConnection(tx);
	await applyDecisionEvents(tx, options.tablePrefix);
	const state = await inspectDelegationSchema(tx, options.tablePrefix);
	if (state !== "admitted") {
		const installed = new Set(
			(await tx.query("SELECT name FROM main.sqlite_schema")).rows.map((row) => String(row.name)),
		);
		for (const step of steps) {
			if (!installed.has(step.name.slice(step.name.indexOf(":") + 1))) await tx.query(step.sql);
		}
		if ((await admitSqliteDelegationSchema(tx, options.tablePrefix)) !== "admitted")
			incompatible(options.tablePrefix);
	}
}

/** Applies or validates the delegation schema in one IMMEDIATE transaction. */
export async function applySqliteDelegationMigrations(
	executor: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	// Validate prefix before opening a transaction.
	sqliteDelegationTables(options.tablePrefix);
	await executor.transaction({ behavior: "immediate" }, async (tx) => {
		await applySqliteDelegationMigrationsInTransaction(tx, options);
	});
}
