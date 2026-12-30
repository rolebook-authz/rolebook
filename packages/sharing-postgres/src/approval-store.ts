/**
 * Durable PostgreSQL `ApprovalStore` for `@rolebook/guardrails` approvals.
 *
 * Every method runs in one SERIALIZABLE transaction. `open` and `openMany` take a transaction-scoped advisory
 * lock on each request key, and `update` holds the row lock (`SELECT ... FOR UPDATE`), before the
 * store reads its clock: `clock_timestamp()`, never `transaction_timestamp()`, which predates any
 * lock wait. A change that waited on the lock past a deadline is therefore judged at the instant
 * it actually acts. Rows are never consumed: an approved grant stays readable until its
 * `grantExpiresAt`, so the subject may repeat the operation until then.
 */
import type { ApprovalRequest, ApprovalStatus, ApprovalStore } from "@rolebook/guardrails";
import { quoteIdentifier } from "./schema.js";
import {
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlValue,
	withSerializableRetry,
} from "./sql.js";

// A caller may throw a value carrying the database's retry code. Keep it opaque
// until rollback has completed and the adapter's retry loop has unwound.
class ApprovalCallbackFailure {
	constructor(readonly error: unknown) {}
}

function invoke<T>(callback: () => T): T {
	try {
		return callback();
	} catch (error) {
		throw new ApprovalCallbackFailure(error);
	}
}

const SAFE_NAME = /^[a-z_][a-z0-9_]{0,40}$/;
const MAX_MS = Number.MAX_SAFE_INTEGER;
const STATUSES: readonly ApprovalStatus[] = [
	"pending",
	"approved",
	"rejected",
	"cancelled",
	"expired",
];
const MAX_LIST = 1_000;

export interface PostgresApprovalStoreOptions {
	readonly executor: ParameterizedSqlExecutor;
	/** The schema holding the table. */
	readonly schema: string;
	/** Table name prefix; `rolebook` when omitted, so the table is `rolebook_approval_request`. */
	readonly tablePrefix?: string;
}

function tableOf(options: { readonly schema: string; readonly tablePrefix?: string }) {
	const prefix = options.tablePrefix ?? "rolebook";
	if (!SAFE_NAME.test(prefix)) throw new TypeError("Invalid approval store table prefix");
	if (typeof options.schema !== "string" || options.schema.length === 0)
		throw new TypeError("Approval store schema is required");
	return {
		name: `${prefix}_approval_request`,
		qualified: quoteIdentifier([options.schema, `${prefix}_approval_request`]),
	};
}

/**
 * The DDL of the approval table, one idempotent statement per entry, in order. Apply it as a
 * migration before `createPostgresApprovalStore` is used.
 */
export function createPostgresApprovalStoreMigrations(options: {
	readonly schema: string;
	readonly tablePrefix?: string;
}): readonly { readonly name: string; readonly sql: string }[] {
	const table = tableOf(options);
	const index = (suffix: string) => quoteIdentifier([`${table.name}_${suffix}`]);
	return Object.freeze([
		Object.freeze({
			name: `approval-store:${table.name}`,
			sql: `CREATE TABLE IF NOT EXISTS ${table.qualified} (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 512),
  tenant text NOT NULL CHECK (char_length(tenant) BETWEEN 1 AND 512),
  request_key text NOT NULL CHECK (char_length(request_key) BETWEEN 1 AND 512),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'expired')),
  policy_id text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  expires_at_ms bigint,
  grant_expires_at_ms bigint,
  document text NOT NULL CHECK (document IS JSON OBJECT)
)`,
		}),
		Object.freeze({
			name: `approval-store:${table.name}:tenant`,
			sql: `CREATE INDEX IF NOT EXISTS ${index("tenant_idx")} ON ${table.qualified} (tenant, seq DESC)`,
		}),
		Object.freeze({
			name: `approval-store:${table.name}:key`,
			sql: `CREATE INDEX IF NOT EXISTS ${index("key_idx")} ON ${table.qualified} (request_key) WHERE status = 'pending'`,
		}),
	]);
}

/** Apply `createPostgresApprovalStoreMigrations` in one SERIALIZABLE transaction. */
export async function applyPostgresApprovalStoreMigrations(
	executor: ParameterizedSqlExecutor,
	options: { readonly schema: string; readonly tablePrefix?: string },
): Promise<void> {
	const migrations = createPostgresApprovalStoreMigrations(options);
	await withSerializableRetry(executor, async (tx) => {
		for (const migration of migrations) await tx.query(migration.sql);
	});
}

/** A valid instant in epoch milliseconds, or null for text that does not parse. */
function instant(value: string | undefined): number | null {
	if (value === undefined) return null;
	const time = Date.parse(value);
	return Number.isFinite(time) ? time : null;
}

function freezeRow(row: ApprovalRequest): ApprovalRequest {
	const ref = (value: { readonly type: string; readonly id: string }) =>
		Object.freeze({ type: value.type, id: value.id });
	return Object.freeze({
		...row,
		subject: ref(row.subject),
		resource: ref(row.resource),
		ancestors: Object.freeze(row.ancestors.map(ref)),
		approvers: Object.freeze(row.approvers.map(ref)),
		...(row.resolution
			? { resolution: Object.freeze({ ...row.resolution, by: ref(row.resolution.by) }) }
			: {}),
	});
}

/** Parse one stored document. A row that is not a well-formed request fails closed. */
function decodeApprovalDocument(text: unknown): ApprovalRequest {
	if (typeof text !== "string") throw new TypeError("approval store: unreadable row");
	const value = JSON.parse(text) as ApprovalRequest;
	if (
		value === null ||
		typeof value !== "object" ||
		typeof value.id !== "string" ||
		typeof value.tenant !== "string" ||
		typeof value.key !== "string" ||
		!STATUSES.includes(value.status) ||
		typeof value.subject?.type !== "string" ||
		typeof value.subject?.id !== "string" ||
		typeof value.resource?.type !== "string" ||
		typeof value.resource?.id !== "string" ||
		typeof value.policyId !== "string" ||
		!Array.isArray(value.ancestors) ||
		!Array.isArray(value.approvers) ||
		typeof value.createdAt !== "string" ||
		typeof value.expiresAt !== "string"
	)
		throw new TypeError("approval store: unreadable row");
	return freezeRow(value);
}

/** The indexed columns read back beside a document. */
type StoredApprovalRow = {
	readonly id: unknown;
	readonly tenant: unknown;
	readonly request_key: unknown;
	readonly document: unknown;
};

/** The stored columns every read selects with the document. */
const STORED_COLUMNS = "id, tenant, request_key, document";

/**
 * Decode one stored row and require its indexed columns to name exactly the request its document
 * holds. A row whose JSON drifted from its columns (another tenant, id or request key) would be
 * found by one and answered as the other: it fails closed.
 */
function decodeStoredRow(row: StoredApprovalRow | undefined): ApprovalRequest {
	const value = decodeApprovalDocument(row?.document);
	if (value.id !== row?.id || value.tenant !== row.tenant || value.key !== row.request_key)
		throw new TypeError("approval store: row does not match its document");
	return value;
}

/** The indexed columns and the document of one request, as stored. */
function encodeApprovalRow(row: ApprovalRequest) {
	const document = JSON.stringify(row);
	decodeApprovalDocument(document);
	return {
		id: row.id,
		tenant: row.tenant,
		key: row.key,
		status: row.status,
		policyId: row.policyId,
		subjectType: row.subject.type,
		subjectId: row.subject.id,
		expiresAt: instant(row.expiresAt),
		grantExpiresAt: instant(row.resolution?.grantExpiresAt),
		document,
	};
}

const CLOCK_SQL =
	"SELECT floor(extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint::text AS now_ms";

async function clock(tx: ParameterizedSqlExecutor): Promise<Date> {
	const rows = (await tx.query<{ now_ms: unknown }>(CLOCK_SQL)).rows;
	const value = Number(rows[0]?.now_ms);
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error("approval store: clock unavailable");
	return new Date(value);
}

/**
 * Create a PostgreSQL `ApprovalStore`. The table comes from
 * `createPostgresApprovalStoreMigrations` with the same `schema` and `tablePrefix`.
 */
export function createPostgresApprovalStore(options: PostgresApprovalStoreOptions): ApprovalStore {
	const executor = options.executor;
	const table = tableOf(options).qualified;
	const run = async <T>(work: (tx: SerializablePostgresTransaction) => Promise<T>) => {
		try {
			return await withSerializableRetry(executor, work);
		} catch (error) {
			if (error instanceof ApprovalCallbackFailure) throw error.error;
			throw error;
		}
	};
	const columns =
		"id, tenant, request_key, status, policy_id, subject_type, subject_id, expires_at_ms, grant_expires_at_ms, document";
	const values = (row: ApprovalRequest): SqlValue[] => {
		const encoded = encodeApprovalRow(row);
		return [
			encoded.id,
			encoded.tenant,
			encoded.key,
			encoded.status,
			encoded.policyId,
			encoded.subjectType,
			encoded.subjectId,
			encoded.expiresAt,
			encoded.grantExpiresAt,
			encoded.document,
		];
	};
	const openMany: NonNullable<ApprovalStore["openMany"]> = async (requests) => {
		const batch = requests.map(({ key, create, isLive }) => ({ key, create, isLive }));
		const keys = new Set(batch.map(({ key }) => key));
		if (keys.size !== batch.length) throw new TypeError("approval store: duplicate request key");
		return run(async (tx) => {
			// Lock keys in a common order even when two decisions list policies in opposite
			// orders. Sample the clock after waiting for both the key locks and pending rows.
			const pending = new Map<string, ApprovalRequest[]>();
			for (const key of [...keys].sort()) {
				await tx.query(
					"SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 7271))",
					[JSON.stringify([table, key])],
				);
				const open = (
					await tx.query<StoredApprovalRow>(
						`SELECT ${STORED_COLUMNS} FROM ${table} WHERE request_key = $1 AND status = 'pending' ORDER BY seq ASC FOR UPDATE`,
						[key],
					)
				).rows.map(decodeStoredRow);
				pending.set(key, open);
			}
			const now = await clock(tx);
			const result: ApprovalRequest[] = [];
			for (const { key, create, isLive } of batch) {
				const open = pending.get(key) as ApprovalRequest[];
				const live = open.find((row) => invoke(() => isLive(row, now)));
				if (live) {
					result.push(live);
					continue;
				}
				const request = freezeRow(invoke(() => create(now)));
				for (const row of open) {
					const expired: ApprovalRequest = Object.freeze({ ...row, status: "expired" });
					const updated = await tx.query(
						`UPDATE ${table} SET status = 'expired', document = $2 WHERE id = $1 RETURNING id`,
						[row.id, JSON.stringify(expired)],
					);
					if (updated.rows.length !== 1)
						throw new Error("approval store: the request was not updated");
				}
				const inserted = await tx.query(
					`INSERT INTO ${table} (${columns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (id) DO NOTHING RETURNING id`,
					values(request),
				);
				if (inserted.rows.length !== 1) throw new Error(`approval ${request.id} already exists`);
				result.push(request);
			}
			return result;
		});
	};
	const store: ApprovalStore = {
		now: () => clock(executor),
		async open(key, create, isLive) {
			return (await openMany([{ key, create, isLive }]))[0] as ApprovalRequest;
		},
		openMany,
		async get(id) {
			const rows = (
				await executor.query<StoredApprovalRow>(
					`SELECT ${STORED_COLUMNS} FROM ${table} WHERE id = $1`,
					[id],
				)
			).rows;
			return rows.length === 0 ? undefined : decodeStoredRow(rows[0]);
		},
		async list(query) {
			const at = Date.parse(query.at);
			// An unreadable instant is after every deadline: no row is pending at it.
			const atMs = Number.isFinite(at) ? at : MAX_MS;
			const parameters: SqlValue[] = [query.tenant];
			const where = ["tenant = $1"];
			const add = (clause: (index: number) => string, value: SqlValue) => {
				parameters.push(value);
				where.push(clause(parameters.length));
			};
			if (query.status !== undefined) {
				if (!STATUSES.includes(query.status)) return [];
				if (query.status === "pending")
					add(
						(i) => `status = 'pending' AND expires_at_ms IS NOT NULL AND expires_at_ms > $${i}`,
						atMs,
					);
				else if (query.status === "expired")
					add(
						(i) =>
							`(status = 'expired' OR (status = 'pending' AND (expires_at_ms IS NULL OR expires_at_ms <= $${i})))`,
						atMs,
					);
				else add((i) => `status = $${i}`, query.status);
			}
			if (query.policyId !== undefined) add((i) => `policy_id = $${i}`, query.policyId);
			if (query.subject !== undefined) {
				add((i) => `subject_type = $${i}`, query.subject.type);
				add((i) => `subject_id = $${i}`, query.subject.id);
			}
			if (query.grantLiveAt !== undefined) {
				const grantAt = Date.parse(query.grantLiveAt);
				add(
					(i) =>
						`status = 'approved' AND grant_expires_at_ms IS NOT NULL AND grant_expires_at_ms > $${i}`,
					Number.isFinite(grantAt) ? grantAt : MAX_MS,
				);
			}
			const limit = Math.min(MAX_LIST, Math.max(0, Math.trunc(query.limit ?? 100)));
			if (!(limit > 0)) return [];
			parameters.push(limit);
			const rows = (
				await executor.query<StoredApprovalRow>(
					`SELECT ${STORED_COLUMNS} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${parameters.length}`,
					parameters,
				)
			).rows;
			return Object.freeze(rows.map(decodeStoredRow));
		},
		update: (id, change) =>
			run(async (tx) => {
				// Row lock first; the clock is sampled only once the lock is held.
				const rows = (
					await tx.query<StoredApprovalRow>(
						`SELECT ${STORED_COLUMNS} FROM ${table} WHERE id = $1 FOR UPDATE`,
						[id],
					)
				).rows;
				if (rows.length === 0) return undefined;
				const current = decodeStoredRow(rows[0]);
				const now = await clock(tx);
				const next = freezeRow(invoke(() => change(current, now)));
				if (next.id !== current.id || next.tenant !== current.tenant || next.key !== current.key)
					throw new Error("approval store: a change may not move a request");
				const encoded = values(next);
				const updated = await tx.query(
					`UPDATE ${table} SET status = $4, policy_id = $5, subject_type = $6, subject_id = $7, expires_at_ms = $8, grant_expires_at_ms = $9, document = $10 WHERE id = $1 AND tenant = $2 AND request_key = $3 RETURNING id`,
					encoded,
				);
				// The locked row must be the one written: anything else answers nothing, never `next`.
				if (updated.rows.length !== 1)
					throw new Error("approval store: the request was not updated");
				return next;
			}),
	};
	return Object.freeze(store);
}
