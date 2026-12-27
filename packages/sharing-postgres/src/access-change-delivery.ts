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
import { sqlStateOf } from "./migrate.js";
import {
	ACCESS_DELIVERY_ORIGIN_TABLE,
	assertIdentifierPart,
	normalizePostgresResourceSqlTypes,
	quoteIdentifier,
	sharingTables,
	type PostgresResourceDescriptor,
	type ResourceSharingMigration,
} from "./schema.js";
import {
	RollbackOutcome,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "./sql.js";

const MAX_GENERATION = "9223372036854775807";
/** A claimed entry's generation: claiming increments it, so a live token is never `0`. */
const GENERATION = /^[1-9]\d{0,18}$/;
const XID8 = /^(0|[1-9]\d{0,19})$/;
const EPOCH = /^[1-9]\d{0,18}$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN_TABLE = quoteIdentifier(ACCESS_DELIVERY_ORIGIN_TABLE);
/** Bounds of one queue `INSERT`: rows, and UTF-8 bytes of their payloads and other strings. */
const MAX_BATCH_ROWS = 64;
const MAX_BATCH_BYTES = 262_144;
/** Rolls back a page that was written without lookups and met a change already queued. */
const NEEDS_PRECHECK = Symbol("needs-precheck");

/**
 * A prepared queue row. `drainSource` serializes a page's payloads once, outside its retry loop;
 * `rebaseline` prepares them page by page inside its transaction.
 */
interface QueueEntry {
	readonly eventId: string;
	readonly resourceId: string;
	readonly action: AccessChangeEvent["action"];
	/** The event as JSON. */
	readonly payload: string;
	/** UTF-8 bytes of the four strings above. */
	readonly bytes: number;
}

function queueEntry(eventId: string, event: AccessChangeEvent): QueueEntry {
	const { resourceId, action } = event;
	const payload = JSON.stringify(event);
	let bytes = 0;
	for (const part of [eventId, resourceId, action, payload]) bytes += Buffer.byteLength(part);
	return Object.freeze({ eventId, resourceId, action, payload, bytes });
}

/**
 * `entries` in source order, the first of each event ID only, in batches of at most
 * `MAX_BATCH_ROWS` rows and `MAX_BATCH_BYTES` bytes. An entry over the byte bound is a batch of
 * its own. Exported for tests, not from the package.
 */
export function queueBatches(entries: readonly QueueEntry[]): readonly (readonly QueueEntry[])[] {
	const batches: QueueEntry[][] = [];
	const seen = new Set<string>();
	let batch: QueueEntry[] = [];
	let bytes = 0;
	for (const entry of entries) {
		if (seen.has(entry.eventId)) continue;
		seen.add(entry.eventId);
		if (
			batch.length === 0 ||
			batch.length === MAX_BATCH_ROWS ||
			bytes + entry.bytes > MAX_BATCH_BYTES
		) {
			batch = [];
			bytes = 0;
			batches.push(batch);
		}
		batch.push(entry);
		bytes += entry.bytes;
	}
	return batches;
}

/** Table names of the access-change delivery state for one prefix. */
function deliveryTables(tablePrefix: string) {
	assertIdentifierPart(tablePrefix);
	const subscription = `${tablePrefix}_access_subscription_v1`;
	const cursor = `${tablePrefix}_access_cursor_v1`;
	const queue = `${tablePrefix}_access_delivery_v1`;
	const head = `${tablePrefix}_access_delivery_head_idx`;
	const dead = `${tablePrefix}_access_delivery_dead_idx`;
	const done = `${tablePrefix}_access_delivery_done_idx`;
	for (const name of [subscription, cursor, queue, head, dead, done]) assertIdentifierPart(name);
	return { subscription, cursor, queue, head, dead, done };
}

/**
 * Idempotent steps that create the access-change delivery tables for `applyPostgresMigrations`;
 * never run automatically. They are separate from the audit tables: a drain never updates or
 * deletes an audit row (only the operator action `rebaseline` clears positions). The audit tables'
 * own commit-order column, index and origin row come from
 * `createResourceSharingMigrations` (steps `<owner>:audit-delivery-position` and
 * `<owner>:audit-delivery-index`).
 */
export function createAccessChangeDeliveryMigrations(options: {
	readonly tablePrefix: string;
}): readonly ResourceSharingMigration[] {
	const tables = deliveryTables(options.tablePrefix);
	const subscription = quoteIdentifier(tables.subscription);
	const cursor = quoteIdentifier(tables.cursor);
	const queue = quoteIdentifier(tables.queue);
	return Object.freeze([
		Object.freeze({
			name: `access-change-delivery:${options.tablePrefix}:v1`,
			sql: `CREATE TABLE IF NOT EXISTS ${subscription} (
  environment_id text NOT NULL,
  subscription_id text NOT NULL,
  tenant_id text NOT NULL,
  halted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (environment_id, subscription_id)
);
CREATE TABLE IF NOT EXISTS ${cursor} (
  environment_id text NOT NULL,
  subscription_id text NOT NULL,
  resource_type text NOT NULL,
  position_xid xid8 NOT NULL,
  epoch bigint NOT NULL DEFAULT 1,
  audit_table text NOT NULL,
  position_resource text NOT NULL,
  position_event text NOT NULL,
  next_ordinal bigint NOT NULL CHECK (next_ordinal > 0),
  PRIMARY KEY (environment_id, subscription_id, resource_type)
);
CREATE TABLE IF NOT EXISTS ${queue} (
  environment_id text NOT NULL,
  subscription_id text NOT NULL,
  event_id text NOT NULL,
  resource_type text NOT NULL,
  tenant_id text NOT NULL,
  resource_id text NOT NULL,
  ordinal bigint NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claim_generation bigint NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  lease_until timestamptz,
  next_attempt_at timestamptz NOT NULL,
  delivered_at timestamptz,
  dead_at timestamptz,
  dead_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (environment_id, subscription_id, event_id),
  UNIQUE (environment_id, subscription_id, resource_type, ordinal),
  CHECK ((dead_at IS NULL) = (dead_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(tables.head)} ON ${queue} (environment_id, subscription_id, resource_type, tenant_id, resource_id, ordinal) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(tables.dead)} ON ${queue} (environment_id, subscription_id, dead_at, event_id) WHERE dead_at IS NOT NULL AND delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS ${quoteIdentifier(tables.done)} ON ${queue} (environment_id, subscription_id, delivered_at) WHERE delivered_at IS NOT NULL;`,
		}),
	]);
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

/**
 * A refused read of the origin table. A drain only reads it; `adoptCluster` and `rebaseline` lock
 * and update it, which is the schema owner's work.
 */
function originPrivilegeError(forUpdate: boolean): AccessChangeDeliveryError {
	return new AccessChangeDeliveryError(
		"missing-privilege",
		forUpdate
			? `adoptCluster and rebaseline lock and update ${ACCESS_DELIVERY_ORIGIN_TABLE}: run them with the schema owner's executor, or GRANT SELECT, UPDATE ON it TO the role that runs them`
			: `The delivery role cannot read ${ACCESS_DELIVERY_ORIGIN_TABLE}: GRANT SELECT ON it TO the role that drains`,
	);
}

/** A permission error from the delivery tables, as `missing-privilege` naming the grants. */
function privilegeError(error: unknown): unknown {
	if (error instanceof AccessChangeDeliveryError || sqlStateOf(error) !== "42501") return error;
	return new AccessChangeDeliveryError(
		"missing-privilege",
		`The delivery role is missing a privilege: grant it SELECT, INSERT, UPDATE and DELETE on the delivery tables, SELECT on ${ACCESS_DELIVERY_ORIGIN_TABLE} and the audit tables, and EXECUTE on pg_control_system()`,
	);
}

function foreignCluster(): AccessChangeDeliveryError {
	return new AccessChangeDeliveryError(
		"foreign-cluster",
		"Access-change delivery positions come from another PostgreSQL cluster; after pg_upgrade call adoptCluster, after a logical restore call rebaseline",
	);
}

function rowError(message: string): AccessChangeDeliveryError {
	return new AccessChangeDeliveryError(
		"invalid-row",
		`Access-change delivery storage returned ${message}`,
	);
}

/** The JSON payload as stored, re-captured through the allow-list; `undefined` if it does not decode. */
function decodedEvent(value: unknown): AccessChangeEvent | undefined {
	try {
		return captureAccessChangeEvent(typeof value === "string" ? JSON.parse(value) : value);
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

function validTenant(value: unknown): value is string {
	return validOpaqueId(value);
}

/** The PostgreSQL store, with the operator actions for a cluster whose identity changed. */
export interface PostgresAccessChangeDeliveryStore extends AccessChangeDeliveryStore {
	/**
	 * Accept this cluster as the one the store's audit positions belong to, keeping every cursor
	 * and position. Only for `pg_upgrade` or a physical copy, where the transaction counter carries
	 * over; success does not prove that it did. Refuses, with code `foreign-cluster`, when any
	 * position is at or beyond the next transaction ID or any subscription is halted (both mean a
	 * logical restore: use `rebaseline`). Returns `adopted: false` when there was nothing to adopt.
	 * Needs `UPDATE` on the origin table: run it with the schema owner's executor.
	 */
	adoptCluster(): Promise<{ readonly adopted: boolean }>;
	/**
	 * After a logical restore (`pg_dump`, logical replication), and before the application writes
	 * anything on the new cluster: for the store's audit tables, queue the outstanding restored
	 * changes, in their original order, of every subscription of the store's environment that
	 * exists now, has drained the resource and has a tenant the column can hold; clear every audit
	 * row's position, for every tenant; advance the tables' epoch, so every
	 * cursor of an earlier epoch, in any store, starts again from changes committed afterwards
	 * (queued entries and their ordinals are kept); record this cluster and clear the environment's halts.
	 *
	 * Changes committed before the rebaseline are delivered only to subscriptions that existed when
	 * it ran; a subscription created later starts from changes committed afterwards. A change
	 * written on the new cluster before this runs is not delivered, or is delivered out of order.
	 * Refuses with `missing-origin` when an origin row is missing, unless `force` is set: that is
	 * usually a missing grant, fixed by applying the migration again, not a restore. Forced, it
	 * records the table at an epoch above every epoch its cursors under this prefix hold and above
	 * the current time in milliseconds (a large number, by design, so it cannot meet another
	 * prefix's cursors), reads from where it stands only a cursor at the newest of those epochs,
	 * restarts older ones from the start of the table, and then advances the epoch as usual.
	 * A restored access change that does not decode is set aside and counted. Returns what it did;
	 * `rebaselined: false`, changing nothing, when the positions already belong to this cluster
	 * and no subscription is halted, unless `force` is set. Needs `UPDATE` on the audit and origin
	 * tables: run it with the schema owner's executor.
	 */
	rebaseline(input?: { readonly force?: boolean }): Promise<RebaselineResult>;
}

/** What `rebaseline` did. */
export interface RebaselineResult {
	readonly rebaselined: boolean;
	/** Subscriptions of this environment that had at least one restored change queued. */
	readonly subscriptions: number;
	/** Entries newly queued for them. */
	readonly entries: number;
	/** Audit rows, of every tenant, whose position was cleared. */
	readonly positionsCleared: number;
	/** Restored access-change rows that did not decode and were not queued. */
	readonly rowsSkipped: number;
}

/**
 * The access-change delivery store for PostgreSQL. `resources` are the same descriptors passed to
 * `createResourceSharingMigrations`; a drain reads their audit tables and never writes them. The store is
 * bound to one `environmentId`: every subscription, cursor and queue row carries it, and a token
 * of another environment is refused.
 *
 * Ordering. A drain reads audit rows in `(delivery_xid, resource_id, event_id)` order and only those whose
 * writing transaction is older than every transaction still running, so a row that commits later
 * always sorts after the cursor and nothing is skipped. Sharing mutations run at SERIALIZABLE,
 * write at most one access change per resource per transaction, and update that resource's
 * sharing revision, so of two committed changes to the same resource the later one started after
 * the earlier one committed and has the larger transaction ID: per resource, drain order is
 * commit order.
 *
 * Transaction IDs belong to one cluster. The sharing migration records the cluster's
 * `system_identifier` when it starts writing positions; a drain on any other cluster, and one that
 * finds a position at or beyond the next transaction ID (which also halts the subscription), throws
 * `AccessChangeDeliveryError` (`foreign-cluster`) until an operator calls `adoptCluster` or
 * `rebaseline`, instead of skipping or reordering rows.
 *
 * A drain reads the audit table outside any transaction, so it takes no SERIALIZABLE predicate
 * locks that could abort sharing writes, then queues the rows and advances the cursor in one
 * short transaction that first checks the cursor has not moved.
 */
export function createPostgresAccessChangeDeliveryStore(options: {
	readonly executor: ParameterizedSqlExecutor;
	readonly tablePrefix: string;
	readonly environmentId: string;
	readonly resources: readonly PostgresResourceDescriptor[];
}): PostgresAccessChangeDeliveryStore {
	const executor = options.executor;
	const environmentId = options.environmentId;
	if (!validOpaqueId(environmentId)) throw new TypeError("Invalid access-change environment");
	const tables = deliveryTables(options.tablePrefix);
	const subscriptionTable = quoteIdentifier(tables.subscription);
	const cursor = quoteIdentifier(tables.cursor);
	const queue = quoteIdentifier(tables.queue);
	if (!Array.isArray(options.resources) || options.resources.length === 0)
		throw new TypeError("An access-change delivery store needs at least one resource descriptor");
	const sources = options.resources.map((descriptor) => ({
		resourceType: descriptor.resourceType,
		audit: quoteIdentifier(sharingTables(descriptor).audit),
		auditName: sharingTables(descriptor).audit,
		uuidTenant: normalizePostgresResourceSqlTypes(descriptor).tenantSqlType === "uuid",
	}));
	const resourceTypes = Object.freeze(sources.map((source) => source.resourceType));
	if (new Set(resourceTypes).size !== resourceTypes.length || !resourceTypes.every(validOpaqueId))
		throw new TypeError("Access-change resource types must be distinct opaque IDs");
	const uuidTenant = sources.some((source) => source.uuidTenant);

	type Query = Pick<ParameterizedSqlExecutor, "query">;
	interface Position {
		readonly xid: string;
		readonly resource: string;
		readonly event: string;
	}
	interface StoredCursor extends Position {
		readonly epoch: string;
	}

	/** This cluster's identity: kept by physical copies and promoted standbys, new after initdb. */
	async function clusterId(query: Query = executor): Promise<string> {
		let row: SqlRow | undefined;
		try {
			row = (
				await query.query<SqlRow>("SELECT system_identifier::text AS id FROM pg_control_system()")
			).rows[0];
		} catch (error) {
			if (sqlStateOf(error) === "42501")
				throw new AccessChangeDeliveryError(
					"missing-privilege",
					"This role cannot read the cluster identity: GRANT EXECUTE ON FUNCTION pg_control_system() TO the role that drains, or that runs adoptCluster or rebaseline",
				);
			throw error;
		}
		const id = text(row?.id);
		if (!id) throw rowError("a cluster identity that does not decode");
		return id;
	}

	/**
	 * Each source's origin: the cluster its audit positions were first written on, recorded by the
	 * sharing migration, and the epoch a rebaseline advances.
	 */
	async function origins(
		query: Query = executor,
		lock = false,
	): Promise<Map<string, { readonly cluster: string; readonly epoch: string }>> {
		let rows: readonly SqlRow[];
		try {
			rows = (
				await query.query<SqlRow>(
					`SELECT audit_table, cluster_id, epoch::text AS epoch FROM ${ORIGIN_TABLE} WHERE audit_table = ANY($1::text[])${lock ? " FOR UPDATE" : ""}`,
					[sources.map((source) => source.auditName)],
				)
			).rows;
		} catch (error) {
			if (sqlStateOf(error) === "42501") throw originPrivilegeError(lock);
			throw error;
		}
		const found = new Map<string, { cluster: string; epoch: string }>();
		for (const row of rows) {
			const cluster = text(row.cluster_id);
			const epoch = text(row.epoch);
			if (typeof row.audit_table !== "string" || !cluster || !epoch || !EPOCH.test(epoch))
				throw rowError("a delivery origin that does not decode");
			found.set(row.audit_table, { cluster, epoch });
		}
		for (const source of sources)
			if (!found.has(source.auditName))
				throw new AccessChangeDeliveryError(
					"missing-origin",
					`No delivery origin is recorded for ${source.auditName}. Most often the migration role could not read pg_control_system() or insert into ${ACCESS_DELIVERY_ORIGIN_TABLE}: grant it EXECUTE on pg_control_system() and INSERT on the origin table, then apply the createResourceSharingMigrations steps again. Only if this database was restored from another cluster, call rebaseline({ force: true }) instead, before the application writes`,
				);
		return found;
	}

	/**
	 * Refuse unless every source's positions were written on this cluster; checked before any
	 * binding or read. Returns each resource type's epoch.
	 */
	async function assertOrigin(): Promise<Map<string, string>> {
		const [recorded, current] = await Promise.all([origins(), clusterId()]);
		const epochs = new Map<string, string>();
		for (const source of sources) {
			const origin = recorded.get(source.auditName);
			if (!origin || origin.cluster !== current) throw foreignCluster();
			epochs.set(source.resourceType, origin.epoch);
		}
		return epochs;
	}

	/**
	 * Bind the subscription to `tenantId` on first use and refuse it for any other tenant, or while
	 * it is halted. A tenant whose spelling cannot match a `uuid` column is refused before the
	 * binding is written, so correcting it on the same subscription works.
	 */
	async function bind(subscriptionId: string, tenantId: string): Promise<void> {
		if (uuidTenant && !CANONICAL_UUID.test(tenantId))
			throw new AccessChangeDeliveryError(
				"tenant-spelling",
				"A tenant of a uuid tenant column must be given as a lowercase canonical UUID",
			);
		const select = `SELECT tenant_id, halted FROM ${subscriptionTable} WHERE environment_id = $1 AND subscription_id = $2`;
		let bound = (await executor.query<SqlRow>(select, [environmentId, subscriptionId])).rows[0];
		if (!bound) {
			await executor.query(
				`INSERT INTO ${subscriptionTable} (environment_id, subscription_id, tenant_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				[environmentId, subscriptionId, tenantId],
			);
			bound = (await executor.query<SqlRow>(select, [environmentId, subscriptionId])).rows[0];
		}
		if (!text(bound?.tenant_id) || typeof bound?.halted !== "boolean")
			throw rowError("a subscription binding that does not decode");
		if (bound.tenant_id !== tenantId)
			throw new AccessChangeDeliveryError(
				"tenant-bound",
				"This subscription is bound to another tenant",
			);
		if (bound.halted) throw foreignCluster();
	}

	/**
	 * The cursor as stored (`stored`, compared under lock before it moves) and the position a drain
	 * starts from: the start of the table when the cursor belongs to an earlier epoch, because a
	 * rebaseline cleared every position it could point at.
	 */
	async function readPosition(
		query: Query,
		subscriptionId: string,
		source: (typeof sources)[number],
		epoch: string,
	): Promise<{
		readonly position: Position;
		readonly stored: StoredCursor;
		readonly present: boolean;
	}> {
		const state = (
			await query.query<SqlRow>(
				`SELECT position_xid::text AS position_xid, position_resource, position_event, epoch::text AS epoch, audit_table
FROM ${cursor} WHERE environment_id = $1 AND subscription_id = $2 AND resource_type = $3`,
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
		const stored = state
			? {
					xid: text(state.position_xid),
					resource: state.position_resource,
					event: state.position_event,
					epoch: text(state.epoch),
				}
			: { xid: "0", resource: "", event: "", epoch };
		if (
			!stored.xid ||
			!XID8.test(stored.xid) ||
			typeof stored.resource !== "string" ||
			typeof stored.event !== "string" ||
			!stored.epoch ||
			!EPOCH.test(stored.epoch)
		)
			throw rowError("a delivery cursor that does not decode");
		const position =
			stored.epoch === epoch ? (stored as Position) : { xid: "0", resource: "", event: "" };
		return { position, stored: stored as StoredCursor, present: state !== undefined };
	}

	/**
	 * One page of a tenant's audit rows past `position`, in `(delivery_xid, resource_id, event_id)`
	 * order, the audit key. With `fenced`, only rows of transactions older than every running one.
	 */
	async function readPage(
		query: Query,
		source: (typeof sources)[number],
		tenantId: string,
		position: Position,
		limit: number,
		fenced: boolean,
	) {
		return (
			await query.query<SqlRow>(
				`SELECT audit.tenant_id::text AS stored_tenant, audit.event_id, audit.resource_id::text AS resource_id, audit.actor_type, audit.actor_id,
  audit.action, audit.subject_type, audit.subject_id, audit.invitation_id, audit.from_tenant_id, audit.to_tenant_id,
  to_char(audit.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
  audit.delivery_xid::text AS row_xid
FROM ${source.audit} AS audit
WHERE audit.tenant_id = $1 AND audit.delivery_xid IS NOT NULL
  AND (audit.delivery_xid, audit.resource_id::text COLLATE "C", audit.event_id COLLATE "C")
    > ($2::xid8, $3::text COLLATE "C", $4::text COLLATE "C")
  ${fenced ? "AND audit.delivery_xid < pg_snapshot_xmin(pg_current_snapshot())" : ""}
ORDER BY audit.delivery_xid, audit.resource_id::text COLLATE "C", audit.event_id COLLATE "C"
LIMIT $5`,
				[tenantId, position.xid, position.resource, position.event, limit],
			)
		).rows;
	}

	/**
	 * The access changes among `rows`, captured through the allow-list and serialized for the queue,
	 * and the last position.
	 */
	async function entriesOf(
		source: (typeof sources)[number],
		tenantId: string,
		rows: readonly SqlRow[],
		from: Position,
		options: { readonly skipInvalid?: boolean } = {},
	) {
		const entries: QueueEntry[] = [];
		let last = from;
		let skipped = 0;
		for (const row of rows) {
			const xid = text(row.row_xid);
			const auditEventId = row.event_id;
			const resourceId = row.resource_id;
			// The paging key only has to be the stored key; an empty part is still a position, and the
			// row itself fails to decode below.
			if (
				!xid ||
				!XID8.test(xid) ||
				typeof auditEventId !== "string" ||
				typeof resourceId !== "string"
			)
				throw rowError("an audit row that does not decode");
			// The query matched by the column's SQL type; a UUID column also matches other spellings
			// of the same value. Only the exact stored spelling is this subscription's tenant.
			if (row.stored_tenant !== tenantId)
				throw new AccessChangeDeliveryError(
					"tenant-spelling",
					"The stored tenant ID is a different spelling of the requested tenant ID",
				);
			last = { xid, resource: resourceId, event: auditEventId };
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
				occurredAt: row.occurred_at,
			});
			if (!event) {
				// A rebaseline sets such a row aside and reports it, rather than abandoning every
				// other subscription's outstanding changes; a drain stops on it.
				if (options.skipInvalid === true) {
					skipped += 1;
					continue;
				}
				throw rowError("an audit row that does not decode");
			}
			const eventId = await accessChangeDeliveryId({
				resourceType: source.resourceType,
				tenantId,
				resourceId: event.resourceId,
				auditEventId: event.id,
			});
			entries.push(queueEntry(eventId, event));
		}
		return { entries, last, skipped };
	}

	/** The event IDs of a queue result, each of which must decode and belong to an `asked` entry. */
	function queuedIds(rows: readonly SqlRow[], asked: readonly QueueEntry[]): Set<string> {
		const allowed = new Set(asked.map((entry) => entry.eventId));
		const ids = new Set<string>();
		for (const row of rows) {
			const eventId = text(row.event_id);
			if (!eventId) throw rowError("a queue entry that does not decode");
			if (!allowed.has(eventId)) throw rowError("a queue entry that was not asked for");
			ids.add(eventId);
		}
		return ids;
	}

	/**
	 * Queue the entries of `batch` that are not queued yet, in order, from `ordinal`; returns how
	 * many there were. The caller holds the cursor's lock.
	 *
	 * Without `precheck` every entry is taken to be new. If fewer rows are inserted, the ordinals
	 * already assigned are wrong, so `RollbackOutcome(NEEDS_PRECHECK)` rolls the page back. With
	 * `precheck` the entries already queued are looked up first and take no ordinal. That lookup is
	 * a SERIALIZABLE read of the queue, which inserts for other subscriptions can conflict with, so
	 * a drain does it only when it has to.
	 */
	async function insertBatch(
		tx: Query,
		subscriptionId: string,
		tenantId: string,
		resourceType: string,
		ordinal: bigint,
		batch: readonly QueueEntry[],
		precheck: boolean,
	): Promise<number> {
		let fresh = batch;
		if (precheck) {
			const existing = await tx.query<SqlRow>(
				`SELECT event_id FROM ${queue}
WHERE environment_id = $1 AND subscription_id = $2 AND event_id = ANY($3::text[])`,
				[environmentId, subscriptionId, batch.map((entry) => entry.eventId)],
			);
			const queued = queuedIds(existing.rows, batch);
			fresh = batch.filter((entry) => !queued.has(entry.eventId));
			if (fresh.length === 0) return 0;
		}
		const values: SqlValue[] = [environmentId, subscriptionId, resourceType, tenantId];
		const tuples = fresh.map((entry, index) => {
			const at = values.length;
			values.push(
				entry.eventId,
				entry.resourceId,
				(ordinal + BigInt(index)).toString(),
				entry.action,
				entry.payload,
			);
			return `($1, $2, $${at + 1}, $3, $4, $${at + 2}, $${at + 3}::bigint, $${at + 4}, $${at + 5}::jsonb, clock_timestamp())`;
		});
		const { rows } = await tx.query<SqlRow>(
			`INSERT INTO ${queue} (environment_id, subscription_id, event_id, resource_type, tenant_id, resource_id, ordinal, kind, payload, next_attempt_at)
VALUES ${tuples.join(",\n")}
ON CONFLICT (environment_id, subscription_id, event_id) DO NOTHING RETURNING event_id`,
			values,
		);
		// RETURNING promises no row order. The IDs are all of `fresh`, so as many distinct ones as
		// `fresh` has are exactly its IDs.
		const inserted = queuedIds(rows, fresh);
		if (rows.length !== inserted.size) throw rowError("a queue entry twice");
		if (inserted.size < fresh.length) {
			if (precheck) throw rowError("fewer queue entries than were inserted");
			throw new RollbackOutcome(NEEDS_PRECHECK);
		}
		return fresh.length;
	}

	/**
	 * Queue `entries` and move the cursor to `to` inside `tx`, only if the source is still in
	 * `epoch`, the subscription is not halted (unless `halted` is allowed) and the cursor is still
	 * as `stored` was read. Returns how many entries were new, or `undefined` when any of that
	 * changed after the read: another drain or a rebaseline got there first. Without `precheck`, an
	 * entry already queued rolls the page back; see `insertBatch`.
	 */
	async function writePage(
		tx: Query,
		subscriptionId: string,
		tenantId: string,
		source: (typeof sources)[number],
		epoch: string,
		stored: StoredCursor,
		to: Position,
		entries: readonly QueueEntry[],
		options: { readonly whileHalted?: boolean; readonly precheck?: boolean } = {},
	): Promise<number | undefined> {
		// A plain read: the transaction is SERIALIZABLE, so a rebaseline committing alongside it
		// conflicts with it, and a cursor written under an older epoch is treated as reset anyway.
		// (A row lock would need UPDATE on the origin table, which the drain role does not have.)
		const fence = (
			await tx.query<SqlRow>(
				`SELECT epoch::text AS epoch FROM ${ORIGIN_TABLE} WHERE audit_table = $1`,
				[source.auditName],
			)
		).rows[0];
		if (fence?.epoch !== epoch) return undefined;
		const bound = (
			await tx.query<SqlRow>(
				`SELECT halted FROM ${subscriptionTable} WHERE environment_id = $1 AND subscription_id = $2 FOR SHARE`,
				[environmentId, subscriptionId],
			)
		).rows[0];
		if (!bound || (bound.halted !== false && options.whileHalted !== true)) return undefined;
		await tx.query(
			`INSERT INTO ${cursor} (environment_id, subscription_id, resource_type, position_xid, epoch, audit_table, position_resource, position_event, next_ordinal)
VALUES ($1, $2, $3, '0'::xid8, $4::bigint, $5, '', '', 1) ON CONFLICT DO NOTHING`,
			[environmentId, subscriptionId, source.resourceType, epoch, source.auditName],
		);
		const locked = (
			await tx.query<SqlRow>(
				`SELECT position_xid::text AS position_xid, position_resource, position_event, epoch::text AS epoch, next_ordinal::text AS next_ordinal, audit_table
FROM ${cursor} WHERE environment_id = $1 AND subscription_id = $2 AND resource_type = $3 FOR UPDATE`,
				[environmentId, subscriptionId, source.resourceType],
			)
		).rows[0];
		const nextOrdinal = text(locked?.next_ordinal);
		if (!locked || !nextOrdinal) throw rowError("a delivery cursor that does not decode");
		// Another store's first drain of this subscription may have recorded the cursor first.
		if (locked.audit_table !== source.auditName)
			throw new AccessChangeDeliveryError(
				"source-conflict",
				`Resource type ${source.resourceType} is already delivered from another audit table under this delivery prefix; give this store its own tablePrefix`,
			);
		if (
			locked.position_xid !== stored.xid ||
			locked.position_resource !== stored.resource ||
			locked.position_event !== stored.event ||
			locked.epoch !== stored.epoch
		)
			return undefined;
		let ordinal = BigInt(nextOrdinal);
		let added = 0;
		for (const batch of queueBatches(entries)) {
			const count = await insertBatch(
				tx,
				subscriptionId,
				tenantId,
				source.resourceType,
				ordinal,
				batch,
				options.precheck === true,
			);
			ordinal += BigInt(count);
			added += count;
		}
		await tx.query(
			`UPDATE ${cursor} SET position_xid = $4::xid8, position_resource = $5, position_event = $6, next_ordinal = $7::bigint, epoch = $8::bigint
WHERE environment_id = $1 AND subscription_id = $2 AND resource_type = $3`,
			[
				environmentId,
				subscriptionId,
				source.resourceType,
				to.xid,
				to.resource,
				to.event,
				ordinal.toString(),
				epoch,
			],
		);
		return added;
	}

	async function drainSource(
		source: (typeof sources)[number],
		subscriptionId: string,
		tenantId: string,
		limit: number,
		epoch: string,
	): Promise<{ enqueued: number; scanned: number; discarded: boolean }> {
		const { position, stored, present } = await readPosition(
			executor,
			subscriptionId,
			source,
			epoch,
		);
		// A subscription's first drain of a source records its cursor, even with nothing to read,
		// so a rebaseline knows which sources the subscription is served from.
		if (!present)
			await executor.query(
				`INSERT INTO ${cursor} (environment_id, subscription_id, resource_type, position_xid, epoch, audit_table, position_resource, position_event, next_ordinal)
VALUES ($1, $2, $3, '0'::xid8, $4::bigint, $5, '', '', 1) ON CONFLICT DO NOTHING`,
				[environmentId, subscriptionId, source.resourceType, epoch, source.auditName],
			);
		// A position at or above the next unassigned transaction ID comes from another cluster:
		// halt the subscription, durably, so it stays refused after the counter catches up.
		const horizon = (
			await executor.query<SqlRow>(
				`SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS xmax,
  EXISTS (
    SELECT 1 FROM ${source.audit} AS audit
    WHERE audit.tenant_id = $1 AND audit.delivery_xid >= pg_snapshot_xmax(pg_current_snapshot())
  ) AS ahead`,
				[tenantId],
			)
		).rows[0];
		const xmax = text(horizon?.xmax);
		if (!xmax || !XID8.test(xmax) || typeof horizon?.ahead !== "boolean")
			throw rowError("a snapshot that does not decode");
		if (horizon.ahead || BigInt(position.xid) >= BigInt(xmax)) {
			// Only in the epoch this drain read: the subscription row is locked and the epoch re-read
			// in one SERIALIZABLE transaction, so a rebaseline committing alongside is never undone.
			await withSerializableRetry(executor, async (tx) => {
				await tx.query(
					`SELECT 1 FROM ${subscriptionTable} WHERE environment_id = $1 AND subscription_id = $2 FOR UPDATE`,
					[environmentId, subscriptionId],
				);
				const now = (
					await tx.query<SqlRow>(
						`SELECT epoch::text AS epoch FROM ${ORIGIN_TABLE} WHERE audit_table = $1`,
						[source.auditName],
					)
				).rows[0];
				if (now?.epoch === epoch)
					await tx.query(
						`UPDATE ${subscriptionTable} SET halted = true WHERE environment_id = $1 AND subscription_id = $2`,
						[environmentId, subscriptionId],
					);
			});
			throw foreignCluster();
		}
		const rows = await readPage(executor, source, tenantId, position, limit, true);
		if (rows.length === 0) return { enqueued: 0, scanned: 0, discarded: false };
		const { entries, last } = await entriesOf(source, tenantId, rows, position);
		const write = (precheck: boolean) =>
			withSerializableRetry(executor, (tx) =>
				writePage(tx, subscriptionId, tenantId, source, epoch, stored, last, entries, { precheck }),
			);
		let enqueued: number | undefined;
		try {
			try {
				enqueued = await write(false);
			} catch (error) {
				if (!(error instanceof RollbackOutcome && error.value === NEEDS_PRECHECK)) throw error;
				// The whole page rolled back: write it again, looking up what is queued already.
				enqueued = await write(true);
			}
		} catch (error) {
			throw privilegeError(error);
		}
		// Another drain moved the cursor, or a rebaseline or halt intervened, after the read: the
		// page was discarded, so this drain cannot say it caught up.
		return { enqueued: enqueued ?? 0, scanned: rows.length, discarded: enqueued === undefined };
	}

	/** Every audit row's position, in each store resource's audit table, cleared; how many. */
	async function clearPositions(tx: Query): Promise<number> {
		let cleared = 0;
		for (const source of sources)
			cleared += (
				await tx.query(
					`UPDATE ${source.audit} SET delivery_xid = NULL WHERE delivery_xid IS NOT NULL`,
				)
			).rowCount;
		return cleared;
	}

	function outbox(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
	}): AccessChangeDeliveryPort {
		const subscriptionId = input?.subscriptionId;
		const tenantId = input?.tenantId;
		if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
		if (!validTenant(tenantId)) throw new TypeError("Invalid tenant ID");
		// A token names its subscription, so a token of one subscription's port never settles the
		// same event queued for another.
		const tokenPrefix = `${subscriptionId}/`;
		const fenced = async (
			value: OutboxDeliveryToken,
			sql: string,
			extra: readonly (string | number)[] = [],
		): Promise<SqlRow | undefined> => {
			const token = captureToken(value);
			if (token.environmentId !== environmentId || !token.eventId.startsWith(tokenPrefix))
				return undefined;
			return (
				await executor.query<SqlRow>(sql, [
					environmentId,
					subscriptionId,
					token.eventId.slice(tokenPrefix.length),
					token.generation,
					tenantId,
					...extra,
				])
			).rows[0];
		};
		// Settlement needs the current generation and a lease that has not expired, as the
		// protected-write outbox does: after expiry the entry belongs to the next claim.
		const scope = `environment_id = $1 AND subscription_id = $2 AND event_id = $3 AND claim_generation = $4::bigint AND tenant_id = $5
  AND delivered_at IS NULL AND dead_at IS NULL AND lease_until IS NOT NULL AND lease_until > clock_timestamp()`;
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
				// At most one entry per resource: the oldest undelivered one. A leased, waiting or
				// dead-lettered head holds back the rest of its resource and nothing else. Only the
				// port's tenant is claimed.
				const rows = (
					await executor.query<SqlRow>(
						`WITH ready AS (
  SELECT entry.event_id FROM ${queue} AS entry
  WHERE entry.environment_id = $1 AND entry.subscription_id = $2 AND entry.tenant_id = $5
    AND entry.delivered_at IS NULL AND entry.dead_at IS NULL
    AND (entry.lease_until IS NULL OR entry.lease_until <= clock_timestamp())
    AND entry.next_attempt_at <= clock_timestamp()
    AND entry.claim_generation < ${MAX_GENERATION}
    AND NOT EXISTS (
      SELECT 1 FROM ${queue} AS earlier
      WHERE earlier.environment_id = entry.environment_id AND earlier.subscription_id = entry.subscription_id
        AND earlier.resource_type = entry.resource_type AND earlier.tenant_id = entry.tenant_id
        AND earlier.resource_id = entry.resource_id AND earlier.delivered_at IS NULL
        AND earlier.ordinal < entry.ordinal
    )
  ORDER BY entry.created_at, entry.resource_type, entry.ordinal
  LIMIT $3
  FOR UPDATE OF entry SKIP LOCKED
)
UPDATE ${queue} AS entry
SET claim_generation = entry.claim_generation + 1, attempts = entry.attempts + 1,
  lease_until = clock_timestamp() + $4::double precision * interval '1 millisecond'
FROM ready
WHERE entry.environment_id = $1 AND entry.subscription_id = $2 AND entry.event_id = ready.event_id
  AND entry.tenant_id = $5 AND entry.delivered_at IS NULL AND entry.dead_at IS NULL
  AND (entry.lease_until IS NULL OR entry.lease_until <= clock_timestamp())
RETURNING entry.event_id, entry.kind, entry.payload, entry.claim_generation::text AS generation, entry.attempts,
  entry.resource_type, entry.resource_id`,
						[environmentId, subscriptionId, limit, leaseMs, tenantId],
					)
				).rows;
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
						const dead = await executor.query(
							`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL,
  dead_at = clock_timestamp(), dead_reason = $6
WHERE ${scope} AND claim_generation < ${MAX_GENERATION} RETURNING event_id`,
							[environmentId, subscriptionId, eventId, generation, tenantId, INVALID_ENTRY_REASON],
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
					`UPDATE ${queue} SET delivered_at = clock_timestamp(), lease_until = NULL WHERE ${scope} RETURNING event_id`,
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
  next_attempt_at = clock_timestamp() + $6::double precision * interval '1 millisecond'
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
  dead_at = clock_timestamp(), dead_reason = $6
WHERE ${scope} AND claim_generation < ${MAX_GENERATION} RETURNING event_id, claim_generation::text AS generation`,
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
			if (!validTenant(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxDrainLimit)
				throw new RangeError("Drain limit must be 1–1000");
			const epochs = await assertOrigin();
			let enqueued = 0;
			let caughtUp = true;
			try {
				await bind(subscriptionId, tenantId);
				for (const source of sources) {
					const result = await drainSource(
						source,
						subscriptionId,
						tenantId,
						limit,
						epochs.get(source.resourceType) as string,
					);
					enqueued += result.enqueued;
					if (result.scanned >= limit || result.discarded) caughtUp = false;
				}
			} catch (error) {
				throw privilegeError(error);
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
			if (!validTenant(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxPruneLimit)
				throw new RangeError("Prune limit must be 1–1000");
			if (
				!Number.isInteger(retainMs) ||
				retainMs < 0 ||
				retainMs > ACCESS_CHANGE_LIMITS.maxRetainMs
			)
				throw new RangeError("Retention must be 0–31536000000ms");
			const rows = await executor.query(
				`DELETE FROM ${queue} WHERE (environment_id, subscription_id, event_id) IN (
  SELECT environment_id, subscription_id, event_id FROM ${queue}
  WHERE environment_id = $1 AND subscription_id = $2 AND tenant_id = $3 AND delivered_at IS NOT NULL
    AND delivered_at <= clock_timestamp() - $4::double precision * interval '1 millisecond'
  ORDER BY delivered_at LIMIT $5
) RETURNING event_id`,
				[environmentId, subscriptionId, tenantId, retainMs, limit],
			);
			return rows.rows.length;
		},
		async inspectDeadLetters(input: {
			readonly subscriptionId: string;
			readonly tenantId: string;
			readonly limit: number;
		}): Promise<readonly AccessChangeDeadLetter[]> {
			const { subscriptionId, tenantId, limit } = input;
			if (!validSubscriptionId(subscriptionId)) throw new TypeError("Invalid subscription ID");
			if (!validTenant(tenantId)) throw new TypeError("Invalid tenant ID");
			if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_CHANGE_LIMITS.maxInspectLimit)
				throw new RangeError("Inspection limit must be 1–1000");
			const rows = (
				await executor.query<SqlRow>(
					`SELECT event_id, kind, resource_type, resource_id, attempts, dead_reason,
  to_char(dead_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS dead_at,
  claim_generation::text AS generation
FROM ${queue} WHERE environment_id = $1 AND subscription_id = $2 AND tenant_id = $4
  AND dead_at IS NOT NULL AND delivered_at IS NULL
ORDER BY dead_at, event_id LIMIT $3`,
					[environmentId, subscriptionId, limit, tenantId],
				)
			).rows;
			return Object.freeze(
				rows.map((row) => {
					const eventId = typeof row.event_id === "string" ? row.event_id : undefined;
					const kind = accessChangeAction(row.kind);
					const generation = text(row.generation);
					const reason = text(row.dead_reason);
					const deadAt = text(row.dead_at);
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
			const rows = await executor.query(
				`UPDATE ${queue} SET claim_generation = claim_generation + 1, lease_until = NULL, attempts = 0,
  dead_at = NULL, dead_reason = NULL, next_attempt_at = clock_timestamp()
WHERE environment_id = $1 AND subscription_id = $2 AND event_id = $3 AND claim_generation = $4::bigint
  AND tenant_id = $5 AND dead_at IS NOT NULL AND delivered_at IS NULL AND lease_until IS NULL
  AND claim_generation < ${MAX_GENERATION}
RETURNING event_id`,
				[environmentId, subscriptionId, token.eventId, token.generation, tenantId],
			);
			return rows.rows.length === 1;
		},
		async discardDeadLetter(value: AccessChangeDeadLetterToken): Promise<boolean> {
			const { subscriptionId, tenantId, token } = deadLetterToken(value);
			if (token.environmentId !== environmentId) return false;
			const rows = await executor.query(
				`DELETE FROM ${queue}
WHERE environment_id = $1 AND subscription_id = $2 AND event_id = $3 AND claim_generation = $4::bigint
  AND tenant_id = $5 AND dead_at IS NOT NULL AND delivered_at IS NULL AND lease_until IS NULL
RETURNING event_id`,
				[environmentId, subscriptionId, token.eventId, token.generation, tenantId],
			);
			return rows.rows.length === 1;
		},
		async adoptCluster(): Promise<{ readonly adopted: boolean }> {
			return withSerializableRetry(executor, async (tx) => {
				const current = await clusterId(tx);
				const recorded = await origins(tx, true);
				// A halt means a position was ahead of the counter, which a continuous counter never
				// produces: that is a logical restore, for rebaseline.
				const halted = await tx.query(
					`SELECT 1 FROM ${subscriptionTable} WHERE environment_id = $1 AND halted LIMIT 1`,
					[environmentId],
				);
				if (halted.rows.length > 0)
					throw new AccessChangeDeliveryError(
						"foreign-cluster",
						"A subscription is halted because a position was ahead of this cluster's counter; that is a logical restore: use rebaseline, not adoptCluster",
					);
				// Only a continuous counter keeps every stored position meaningful: none may be at or
				// beyond the next transaction ID. This cannot prove continuity; adopt only after
				// pg_upgrade or a physical copy.
				const xmax = text(
					(await tx.query<SqlRow>("SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS xmax"))
						.rows[0]?.xmax,
				);
				if (!xmax || !XID8.test(xmax)) throw rowError("a snapshot that does not decode");
				// A cursor of an earlier epoch restarts from the start of its table anyway, so only
				// cursors of each table's current epoch hold positions that must be below the counter.
				const ahead = sources.flatMap((source) => [
					{
						sql: `SELECT 1 FROM ${cursor} WHERE environment_id = $1 AND resource_type = $3 AND epoch = $4::bigint AND position_xid >= $2::xid8 LIMIT 1`,
						values: [
							environmentId,
							xmax,
							source.resourceType,
							recorded.get(source.auditName)?.epoch as string,
						],
					},
					{
						sql: `SELECT 1 FROM ${source.audit} WHERE delivery_xid >= $1::xid8 LIMIT 1`,
						values: [xmax],
					},
				]);
				for (const { sql, values } of ahead)
					if ((await tx.query(sql, values)).rows.length > 0)
						throw new AccessChangeDeliveryError(
							"foreign-cluster",
							"Stored positions are ahead of this cluster's transaction counter, so it is not continuous with the one that wrote them; use rebaseline",
						);
				const stale = sources.filter(
					(source) => recorded.get(source.auditName)?.cluster !== current,
				);
				if (stale.length === 0) return Object.freeze({ adopted: false });
				await tx.query(
					`UPDATE ${ORIGIN_TABLE} SET cluster_id = $1 WHERE audit_table = ANY($2::text[])`,
					[current, stale.map((source) => source.auditName)],
				);
				return Object.freeze({ adopted: true });
			});
		},
		async rebaseline(input: { readonly force?: boolean } = {}): Promise<RebaselineResult> {
			const force = input?.force;
			if (force !== undefined && typeof force !== "boolean")
				throw new TypeError("force must be a boolean");
			return withSerializableRetry(executor, async (tx) => {
				const current = await clusterId(tx);
				const names = sources.map((source) => source.auditName);
				let before: readonly SqlRow[];
				try {
					before = (
						await tx.query<SqlRow>(
							`SELECT audit_table, cluster_id FROM ${ORIGIN_TABLE} WHERE audit_table = ANY($1::text[]) FOR UPDATE`,
							[names],
						)
					).rows;
				} catch (error) {
					if (sqlStateOf(error) === "42501") throw originPrivilegeError(true);
					throw error;
				}
				const subscriptions = (
					await tx.query<SqlRow>(
						`SELECT subscription_id, tenant_id, halted FROM ${subscriptionTable} WHERE environment_id = $1 ORDER BY subscription_id FOR UPDATE`,
						[environmentId],
					)
				).rows;
				// A missing origin row is most often a migration role that could not read the cluster
				// identity, on a database that was never restored: the fix is the grant and a second
				// migration run, not clearing every position. Only an operator who knows it was a
				// restore forces it.
				if (before.length !== sources.length && force !== true)
					throw new AccessChangeDeliveryError(
						"missing-origin",
						"No delivery origin is recorded for some of this store's audit tables. Grant the migration role EXECUTE on pg_control_system() and INSERT on the origin table, then apply the createResourceSharingMigrations steps again; only after a restore from another cluster, call rebaseline({ force: true })",
					);
				const foreign =
					before.length !== sources.length || before.some((row) => row.cluster_id !== current);
				const halted = subscriptions.some((row) => row.halted === true);
				if (!foreign && !halted && force !== true)
					return Object.freeze({
						rebaselined: false,
						subscriptions: 0,
						entries: 0,
						positionsCleared: 0,
						rowsSkipped: 0,
					});
				// An origin row the restore did not carry is recorded above every epoch a cursor of
				// this prefix holds, and above a clock reading so it cannot meet another prefix's
				// cursors either. Each cursor is then trusted only in the newest epoch its prefix
				// holds for the type, and positions are cleared below before the epoch advances.
				const carried = new Set(before.map((row) => String(row.audit_table)));
				const trusted = new Map<string, string>();
				for (const source of sources) {
					if (carried.has(source.auditName)) continue;
					const newest = text(
						(
							await tx.query<SqlRow>(
								`SELECT COALESCE(MAX(epoch), 0)::text AS epoch FROM ${cursor} WHERE resource_type = $1 AND audit_table = $2`,
								[source.resourceType, source.auditName],
							)
						).rows[0]?.epoch,
					);
					trusted.set(source.auditName, newest ?? "0");
					await tx.query(
						`INSERT INTO ${ORIGIN_TABLE} (audit_table, cluster_id, epoch)
VALUES ($1, $2, GREATEST($3::bigint + 1, (extract(epoch FROM clock_timestamp()) * 1000)::bigint))
ON CONFLICT DO NOTHING`,
						[source.auditName, current, newest ?? "0"],
					);
				}
				const epochs = await origins(tx, true);
				// First queue each subscription's outstanding rows, in their original order. Every
				// stored position is committed, so no fence applies. Only subscriptions that exist now
				// and have drained this source are queued, and only where their tenant can match the
				// column; positions are cleared below for every tenant.
				let entries = 0;
				let rowsSkipped = 0;
				const queuedFor = new Set<string>();
				for (const subscription of subscriptions) {
					const subscriptionId = text(subscription.subscription_id);
					const tenantId = text(subscription.tenant_id);
					if (!subscriptionId || !tenantId)
						throw rowError("a subscription binding that does not decode");
					for (const source of sources) {
						if (source.uuidTenant && !CANONICAL_UUID.test(tenantId)) continue;
						const served = await tx.query(
							`SELECT 1 FROM ${cursor} WHERE environment_id = $1 AND subscription_id = $2 AND resource_type = $3 AND audit_table = $4`,
							[environmentId, subscriptionId, source.resourceType, source.auditName],
						);
						if (served.rows.length === 0) continue;
						const epoch = epochs.get(source.auditName)?.epoch as string;
						let { position, stored } = await readPosition(
							tx,
							subscriptionId,
							source,
							trusted.get(source.auditName) ?? epoch,
						);
						for (;;) {
							const rows = await readPage(tx, source, tenantId, position, 1000, false);
							if (rows.length === 0) break;
							const page = await entriesOf(source, tenantId, rows, position, {
								skipInvalid: true,
							});
							const added = await writePage(
								tx,
								subscriptionId,
								tenantId,
								source,
								epoch,
								stored,
								page.last,
								page.entries,
								{ whileHalted: true, precheck: true },
							);
							if (added === undefined) throw rowError("a cursor that moved during a rebaseline");
							if (added > 0) queuedFor.add(subscriptionId);
							entries += added;
							rowsSkipped += page.skipped;
							position = page.last;
							stored = { ...page.last, epoch };
						}
					}
				}
				// Then the old positions go and the epoch advances, so every cursor of an earlier
				// epoch, in any store, restarts from the start of the table, which now holds only
				// changes committed afterwards. next_ordinal is kept, so a new change still sorts after
				// every entry retained.
				const positionsCleared = await clearPositions(tx);
				await tx.query(
					`UPDATE ${ORIGIN_TABLE} SET cluster_id = $1, epoch = epoch + 1 WHERE audit_table = ANY($2::text[])`,
					[current, names],
				);
				await tx.query(`UPDATE ${subscriptionTable} SET halted = false WHERE environment_id = $1`, [
					environmentId,
				]);
				return Object.freeze({
					rebaselined: true,
					subscriptions: queuedFor.size,
					entries,
					positionsCleared,
					rowsSkipped,
				});
			});
		},
	});
}
