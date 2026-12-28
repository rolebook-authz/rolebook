/**
 * `@rolebook/sharing-sqlite/mandate-requests`: the SQLite `MandateRequestStore`.
 *
 * Plain persistence: every decision is made by `createMandateRequests()` of
 * `@rolebook/sharing/mandate-requests`, inside the `BEGIN IMMEDIATE` transaction of the agent-run
 * authority. That transaction holds the database write lock before it reads a request, so deciders
 * run one after the other. The table is opt-in and additive.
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
import { assertWritableConnection } from "./connection.js";
import { inspectSchema } from "./delegation-migrations.js";
import { integer } from "./delegation-store.js";
import { quoteIdentifier, type ResourceSharingMigration } from "./schema.js";
import {
	assertImmediateTransactionRegistered,
	type ImmediateSqliteTransaction,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
} from "./sql.js";

export interface SqliteMandateRequestOptions {
	/** `rolebook` when omitted, so the table is `rolebook_mandate_request_v1`. */
	readonly tablePrefix?: string;
}

const PREFIX = /^[a-z_][a-z0-9_]*$/;
const COLUMNS = [
	"tenant_id",
	"request_id",
	"audience",
	"restore_epoch",
	"resource_type",
	"origin_run_id",
	"owner_type",
	"owner_id",
	"agent_type",
	"agent_id",
	"idempotency_key",
	"proposal",
	"proposal_digest",
	"anchor_incarnation",
	"state",
	"grant_id",
	"created_at",
	"expires_at",
	"decided_at",
] as const;
const SELECT = COLUMNS.join(", ");

function tableOf(options: SqliteMandateRequestOptions) {
	const { tablePrefix = "rolebook" } = options;
	// Lowercase only: SQLite compares names without case.
	if (typeof tablePrefix !== "string" || !PREFIX.test(tablePrefix))
		throw new TypeError(
			"Mandate request table prefix must use only lowercase letters, digits, and '_'",
		);
	const names = {
		table: `${tablePrefix}_mandate_request_v1`,
		runKey: `${tablePrefix}_mandate_request_run_key`,
		ownerPage: `${tablePrefix}_mandate_request_owner_idx`,
	};
	for (const name of Object.values(names)) quoteIdentifier(name);
	return names;
}

/**
 * The statements that create the request table and its two indexes, in order. They only add objects.
 * `applySqliteMandateRequestMigrations()` runs them once and checks an installed table instead.
 */
export function createSqliteMandateRequestMigrations(
	options: SqliteMandateRequestOptions = {},
): readonly ResourceSharingMigration[] {
	const { table, runKey, ownerPage } = tableOf(options);
	const name = quoteIdentifier(table);
	const steps: readonly (readonly [string, string])[] = [
		[
			table,
			`CREATE TABLE ${name} (
  tenant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  restore_epoch TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  origin_run_id TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  proposal TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  anchor_incarnation TEXT,
  state TEXT NOT NULL,
  grant_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  PRIMARY KEY (tenant_id, request_id),
  CONSTRAINT mandate_request_state CHECK (state IN ('pending', 'issued', 'rejected', 'cancelled') AND (state = 'issued') = (grant_id IS NOT NULL) AND (state = 'pending') = (decided_at IS NULL)),
  CONSTRAINT mandate_request_validity CHECK (created_at >= 0 AND created_at < expires_at AND (decided_at IS NULL OR decided_at >= 0))
) STRICT`,
		],
		[
			runKey,
			`CREATE UNIQUE INDEX ${quoteIdentifier(runKey)} ON ${name} (tenant_id, audience, origin_run_id, idempotency_key)`,
		],
		[
			ownerPage,
			`CREATE INDEX ${quoteIdentifier(ownerPage)} ON ${name} (tenant_id, audience, owner_type, owner_id, request_id)`,
		],
	];
	return Object.freeze(
		steps.map(([object, sql]) => Object.freeze({ name: `mandate-requests:${object}`, sql })),
	);
}

/** Creates the request table, or checks an installed one, in one `BEGIN IMMEDIATE` transaction. */
export async function applySqliteMandateRequestMigrations(
	executor: ParameterizedSqliteExecutor,
	options: SqliteMandateRequestOptions = {},
): Promise<void> {
	const { table } = tableOf(options);
	const steps = createSqliteMandateRequestMigrations(options);
	await executor.transaction({ behavior: "immediate" }, async (tx) => {
		await assertWritableConnection(tx);
		if ((await inspectSchema(tx, steps, [table], [])) === "admitted") return;
		for (const step of steps) await tx.query(step.sql);
		await inspectSchema(tx, steps, [table], []);
	});
}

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

/** The SQLite store. Create the table with `applySqliteMandateRequestMigrations()` first. */
export function createSqliteMandateRequestStore(
	options: SqliteMandateRequestOptions = {},
): MandateRequestStore<ImmediateSqliteTransaction> {
	const { table } = tableOf(options);
	const steps = createSqliteMandateRequestMigrations(options);
	// Always `main.`-qualified: a TEMP object can never be addressed by these statements.
	const qualified = quoteIdentifier(["main", table]);
	const admissions = new WeakMap<ImmediateSqliteTransaction, Promise<void>>();
	const admit = async (tx: ImmediateSqliteTransaction) => {
		await assertWritableConnection(tx);
		let state: string;
		try {
			state = await inspectSchema(tx, steps, [table], []);
		} catch {
			throw new ConsistencyUnavailableError("dependency_unavailable");
		}
		if (state !== "admitted") throw new ConsistencyUnavailableError("dependency_unavailable");
	};
	return Object.freeze({
		async session(tx: ImmediateSqliteTransaction): Promise<MandateRequestSession> {
			assertImmediateTransactionRegistered(tx);
			let admitted = admissions.get(tx);
			if (!admitted) {
				admitted = admit(tx);
				admissions.set(tx, admitted);
			}
			await admitted;
			const one = async (where: string, values: readonly SqlValue[]) => {
				const { rows } = await tx.query(
					`SELECT ${SELECT} FROM ${qualified} WHERE ${where}`,
					values,
				);
				return rows[0] && requestRow(rows[0]);
			};
			const read = (tenantId: string, requestId: string) =>
				one("tenant_id = ? AND request_id = ?", [tenantId, requestId]);
			const ofRun = "tenant_id = ? AND audience = ? AND origin_run_id = ?";
			const run = (scope: MandateRequestRunScope) => [
				scope.tenantId,
				scope.audience,
				scope.originRunId,
			];
			return Object.freeze<MandateRequestSession>({
				read,
				// The IMMEDIATE transaction already excludes every other writer.
				lock: read,
				findByKey: (scope, idempotencyKey) =>
					one(`${ofRun} AND idempotency_key = ?`, [...run(scope), idempotencyKey]),
				async countPending(scope, now) {
					const { rows } = await tx.query(
						`SELECT count(*) AS pending FROM ${qualified} WHERE ${ofRun} AND state = 'pending' AND expires_at > ?`,
						[...run(scope), now],
					);
					const pending = integer(rows[0]?.pending ?? null);
					if (pending === null || !Number.isSafeInteger(pending))
						throw new ConsistencyUnavailableError("dependency_unavailable");
					return pending;
				},
				async insert(row) {
					const { rows } = await tx.query(
						`INSERT INTO ${qualified} (${SELECT}) VALUES (${COLUMNS.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING RETURNING request_id`,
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
						`UPDATE ${qualified} SET state = ?, grant_id = ?, decided_at = ? WHERE tenant_id = ? AND request_id = ? AND state = 'pending' RETURNING request_id`,
						[state, grantId, decidedAt, tenantId, requestId],
					);
					return rows.length === 1;
				},
				async listPending(query) {
					const { rows } = await tx.query(
						`SELECT ${SELECT} FROM ${qualified}
 WHERE tenant_id = ? AND audience = ? AND owner_type = ? AND owner_id = ? AND restore_epoch = ?
 AND resource_type = ? AND state = 'pending' AND expires_at > ? AND request_id > ?
 ORDER BY request_id ASC LIMIT ?`,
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
