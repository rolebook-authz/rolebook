/**
 * @internal PROVISIONAL ROLEBOOK-74 governance SQL-store FOUNDATION (PostgreSQL). Not exported from
 * any package entry point. A store session is a persistence port only: it evaluates no requester
 * eligibility, policy, threshold, owner or target state, independence, DS/HW proof or Core code,
 * authorizes nothing, and runs no Sharing effect. The later shared integration must use it inside
 * its R6-ordered SERIALIZABLE transaction, re-read every row after its earlier fences, and attach
 * the actual effect, audit and outbox atomically. No result from this module authorizes anything.
 *
 * Rows use the column names of `GOVERNANCE_FOUNDATION_SCHEMA`, decoded strictly (`bigint` columns
 * arrive from `pg` as canonical decimal strings and are parsed exactly); an undecodable row is
 * reported as `unreadable` data, never repaired.
 */
import {
	POSTGRES_GOVERNANCE_REFUSAL_CODES,
	POSTGRES_GOVERNANCE_REQUEST_STATES,
	assertPostgresGovernanceRuntime,
	postgresGovernanceTableNames,
	type PostgresGovernanceOptions,
	type PostgresGovernanceTableNames,
} from "./governance-migrations.js";
import { quoteIdentifier } from "./schema.js";
import {
	assertSerializableIsolation,
	assertSerializableTransactionRegistered,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlValue,
} from "./sql.js";

export type PostgresGovernanceRequestState = (typeof POSTGRES_GOVERNANCE_REQUEST_STATES)[number];
export type PostgresGovernanceRefusalCode = (typeof POSTGRES_GOVERNANCE_REFUSAL_CODES)[number];

export interface PostgresGovernanceRequestRow {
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
	readonly status: PostgresGovernanceRequestState;
	readonly refusal_code: PostgresGovernanceRefusalCode | null;
	readonly cas_revision: number;
	readonly updated_at: number;
}

export interface PostgresGovernanceApprovalRow {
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

export interface PostgresGovernanceConsentRow {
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
 * `reconstructGovernanceFoundationOwnerConsent` requires, so the marker cannot be dropped on the
 * way to rehydration.
 */
export interface PostgresGovernanceStoredConsent extends PostgresGovernanceConsentRow {
	readonly invalidation_reason: PostgresGovernanceRefusalCode | null;
}

export interface PostgresGovernanceOutcomeRow {
	readonly tenant_id: string;
	readonly execution_key: string;
	readonly attempt: number;
	readonly kind: "receipt" | "void";
	readonly request_id: string;
	readonly payload_digest: string;
}

export type PostgresGovernanceRead<T> =
	| { readonly status: "present"; readonly row: T }
	| { readonly status: "absent" }
	| { readonly status: "unreadable" };

/* ------------------------------------------------------------------------------------------ */
/* Strict row codec                                                                            */
/* ------------------------------------------------------------------------------------------ */

const INVALID: unique symbol = Symbol("invalid");
type Parser = (value: unknown) => unknown;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

const id: Parser = (value) =>
	typeof value === "string" && value.length >= 1 && value.length <= 128 ? value : INVALID;
const digest: Parser = (value) =>
	typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : INVALID;
/** `integer` arrives as a number, `bigint` as a canonical decimal string; both parse exactly. */
const int =
	(min: number, max: number): Parser =>
	(value) => {
		const number =
			typeof value === "number"
				? value
				: typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value)
					? Number(value)
					: Number.NaN;
		return Number.isSafeInteger(number) && number >= min && number <= max ? number : INVALID;
	};
const oneOf =
	(values: readonly string[]): Parser =>
	(value) =>
		typeof value === "string" && values.includes(value) ? value : INVALID;
const nullable =
	(parser: Parser): Parser =>
	(value) =>
		value === null ? null : parser(value);
const jsonObject: Parser = (value) => {
	if (typeof value !== "string") return INVALID;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? value
			: INVALID;
	} catch {
		return INVALID;
	}
};

type Codec = Readonly<Record<string, Parser>>;
const PAIR_COLUMNS = [
	"policy_revision",
	"tenant_role_revision",
	"governance_rule_id",
	"governance_rule_revision",
] as const;
const PAIR_CODEC = Object.fromEntries(PAIR_COLUMNS.map((column) => [column, id]));

const REQUEST_CODEC: Codec = Object.freeze({
	tenant_id: id,
	request_id: id,
	requester_type: id,
	requester_id: id,
	command: oneOf(["grantRole", "changeRole", "revokeMember", "transferOwnership"]),
	payload_json: jsonObject,
	payload_digest: digest,
	resource_type: id,
	resource_id: id,
	resource_incarnation: id,
	prior_witness_json: jsonObject,
	...PAIR_CODEC,
	threshold: int(0, 16),
	deadline: int(1, MAX_SAFE),
	restore_epoch: id,
	execution_key: id,
	created_at: int(0, MAX_SAFE),
	status: oneOf(POSTGRES_GOVERNANCE_REQUEST_STATES),
	refusal_code: nullable(oneOf(POSTGRES_GOVERNANCE_REFUSAL_CODES)),
	cas_revision: int(0, MAX_SAFE),
	updated_at: int(0, MAX_SAFE),
});
const APPROVAL_CODEC: Codec = Object.freeze({
	tenant_id: id,
	request_id: id,
	approver_type: id,
	approver_id: id,
	decision: oneOf(["approve", "reject"]),
	payload_digest: digest,
	...PAIR_CODEC,
	principal_digest: digest,
	recorded_at: int(0, MAX_SAFE),
});
const CONSENT_CODEC: Codec = Object.freeze({
	tenant_id: id,
	request_id: id,
	payload_digest: digest,
	resource_type: id,
	resource_id: id,
	resource_incarnation: id,
	owner_type: id,
	owner_id: id,
	ownership_revision: id,
	...PAIR_CODEC,
	created_at: int(0, MAX_SAFE),
});
const OUTCOME_CODEC: Codec = Object.freeze({
	tenant_id: id,
	execution_key: id,
	attempt: int(0, 1024),
	kind: oneOf(["receipt", "void"]),
	request_id: id,
	payload_digest: digest,
});

function decode<T>(codec: Codec, value: unknown): T | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const columns = Object.keys(codec);
	if (Object.keys(value).length !== columns.length) return undefined;
	const result: Record<string, unknown> = {};
	for (const column of columns) {
		if (!Object.hasOwn(value, column)) return undefined;
		const parsed = (codec[column] as Parser)((value as Record<string, unknown>)[column]);
		if (parsed === INVALID) return undefined;
		result[column] = parsed;
	}
	return Object.freeze(result) as T;
}

const requestValid = (row: PostgresGovernanceRequestRow) =>
	row.created_at < row.deadline &&
	row.updated_at >= row.created_at &&
	(row.status === "refused") === (row.refusal_code !== null);

/* ------------------------------------------------------------------------------------------ */
/* Clock                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export class PostgresGovernanceClockUnavailableError extends Error {
	constructor() {
		super("Governance authority clock unavailable");
		this.name = "PostgresGovernanceClockUnavailableError";
	}
}

/** `clock_timestamp()` (never transaction-start `now()`), floored to milliseconds. */
const CLOCK_SQL =
	"SELECT floor(extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint::text AS now_ms";

/* ------------------------------------------------------------------------------------------ */
/* Session                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const TRANSITIONS: Readonly<
	Record<PostgresGovernanceRequestState, readonly PostgresGovernanceRequestState[]>
> = Object.freeze({
	open: Object.freeze(["sealed", "cancelled", "rejected", "refused", "void"] as const),
	sealed: Object.freeze(["applied", "void", "refused", "rejected"] as const),
	applied: Object.freeze([]),
	void: Object.freeze([]),
	cancelled: Object.freeze([]),
	rejected: Object.freeze([]),
	refused: Object.freeze([]),
});

export type PostgresGovernanceInsertRequest =
	| { readonly status: "inserted"; readonly row: PostgresGovernanceRequestRow }
	| { readonly status: "conflict" };
export type PostgresGovernanceTransition =
	| { readonly status: "updated"; readonly row: PostgresGovernanceRequestRow }
	| { readonly status: "conflict" };
export type PostgresGovernanceInsertApproval =
	| { readonly status: "inserted"; readonly row: PostgresGovernanceApprovalRow }
	| { readonly status: "duplicate" }
	| { readonly status: "request_mismatch" };
export type PostgresGovernanceInsertConsent =
	| { readonly status: "inserted"; readonly row: PostgresGovernanceConsentRow }
	| { readonly status: "duplicate" }
	| { readonly status: "request_mismatch" };
export type PostgresGovernanceInvalidateConsent =
	/** Marker written AND the request refused `OWNER_CONSENT_MISMATCH`, in this one transaction. */
	| { readonly status: "invalidated"; readonly request: PostgresGovernanceRequestRow }
	| { readonly status: "already_invalidated"; readonly reason: PostgresGovernanceRefusalCode }
	| { readonly status: "absent" }
	| { readonly status: "request_terminal"; readonly state: PostgresGovernanceRequestState }
	| { readonly status: "unreadable" };
export type PostgresGovernanceInsertOutcome =
	| { readonly status: "inserted"; readonly row: PostgresGovernanceOutcomeRow }
	| { readonly status: "attempt_taken"; readonly winner: PostgresGovernanceOutcomeRow }
	| { readonly status: "receipt_exists"; readonly winner: PostgresGovernanceOutcomeRow }
	| { readonly status: "prior_attempt_not_void" }
	| { readonly status: "request_mismatch" }
	/** A receipt for a request whose owner consent carries an invalidation marker: never written. */
	| { readonly status: "consent_invalidated" };

export interface PostgresGovernanceStoreSession {
	/**
	 * At most `limit` request IDs of `tenantId` and `resourceType` strictly after `after`, ascending
	 * in byte (`COLLATE "C"`) order, optionally only those on `resourceId`. IDs only, no lock.
	 */
	readonly scanRequestIds: (input: {
		readonly tenantId: string;
		readonly resourceType: string;
		readonly after?: string;
		readonly limit: number;
		readonly resourceId?: string;
	}) => Promise<PostgresGovernanceRead<readonly string[]>>;
	readonly readRequest: (
		tenantId: string,
		requestId: string,
	) => Promise<PostgresGovernanceRead<PostgresGovernanceRequestRow>>;
	/** `SELECT ... FOR UPDATE`: the request row lock that serializes cancel, seal and claims. */
	readonly lockRequest: (
		tenantId: string,
		requestId: string,
	) => Promise<PostgresGovernanceRead<PostgresGovernanceRequestRow>>;
	readonly insertRequest: (
		row: Omit<
			PostgresGovernanceRequestRow,
			"status" | "refusal_code" | "cas_revision" | "updated_at" | "created_at"
		>,
	) => Promise<PostgresGovernanceInsertRequest>;
	readonly transitionRequest: (input: {
		readonly tenantId: string;
		readonly requestId: string;
		readonly expectedRevision: number;
		readonly to: PostgresGovernanceRequestState;
		readonly refusalCode?: PostgresGovernanceRefusalCode;
	}) => Promise<PostgresGovernanceTransition>;
	readonly readApprovals: (
		tenantId: string,
		requestId: string,
		lock?: boolean,
	) => Promise<PostgresGovernanceRead<readonly PostgresGovernanceApprovalRow[]>>;
	readonly insertApproval: (
		row: Omit<PostgresGovernanceApprovalRow, "recorded_at">,
	) => Promise<PostgresGovernanceInsertApproval>;
	readonly readOwnerConsent: (
		tenantId: string,
		requestId: string,
		lock?: boolean,
	) => Promise<PostgresGovernanceRead<PostgresGovernanceStoredConsent>>;
	readonly insertOwnerConsent: (
		row: Omit<PostgresGovernanceConsentRow, "created_at">,
	) => Promise<PostgresGovernanceInsertConsent>;
	/**
	 * Terminal, indivisible invalidation in this SERIALIZABLE transaction: locks the request row then
	 * the consent row (R6 request → consent order), writes the write-once marker and moves an `open`
	 * or `sealed` request to `refused` with the selected refusal code; both commit or neither does. The
	 * marker is never cleared or overwritten and no binding column is touched. Independently,
	 * `transitionRequest` refuses `sealed`/`applied` and `insertOutcome` refuses a receipt while any
	 * marker exists, so a concurrent stale seal loses (row conflict or serialization failure).
	 */
	readonly invalidateOwnerConsent: (
		tenantId: string,
		requestId: string,
		reason: PostgresGovernanceRefusalCode,
		refusalCode?: PostgresGovernanceRefusalCode,
	) => Promise<PostgresGovernanceInvalidateConsent>;
	readonly readOutcomes: (
		tenantId: string,
		executionKey: string,
		lock?: boolean,
	) => Promise<PostgresGovernanceRead<readonly PostgresGovernanceOutcomeRow[]>>;
	readonly insertOutcome: (
		row: PostgresGovernanceOutcomeRow,
	) => Promise<PostgresGovernanceInsertOutcome>;
	/** A fresh `clock_timestamp()` reading, never earlier than this session's previous one. */
	readonly sealInstant: () => Promise<number>;
}

/**
 * Open a persistence session on a REGISTERED SERIALIZABLE transaction (one created by
 * `withSerializableRetry`/`withSerializableTransaction`), after verifying the live isolation and
 * admitting the exact governance schema through read-only catalog checks.
 */
export async function openPostgresGovernanceStoreSession(
	transaction: SerializablePostgresTransaction,
	options: PostgresGovernanceOptions,
): Promise<PostgresGovernanceStoreSession> {
	assertSerializableTransactionRegistered(transaction);
	await assertSerializableIsolation(transaction);
	await assertPostgresGovernanceRuntime(transaction, options);
	const session = createSession(
		transaction,
		options.schema,
		postgresGovernanceTableNames(options.tablePrefix),
	);
	// The transaction-start reading: later readings in this session may not precede it.
	await session.sealInstant();
	return session;
}

function createSession(
	tx: ParameterizedSqlExecutor,
	schema: string,
	t: PostgresGovernanceTableNames,
): PostgresGovernanceStoreSession {
	const q = (name: string) => quoteIdentifier([schema, name]);
	const query = (sql: string, values: readonly SqlValue[] = []) => tx.query(sql, values);
	const params = (count: number, start = 1) =>
		Array.from({ length: count }, (_, index) => `$${start + index}`).join(", ");
	const select = (codec: Codec) =>
		Object.keys(codec)
			.map((column) =>
				[
					"threshold",
					"deadline",
					"created_at",
					"cas_revision",
					"updated_at",
					"recorded_at",
					"attempt",
				].includes(column)
					? `${column}::text AS ${column}`
					: column,
			)
			.join(", ");
	let last: number | undefined;

	async function sealInstant(): Promise<number> {
		let rows: readonly Record<string, unknown>[];
		try {
			rows = (await query(CLOCK_SQL)).rows;
		} catch {
			throw new PostgresGovernanceClockUnavailableError();
		}
		const value = int(0, MAX_SAFE)(rows[0]?.now_ms);
		if (value === INVALID || (last !== undefined && (value as number) < last))
			throw new PostgresGovernanceClockUnavailableError();
		last = value as number;
		return last;
	}

	const readRequestWith = (lock: boolean) =>
		async function (
			tenantId: string,
			requestId: string,
		): Promise<PostgresGovernanceRead<PostgresGovernanceRequestRow>> {
			const rows = (
				await query(
					`SELECT ${select(REQUEST_CODEC)} FROM ${q(t.request)} WHERE tenant_id = $1 AND request_id = $2${lock ? " FOR UPDATE" : ""}`,
					[tenantId, requestId],
				)
			).rows;
			if (rows.length === 0) return Object.freeze({ status: "absent" });
			const row = decode<PostgresGovernanceRequestRow>(REQUEST_CODEC, rows[0]);
			return row && requestValid(row)
				? Object.freeze({ status: "present", row })
				: Object.freeze({ status: "unreadable" });
		};

	async function clockForRequest(tenantId: string, requestId: string): Promise<number> {
		const at = await sealInstant();
		const request = await readRequestWith(false)(tenantId, requestId);
		if (request.status !== "present") return at;
		if (at < request.row.created_at || at < request.row.updated_at)
			throw new PostgresGovernanceClockUnavailableError();
		return at;
	}

	const outcomeRows = async (tenantId: string, executionKey: string, lock = true) =>
		(
			await query(
				// `select()` projects `attempt::text AS attempt` for exact decoding; a bare `ORDER BY
				// attempt` would bind to that text alias and sort 0, 1, 10, 11, 2, ... Order by the
				// base integer column through the table alias instead.
				`SELECT ${select(OUTCOME_CODEC)} FROM ${q(t.outcome)} o WHERE o.tenant_id = $1 AND o.execution_key = $2 ORDER BY o.attempt ASC${lock ? " FOR UPDATE" : ""}`,
				[tenantId, executionKey],
			)
		).rows;

	const values = (codec: Codec, row: Record<string, unknown>) =>
		Object.keys(codec).map((column) => row[column] as SqlValue);

	const session: PostgresGovernanceStoreSession = {
		async scanRequestIds(input) {
			if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000)
				return Object.freeze({ status: "unreadable" });
			const parameters: SqlValue[] = [input.tenantId, input.resourceType];
			let where = "tenant_id = $1 AND resource_type = $2";
			if (input.after !== undefined) {
				parameters.push(input.after);
				where += ` AND request_id COLLATE "C" > $${parameters.length} COLLATE "C"`;
			}
			if (input.resourceId !== undefined) {
				parameters.push(input.resourceId);
				where += ` AND resource_id = $${parameters.length}`;
			}
			parameters.push(input.limit);
			const rows = (
				await query(
					`SELECT request_id FROM ${q(t.request)} WHERE ${where} ORDER BY request_id COLLATE "C" ASC LIMIT $${parameters.length}`,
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
		readRequest: readRequestWith(false),
		lockRequest: readRequestWith(true),

		async insertRequest(row) {
			const at = await sealInstant();
			const full = {
				...row,
				created_at: at,
				status: "open",
				refusal_code: null,
				cas_revision: 0,
				updated_at: at,
			};
			if (!decode<PostgresGovernanceRequestRow>(REQUEST_CODEC, full) || !(at < row.deadline))
				throw new TypeError("governance store: malformed request row");
			const columns = Object.keys(REQUEST_CODEC);
			const inserted = (
				await query(
					`INSERT INTO ${q(t.request)} (${columns.join(", ")}) VALUES (${params(columns.length)})
 ON CONFLICT DO NOTHING RETURNING ${select(REQUEST_CODEC)}`,
					values(REQUEST_CODEC, full),
				)
			).rows;
			const decoded = decode<PostgresGovernanceRequestRow>(REQUEST_CODEC, inserted[0]);
			return decoded
				? Object.freeze({ status: "inserted", row: decoded })
				: Object.freeze({ status: "conflict" });
		},

		async transitionRequest({ tenantId, requestId, expectedRevision, to, refusalCode }) {
			if (oneOf(POSTGRES_GOVERNANCE_REQUEST_STATES)(to) === INVALID)
				throw new TypeError("governance store: malformed transition");
			if (int(0, MAX_SAFE)(expectedRevision) === INVALID)
				throw new TypeError("governance store: malformed transition");
			if ((to === "refused") !== (refusalCode !== undefined))
				throw new TypeError("governance store: refusal code must accompany exactly refused");
			if (
				refusalCode !== undefined &&
				oneOf(POSTGRES_GOVERNANCE_REFUSAL_CODES)(refusalCode) === INVALID
			)
				throw new TypeError("governance store: unknown refusal code");
			const from = (Object.keys(TRANSITIONS) as PostgresGovernanceRequestState[]).filter((state) =>
				TRANSITIONS[state].includes(to),
			);
			if (from.length === 0) return Object.freeze({ status: "conflict" });
			const at = await clockForRequest(tenantId, requestId);
			// A consent invalidation marker permanently blocks progression to sealed or applied.
			const progresses = to === "sealed" || to === "applied";
			const rows = (
				await query(
					`UPDATE ${q(t.request)} SET status = $1, refusal_code = $2, cas_revision = cas_revision + 1, updated_at = greatest(updated_at, $3::bigint)
 WHERE tenant_id = $4 AND request_id = $5 AND cas_revision = $6 AND status = ANY($7::text[])${
		progresses
			? ` AND NOT EXISTS (SELECT 1 FROM ${q(t.consent)} c WHERE c.tenant_id = $4 AND c.request_id = $5 AND c.invalidation_reason IS NOT NULL)`
			: ""
 }
 RETURNING ${select(REQUEST_CODEC)}`,
					[
						to,
						refusalCode ?? null,
						String(at),
						tenantId,
						requestId,
						String(expectedRevision),
						from,
					],
				)
			).rows;
			const row = decode<PostgresGovernanceRequestRow>(REQUEST_CODEC, rows[0]);
			return row
				? Object.freeze({ status: "updated", row })
				: Object.freeze({ status: "conflict" });
		},

		async readApprovals(tenantId, requestId, lock = false) {
			const rows = (
				await query(
					// Base bigint column, not the `recorded_at::text` output alias (see outcome ordering).
					`SELECT ${select(APPROVAL_CODEC)} FROM ${q(t.approval)} a WHERE a.tenant_id = $1 AND a.request_id = $2 ORDER BY a.recorded_at ASC, a.approver_type ASC, a.approver_id ASC${lock ? " FOR UPDATE" : ""}`,
					[tenantId, requestId],
				)
			).rows;
			const decoded = rows.map((row) => decode<PostgresGovernanceApprovalRow>(APPROVAL_CODEC, row));
			if (decoded.some((row) => row === undefined)) return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze(decoded as PostgresGovernanceApprovalRow[]),
			});
		},

		async insertApproval(row) {
			const full = { ...row, recorded_at: await clockForRequest(row.tenant_id, row.request_id) };
			if (!decode<PostgresGovernanceApprovalRow>(APPROVAL_CODEC, full))
				throw new TypeError("governance store: malformed approval row");
			const columns = Object.keys(APPROVAL_CODEC);
			const inserted = (
				await query(
					`INSERT INTO ${q(t.approval)} (${columns.join(", ")})
 SELECT ${columns.map((column, index) => `$${index + 1}::${column === "recorded_at" ? "bigint" : "text"}`).join(", ")}
 WHERE EXISTS (SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = $1 AND r.request_id = $2 AND r.status = 'open'
  AND r.payload_digest = $6 AND ${PAIR_COLUMNS.map((column) => `r.${column} = $${columns.indexOf(column) + 1}`).join(" AND ")}
  AND NOT (r.requester_type = $3 AND r.requester_id = $4))
 ON CONFLICT DO NOTHING RETURNING ${select(APPROVAL_CODEC)}`,
					values(APPROVAL_CODEC, { ...full, recorded_at: String(full.recorded_at) }),
				)
			).rows;
			const decoded = decode<PostgresGovernanceApprovalRow>(APPROVAL_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			const existing = (
				await query(
					`SELECT 1 FROM ${q(t.approval)} WHERE tenant_id = $1 AND request_id = $2 AND approver_type = $3 AND approver_id = $4`,
					[full.tenant_id, full.request_id, full.approver_type, full.approver_id],
				)
			).rows;
			return Object.freeze({ status: existing.length ? "duplicate" : "request_mismatch" });
		},

		async readOwnerConsent(tenantId, requestId, lock = true) {
			const rows = (
				await query(
					`SELECT ${select(CONSENT_CODEC)}, invalidation_reason FROM ${q(t.consent)} WHERE tenant_id = $1 AND request_id = $2${lock ? " FOR UPDATE" : ""}`,
					[tenantId, requestId],
				)
			).rows;
			if (rows.length === 0) return Object.freeze({ status: "absent" });
			const { invalidation_reason: reason, ...binding } = rows[0] as Record<string, unknown>;
			const decoded = decode<PostgresGovernanceConsentRow>(CONSENT_CODEC, binding);
			if (!decoded || nullable(oneOf(POSTGRES_GOVERNANCE_REFUSAL_CODES))(reason) === INVALID)
				return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze({
					...decoded,
					invalidation_reason: reason as PostgresGovernanceRefusalCode | null,
				}),
			});
		},

		async insertOwnerConsent(row) {
			const full = { ...row, created_at: await sealInstant() };
			if (!decode<PostgresGovernanceConsentRow>(CONSENT_CODEC, full))
				throw new TypeError("governance store: malformed consent row");
			const columns = Object.keys(CONSENT_CODEC);
			const at = (column: string) => `$${columns.indexOf(column) + 1}`;
			const inserted = (
				await query(
					`INSERT INTO ${q(t.consent)} (${columns.join(", ")})
 SELECT ${columns.map((column, index) => `$${index + 1}::${column === "created_at" ? "bigint" : "text"}`).join(", ")}
 WHERE EXISTS (SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = ${at("tenant_id")} AND r.request_id = ${at("request_id")}
  AND r.status = 'open' AND r.command = 'transferOwnership' AND r.payload_digest = ${at("payload_digest")}
  AND r.resource_type = ${at("resource_type")} AND r.resource_id = ${at("resource_id")} AND r.resource_incarnation = ${at("resource_incarnation")}
  AND r.requester_type = ${at("owner_type")} AND r.requester_id = ${at("owner_id")}
  AND r.prior_witness_json::jsonb ->> 'kind' = 'ownership'
  AND r.prior_witness_json::jsonb -> 'owner' ->> 'type' = ${at("owner_type")}
  AND r.prior_witness_json::jsonb -> 'owner' ->> 'id' = ${at("owner_id")}
  AND r.prior_witness_json::jsonb ->> 'ownershipRevision' = ${at("ownership_revision")}
  AND ${PAIR_COLUMNS.map((column) => `r.${column} = ${at(column)}`).join(" AND ")}
  AND r.deadline > ${at("created_at")}::bigint)
 ON CONFLICT DO NOTHING RETURNING ${select(CONSENT_CODEC)}`,
					values(CONSENT_CODEC, { ...full, created_at: String(full.created_at) }),
				)
			).rows;
			const decoded = decode<PostgresGovernanceConsentRow>(CONSENT_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			const existing = (
				await query(`SELECT 1 FROM ${q(t.consent)} WHERE tenant_id = $1 AND request_id = $2`, [
					full.tenant_id,
					full.request_id,
				])
			).rows;
			return Object.freeze({ status: existing.length ? "duplicate" : "request_mismatch" });
		},

		async invalidateOwnerConsent(
			tenantId,
			requestId,
			reason,
			refusalCode = "OWNER_CONSENT_MISMATCH",
		) {
			if (oneOf(POSTGRES_GOVERNANCE_REFUSAL_CODES)(reason) === INVALID)
				throw new TypeError("governance store: unknown invalidation reason");
			// R6 order: request row lock first, then the consent row.
			const request = await session.lockRequest(tenantId, requestId);
			const consent = (
				await query(
					`SELECT invalidation_reason FROM ${q(t.consent)} WHERE tenant_id = $1 AND request_id = $2 FOR UPDATE`,
					[tenantId, requestId],
				)
			).rows;
			if (consent.length === 0) return Object.freeze({ status: "absent" });
			const prior = consent[0]?.invalidation_reason;
			if (prior !== null) {
				const parsed = oneOf(POSTGRES_GOVERNANCE_REFUSAL_CODES)(prior);
				if (parsed === INVALID) return Object.freeze({ status: "unreadable" });
				return Object.freeze({
					status: "already_invalidated",
					reason: parsed as PostgresGovernanceRefusalCode,
				});
			}
			if (request.status !== "present") return Object.freeze({ status: "unreadable" });
			if (request.row.status !== "open" && request.row.status !== "sealed")
				return Object.freeze({ status: "request_terminal", state: request.row.status });
			const marked = (
				await query(
					`UPDATE ${q(t.consent)} SET invalidation_reason = $1 WHERE tenant_id = $2 AND request_id = $3 AND invalidation_reason IS NULL RETURNING 1`,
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
			// Both rows are locked FOR UPDATE, so neither can fail; if one did, throw so BOTH roll back.
			if (marked.length !== 1 || refused.status !== "updated")
				throw new TypeError("governance store: consent invalidation was not indivisible");
			return Object.freeze({ status: "invalidated", request: refused.row });
		},

		async readOutcomes(tenantId, executionKey, lock = true) {
			const decoded = (await outcomeRows(tenantId, executionKey, lock)).map((row) =>
				decode<PostgresGovernanceOutcomeRow>(OUTCOME_CODEC, row),
			);
			if (decoded.some((row) => row === undefined)) return Object.freeze({ status: "unreadable" });
			return Object.freeze({
				status: "present",
				row: Object.freeze(decoded as PostgresGovernanceOutcomeRow[]),
			});
		},

		async insertOutcome(row) {
			if (!decode<PostgresGovernanceOutcomeRow>(OUTCOME_CODEC, row))
				throw new TypeError("governance store: malformed outcome row");
			const columns = Object.keys(OUTCOME_CODEC);
			// Receipt and void race on the same (execution_key, attempt) key. Under SERIALIZABLE, a
			// conflicting row committed after this snapshot raises a serialization failure, so the
			// retried transaction re-reads the winner; ON CONFLICT never hides an invisible winner.
			const inserted = (
				await query(
					`INSERT INTO ${q(t.outcome)} (${columns.join(", ")})
 SELECT $1::text, $2::text, $3::integer, $4::text, $5::text, $6::text
 WHERE EXISTS (SELECT 1 FROM ${q(t.request)} r WHERE r.tenant_id = $1 AND r.request_id = $5 AND r.execution_key = $2 AND r.payload_digest = $6)
  AND ($3::integer = 0 OR EXISTS (SELECT 1 FROM ${q(t.outcome)} o WHERE o.tenant_id = $1 AND o.execution_key = $2 AND o.attempt = $3::integer - 1 AND o.kind = 'void'))
  AND ($4::text <> 'receipt' OR NOT EXISTS (SELECT 1 FROM ${q(t.consent)} c WHERE c.tenant_id = $1 AND c.request_id = $5 AND c.invalidation_reason IS NOT NULL))
 ON CONFLICT DO NOTHING RETURNING ${select(OUTCOME_CODEC)}`,
					values(OUTCOME_CODEC, row as unknown as Record<string, unknown>),
				)
			).rows;
			const decoded = decode<PostgresGovernanceOutcomeRow>(OUTCOME_CODEC, inserted[0]);
			if (decoded) return Object.freeze({ status: "inserted", row: decoded });
			const existing = (await outcomeRows(row.tenant_id, row.execution_key)).map((candidate) =>
				decode<PostgresGovernanceOutcomeRow>(OUTCOME_CODEC, candidate),
			);
			const same = existing.find((candidate) => candidate?.attempt === row.attempt);
			if (same) return Object.freeze({ status: "attempt_taken", winner: same });
			const receipt = existing.find((candidate) => candidate?.kind === "receipt");
			if (row.kind === "receipt" && receipt)
				return Object.freeze({ status: "receipt_exists", winner: receipt });
			if (row.kind === "receipt") {
				const invalidated = (
					await query(
						`SELECT 1 FROM ${q(t.consent)} WHERE tenant_id = $1 AND request_id = $2 AND invalidation_reason IS NOT NULL`,
						[row.tenant_id, row.request_id],
					)
				).rows;
				if (invalidated.length) return Object.freeze({ status: "consent_invalidated" });
			}
			const request = (
				await query(
					`SELECT 1 FROM ${q(t.request)} WHERE tenant_id = $1 AND request_id = $2 AND execution_key = $3 AND payload_digest = $4`,
					[row.tenant_id, row.request_id, row.execution_key, row.payload_digest],
				)
			).rows;
			return Object.freeze({
				status: request.length ? "prior_attempt_not_void" : "request_mismatch",
			});
		},

		sealInstant,
	};
	return Object.freeze(session);
}

/* ------------------------------------------------------------------------------------------ */
/* Restore admission gate and expiry resolver                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface PostgresGovernanceAdmissionGate {
	readonly admit: (tenantId: string) => Promise<{ readonly epoch: string } | "pending">;
}

export type PostgresGovernanceAdmitted<T> =
	| { readonly status: "admitted"; readonly value: T }
	| { readonly status: "restore_admission_pending" };

const PENDING = Object.freeze({ status: "restore_admission_pending" } as const);

/**
 * Run `read` only after the external gate admits the tenant AND the locked request row's restore
 * epoch equals the admitted epoch. No outcome row is read otherwise, not even a committed receipt.
 */
export async function admitPostgresGovernanceRequest<T>(
	gate: PostgresGovernanceAdmissionGate,
	session: PostgresGovernanceStoreSession,
	tenantId: string,
	requestId: string,
	read: (request: PostgresGovernanceRequestRow) => Promise<T>,
	discovery?: { readonly request?: boolean },
): Promise<PostgresGovernanceAdmitted<T> | { readonly status: "absent" | "unreadable" }> {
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
		id(admitted.epoch) === INVALID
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

export type PostgresGovernanceExpiryResolution =
	| { readonly status: "restore_admission_pending" }
	| { readonly status: "absent" | "unreadable" }
	| { readonly status: "not_expired" }
	| { readonly status: "terminal_without_outcome"; readonly state: PostgresGovernanceRequestState }
	| { readonly status: "receipt"; readonly outcome: PostgresGovernanceOutcomeRow }
	| {
			readonly status: "void";
			readonly outcome: PostgresGovernanceOutcomeRow;
			readonly wrote: boolean;
	  };

/**
 * The expiry resolver: its OWN fresh SERIALIZABLE transaction (retried on serialization failure,
 * which is how a loser re-reads the winner), external epoch admission before any outcome read,
 * the request row locked `FOR UPDATE`, and after the `clock_timestamp()` deadline a void at the
 * current attempt if no outcome exists there. It never calls an effect and never writes a receipt.
 */
export function resolvePostgresGovernanceExpiry(
	executor: ParameterizedSqlExecutor,
	options: PostgresGovernanceOptions & {
		readonly gate: PostgresGovernanceAdmissionGate;
		readonly tenantId: string;
		readonly requestId: string;
	},
): Promise<PostgresGovernanceExpiryResolution> {
	return withSerializableRetry(executor, async (tx) => {
		const session = await openPostgresGovernanceStoreSession(tx, options);
		const result = await admitPostgresGovernanceRequest(
			options.gate,
			session,
			options.tenantId,
			options.requestId,
			async (request): Promise<PostgresGovernanceExpiryResolution> => {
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
					throw new PostgresGovernanceClockUnavailableError();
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
				if (inserted.status !== "inserted")
					// Rows were read FOR UPDATE in this snapshot; a visible winner would have been seen.
					throw new TypeError(`governance store: expiry void refused (${inserted.status})`);
				const moved = await session.transitionRequest({
					tenantId: request.tenant_id,
					requestId: request.request_id,
					expectedRevision: request.cas_revision,
					to: "void",
				});
				if (moved.status !== "updated")
					throw new TypeError("governance store: expiry void lost its request revision");
				return Object.freeze({ status: "void", outcome: inserted.row, wrote: true });
			},
		);
		return result.status === "admitted" ? result.value : result;
	});
}
