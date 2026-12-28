import { type DecisionEventStore } from "@rolebook/sharing";
import {
	ConsistencyUnavailableError,
	type DelegationAuditEvent,
	type DelegationGrantRow,
	type DelegationGrantSession,
	type DelegationGrantPageQuery,
} from "@rolebook/sharing";
/**
 * ROLEBOOK-76 PostgreSQL persistence for delegated grants, outcomes and grant audit.
 *
 * Plain persistence only: every semantic decision (issuance, non-widening, narrowing, revocation
 * authority, chain validation, outcome decoding) is made by the shared Sharing modules. Every
 * session is bound to ONE registered SERIALIZABLE transaction; rows are locked one at a time in
 * the exact root-to-leaf order the caller gives.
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
import {
	postgresDelegationTables,
	grantWriteShapeChecks,
	type PostgresDelegationTableNames,
} from "./delegation-migrations.js";
import { assertIdentifierPart, quoteIdentifier } from "./schema.js";
import {
	assertSerializableTransactionRegistered,
	markSerializableTransactionRollbackOnly,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlRow,
} from "./sql.js";

export interface PostgresDelegationStoreOptions {
	readonly tablePrefix: string;
	readonly executor?: ParameterizedSqlExecutor;
	/**
	 * The trusted primary schema that holds the delegation tables. Required: it is configuration
	 * from the adapter factory, never derived from a connection's `search_path`.
	 */
	readonly schema: string;
}

export interface PostgresDelegationStore
	extends
		StrictCheckAdapter<SerializablePostgresTransaction>,
		TelemetryCheckAdapter<SerializablePostgresTransaction> {
	readonly decisionEvents: DecisionEventStore;
	readonly tables: PostgresDelegationTableNames;
	readonly schema: string;
	/** Grant persistence bound to one registered SERIALIZABLE transaction. */
	grantSession(tx: SerializablePostgresTransaction): Promise<DelegationGrantSession>;
	/**
	 * Outcome persistence bound to one registered SERIALIZABLE transaction. A receipt and a
	 * void compete for the same `(lookup_key, 0)` primary key; a concurrent loser either sees
	 * `false` or fails serialization and must re-read in a fresh transaction.
	 */
	outcomeSession(tx: SerializablePostgresTransaction): Promise<DelegatedOutcomeSession>;
}

/**
 * Strict integer decode. node-postgres returns int8 as text; anything that is not an exact safe
 * integer becomes NaN so the shared decoder refuses the row. SQL NULL stays null.
 */
export function integer(value: unknown): number | null {
	if (value === null) return null;
	if (typeof value === "number") return Number.isSafeInteger(value) ? value : Number.NaN;
	if (typeof value === "bigint")
		return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
			? Number(value)
			: Number.NaN;
	if (typeof value === "string" && /^-?(0|[1-9][0-9]{0,15})$/.test(value)) {
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
	}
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
 * Attempt-wide clock state, keyed by the registered transaction object. `withSerializableRetry`
 * creates a fresh registered object per attempt, so every session built on one attempt (grant AND
 * outcome) shares one monotonic floor, and a new attempt starts fresh.
 */
const attemptClocks = new WeakMap<SerializablePostgresTransaction, { last: number }>();

/**
 * The advancing seal clock: `clock_timestamp()` in exact milliseconds, never
 * `transaction_timestamp()`. A non-integer reading, or one below ANY earlier reading in the same
 * attempt through any delegation session, is unavailable for the whole attempt.
 */
function sealClock(tx: SerializablePostgresTransaction): () => Promise<number> {
	let state = attemptClocks.get(tx);
	if (!state) {
		state = { last: Number.NEGATIVE_INFINITY };
		attemptClocks.set(tx, state);
	}
	const clock = state;
	return async () => {
		const rows = (
			await tx.query(
				"SELECT pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint AS now_ms",
			)
		).rows;
		const now = rows.length === 1 ? integer(rows[0]?.now_ms) : Number.NaN;
		if (now === null || !Number.isSafeInteger(now) || now < 0 || now < clock.last) {
			// Poison the attempt: no later reading may pass after a regression was observed.
			clock.last = Number.POSITIVE_INFINITY;
			throw new ConsistencyUnavailableError("dependency_unavailable");
		}
		clock.last = now;
		return now;
	};
}

interface AdmittedRelations {
	readonly grant: string;
	readonly outcome: string;
	readonly audit: string;
	readonly writeIdempotency: string;
}

/**
 * Per-attempt relation admission against the TRUSTED primary schema. Names are never resolved
 * through the session's mutable `search_path` (or its temporary schema): every relation is looked
 * up by `(schema, relname)` in the explicitly configured namespace, which must be an ordinary
 * permanent, non-temporary namespace. Each table must be an ordinary permanent table there with no
 * trigger, rule, RLS or inheritance, and no same-named TEMP relation may exist on the connection.
 * Every statement then uses names qualified by that configured schema. Anything else is
 * unavailable. A complete shadow family in another schema earlier on `search_path` is therefore
 * irrelevant: it is never consulted.
 */
export async function admitRelationNames(
	tx: SerializablePostgresTransaction,
	schema: string,
	names: readonly string[],
): Promise<void> {
	const rows = (
		await tx.query(
			`SELECT r.name,
 n.oid IS NOT NULL AND n.oid <> pg_catalog.pg_my_temp_schema() AND n.nspname NOT LIKE 'pg\\_temp\\_%' AND n.nspname NOT LIKE 'pg\\_toast%'
 AND c.oid IS NOT NULL AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT c.relrowsecurity
 AND NOT c.relforcerowsecurity AND NOT c.relispartition
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class = c.oid)
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid OR h.inhparent = c.oid)
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class t WHERE t.relnamespace = pg_catalog.pg_my_temp_schema() AND pg_catalog.lower(t.relname) = pg_catalog.lower(r.name)) AS admitted
 FROM pg_catalog.unnest($2::text[]) WITH ORDINALITY AS r(name, position)
 LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = $1
 LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = r.name
 ORDER BY r.position`,
			[schema, names],
		)
	).rows;
	if (
		rows.length !== names.length ||
		rows.some((row, index) => row.name !== names[index] || row.admitted !== true)
	)
		throw new ConsistencyUnavailableError("dependency_unavailable");
}
async function admitRelations(
	tx: SerializablePostgresTransaction,
	schema: string,
	tables: PostgresDelegationTableNames,
): Promise<AdmittedRelations> {
	await admitRelationNames(tx, schema, [
		tables.grant,
		tables.outcome,
		tables.audit,
		tables.writeIdempotency,
	]);
	return Object.freeze({
		grant: quoteIdentifier([schema, tables.grant]),
		outcome: quoteIdentifier([schema, tables.outcome]),
		audit: quoteIdentifier([schema, tables.audit]),
		writeIdempotency: quoteIdentifier([schema, tables.writeIdempotency]),
	});
}

function eventPersistence(options: PostgresDelegationStoreOptions) {
	const { tablePrefix, schema } = options;
	const tables = postgresDelegationTables(tablePrefix);
	const evidence = decisionEventSql(
		quoteIdentifier([schema, tables.decisionEvent]),
		true,
		"pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp())*1000)::bigint",
	);

	const admit = async (tx: SerializablePostgresTransaction) => {
		await admitRelationNames(tx, schema, [tables.decisionEvent]);
	};
	return {
		append: async (
			tx: SerializablePostgresTransaction,
			value: Parameters<typeof evidence.append>[1],
		) => {
			await admit(tx);
			return evidence.append(tx, value);
		},
		store: (run: <T>(fn: (tx: SerializablePostgresTransaction) => Promise<T>) => Promise<T>) =>
			evidence.store((fn) =>
				run(async (tx) => {
					await admit(tx);
					return fn(tx);
				}),
			),
	};
}
export function createPostgresDecisionEventStore(
	options: PostgresDelegationStoreOptions & { readonly executor: ParameterizedSqlExecutor },
): DecisionEventStore {
	const executor = options.executor;
	return eventPersistence(options).store((fn) => withSerializableRetry(executor, fn));
}
export function createPostgresDelegationStore(
	options: PostgresDelegationStoreOptions,
): PostgresDelegationStore {
	return createFencedPostgresDelegationStore(options);
}

/**
 * Not exported from the package. `beforeCheckSnapshot` runs as the first statements of a delegated
 * check's transaction, before the relation admission read fixes the SERIALIZABLE snapshot.
 */
export function createFencedPostgresDelegationStore(
	options: PostgresDelegationStoreOptions,
	beforeCheckSnapshot?: (tx: SerializablePostgresTransaction) => Promise<void>,
): PostgresDelegationStore {
	const tables = postgresDelegationTables(options.tablePrefix);
	const schema = options.schema;
	// Fails closed at construction: no schema authority means no store.
	assertIdentifierPart(schema);
	const admissions = new WeakMap<SerializablePostgresTransaction, Promise<AdmittedRelations>>();
	/** Once per attempt: admitted schema-qualified names shared by every session on `tx`. */
	const admitted = (tx: SerializablePostgresTransaction) => {
		assertSerializableTransactionRegistered(tx);
		let pending = admissions.get(tx);
		if (!pending) {
			pending = admitRelations(tx, schema, tables);
			admissions.set(tx, pending);
		}
		return pending;
	};

	const executor = options.executor;
	const transaction = <T>(fn: (tx: SerializablePostgresTransaction) => Promise<T>) => {
		if (!executor) throw new TypeError("Decision event store requires an executor");
		return withSerializableRetry(executor, async (tx) => {
			await admitted(tx);
			return fn(tx);
		});
	};
	const checkTransaction = <T>(fn: (tx: SerializablePostgresTransaction) => Promise<T>) => {
		if (!executor) throw new TypeError("Decision event store requires an executor");
		return withSerializableRetry(executor, async (tx) => {
			await beforeCheckSnapshot?.(tx);
			await admitted(tx);
			return fn(tx);
		});
	};
	const evidence = eventPersistence(options);
	const decisionEvents = evidence.store(transaction);
	const store: PostgresDelegationStore = {
		tables,
		decisionEvents,
		checkDelegatedWithTelemetry: delegatedCheckWithTelemetry(checkTransaction, (tx) =>
			store.grantSession(tx),
		),
		checkDelegatedStrict: strictDelegatedCheck(checkTransaction, (tx) => store.grantSession(tx)),
		schema,

		/** Grant persistence bound to one registered SERIALIZABLE transaction. */
		async grantSession(tx: SerializablePostgresTransaction): Promise<DelegationGrantSession> {
			const { grant, audit, writeIdempotency } = await admitted(tx);
			let admittedWrite: Promise<void> | undefined;
			async function checkWriteShape() {
				await tx.query(`LOCK TABLE ${writeIdempotency} IN ACCESS SHARE MODE`);
				for (const check of grantWriteShapeChecks(schema, tables.writeIdempotency))
					await tx.query(check);
			}
			const sealInstant = sealClock(tx);
			const decisionEvents = Object.freeze({
				append: async (event: Parameters<typeof evidence.append>[1]) => {
					assertSerializableTransactionRegistered(tx);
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
									includeExpired ? "" : " AND expires_at > $7",
								].join("")
							: includeInactive
								? ""
								: " AND revoked_at IS NULL AND not_before <= $7 AND expires_at > $7";
						const branch = (party: "root_subject" | "issuer") =>
							`SELECT ${GRANT_SELECT} FROM ${grant}
					 WHERE tenant_id = $1 AND audience = $2 AND ${party}_type = $3 AND ${party}_id = $4
					 AND id COLLATE pg_catalog."C" > $5${active}
					 ORDER BY id COLLATE pg_catalog."C" ASC LIMIT $6`;
						const rows = (
							await tx.query(
								role
									? branch(role === "issuer" ? "issuer" : "root_subject")
									: `SELECT * FROM ((${branch("root_subject")}) UNION (${branch("issuer")})) AS visible
					 ORDER BY id COLLATE pg_catalog."C" ASC LIMIT $6`,
								[
									tenantId,
									audience,
									actor.type,
									actor.id,
									after,
									take,
									...((role ? includeExpired : includeInactive) ? [] : [now]),
								],
							)
						).rows;
						return rows.map(grantRow);
					},
					async readWrite(key) {
						await (admittedWrite ??= checkWriteShape());
						const result = await tx.query(
							`SELECT intent_digest, grant_id FROM ${writeIdempotency} WHERE tenant_id = $1 AND actor_type = $2 AND actor_id = $3 AND op = $4 AND idempotency_key = $5`,
							[key.tenantId, key.actor.type, key.actor.id, key.op, key.idempotencyKey],
						);
						const row = result.rows[0];
						return (
							row && { intentDigest: row.intent_digest as string, grantId: row.grant_id as string }
						);
					},
					async claimWrite(key, receipt, now) {
						await (admittedWrite ??= checkWriteShape());
						const result = await tx.query(
							`INSERT INTO ${writeIdempotency} (tenant_id, actor_type, actor_id, op, idempotency_key, intent_digest, grant_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id, actor_type, actor_id, op, idempotency_key) DO NOTHING RETURNING grant_id`,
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
					async readGrant(tenantId: string, id: string): Promise<unknown> {
						const rows = (
							await tx.query(
								`SELECT ${GRANT_SELECT} FROM ${grant} WHERE tenant_id = $1 AND id = $2`,
								[tenantId, id],
							)
						).rows;
						return rows.length === 1 ? grantRow(rows[0] as SqlRow) : undefined;
					},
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
						const lock = mode === "share" ? "FOR SHARE" : "FOR UPDATE";
						const locked: unknown[] = [];
						// One statement per row so the lock order is exactly root-to-leaf.
						for (const id of ids) {
							const rows = (
								await tx.query(
									`SELECT ${GRANT_SELECT} FROM ${grant} WHERE tenant_id = $1 AND id = $2 ${lock}`,
									[tenantId, id],
								)
							).rows;
							locked.push(rows.length === 1 ? grantRow(rows[0] as SqlRow) : undefined);
						}
						return Object.freeze(locked);
					},
					async insertGrant(row: DelegationGrantRow): Promise<void> {
						await tx.query(
							`INSERT INTO ${grant} (${GRANT_SELECT}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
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
						const rows = (
							await tx.query(
								`UPDATE ${grant} SET bounds = $3, not_before = $4, expires_at = $5, max_onward_hops = $6, revision = $7
 WHERE tenant_id = $1 AND id = $2 AND revision = $8 AND revoked_at IS NULL AND $7::bigint = $8::bigint + 1 RETURNING 1 AS updated`,
								[
									row.tenantId,
									row.id,
									row.bounds,
									row.notBefore,
									row.expiresAt,
									row.maxOnwardHops,
									row.revision,
									expectedRevision,
								],
							)
						).rows;
						return rows.length === 1;
					},
					async revokeSubtree(tenantId: string, grantId: string, at: number): Promise<number> {
						const rows = (
							await tx.query(
								`UPDATE ${grant} SET revoked_at = $3 WHERE tenant_id = $1 AND revoked_at IS NULL
 AND (id = $2 OR parent_id = $2 OR root_id = $2) RETURNING 1 AS revoked`,
								[tenantId, grantId, at],
							)
						).rows;
						return rows.length;
					},
					async revokeDeeperThan(
						tenantId: string,
						rootId: string,
						depth: number,
						at: number,
					): Promise<number> {
						const rows = (
							await tx.query(
								`UPDATE ${grant} SET revoked_at = $4 WHERE tenant_id = $1 AND root_id = $2 AND depth > $3
 AND revoked_at IS NULL RETURNING 1 AS revoked`,
								[tenantId, rootId, depth, at],
							)
						).rows;
						return rows.length;
					},
					async appendAudit(event: DelegationAuditEvent): Promise<void> {
						await tx.query(
							`INSERT INTO ${audit} (tenant_id, event_id, kind, grant_id, root_id, actor_type, actor_id, revision, occurred_at)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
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
				(error) => markSerializableTransactionRollbackOnly(tx, error),
			);
		},

		/**
		 * Outcome persistence bound to one registered SERIALIZABLE transaction. A receipt and a
		 * void compete for the same `(lookup_key, 0)` primary key; a concurrent loser either sees
		 * `false` or fails serialization and must re-read in a fresh transaction.
		 */
		async outcomeSession(tx: SerializablePostgresTransaction): Promise<DelegatedOutcomeSession> {
			const { outcome } = await admitted(tx);
			const sealInstant = sealClock(tx);
			return Object.freeze({
				markRollbackOnly: (error: unknown) => markSerializableTransactionRollbackOnly(tx, error),
				sealInstant,
				async readOutcome(tenantId: string, lookupKey: string): Promise<unknown> {
					const rows = (
						await tx.query(
							`SELECT ${OUTCOME_SELECT} FROM ${outcome} WHERE tenant_id = $1 AND lookup_key = $2 AND attempt = 0`,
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
							`SELECT 1 AS occupied FROM ${outcome} WHERE lookup_key = $1 AND attempt = 0 AND tenant_id <> $2 LIMIT 1`,
							[lookupKey, tenantId],
						)
					).rows;
					return rows.length > 0;
				},
				async insertOutcome(row: DelegatedOutcomeRow): Promise<boolean> {
					const rows = (
						await tx.query(
							`INSERT INTO ${outcome} (${OUTCOME_SELECT}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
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
