import { type DecisionEventStore } from "@rolebook/sharing";
import {
	ConsistencyUnavailableError,
	type DelegationAuditEvent,
	type DelegationGrantRow,
	type DelegationGrantSession,
	type DelegationGrantPageQuery,
} from "@rolebook/sharing";
/**
 * ROLEBOOK-76 SQLite persistence for delegated grants, outcomes and grant audit; twin of the
 * PostgreSQL store. Plain persistence only: every semantic decision is made by the shared Sharing
 * modules.
 *
 * Every session is bound to ONE registered `BEGIN IMMEDIATE` transaction on a writable connection
 * (foreign keys enforced, WAL), so the whole database write lock serializes every grant writer and
 * resolver; row-level `FOR SHARE`/`FOR UPDATE` have no SQLite equivalent and are not needed. The
 * seal clock is SQLite's own millisecond clock read per statement; a regression is unavailable.
 */
import {
	strictDelegatedCheck,
	delegatedCheckWithTelemetry,
	type TelemetryCheckAdapter,
	type StrictCheckAdapter,
	bindDecisionSession,
	decisionEventSql,
} from "@rolebook/sharing/internal/delegation";
import type {
	DelegatedOutcomeRow,
	DelegatedOutcomeSession,
} from "@rolebook/sharing/internal/delegation";
import { SQLITE_CLOCK_MS } from "./authorization-clock.js";
import { assertWritableConnection } from "./connection.js";
import {
	admitSqliteDelegationSchema,
	inspectDecisionEvents,
	sqliteDelegationTables,
	type SqliteDelegationTableNames,
} from "./delegation-migrations.js";
import { quoteIdentifier } from "./schema.js";
import {
	assertImmediateTransactionRegistered,
	markImmediateTransactionRollbackOnly,
	withImmediateRetry,
	type ParameterizedSqliteExecutor,
	type ImmediateSqliteTransaction,
	type SqlRow,
} from "./sql.js";

export interface SqliteDelegationStoreOptions {
	readonly tablePrefix: string;
	readonly executor?: ParameterizedSqliteExecutor;
}

export interface SqliteDelegationStore
	extends
		StrictCheckAdapter<ImmediateSqliteTransaction>,
		TelemetryCheckAdapter<ImmediateSqliteTransaction> {
	readonly decisionEvents: DecisionEventStore;
	readonly tables: SqliteDelegationTableNames;
	/** Grant persistence bound to one registered IMMEDIATE transaction on a writable connection. */
	grantSession(tx: ImmediateSqliteTransaction): Promise<DelegationGrantSession>;
	/** Outcome persistence; receipt and void compete for the same `(lookup_key, 0)` key. */
	outcomeSession(tx: ImmediateSqliteTransaction): Promise<DelegatedOutcomeSession>;
}

/** Strict integer decode; anything not an exact safe integer becomes NaN so decoders refuse it. */
export function integer(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value === "number") return Number.isSafeInteger(value) ? value : Number.NaN;
	if (typeof value === "bigint")
		return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
			? Number(value)
			: Number.NaN;
	return Number.NaN;
}

const GRANT_SELECT = `tenant_id, id, incarnation, root_id, parent_id, root_subject_type, root_subject_id,
 issuer_type, issuer_id, delegate_type, delegate_id, audience, bounds, not_before, expires_at,
 max_onward_hops, depth, revision, revoked_at, created_at`;

function grantRow(row: SqlRow): DelegationGrantRow {
	return {
		tenantId: row.tenant_id as string,
		id: row.id as string,
		incarnation: row.incarnation as string,
		rootId: row.root_id as string,
		parentId: row.parent_id as string | null,
		rootSubjectType: row.root_subject_type as string,
		rootSubjectId: row.root_subject_id as string,
		issuerType: row.issuer_type as string,
		issuerId: row.issuer_id as string,
		delegateType: row.delegate_type as string,
		delegateId: row.delegate_id as string,
		audience: row.audience as string,
		bounds: row.bounds as string,
		notBefore: integer(row.not_before) as number,
		expiresAt: integer(row.expires_at) as number,
		maxOnwardHops: integer(row.max_onward_hops),
		depth: integer(row.depth) as number,
		revision: integer(row.revision) as number,
		revokedAt: integer(row.revoked_at),
		createdAt: integer(row.created_at) as number,
	};
}

const OUTCOME_SELECT = `lookup_key, attempt, tenant_id, actor_type, actor_id, subject_type, subject_id,
 mode, profile, intent_digest, kind, authority_epoch, receipt, witness, effect_deadline, recorded_at`;

function outcomeRow(row: SqlRow): Record<string, unknown> {
	return {
		lookupKey: row.lookup_key,
		attempt: integer(row.attempt),
		tenantId: row.tenant_id,
		actorType: row.actor_type,
		actorId: row.actor_id,
		subjectType: row.subject_type,
		subjectId: row.subject_id,
		mode: row.mode,
		profile: row.profile,
		intentDigest: row.intent_digest,
		kind: row.kind,
		authorityEpoch: row.authority_epoch,
		receipt: row.receipt,
		witness: row.witness,
		effectDeadline: integer(row.effect_deadline),
		recordedAt: integer(row.recorded_at),
	};
}

const MAX_LOCKED_CHAIN = 2;

/**
 * Attempt-wide clock state keyed by the registered transaction object (`withImmediateRetry` makes
 * a fresh one per attempt): grant and outcome sessions on one attempt share one monotonic floor.
 */
const attemptClocks = new WeakMap<ImmediateSqliteTransaction, { last: number }>();

function sealClock(tx: ImmediateSqliteTransaction): () => Promise<number> {
	let state = attemptClocks.get(tx);
	if (!state) {
		state = { last: Number.NEGATIVE_INFINITY };
		attemptClocks.set(tx, state);
	}
	const clock = state;
	return async () => {
		const rows = (await tx.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`)).rows;
		const now = rows.length === 1 ? integer(rows[0]?.now_ms) : Number.NaN;
		if (now === null || !Number.isSafeInteger(now) || now < 0 || now < clock.last) {
			// Poison the attempt: nothing may seal after a regression was observed.
			clock.last = Number.POSITIVE_INFINITY;
			throw new ConsistencyUnavailableError("dependency_unavailable");
		}
		clock.last = now;
		return now;
	};
}

/**
 * Per-transaction admission on this connection: registered IMMEDIATE transaction, foreign keys
 * enforced, WAL, and the exact delegation schema with no main/TEMP trigger and no TEMP shadow
 * (NOCASE). Run once per attempt and shared by its sessions.
 */
// Keyed by attempt AND table family: admitting prefix `a` never vouches for prefix `b` on the
// same transaction. Each prefix runs its own exact main/TEMP admission once per attempt.
const admissions = new WeakMap<ImmediateSqliteTransaction, Map<string, Promise<void>>>();
function admit(tx: ImmediateSqliteTransaction, tablePrefix: string): Promise<void> {
	assertImmediateTransactionRegistered(tx);
	let families = admissions.get(tx);
	if (!families) {
		families = new Map();
		admissions.set(tx, families);
	}
	let pending = families.get(tablePrefix);
	if (!pending) {
		pending = (async () => {
			await assertWritableConnection(tx);
			let state: string;
			try {
				state = await admitSqliteDelegationSchema(tx, tablePrefix);
			} catch {
				throw new ConsistencyUnavailableError("dependency_unavailable");
			}
			if (state !== "admitted") throw new ConsistencyUnavailableError("dependency_unavailable");
		})();
		families.set(tablePrefix, pending);
	}
	return pending;
}

function eventPersistence(options: SqliteDelegationStoreOptions) {
	const { tablePrefix } = options;
	const tables = sqliteDelegationTables(tablePrefix);
	const evidence = decisionEventSql(
		quoteIdentifier(["main", tables.decisionEvent]),
		false,
		SQLITE_CLOCK_MS,
	);

	const admit = async (tx: ImmediateSqliteTransaction) => {
		await assertWritableConnection(tx);
		if ((await inspectDecisionEvents(tx, tablePrefix)) !== "admitted")
			throw new ConsistencyUnavailableError("dependency_unavailable");
	};
	return {
		append: async (
			tx: ImmediateSqliteTransaction,
			value: Parameters<typeof evidence.append>[1],
		) => {
			await admit(tx);
			return evidence.append(tx, value);
		},
		store: (run: <T>(fn: (tx: ImmediateSqliteTransaction) => Promise<T>) => Promise<T>) =>
			evidence.store((fn) =>
				run(async (tx) => {
					await admit(tx);
					return fn(tx);
				}),
			),
	};
}
export function createSqliteDecisionEventStore(
	options: SqliteDelegationStoreOptions & { readonly executor: ParameterizedSqliteExecutor },
): DecisionEventStore {
	const executor = options.executor;
	return eventPersistence(options).store((fn) => withImmediateRetry(executor, fn));
}
export function createSqliteDelegationStore(
	options: SqliteDelegationStoreOptions,
): SqliteDelegationStore {
	// Captured once: admission and every statement use the same table family even if the caller
	// later mutates `options`.
	const tablePrefix = options.tablePrefix;
	const tables = sqliteDelegationTables(tablePrefix);
	// Always `main.`-qualified: a TEMP object can never be addressed by these statements.
	const grant = quoteIdentifier(["main", tables.grant]);
	const outcome = quoteIdentifier(["main", tables.outcome]);
	const writeIdempotency = quoteIdentifier(["main", tables.writeIdempotency]);
	const audit = quoteIdentifier(["main", tables.audit]);

	const executor = options.executor;
	const transaction = <T>(fn: (tx: ImmediateSqliteTransaction) => Promise<T>) => {
		if (!executor) throw new TypeError("Decision event store requires an executor");
		return withImmediateRetry(executor, async (tx) => {
			await admit(tx, tablePrefix);
			return fn(tx);
		});
	};
	const evidence = eventPersistence(options);
	const decisionEvents = evidence.store(transaction);
	const store: SqliteDelegationStore = {
		tables,
		decisionEvents,
		checkDelegatedWithTelemetry: delegatedCheckWithTelemetry(transaction, (tx) =>
			store.grantSession(tx),
		),
		checkDelegatedStrict: strictDelegatedCheck(transaction, (tx) => store.grantSession(tx)),

		/** Grant persistence bound to one registered IMMEDIATE transaction on a writable connection. */
		async grantSession(tx: ImmediateSqliteTransaction): Promise<DelegationGrantSession> {
			await admit(tx, tablePrefix);
			const sealInstant = sealClock(tx);
			const select = async (tenantId: string, id: string) => {
				const rows = (
					await tx.query(`SELECT ${GRANT_SELECT} FROM ${grant} WHERE tenant_id = ? AND id = ?`, [
						tenantId,
						id,
					])
				).rows;
				return rows.length === 1 ? grantRow(rows[0] as SqlRow) : undefined;
			};
			const decisionEvents = Object.freeze({
				append: async (event: Parameters<typeof evidence.append>[1]) => {
					assertImmediateTransactionRegistered(tx);
					return evidence.append(tx, event);
				},
			});
			return bindDecisionSession(
				Object.freeze<DelegationGrantSession>({
					decisionEvents,
					sealInstant,
					async listGrants({
						tenantId,
						audience,
						actor,
						after,
						includeInactive,
						role,
						includeExpired,
						includeRevoked,
						now,
						take,
					}: DelegationGrantPageQuery) {
						if (
							!Number.isInteger(take) ||
							take < 1 ||
							take > (role ? 201 : 101) ||
							typeof includeInactive !== "boolean"
						)
							throw new RangeError("Invalid grant page");
						const active = role
							? [
									includeRevoked ? "" : " AND revoked_at IS NULL",
									includeExpired ? "" : " AND expires_at > ?",
								].join("")
							: includeInactive
								? ""
								: " AND revoked_at IS NULL AND not_before <= ? AND expires_at > ?";
						const branch = (party: "root_subject" | "issuer") =>
							`SELECT * FROM (SELECT ${GRANT_SELECT} FROM ${grant}
					 WHERE tenant_id = ? AND audience = ? AND ${party}_type = ? AND ${party}_id = ?
					 AND id > ?${active} ORDER BY id ASC LIMIT ?)`;
						const values = [
							tenantId,
							audience,
							actor.type,
							actor.id,
							after,
							...(role ? (includeExpired ? [] : [now]) : includeInactive ? [] : [now, now]),
							take,
						];
						const rows = (
							await tx.query(
								role
									? branch(role === "issuer" ? "issuer" : "root_subject")
									: `${branch("root_subject")} UNION ${branch("issuer")} ORDER BY id ASC LIMIT ?`,
								role ? values : [...values, ...values, take],
							)
						).rows;
						return rows.map(grantRow);
					},
					async readWrite(key) {
						const result = await tx.query(
							`SELECT intent_digest, grant_id FROM ${writeIdempotency} WHERE tenant_id = ? AND actor_type = ? AND actor_id = ? AND op = ? AND idempotency_key = ?`,
							[key.tenantId, key.actor.type, key.actor.id, key.op, key.idempotencyKey],
						);
						const row = result.rows[0];
						return (
							row && { intentDigest: row.intent_digest as string, grantId: row.grant_id as string }
						);
					},
					async claimWrite(key, receipt, now) {
						const result = await tx.query(
							`INSERT INTO ${writeIdempotency} (tenant_id, actor_type, actor_id, op, idempotency_key, intent_digest, grant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, actor_type, actor_id, op, idempotency_key) DO NOTHING RETURNING grant_id`,
							[
								key.tenantId,
								key.actor.type,
								key.actor.id,
								key.op,
								key.idempotencyKey,
								receipt.intentDigest,
								receipt.grantId,
								now,
							],
						);
						return result.rows.length === 1;
					},
					readGrant: select,
					/** The IMMEDIATE write lock already excludes every other writer; order is preserved. */
					async lockGrants(
						tenantId: string,
						ids: readonly string[],
						mode: "share" | "update",
					): Promise<readonly unknown[]> {
						if (
							!Array.isArray(ids) ||
							ids.length === 0 ||
							ids.length > MAX_LOCKED_CHAIN ||
							(mode !== "share" && mode !== "update")
						)
							throw new ConsistencyUnavailableError("dependency_unavailable");
						const locked: unknown[] = [];
						for (const id of ids) locked.push(await select(tenantId, id));
						return Object.freeze(locked);
					},
					async insertGrant(row: DelegationGrantRow): Promise<void> {
						await tx.query(
							`INSERT INTO ${grant} (${GRANT_SELECT}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							[
								row.tenantId,
								row.id,
								row.incarnation,
								row.rootId,
								row.parentId,
								row.rootSubjectType,
								row.rootSubjectId,
								row.issuerType,
								row.issuerId,
								row.delegateType,
								row.delegateId,
								row.audience,
								row.bounds,
								row.notBefore,
								row.expiresAt,
								row.maxOnwardHops,
								row.depth,
								row.revision,
								row.revokedAt,
								row.createdAt,
							],
						);
					},
					/** Writes only the mutable columns; fixed relations and parties are never rewritten. */
					async updateGrant(row: DelegationGrantRow, expectedRevision: number): Promise<boolean> {
						if (row.revision !== expectedRevision + 1) return false;
						const rows = (
							await tx.query(
								`UPDATE ${grant} SET bounds = ?, not_before = ?, expires_at = ?, max_onward_hops = ?, revision = ?
 WHERE tenant_id = ? AND id = ? AND revision = ? AND revoked_at IS NULL RETURNING 1 AS updated`,
								[
									row.bounds,
									row.notBefore,
									row.expiresAt,
									row.maxOnwardHops,
									row.revision,
									row.tenantId,
									row.id,
									expectedRevision,
								],
							)
						).rows;
						return rows.length === 1;
					},
					async revokeSubtree(tenantId: string, grantId: string, at: number): Promise<number> {
						return (
							await tx.query(
								`UPDATE ${grant} SET revoked_at = ? WHERE tenant_id = ? AND revoked_at IS NULL
 AND (id = ? OR parent_id = ? OR root_id = ?) RETURNING 1 AS revoked`,
								[at, tenantId, grantId, grantId, grantId],
							)
						).rows.length;
					},
					async revokeDeeperThan(
						tenantId: string,
						rootId: string,
						depth: number,
						at: number,
					): Promise<number> {
						return (
							await tx.query(
								`UPDATE ${grant} SET revoked_at = ? WHERE tenant_id = ? AND root_id = ? AND depth > ?
 AND revoked_at IS NULL RETURNING 1 AS revoked`,
								[at, tenantId, rootId, depth],
							)
						).rows.length;
					},
					async appendAudit(event: DelegationAuditEvent): Promise<void> {
						await tx.query(
							`INSERT INTO ${audit} (tenant_id, event_id, kind, grant_id, root_id, actor_type, actor_id, revision, occurred_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							[
								event.tenantId,
								event.eventId,
								event.kind,
								event.grantId,
								event.rootId,
								event.actorType,
								event.actorId,
								event.revision,
								event.occurredAt,
							],
						);
					},
				}),
				decisionEvents,
				(error) => markImmediateTransactionRollbackOnly(tx, error),
			);
		},

		/** Outcome persistence; receipt and void compete for the same `(lookup_key, 0)` key. */
		async outcomeSession(tx: ImmediateSqliteTransaction): Promise<DelegatedOutcomeSession> {
			await admit(tx, tablePrefix);
			const sealInstant = sealClock(tx);
			return Object.freeze({
				markRollbackOnly: (error: unknown) => markImmediateTransactionRollbackOnly(tx, error),
				sealInstant,
				async readOutcome(tenantId: string, lookupKey: string): Promise<unknown> {
					const rows = (
						await tx.query(
							`SELECT ${OUTCOME_SELECT} FROM ${outcome} WHERE tenant_id = ? AND lookup_key = ? AND attempt = 0`,
							[tenantId, lookupKey],
						)
					).rows;
					return rows.length === 1 ? outcomeRow(rows[0] as SqlRow) : undefined;
				},
				async isOutcomeSlotOccupiedByOtherTenant(
					tenantId: string,
					lookupKey: string,
				): Promise<boolean> {
					const rows = (
						await tx.query(
							`SELECT 1 AS occupied FROM ${outcome} WHERE lookup_key = ? AND attempt = 0 AND tenant_id <> ? LIMIT 1`,
							[lookupKey, tenantId],
						)
					).rows;
					return rows.length > 0;
				},
				async insertOutcome(row: DelegatedOutcomeRow): Promise<boolean> {
					const rows = (
						await tx.query(
							`INSERT INTO ${outcome} (${OUTCOME_SELECT}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (lookup_key, attempt) DO NOTHING RETURNING 1 AS inserted`,
							[
								row.lookupKey,
								row.attempt,
								row.tenantId,
								row.actorType,
								row.actorId,
								row.subjectType,
								row.subjectId,
								row.mode,
								row.profile,
								row.intentDigest,
								row.kind,
								row.authorityEpoch,
								row.receipt,
								row.witness,
								row.effectDeadline,
								row.recordedAt,
							],
						)
					).rows;
					return rows.length === 1;
				},
			});
		},
	};
	return Object.freeze(store);
}
