import { readSqliteAuthorizationClock } from "./authorization-clock.js";
/**
 * @internal PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION (SQLite). Not exported from any
 * package entry point. A store session is a persistence port only: it evaluates no requester
 * eligibility, policy, threshold, owner or target state, independence, DS/HW proof or Core code,
 * authorizes nothing, and runs no Sharing effect. The later shared integration must use it inside
 * its R6-ordered transaction, re-read every row after its earlier fences, and attach the actual
 * effect, audit and outbox atomically. No result from this module authorizes an operation.
 *
 * Rows are returned with the column names of `GOVERNANCE_FOUNDATION_SCHEMA`, decoded strictly; a
 * row that fails decoding is reported as `unreadable` data, never thrown away or repaired, so the
 * caller can privacy-map it after its own fences.
 */
import { assertWritableConnection } from "./connection.js";
import {
	SQLITE_GOVERNANCE_REFUSAL_CODES,
	SQLITE_GOVERNANCE_REQUEST_STATES,
	assertSqliteGovernanceSchema,
	sqliteGovernanceTableNames,
	type SqliteGovernanceTableNames,
} from "./governance-migrations.js";
import { quoteIdentifier } from "./schema.js";
import {
	assertImmediateTransactionRegistered,
	withImmediateRetry,
	type ImmediateSqliteTransaction,
	type ParameterizedSqliteExecutor,
	type SqlValue,
} from "./sql.js";

export type SqliteGovernanceRequestState = (typeof SQLITE_GOVERNANCE_REQUEST_STATES)[number];
export type SqliteGovernanceRefusalCode = (typeof SQLITE_GOVERNANCE_REFUSAL_CODES)[number];

export interface SqliteGovernanceRequestRow {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly requester_type: string;
	readonly requester_id: string;
	readonly command: "grantRole" | "changeRole" | "revokeMember" | "transferOwnership";
	readonly payload_json: string;
	readonly payload_digest: string;
	readonly resource_type: string;
	readonly resource_id: string;
	readonly resource_incarnation: string;
	readonly prior_witness_json: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
	readonly threshold: number;
	readonly deadline: number;
	readonly restore_epoch: string;
	readonly execution_key: string;
	readonly created_at: number;
	readonly status: SqliteGovernanceRequestState;
	readonly refusal_code: SqliteGovernanceRefusalCode | null;
	readonly cas_revision: number;
	readonly updated_at: number;
}

export interface SqliteGovernanceApprovalRow {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly approver_type: string;
	readonly approver_id: string;
	readonly decision: "approve" | "reject";
	readonly payload_digest: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
	readonly principal_digest: string;
	readonly recorded_at: number;
}

export interface SqliteGovernanceConsentRow {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly payload_digest: string;
	readonly resource_type: string;
	readonly resource_id: string;
	readonly resource_incarnation: string;
	readonly owner_type: string;
	readonly owner_id: string;
	readonly ownership_revision: string;
	readonly policy_revision: string;
	readonly tenant_role_revision: string;
	readonly governance_rule_id: string;
	readonly governance_rule_revision: string;
	readonly created_at: number;
}

/**
 * The complete stored consent row: every immutable binding column PLUS the write-once
 * `invalidation_reason` marker, in one object, exactly the shape the foundation's
 * `reconstructGovernanceFoundationOwnerConsent` requires. The marker cannot be dropped on the way
 * to rehydration, and a set marker rehydrates to a terminal mismatch.
 */
export interface SqliteGovernanceStoredConsent extends SqliteGovernanceConsentRow {
	readonly invalidation_reason: SqliteGovernanceRefusalCode | null;
}

export interface SqliteGovernanceOutcomeRow {
	readonly tenant_id: string;
	readonly execution_key: string;
	readonly attempt: number;
	readonly kind: "receipt" | "void";
	readonly request_id: string;
	readonly payload_digest: string;
}

/** A read never authorizes: absent and unreadable rows are data for the caller to privacy-map. */
export type SqliteGovernanceRead<T> =
	| { readonly status: "present"; readonly row: T }
	| { readonly status: "absent" }
	| { readonly status: "unreadable" };

/* ------------------------------------------------------------------------------------------ */
/* Strict row codec                                                                            */
/* ------------------------------------------------------------------------------------------ */

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const isId = (value: unknown): value is string =>
	typeof value === "string" && value.length >= 1 && value.length <= 128;
const isDigest = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isInt = (value: unknown, min: number, max: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
	typeof value === "string" && (values as readonly string[]).includes(value);
const isJsonObject = (value: unknown): value is string => {
	if (typeof value !== "string") return false;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
	} catch {
		return false;
	}
};

const PAIR_COLUMNS = [
	"policy_revision",
	"tenant_role_revision",
	"governance_rule_id",
	"governance_rule_revision",
] as const;

type Codec = Readonly<Record<string, (value: unknown) => boolean>>;

const REQUEST_CODEC: Codec = Object.freeze({
	tenant_id: isId,
	request_id: isId,
	requester_type: isId,
	requester_id: isId,
	command: (value) =>
		oneOf(["grantRole", "changeRole", "revokeMember", "transferOwnership"], value),
	payload_json: isJsonObject,
	payload_digest: isDigest,
	resource_type: isId,
	resource_id: isId,
	resource_incarnation: isId,
	prior_witness_json: isJsonObject,
	policy_revision: isId,
	tenant_role_revision: isId,
	governance_rule_id: isId,
	governance_rule_revision: isId,
	threshold: (value) => isInt(value, 0, 16),
	deadline: (value) => isInt(value, 1, MAX_SAFE),
	restore_epoch: isId,
	execution_key: isId,
	created_at: (value) => isInt(value, 0, MAX_SAFE),
	status: (value) => oneOf(SQLITE_GOVERNANCE_REQUEST_STATES, value),
	refusal_code: (value) => value === null || oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, value),
	cas_revision: (value) => isInt(value, 0, MAX_SAFE),
	updated_at: (value) => isInt(value, 0, MAX_SAFE),
});
const APPROVAL_CODEC: Codec = Object.freeze({
	tenant_id: isId,
	request_id: isId,
	approver_type: isId,
	approver_id: isId,
	decision: (value) => oneOf(["approve", "reject"], value),
	payload_digest: isDigest,
	policy_revision: isId,
	tenant_role_revision: isId,
	governance_rule_id: isId,
	governance_rule_revision: isId,
	principal_digest: isDigest,
	recorded_at: (value) => isInt(value, 0, MAX_SAFE),
});
const CONSENT_CODEC: Codec = Object.freeze({
	tenant_id: isId,
	request_id: isId,
	payload_digest: isDigest,
	resource_type: isId,
	resource_id: isId,
	resource_incarnation: isId,
	owner_type: isId,
	owner_id: isId,
	ownership_revision: isId,
	policy_revision: isId,
	tenant_role_revision: isId,
	governance_rule_id: isId,
	governance_rule_revision: isId,
	created_at: (value) => isInt(value, 0, MAX_SAFE),
});
const OUTCOME_CODEC: Codec = Object.freeze({
	tenant_id: isId,
	execution_key: isId,
	attempt: (value) => isInt(value, 0, 1024),
	kind: (value) => oneOf(["receipt", "void"], value),
	request_id: isId,
	payload_digest: isDigest,
});

/** Decode exactly the codec's columns from a plain row; any extra, missing or invalid column fails. */
function decode<T>(codec: Codec, value: unknown): T | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const columns = Object.keys(codec);
	const keys = Object.keys(value);
	if (keys.length !== columns.length) return undefined;
	const result: Record<string, unknown> = {};
	for (const column of columns) {
		if (!Object.hasOwn(value, column)) return undefined;
		const field = (value as Record<string, unknown>)[column];
		if (!codec[column]?.(field)) return undefined;
		result[column] = field;
	}
	return Object.freeze(result) as T;
}

const requestValid = (row: SqliteGovernanceRequestRow) =>
	row.created_at < row.deadline &&
	row.updated_at >= row.created_at &&
	(row.status === "refused") === (row.refusal_code !== null);

function columnsOf(codec: Codec): string {
	return Object.keys(codec).join(", ");
}

/* ------------------------------------------------------------------------------------------ */
/* Clock                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export class SqliteGovernanceClockUnavailableError extends Error {
	constructor() {
		super("Governance authority clock unavailable");
		this.name = "SqliteGovernanceClockUnavailableError";
	}
}

/**
 * The configured protected-authority wall clock, read inside the IMMEDIATE transaction. Every
 * reading must be a finite non-negative safe-integer millisecond and never earlier than the
 * previous reading of the same session; anything else throws, so the transaction rolls back.
 */
function sessionClock(clock: () => unknown | Promise<unknown>): () => number | Promise<number> {
	let last: number | undefined;
	const capture = (value: unknown): number => {
		if (!isInt(value, 0, MAX_SAFE) || (last !== undefined && value < last))
			throw new SqliteGovernanceClockUnavailableError();
		last = value;
		return value;
	};
	return () => {
		let value: unknown;
		try {
			value = clock();
		} catch {
			throw new SqliteGovernanceClockUnavailableError();
		}
		return value instanceof Promise
			? value.then(capture, () => {
					throw new SqliteGovernanceClockUnavailableError();
				})
			: capture(value);
	};
}

/* ------------------------------------------------------------------------------------------ */
/* Session                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** Allowed CAS transitions. Every terminal state is final. */
const TRANSITIONS: Readonly<
	Record<SqliteGovernanceRequestState, readonly SqliteGovernanceRequestState[]>
> = Object.freeze({
	open: Object.freeze(["sealed", "cancelled", "rejected", "refused", "void"] as const),
	sealed: Object.freeze(["applied", "void", "refused", "rejected"] as const),
	applied: Object.freeze([]),
	void: Object.freeze([]),
	cancelled: Object.freeze([]),
	rejected: Object.freeze([]),
	refused: Object.freeze([]),
});

export type SqliteGovernanceInsertRequest =
	| { readonly status: "inserted"; readonly row: SqliteGovernanceRequestRow }
	| { readonly status: "conflict" };

export type SqliteGovernanceTransition =
	| { readonly status: "updated"; readonly row: SqliteGovernanceRequestRow }
	/** Stale revision, terminal state or illegal transition: nothing was written. */
	| { readonly status: "conflict" };

export type SqliteGovernanceInsertApproval =
	| { readonly status: "inserted"; readonly row: SqliteGovernanceApprovalRow }
	| { readonly status: "duplicate" }
	/** No open request with this digest and pair: nothing was written. */
	| { readonly status: "request_mismatch" };

export type SqliteGovernanceInsertConsent =
	| { readonly status: "inserted"; readonly row: SqliteGovernanceConsentRow }
	| { readonly status: "duplicate" }
	/** No open owner-requested transfer with exactly these bindings: nothing was written. */
	| { readonly status: "request_mismatch" };

export type SqliteGovernanceInvalidateConsent =
	/** Marker written AND the request refused `OWNER_CONSENT_MISMATCH`, in this one transaction. */
	| { readonly status: "invalidated"; readonly request: SqliteGovernanceRequestRow }
	/** Already invalidated: the first reason is kept and returned; nothing was written. */
	| { readonly status: "already_invalidated"; readonly reason: SqliteGovernanceRefusalCode }
	/** No consent row for this request: nothing was written. */
	| { readonly status: "absent" }
	/** The request is already applied/void/cancelled/rejected/refused: nothing was written. */
	| { readonly status: "request_terminal"; readonly state: SqliteGovernanceRequestState }
	| { readonly status: "unreadable" };

export type SqliteGovernanceInsertOutcome =
	| { readonly status: "inserted"; readonly row: SqliteGovernanceOutcomeRow }
	/** The same `(execution_key, attempt)` row exists, whatever its kind: re-read winner. */
	| { readonly status: "attempt_taken"; readonly winner: SqliteGovernanceOutcomeRow }
	/** A receipt already exists for this execution key under another attempt. */
	| { readonly status: "receipt_exists"; readonly winner: SqliteGovernanceOutcomeRow }
	/** Attempt n > 0 without a durable void at n - 1. */
	| { readonly status: "prior_attempt_not_void" }
	/** No request with this execution key, request id and payload digest. */
	| { readonly status: "request_mismatch" }
	/** A receipt for a request whose owner consent carries an invalidation marker: never written. */
	| { readonly status: "consent_invalidated" };

export interface SqliteGovernanceStoreSession {
	/**
	 * At most `limit` request IDs of `tenantId` and `resourceType` strictly after `after`, ascending
	 * in binary order, optionally only those on `resourceId`. IDs only.
	 */
	readonly scanRequestIds: (input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly after?: string;
		readonly limit: number;
		readonly resourceId?: string;
	}) => Promise<SqliteGovernanceRead<readonly string[]>>;
	readonly readRequest: (
		tenantId: string,
		requestId: string,
	) => Promise<SqliteGovernanceRead<SqliteGovernanceRequestRow>>;
	/**
	 * In SQLite the session's `BEGIN IMMEDIATE` already holds the database write lock, so a lock
	 * read is the same consistent read; it exists so callers keep the R6 lock-order shape.
	 */
	readonly lockRequest: (
		tenantId: string,
		requestId: string,
	) => Promise<SqliteGovernanceRead<SqliteGovernanceRequestRow>>;
	readonly insertRequest: (
		row: Omit<
			SqliteGovernanceRequestRow,
			"status" | "refusal_code" | "cas_revision" | "updated_at" | "created_at"
		>,
	) => Promise<SqliteGovernanceInsertRequest>;
	readonly transitionRequest: (input: {
		readonly tenantId: string;
		readonly requestId: string;
		readonly expectedRevision: number;
		readonly to: SqliteGovernanceRequestState;
		readonly refusalCode?: SqliteGovernanceRefusalCode;
	}) => Promise<SqliteGovernanceTransition>;
	readonly readApprovals: (
		tenantId: string,
		requestId: string,
	) => Promise<SqliteGovernanceRead<readonly SqliteGovernanceApprovalRow[]>>;
	readonly insertApproval: (
		row: Omit<SqliteGovernanceApprovalRow, "recorded_at">,
	) => Promise<SqliteGovernanceInsertApproval>;
	readonly readOwnerConsent: (
		tenantId: string,
		requestId: string,
	) => Promise<SqliteGovernanceRead<SqliteGovernanceStoredConsent>>;
	readonly insertOwnerConsent: (
		row: Omit<SqliteGovernanceConsentRow, "created_at">,
	) => Promise<SqliteGovernanceInsertConsent>;
	/**
	 * An explicit refusalCode preserves a terminal policy/prior/incarnation classification.
	 * The default is OWNER_CONSENT_MISMATCH. Terminal, indivisible invalidation: writes the write-once marker and moves an `open` or
	 * `sealed` request to `refused` with the selected refusal code in this same transaction (either both
	 * commit or neither). The marker is never cleared or overwritten; a binding column is never
	 * touched; recovery needs a new request. Independently, `transitionRequest` refuses
	 * `sealed`/`applied` and `insertOutcome` refuses a receipt while any marker exists.
	 */
	readonly invalidateOwnerConsent: (
		tenantId: string,
		requestId: string,
		reason: SqliteGovernanceRefusalCode,
		refusalCode?: SqliteGovernanceRefusalCode,
	) => Promise<SqliteGovernanceInvalidateConsent>;
	readonly readOutcomes: (
		tenantId: string,
		executionKey: string,
	) => Promise<SqliteGovernanceRead<readonly SqliteGovernanceOutcomeRow[]>>;
	readonly insertOutcome: (
		row: SqliteGovernanceOutcomeRow,
	) => Promise<SqliteGovernanceInsertOutcome>;
	/** A fresh, non-regressing authority clock reading for this session. */
	readonly sealInstant: () => number | Promise<number>;
}

export interface SqliteGovernanceStoreOptions {
	readonly tablePrefix: string;
	/** The configured protected-authority wall clock (epoch milliseconds). */
	readonly clock?: () => unknown | Promise<unknown>;
}

/**
 * Open a persistence session on a REGISTERED writable `BEGIN IMMEDIATE` transaction (one created by
 * `withImmediateRetry`/`withImmediateTransaction`), after admitting the exact governance schema.
 */
export async function openSqliteGovernanceStoreSession(
	transaction: ImmediateSqliteTransaction,
	options: SqliteGovernanceStoreOptions,
): Promise<SqliteGovernanceStoreSession> {
	assertImmediateTransactionRegistered(transaction);
	await assertWritableConnection(transaction);
	await assertSqliteGovernanceSchema(transaction, options);
	const names = sqliteGovernanceTableNames(options.tablePrefix);
	const now = sessionClock(
		options.clock ?? (async () => (await readSqliteAuthorizationClock(transaction)).milliseconds),
	);
	// The transaction-start reading: later readings in this session may not precede it.
	await now();
	return createSession(transaction, names, now);
}

function createSession(
	tx: ParameterizedSqliteExecutor,
	t: SqliteGovernanceTableNames,
	now: () => number | Promise<number>,
): SqliteGovernanceStoreSession {
	const q = (name: string) => `main.${quoteIdentifier(name)}`;
	const query = (sql: string, values: readonly SqlValue[] = []) => tx.query(sql, values);

	async function readRequest(
		tenantId: string,
		requestId: string,
	): Promise<SqliteGovernanceRead<SqliteGovernanceRequestRow>> {
		const rows = (
			await query(
				`SELECT ${columnsOf(REQUEST_CODEC)} FROM ${q(t.request)} WHERE tenant_id = ? AND request_id = ?`,
				[tenantId, requestId],
			)
		).rows;
		if (rows.length === 0) return Object.freeze({ status: "absent" });
		const row = decode<SqliteGovernanceRequestRow>(REQUEST_CODEC, rows[0]);
		return row && requestValid(row)
			? Object.freeze({ status: "present", row })
			: Object.freeze({ status: "unreadable" });
	}

	async function clockForRequest(tenantId: string, requestId: string): Promise<number> {
		const at = await now();
		const request = await readRequest(tenantId, requestId);
		if (request.status !== "present") return at;
		if (at < request.row.created_at || at < request.row.updated_at)
			throw new SqliteGovernanceClockUnavailableError();
		return at;
	}

	const outcomeRows = async (tenantId: string, executionKey: string) =>
		(
			await query(
				`SELECT ${columnsOf(OUTCOME_CODEC)} FROM ${q(t.outcome)} WHERE tenant_id = ? AND execution_key = ? ORDER BY attempt`,
				[tenantId, executionKey],
			)
		).rows;

	const session: SqliteGovernanceStoreSession = {
		async scanRequestIds(input) {
			if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000)
				return Object.freeze({ status: "unreadable" });
			const parameters: SqlValue[] = [input.tenantId, input.resourceType];
			let where = "tenant_id = ? AND resource_type = ?";
			if (input.after !== undefined) {
				parameters.push(input.after);
				where += " AND request_id > ? COLLATE BINARY";
			}
			if (input.resourceId !== undefined) {
				parameters.push(input.resourceId);
				where += " AND resource_id = ?";
			}
			parameters.push(input.limit);
			const rows = (
				await query(
					`SELECT request_id FROM ${q(t.request)} WHERE ${where} ORDER BY request_id COLLATE BINARY ASC LIMIT ?`,
					parameters,
				)
			).rows;
			const ids: string[] = [];
			for (const row of rows) {
				const id = row.request_id;
				if (typeof id !== "string" || id.length < 1 || id.length > 128)
					return Object.freeze({ status: "unreadable" });
				ids.push(id);
			}
			return Object.freeze({ status: "present", row: Object.freeze(ids) });
		},
		readRequest,
		lockRequest: readRequest,

		async insertRequest(row) {
			const at = await now();
			const full = {
				...row,
				created_at: at,
				status: "open",
				refusal_code: null,
				cas_revision: 0,
				updated_at: at,
			};
			if (!decode<SqliteGovernanceRequestRow>(REQUEST_CODEC, full) || !(at < row.deadline))
				throw new TypeError("governance store: malformed request row");
			const columns = Object.keys(REQUEST_CODEC);
			const inserted = (
				await query(
					`INSERT INTO ${q(t.request)} (${columns.join(", ")}) VALUES (${columns
						.map(() => "?")
						.join(", ")}) ON CONFLICT DO NOTHING RETURNING ${columns.join(", ")}`,
					columns.map((column) => (full as Record<string, SqlValue>)[column] as SqlValue),
				)
			).rows;
			const decoded = decode<SqliteGovernanceRequestRow>(REQUEST_CODEC, inserted[0]);
			return decoded
				? Object.freeze({ status: "inserted", row: decoded })
				: Object.freeze({ status: "conflict" });
		},

		async transitionRequest({ tenantId, requestId, expectedRevision, to, refusalCode }) {
			if (!oneOf(SQLITE_GOVERNANCE_REQUEST_STATES, to) || !isInt(expectedRevision, 0, MAX_SAFE))
				throw new TypeError("governance store: malformed transition");
			if ((to === "refused") !== (refusalCode !== undefined))
				throw new TypeError("governance store: refusal code must accompany exactly refused");
			if (refusalCode !== undefined && !oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, refusalCode))
				throw new TypeError("governance store: unknown refusal code");
			const from = (Object.keys(TRANSITIONS) as SqliteGovernanceRequestState[]).filter((state) =>
				TRANSITIONS[state].includes(to),
			);
			if (from.length === 0) return Object.freeze({ status: "conflict" });
			const at = await clockForRequest(tenantId, requestId);
			// A consent invalidation marker permanently blocks progression to sealed or applied.
			const progresses = to === "sealed" || to === "applied";
			const rows = (
				await query(
					`UPDATE ${q(t.request)} SET status = ?, refusal_code = ?, cas_revision = cas_revision + 1, updated_at = max(updated_at, ?)
 WHERE tenant_id = ? AND request_id = ? AND cas_revision = ? AND status IN (${from.map(() => "?").join(", ")})${
		progresses
			? ` AND NOT EXISTS (SELECT 1 FROM ${q(t.consent)} c WHERE c.tenant_id = ? AND c.request_id = ? AND c.invalidation_reason IS NOT NULL)`
			: ""
 }
 RETURNING ${columnsOf(REQUEST_CODEC)}`,
					[
						to,
						refusalCode ?? null,
						at,
						tenantId,
						requestId,
						expectedRevision,
						...from,
						...(progresses ? [tenantId, requestId] : []),
					],
				)
			).rows;
			const row = decode<SqliteGovernanceRequestRow>(REQUEST_CODEC, rows[0]);
			return row
				? Object.freeze({ status: "updated", row })
				: Object.freeze({ status: "conflict" });
		},

		async readApprovals(tenantId, requestId) {
			const rows = (
				await query(
					`SELECT ${columnsOf(APPROVAL_CODEC)} FROM ${q(t.approval)} WHERE tenant_id = ? AND request_id = ? ORDER BY recorded_at, approver_type, approver_id`,
					[tenantId, requestId],
				)
			).rows;
			const decoded = rows.map((row) => decode<SqliteGovernanceApprovalRow>(APPROVAL_CODEC, row));
			if (decoded.some((row) => row === undefined)) return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze(decoded as SqliteGovernanceApprovalRow[]),
			});
		},

		async insertApproval(row) {
			const full = { ...row, recorded_at: await clockForRequest(row.tenant_id, row.request_id) };
			if (!decode<SqliteGovernanceApprovalRow>(APPROVAL_CODEC, full))
				throw new TypeError("governance store: malformed approval row");
			const columns = Object.keys(APPROVAL_CODEC);
			// Insert only against an OPEN request with exactly this digest and full pair.
			const inserted = (
				await query(
					`INSERT INTO ${q(t.approval)} (${columns.join(", ")})
 SELECT ${columns.map(() => "?").join(", ")} WHERE EXISTS (
  SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = ? AND r.request_id = ? AND r.status = 'open'
   AND r.payload_digest = ? AND ${PAIR_COLUMNS.map((column) => `r.${column} = ?`).join(" AND ")}
   AND NOT (r.requester_type = ? AND r.requester_id = ?))
 ON CONFLICT DO NOTHING RETURNING ${columns.join(", ")}`,
					[
						...columns.map((column) => (full as Record<string, SqlValue>)[column] as SqlValue),
						full.tenant_id,
						full.request_id,
						full.payload_digest,
						...PAIR_COLUMNS.map((column) => full[column]),
						full.approver_type,
						full.approver_id,
					],
				)
			).rows;
			const decoded = decode<SqliteGovernanceApprovalRow>(APPROVAL_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			const existing = (
				await query(
					`SELECT 1 AS present FROM ${q(t.approval)} WHERE tenant_id = ? AND request_id = ? AND approver_type = ? AND approver_id = ?`,
					[full.tenant_id, full.request_id, full.approver_type, full.approver_id],
				)
			).rows;
			return Object.freeze({ status: existing.length ? "duplicate" : "request_mismatch" });
		},

		async readOwnerConsent(tenantId, requestId) {
			const rows = (
				await query(
					`SELECT ${columnsOf(CONSENT_CODEC)}, invalidation_reason FROM ${q(t.consent)} WHERE tenant_id = ? AND request_id = ?`,
					[tenantId, requestId],
				)
			).rows;
			if (rows.length === 0) return Object.freeze({ status: "absent" });
			const { invalidation_reason: reason, ...binding } = rows[0] as Record<string, unknown>;
			const decoded = decode<SqliteGovernanceConsentRow>(CONSENT_CODEC, binding);
			if (!decoded || !(reason === null || oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, reason)))
				return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze({ ...decoded, invalidation_reason: reason }),
			});
		},

		async insertOwnerConsent(row) {
			const full = { ...row, created_at: await now() };
			if (!decode<SqliteGovernanceConsentRow>(CONSENT_CODEC, full))
				throw new TypeError("governance store: malformed consent row");
			const columns = Object.keys(CONSENT_CODEC);
			// Only for an OPEN owner-requested transfer whose request row carries exactly these
			// bindings (requester = owner), before its deadline.
			const inserted = (
				await query(
					`INSERT INTO ${q(t.consent)} (${columns.join(", ")})
 SELECT ${columns.map(() => "?").join(", ")} WHERE EXISTS (
  SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = ? AND r.request_id = ? AND r.status = 'open'
   AND r.command = 'transferOwnership' AND r.payload_digest = ?
   AND r.resource_type = ? AND r.resource_id = ? AND r.resource_incarnation = ?
   AND r.requester_type = ? AND r.requester_id = ?
   AND json_extract(r.prior_witness_json, '$.kind') = 'ownership'
   AND json_extract(r.prior_witness_json, '$.owner.type') = ?
   AND json_extract(r.prior_witness_json, '$.owner.id') = ?
   AND json_extract(r.prior_witness_json, '$.ownershipRevision') = ?
   AND ${PAIR_COLUMNS.map((column) => `r.${column} = ?`).join(" AND ")}
   AND r.deadline > ?)
 ON CONFLICT DO NOTHING RETURNING ${columns.join(", ")}`,
					[
						...columns.map((column) => (full as Record<string, SqlValue>)[column] as SqlValue),
						full.tenant_id,
						full.request_id,
						full.payload_digest,
						full.resource_type,
						full.resource_id,
						full.resource_incarnation,
						full.owner_type,
						full.owner_id,
						full.owner_type,
						full.owner_id,
						full.ownership_revision,
						...PAIR_COLUMNS.map((column) => full[column]),
						full.created_at,
					],
				)
			).rows;
			const decoded = decode<SqliteGovernanceConsentRow>(CONSENT_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			const existing = (
				await query(
					`SELECT 1 AS present FROM ${q(t.consent)} WHERE tenant_id = ? AND request_id = ?`,
					[full.tenant_id, full.request_id],
				)
			).rows;
			return Object.freeze({ status: existing.length ? "duplicate" : "request_mismatch" });
		},

		async invalidateOwnerConsent(
			tenantId,
			requestId,
			reason,
			refusalCode = "OWNER_CONSENT_MISMATCH",
		) {
			if (
				!oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, reason) ||
				!oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, refusalCode)
			)
				throw new TypeError("governance store: unknown invalidation reason");
			// Everything below runs under this session's single BEGIN IMMEDIATE write lock.
			const consent = (
				await query(
					`SELECT invalidation_reason FROM ${q(t.consent)} WHERE tenant_id = ? AND request_id = ?`,
					[tenantId, requestId],
				)
			).rows;
			if (consent.length === 0) return Object.freeze({ status: "absent" });
			const prior = consent[0]?.invalidation_reason;
			if (prior !== null) {
				if (!oneOf(SQLITE_GOVERNANCE_REFUSAL_CODES, prior))
					return Object.freeze({ status: "unreadable" });
				return Object.freeze({ status: "already_invalidated", reason: prior });
			}
			const request = await readRequest(tenantId, requestId);
			if (request.status !== "present") return Object.freeze({ status: "unreadable" });
			if (request.row.status !== "open" && request.row.status !== "sealed")
				return Object.freeze({ status: "request_terminal", state: request.row.status });
			const marked = (
				await query(
					`UPDATE ${q(t.consent)} SET invalidation_reason = ? WHERE tenant_id = ? AND request_id = ? AND invalidation_reason IS NULL RETURNING 1 AS updated`,
					[reason, tenantId, requestId],
				)
			).rows;
			const refused = await session.transitionRequest({
				tenantId,
				requestId,
				expectedRevision: request.row.cas_revision,
				to: "refused",
				refusalCode,
			});
			// Under the write lock neither can fail; if one did, throw so BOTH roll back.
			if (marked.length !== 1 || refused.status !== "updated")
				throw new TypeError("governance store: consent invalidation was not indivisible");
			return Object.freeze({ status: "invalidated", request: refused.row });
		},

		async readOutcomes(tenantId, executionKey) {
			const rows = await outcomeRows(tenantId, executionKey);
			const decoded = rows.map((row) => decode<SqliteGovernanceOutcomeRow>(OUTCOME_CODEC, row));
			if (decoded.some((row) => row === undefined)) return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze(decoded as SqliteGovernanceOutcomeRow[]),
			});
		},

		async insertOutcome(row) {
			if (!decode<SqliteGovernanceOutcomeRow>(OUTCOME_CODEC, row))
				throw new TypeError("governance store: malformed outcome row");
			const columns = Object.keys(OUTCOME_CODEC);
			const inserted = (
				await query(
					`INSERT INTO ${q(t.outcome)} (${columns.join(", ")})
 SELECT ${columns.map(() => "?").join(", ")}
 WHERE EXISTS (SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = ? AND r.request_id = ? AND r.execution_key = ? AND r.payload_digest = ?)
  AND (? = 0 OR EXISTS (SELECT 1 FROM ${q(t.outcome)} o WHERE o.tenant_id = ? AND o.execution_key = ? AND o.attempt = ? - 1 AND o.kind = 'void'))
  AND (? <> 'receipt' OR NOT EXISTS (SELECT 1 FROM ${q(t.consent)} c WHERE c.tenant_id = ? AND c.request_id = ? AND c.invalidation_reason IS NOT NULL))
 ON CONFLICT DO NOTHING RETURNING ${columns.join(", ")}`,
					[
						...columns.map(
							(column) => (row as unknown as Record<string, SqlValue>)[column] as SqlValue,
						),
						row.tenant_id,
						row.request_id,
						row.execution_key,
						row.payload_digest,
						row.attempt,
						row.tenant_id,
						row.execution_key,
						row.attempt,
						row.kind,
						row.tenant_id,
						row.request_id,
					],
				)
			).rows;
			const decoded = decode<SqliteGovernanceOutcomeRow>(OUTCOME_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			// The loser re-reads the winner under the same lock.
			const existing = (await outcomeRows(row.tenant_id, row.execution_key)).map((candidate) =>
				decode<SqliteGovernanceOutcomeRow>(OUTCOME_CODEC, candidate),
			);
			const same = existing.find((candidate) => candidate?.attempt === row.attempt);
			if (same) return Object.freeze({ status: "attempt_taken", winner: same });
			const receipt = existing.find((candidate) => candidate?.kind === "receipt");
			if (row.kind === "receipt" && receipt)
				return Object.freeze({ status: "receipt_exists", winner: receipt });
			if (row.kind === "receipt") {
				const invalidated = (
					await query(
						`SELECT 1 AS present FROM ${q(t.consent)} WHERE tenant_id = ? AND request_id = ? AND invalidation_reason IS NOT NULL`,
						[row.tenant_id, row.request_id],
					)
				).rows;
				if (invalidated.length) return Object.freeze({ status: "consent_invalidated" });
			}
			const request = (
				await query(
					`SELECT 1 AS present FROM ${q(t.request)} WHERE tenant_id = ? AND request_id = ? AND execution_key = ? AND payload_digest = ?`,
					[row.tenant_id, row.request_id, row.execution_key, row.payload_digest],
				)
			).rows;
			return Object.freeze({
				status: request.length ? "prior_attempt_not_void" : "request_mismatch",
			});
		},

		sealInstant: now,
	};
	return Object.freeze(session);
}

/* ------------------------------------------------------------------------------------------ */
/* Restore admission gate                                                                      */
/* ------------------------------------------------------------------------------------------ */

/**
 * The externally held restore/admission authority. It must live outside the (possibly restored)
 * database. `admit` returns the admitted epoch for the tenant, or anything else for "pending".
 */
export interface SqliteGovernanceAdmissionGate {
	readonly admit: (tenantId: string) => Promise<{ readonly epoch: string } | "pending">;
}

export type SqliteGovernanceAdmitted<T> =
	| { readonly status: "admitted"; readonly value: T }
	| { readonly status: "restore_admission_pending" };

const PENDING = Object.freeze({ status: "restore_admission_pending" } as const);

/**
 * Run `read` only after the external gate admits the tenant AND the request row's restore epoch
 * equals the admitted epoch. No outcome row is read for a pending or mismatched epoch, including a
 * committed receipt that would otherwise replay.
 */
export async function admitSqliteGovernanceRequest<T>(
	gate: SqliteGovernanceAdmissionGate,
	session: SqliteGovernanceStoreSession,
	tenantId: string,
	requestId: string,
	read: (request: SqliteGovernanceRequestRow) => Promise<T>,
	discovery?: { readonly request?: boolean },
): Promise<SqliteGovernanceAdmitted<T> | { readonly status: "absent" | "unreadable" }> {
	let admitted: { readonly epoch: string } | "pending";
	try {
		admitted = await gate.admit(tenantId);
	} catch {
		return PENDING;
	}
	if (
		admitted === "pending" ||
		admitted === null ||
		typeof admitted !== "object" ||
		!isId(admitted.epoch)
	)
		return PENDING;
	const request =
		discovery?.request === false
			? await session.readRequest(tenantId, requestId)
			: await session.lockRequest(tenantId, requestId);
	if (request.status !== "present") return Object.freeze({ status: request.status });
	if (request.row.restore_epoch !== admitted.epoch) return PENDING;
	const value = await read(request.row);
	return Object.freeze({ status: "admitted" as const, value });
}

/* ------------------------------------------------------------------------------------------ */
/* Expiry resolver                                                                             */
/* ------------------------------------------------------------------------------------------ */

export type SqliteGovernanceExpiryResolution =
	| { readonly status: "restore_admission_pending" }
	| { readonly status: "absent" | "unreadable" }
	/** Before the deadline without a receipt: nothing written. */
	| { readonly status: "not_expired" }
	/** The request never sealed or opened a claim (cancelled/rejected/refused): nothing written. */
	| { readonly status: "terminal_without_outcome"; readonly state: SqliteGovernanceRequestState }
	| { readonly status: "receipt"; readonly outcome: SqliteGovernanceOutcomeRow }
	| {
			readonly status: "void";
			readonly outcome: SqliteGovernanceOutcomeRow;
			readonly wrote: boolean;
	  };

/**
 * The expiry resolver. Opens its OWN fresh `BEGIN IMMEDIATE` transaction, re-admits the external
 * epoch before reading any outcome, locks the request and its outcome rows, and after the
 * deadline inserts a void at the current attempt if no outcome exists there. It never calls an
 * effect, never writes a receipt and needs no resource permission; caller identity and tenant
 * eligibility are the integration's to check before calling it.
 */
export function resolveSqliteGovernanceExpiry(
	executor: ParameterizedSqliteExecutor,
	options: SqliteGovernanceStoreOptions & {
		readonly gate: SqliteGovernanceAdmissionGate;
		readonly tenantId: string;
		readonly requestId: string;
	},
): Promise<SqliteGovernanceExpiryResolution> {
	return withImmediateRetry(executor, async (tx) => {
		const session = await openSqliteGovernanceStoreSession(tx, options);
		const result = await admitSqliteGovernanceRequest(
			options.gate,
			session,
			options.tenantId,
			options.requestId,
			async (request): Promise<SqliteGovernanceExpiryResolution> => {
				const outcomes = await session.readOutcomes(request.tenant_id, request.execution_key);
				if (outcomes.status !== "present") return Object.freeze({ status: "unreadable" });
				// Durable outcomes settle FIRST, before any clock or deadline decision: a committed
				// receipt or void is terminal and is replayed, never reinterpreted by a later (possibly
				// earlier) clock reading. The restore gate has already admitted this read.
				const receipt = outcomes.row.find((row) => row.kind === "receipt");
				if (receipt) return Object.freeze({ status: "receipt", outcome: receipt });
				const last = outcomes.row.at(-1);
				if (last) return Object.freeze({ status: "void", outcome: last, wrote: false });
				// A `void` request without its durable void row breaks the store's own invariant: never
				// "not expired", never a new claim, never a repair here.
				if (request.status === "void") return Object.freeze({ status: "unreadable" });
				const instant = await session.sealInstant();
				if (instant < request.created_at || instant < request.updated_at)
					throw new SqliteGovernanceClockUnavailableError();
				// Before the deadline a claim may still be running: report nothing, write nothing.
				if (instant < request.deadline) return Object.freeze({ status: "not_expired" });
				if (request.status !== "open" && request.status !== "sealed")
					return Object.freeze({ status: "terminal_without_outcome", state: request.status });
				const inserted = await session.insertOutcome({
					tenant_id: request.tenant_id,
					execution_key: request.execution_key,
					// No outcome exists for this key, so the current attempt is 0.
					attempt: 0,
					kind: "void",
					request_id: request.request_id,
					payload_digest: request.payload_digest,
				});
				if (inserted.status === "inserted") {
					const moved = await session.transitionRequest({
						tenantId: request.tenant_id,
						requestId: request.request_id,
						expectedRevision: request.cas_revision,
						to: "void",
					});
					if (moved.status !== "updated")
						throw new TypeError("governance store: expiry void lost its request revision");
					return Object.freeze({ status: "void", outcome: inserted.row, wrote: true });
				}
				// The outcome rows were read under this transaction's own write lock, so the insert
				// cannot lose; if it does, the store's invariants are broken: roll back, do not answer.
				throw new TypeError(`governance store: expiry void refused (${inserted.status})`);
			},
		);
		return result.status === "admitted" ? result.value : result;
	});
}
