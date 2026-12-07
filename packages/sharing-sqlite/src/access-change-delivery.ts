import {
	ACCESS_CHANGE_LIMITS,
	accessChangeAction,
	accessChangeDeliveryId,
	captureAccessChangeEvent,
	INVALID_ENTRY_REASON,
	validDeadLetterReason,
	validOpaqueId,
	validSubscriptionId,
	type AccessChangeClaim,
	type AccessChangeDeadLetter,
	type AccessChangeDeadLetterToken,
	type AccessChangeDeliveryErrorCode,
	type AccessChangeDeliveryPort,
	type AccessChangeDeliveryStore,
	type AccessChangeDrainResult,
	type AccessChangeEvent,
	type OutboxDeliveryToken,
} from "@rolebook/sharing";
import { SQLITE_CLOCK_MS } from "./authorization-clock.js";
import { assertWritableConnection } from "./connection.js";
import {
	quoteIdentifier,
	sharingTables,
	type ResourceSharingMigration,
	type SqliteResourceDescriptor,
} from "./schema.js";
import { withImmediateRetry, type ParameterizedSqliteExecutor, type SqlRow } from "./sql.js";

const MAX_GENERATION = "9223372036854775807";
/** A claimed entry's generation: claiming increments it, so a live token is never `0`. */
const GENERATION = /^[1-9]\d{0,18}$/;
const PREFIX = /^[a-z][a-z0-9_]{0,39}$/;

function deliveryTables(tablePrefix: unknown) {
	if (typeof tablePrefix !== "string" || !PREFIX.test(tablePrefix))
		throw new TypeError("tablePrefix must be a lowercase identifier of at most 40 characters");
	return {
		subscription: `${tablePrefix}_access_subscription_v1`,
		position: `${tablePrefix}_access_position_v1`,
		cursor: `${tablePrefix}_access_cursor_v1`,
		queue: `${tablePrefix}_access_delivery_v1`,
		head: `${tablePrefix}_access_delivery_head_idx`,
		dead: `${tablePrefix}_access_delivery_dead_idx`,
		done: `${tablePrefix}_access_delivery_done_idx`,
	};
}

function auditTables(resources: unknown): readonly string[] {
	if (!Array.isArray(resources) || resources.length === 0)
		throw new TypeError("Access-change delivery needs at least one resource descriptor");
	const names = resources.map(
		(descriptor: SqliteResourceDescriptor) => sharingTables(descriptor).audit,
	);
	if (new Set(names).size !== names.length)
		throw new TypeError("Access-change resource descriptors must have distinct audit tables");
	return names;
}

/** The delivery trigger's name on `audit`. */
function positionTriggerName(audit: string): string {
	return `${audit}_delivery_position`;
}

/** The delivery trigger on `audit`, counting in the position table `position`. */
function positionTriggerSql(position: string, audit: string): string {
	const counter = quoteIdentifier(position);
	// Trigger bodies cannot name a schema; both tables are in `main` with the trigger.
	return `CREATE TRIGGER ${quoteIdentifier(positionTriggerName(audit))} AFTER INSERT ON ${quoteIdentifier(audit)}
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'rolebook access-change position counter is missing')
  WHERE NOT EXISTS (SELECT 1 FROM ${counter} WHERE audit_table = ${literal(audit)});
  UPDATE ${counter} SET last_seq = last_seq + 1 WHERE audit_table = ${literal(audit)};
  UPDATE ${quoteIdentifier(audit)}
  SET delivery_seq = (SELECT last_seq FROM ${counter} WHERE audit_table = ${literal(audit)})
  WHERE tenant_id = NEW.tenant_id AND resource_id = NEW.resource_id AND event_id = NEW.event_id;
END`;
}

const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();

/**
 * Whether a trigger on `audit` is exactly the delivery trigger `applyAccessChangeDeliveryMigrations`
 * generates, for whichever delivery prefix installed it. Managed deletion and movement admit that
 * trigger and nothing else; an edited or additional trigger is still refused.
 */
export function isAccessChangePositionTrigger(
	audit: string,
	trigger: { readonly name: unknown; readonly tableName: unknown; readonly sql: unknown },
): boolean {
	if (trigger.name !== positionTriggerName(audit) || trigger.tableName !== audit) return false;
	const counter = positionCounterTable(trigger.sql);
	if (!counter) return false;
	return normalizeSql(trigger.sql as string) === normalizeSql(positionTriggerSql(counter, audit));
}

/** The position counter table a delivery trigger's SQL writes, if it names one. */
export function positionCounterTable(sql: unknown): string | undefined {
	if (typeof sql !== "string") return undefined;
	const prefix = /"([a-z][a-z0-9_]{0,39})_access_position_v1"/.exec(sql)?.[1];
	return prefix ? deliveryTables(prefix).position : undefined;
}

/** SQL text literal for a generated identifier (`[a-z0-9_]` only). */
function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The access-change delivery tables and, for each resource's audit table, the trigger that gives
 * every new audit row its commit-order position; one object per step, for review. Apply them with
 * `applyAccessChangeDeliveryMigrations`, which also refuses an existing object whose stored
 * definition differs.
 *
 * The trigger runs inside the inserting transaction, which holds the database write lock until it
 * commits, and gives every inserted row, whatever position its writer supplied, the next value of
 * a per-table counter that only grows. It reads the counter by its key and updates the new row by
 * its primary key, so its cost does not grow with the table. Positions follow commit order, a
 * writer of an earlier release gets them too, and deleting audit rows never makes a position be
 * used twice. The migration seeds each counter; an insert fails if its counter row is missing.
 * Setting `delivery_seq` is the only write delivery makes to an audit table.
 */
export function createAccessChangeDeliveryMigrations(options: {
	readonly tablePrefix: string;
	readonly resources: readonly SqliteResourceDescriptor[];
}): readonly ResourceSharingMigration[] {
	const tables = deliveryTables(options.tablePrefix);
	const audits = auditTables(options.resources);
	const subscription = quoteIdentifier(tables.subscription);
	const position = quoteIdentifier(tables.position);
	const cursor = quoteIdentifier(tables.cursor);
	const queue = quoteIdentifier(tables.queue);
	const steps: [string, string][] = [
		[
			tables.subscription,
			`CREATE TABLE ${subscription} (
  environment_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  PRIMARY KEY (environment_id, subscription_id)
) STRICT`,
		],
		[
			tables.position,
			`CREATE TABLE ${position} (
  audit_table TEXT NOT NULL PRIMARY KEY,
  last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
) STRICT`,
		],
		[
			tables.cursor,
			`CREATE TABLE ${cursor} (
  environment_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  position_seq INTEGER NOT NULL,
  audit_table TEXT NOT NULL,
  next_ordinal INTEGER NOT NULL CHECK (next_ordinal > 0),
  PRIMARY KEY (environment_id, subscription_id, resource_type)
) STRICT`,
		],
		[
			tables.queue,
			`CREATE TABLE ${queue} (
  environment_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  lease_until INTEGER,
  next_attempt_at INTEGER NOT NULL,
  delivered_at INTEGER,
  dead_at INTEGER,
  dead_reason TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, subscription_id, event_id),
  UNIQUE (environment_id, subscription_id, resource_type, ordinal),
  CHECK ((dead_at IS NULL) = (dead_reason IS NULL))
) STRICT`,
		],
		[
			tables.head,
			`CREATE INDEX ${quoteIdentifier(tables.head)} ON ${queue} (environment_id, subscription_id, resource_type, tenant_id, resource_id, ordinal) WHERE delivered_at IS NULL`,
		],
		[
			tables.dead,
			`CREATE INDEX ${quoteIdentifier(tables.dead)} ON ${queue} (environment_id, subscription_id, dead_at, event_id) WHERE dead_at IS NOT NULL AND delivered_at IS NULL`,
		],
		[
			tables.done,
			`CREATE INDEX ${quoteIdentifier(tables.done)} ON ${queue} (environment_id, subscription_id, delivered_at) WHERE delivered_at IS NOT NULL`,
		],
		...audits.map((audit): [string, string] => [
			positionTriggerName(audit),
			positionTriggerSql(tables.position, audit),
		]),
	];
	return Object.freeze(
		steps.map(([name, sql]) => Object.freeze({ name: `access-change-delivery:${name}`, sql })),
	);
}

/**
 * Explicit owner-run migration, in one `BEGIN IMMEDIATE` transaction. Existing definitions must
 * match exactly; nothing is repaired. Each audit table's counter starts at its highest existing
 * position, so a rerun never hands out a position twice.
 */
export async function applyAccessChangeDeliveryMigrations(
	executor: ParameterizedSqliteExecutor,
	options: {
		readonly tablePrefix: string;
		readonly resources: readonly SqliteResourceDescriptor[];
	},
): Promise<void> {
	const steps = createAccessChangeDeliveryMigrations(options);
	const tables = deliveryTables(options.tablePrefix);
	const audits = auditTables(options.resources);
	await withImmediateRetry(executor, async (tx) => {
		await assertWritableConnection(tx);
		const normalize = normalizeSql;
		for (const step of steps) {
			const name = step.name.slice("access-change-delivery:".length);
			const existing = (await tx.query("SELECT sql FROM main.sqlite_schema WHERE name = ?", [name]))
				.rows;
			if (existing.length) {
				if (
					existing.length !== 1 ||
					typeof existing[0]?.sql !== "string" ||
					normalize(existing[0].sql) !== normalize(step.sql)
				)
					throw new TypeError(`Incompatible access-change delivery schema: ${name}`);
			} else await tx.query(step.sql);
		}
		// A counter starts above every position any audit row or cursor has seen. On a first install
		// that is the table's highest; when a counter row of an installed source is missing and
		// retention has removed audit rows, the cursors still remember positions already passed, so
		// a reseed never hands one out again.
		for (const [index, audit] of audits.entries())
			await tx.query(
				`INSERT INTO ${quoteIdentifier(["main", tables.position])} (audit_table, last_seq)
SELECT ?, max(
  (SELECT COALESCE(MAX(delivery_seq), 0) FROM ${quoteIdentifier(["main", audit])}),
  (SELECT COALESCE(MAX(position_seq), 0) FROM ${quoteIdentifier(["main", tables.cursor])} WHERE resource_type = ? AND audit_table = ?)
) WHERE true
ON CONFLICT (audit_table) DO NOTHING`,
				[
					audit,
					(options.resources[index] as SqliteResourceDescriptor).resourceType as string,
					audit,
				],
			);
	});
}

/** A store refused to continue; `code` says why, and the message never carries row data. */
export class AccessChangeDeliveryError extends Error {
	readonly code: AccessChangeDeliveryErrorCode;
	constructor(code: AccessChangeDeliveryErrorCode, message: string) {
		super(message);
		this.name = "AccessChangeDeliveryError";
		this.code = code;
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rowError(message: string): AccessChangeDeliveryError {
	return new AccessChangeDeliveryError(
		"invalid-row",
		`Access-change delivery storage returned ${message}`,
	);
}

function integerText(value: unknown): string | undefined {
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
	return undefined;
}

function iso(value: unknown): string | undefined {
	const ms = typeof value === "bigint" ? Number(value) : value;
	if (typeof ms !== "number" || !Number.isSafeInteger(ms)) return undefined;
	const date = new Date(ms);
	return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** The stored JSON payload, re-captured through the allow-list; `undefined` if it does not decode. */
function decodedEvent(value: unknown): AccessChangeEvent | undefined {
	if (typeof value !== "string") return undefined;
	try {
		return captureAccessChangeEvent(JSON.parse(value));
	} catch {
		return undefined;
	}
}

function captureToken(value: OutboxDeliveryToken): OutboxDeliveryToken {
	const token = {
		environmentId: value?.environmentId,
		eventId: value?.eventId,
		generation: value?.generation,
	};
	if (
		!validOpaqueId(token.environmentId) ||
		!validOpaqueId(token.eventId) ||
		typeof token.generation !== "string" ||
		!GENERATION.test(token.generation)
	)
		throw new TypeError("Invalid access-change delivery token");
	return token as OutboxDeliveryToken;
}

/** A dead letter's token, with the subscription and tenant it was listed for. */
function deadLetterToken(value: AccessChangeDeadLetterToken) {
	const subscriptionId = value?.subscriptionId;
	const tenantId = value?.tenantId;
	if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
	if (!validOpaqueId(tenantId)) throw new TypeError("Invalid tenant ID");
	// A dead letter is addressed by its stored key exactly, which may be malformed (that can be why
	// it was set aside), so any bounded string is accepted here.
	const token = {
		environmentId: value?.environmentId,
		eventId: value?.eventId,
		generation: value?.generation,
	};
	if (
		!validOpaqueId(token.environmentId) ||
		typeof token.eventId !== "string" ||
		token.eventId.length > 256 ||
		typeof token.generation !== "string" ||
		!GENERATION.test(token.generation)
	)
		throw new TypeError("Invalid access-change dead-letter token");
	return { subscriptionId, tenantId, token: token as OutboxDeliveryToken };
}

/**
 * The access-change delivery store for SQLite. `resources` are the descriptors passed to
 * `applyResourceSharingMigrations`; a drain reads their audit tables and never writes them (only
 * the delivery trigger sets `delivery_seq`, as a row is inserted). Bound to one
 * `environmentId`, like the protected-write outbox.
 *
 * Ordering. Every audit row's `delivery_seq` is assigned by the delivery trigger inside the
 * inserting transaction, which holds the database write lock until it commits, from a counter
 * that only grows. So `delivery_seq` order is commit order, and a row that commits later always
 * has a larger position than any row a drain has already read.
 *
 * A drain reads the audit table without taking the write lock, then queues the rows and advances
 * the cursor in one short `BEGIN IMMEDIATE` transaction that first checks the cursor has not
 * moved. Every write retries `SQLITE_BUSY`.
 */
export function createSqliteAccessChangeDeliveryStore(options: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tablePrefix: string;
	readonly environmentId: string;
	readonly resources: readonly SqliteResourceDescriptor[];
}): AccessChangeDeliveryStore {
	const executor = options.executor;
	const environmentId = options.environmentId;
	if (!validOpaqueId(environmentId)) throw new TypeError("Invalid access-change environment");
	const tables = deliveryTables(options.tablePrefix);
	const subscriptionTable = quoteIdentifier(["main", tables.subscription]);
	const cursor = quoteIdentifier(["main", tables.cursor]);
	const queue = quoteIdentifier(["main", tables.queue]);
	if (!Array.isArray(options.resources) || options.resources.length === 0)
		throw new TypeError("An access-change delivery store needs at least one resource descriptor");
	const sources = options.resources.map((descriptor) => ({
		resourceType: descriptor.resourceType as string,
		audit: quoteIdentifier(["main", sharingTables(descriptor).audit]),
		auditName: sharingTables(descriptor).audit,
	}));
	const resourceTypes = Object.freeze(sources.map((source) => source.resourceType));
	if (new Set(resourceTypes).size !== resourceTypes.length || !resourceTypes.every(validOpaqueId))
		throw new TypeError("Access-change resource types must be distinct opaque IDs");

	/** Bind the subscription to `tenantId` on first use; refuse it for any other tenant. */
	async function bind(subscriptionId: string, tenantId: string): Promise<void> {
		const select = `SELECT tenant_id FROM ${subscriptionTable} WHERE environment_id = ? AND subscription_id = ?`;
		let bound = (await executor.query<SqlRow>(select, [environmentId, subscriptionId])).rows[0];
		if (!bound)
			bound = await withImmediateRetry(executor, async (tx) => {
				await tx.query(
					`INSERT INTO ${subscriptionTable} (environment_id, subscription_id, tenant_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
					[environmentId, subscriptionId, tenantId],
				);
				return (await tx.query<SqlRow>(select, [environmentId, subscriptionId])).rows[0];
			});
		if (!text(bound?.tenant_id)) throw rowError("a subscription binding that does not decode");
		if (bound?.tenant_id !== tenantId)
			throw new AccessChangeDeliveryError(
				"tenant-bound",
				"This subscription is bound to another tenant",
			);
	}

	async function drainSource(
		source: (typeof sources)[number],
		subscriptionId: string,
		tenantId: string,
		limit: number,
	): Promise<{ enqueued: number; scanned: number; discarded: boolean }> {
		const state = (
			await executor.query<SqlRow>(
				`SELECT position_seq, audit_table FROM ${cursor} WHERE environment_id = ? AND subscription_id = ? AND resource_type = ?`,
				[environmentId, subscriptionId, source.resourceType],
			)
		).rows[0];
		// A cursor belongs to one audit table: another table exposing the same resource type under
		// this delivery prefix would otherwise share it and skip rows.
		if (state && state.audit_table !== source.auditName)
			throw new AccessChangeDeliveryError(
				"source-conflict",
				`Resource type ${source.resourceType} is already delivered from another audit table under this delivery prefix; give this store its own tablePrefix`,
			);
		const positionSeq = state ? integerText(state.position_seq) : "0";
		if (positionSeq === undefined) throw rowError("a delivery cursor that does not decode");
		const rows = (
			await executor.query<SqlRow>(
				`SELECT event_id, resource_id, actor_type, actor_id, action, subject_type, subject_id,
  invitation_id, from_tenant_id, to_tenant_id, occurred_at, delivery_seq
FROM ${source.audit}
WHERE tenant_id = ? AND delivery_seq IS NOT NULL AND delivery_seq > ?
ORDER BY delivery_seq LIMIT ?`,
				[tenantId, BigInt(positionSeq), limit],
			)
		).rows;
		if (rows.length === 0) return { enqueued: 0, scanned: 0, discarded: false };
		const entries: { eventId: string; event: AccessChangeEvent }[] = [];
		let lastSeq = positionSeq;
		for (const row of rows) {
			const seq = integerText(row.delivery_seq);
			if (seq === undefined || !text(row.event_id))
				throw rowError("an audit row that does not decode");
			lastSeq = seq;
			// Other actions move the cursor but are not queued.
			if (!accessChangeAction(row.action)) continue;
			const event = captureAccessChangeEvent({
				id: row.event_id,
				tenantId,
				resourceType: source.resourceType,
				resourceId: row.resource_id,
				actor: { type: row.actor_type, id: row.actor_id },
				action: row.action,
				subject:
					row.subject_type === null && row.subject_id === null
						? undefined
						: { type: row.subject_type, id: row.subject_id },
				invitationId: row.invitation_id,
				fromTenantId: row.from_tenant_id,
				toTenantId: row.to_tenant_id,
				occurredAt: iso(row.occurred_at),
			});
			if (!event) throw rowError("an audit row that does not decode");
			entries.push({
				event,
				eventId: await accessChangeDeliveryId({
					resourceType: source.resourceType,
					tenantId,
					resourceId: event.resourceId,
					auditEventId: event.id,
				}),
			});
		}
		const enqueued = await withImmediateRetry(executor, async (tx): Promise<number | undefined> => {
			await tx.query(
				`INSERT INTO ${cursor} (environment_id, subscription_id, resource_type, position_seq, audit_table, next_ordinal)
VALUES (?, ?, ?, 0, ?, 1) ON CONFLICT DO NOTHING`,
				[environmentId, subscriptionId, source.resourceType, source.auditName],
			);
			const locked = (
				await tx.query<SqlRow>(
					`SELECT position_seq, next_ordinal, audit_table FROM ${cursor}
WHERE environment_id = ? AND subscription_id = ? AND resource_type = ?`,
					[environmentId, subscriptionId, source.resourceType],
				)
			).rows[0];
			const nextOrdinal = integerText(locked?.next_ordinal);
			if (!locked || nextOrdinal === undefined)
				throw rowError("a delivery cursor that does not decode");
			// Another store's first drain of this subscription may have recorded the cursor first.
			if (locked.audit_table !== source.auditName)
				throw new AccessChangeDeliveryError(
					"source-conflict",
					`Resource type ${source.resourceType} is already delivered from another audit table under this delivery prefix; give this store its own tablePrefix`,
				);
			// Another drain advanced this cursor after the read: it queued these rows already.
			if (integerText(locked.position_seq) !== positionSeq) return undefined;
			let ordinal = BigInt(nextOrdinal);
			let added = 0;
			for (const { eventId, event } of entries) {
				const inserted = await tx.query(
					`INSERT INTO ${queue} (environment_id, subscription_id, event_id, resource_type, tenant_id, resource_id, ordinal, kind, payload, next_attempt_at, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (${SQLITE_CLOCK_MS}), (${SQLITE_CLOCK_MS}))
ON CONFLICT (environment_id, subscription_id, event_id) DO NOTHING RETURNING event_id`,
					[
						environmentId,
						subscriptionId,
						eventId,
						source.resourceType,
						tenantId,
						event.resourceId,
						ordinal,
						event.action,
						JSON.stringify(event),
					],
				);
				if (inserted.rows.length === 1) {
					ordinal += 1n;
					added += 1;
				}
			}
			await tx.query(
				`UPDATE ${cursor} SET position_seq = ?, next_ordinal = ?
WHERE environment_id = ? AND subscription_id = ? AND resource_type = ?`,
				[BigInt(lastSeq), ordinal, environmentId, subscriptionId, source.resourceType],
			);
			return added;
		});
		// A discarded page (another drain moved the cursor first) means this drain did not catch up.
		return { enqueued: enqueued ?? 0, scanned: rows.length, discarded: enqueued === undefined };
	}

	function outbox(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
	}): AccessChangeDeliveryPort {
		const subscriptionId = input?.subscriptionId;
		const tenantId = input?.tenantId;
		if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
		if (!validOpaqueId(tenantId)) throw new TypeError("Invalid tenant ID");
		// A token names its subscription, so a token of one subscription's port never settles the
		// same event queued for another.
		const tokenPrefix = `${subscriptionId}/`;
		const fenced = async (
			value: OutboxDeliveryToken,
			sql: string,
			before: readonly (string | number)[] = [],
		): Promise<SqlRow | undefined> => {
			const token = captureToken(value);
			if (token.environmentId !== environmentId || !token.eventId.startsWith(tokenPrefix))
				return undefined;
			return withImmediateRetry(
				executor,
				async (tx) =>
					(
						await tx.query<SqlRow>(sql, [
							...before,
							environmentId,
							subscriptionId,
							token.eventId.slice(tokenPrefix.length),
							BigInt(token.generation),
							tenantId,
						])
					).rows[0],
			);
		};
		// Settlement needs the current generation and a lease that has not expired, as the
		// protected-write outbox does: after expiry the entry belongs to the next claim.
		const scope = `environment_id = ? AND subscription_id = ? AND event_id = ? AND claim_generation = ? AND tenant_id = ?
  AND delivered_at IS NULL AND dead_at IS NULL AND lease_until IS NOT NULL AND lease_until > (${SQLITE_CLOCK_MS})`;
		const deliveryToken = (eventId: string, generation: string) =>
			Object.freeze({ environmentId, eventId: `${tokenPrefix}${eventId}`, generation });
		let deadLettered: string[] = [];
		/** The claim a queue row decodes to, or `undefined` when it does not match its own row. */
		const claimOf = async (
			row: SqlRow,
			eventId: string,
			generation: string,
		): Promise<AccessChangeClaim | undefined> => {
			const kind = accessChangeAction(row.kind);
			const attempt = Number(row.attempts);
			const payload = decodedEvent(row.payload);
			if (
				!kind ||
				!payload ||
				eventId.length === 0 ||
				payload.action !== kind ||
				payload.tenantId !== tenantId ||
				payload.resourceType !== row.resource_type ||
				payload.resourceId !== row.resource_id ||
				!Number.isInteger(attempt) ||
				attempt < 1
			)
				return undefined;
			const expected = await accessChangeDeliveryId({
				resourceType: payload.resourceType,
				tenantId,
				resourceId: payload.resourceId,
				auditEventId: payload.id,
			});
			if (expected !== eventId) return undefined;
			return Object.freeze({
				eventId,
				kind,
				payload,
				attempt,
				deliveryToken: deliveryToken(eventId, generation),
			});
		};
		return Object.freeze({
			takeDeadLettered(): readonly string[] {
				const taken = Object.freeze(deadLettered);
				deadLettered = [];
				return taken;
			},
			async claim(claimInput: {
				readonly limit: number;
				readonly leaseMs: number;
			}): Promise<readonly AccessChangeClaim[]> {
				const { limit, leaseMs } = claimInput;
				if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxClaimLimit)
					throw new RangeError("Claim limit must be 1–1000");
				if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > ACCESS_CHANGE_LIMITS.maxLeaseMs)
					throw new RangeError("Lease must be 1–300000ms");
				const rows = await withImmediateRetry(
					executor,
					async (tx) =>
						(
							await tx.query<SqlRow>(
								`UPDATE ${queue} SET claim_generation = claim_generation + 1, attempts = attempts + 1,
  lease_until = (${SQLITE_CLOCK_MS}) + ?
WHERE environment_id = ? AND subscription_id = ? AND tenant_id = ? AND event_id IN (
  SELECT entry.event_id FROM ${queue} AS entry
  WHERE entry.environment_id = ? AND entry.subscription_id = ? AND entry.tenant_id = ?
    AND entry.delivered_at IS NULL AND entry.dead_at IS NULL
    AND (entry.lease_until IS NULL OR entry.lease_until <= (${SQLITE_CLOCK_MS}))
    AND entry.next_attempt_at <= (${SQLITE_CLOCK_MS})
    AND entry.claim_generation < ${MAX_GENERATION}
    AND NOT EXISTS (
      SELECT 1 FROM ${queue} AS earlier
      WHERE earlier.environment_id = entry.environment_id AND earlier.subscription_id = entry.subscription_id
        AND earlier.resource_type = entry.resource_type AND earlier.tenant_id = entry.tenant_id
        AND earlier.resource_id = entry.resource_id AND earlier.delivered_at IS NULL
        AND earlier.ordinal < entry.ordinal
    )
  ORDER BY entry.created_at, entry.resource_type, entry.ordinal
  LIMIT ?
)
RETURNING event_id, kind, payload, CAST(claim_generation AS TEXT) AS generation, attempts,
  resource_type, resource_id`,
								[
									leaseMs,
									environmentId,
									subscriptionId,
									tenantId,
									environmentId,
									subscriptionId,
									tenantId,
									limit,
								],
							)
						).rows,
				);
				const claims: AccessChangeClaim[] = [];
				for (const row of rows) {
					const eventId = typeof row.event_id === "string" ? row.event_id : undefined;
					const generation = text(row.generation);
					// Without a key and generation the entry cannot be fenced; leave it to its lease.
					if (eventId === undefined || !generation || !GENERATION.test(generation)) continue;
					const claim = await claimOf(row, eventId, generation);
					if (claim) {
						claims.push(claim);
						continue;
					}
					// Dead-letter this entry alone, under the same fence settlement uses, and hand out the
					// rest: a bad entry must not strand its batch or come back after every lease. If that
					// fails, the entry is left to its lease and the healthy claims still go out.
					try {
						const dead = await withImmediateRetry(executor, (tx) =>
							tx.query(
								`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL,
  dead_at = (${SQLITE_CLOCK_MS}), dead_reason = ?
WHERE ${scope} AND claim_generation < ${MAX_GENERATION} RETURNING event_id`,
								[
									INVALID_ENTRY_REASON,
									environmentId,
									subscriptionId,
									eventId,
									BigInt(generation),
									tenantId,
								],
							),
						);
						if (dead.rows.length === 1) deadLettered.push(eventId);
					} catch {
						// Left to its lease: it is claimed, and checked, again once the lease expires.
					}
				}
				return Object.freeze(claims);
			},
			async acknowledge(token: OutboxDeliveryToken): Promise<boolean> {
				const row = await fenced(
					token,
					`UPDATE ${queue} SET delivered_at = (${SQLITE_CLOCK_MS}), lease_until = NULL WHERE ${scope} RETURNING event_id`,
				);
				return row !== undefined;
			},
			async retry(
				token: OutboxDeliveryToken,
				retryInput: { readonly delayMs: number },
			): Promise<boolean> {
				const delayMs = retryInput?.delayMs;
				if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > ACCESS_CHANGE_LIMITS.maxDelayMs)
					throw new RangeError("Retry delay must be 0–300000ms");
				const row = await fenced(
					token,
					`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL,
  next_attempt_at = (${SQLITE_CLOCK_MS}) + ?
WHERE ${scope} AND claim_generation < ${MAX_GENERATION} RETURNING event_id`,
					[delayMs],
				);
				return row !== undefined;
			},
			async quarantine(
				token: OutboxDeliveryToken,
				quarantineInput: { readonly reason: string },
			): Promise<OutboxDeliveryToken | undefined> {
				const reason = quarantineInput?.reason;
				if (!validDeadLetterReason(reason))
					throw new TypeError(
						"Dead-letter reason must be a non-blank string of at most 1024 characters",
					);
				const row = await fenced(
					token,
					`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL,
  dead_at = (${SQLITE_CLOCK_MS}), dead_reason = ?
WHERE ${scope} AND claim_generation < ${MAX_GENERATION} RETURNING event_id, CAST(claim_generation AS TEXT) AS generation`,
					[reason],
				);
				const generation = text(row?.generation);
				if (!row || !generation) return undefined;
				return deliveryToken(String(row.event_id), generation);
			},
		});
	}

	return Object.freeze({
		environmentId,
		resourceTypes,
		async drain(input: {
			readonly subscriptionId: string;
			readonly tenantId: string;
			readonly limit: number;
		}): Promise<AccessChangeDrainResult> {
			const { subscriptionId, tenantId, limit } = input;
			if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
			if (!validOpaqueId(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxDrainLimit)
				throw new RangeError("Drain limit must be 1–1000");
			await bind(subscriptionId, tenantId);
			let enqueued = 0;
			let caughtUp = true;
			for (const source of sources) {
				const result = await drainSource(source, subscriptionId, tenantId, limit);
				enqueued += result.enqueued;
				if (result.scanned >= limit || result.discarded) caughtUp = false;
			}
			return Object.freeze({ enqueued, caughtUp });
		},
		outbox,
		async pruneDelivered(input: {
			readonly subscriptionId: string;
			readonly tenantId: string;
			readonly retainMs: number;
			readonly limit: number;
		}): Promise<number> {
			const { subscriptionId, tenantId, retainMs, limit } = input;
			if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
			if (!validOpaqueId(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxPruneLimit)
				throw new RangeError("Prune limit must be 1–1000");
			if (
				!Number.isInteger(retainMs) ||
				retainMs < 0 ||
				retainMs > ACCESS_CHANGE_LIMITS.maxRetainMs
			)
				throw new RangeError("Retention must be 0–31536000000ms");
			return withImmediateRetry(executor, async (tx) => {
				const rows = await tx.query(
					`DELETE FROM ${queue} WHERE environment_id = ? AND subscription_id = ? AND event_id IN (
  SELECT event_id FROM ${queue}
  WHERE environment_id = ? AND subscription_id = ? AND tenant_id = ? AND delivered_at IS NOT NULL
    AND delivered_at <= (${SQLITE_CLOCK_MS}) - ?
  ORDER BY delivered_at LIMIT ?
) RETURNING event_id`,
					[environmentId, subscriptionId, environmentId, subscriptionId, tenantId, retainMs, limit],
				);
				return rows.rows.length;
			});
		},
		async inspectDeadLetters(input: {
			readonly subscriptionId: string;
			readonly tenantId: string;
			readonly limit: number;
		}): Promise<readonly AccessChangeDeadLetter[]> {
			const { subscriptionId, tenantId, limit } = input;
			if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
			if (!validOpaqueId(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxInspectLimit)
				throw new RangeError("Inspection limit must be 1–1000");
			const rows = (
				await executor.query<SqlRow>(
					`SELECT event_id, kind, resource_type, resource_id, attempts, dead_reason, dead_at,
  CAST(claim_generation AS TEXT) AS generation
FROM ${queue} WHERE environment_id = ? AND subscription_id = ? AND tenant_id = ?
  AND dead_at IS NOT NULL AND delivered_at IS NULL
ORDER BY dead_at, event_id LIMIT ?`,
					[environmentId, subscriptionId, tenantId, limit],
				)
			).rows;
			return Object.freeze(
				rows.map((row) => {
					const eventId = typeof row.event_id === "string" ? row.event_id : undefined;
					const kind = accessChangeAction(row.kind);
					const generation = text(row.generation);
					const reason = text(row.dead_reason);
					const deadAt = iso(row.dead_at);
					const resourceType = text(row.resource_type);
					const resourceId = text(row.resource_id);
					const attempts = Number(row.attempts);
					if (
						eventId === undefined ||
						!generation ||
						!reason ||
						!deadAt ||
						!resourceType ||
						!resourceId ||
						!Number.isInteger(attempts)
					)
						throw rowError("a dead-lettered entry that does not decode");
					return Object.freeze({
						eventId,
						...(kind ? { kind } : {}),
						resourceType,
						resourceId,
						attempts,
						reason,
						deadAt,
						token: Object.freeze({ environmentId, subscriptionId, tenantId, eventId, generation }),
					});
				}),
			);
		},
		async requeue(value: AccessChangeDeadLetterToken): Promise<boolean> {
			const { subscriptionId, tenantId, token } = deadLetterToken(value);
			if (token.environmentId !== environmentId) return false;
			const rows = await withImmediateRetry(executor, (tx) =>
				tx.query(
					`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL, attempts = 0,
  dead_at = NULL, dead_reason = NULL, next_attempt_at = (${SQLITE_CLOCK_MS})
WHERE environment_id = ? AND subscription_id = ? AND event_id = ? AND claim_generation = ? AND tenant_id = ?
  AND dead_at IS NOT NULL AND delivered_at IS NULL AND lease_until IS NULL
  AND claim_generation < ${MAX_GENERATION}
RETURNING event_id`,
					[environmentId, subscriptionId, token.eventId, BigInt(token.generation), tenantId],
				),
			);
			return rows.rows.length === 1;
		},
		async discardDeadLetter(value: AccessChangeDeadLetterToken): Promise<boolean> {
			const { subscriptionId, tenantId, token } = deadLetterToken(value);
			if (token.environmentId !== environmentId) return false;
			const rows = await withImmediateRetry(executor, (tx) =>
				tx.query(
					`DELETE FROM ${queue}
WHERE environment_id = ? AND subscription_id = ? AND event_id = ? AND claim_generation = ? AND tenant_id = ?
  AND dead_at IS NOT NULL AND delivered_at IS NULL AND lease_until IS NULL
RETURNING event_id`,
					[environmentId, subscriptionId, token.eventId, BigInt(token.generation), tenantId],
				),
			);
			return rows.rows.length === 1;
		},
	});
}
