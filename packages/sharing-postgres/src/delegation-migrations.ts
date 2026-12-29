/**
 * ROLEBOOK-76 delegated-authority schema: grant chain, delegated outcome and redacted grant audit.
 *
 * Idempotent, schema-validating steps for `applyPostgresMigrations`; never auto-run. Every
 * statement qualifies its relations with the explicit configured PostgreSQL schema rather than
 * relying on `search_path`. Every existing relation is admitted under ACCESS EXCLUSIVE (ordinary
 * permanent table, no inheritance, partition, RLS, trigger or rule), then its columns, keys,
 * required unique indexes, foreign keys and EVERY check constraint must match exactly (an extra
 * non-unique index is tolerated), so a drifted or weakened table is refused instead of silently
 * trusted.
 */
import {
	assertIdentifierPart,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
} from "./schema.js";

export interface PostgresDelegationMigrationOptions {
	readonly tablePrefix: string;
	/** Explicit PostgreSQL schema holding the delegation tables; never resolved via `search_path`. */
	readonly schema: string;
}

export interface PostgresDelegationTableNames {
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

export function postgresDelegationTables(tablePrefix: string): PostgresDelegationTableNames {
	assertIdentifierPart(tablePrefix);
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
	for (const name of Object.values(names)) assertIdentifierPart(name);
	return names;
}

/** Literals are embedded in `DO $$` blocks; a `$` could end the block, so it is refused outright. */
export function literal(value: string): string {
	if (typeof value !== "string" || value.includes("$"))
		throw new Error("Generated SQL literals must be strings without '$'");
	return `'${value.replaceAll("'", "''")}'`;
}

const PROFILES = [
	"check",
	"protected.update",
	"managed.update",
	"managed.updates",
	"managed.delete",
	"managed.move",
];

/** Every CHECK constraint each table must carry, by name. Their exact server rendering is compared. */
function grantChecks(): readonly (readonly [string, string])[] {
	return [
		[
			"delegation_grant_shape",
			"(depth = 0 AND parent_id IS NULL AND root_id = id AND max_onward_hops IS NOT NULL AND max_onward_hops IN (0, 1) AND issuer_type = root_subject_type AND issuer_id = root_subject_id) OR (depth = 1 AND parent_id IS NOT NULL AND parent_id = root_id AND root_id <> id AND max_onward_hops IS NULL)",
		],
		["delegation_grant_revision", "revision >= 1"],
		[
			"delegation_grant_validity",
			"not_before >= 0 AND not_before < expires_at AND created_at >= 0 AND (revoked_at IS NULL OR revoked_at >= 0)",
		],
		[
			"delegation_grant_parties",
			"(delegate_type <> root_subject_type OR delegate_id <> root_subject_id) AND (delegate_type <> issuer_type OR delegate_id <> issuer_id)",
		],
	];
}

function outcomeChecks(): readonly (readonly [string, string])[] {
	return [
		["delegated_outcome_attempt", "attempt = 0"],
		["delegated_outcome_mode", "mode = 'delegated'"],
		["delegated_outcome_profile", `profile IN (${PROFILES.map(literal).join(", ")})`],
		[
			"delegated_outcome_kind",
			"(kind = 'receipt' AND receipt IS NOT NULL AND witness IS NOT NULL AND effect_deadline IS NOT NULL) OR (kind = 'void' AND receipt IS NULL AND witness IS NULL AND effect_deadline IS NULL)",
		],
		["delegated_outcome_recorded", "recorded_at >= 0"],
	];
}

function auditChecks(): readonly (readonly [string, string])[] {
	return [
		[
			"delegation_audit_kind",
			"kind IN ('grant.issued', 'grant.narrowed', 'grant.revoked') AND revision >= 1 AND occurred_at >= 0",
		],
	];
}

export function columnsSql(
	columns: readonly (readonly [string, string, boolean])[],
	checks: readonly (readonly [string, string])[],
	tail: readonly string[],
): string {
	return [
		...columns.map(([name, type, notNull]) => `${name} ${type}${notNull ? " NOT NULL" : ""}`),
		...tail,
		...checks.map(([name, expression]) => `CONSTRAINT ${name} CHECK (${expression})`),
	].join(",\n  ");
}

/**
 * Exact catalog validation of one existing relation: column count without defaults/generated
 * columns, exactly the named CHECK constraints (each compared with a server-rendered NOT VALID
 * probe of the expected expression), and exactly the expected foreign keys.
 */
export function constraintValidationSql(
	schema: string,
	table: string,
	columnCount: number,
	checks: readonly (readonly [string, string])[],
	foreignKeys: readonly (readonly [columns: readonly string[], target: readonly string[]])[],
	/** Exactly this many non-primary unique indexes; each is validated by its own block. */
	uniqueIndexes = 0,
	readOnly = false,
): string {
	const qualified = quoteIdentifier([schema, table]);
	const relation = literal(qualified);
	const checkBlocks = checks
		.map(([name, expression]) =>
			readOnly
				? `
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = relation AND conname = ${literal(name)} AND contype = 'c' AND convalidated AND pg_catalog.pg_get_expr(conbin, conrelid) = ${literal(`(${expression})`)}) THEN
    RAISE EXCEPTION 'incompatible delegation write constraint on %', relation;
  END IF;`
				: `
  EXECUTE ${literal(`ALTER TABLE ${qualified} ADD CONSTRAINT rolebook_delegation_probe CHECK (${expression}) NOT VALID`)};
  SELECT pg_catalog.pg_get_expr(conbin, conrelid) INTO expected FROM pg_catalog.pg_constraint WHERE conrelid = relation AND conname = 'rolebook_delegation_probe';
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = relation AND conname = ${literal(name)} AND contype = 'c' AND convalidated AND pg_catalog.pg_get_expr(conbin, conrelid) = expected) THEN
    RAISE EXCEPTION 'rolebook delegation table % has a missing or incompatible check %', relation, ${literal(name)};
  END IF;
  EXECUTE ${literal(`ALTER TABLE ${qualified} DROP CONSTRAINT rolebook_delegation_probe`)};`,
		)
		.join("");
	const foreignKeyBlocks = foreignKeys
		.map(
			([columns, target]) => `
  SELECT pg_catalog.array_agg(a.attnum::smallint ORDER BY k.ordinality) INTO local_key FROM pg_catalog.unnest(ARRAY[${columns.map(literal).join(", ")}]::text[]) WITH ORDINALITY AS k(name, ordinality) JOIN pg_catalog.pg_attribute a ON a.attrelid = relation AND a.attname = k.name AND NOT a.attisdropped;
  SELECT pg_catalog.array_agg(a.attnum::smallint ORDER BY k.ordinality) INTO target_key FROM pg_catalog.unnest(ARRAY[${target.map(literal).join(", ")}]::text[]) WITH ORDINALITY AS k(name, ordinality) JOIN pg_catalog.pg_attribute a ON a.attrelid = relation AND a.attname = k.name AND NOT a.attisdropped;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = relation AND contype = 'f' AND confrelid = relation AND conkey = local_key AND confkey = target_key AND convalidated AND NOT condeferrable AND confdeltype = 'a' AND confupdtype = 'a' AND confmatchtype = 's') THEN
    RAISE EXCEPTION 'rolebook delegation table % has a missing or incompatible foreign key', relation;
  END IF;`,
		)
		.join("");
	return `DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${relation});
DECLARE expected text;
DECLARE local_key smallint[];
DECLARE target_key smallint[];
BEGIN
  IF relation IS NULL THEN RETURN; END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute WHERE attrelid = relation AND attnum > 0 AND NOT attisdropped) <> ${columnCount}
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = relation AND attnum > 0 AND NOT attisdropped AND (attgenerated <> '' OR attidentity <> '' OR atthasdef)) THEN
    RAISE EXCEPTION 'rolebook delegation table % has incompatible columns', relation;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint WHERE conrelid = relation AND contype = 'c') <> ${checks.length}
    OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint WHERE conrelid = relation AND contype = 'f') <> ${foreignKeys.length}
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = relation AND contype NOT IN ('c', 'f', 'p', 'n'))
    OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_index WHERE indrelid = relation AND indisunique AND NOT indisprimary) <> ${uniqueIndexes} THEN
    RAISE EXCEPTION 'rolebook delegation table % has unexpected constraints', relation;
  END IF;${checkBlocks}${foreignKeyBlocks}
END $$;`;
}

const WRITE_CHECKS = [
	["delegation_write_key", "idempotency_key <> ''::text"],
	["delegation_write_digest", "intent_digest ~ '^sha256:[0-9a-f]{64}\\Z'::text"],
] as const;

const RECEIPT_PREDICATE = "kind = 'receipt'";

/**
 * The mandated partial unique receipt key, exactly: the named unique btree index on
 * `(lookup_key)` alone (default opclass/collation, ascending, no expression, NULLS DISTINCT,
 * immediate, valid) whose predicate renders like a server-parsed `kind = 'receipt'`. It sits
 * alongside, never instead of, the `(lookup_key, attempt)` primary key both outcome kinds race on.
 * `indnullsnotdistinct` is read through JSON because PostgreSQL 13 and 14 have no such column.
 */
function receiptIndexValidationSql(schema: string, table: string, index: string): string {
	const qualified = quoteIdentifier([schema, table]);
	const relation = literal(qualified);
	return `DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${relation});
DECLARE receipt_index oid;
DECLARE probe oid;
DECLARE actual text;
DECLARE expected text;
BEGIN
  IF relation IS NULL THEN RETURN; END IF;
  SELECT i.indexrelid INTO receipt_index
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  JOIN pg_catalog.pg_am am ON am.oid = c.relam
  JOIN pg_catalog.pg_attribute a ON a.attrelid = relation AND a.attname = 'lookup_key' AND NOT a.attisdropped
  JOIN pg_catalog.pg_opclass opc ON opc.oid = (i.indclass::oid[])[0]
  WHERE i.indrelid = relation AND c.relname = ${literal(index)}
    AND c.relnamespace = (SELECT relnamespace FROM pg_catalog.pg_class WHERE oid = relation)
    AND i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
    AND NOT COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)
    AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND am.amname = 'btree'
    AND i.indexprs IS NULL AND i.indpred IS NOT NULL AND i.indnkeyatts = 1 AND i.indnatts = 1
    AND (i.indkey::smallint[])[0] = a.attnum AND (i.indoption::smallint[])[0] = 0
    AND (i.indcollation::oid[])[0] = a.attcollation AND opc.opcdefault AND opc.opcintype = a.atttypid;
  IF receipt_index IS NULL THEN
    RAISE EXCEPTION 'rolebook delegation table % is missing its required partial unique receipt index ${index}', relation;
  END IF;
  SELECT pg_catalog.pg_get_expr(indpred, indrelid) INTO actual FROM pg_catalog.pg_index WHERE indexrelid = receipt_index;
  -- Fast path: the known server rendering; otherwise parse the expected predicate on this server.
  IF actual IS DISTINCT FROM '(kind = ''receipt''::text)' THEN
    EXECUTE ${literal(`CREATE INDEX rolebook_delegation_probe_idx ON ${qualified} (lookup_key) WHERE ${RECEIPT_PREDICATE}`)};
    SELECT c.oid INTO probe FROM pg_catalog.pg_class c WHERE c.relname = 'rolebook_delegation_probe_idx' AND c.relnamespace = (SELECT relnamespace FROM pg_catalog.pg_class WHERE oid = relation);
    SELECT pg_catalog.pg_get_expr(indpred, indrelid) INTO expected FROM pg_catalog.pg_index WHERE indexrelid = probe;
    EXECUTE pg_catalog.format('DROP INDEX %s', probe::regclass);
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'rolebook delegation table % has an incompatible receipt index predicate', relation;
    END IF;
  END IF;
END $$;`;
}

const GRANT_COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["tenant_id", "text", true],
	["id", "text", true],
	["incarnation", "text", true],
	["root_id", "text", true],
	["parent_id", "text", false],
	["root_subject_type", "text", true],
	["root_subject_id", "text", true],
	["issuer_type", "text", true],
	["issuer_id", "text", true],
	["delegate_type", "text", true],
	["delegate_id", "text", true],
	["audience", "text", true],
	["bounds", "text", true],
	["not_before", "bigint", true],
	["expires_at", "bigint", true],
	["max_onward_hops", "smallint", false],
	["depth", "smallint", true],
	["revision", "bigint", true],
	["revoked_at", "bigint", false],
	["created_at", "bigint", true],
];

const OUTCOME_COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["lookup_key", "text", true],
	["attempt", "smallint", true],
	["tenant_id", "text", true],
	["actor_type", "text", true],
	["actor_id", "text", true],
	["subject_type", "text", true],
	["subject_id", "text", true],
	["mode", "text", true],
	["profile", "text", true],
	["intent_digest", "text", true],
	["kind", "text", true],
	["authority_epoch", "text", true],
	["receipt", "text", false],
	["witness", "text", false],
	["effect_deadline", "bigint", false],
	["recorded_at", "bigint", true],
];

const WRITE_COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["tenant_id", "text", true],
	["actor_type", "text", true],
	["actor_id", "text", true],
	["op", "text", true],
	["idempotency_key", "text", true],
	["intent_digest", "text", true],
	["grant_id", "text", true],
	["created_at", "bigint", true],
];

const EVENT_COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["tenant_id", "text", true],
	["decision_id", "text", true],
	["evaluated_at", "bigint", true],
	["surface", "text", true],
	["guarantee", "text", true],
	["actor_type", "text", true],
	["actor_id", "text", true],
	["credential_id", "text", false],
	["subject_type", "text", false],
	["subject_id", "text", false],
	["operation", "text", true],
	["resource_type", "text", false],
	["resource_id", "text", false],
	["outcome", "text", true],
	["code", "text", true],
	["payload", "text", true],
	["created_at", "bigint", true],
];
const AUDIT_COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["tenant_id", "text", true],
	["event_id", "text", true],
	["kind", "text", true],
	["grant_id", "text", true],
	["root_id", "text", true],
	["actor_type", "text", true],
	["actor_id", "text", true],
	["revision", "bigint", true],
	["occurred_at", "bigint", true],
];

export function admitTableShapes(schema: string, relations: readonly string[]) {
	return `DO $$
DECLARE relation_name text;
DECLARE relation_oid regclass;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${literal(schema)} AND oid <> pg_catalog.pg_my_temp_schema() AND nspname NOT LIKE 'pg\\_temp\\_%' AND nspname NOT LIKE 'pg\\_toast%') THEN
  RAISE EXCEPTION 'rolebook delegation schema % must be an existing ordinary permanent schema', ${literal(schema)};
 END IF;
 FOR relation_name IN SELECT pg_catalog.unnest(ARRAY[${relations.map((r) => literal(quoteIdentifier([schema, r]))).join(",")}]::text[]) LOOP
  relation_oid := pg_catalog.to_regclass(relation_name);
  IF relation_oid IS NULL THEN CONTINUE; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid=relation_oid AND relkind='r' AND relpersistence='p') THEN
   RAISE EXCEPTION 'rolebook delegation relation % must be an ordinary permanent table', relation_name;
  END IF;
  EXECUTE pg_catalog.format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', relation_oid);
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid=relation_oid AND relkind='r' AND relpersistence='p' AND NOT relispartition AND NOT relrowsecurity AND NOT relforcerowsecurity)
   OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits WHERE inhrelid=relation_oid OR inhparent=relation_oid)
   OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=relation_oid AND NOT tgisinternal)
   OR EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite WHERE ev_class=relation_oid) THEN
   RAISE EXCEPTION 'rolebook delegation relation % has unsupported inheritance, partition, RLS, trigger or rule state', relation_name;
  END IF;
 END LOOP;
END $$;`;
}
export function createPostgresDecisionEventMigrations(
	options: PostgresDelegationMigrationOptions,
): readonly [ResourceSharingMigration] {
	const { schema, tablePrefix } = options;
	assertIdentifierPart(schema);
	const t = postgresDelegationTables(tablePrefix);
	const admission = admitTableShapes(schema, [t.decisionEvent]);
	const shape = existingTableShapeSql(
		[schema, t.decisionEvent],
		EVENT_COLUMNS,
		["tenant_id", "decision_id"],
		[
			[t.decisionPageIndex, ["tenant_id", "evaluated_at", "decision_id"]],
			[t.decisionRetentionIndex, ["evaluated_at"]],
		],
		undefined,
		false,
	);
	const constraints = constraintValidationSql(
		schema,
		t.decisionEvent,
		EVENT_COLUMNS.length,
		[],
		[],
	);
	const event = quoteIdentifier([schema, t.decisionEvent]);
	const create = `CREATE TABLE IF NOT EXISTS ${event} (${columnsSql(EVENT_COLUMNS, [], ["PRIMARY KEY (tenant_id,decision_id)"])});
 CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.decisionPageIndex)} ON ${event} (tenant_id,evaluated_at,decision_id);
 CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.decisionRetentionIndex)} ON ${event} (evaluated_at);
`;
	return [
		{
			name: `decision-events:${schema}:${tablePrefix}:v1`,
			sql: [admission, shape, constraints, create, admission, shape, constraints].join("\n"),
		},
	];
}
/** These checks only read the catalog. A keyed writer holds an ACCESS SHARE lock through commit. */
export function grantWriteShapeChecks(schema: string, table: string): readonly string[] {
	const relation = literal(quoteIdentifier([schema, table]));
	return [
		existingTableShapeSql([schema, table], WRITE_COLUMNS, [
			"tenant_id",
			"actor_type",
			"actor_id",
			"op",
			"idempotency_key",
		]),
		constraintValidationSql(schema, table, WRITE_COLUMNS.length, WRITE_CHECKS, [], 0, true),
		`DO $$ DECLARE relation regclass := pg_catalog.to_regclass(${relation}); BEGIN
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
 WHERE a.attrelid=relation AND a.attnum>0 AND NOT a.attisdropped AND a.attcollation<>t.typcollation)
 THEN RAISE EXCEPTION 'incompatible delegation write key collation'; END IF;
 END $$;`,
	];
}
export function createPostgresDelegationMigrations(
	options: PostgresDelegationMigrationOptions,
): readonly ResourceSharingMigration[] {
	const tablePrefix = options.tablePrefix;
	const schema = options.schema;
	assertIdentifierPart(schema);
	const t = postgresDelegationTables(tablePrefix);
	const qualified = (name: string) => quoteIdentifier([schema, name]);
	const relations = [t.grant, t.outcome, t.audit];
	const admission = admitTableShapes(schema, [...relations, t.writeIdempotency]);
	// The installed set is all-or-nothing: the v1 step creates every relation and index in ONE
	// transaction, so a partial set is drift, never something to complete silently.
	const completeness = `DO $$
BEGIN
 IF (SELECT pg_catalog.count(*) FROM pg_catalog.unnest(ARRAY[${relations.map((r) => literal(qualified(r))).join(",")}]::text[]) AS r(name) WHERE pg_catalog.to_regclass(r.name) IS NOT NULL) NOT IN (0, ${relations.length}) OR (pg_catalog.to_regclass(${literal(qualified(t.writeIdempotency))}) IS NOT NULL AND pg_catalog.to_regclass(${literal(qualified(t.grant))}) IS NULL) THEN
  RAISE EXCEPTION 'rolebook delegation schema is partially installed';
 END IF;
END $$;`;
	// Every required index is mandatory on an existing installation (missing = refused), in both
	// the admission pass and the final pass.
	const shapes = [
		...grantWriteShapeChecks(schema, t.writeIdempotency),
		existingTableShapeSql(
			[schema, t.grant],
			GRANT_COLUMNS,
			["tenant_id", "id"],
			[
				[t.grantRootIndex, ["tenant_id", "root_id"]],
				[t.grantParentIndex, ["tenant_id", "parent_id"]],
				[t.grantLiveIndex, ["tenant_id", "id", "revision", "revoked_at", "expires_at"]],
			],
			undefined,
			false,
		),
		existingTableShapeSql([schema, t.outcome], OUTCOME_COLUMNS, ["lookup_key", "attempt"]),
		existingTableShapeSql([schema, t.audit], AUDIT_COLUMNS, ["tenant_id", "event_id"]),
	].join("\n");
	const constraints = [
		constraintValidationSql(schema, t.grant, GRANT_COLUMNS.length, grantChecks(), [
			[
				["tenant_id", "root_id"],
				["tenant_id", "id"],
			],
			[
				["tenant_id", "parent_id"],
				["tenant_id", "id"],
			],
		]),
		constraintValidationSql(schema, t.outcome, OUTCOME_COLUMNS.length, outcomeChecks(), [], 1),
		constraintValidationSql(schema, t.audit, AUDIT_COLUMNS.length, auditChecks(), []),
		receiptIndexValidationSql(schema, t.outcome, t.outcomeReceiptIndex),
	].join("\n");
	const grant = qualified(t.grant);
	const outcome = qualified(t.outcome);
	const audit = qualified(t.audit);
	const create = `CREATE TABLE IF NOT EXISTS ${qualified(t.writeIdempotency)} (
  ${columnsSql(WRITE_COLUMNS, WRITE_CHECKS, ["PRIMARY KEY (tenant_id, actor_type, actor_id, op, idempotency_key)"])}
);
CREATE TABLE IF NOT EXISTS ${grant} (
  ${columnsSql(GRANT_COLUMNS, grantChecks(), [
		"PRIMARY KEY (tenant_id, id)",
		`FOREIGN KEY (tenant_id, root_id) REFERENCES ${grant} (tenant_id, id)`,
		`FOREIGN KEY (tenant_id, parent_id) REFERENCES ${grant} (tenant_id, id)`,
	])}
);
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.grantRootIndex)} ON ${grant} (tenant_id, root_id);
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.grantParentIndex)} ON ${grant} (tenant_id, parent_id);
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.grantLiveIndex)} ON ${grant} (tenant_id, id, revision, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.grantRootPageIndex)} ON ${grant} (tenant_id, audience, root_subject_type, root_subject_id, id COLLATE pg_catalog."C");
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(t.grantIssuerPageIndex)} ON ${grant} (tenant_id, audience, issuer_type, issuer_id, id COLLATE pg_catalog."C");
CREATE TABLE IF NOT EXISTS ${outcome} (
  ${columnsSql(OUTCOME_COLUMNS, outcomeChecks(), ["PRIMARY KEY (lookup_key, attempt)"])}
);
CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdentifier(t.outcomeReceiptIndex)} ON ${outcome} (lookup_key) WHERE ${RECEIPT_PREDICATE};
CREATE TABLE IF NOT EXISTS ${audit} (
  ${columnsSql(AUDIT_COLUMNS, auditChecks(), ["PRIMARY KEY (tenant_id, event_id)"])}
);`;
	return Object.freeze([
		Object.freeze({
			name: `delegated-authority:${schema}:${tablePrefix}:v1`,
			sql: `${admission}\n${completeness}\n${shapes}\n${constraints}\n${create}\n${createPostgresDecisionEventMigrations(options)[0].sql}\n${admission}\n${completeness}\n${shapes}\n${constraints}`,
		}),
	]);
}
