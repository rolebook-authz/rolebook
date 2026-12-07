/**
 * The stateful half of the SQLite sharing migration: catalog inspection, validation of existing
 * objects, declared-collation probing, the transactional apply (`validate → probe → DDL → backfill
 * → revalidate`, in one retried `BEGIN IMMEDIATE`), and the rollback runner. The pure DDL and the
 * descriptor's derived names live in `schema.ts`, which this module reads.
 *
 * `schema.ts` re-exports the public entry points from here, so the two modules import each other.
 * Nothing in this module reads a `schema.ts` binding while it is being evaluated: every use is at
 * call time.
 */
import { HierarchyUnavailableError } from "@rolebook/sharing/internal/transaction-runtime";
import { assertJournalModeSupported } from "./connection.js";
// Call-time use only: delegation-migrations imports quoteIdentifier from schema.ts.
import {
	applySqliteDelegationMigrationsInTransaction,
	sqliteDelegationTables,
} from "./delegation-migrations.js";
// Call-time use only: governance-migrations imports quoteIdentifier from schema.ts.
import {
	applySqliteGovernanceMigrationsInTransaction,
	sqliteGovernanceTableNames,
} from "./governance-migrations.js";
// Call-time use only, so the module cycle (hierarchy-store imports schema.ts) is safe.
import {
	assertSqliteProfileBinding,
	ensureSqliteProtectedBatchReceiptFloor,
	upgradeSqliteControlReceipt,
	hierarchyControlTables,
} from "./hierarchy-store.js";
import {
	BINDING_SHAPE,
	bindingTableSql,
	createResourceSharingRollbackMigrations,
	hierarchyProfileMigrations,
	type MigrationContext,
	migrationContext,
	quoteIdentifier,
	RECIPIENT_CHECK,
	type ResourceKeyGuard,
	type ResourceSharingRollbackOptions,
	resourceKeySql,
	revisionFloorBackfillSql,
	revisionSql,
	type SharingTableNames,
	type SharingTableShape,
	sharingTableMigrations,
	sharingTableShapes,
	type SqliteResourceDescriptor,
} from "./schema.js";
import {
	type ImmediateRetryOptions,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withImmediateRetry,
} from "./sql.js";

/** Unreleased pre-profile builds kept hierarchy admission in this unprefixed table. */
const PRIOR_ADMISSION_TABLE = "rolebook_hierarchy_admission";

/**
 * Before a first adoption, refuse when an unreleased pre-profile admission table holds rows: that
 * authority cannot be proved equivalent to the target profile, so it is never silently adopted.
 * An already-registered family (identical rerun) is not an adoption.
 */
async function refuseUnprovenPriorAuthority(
	transaction: ParameterizedSqliteExecutor,
	context: { readonly controlPrefix: string; readonly prefix: string },
): Promise<void> {
	const control = hierarchyControlTables(context.controlPrefix);
	if (control.admission === PRIOR_ADMISSION_TABLE) return;
	const prior = await transaction.query(
		"SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?",
		[PRIOR_ADMISSION_TABLE],
	);
	if (prior.rows.length === 0) return;
	const registry = await transaction.query(
		"SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?",
		[control.descriptorProfile],
	);
	if (
		registry.rows.length > 0 &&
		(
			await transaction.query(
				`SELECT 1 FROM ${quoteIdentifier(["main", control.descriptorProfile])} WHERE sharing_table_prefix = ?`,
				[context.prefix],
			)
		).rows.length > 0
	)
		return;
	const rows = await transaction.query(
		`SELECT 1 FROM ${quoteIdentifier(["main", PRIOR_ADMISSION_TABLE])} LIMIT 1`,
	);
	if (rows.rows.length > 0)
		throw new Error(
			`rolebook sharing descriptor cannot be adopted over an unproven prior hierarchy authority (${PRIOR_ADMISSION_TABLE})`,
		);
}

/*
 * Catalog inspection. Every pragma is read through its table-valued function with bound
 * parameters and an explicit `main` schema, so a TEMP object cannot shadow the inspected table.
 */

interface ColumnInfo {
	readonly name: string;
	readonly type: string;
	readonly notNull: boolean;
	readonly defaultValue: string | null;
	readonly primaryKeyPosition: number;
}

function text(value: unknown): string {
	return typeof value === "string"
		? value
		: value === null || value === undefined
			? ""
			: String(value);
}

async function tableKind(
	executor: ParameterizedSqliteExecutor,
	table: string,
): Promise<{ readonly type: string; readonly strict: boolean } | undefined> {
	const row = (
		await executor.query<SqlRow>(
			"SELECT type, strict FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE",
			[table],
		)
	).rows[0];
	return row ? { type: text(row.type), strict: Number(row.strict) === 1 } : undefined;
}

async function tableColumns(
	executor: ParameterizedSqliteExecutor,
	table: string,
): Promise<readonly ColumnInfo[]> {
	const rows = (
		await executor.query<SqlRow>(
			"SELECT name, type, \"notnull\" AS not_null, dflt_value, pk FROM pragma_table_info(?, 'main') ORDER BY cid",
			[table],
		)
	).rows;
	return rows.map((row) => ({
		name: text(row.name),
		type: text(row.type).toUpperCase(),
		notNull: Number(row.not_null) === 1,
		defaultValue:
			row.dflt_value === null || row.dflt_value === undefined ? null : text(row.dflt_value),
		primaryKeyPosition: Number(row.pk),
	}));
}

interface IndexInfo {
	readonly name: string;
	readonly unique: boolean;
	readonly partial: boolean;
	/** Key columns in order; `null` marks an expression. */
	readonly keys: readonly {
		readonly column: string | null;
		readonly descending: boolean;
		readonly collation: string;
	}[];
}

async function tableIndexes(
	executor: ParameterizedSqliteExecutor,
	table: string,
): Promise<readonly IndexInfo[]> {
	const listed = (
		await executor.query<SqlRow>(
			"SELECT name, \"unique\" AS is_unique, partial FROM pragma_index_list(?, 'main')",
			[table],
		)
	).rows;
	const indexes: IndexInfo[] = [];
	for (const index of listed) {
		const name = text(index.name);
		const keys = (
			await executor.query<SqlRow>(
				"SELECT cid, name, \"desc\" AS descending, coll FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno",
				[name],
			)
		).rows.map((key) => ({
			column: Number(key.cid) >= 0 ? text(key.name) : null,
			descending: Number(key.descending) === 1,
			collation: text(key.coll).toUpperCase(),
		}));
		indexes.push({
			name,
			unique: Number(index.is_unique) === 1,
			partial: Number(index.partial) === 1,
			keys,
		});
	}
	return indexes;
}

interface ForeignKeyInfo {
	readonly table: string;
	readonly from: readonly string[];
	readonly to: readonly (string | null)[];
	readonly onUpdate: string;
	readonly onDelete: string;
	readonly match: string;
}

async function tableForeignKeys(
	executor: ParameterizedSqliteExecutor,
	table: string,
): Promise<readonly ForeignKeyInfo[]> {
	const rows = (
		await executor.query<SqlRow>(
			'SELECT id, seq, "table" AS parent, "from" AS from_column, "to" AS to_column, on_update, on_delete, "match" AS match_type FROM pragma_foreign_key_list(?, \'main\') ORDER BY id, seq',
			[table],
		)
	).rows;
	const keys = new Map<string, { info: ForeignKeyInfo; from: string[]; to: (string | null)[] }>();
	for (const row of rows) {
		const id = text(row.id);
		let entry = keys.get(id);
		if (!entry) {
			const from: string[] = [];
			const to: (string | null)[] = [];
			entry = {
				info: {
					table: text(row.parent),
					from,
					to,
					onUpdate: text(row.on_update).toUpperCase(),
					onDelete: text(row.on_delete).toUpperCase(),
					match: text(row.match_type).toUpperCase(),
				},
				from,
				to,
			};
			keys.set(id, entry);
		}
		entry.from.push(text(row.from_column));
		entry.to.push(
			row.to_column === null || row.to_column === undefined ? null : text(row.to_column),
		);
	}
	return [...keys.values()].map((entry) => entry.info);
}

async function storedTableSql(
	executor: ParameterizedSqliteExecutor,
	table: string,
): Promise<string> {
	const row = (
		await executor.query<SqlRow>(
			"SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE",
			[table],
		)
	).rows[0];
	return text(row?.sql);
}

/** Collapse whitespace and case so a stored `CREATE TABLE` compares to the generated clause. */
function normalizedSql(sql: string): string {
	return sql
		.replace(/\s+/g, " ")
		.replace(/\s*([(),])\s*/g, "$1")
		.trim()
		.toLowerCase();
}

function sameName(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

function exactIndex(
	index: IndexInfo,
	columns: readonly string[],
	options: { readonly unique: boolean; readonly descending?: readonly string[] },
): boolean {
	return (
		index.unique === options.unique &&
		!index.partial &&
		index.keys.length === columns.length &&
		index.keys.every(
			(key, position) =>
				key.column !== null &&
				key.column === columns[position] &&
				key.collation === "BINARY" &&
				key.descending === (options.descending?.includes(key.column) ?? false),
		)
	);
}

/**
 * Whether the idempotency table carries both indexes pruning walks, each exactly as the migrations
 * create it: `created_at` for an all-tenants batch and `(tenant_id, created_at)` for a tenant-scoped
 * one. Without them every batch would scan and sort the table under the write lock.
 */
export async function idempotencyPruneIndexesReady(
	executor: ParameterizedSqliteExecutor,
	tables: SharingTableNames,
): Promise<boolean> {
	const shape = sharingTableShapes(tables).find(
		(candidate) => candidate.name === tables.idempotency,
	);
	if (!shape) return false;
	const indexes = await tableIndexes(executor, tables.idempotency);
	return shape.indexes.every((required) => {
		const named = indexes.find((index) => sameName(index.name, required.name));
		return named !== undefined && exactIndex(named, required.columns, { unique: false });
	});
}

async function validateLiveForeignKey(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	table: string,
): Promise<void> {
	const touching = (await tableForeignKeys(executor, table)).filter((key) =>
		key.from.some((column) => column === "tenant_id" || column === "resource_id"),
	);
	const candidate = touching[0];
	if (
		touching.length !== 1 ||
		!candidate ||
		!sameName(candidate.table, context.table) ||
		candidate.from.length !== 2 ||
		candidate.from[0] !== "tenant_id" ||
		candidate.from[1] !== "resource_id" ||
		candidate.to[0] !== context.columns.tenantColumn ||
		candidate.to[1] !== context.columns.idColumn ||
		candidate.onDelete !== "CASCADE" ||
		candidate.onUpdate !== "CASCADE" ||
		candidate.match !== "NONE"
	) {
		throw new Error(
			`rolebook sharing table ${table} must have exactly one ON DELETE CASCADE ON UPDATE CASCADE foreign key from (tenant_id, resource_id) to the concrete resource key`,
		);
	}
}

/**
 * Every TEXT column of a sharing table must be declared BINARY. A lookup index carries its own
 * collation and is checked with the index, but a comparison the index does not serve (a
 * primary-key lookup, an invitation's token digest or recipient, a member's subject) uses the
 * column's declared collation, so a table rebuilt with `subject_id TEXT COLLATE NOCASE` behind a
 * `COLLATE BINARY` lookup index would still match `VIEWER` to `viewer`. Probed like the
 * application key, through a temporary index over every TEXT column the shape names.
 */
async function requireBinaryCollations(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	shape: SharingTableShape,
	columns: readonly ColumnInfo[],
): Promise<void> {
	// A tolerated upgrade column may be absent; it is INTEGER today, but keep the probe to columns
	// that exist, so an absent one cannot turn the probe's CREATE INDEX into an error.
	const textColumns = shape.columns.flatMap(([name, type]) =>
		type === "TEXT" && columns.some((column) => column.name === name) ? [name] : [],
	);
	const collations = await declaredCollations(executor, context, shape.name, textColumns);
	textColumns.forEach((name, position) => {
		if (collations[position] !== "BINARY") {
			throw new Error(
				`rolebook sharing table ${shape.name} column ${name} must use BINARY collation`,
			);
		}
	});
}

/**
 * `CREATE TABLE IF NOT EXISTS` deliberately does not reconcile an existing table. Before a rerun
 * relies on that, reject a sharing-family table whose shape no longer supports this package's
 * statements: STRICT typing, column types and nullability (an upgrade column may be missing while
 * `allowMissing`), the primary key, the lookup indexes (missing ones are tolerated until they are
 * created), the recipient check, live foreign keys, and, when `probeCollations`, the declared
 * collation of every TEXT column.
 */
async function validateExistingTable(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	shape: SharingTableShape,
	allowMissing: boolean,
	probeCollations: boolean,
): Promise<void> {
	const kind = await tableKind(executor, shape.name);
	if (!kind) return;
	if (kind.type !== "table" || !kind.strict) {
		throw new Error(`rolebook sharing table ${shape.name} must be an ordinary STRICT table`);
	}
	const columns = await tableColumns(executor, shape.name);
	for (const [name, type, notNull] of shape.columns) {
		const column = columns.find((candidate) => candidate.name === name);
		if (!column && allowMissing && shape.upgradeColumns?.includes(name)) continue;
		if (!column || column.type !== type || column.notNull !== notNull) {
			throw new Error(
				`rolebook sharing table ${shape.name} has incompatible required column ${name}`,
			);
		}
	}
	const primaryKey = columns
		.filter((column) => column.primaryKeyPosition > 0)
		.sort((left, right) => left.primaryKeyPosition - right.primaryKeyPosition)
		.map((column) => column.name);
	if (primaryKey.join(",") !== shape.primaryKey.join(",")) {
		throw new Error(`rolebook sharing table ${shape.name} is missing its required primary key`);
	}
	if (shape.indexes.length > 0) {
		const indexes = await tableIndexes(executor, shape.name);
		for (const required of shape.indexes) {
			const named = indexes.find((index) => sameName(index.name, required.name));
			if (!named && allowMissing) continue;
			if (
				!named ||
				!exactIndex(named, required.columns, {
					unique: false,
					...(required.descending ? { descending: required.descending } : {}),
				})
			) {
				throw new Error(
					`rolebook sharing table ${shape.name} has missing or incompatible required index ${required.name}`,
				);
			}
		}
	}
	if (
		shape.recipientCheck &&
		!normalizedSql(await storedTableSql(executor, shape.name)).includes(
			// Normalized at call time: this module and schema.ts import each other (see above).
			normalizedSql(`CHECK (${RECIPIENT_CHECK})`),
		)
	) {
		throw new Error(
			`rolebook sharing table ${shape.name} is missing its required recipient check constraint`,
		);
	}
	if (shape.live) await validateLiveForeignKey(executor, context, shape.name);
	if (probeCollations) await requireBinaryCollations(executor, context, shape, columns);
}

/**
 * Add the columns a sharing table from an earlier release lacks (`SharingTableShape.upgradeColumns`).
 * The check before this tolerated their absence and rejected an incompatible existing column; the
 * check after requires them. Only existing tables are touched: a table this run creates gets the
 * column from its CREATE TABLE. Returns the `table.column` names this run added.
 */
async function addUpgradeColumns(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<ReadonlySet<string>> {
	const added = new Set<string>();
	for (const shape of sharingTableShapes(context.tables)) {
		if (!shape.upgradeColumns || !(await tableKind(executor, shape.name))) continue;
		const existing = await tableColumns(executor, shape.name);
		for (const [name, type] of shape.columns) {
			if (!shape.upgradeColumns.includes(name) || existing.some((column) => column.name === name))
				continue;
			await executor.query(
				`ALTER TABLE main.${quoteIdentifier(shape.name)} ADD COLUMN ${name} ${type}`,
			);
			added.add(`${shape.name}.${name}`);
		}
	}
	return added;
}

/**
 * Give every owner row without one an incarnation identifier. When this run added the audit
 * table's `incarnation_id`, attribute the history written before the upgrade to the resource live
 * under its key now, but only the rows of that incarnation as the lifecycle events of the time
 * delimit it: at or after the key's latest `resource.initialized` and after its latest
 * `resource.deleted`. Older rows, and rows of keys with no live owner, stay NULL and are never
 * listed. The audit backfill runs only in the run that adds the column: run again later, it would
 * hand a dead key's history to a resource re-created there since.
 */
async function backfillIncarnations(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	added: ReadonlySet<string>,
): Promise<void> {
	const owner = quoteIdentifier(context.tables.owner);
	const audit = quoteIdentifier(context.tables.audit);
	await executor.query(
		`UPDATE main.${owner} SET incarnation_id = lower(hex(randomblob(16))) WHERE incarnation_id IS NULL`,
	);
	if (!added.has(`${context.tables.audit}.incarnation_id`)) return;
	const latest = (action: string) =>
		`COALESCE((SELECT max(bound.occurred_at) FROM main.${audit} AS bound WHERE bound.tenant_id = ${audit}.tenant_id AND bound.resource_id = ${audit}.resource_id AND bound.action = '${action}'), -9223372036854775808)`;
	await executor.query(
		`UPDATE main.${audit} SET incarnation_id = (SELECT ownership.incarnation_id FROM main.${owner} AS ownership WHERE ownership.tenant_id = ${audit}.tenant_id AND ownership.resource_id = ${audit}.resource_id)
WHERE incarnation_id IS NULL AND occurred_at >= ${latest("resource.initialized")} AND occurred_at > ${latest("resource.deleted")}`,
	);
}

/**
 * `allowMissing` tolerates lookup indexes, upgrade columns, and the key guard that this run has
 * yet to create; the check after creation requires them. `probeCollations` names the sharing
 * tables whose declared collations the validation cache does not vouch for (see
 * `collationProbes`); the check after creation probes none, since a table this run created has no
 * COLLATE clause and an existing one was probed before.
 */
async function validateExistingSchema(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	allowMissing: boolean,
	probeCollations: ReadonlySet<string>,
): Promise<void> {
	// The registry is read by its lowercase-only prefix and its binding is compared in JavaScript,
	// so its collations decide nothing; it is not probed.
	await validateExistingTable(
		executor,
		context,
		BINDING_SHAPE(context.tables.binding),
		true,
		false,
	);
	for (const shape of sharingTableShapes(context.tables)) {
		await validateExistingTable(
			executor,
			context,
			shape,
			allowMissing,
			probeCollations.has(shape.name),
		);
	}
	for (const [label, trigger] of [
		["key guard", context.keyGuard],
		["delete cleanup", context.deleteCleanup],
	] as const) {
		const guard = await resourceKeyGuardState(executor, trigger);
		if (guard === "altered" || (guard === "missing" && !allowMissing)) {
			throw new Error(
				`rolebook sharing ${label} trigger ${trigger.name} on ${context.table} is ${guard === "missing" ? "missing" : "not the generated definition"}`,
			);
		}
	}
}

/**
 * Whether the key guard exists exactly as generated: one trigger with its name, on the application
 * table, whose stored text matches after whitespace and case are normalized. Anything else is
 * `altered`, including a trigger edited to stop raising.
 */
export async function resourceKeyGuardState(
	executor: ParameterizedSqliteExecutor,
	guard: ResourceKeyGuard,
): Promise<"exact" | "missing" | "altered"> {
	const rows = (
		await executor.query<SqlRow>(
			"SELECT tbl_name, sql FROM main.sqlite_master WHERE type = 'trigger' AND name = ? COLLATE NOCASE",
			[guard.name],
		)
	).rows;
	const [row] = rows;
	if (!row) return "missing";
	return rows.length === 1 &&
		sameName(text(row.tbl_name), guard.table) &&
		normalizedSql(text(row.sql)) === normalizedSql(guard.sql)
		? "exact"
		: "altered";
}

/**
 * The application table must exist in `main` with TEXT tenant and ID columns and the version
 * column. A sharing revision column from a prior rollout must be `INTEGER NOT NULL DEFAULT 0`.
 * Returns whether that revision column still needs to be added.
 */
async function validateApplicationTable(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<boolean> {
	const { table, columns } = context;
	const kind = await tableKind(executor, table);
	if (kind?.type !== "table") {
		throw new Error(
			`rolebook sharing application table ${table} must be an ordinary table in main`,
		);
	}
	const actual = await tableColumns(executor, table);
	const column = (name: string) => actual.find((candidate) => candidate.name === name);
	for (const name of [columns.tenantColumn, columns.idColumn]) {
		if (column(name)?.type !== "TEXT") {
			throw new Error(`rolebook sharing application column ${name} must be declared TEXT`);
		}
	}
	if (!column(columns.resourceVersionColumn)) {
		throw new Error(
			`rolebook sharing application table ${table} has no column ${columns.resourceVersionColumn}`,
		);
	}
	const revision = column(columns.sharingRevisionColumn);
	if (!revision) return true;
	if (revision.type !== "INTEGER" || !revision.notNull) {
		throw new Error("rolebook sharing revision column has incompatible type or nullability");
	}
	// Accept the generated DEFAULT 0 and equivalent constant spellings, never an expression.
	if (revision.defaultValue === null || !/^\(?'?0'?\)?$/.test(revision.defaultValue)) {
		throw new Error("rolebook sharing revision column must have DEFAULT 0");
	}
	return false;
}

/**
 * The declared collation of each column of `table`. SQLite exposes a column's collation only
 * through an index that inherits it, so a probe index without COLLATE clauses is created and
 * dropped inside the migration transaction. This reads SQLite's own resolution instead of parsing
 * CREATE TABLE text. `WHERE 0` avoids populating the index, but SQLite still scans the table's rows
 * under the write lock. Successful validation is cached against each table's exact definition so
 * unchanged reruns skip this work. The probe's name lives inside the descriptor's prefix and is
 * reused for every table, one probe at a time; an existing object with that name is refused.
 */
async function declaredCollations(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	table: string,
	columns: readonly string[],
): Promise<readonly string[]> {
	const { collationProbe } = context;
	const existing = await executor.query<SqlRow>(
		"SELECT type FROM main.sqlite_master WHERE name = ? COLLATE NOCASE",
		[collationProbe],
	);
	if (existing.rows.length > 0) {
		throw new Error(
			`rolebook sharing reserves the name ${collationProbe} for a temporary collation probe, but main already has a ${text(existing.rows[0]?.type)} with that name`,
		);
	}
	const probe = quoteIdentifier([collationProbe]);
	await executor.query(
		`CREATE INDEX main.${probe} ON ${quoteIdentifier(table)} (${columns.map((column) => quoteIdentifier([column])).join(", ")}) WHERE 0`,
	);
	try {
		const keys = (
			await executor.query<SqlRow>(
				"SELECT coll FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno",
				[collationProbe],
			)
		).rows;
		return keys.map((key) => text(key.coll).toUpperCase());
	} finally {
		await executor.query(`DROP INDEX main.${probe}`);
	}
}

/**
 * The composite foreign keys need a unique `(tenant, id)` key on the application table. The tenant
 * and id columns must themselves be declared BINARY: every adapter lookup compares them with the
 * column's collation, so a NOCASE tenant column would let `TENANT_A` read `tenant_a` even when a
 * BINARY unique index exists. That probe runs when `probeCollations` (the validation cache does
 * not vouch for the table's definition). Then reuse an exact BINARY unique index, reject a
 * canonical-named index with another definition, and create the canonical index otherwise.
 */
async function ensureResourceKey(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
	probeCollations: boolean,
): Promise<void> {
	const { table, columns, resourceKeyIndex } = context;
	const key = [columns.tenantColumn, columns.idColumn];
	if (probeCollations) {
		const collations = await declaredCollations(executor, context, table, key);
		if (
			collations.length !== key.length ||
			collations.some((collation) => collation !== "BINARY")
		) {
			throw new Error(
				`rolebook sharing requires a unique BINARY-collated (${columns.tenantColumn}, ${columns.idColumn}) key on ${table}: both columns must be declared BINARY`,
			);
		}
	}
	const indexes = await tableIndexes(executor, table);
	const named = indexes.find((index) => sameName(index.name, resourceKeyIndex));
	if (named && !exactIndex(named, key, { unique: true })) {
		throw new Error(
			"rolebook sharing canonical resource index name has an incompatible definition",
		);
	}
	if (indexes.some((index) => exactIndex(index, key, { unique: true }))) return;
	await executor.query(resourceKeySql(context));
	const created = await tableIndexes(executor, table);
	if (!created.some((index) => exactIndex(index, key, { unique: true }))) {
		throw new Error(
			`rolebook sharing requires a unique BINARY-collated (${columns.tenantColumn}, ${columns.idColumn}) key on ${table}`,
		);
	}
}

// Increment when the declared-collation validation rules change, or when the shape of the cache
// entry does. Version 2 added the sharing tables' definitions, in `sharingTableShapes` order.
const COLLATION_VALIDATION_VERSION = 2;

/**
 * The stored `CREATE TABLE` text of every table whose declared collations are validated: the
 * application table's, and each sharing table's in `sharingTableShapes` order (`""` while it does
 * not exist). A collation can only change with the text, so matching text vouches for the probe.
 */
interface TableDefinitions {
	readonly application: string;
	readonly sharing: readonly string[];
}

async function tableDefinitions(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<TableDefinitions> {
	const application = await storedTableSql(executor, context.table);
	if (!application)
		throw new Error("rolebook sharing cannot read the application table definition");
	const sharing: string[] = [];
	for (const shape of sharingTableShapes(context.tables)) {
		sharing.push(await storedTableSql(executor, shape.name));
	}
	return { application, sharing };
}

/** The cache entry for `definitions`: exact strings, so no SQL is ever parsed to compare them. */
function collationValidation(context: MigrationContext, definitions: TableDefinitions): string {
	return JSON.stringify([
		COLLATION_VALIDATION_VERSION,
		context.binding,
		definitions.application,
		definitions.sharing,
	]);
}

/**
 * The definitions a stored cache entry vouches for, or `undefined` for an absent, malformed,
 * old-version, or other-descriptor entry, which vouches for nothing. Only the entry's own JSON is
 * parsed, never SQL, and only the exact shape `collationValidation` writes is accepted.
 */
function cachedDefinitions(
	cached: unknown,
	context: MigrationContext,
): TableDefinitions | undefined {
	if (typeof cached !== "string") return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(cached);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed) || parsed.length !== 4) return undefined;
	const [version, binding, application, sharing] = parsed as readonly unknown[];
	if (
		version !== COLLATION_VALIDATION_VERSION ||
		binding !== context.binding ||
		typeof application !== "string" ||
		!Array.isArray(sharing) ||
		sharing.length !== sharingTableShapes(context.tables).length ||
		!sharing.every((definition) => typeof definition === "string")
	) {
		return undefined;
	}
	return { application, sharing: sharing as readonly string[] };
}

/**
 * Which declared-collation probes this run must make: the application key's, and each sharing
 * table's, unless the registry's cache entry vouches for that table's current definition. One
 * changed table is probed alone, so adding an application column does not rescan every sharing
 * table, and a table this run creates is never probed (it has no COLLATE clause).
 */
async function collationProbes(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<{ readonly application: boolean; readonly sharing: ReadonlySet<string> }> {
	const current = await tableDefinitions(executor, context);
	const cached = cachedDefinitions(
		(
			await executor.query<SqlRow>(
				`SELECT collation_validation FROM main.${quoteIdentifier(context.tables.binding)} WHERE sharing_table_prefix = ? AND descriptor_binding = ?`,
				[context.prefix, context.binding],
			)
		).rows[0]?.collation_validation,
		context,
	);
	const sharing = new Set<string>();
	sharingTableShapes(context.tables).forEach((shape, position) => {
		if (cached?.sharing[position] !== current.sharing[position]) sharing.add(shape.name);
	});
	return { application: cached?.application !== current.application, sharing };
}

/** No probes: the check after this run's DDL. */
const NO_COLLATION_PROBES: ReadonlySet<string> = new Set();

/** Upgrade old registries transactionally; never reinterpret a column with an incompatible shape. */
async function ensureCollationCacheColumn(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<void> {
	const column = (await tableColumns(executor, context.tables.binding)).find(
		(candidate) => candidate.name === "collation_validation",
	);
	if (!column) {
		await executor.query(
			`ALTER TABLE main.${quoteIdentifier(context.tables.binding)} ADD COLUMN collation_validation TEXT`,
		);
	} else if (column.type !== "TEXT" || column.notNull || column.defaultValue !== null) {
		// A default would be taken by the first registry insert, planting a cache entry that skips
		// the collation probe, so an adopted column must have none.
		throw new Error(
			"rolebook sharing collation_validation column must be nullable TEXT without a default",
		);
	}
}

/** Prove descriptor ownership before adopting or changing an existing sharing family. */
async function bindDescriptor(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<void> {
	const { tables, prefix, binding } = context;
	await executor.query(bindingTableSql(tables));
	await validateExistingTable(executor, context, BINDING_SHAPE(tables.binding), true, false);
	for (const table of [tables.owner, tables.member, tables.invitation, tables.idempotency]) {
		if (await tableKind(executor, table)) await validateLiveForeignKey(executor, context, table);
	}
	const existing = await existingBinding(executor, context);
	if (existing !== undefined && existing !== binding) {
		throw new Error("rolebook sharing prefix is already bound to another concrete descriptor");
	}
	const residue =
		(await tableKind(executor, tables.audit)) !== undefined ||
		(await tableKind(executor, tables.lifecycle)) !== undefined ||
		(await tableKind(executor, tables.importReceipt)) !== undefined ||
		(await tableKind(executor, tables.revisionFloor)) !== undefined;
	if (residue && existing !== binding) {
		throw new Error(
			"rolebook sharing audit/lifecycle/revision-floor residue requires its exact descriptor binding",
		);
	}
	if (existing === undefined) {
		await executor.query(
			`INSERT INTO ${quoteIdentifier(tables.binding)} (sharing_table_prefix, descriptor_binding) VALUES (?, ?)`,
			[prefix, binding],
		);
	}
}

async function existingBinding(
	executor: ParameterizedSqliteExecutor,
	context: MigrationContext,
): Promise<string | undefined> {
	const row = (
		await executor.query<SqlRow>(
			`SELECT descriptor_binding FROM ${quoteIdentifier(context.tables.binding)} WHERE sharing_table_prefix = ?`,
			[context.prefix],
		)
	).rows[0];
	return row ? text(row.descriptor_binding) : undefined;
}

/**
 * Validate and apply the sharing schema for one concrete descriptor in a single retried
 * `BEGIN IMMEDIATE` transaction. SQLite DDL is transactional, so a failed check leaves the
 * database unchanged. Reruns verify every existing object and fail closed on drift.
 * When `descriptor.governance` is set, the same transaction creates or admits those
 * relations after the sharing schema is valid.
 */
export async function applyResourceSharingMigrations(
	executor: ParameterizedSqliteExecutor,
	descriptor: SqliteResourceDescriptor,
	retry: ImmediateRetryOptions = {},
): Promise<void> {
	const context = migrationContext(descriptor);
	const statements = sharingTableMigrations(context);
	const governance = descriptor.governance;
	if (governance) sqliteGovernanceTableNames(governance.tablePrefix);
	const delegation = descriptor.delegation;
	if (delegation) sqliteDelegationTables(delegation.tablePrefix);
	await withImmediateRetry(
		executor,
		async (transaction) => {
			await assertJournalModeSupported(transaction);
			const needsRevision = await validateApplicationTable(transaction, context);
			await bindDescriptor(transaction, context);
			await ensureCollationCacheColumn(transaction, context);
			const probes = await collationProbes(transaction, context);
			await ensureResourceKey(transaction, context, probes.application);
			await validateExistingSchema(transaction, context, true, probes.sharing);
			const floorExisted =
				(await tableKind(transaction, context.tables.revisionFloor)) !== undefined;
			if (needsRevision) await transaction.query(revisionSql(context));
			const added = await addUpgradeColumns(transaction, context);
			for (const statement of statements) await transaction.query(statement.sql);
			const { tables, table, columns } = context;
			for (const live of [tables.owner, tables.member, tables.invitation, tables.idempotency]) {
				const orphan =
					await transaction.query(`SELECT 1 FROM ${quoteIdentifier(["main", live])} AS live
WHERE NOT EXISTS (SELECT 1 FROM ${quoteIdentifier(["main", table])} AS parent
WHERE parent.${quoteIdentifier([columns.tenantColumn])} = live.tenant_id AND parent.${quoteIdentifier([columns.idColumn])} = live.resource_id) LIMIT 1`);
				if (orphan.rows.length)
					throw new Error(
						`Orphaned resource sharing rows in ${live}; repair rows missing their application resource and rerun applyResourceSharingMigrations()`,
					);
			}
			// R6: the descriptor's main-pinned hierarchy control profile and its immutable binding.
			await refuseUnprovenPriorAuthority(transaction, context);
			await upgradeSqliteControlReceipt(transaction, hierarchyControlTables(context.controlPrefix));
			for (const statement of hierarchyProfileMigrations(context))
				await transaction.query(statement.sql);
			await ensureSqliteProtectedBatchReceiptFloor(
				transaction,
				hierarchyControlTables(context.controlPrefix).admission,
			);
			// The persisted binding and registry rows must be exactly this descriptor's profile; an
			// earlier binding to another profile is never rebound (refused, rolling this run back).
			await assertSqliteProfileBinding(transaction, hierarchyControlTables(context.controlPrefix), {
				sharingTablePrefix: context.prefix,
				resourceType: context.resourceType,
				descriptorBinding: context.binding,
			}).catch((error: unknown) => {
				if (!(error instanceof HierarchyUnavailableError)) throw error;
				throw new Error(
					"rolebook sharing descriptor is already bound to another hierarchy control profile",
					{ cause: error },
				);
			});
			await backfillIncarnations(transaction, context, added);
			// Stamp idempotency rows written before created_at existed, or by an older instance during
			// a rolling upgrade, with this run's instant by the process clock: an adapter without a
			// `clock` prunes by that clock too, so none becomes prunable before a full retention.
			await transaction.query(
				`UPDATE main.${quoteIdentifier(context.tables.idempotency)} SET created_at = ? WHERE created_at IS NULL`,
				[Date.now()],
			);
			if (!floorExisted) await transaction.query(revisionFloorBackfillSql(context));
			await validateExistingSchema(transaction, context, false, NO_COLLATION_PROBES);
			// Save only after every check succeeds, in this same transaction. Use the final
			// definitions: our own column additions and table creations change the SQL without
			// changing any collation.
			const validation = collationValidation(context, await tableDefinitions(transaction, context));
			await transaction.query(
				`UPDATE main.${quoteIdentifier(context.tables.binding)} SET collation_validation = ? WHERE sharing_table_prefix = ? AND descriptor_binding = ? AND collation_validation IS NOT ?`,
				[validation, context.prefix, context.binding, validation],
			);
			// Governance is shared across resources, so it stays after sharing validation and is
			// not part of per-resource rollback. A partial or malformed set fails this transaction.
			if (governance) {
				await applySqliteGovernanceMigrationsInTransaction(transaction, {
					tablePrefix: governance.tablePrefix,
				});
			}
			// Delegated authority is shared across resources, so it stays after sharing validation
			// and is not part of per-resource rollback. A partial or malformed set fails this tx.
			if (delegation) {
				await applySqliteDelegationMigrationsInTransaction(transaction, {
					tablePrefix: delegation.tablePrefix,
				});
			}
		},
		retry,
	);
}

/**
 * Check the retained descriptor registry, then run the rollback steps, in one `BEGIN IMMEDIATE`
 * transaction. A descriptor that reuses another table's prefix is rejected, as is missing registry
 * provenance while sharing tables remain. The registry row itself is retained so audit history
 * can never be rebound to another concrete table.
 */
export async function applyResourceSharingRollbackMigrations(
	executor: ParameterizedSqliteExecutor,
	descriptor: SqliteResourceDescriptor,
	options: ResourceSharingRollbackOptions = {},
	retry: ImmediateRetryOptions = {},
): Promise<void> {
	const context = migrationContext(descriptor);
	const steps = createResourceSharingRollbackMigrations(descriptor, options);
	const { tables } = context;
	await withImmediateRetry(
		executor,
		async (transaction) => {
			let residue = false;
			for (const table of [
				tables.owner,
				tables.member,
				tables.invitation,
				tables.audit,
				tables.idempotency,
				tables.lifecycle,
				tables.importReceipt,
				tables.revisionFloor,
			]) {
				if (await tableKind(transaction, table)) residue = true;
			}
			const existing = (await tableKind(transaction, tables.binding))
				? await existingBinding(transaction, context)
				: undefined;
			if (existing === undefined && residue) {
				throw new Error("rolebook sharing rollback requires its exact descriptor binding");
			}
			if (existing !== undefined && existing !== context.binding) {
				throw new Error("rolebook sharing rollback prefix is bound to another concrete descriptor");
			}
			for (const step of steps) await transaction.query(step.sql);
		},
		retry,
	);
}
