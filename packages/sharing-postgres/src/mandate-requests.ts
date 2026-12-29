/**
 * `@rolebook/sharing-postgres/mandate-requests`: the PostgreSQL `MandateRequestStore`.
 *
 * Plain persistence: every decision is made by `createMandateRequests()` of
 * `@rolebook/sharing/mandate-requests`, inside the SERIALIZABLE transaction of the agent-run
 * authority. A request is locked `FOR UPDATE` before it is settled, so a second decider waits, fails
 * serialization and retries against the settled row. The table is opt-in and additive.
 *
 * This entry is separate from the package root because its declarations import types that
 * `@rolebook/sharing` before 2.3 does not have.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type {
	MandateRequestRow,
	MandateRequestRunScope,
	MandateRequestSession,
	MandateRequestStore,
} from "@rolebook/sharing/mandate-requests";
import {
	admitTableShapes,
	columnsSql,
	constraintValidationSql,
	literal,
} from "./delegation-migrations.js";
import { admitRelationNames, integer } from "./delegation-store.js";
import {
	assertIdentifierPart,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
} from "./schema.js";
import {
	assertSerializableTransactionRegistered,
	type SerializablePostgresTransaction,
	type SqlRow,
} from "./sql.js";

export interface PostgresMandateRequestOptions {
	/** The schema holding the table, in the database of the agent-run authority. */
	readonly schema: string;
	/** `rolebook` when omitted, so the table is `rolebook_mandate_request_v1`. */
	readonly tablePrefix?: string;
}

const COLUMNS: readonly (readonly [string, string, boolean])[] = [
	["tenant_id", "text", true],
	["request_id", "text", true],
	["audience", "text", true],
	["restore_epoch", "text", true],
	["resource_type", "text", true],
	["origin_run_id", "text", true],
	["owner_type", "text", true],
	["owner_id", "text", true],
	["agent_type", "text", true],
	["agent_id", "text", true],
	["idempotency_key", "text", true],
	["proposal", "text", true],
	["proposal_digest", "text", true],
	["anchor_incarnation", "text", false],
	["state", "text", true],
	["grant_id", "text", false],
	["created_at", "bigint", true],
	["expires_at", "bigint", true],
	["decided_at", "bigint", false],
];
const PRIMARY_KEY = ["tenant_id", "request_id"];
const RUN_KEY = ["tenant_id", "audience", "origin_run_id", "idempotency_key"];
/** Ends with the request ID, which pages in byte order whatever the database's collation is. */
const OWNER_PAGE = ["tenant_id", "audience", "owner_type", "owner_id", "request_id"];
/** Written as PostgreSQL renders them, so an installed constraint is compared without a probe. */
const CHECKS: readonly (readonly [string, string])[] = [
	[
		"mandate_request_state",
		"(state = ANY (ARRAY['pending'::text, 'issued'::text, 'rejected'::text, 'cancelled'::text])) AND ((state = 'issued'::text) = (grant_id IS NOT NULL)) AND ((state = 'pending'::text) = (decided_at IS NULL))",
	],
	[
		"mandate_request_validity",
		"(created_at >= 0) AND (created_at < expires_at) AND ((decided_at IS NULL) OR (decided_at >= 0))",
	],
];

function tableOf(options: PostgresMandateRequestOptions) {
	const { schema, tablePrefix = "rolebook" } = options;
	assertIdentifierPart(schema);
	assertIdentifierPart(tablePrefix);
	const names = {
		table: `${tablePrefix}_mandate_request_v1`,
		runKey: `${tablePrefix}_mandate_request_run_key`,
		ownerPage: `${tablePrefix}_mandate_request_owner_idx`,
	};
	for (const name of Object.values(names)) assertIdentifierPart(name);
	return { ...names, schema, tablePrefix, qualified: quoteIdentifier([schema, names.table]) };
}

/**
 * Exactly the named index: a valid, unconditional btree on these columns in ascending order, with the
 * default operator classes and the columns' own collation, except for a column listed with "C". The
 * name is also resolved in the current catalog, so an index replaced after this transaction's
 * snapshot is refused. `indnullsnotdistinct` is read through JSON because PostgreSQL 13 and 14 have
 * no such column.
 */
function indexValidationSql(
	schema: string,
	table: string,
	index: string,
	columns: readonly (readonly [name: string, collation?: "C"])[],
	unique: boolean,
): string {
	return `DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${literal(quoteIdentifier([schema, table]))});
BEGIN
  IF relation IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indrelid = relation AND c.relname = ${literal(index)} AND am.amname = 'btree'
      AND c.relnamespace = (SELECT relnamespace FROM pg_catalog.pg_class WHERE oid = relation)
      AND i.indexrelid = pg_catalog.to_regclass(${literal(quoteIdentifier([schema, index]))})
      AND ${unique ? "" : "NOT "}i.indisunique AND NOT i.indisprimary AND NOT i.indisexclusion
      AND NOT COALESCE((pg_catalog.to_jsonb(i)->>'indnullsnotdistinct')::boolean, false)
      AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts = ${columns.length} AND i.indnatts = ${columns.length}
      AND pg_catalog.array_lower(i.indkey::smallint[], 1) = 0
      AND pg_catalog.array_upper(i.indkey::smallint[], 1) = ${columns.length - 1}
      ${columns
				.map(
					([column, collation], position) =>
						`AND (i.indoption::smallint[])[${position}] = 0
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_opclass opc ON opc.oid = (i.indclass::oid[])[${position}]
        WHERE a.attrelid = relation AND a.attname = ${literal(column)} AND NOT a.attisdropped
          AND (i.indkey::smallint[])[${position}] = a.attnum AND opc.opcdefault AND opc.opcintype = a.atttypid
          AND (i.indcollation::oid[])[${position}] = ${collation ? `'pg_catalog."C"'::pg_catalog.regcollation` : "a.attcollation"})`,
				)
				.join("\n      ")}
  ) THEN
    RAISE EXCEPTION 'rolebook mandate request table % has a missing or incompatible index %', relation, ${literal(index)};
  END IF;
END $$;`;
}

/** What the migration and every transaction of the store require of the table. Reads catalogs only. */
function shapeChecks({ schema, table, runKey, ownerPage, qualified }: ReturnType<typeof tableOf>) {
	return [
		existingTableShapeSql([schema, table], COLUMNS, PRIMARY_KEY),
		constraintValidationSql(schema, table, COLUMNS.length, CHECKS, [], 1, true),
		`DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${literal(qualified)});
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = relation AND a.attnum > 0 AND NOT a.attisdropped AND a.attcollation <> t.typcollation
  ) THEN
    RAISE EXCEPTION 'rolebook mandate request table % has an incompatible column collation', relation;
  END IF;
END $$;`,
		indexValidationSql(
			schema,
			table,
			runKey,
			RUN_KEY.map((name) => [name] as const),
			true,
		),
		indexValidationSql(
			schema,
			table,
			ownerPage,
			OWNER_PAGE.map((name) => (name === "request_id" ? [name, "C"] : [name])),
			false,
		),
	];
}

/**
 * The step that creates the request table, for `applyPostgresMigrations()`. It only adds a table and
 * two indexes. Running it again checks the installed table and refuses one that differs.
 */
export function createPostgresMandateRequestMigrations(
	options: PostgresMandateRequestOptions,
): readonly ResourceSharingMigration[] {
	const names = tableOf(options);
	const { schema, tablePrefix, table, runKey, ownerPage, qualified } = names;
	const validate = [admitTableShapes(schema, [table]), ...shapeChecks(names)];
	const create = `CREATE TABLE IF NOT EXISTS ${qualified} (
  ${columnsSql(COLUMNS, CHECKS, [`PRIMARY KEY (${PRIMARY_KEY.join(", ")})`])}
);
CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdentifier(runKey)} ON ${qualified} (${RUN_KEY.join(", ")});
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(ownerPage)} ON ${qualified} (${OWNER_PAGE.join(", ")} COLLATE pg_catalog."C");`;
	return Object.freeze([
		Object.freeze({
			name: `mandate-requests:${schema}:${tablePrefix}:v1`,
			sql: [...validate, create, ...validate].join("\n"),
		}),
	]);
}

const SELECT = COLUMNS.map(([name]) => name).join(", ");

/** The stored values as they are: `createMandateRequests()` refuses a malformed row. */
function requestRow(row: SqlRow): MandateRequestRow {
	return {
		tenantId: row.tenant_id as string,
		requestId: row.request_id as string,
		audience: row.audience as string,
		restoreEpoch: row.restore_epoch as string,
		resourceType: row.resource_type as string,
		originRunId: row.origin_run_id as string,
		ownerType: row.owner_type as string,
		ownerId: row.owner_id as string,
		agentType: row.agent_type as string,
		agentId: row.agent_id as string,
		idempotencyKey: row.idempotency_key as string,
		proposal: row.proposal as string,
		proposalDigest: row.proposal_digest as string,
		anchorIncarnation: row.anchor_incarnation as string | null,
		state: row.state as MandateRequestRow["state"],
		grantId: row.grant_id as string | null,
		createdAt: integer(row.created_at) as number,
		expiresAt: integer(row.expires_at) as number,
		decidedAt: integer(row.decided_at),
	};
}

/** The PostgreSQL store. Create the table with `createPostgresMandateRequestMigrations()` first. */
export function createPostgresMandateRequestStore(
	options: PostgresMandateRequestOptions,
): MandateRequestStore<SerializablePostgresTransaction> {
	const names = tableOf(options);
	const { schema, table, qualified } = names;
	const checks = shapeChecks(names);
	/**
	 * Once per transaction, in its SERIALIZABLE snapshot, as `grantWriteShapeChecks` does. This finds
	 * drift left by an earlier transaction, and an index replaced since the snapshot, because its name
	 * is resolved in the current catalog. ACCESS SHARE holds off later DDL that needs ACCESS EXCLUSIVE
	 * until the transaction ends. Two kinds of change are not in the snapshot, and the next transaction
	 * finds them: DDL in place that commits between the snapshot and the lock, and DDL under SHARE ROW
	 * EXCLUSIVE, such as CREATE TRIGGER or ALTER TABLE ... ENABLE/DISABLE TRIGGER, that commits while
	 * the transaction is open.
	 */
	const admit = async (tx: SerializablePostgresTransaction) => {
		await admitRelationNames(tx, schema, [table]);
		await tx.query(`LOCK TABLE ${qualified} IN ACCESS SHARE MODE`);
		for (const check of checks) await tx.query(check);
	};
	const admissions = new WeakMap<SerializablePostgresTransaction, Promise<void>>();
	return Object.freeze({
		async session(tx: SerializablePostgresTransaction): Promise<MandateRequestSession> {
			assertSerializableTransactionRegistered(tx);
			let admitted = admissions.get(tx);
			if (!admitted) {
				admitted = admit(tx);
				admissions.set(tx, admitted);
			}
			await admitted;
			const one = async (where: string, values: readonly string[]) => {
				const { rows } = await tx.query(
					`SELECT ${SELECT} FROM ${qualified} WHERE ${where}`,
					values,
				);
				// Both lookups are by a unique key. A second row means that the key no longer holds.
				if (rows.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
				return rows[0] && requestRow(rows[0]);
			};
			const byId = "tenant_id = $1 AND request_id = $2";
			const ofRun = "tenant_id = $1 AND audience = $2 AND origin_run_id = $3";
			const run = (scope: MandateRequestRunScope) => [
				scope.tenantId,
				scope.audience,
				scope.originRunId,
			];
			return Object.freeze<MandateRequestSession>({
				read: (tenantId, requestId) => one(byId, [tenantId, requestId]),
				lock: (tenantId, requestId) => one(`${byId} FOR UPDATE`, [tenantId, requestId]),
				findByKey: (scope, idempotencyKey) =>
					one(`${ofRun} AND idempotency_key = $4`, [...run(scope), idempotencyKey]),
				async countPending(scope, now) {
					const { rows } = await tx.query(
						`SELECT pg_catalog.count(*)::bigint AS pending FROM ${qualified} WHERE ${ofRun} AND state = 'pending' AND expires_at > $4`,
						[...run(scope), now],
					);
					const pending = integer(rows[0]?.pending ?? null);
					if (pending === null || !Number.isSafeInteger(pending))
						throw new ConsistencyUnavailableError("dependency_unavailable");
					return pending;
				},
				async insert(row) {
					const { rows } = await tx.query(
						`INSERT INTO ${qualified} (${SELECT}) VALUES (${COLUMNS.map((_, index) => `$${index + 1}`).join(", ")}) ON CONFLICT DO NOTHING RETURNING request_id`,
						[
							row.tenantId,
							row.requestId,
							row.audience,
							row.restoreEpoch,
							row.resourceType,
							row.originRunId,
							row.ownerType,
							row.ownerId,
							row.agentType,
							row.agentId,
							row.idempotencyKey,
							row.proposal,
							row.proposalDigest,
							row.anchorIncarnation,
							row.state,
							row.grantId,
							row.createdAt,
							row.expiresAt,
							row.decidedAt,
						],
					);
					return rows.length === 1;
				},
				async settle({ tenantId, requestId, state, grantId, decidedAt }) {
					const { rows } = await tx.query(
						`UPDATE ${qualified} SET state = $3, grant_id = $4, decided_at = $5 WHERE ${byId} AND state = 'pending' RETURNING request_id`,
						[tenantId, requestId, state, grantId, decidedAt],
					);
					return rows.length === 1;
				},
				async listPending(query) {
					const { rows } = await tx.query(
						`SELECT ${SELECT} FROM ${qualified}
 WHERE tenant_id = $1 AND audience = $2 AND owner_type = $3 AND owner_id = $4 AND restore_epoch = $5
 AND resource_type = $6 AND state = 'pending' AND expires_at > $7 AND request_id COLLATE pg_catalog."C" > $8
 ORDER BY request_id COLLATE pg_catalog."C" ASC LIMIT $9`,
						[
							query.tenantId,
							query.audience,
							query.owner.type,
							query.owner.id,
							query.restoreEpoch,
							query.resourceType,
							query.now,
							query.after,
							query.take,
						],
					);
					return rows.map(requestRow);
				},
			});
		},
	});
}
