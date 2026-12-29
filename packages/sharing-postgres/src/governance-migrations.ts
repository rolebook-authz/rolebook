/**
 * @internal PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION (PostgreSQL). Not exported from
 * any package entry point. The sharing schema owner runs it when a descriptor sets governance.
 * It creates the four
 * governance relations of `governance-foundation-schema.ts` as ordinary permanent tables in an
 * explicit schema and admits an existing schema only when every relation's catalog fingerprint
 * (columns, constraints with their definitions, indexes with their definitions, triggers, rules,
 * row-level security, policies, persistence, inheritance) equals that of a reference instantiation
 * of the same versioned DDL. The reference is ordinary permanent tables in a private schema,
 * created inside a savepoint that is always rolled back. Owner migration does not create a temporary
 * table and does not grant the TEMPORARY privilege or any other privilege. Runtime admission
 * does not create a schema, table, or index: it compares pg_catalog with the in-module signature
 * of this DDL version. No caller-supplied fingerprint is accepted. No trigger, rule, RLS
 * policy, extra index, shape drift, search_path collision, or unknown shape is admitted.
 *
 * Immutability of sealed columns is a property of the store: it issues no statement that can
 * change them, and admission refuses any trigger or rule that could.
 */
import { randomUUID } from "node:crypto";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor } from "./sql.js";

/** PostgreSQL identifiers are at most 63 bytes. */
const SCHEMA_IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
/** The longest derived name adds 33 characters (`_governance_request_execution_key`). */
const PREFIX_IDENTIFIER = /^[a-z][a-z0-9_]{0,29}$/;

export const POSTGRES_GOVERNANCE_REQUEST_STATES = Object.freeze([
	"open",
	"sealed",
	"applied",
	"void",
	"cancelled",
	"rejected",
	"refused",
] as const);
export const POSTGRES_GOVERNANCE_REFUSAL_CODES = Object.freeze([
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

export interface PostgresGovernanceOptions {
	/** Existing schema that owns the governance tables. */
	readonly schema: string;
	readonly tablePrefix: string;
}

export interface PostgresGovernanceTableNames {
	readonly request: string;
	readonly approval: string;
	readonly consent: string;
	readonly outcome: string;
	readonly requestExecutionKey: string;
	readonly outcomeOneReceipt: string;
}

export function postgresGovernanceTableNames(tablePrefix: string): PostgresGovernanceTableNames {
	if (!PREFIX_IDENTIFIER.test(tablePrefix))
		throw new TypeError(
			"governance store: table prefix must be a lowercase identifier of at most 30 characters",
		);
	return Object.freeze({
		request: `${tablePrefix}_governance_request`,
		approval: `${tablePrefix}_governance_approval`,
		consent: `${tablePrefix}_governance_owner_consent`,
		outcome: `${tablePrefix}_governance_outcome`,
		requestExecutionKey: `${tablePrefix}_governance_request_execution_key`,
		outcomeOneReceipt: `${tablePrefix}_governance_outcome_one_receipt`,
	});
}

function assertSchema(schema: string): void {
	if (!SCHEMA_IDENTIFIER.test(schema))
		throw new TypeError("governance store: schema must be a lowercase identifier");
}

const ID = (column: string) =>
	`${column} text NOT NULL CONSTRAINT ${column}_id CHECK (char_length(${column}) BETWEEN 1 AND 128)`;
const DIGEST = (column: string) =>
	`${column} text NOT NULL CONSTRAINT ${column}_hex CHECK (${column} ~ '^[0-9a-f]{64}$')`;
const MILLIS = (column: string) =>
	`${column} bigint NOT NULL CONSTRAINT ${column}_range CHECK (${column} BETWEEN 0 AND 9007199254740991)`;
const PAIR = [
	ID("policy_revision"),
	ID("tenant_role_revision"),
	ID("governance_rule_id"),
	ID("governance_rule_revision"),
];

/**
 * The versioned DDL. `qualify` maps a table or index name to its schema-qualified relation name.
 * Owner migration uses ordinary CREATE TABLE. Runtime admission reads this DDL as its trusted signature.
 */
function definitions(
	names: PostgresGovernanceTableNames,
	qualify: (name: string) => string,
): readonly string[] {
	const table = "CREATE TABLE";
	const fk = `CONSTRAINT request_fk FOREIGN KEY (tenant_id, request_id) REFERENCES ${qualify(names.request)} (tenant_id, request_id)`;
	return Object.freeze([
		`${table} ${qualify(names.request)} (
${[
	ID("tenant_id"),
	ID("request_id"),
	ID("requester_type"),
	ID("requester_id"),
	`command text NOT NULL CONSTRAINT command_closed CHECK (command IN ('grantRole', 'changeRole', 'revokeMember', 'transferOwnership'))`,
	`payload_json text NOT NULL CONSTRAINT payload_json_object CHECK (payload_json IS JSON OBJECT)`,
	DIGEST("payload_digest"),
	ID("resource_type"),
	ID("resource_id"),
	ID("resource_incarnation"),
	`prior_witness_json text NOT NULL CONSTRAINT prior_witness_json_object CHECK (prior_witness_json IS JSON OBJECT)`,
	...PAIR,
	`threshold integer NOT NULL CONSTRAINT threshold_range CHECK (threshold BETWEEN 0 AND 16)`,
	`deadline bigint NOT NULL CONSTRAINT deadline_range CHECK (deadline BETWEEN 1 AND 9007199254740991)`,
	ID("restore_epoch"),
	ID("execution_key"),
	MILLIS("created_at"),
	`status text NOT NULL CONSTRAINT status_closed CHECK (status IN (${list(POSTGRES_GOVERNANCE_REQUEST_STATES)}))`,
	`refusal_code text CONSTRAINT refusal_code_closed CHECK (refusal_code IN (${list(POSTGRES_GOVERNANCE_REFUSAL_CODES)}))`,
	`cas_revision bigint NOT NULL CONSTRAINT cas_revision_range CHECK (cas_revision BETWEEN 0 AND 9007199254740991)`,
	MILLIS("updated_at"),
	"CONSTRAINT created_before_deadline CHECK (created_at < deadline)",
	"CONSTRAINT updated_after_created CHECK (updated_at >= created_at)",
	"CONSTRAINT refusal_iff_refused CHECK ((status = 'refused') = (refusal_code IS NOT NULL))",
	`CONSTRAINT ${quoteIdentifier(`${names.request}_pk`)} PRIMARY KEY (tenant_id, request_id)`,
].join(",\n")}
)`,
		`CREATE UNIQUE INDEX ${quoteIdentifier(names.requestExecutionKey)} ON ${qualify(names.request)} (tenant_id, execution_key)`,
		`${table} ${qualify(names.approval)} (
${[
	ID("tenant_id"),
	ID("request_id"),
	ID("approver_type"),
	ID("approver_id"),
	`decision text NOT NULL CONSTRAINT decision_closed CHECK (decision IN ('approve', 'reject'))`,
	DIGEST("payload_digest"),
	...PAIR,
	DIGEST("principal_digest"),
	MILLIS("recorded_at"),
	`CONSTRAINT ${quoteIdentifier(`${names.approval}_pk`)} PRIMARY KEY (tenant_id, request_id, approver_type, approver_id)`,
	fk,
].join(",\n")}
)`,
		`${table} ${qualify(names.consent)} (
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
	`invalidation_reason text CONSTRAINT invalidation_reason_closed CHECK (invalidation_reason IN (${list(POSTGRES_GOVERNANCE_REFUSAL_CODES)}))`,
	`CONSTRAINT ${quoteIdentifier(`${names.consent}_pk`)} PRIMARY KEY (tenant_id, request_id)`,
	fk,
].join(",\n")}
)`,
		`${table} ${qualify(names.outcome)} (
${[
	ID("tenant_id"),
	ID("execution_key"),
	`attempt integer NOT NULL CONSTRAINT attempt_range CHECK (attempt BETWEEN 0 AND 1024)`,
	`kind text NOT NULL CONSTRAINT kind_closed CHECK (kind IN ('receipt', 'void'))`,
	ID("request_id"),
	DIGEST("payload_digest"),
	// Receipt and void compete for this one key: kind is deliberately not part of it.
	`CONSTRAINT ${quoteIdentifier(`${names.outcome}_pk`)} PRIMARY KEY (tenant_id, execution_key, attempt)`,
	fk,
].join(",\n")}
)`,
		`CREATE UNIQUE INDEX ${quoteIdentifier(names.outcomeOneReceipt)} ON ${qualify(names.outcome)} (tenant_id, execution_key) WHERE kind = 'receipt'`,
	]);
}

/** The exact versioned migration statements for `schema`. */
export function createPostgresGovernanceMigrations(
	options: PostgresGovernanceOptions,
): readonly string[] {
	assertSchema(options.schema);
	const names = postgresGovernanceTableNames(options.tablePrefix);
	return definitions(names, (name) => quoteIdentifier([options.schema, name]));
}

/** A private schema name for one admission reference. Rolled back with the savepoint. */
function referenceSchemaName(): string {
	const name = `rb_gref_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
	if (!SCHEMA_IDENTIFIER.test(name))
		throw new TypeError("governance store: reference schema name is not an identifier");
	return name;
}

export class PostgresGovernanceSchemaError extends TypeError {
	constructor(readonly object: string) {
		super(`Incompatible governance schema: ${object}`);
		this.name = "PostgresGovernanceSchemaError";
	}
}

const FINGERPRINT_SQL = `SELECT json_build_object(
 'kind', c.relkind,
 'rls', json_build_array(c.relrowsecurity, c.relforcerowsecurity, c.relispartition, c.relhassubclass),
 'columns', (SELECT json_agg(json_build_array(a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated, a.atthasdef, a.attcollation::bigint) ORDER BY a.attnum)
   FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
 'constraints', (SELECT json_agg(json_build_array(k.conname, k.contype, pg_catalog.pg_get_constraintdef(k.oid, true), k.condeferrable, k.condeferred, k.convalidated, k.connoinherit) ORDER BY k.conname)
   FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid),
 'indexes', (SELECT json_agg(json_build_array(i.relname, pg_catalog.pg_get_indexdef(x.indexrelid), x.indisunique, x.indisprimary, x.indisvalid, x.indisready, x.indimmediate) ORDER BY i.relname)
   FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid WHERE x.indrelid = c.oid),
 'triggers', (SELECT json_agg(json_build_array(t.tgisinternal, t.tgtype, t.tgenabled) ORDER BY t.tgisinternal, t.tgtype, t.tgname)
   FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid),
 'user_triggers', (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal),
 'rules', (SELECT count(*) FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid),
 'policies', (SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid),
 'inherits', (SELECT count(*) FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid OR h.inhparent = c.oid)
)::text AS fingerprint, c.relpersistence AS persistence
FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass`;

async function fingerprint(
	executor: ParameterizedSqlExecutor,
	relation: string,
	schemaNames: readonly string[],
): Promise<{ readonly fingerprint: string; readonly persistence: unknown } | undefined> {
	const exists = (
		await executor.query(`SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present`, [relation])
	).rows[0]?.present;
	if (exists !== true) return undefined;
	const row = (await executor.query(FINGERPRINT_SQL, [relation])).rows[0];
	if (typeof row?.fingerprint !== "string") return undefined;
	let text = row.fingerprint;
	// Definitions name their schema. Compare without the caller's schema or the private reference
	// schema. Also strip a pg_temp qualifier so a temporary shadow cannot compare equal.
	for (const schema of schemaNames)
		text = text.split(`"${schema}".`).join("").split(`${schema}.`).join("");
	text = text.replace(/pg_temp(?:_\d+)?\./g, "");
	return { fingerprint: text, persistence: row.persistence };
}

/**
 * Column fingerprints carry each column's exact collation identity (`pg_attribute.attcollation`
 * as an OID). The reference is built in the same database, so the OID is the same catalog
 * collation exactly when the collation is the same; schema-name normalization never touches it. A
 * column moved to any other collation (deterministic or not) changes text equality, ordering and
 * unique-index semantics and is refused.
 *
 * Refuse unless every governance relation in `schema` has exactly the reference fingerprint, is
 * permanent (`relpersistence = 'p'`), and carries no user trigger, rule, policy or RLS flag.
 * Runs inside the caller's transaction. The reference is permanent tables in a private schema,
 * created and rolled back within a savepoint, so nothing persists and the TEMPORARY privilege is
 * neither required nor granted.
 */
export async function assertPostgresGovernanceSchema(
	executor: ParameterizedSqlExecutor,
	options: PostgresGovernanceOptions,
): Promise<void> {
	assertSchema(options.schema);
	const names = postgresGovernanceTableNames(options.tablePrefix);
	const tables = [names.request, names.approval, names.consent, names.outcome];
	const actual = new Map<string, Awaited<ReturnType<typeof fingerprint>>>();
	for (const table of tables)
		actual.set(
			table,
			await fingerprint(executor, quoteIdentifier([options.schema, table]), [options.schema]),
		);
	const expected = new Map<string, Awaited<ReturnType<typeof fingerprint>>>();
	const referenceSchema = referenceSchemaName();
	await executor.query("SAVEPOINT rolebook_governance_reference");
	try {
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(referenceSchema)}`);
		for (const statement of definitions(names, (name) => quoteIdentifier([referenceSchema, name])))
			await executor.query(statement);
		for (const table of tables)
			expected.set(
				table,
				await fingerprint(executor, quoteIdentifier([referenceSchema, table]), [referenceSchema]),
			);
	} finally {
		await executor.query("ROLLBACK TO SAVEPOINT rolebook_governance_reference");
		await executor.query("RELEASE SAVEPOINT rolebook_governance_reference");
	}
	for (const table of tables) {
		const real = actual.get(table);
		const reference = expected.get(table);
		if (
			!real ||
			!reference ||
			real.persistence !== "p" ||
			real.fingerprint !== reference.fingerprint
		)
			throw new PostgresGovernanceSchemaError(table);
	}
}

/**
 * Explicit owner-run migration in the caller-provided SERIALIZABLE transaction: create the
 * complete set when none of it exists, then admit the complete set exactly. A partial set or a
 * relation with any other definition is refused, never created over or altered.
 */

/**
 * Version 1 catalog signature from FINGERPRINT_SQL on owner-migrated PG18 relations.
 * Named governance objects use the token v1_governance_. Runtime rewrites only constraint
 * names, index names, index definitions, and foreign-key targets, then compares those named
 * rows in canonical order. CHECK text stays exact. Generated NOT NULL labels are matched by
 * their column definition and flags, because PostgreSQL truncates them with the table prefix.
 * Servers that emit NOT NULL constraints must match them. Older servers without contype n
 * still match the remaining fingerprint. Text collation 100 is the captured database default.
 */
const RUNTIME_V1_SIGNATURES = JSON.parse(
	`{"request":{"kind":"r","rls":[false,false,false,false],"columns":[["tenant_id","text",true,"","",false,100],["request_id","text",true,"","",false,100],["requester_type","text",true,"","",false,100],["requester_id","text",true,"","",false,100],["command","text",true,"","",false,100],["payload_json","text",true,"","",false,100],["payload_digest","text",true,"","",false,100],["resource_type","text",true,"","",false,100],["resource_id","text",true,"","",false,100],["resource_incarnation","text",true,"","",false,100],["prior_witness_json","text",true,"","",false,100],["policy_revision","text",true,"","",false,100],["tenant_role_revision","text",true,"","",false,100],["governance_rule_id","text",true,"","",false,100],["governance_rule_revision","text",true,"","",false,100],["threshold","integer",true,"","",false,0],["deadline","bigint",true,"","",false,0],["restore_epoch","text",true,"","",false,100],["execution_key","text",true,"","",false,100],["created_at","bigint",true,"","",false,0],["status","text",true,"","",false,100],["refusal_code","text",false,"","",false,100],["cas_revision","bigint",true,"","",false,0],["updated_at","bigint",true,"","",false,0]],"constraints":[["cas_revision_range","c","CHECK (cas_revision >= 0 AND cas_revision <= '9007199254740991'::bigint)",false,false,true,false],["command_closed","c","CHECK (command = ANY (ARRAY['grantRole'::text, 'changeRole'::text, 'revokeMember'::text, 'transferOwnership'::text]))",false,false,true,false],["created_at_range","c","CHECK (created_at >= 0 AND created_at <= '9007199254740991'::bigint)",false,false,true,false],["created_before_deadline","c","CHECK (created_at < deadline)",false,false,true,false],["deadline_range","c","CHECK (deadline >= 1 AND deadline <= '9007199254740991'::bigint)",false,false,true,false],["execution_key_id","c","CHECK (char_length(execution_key) >= 1 AND char_length(execution_key) <= 128)",false,false,true,false],["governance_rule_id_id","c","CHECK (char_length(governance_rule_id) >= 1 AND char_length(governance_rule_id) <= 128)",false,false,true,false],["governance_rule_revision_id","c","CHECK (char_length(governance_rule_revision) >= 1 AND char_length(governance_rule_revision) <= 128)",false,false,true,false],["payload_digest_hex","c","CHECK (payload_digest ~ '^[0-9a-f]{64}$'::text)",false,false,true,false],["payload_json_object","c","CHECK (payload_json IS JSON OBJECT)",false,false,true,false],["policy_revision_id","c","CHECK (char_length(policy_revision) >= 1 AND char_length(policy_revision) <= 128)",false,false,true,false],["prior_witness_json_object","c","CHECK (prior_witness_json IS JSON OBJECT)",false,false,true,false],["refusal_code_closed","c","CHECK (refusal_code = ANY (ARRAY['INVALID_REQUEST'::text, 'EXPIRED'::text, 'CANCELLED'::text, 'PRIOR_STATE_MISMATCH'::text, 'INCARNATION_MISMATCH'::text, 'QUALIFIED_REJECTION'::text, 'POLICY_INCOMPATIBLE'::text, 'INELIGIBLE_TARGET'::text, 'GROUP_CANNOT_OWN'::text, 'OWNER_CONSENT_MISMATCH'::text, 'NOT_GRANTED'::text, 'EXPLICIT_DENY'::text]))",false,false,true,false],["refusal_iff_refused","c","CHECK ((status = 'refused'::text) = (refusal_code IS NOT NULL))",false,false,true,false],["request_id_id","c","CHECK (char_length(request_id) >= 1 AND char_length(request_id) <= 128)",false,false,true,false],["requester_id_id","c","CHECK (char_length(requester_id) >= 1 AND char_length(requester_id) <= 128)",false,false,true,false],["requester_type_id","c","CHECK (char_length(requester_type) >= 1 AND char_length(requester_type) <= 128)",false,false,true,false],["resource_id_id","c","CHECK (char_length(resource_id) >= 1 AND char_length(resource_id) <= 128)",false,false,true,false],["resource_incarnation_id","c","CHECK (char_length(resource_incarnation) >= 1 AND char_length(resource_incarnation) <= 128)",false,false,true,false],["resource_type_id","c","CHECK (char_length(resource_type) >= 1 AND char_length(resource_type) <= 128)",false,false,true,false],["restore_epoch_id","c","CHECK (char_length(restore_epoch) >= 1 AND char_length(restore_epoch) <= 128)",false,false,true,false],["status_closed","c","CHECK (status = ANY (ARRAY['open'::text, 'sealed'::text, 'applied'::text, 'void'::text, 'cancelled'::text, 'rejected'::text, 'refused'::text]))",false,false,true,false],["tenant_id_id","c","CHECK (char_length(tenant_id) >= 1 AND char_length(tenant_id) <= 128)",false,false,true,false],["tenant_role_revision_id","c","CHECK (char_length(tenant_role_revision) >= 1 AND char_length(tenant_role_revision) <= 128)",false,false,true,false],["threshold_range","c","CHECK (threshold >= 0 AND threshold <= 16)",false,false,true,false],["updated_after_created","c","CHECK (updated_at >= created_at)",false,false,true,false],["updated_at_range","c","CHECK (updated_at >= 0 AND updated_at <= '9007199254740991'::bigint)",false,false,true,false],["v1_governance_request_cas_revision_not_null","n","NOT NULL cas_revision",false,false,true,false],["v1_governance_request_command_not_null","n","NOT NULL command",false,false,true,false],["v1_governance_request_created_at_not_null","n","NOT NULL created_at",false,false,true,false],["v1_governance_request_deadline_not_null","n","NOT NULL deadline",false,false,true,false],["v1_governance_request_execution_key_not_null","n","NOT NULL execution_key",false,false,true,false],["v1_governance_request_governance_rule_id_not_null","n","NOT NULL governance_rule_id",false,false,true,false],["v1_governance_request_governance_rule_revision_not_null","n","NOT NULL governance_rule_revision",false,false,true,false],["v1_governance_request_payload_digest_not_null","n","NOT NULL payload_digest",false,false,true,false],["v1_governance_request_payload_json_not_null","n","NOT NULL payload_json",false,false,true,false],["v1_governance_request_pk","p","PRIMARY KEY (tenant_id, request_id)",false,false,true,true],["v1_governance_request_policy_revision_not_null","n","NOT NULL policy_revision",false,false,true,false],["v1_governance_request_prior_witness_json_not_null","n","NOT NULL prior_witness_json",false,false,true,false],["v1_governance_request_request_id_not_null","n","NOT NULL request_id",false,false,true,false],["v1_governance_request_requester_id_not_null","n","NOT NULL requester_id",false,false,true,false],["v1_governance_request_requester_type_not_null","n","NOT NULL requester_type",false,false,true,false],["v1_governance_request_resource_id_not_null","n","NOT NULL resource_id",false,false,true,false],["v1_governance_request_resource_incarnation_not_null","n","NOT NULL resource_incarnation",false,false,true,false],["v1_governance_request_resource_type_not_null","n","NOT NULL resource_type",false,false,true,false],["v1_governance_request_restore_epoch_not_null","n","NOT NULL restore_epoch",false,false,true,false],["v1_governance_request_status_not_null","n","NOT NULL status",false,false,true,false],["v1_governance_request_tenant_id_not_null","n","NOT NULL tenant_id",false,false,true,false],["v1_governance_request_tenant_role_revision_not_null","n","NOT NULL tenant_role_revision",false,false,true,false],["v1_governance_request_threshold_not_null","n","NOT NULL threshold",false,false,true,false],["v1_governance_request_updated_at_not_null","n","NOT NULL updated_at",false,false,true,false]],"indexes":[["v1_governance_request_execution_key","CREATE UNIQUE INDEX v1_governance_request_execution_key ON v1_governance_request USING btree (tenant_id, execution_key)",true,false,true,true,true],["v1_governance_request_pk","CREATE UNIQUE INDEX v1_governance_request_pk ON v1_governance_request USING btree (tenant_id, request_id)",true,true,true,true,true]],"triggers":[[true,9,"O"],[true,9,"O"],[true,9,"O"],[true,17,"O"],[true,17,"O"],[true,17,"O"]],"user_triggers":0,"rules":0,"policies":0,"inherits":0},"approval":{"kind":"r","rls":[false,false,false,false],"columns":[["tenant_id","text",true,"","",false,100],["request_id","text",true,"","",false,100],["approver_type","text",true,"","",false,100],["approver_id","text",true,"","",false,100],["decision","text",true,"","",false,100],["payload_digest","text",true,"","",false,100],["policy_revision","text",true,"","",false,100],["tenant_role_revision","text",true,"","",false,100],["governance_rule_id","text",true,"","",false,100],["governance_rule_revision","text",true,"","",false,100],["principal_digest","text",true,"","",false,100],["recorded_at","bigint",true,"","",false,0]],"constraints":[["approver_id_id","c","CHECK (char_length(approver_id) >= 1 AND char_length(approver_id) <= 128)",false,false,true,false],["approver_type_id","c","CHECK (char_length(approver_type) >= 1 AND char_length(approver_type) <= 128)",false,false,true,false],["decision_closed","c","CHECK (decision = ANY (ARRAY['approve'::text, 'reject'::text]))",false,false,true,false],["governance_rule_id_id","c","CHECK (char_length(governance_rule_id) >= 1 AND char_length(governance_rule_id) <= 128)",false,false,true,false],["governance_rule_revision_id","c","CHECK (char_length(governance_rule_revision) >= 1 AND char_length(governance_rule_revision) <= 128)",false,false,true,false],["payload_digest_hex","c","CHECK (payload_digest ~ '^[0-9a-f]{64}$'::text)",false,false,true,false],["policy_revision_id","c","CHECK (char_length(policy_revision) >= 1 AND char_length(policy_revision) <= 128)",false,false,true,false],["principal_digest_hex","c","CHECK (principal_digest ~ '^[0-9a-f]{64}$'::text)",false,false,true,false],["recorded_at_range","c","CHECK (recorded_at >= 0 AND recorded_at <= '9007199254740991'::bigint)",false,false,true,false],["request_fk","f","FOREIGN KEY (tenant_id, request_id) REFERENCES v1_governance_request(tenant_id, request_id)",false,false,true,true],["request_id_id","c","CHECK (char_length(request_id) >= 1 AND char_length(request_id) <= 128)",false,false,true,false],["tenant_id_id","c","CHECK (char_length(tenant_id) >= 1 AND char_length(tenant_id) <= 128)",false,false,true,false],["tenant_role_revision_id","c","CHECK (char_length(tenant_role_revision) >= 1 AND char_length(tenant_role_revision) <= 128)",false,false,true,false],["v1_governance_approval_approver_id_not_null","n","NOT NULL approver_id",false,false,true,false],["v1_governance_approval_approver_type_not_null","n","NOT NULL approver_type",false,false,true,false],["v1_governance_approval_decision_not_null","n","NOT NULL decision",false,false,true,false],["v1_governance_approval_governance_rule_id_not_null","n","NOT NULL governance_rule_id",false,false,true,false],["v1_governance_approval_governance_rule_revision_not_null","n","NOT NULL governance_rule_revision",false,false,true,false],["v1_governance_approval_payload_digest_not_null","n","NOT NULL payload_digest",false,false,true,false],["v1_governance_approval_pk","p","PRIMARY KEY (tenant_id, request_id, approver_type, approver_id)",false,false,true,true],["v1_governance_approval_policy_revision_not_null","n","NOT NULL policy_revision",false,false,true,false],["v1_governance_approval_principal_digest_not_null","n","NOT NULL principal_digest",false,false,true,false],["v1_governance_approval_recorded_at_not_null","n","NOT NULL recorded_at",false,false,true,false],["v1_governance_approval_request_id_not_null","n","NOT NULL request_id",false,false,true,false],["v1_governance_approval_tenant_id_not_null","n","NOT NULL tenant_id",false,false,true,false],["v1_governance_approval_tenant_role_revision_not_null","n","NOT NULL tenant_role_revision",false,false,true,false]],"indexes":[["v1_governance_approval_pk","CREATE UNIQUE INDEX v1_governance_approval_pk ON v1_governance_approval USING btree (tenant_id, request_id, approver_type, approver_id)",true,true,true,true,true]],"triggers":[[true,5,"O"],[true,17,"O"]],"user_triggers":0,"rules":0,"policies":0,"inherits":0},"consent":{"kind":"r","rls":[false,false,false,false],"columns":[["tenant_id","text",true,"","",false,100],["request_id","text",true,"","",false,100],["payload_digest","text",true,"","",false,100],["resource_type","text",true,"","",false,100],["resource_id","text",true,"","",false,100],["resource_incarnation","text",true,"","",false,100],["owner_type","text",true,"","",false,100],["owner_id","text",true,"","",false,100],["ownership_revision","text",true,"","",false,100],["policy_revision","text",true,"","",false,100],["tenant_role_revision","text",true,"","",false,100],["governance_rule_id","text",true,"","",false,100],["governance_rule_revision","text",true,"","",false,100],["created_at","bigint",true,"","",false,0],["invalidation_reason","text",false,"","",false,100]],"constraints":[["created_at_range","c","CHECK (created_at >= 0 AND created_at <= '9007199254740991'::bigint)",false,false,true,false],["governance_rule_id_id","c","CHECK (char_length(governance_rule_id) >= 1 AND char_length(governance_rule_id) <= 128)",false,false,true,false],["governance_rule_revision_id","c","CHECK (char_length(governance_rule_revision) >= 1 AND char_length(governance_rule_revision) <= 128)",false,false,true,false],["invalidation_reason_closed","c","CHECK (invalidation_reason = ANY (ARRAY['INVALID_REQUEST'::text, 'EXPIRED'::text, 'CANCELLED'::text, 'PRIOR_STATE_MISMATCH'::text, 'INCARNATION_MISMATCH'::text, 'QUALIFIED_REJECTION'::text, 'POLICY_INCOMPATIBLE'::text, 'INELIGIBLE_TARGET'::text, 'GROUP_CANNOT_OWN'::text, 'OWNER_CONSENT_MISMATCH'::text, 'NOT_GRANTED'::text, 'EXPLICIT_DENY'::text]))",false,false,true,false],["owner_id_id","c","CHECK (char_length(owner_id) >= 1 AND char_length(owner_id) <= 128)",false,false,true,false],["owner_type_id","c","CHECK (char_length(owner_type) >= 1 AND char_length(owner_type) <= 128)",false,false,true,false],["ownership_revision_id","c","CHECK (char_length(ownership_revision) >= 1 AND char_length(ownership_revision) <= 128)",false,false,true,false],["payload_digest_hex","c","CHECK (payload_digest ~ '^[0-9a-f]{64}$'::text)",false,false,true,false],["policy_revision_id","c","CHECK (char_length(policy_revision) >= 1 AND char_length(policy_revision) <= 128)",false,false,true,false],["request_fk","f","FOREIGN KEY (tenant_id, request_id) REFERENCES v1_governance_request(tenant_id, request_id)",false,false,true,true],["request_id_id","c","CHECK (char_length(request_id) >= 1 AND char_length(request_id) <= 128)",false,false,true,false],["resource_id_id","c","CHECK (char_length(resource_id) >= 1 AND char_length(resource_id) <= 128)",false,false,true,false],["resource_incarnation_id","c","CHECK (char_length(resource_incarnation) >= 1 AND char_length(resource_incarnation) <= 128)",false,false,true,false],["resource_type_id","c","CHECK (char_length(resource_type) >= 1 AND char_length(resource_type) <= 128)",false,false,true,false],["tenant_id_id","c","CHECK (char_length(tenant_id) >= 1 AND char_length(tenant_id) <= 128)",false,false,true,false],["tenant_role_revision_id","c","CHECK (char_length(tenant_role_revision) >= 1 AND char_length(tenant_role_revision) <= 128)",false,false,true,false],["v1_governance_owner_consen_governance_rule_revision_not_null","n","NOT NULL governance_rule_revision",false,false,true,false],["v1_governance_owner_consent_created_at_not_null","n","NOT NULL created_at",false,false,true,false],["v1_governance_owner_consent_governance_rule_id_not_null","n","NOT NULL governance_rule_id",false,false,true,false],["v1_governance_owner_consent_owner_id_not_null","n","NOT NULL owner_id",false,false,true,false],["v1_governance_owner_consent_owner_type_not_null","n","NOT NULL owner_type",false,false,true,false],["v1_governance_owner_consent_ownership_revision_not_null","n","NOT NULL ownership_revision",false,false,true,false],["v1_governance_owner_consent_payload_digest_not_null","n","NOT NULL payload_digest",false,false,true,false],["v1_governance_owner_consent_pk","p","PRIMARY KEY (tenant_id, request_id)",false,false,true,true],["v1_governance_owner_consent_policy_revision_not_null","n","NOT NULL policy_revision",false,false,true,false],["v1_governance_owner_consent_request_id_not_null","n","NOT NULL request_id",false,false,true,false],["v1_governance_owner_consent_resource_id_not_null","n","NOT NULL resource_id",false,false,true,false],["v1_governance_owner_consent_resource_incarnation_not_null","n","NOT NULL resource_incarnation",false,false,true,false],["v1_governance_owner_consent_resource_type_not_null","n","NOT NULL resource_type",false,false,true,false],["v1_governance_owner_consent_tenant_id_not_null","n","NOT NULL tenant_id",false,false,true,false],["v1_governance_owner_consent_tenant_role_revision_not_null","n","NOT NULL tenant_role_revision",false,false,true,false]],"indexes":[["v1_governance_owner_consent_pk","CREATE UNIQUE INDEX v1_governance_owner_consent_pk ON v1_governance_owner_consent USING btree (tenant_id, request_id)",true,true,true,true,true]],"triggers":[[true,5,"O"],[true,17,"O"]],"user_triggers":0,"rules":0,"policies":0,"inherits":0},"outcome":{"kind":"r","rls":[false,false,false,false],"columns":[["tenant_id","text",true,"","",false,100],["execution_key","text",true,"","",false,100],["attempt","integer",true,"","",false,0],["kind","text",true,"","",false,100],["request_id","text",true,"","",false,100],["payload_digest","text",true,"","",false,100]],"constraints":[["attempt_range","c","CHECK (attempt >= 0 AND attempt <= 1024)",false,false,true,false],["execution_key_id","c","CHECK (char_length(execution_key) >= 1 AND char_length(execution_key) <= 128)",false,false,true,false],["kind_closed","c","CHECK (kind = ANY (ARRAY['receipt'::text, 'void'::text]))",false,false,true,false],["payload_digest_hex","c","CHECK (payload_digest ~ '^[0-9a-f]{64}$'::text)",false,false,true,false],["request_fk","f","FOREIGN KEY (tenant_id, request_id) REFERENCES v1_governance_request(tenant_id, request_id)",false,false,true,true],["request_id_id","c","CHECK (char_length(request_id) >= 1 AND char_length(request_id) <= 128)",false,false,true,false],["tenant_id_id","c","CHECK (char_length(tenant_id) >= 1 AND char_length(tenant_id) <= 128)",false,false,true,false],["v1_governance_outcome_attempt_not_null","n","NOT NULL attempt",false,false,true,false],["v1_governance_outcome_execution_key_not_null","n","NOT NULL execution_key",false,false,true,false],["v1_governance_outcome_kind_not_null","n","NOT NULL kind",false,false,true,false],["v1_governance_outcome_payload_digest_not_null","n","NOT NULL payload_digest",false,false,true,false],["v1_governance_outcome_pk","p","PRIMARY KEY (tenant_id, execution_key, attempt)",false,false,true,true],["v1_governance_outcome_request_id_not_null","n","NOT NULL request_id",false,false,true,false],["v1_governance_outcome_tenant_id_not_null","n","NOT NULL tenant_id",false,false,true,false]],"indexes":[["v1_governance_outcome_one_receipt","CREATE UNIQUE INDEX v1_governance_outcome_one_receipt ON v1_governance_outcome USING btree (tenant_id, execution_key) WHERE (kind = 'receipt'::text)",true,false,true,true,true],["v1_governance_outcome_pk","CREATE UNIQUE INDEX v1_governance_outcome_pk ON v1_governance_outcome USING btree (tenant_id, execution_key, attempt)",true,true,true,true,true]],"triggers":[[true,5,"O"],[true,17,"O"]],"user_triggers":0,"rules":0,"policies":0,"inherits":0}}`,
) as Readonly<Record<"request" | "approval" | "consent" | "outcome", RuntimeFingerprint>>;
const RUNTIME_SIGNATURE_PREFIX = "v1_governance_";

interface RuntimeFingerprint {
	kind: unknown;
	rls: unknown;
	columns: unknown;
	constraints: unknown;
	indexes: unknown;
	triggers: unknown;
	user_triggers: unknown;
	rules: unknown;
	policies: unknown;
	inherits: unknown;
}

function rewriteNamed(value: string, from: string, to: string): string {
	return value.split(from).join(to);
}

/**
 * Generated NOT NULL labels are `{table}_{column}_not_null` cut at the identifier
 * byte limit, so a longer prefix keeps a different character than `v1_`. The
 * column is the definition text. Handwritten names are not rewritten here.
 */
const NOT_NULL_COLUMN = /^NOT NULL ([a-z_][a-z0-9_]*)$/;

function canonicalNotNullConstraint(row: unknown): unknown {
	if (!Array.isArray(row) || row[1] !== "n" || typeof row[2] !== "string") return row;
	const column = NOT_NULL_COLUMN.exec(row[2]);
	if (!column?.[1]) return row;
	const copy = [...row];
	copy[0] = `not_null:${column[1]}`;
	return copy;
}

function orderedNamedRows(rows: unknown, constraints: boolean): unknown {
	if (!Array.isArray(rows)) return rows;
	const copy = constraints ? rows.map(canonicalNotNullConstraint) : [...rows];
	copy.sort((left, right) => {
		const a = JSON.stringify(left);
		const b = JSON.stringify(right);
		if (a < b) return -1;
		if (a > b) return 1;
		return 0;
	});
	return copy;
}

function comparableFingerprint(value: RuntimeFingerprint): RuntimeFingerprint {
	return {
		...value,
		constraints: orderedNamedRows(value.constraints, true),
		indexes: orderedNamedRows(value.indexes, false),
	};
}

function rewriteFingerprint(value: RuntimeFingerprint, tablePrefix: string): RuntimeFingerprint {
	const from = `${tablePrefix}_governance_`;
	const constraints = Array.isArray(value.constraints)
		? value.constraints.map((row) => {
				if (!Array.isArray(row)) return row;
				const copy = [...row];
				if (typeof copy[0] === "string")
					copy[0] = rewriteNamed(copy[0], from, RUNTIME_SIGNATURE_PREFIX);
				if (typeof copy[2] === "string")
					copy[2] = rewriteNamed(copy[2], from, RUNTIME_SIGNATURE_PREFIX);
				return copy;
			})
		: value.constraints;
	const indexes = Array.isArray(value.indexes)
		? value.indexes.map((row) => {
				if (!Array.isArray(row)) return row;
				const copy = [...row];
				if (typeof copy[0] === "string")
					copy[0] = rewriteNamed(copy[0], from, RUNTIME_SIGNATURE_PREFIX);
				if (typeof copy[1] === "string")
					copy[1] = rewriteNamed(copy[1], from, RUNTIME_SIGNATURE_PREFIX);
				return copy;
			})
		: value.indexes;
	return { ...value, constraints, indexes };
}

function withDefaultTextCollation(
	value: RuntimeFingerprint,
	collation: number,
): RuntimeFingerprint {
	if (!Array.isArray(value.columns)) return value;
	return {
		...value,
		columns: value.columns.map((column) => {
			if (!Array.isArray(column) || column[1] !== "text" || column[6] !== 100) return column;
			const copy = [...column];
			copy[6] = collation;
			return copy;
		}),
	};
}

function withoutNotNullConstraints(value: RuntimeFingerprint): RuntimeFingerprint {
	if (!Array.isArray(value.constraints)) return value;
	return {
		...value,
		constraints: value.constraints.filter((row) => !Array.isArray(row) || row[1] !== "n"),
	};
}

function hasNotNullConstraints(value: RuntimeFingerprint): boolean {
	return (
		Array.isArray(value.constraints) &&
		value.constraints.some((row) => Array.isArray(row) && row[1] === "n")
	);
}

function sameFingerprint(left: RuntimeFingerprint, right: RuntimeFingerprint): boolean {
	return (
		JSON.stringify(comparableFingerprint(left)) === JSON.stringify(comparableFingerprint(right))
	);
}

function parseFingerprint(text: string): RuntimeFingerprint | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		return value as RuntimeFingerprint;
	} catch {
		return undefined;
	}
}

const RUNTIME_COLLISION_SQL = `SELECT c.relname AS name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relname = ANY($2::text[])
  AND n.nspname <> $1
  AND (n.nspname = ANY (pg_catalog.current_schemas(true)) OR starts_with(n.nspname, $3) OR c.relpersistence = $4)
UNION
SELECT requested.name
FROM unnest($2::text[]) AS requested(name)
JOIN pg_catalog.pg_class resolved ON resolved.oid = pg_catalog.to_regclass(requested.name)
JOIN pg_catalog.pg_namespace ns ON ns.oid = resolved.relnamespace
WHERE ns.nspname <> $1`;

const RUNTIME_DEFAULT_COLLATION_SQL = `SELECT t.typcollation::bigint::text AS collation
FROM pg_catalog.pg_type t
WHERE t.typnamespace = $1::regnamespace AND t.typname = $2`;

/**
 * Read-only admission for a runtime request or direct gate. Compares fingerprint() to the
 * trusted v1 signature. It creates nothing and accepts no caller-supplied proof.
 */
export async function assertPostgresGovernanceRuntime(
	executor: ParameterizedSqlExecutor,
	options: PostgresGovernanceOptions,
): Promise<void> {
	assertSchema(options.schema);
	const names = postgresGovernanceTableNames(options.tablePrefix);
	const tables = [
		["request", names.request],
		["approval", names.approval],
		["consent", names.consent],
		["outcome", names.outcome],
	] as const;
	const watched = [
		names.request,
		names.approval,
		names.consent,
		names.outcome,
		names.requestExecutionKey,
		names.outcomeOneReceipt,
		`${names.request}_pk`,
		`${names.approval}_pk`,
		`${names.consent}_pk`,
		`${names.outcome}_pk`,
	];
	const collisions = await executor.query(RUNTIME_COLLISION_SQL, [
		options.schema,
		watched,
		"pg_temp",
		"t",
	]);
	if (collisions.rows.length > 0)
		throw new PostgresGovernanceSchemaError(String(collisions.rows[0]?.name ?? names.request));
	const defaults = await executor.query(RUNTIME_DEFAULT_COLLATION_SQL, ["pg_catalog", "text"]);
	const collation = Number(defaults.rows[0]?.collation);
	if (!Number.isInteger(collation)) throw new PostgresGovernanceSchemaError(names.request);
	for (const [key, table] of tables) {
		const live = await fingerprint(executor, quoteIdentifier([options.schema, table]), [
			options.schema,
		]);
		if (!live || live.persistence !== "p") throw new PostgresGovernanceSchemaError(table);
		const parsed = parseFingerprint(live.fingerprint);
		if (!parsed) throw new PostgresGovernanceSchemaError(table);
		const actual = rewriteFingerprint(parsed, options.tablePrefix);
		const reference = withDefaultTextCollation(RUNTIME_V1_SIGNATURES[key], collation);
		if (sameFingerprint(actual, reference)) continue;
		if (
			hasNotNullConstraints(actual) ||
			!sameFingerprint(withoutNotNullConstraints(actual), withoutNotNullConstraints(reference))
		)
			throw new PostgresGovernanceSchemaError(table);
	}
}

export async function applyPostgresGovernanceMigrations(
	transaction: ParameterizedSqlExecutor,
	options: PostgresGovernanceOptions,
): Promise<void> {
	assertSchema(options.schema);
	const names = postgresGovernanceTableNames(options.tablePrefix);
	const relations = [
		names.request,
		names.approval,
		names.consent,
		names.outcome,
		names.requestExecutionKey,
		names.outcomeOneReceipt,
	];
	const present = (
		await transaction.query(
			`SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
			[options.schema, relations],
		)
	).rows;
	if (present.length === 0)
		for (const statement of createPostgresGovernanceMigrations(options))
			await transaction.query(statement);
	await assertPostgresGovernanceSchema(transaction, options);
}
