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
const OWNER_PAGE = ["tenant_id", "audience", "owner_type", "owner_id", "request_id"];
const CHECKS: readonly (readonly [string, string])[] = [
	[
		"mandate_request_state",
		"state IN ('pending', 'issued', 'rejected', 'cancelled') AND (state = 'issued') = (grant_id IS NOT NULL) AND (state = 'pending') = (decided_at IS NULL)",
	],
	[
		"mandate_request_validity",
		"created_at >= 0 AND created_at < expires_at AND (decided_at IS NULL OR decided_at >= 0)",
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

/** The run's idempotency key is unique: exactly the named, valid, unconditional btree index. */
function runKeyValidationSql(relation: string, index: string): string {
	return `DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${literal(relation)});
BEGIN
  IF relation IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indrelid = relation AND c.relname = ${literal(index)} AND am.amname = 'btree'
      AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts = ${RUN_KEY.length} AND i.indnatts = ${RUN_KEY.length}
      ${RUN_KEY.map(
				(column, position) =>
					`AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = relation AND a.attname = ${literal(column)}
        AND NOT a.attisdropped AND (i.indkey::smallint[])[${position}] = a.attnum AND (i.indcollation::oid[])[${position}] = a.attcollation)`,
			).join("\n      ")}
  ) THEN
    RAISE EXCEPTION 'rolebook mandate request table % has a missing or incompatible index %', relation, ${literal(index)};
  END IF;
END $$;`;
}

/**
 * The step that creates the request table, for `applyPostgresMigrations()`. It only adds a table and
 * two indexes. Running it again checks the installed table and refuses one that differs.
 */
export function createPostgresMandateRequestMigrations(
	options: PostgresMandateRequestOptions,
): readonly ResourceSharingMigration[] {
	const { schema, tablePrefix, table, runKey, ownerPage, qualified } = tableOf(options);
	const validate = [
		admitTableShapes(schema, [table]),
		existingTableShapeSql(
			[schema, table],
			COLUMNS,
			PRIMARY_KEY,
			[[ownerPage, OWNER_PAGE]],
			undefined,
			false,
		),
		constraintValidationSql(schema, table, COLUMNS.length, CHECKS, [], 1),
		runKeyValidationSql(qualified, runKey),
	];
	const create = `CREATE TABLE IF NOT EXISTS ${qualified} (
  ${columnsSql(COLUMNS, CHECKS, [`PRIMARY KEY (${PRIMARY_KEY.join(", ")})`])}
);
CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdentifier(runKey)} ON ${qualified} (${RUN_KEY.join(", ")});
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(ownerPage)} ON ${qualified} (${OWNER_PAGE.join(", ")});`;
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
	const { schema, table, qualified } = tableOf(options);
	const admissions = new WeakMap<SerializablePostgresTransaction, Promise<void>>();
	return Object.freeze({
		async session(tx: SerializablePostgresTransaction): Promise<MandateRequestSession> {
			assertSerializableTransactionRegistered(tx);
			let admitted = admissions.get(tx);
			if (!admitted) {
				admitted = admitRelationNames(tx, schema, [table]);
				admissions.set(tx, admitted);
			}
			await admitted;
			const one = async (where: string, values: readonly string[]) => {
				const { rows } = await tx.query(
					`SELECT ${SELECT} FROM ${qualified} WHERE ${where}`,
					values,
				);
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
