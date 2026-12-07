import {
	canonicalValueJson,
	snapshotDecisionEvent,
	type DecisionEvent,
	type DecisionEventSink,
} from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import type { DelegationGrantSession } from "./delegated-grant-service.js";
import { AuditUnavailableError } from "./errors.js";

export interface DecisionEventCursor {
	readonly evaluatedAt: number;
	readonly decisionId: string;
}
export interface DecisionEventQuery {
	readonly tenantId: string;
	readonly since?: number;
	readonly until?: number;
	readonly limit: number;
	readonly cursor?: DecisionEventCursor;
}
export interface DecisionEventStore extends DecisionEventSink {
	read(query: DecisionEventQuery): Promise<readonly DecisionEvent[]>;
	pruneDecisionEvents(input: { readonly olderThan: number }): Promise<number>;
}
export interface DecisionEventSession {
	append(event: DecisionEvent): Promise<void>;
}
const sessions = new WeakMap<DelegationGrantSession, DecisionEventSession>();
const rollbackCallbacks = new WeakMap<DelegationGrantSession, (error: unknown) => void>();
export function bindGrantRollback(
	session: DelegationGrantSession,
	rollback: (error: unknown) => void,
) {
	rollbackCallbacks.set(session, rollback);
}
export function rollbackDecisionSession(session: DelegationGrantSession, error: unknown) {
	try {
		rollbackCallbacks.get(session)?.(error);
	} catch {
		// An externally owned transaction has no registered rollback-only state.
	}
}
export function bindDecisionSession(
	session: DelegationGrantSession,
	evidence: DecisionEventSession,
	rollback: (error: unknown) => void,
) {
	bindGrantRollback(session, rollback);
	sessions.set(session, evidence);
	return session;
}
export function isDecisionSession(session: DelegationGrantSession, evidence: DecisionEventSession) {
	return sessions.get(session) === evidence && evidence !== undefined;
}
export interface EventSql {
	query(
		sql: string,
		params?: readonly (string | number | null)[],
	): Promise<{
		readonly rows: readonly Readonly<Record<string, unknown>>[];
		readonly rowCount: number;
	}>;
}
const columns = [
	"tenant_id",
	"decision_id",
	"evaluated_at",
	"surface",
	"guarantee",
	"actor_type",
	"actor_id",
	"credential_id",
	"subject_type",
	"subject_id",
	"operation",
	"resource_type",
	"resource_id",
	"outcome",
	"code",
	"payload",
	"created_at",
] as const;
function epoch(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
export function decisionEventSql(table: string, postgres: boolean, clock: string) {
	const marker = (n: number) => (postgres ? `$${n}` : "?");
	async function append(tx: EventSql, value: DecisionEvent) {
		const e = snapshotDecisionEvent(value);
		const payload = canonicalValueJson(e);
		const params = [
			e.tenantId,
			e.decisionId,
			e.evaluatedAt,
			e.surface,
			e.guarantee,
			e.actor.type,
			e.actor.id,
			e.credentialId ?? null,
			e.subject?.type ?? null,
			e.subject?.id ?? null,
			e.operation,
			e.resource?.type ?? null,
			e.resource?.id ?? null,
			e.outcome,
			e.code,
			payload,
		];
		const inserted = await tx.query(
			`INSERT INTO ${table} (${columns.join(",")}) VALUES (${params.map((_, i) => marker(i + 1)).join(",")},${clock}) ON CONFLICT (tenant_id,decision_id) DO NOTHING RETURNING decision_id`,
			params,
		);
		if (inserted.rows.length === 0) {
			const stored = await tx.query(
				`SELECT payload FROM ${table} WHERE tenant_id=${marker(1)} AND decision_id=${marker(2)}`,
				[e.tenantId, e.decisionId],
			);
			if (stored.rows.length !== 1 || stored.rows[0]?.payload !== payload)
				throw new AuditUnavailableError();
		}
	}
	function store(
		transaction: <T>(fn: (tx: EventSql) => Promise<T>) => Promise<T>,
	): DecisionEventStore {
		return {
			async append(value, { signal }) {
				const event = snapshotDecisionEvent(value);
				await transaction(async (tx) => {
					signal.throwIfAborted();
					await append(tx, event);
					signal.throwIfAborted();
				});
			},
			async read({ tenantId, since = 0, until, limit, cursor }) {
				if (
					!validOpaqueId(tenantId) ||
					!epoch(since) ||
					(until !== undefined && !epoch(until)) ||
					!Number.isInteger(limit) ||
					limit < 1 ||
					limit > 200
				)
					throw new TypeError("Invalid decision event query");
				const params: (string | number)[] = [tenantId, since];
				const bind = (v: number | string) => marker(params.push(v));
				const where = [`tenant_id=${marker(1)}`, `evaluated_at>=${marker(2)}`];
				if (until !== undefined) where.push(`evaluated_at<${bind(until)}`);
				if (cursor !== undefined) {
					const { evaluatedAt, decisionId } = cursor;
					if (
						!epoch(evaluatedAt) ||
						typeof decisionId !== "string" ||
						!/^[0-9a-f]{32}$/.test(decisionId)
					)
						throw new TypeError("Invalid decision event cursor");
					where.push(`(evaluated_at,decision_id)>(${bind(evaluatedAt)},${bind(decisionId)})`);
				}
				const sql = `SELECT payload FROM ${table} WHERE ${where.join(" AND ")} ORDER BY evaluated_at,decision_id LIMIT ${bind(limit)}`;
				return transaction(async (tx) =>
					Object.freeze(
						(await tx.query(sql, params)).rows.map((row) => {
							if (typeof row.payload !== "string") throw new AuditUnavailableError();
							const event = snapshotDecisionEvent(JSON.parse(row.payload));
							if (event.tenantId !== tenantId) throw new AuditUnavailableError();
							return event;
						}),
					),
				);
			},
			async pruneDecisionEvents({ olderThan }) {
				if (!epoch(olderThan)) throw new TypeError("Invalid decision event retention cutoff");
				return transaction(
					async (tx) =>
						(await tx.query(`DELETE FROM ${table} WHERE evaluated_at<${marker(1)}`, [olderThan]))
							.rowCount,
				);
			},
		};
	}
	return { append, store };
}
