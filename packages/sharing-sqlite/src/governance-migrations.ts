/**
 * @internal PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION (SQLite). Not exported from any
 * package entry point. `applyResourceSharingMigrations` runs it when a descriptor sets
 * `governance`. It creates the four
 * governance relations of `governance-foundation-schema.ts` as ordinary permanent STRICT tables
 * and admits an existing schema only when every object matches this versioned definition exactly
 * (no extra columns, indexes, triggers or views on these tables, no weakened checks).
 *
 * Immutability of sealed columns is a property of the store: it issues no statement that can
 * change them. Admission refuses any trigger attached to these tables, in `main` or `temp` and in
 * any letter case, so nothing else can either.
 */
import { assertWritableConnection } from "./connection.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";

const ID = (column: string) =>
	`${column} TEXT NOT NULL CHECK (length(${column}) BETWEEN 1 AND 128)`;
const DIGEST = (column: string) =>
	`${column} TEXT NOT NULL CHECK (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;
const PAIR = [
	ID("policy_revision"),
	ID("tenant_role_revision"),
	ID("governance_rule_id"),
	ID("governance_rule_revision"),
];
const MILLIS = (column: string) =>
	`${column} INTEGER NOT NULL CHECK (${column} BETWEEN 0 AND 9007199254740991)`;

export const SQLITE_GOVERNANCE_REQUEST_STATES = Object.freeze([
	"open",
	"sealed",
	"applied",
	"void",
	"cancelled",
	"rejected",
	"refused",
] as const);
export const SQLITE_GOVERNANCE_REFUSAL_CODES = Object.freeze([
	"INVALID_REQUEST",
	"EXPIRED",
	"CANCELLED",
	"PRIOR_STATE_MISMATCH",
	"INCARNATION_MISMATCH",
	"QUALIFIED_REJECTION",
	"POLICY_INCOMPATIBLE",
	"INELIGIBLE_TARGET",
	"GROUP_CANNOT_OWN",
	"OWNER_CONSENT_MISMATCH",
	"NOT_GRANTED",
	"EXPLICIT_DENY",
] as const);
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");

export interface SqliteGovernanceTableNames {
	readonly request: string;
	readonly approval: string;
	readonly consent: string;
	readonly outcome: string;
	readonly requestExecutionKey: string;
	readonly outcomeOneReceipt: string;
}

export function sqliteGovernanceTableNames(tablePrefix: string): SqliteGovernanceTableNames {
	const names = {
		request: `${tablePrefix}_governance_request`,
		approval: `${tablePrefix}_governance_approval`,
		consent: `${tablePrefix}_governance_owner_consent`,
		outcome: `${tablePrefix}_governance_outcome`,
		requestExecutionKey: `${tablePrefix}_governance_request_execution_key`,
		outcomeOneReceipt: `${tablePrefix}_governance_outcome_one_receipt`,
	};
	for (const name of Object.values(names)) quoteIdentifier(name);
	return Object.freeze(names);
}

export interface SqliteGovernanceMigration {
	readonly name: string;
	readonly type: "table" | "index";
	readonly table: string;
	readonly sql: string;
}

/** The exact versioned definitions, in creation order. */
export function createSqliteGovernanceMigrations(options: {
	readonly tablePrefix: string;
}): readonly SqliteGovernanceMigration[] {
	const t = sqliteGovernanceTableNames(options.tablePrefix);
	const q = (name: string) => `main.${quoteIdentifier(name)}`;
	const steps: SqliteGovernanceMigration[] = [
		{
			name: t.request,
			type: "table",
			table: t.request,
			sql: `CREATE TABLE ${q(t.request)} (
${[
	ID("tenant_id"),
	ID("request_id"),
	ID("requester_type"),
	ID("requester_id"),
	`command TEXT NOT NULL CHECK (command IN ('grantRole', 'changeRole', 'revokeMember', 'transferOwnership'))`,
	`payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object')`,
	DIGEST("payload_digest"),
	ID("resource_type"),
	ID("resource_id"),
	ID("resource_incarnation"),
	`prior_witness_json TEXT NOT NULL CHECK (json_valid(prior_witness_json) AND json_type(prior_witness_json) = 'object')`,
	...PAIR,
	`threshold INTEGER NOT NULL CHECK (threshold BETWEEN 0 AND 16)`,
	`deadline INTEGER NOT NULL CHECK (deadline BETWEEN 1 AND 9007199254740991)`,
	ID("restore_epoch"),
	ID("execution_key"),
	`${MILLIS("created_at")} CHECK (created_at < deadline)`,
	`status TEXT NOT NULL CHECK (status IN (${list(SQLITE_GOVERNANCE_REQUEST_STATES)}))`,
	`refusal_code TEXT CHECK ((status = 'refused') = (refusal_code IS NOT NULL) AND (refusal_code IS NULL OR refusal_code IN (${list(SQLITE_GOVERNANCE_REFUSAL_CODES)})))`,
	`cas_revision INTEGER NOT NULL CHECK (cas_revision BETWEEN 0 AND 9007199254740991)`,
	`${MILLIS("updated_at")} CHECK (updated_at >= created_at)`,
	"PRIMARY KEY (tenant_id, request_id)",
].join(",\n")}
) STRICT`,
		},
		{
			name: t.requestExecutionKey,
			type: "index",
			table: t.request,
			sql: `CREATE UNIQUE INDEX ${q(t.requestExecutionKey)} ON ${quoteIdentifier(t.request)} (tenant_id, execution_key)`,
		},
		{
			name: t.approval,
			type: "table",
			table: t.approval,
			sql: `CREATE TABLE ${q(t.approval)} (
${[
	ID("tenant_id"),
	ID("request_id"),
	ID("approver_type"),
	ID("approver_id"),
	`decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject'))`,
	DIGEST("payload_digest"),
	...PAIR,
	DIGEST("principal_digest"),
	MILLIS("recorded_at"),
	"PRIMARY KEY (tenant_id, request_id, approver_type, approver_id)",
	`FOREIGN KEY (tenant_id, request_id) REFERENCES ${quoteIdentifier(t.request)} (tenant_id, request_id)`,
].join(",\n")}
) STRICT`,
		},
		{
			name: t.consent,
			type: "table",
			table: t.consent,
			sql: `CREATE TABLE ${q(t.consent)} (
${[
	ID("tenant_id"),
	ID("request_id"),
	DIGEST("payload_digest"),
	ID("resource_type"),
	ID("resource_id"),
	ID("resource_incarnation"),
	ID("owner_type"),
	ID("owner_id"),
	ID("ownership_revision"),
	...PAIR,
	MILLIS("created_at"),
	`invalidation_reason TEXT CHECK (invalidation_reason IS NULL OR invalidation_reason IN (${list(SQLITE_GOVERNANCE_REFUSAL_CODES)}))`,
	"PRIMARY KEY (tenant_id, request_id)",
	`FOREIGN KEY (tenant_id, request_id) REFERENCES ${quoteIdentifier(t.request)} (tenant_id, request_id)`,
].join(",\n")}
) STRICT`,
		},
		{
			name: t.outcome,
			type: "table",
			table: t.outcome,
			sql: `CREATE TABLE ${q(t.outcome)} (
${[
	ID("tenant_id"),
	ID("execution_key"),
	`attempt INTEGER NOT NULL CHECK (attempt BETWEEN 0 AND 1024)`,
	`kind TEXT NOT NULL CHECK (kind IN ('receipt', 'void'))`,
	ID("request_id"),
	DIGEST("payload_digest"),
	// Receipt and void compete for this one key: kind is deliberately not part of it.
	"PRIMARY KEY (tenant_id, execution_key, attempt)",
	`FOREIGN KEY (tenant_id, request_id) REFERENCES ${quoteIdentifier(t.request)} (tenant_id, request_id)`,
].join(",\n")}
) STRICT`,
		},
		{
			name: t.outcomeOneReceipt,
			type: "index",
			table: t.outcome,
			sql: `CREATE UNIQUE INDEX ${q(t.outcomeOneReceipt)} ON ${quoteIdentifier(t.outcome)} (tenant_id, execution_key) WHERE kind = 'receipt'`,
		},
	];
	return Object.freeze(steps.map((step) => Object.freeze(step)));
}

/** SQLite stores `CREATE ... main."x"` as `CREATE ... "x"`; compare whitespace-normalized text. */
function stored(sql: string): string {
	return sql
		.replace(/\bmain\./g, "")
		.replace(/\s+/g, " ")
		.replace(/\( /g, "(")
		.replace(/ \)/g, ")")
		.trim();
}

export class SqliteGovernanceSchemaError extends TypeError {
	constructor(readonly object: string) {
		super(`Incompatible governance schema: ${object}`);
		this.name = "SqliteGovernanceSchemaError";
	}
}

/**
 * Refuse unless every governance object exists exactly as defined in `main` and nothing else is
 * attached to the governance tables in `main` OR `temp` under any letter case: no trigger (main or
 * TEMP, any spelling of the target table), extra index, view, shadowing TEMP table or altered
 * definition. The only other permitted objects are SQLite's own primary-key autoindexes. TEMP
 * objects are per connection, so a session admits the connection it actually writes on.
 */
export async function assertSqliteGovernanceSchema(
	executor: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	const steps = createSqliteGovernanceMigrations(options);
	const tables = steps.filter((step) => step.type === "table").map((step) => step.name);
	const names = steps.map((step) => step.name);
	// SQLite compares identifiers ASCII-case-insensitively and records a trigger's `tbl_name` as
	// written, so `ON "G_GOVERNANCE_REQUEST"` targets `g_governance_request`: match with NOCASE.
	// A TEMP trigger on a main table is listed only in `temp.sqlite_schema`, so read both.
	const filter = `tbl_name COLLATE NOCASE IN (${tables.map(() => "?").join(", ")}) OR name COLLATE NOCASE IN (${names
		.map(() => "?")
		.join(", ")})`;
	const rows = (
		await executor.query<{
			schema: unknown;
			type: unknown;
			name: unknown;
			tbl_name: unknown;
			sql: unknown;
		}>(
			`SELECT 'main' AS schema, type, name, tbl_name, sql FROM main.sqlite_schema WHERE ${filter}
 UNION ALL SELECT 'temp' AS schema, type, name, tbl_name, sql FROM temp.sqlite_schema WHERE ${filter}`,
			[...tables, ...names, ...tables, ...names],
		)
	).rows;
	for (const step of steps) {
		const matches = rows.filter(
			(row) => typeof row.name === "string" && row.name.toLowerCase() === step.name.toLowerCase(),
		);
		const row = matches[0];
		if (
			matches.length !== 1 ||
			row?.schema !== "main" ||
			row.name !== step.name ||
			row.type !== step.type ||
			row.tbl_name !== step.table ||
			typeof row.sql !== "string" ||
			stored(row.sql) !== stored(step.sql)
		)
			throw new SqliteGovernanceSchemaError(step.name);
	}
	for (const row of rows) {
		if (row.schema === "main" && steps.some((step) => step.name === row.name)) continue;
		// Primary-key autoindexes carry no SQL; anything else in either schema (trigger, index,
		// view, a shadowing TEMP table) is drift.
		if (
			row.schema === "main" &&
			row.type === "index" &&
			row.sql === null &&
			typeof row.name === "string" &&
			tables.includes(String(row.tbl_name)) &&
			row.name.startsWith(`sqlite_autoindex_${String(row.tbl_name)}_`)
		)
			continue;
		throw new SqliteGovernanceSchemaError(String(row.name));
	}
}

/**
 * Create-or-admit on a transaction the caller already holds. Does not begin or commit.
 * The sharing schema owner calls this at the end of its `BEGIN IMMEDIATE` transaction.
 * A partial set or any other definition is refused, never created over or altered.
 */
export async function applySqliteGovernanceMigrationsInTransaction(
	tx: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	const steps = createSqliteGovernanceMigrations(options);
	await assertWritableConnection(tx);
	const present = (
		await tx.query(
			`SELECT name FROM main.sqlite_schema WHERE name COLLATE NOCASE IN (${steps.map(() => "?").join(", ")})
 UNION ALL SELECT name FROM temp.sqlite_schema WHERE name COLLATE NOCASE IN (${steps.map(() => "?").join(", ")})`,
			[...steps.map((step) => step.name), ...steps.map((step) => step.name)],
		)
	).rows;
	// All or nothing: a partial set (say, a dropped receipt index) is drift, never healed.
	if (present.length === 0) for (const step of steps) await tx.query(step.sql);
	await assertSqliteGovernanceSchema(tx, options);
}

/**
 * Explicit owner-run migration in one `BEGIN IMMEDIATE` transaction: create the complete set when
 * none of it exists, then admit the complete set exactly. A partial set or an object with any other
 * definition is refused, never created over or altered.
 */
export async function applySqliteGovernanceMigrations(
	executor: ParameterizedSqliteExecutor,
	options: { readonly tablePrefix: string },
): Promise<void> {
	await executor.transaction({ behavior: "immediate" }, (tx) =>
		applySqliteGovernanceMigrationsInTransaction(tx, options),
	);
}
