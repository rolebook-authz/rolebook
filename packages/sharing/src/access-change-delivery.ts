import { validOpaqueId } from "./commands.js";
/**
 * Shared contract for delivering committed access changes to other systems.
 *
 * A storage adapter drains its audit tables into a per-subscription delivery queue
 * (`AccessChangeDeliveryStore.drain`) and exposes that queue as an `OutboxDeliveryPort`, so the
 * existing run-once `createOutboxDeliveryWorker` carries delivery with its leases, generation
 * fencing, explicit retry and quarantine (dead-letter) settlement. This module holds no network
 * code: the HTTP sender lives in `@rolebook/server/webhooks` and the receiver's verification
 * helper in `@rolebook/http/webhooks`.
 */
import type {
	OutboxDeliveryClaim,
	OutboxDeliveryPort,
	OutboxDeliveryToken,
} from "./outbox-delivery-worker.js";
import type { SharingAuditEvent } from "./types.js";

/** The audit actions delivered as access changes; every other audit action is never enqueued. */
export const ACCESS_CHANGE_ACTIONS = Object.freeze([
	"member.granted",
	"member.role_changed",
	"member.revoked",
	"member.left",
	"ownership.transferred",
	"invitation.issued",
	"invitation.consumed",
] as const satisfies readonly SharingAuditEvent["action"][]);

export type AccessChangeAction = (typeof ACCESS_CHANGE_ACTIONS)[number];

const ACTIONS: ReadonlySet<string> = new Set(ACCESS_CHANGE_ACTIONS);

/** A typed reference to an actor or subject, exactly as the audit row recorded it. */
export interface AccessChangeRef {
	readonly type: string;
	readonly id: string;
}

/**
 * One committed access change, restricted to the fields of the Sharing HTTP API's audit event
 * (`WireAuditEvent`). The audit row's idempotency key, incarnation and lineage columns are never
 * copied, and invitation token material is never in the audit table.
 */
export interface AccessChangeEvent {
	/** The audit event ID. */
	readonly id: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly actor: AccessChangeRef;
	readonly action: AccessChangeAction;
	readonly subject?: AccessChangeRef;
	readonly invitationId?: string;
	readonly fromTenantId?: string;
	readonly toTenantId?: string;
	/** RFC 3339 UTC instant with millisecond precision. */
	readonly occurredAt: string;
}

/** A leased queue entry. `attempt` counts claims of this entry, this one included (1 on the first). */
export interface AccessChangeClaim extends OutboxDeliveryClaim {
	readonly kind: AccessChangeAction;
	readonly payload: AccessChangeEvent;
	readonly attempt: number;
}

/**
 * The worker port of one subscription's queue, bound to its tenant. Settlement refuses a token of
 * another environment or subscription, a stale generation, and an entry whose lease has expired.
 */
export interface AccessChangeDeliveryPort extends OutboxDeliveryPort {
	/**
	 * The delivery IDs of entries `claim` dead-lettered because they did not decode, since the last
	 * call; the list is then emptied. Optional for ports that never set entries aside.
	 */
	takeDeadLettered?(): readonly string[];
	claim(input: {
		readonly limit: number;
		readonly leaseMs: number;
	}): Promise<readonly AccessChangeClaim[]>;
}

/** A dead-lettered entry's exact current generation; `requeue` needs it. */
export interface AccessChangeDeadLetterToken extends OutboxDeliveryToken {
	readonly subscriptionId: string;
	readonly tenantId: string;
}

export interface AccessChangeDeadLetter {
	readonly eventId: string;
	/** Absent when the stored entry does not decode (it was dead-lettered for that reason). */
	readonly kind?: AccessChangeAction;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly attempts: number;
	readonly reason: string;
	/** ISO instant the entry was dead-lettered. */
	readonly deadAt: string;
	readonly token: AccessChangeDeadLetterToken;
}

export interface AccessChangeDrainResult {
	/** Entries added to the queue by this call. */
	readonly enqueued: number;
	/**
	 * True when every resource type's scan returned fewer rows than `limit` and no page was
	 * discarded because another drain moved the cursor first, or a concurrent rebaseline or halt
	 * intervened. On PostgreSQL a row
	 * of a transaction that is still running, or that started after the oldest running one, is not
	 * visible yet, so `caughtUp` does not mean nothing more will arrive.
	 */
	readonly caughtUp: boolean;
}

/**
 * Durable delivery state for access changes, kept apart from the audit tables: a tenant binding
 * per subscription, a cursor per subscription and resource type, and a queue of entries. A drain
 * never updates or deletes an audit row, so audit retention and the sealed `auditHistory()`
 * cursors are unaffected; an audit row removed before it was drained is never delivered.
 *
 * A subscription is bound to the tenant of its first drain, for every resource type at once.
 * `drain`, `outbox` and `pruneDelivered` with another tenant are refused or see nothing, so one
 * subscription never carries two tenants' changes.
 */
export interface AccessChangeDeliveryStore {
	readonly environmentId: string;
	/** The resource types this store drains, in drain order. */
	readonly resourceTypes: readonly string[];
	/**
	 * Copy committed access changes of exactly `tenantId` past the subscription's cursor into its
	 * queue and advance the cursor in the same transaction. Each resource type reads at most
	 * `limit` (1–1000) audit rows of the tenant, of any action; the cursor moves past all of them
	 * and only access changes are queued, so a pass does bounded work. Rerunning after a crash
	 * re-reads from the last committed cursor. Throws `AccessChangeDeliveryError` when the
	 * subscription is bound to another tenant.
	 */
	drain(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
		readonly limit: number;
	}): Promise<AccessChangeDrainResult>;
	/**
	 * The queue of one subscription as a worker port. `claim` returns at most one entry per
	 * resource: the oldest undelivered entry, and only when it is not leased, not waiting for its
	 * retry time, and not dead-lettered. A dead-lettered entry holds back later entries of its own
	 * resource until it is requeued; other resources are not affected.
	 */
	outbox(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
	}): AccessChangeDeliveryPort;
	/**
	 * Delete up to `limit` (1–1000) delivered entries of the subscription acknowledged at least
	 * `retainMs` (0–31536000000) ago, oldest first, and return how many were deleted. Undelivered
	 * and dead-lettered entries are never deleted. The cursor has already passed every queued
	 * entry, so a deleted entry is never queued again.
	 */
	pruneDelivered(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
		readonly retainMs: number;
		readonly limit: number;
	}): Promise<number>;
	/** Oldest dead-lettered entries of a subscription's tenant, 1–1000. */
	inspectDeadLetters(input: {
		readonly subscriptionId: string;
		readonly tenantId: string;
		readonly limit: number;
	}): Promise<readonly AccessChangeDeadLetter[]>;
	/**
	 * Put an exact dead-lettered entry back in the queue with its attempt count reset. Returns false
	 * for a stale, foreign or not dead-lettered token.
	 */
	requeue(token: AccessChangeDeadLetterToken): Promise<boolean>;
	/**
	 * Delete an exact dead-lettered entry, so it no longer holds back its resource; it is never
	 * sent. Returns false for a stale, foreign or not dead-lettered token.
	 */
	discardDeadLetter(token: AccessChangeDeadLetterToken): Promise<boolean>;
}

/**
 * Why a delivery store refused to continue, carried as `code` on the adapters'
 * `AccessChangeDeliveryError`:
 * - `invalid-row`: storage returned a row that does not decode.
 * - `tenant-bound`: the subscription is bound to another tenant.
 * - `tenant-spelling`: the stored tenant ID is a different spelling of the requested one (for
 *   example a UUID column given another case).
 * - `foreign-cluster`: PostgreSQL positions come from another cluster, as after a logical restore
 *   or a `pg_upgrade`; an operator adopts the cluster or rebaselines.
 * - `missing-origin`: PostgreSQL has no record of the cluster an audit table's positions belong
 *   to, as after restoring a dump that did not carry it; rebaseline if it was restored.
 * - `source-conflict`: under one delivery prefix, a resource type is already delivered from
 *   another audit table; give each table's store its own prefix.
 * - `missing-privilege`: the role that drains, or the executor running `adoptCluster` or
 *   `rebaseline`, lacks a privilege the store needs; the message names the grant.
 */
export type AccessChangeDeliveryErrorCode =
	| "invalid-row"
	| "tenant-bound"
	| "tenant-spelling"
	| "foreign-cluster"
	| "missing-origin"
	| "missing-privilege"
	| "source-conflict";

/** The reason a store records when it dead-letters a claimed entry that does not decode. */
export const INVALID_ENTRY_REASON = "dead-lettered: the stored entry does not decode";

/** Subscription IDs appear in table keys and logs: short, printable, no secrets. */
const SUBSCRIPTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validSubscriptionId(value: unknown): value is string {
	return typeof value === "string" && SUBSCRIPTION_ID.test(value);
}

/** An access change action, or `undefined` for every other audit action. */
export function accessChangeAction(value: unknown): AccessChangeAction | undefined {
	return typeof value === "string" && ACTIONS.has(value)
		? (value as AccessChangeAction)
		: undefined;
}

function ownRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	return value as Readonly<Record<string, unknown>>;
}

function ref(value: unknown): AccessChangeRef | undefined {
	const source = ownRecord(value);
	if (!source) return undefined;
	const type = source.type;
	const id = source.id;
	if (!validOpaqueId(type) || !validOpaqueId(id)) return undefined;
	return Object.freeze({ type, id });
}

function optionalId(value: unknown): string | undefined | null {
	if (value === undefined || value === null) return undefined;
	return validOpaqueId(value) ? value : null;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Copy exactly the allow-listed fields of an access change, validated, into a new frozen object;
 * `undefined` when a required field is missing or malformed. Unknown fields are dropped.
 */
export function captureAccessChangeEvent(value: unknown): AccessChangeEvent | undefined {
	const source = ownRecord(value);
	if (!source) return undefined;
	// Each field is read exactly once, so the value validated is the value copied.
	const id = source.id;
	const tenantId = source.tenantId;
	const resourceType = source.resourceType;
	const resourceId = source.resourceId;
	const rawSubject = source.subject;
	const action = accessChangeAction(source.action);
	const actor = ref(source.actor);
	const subject = rawSubject === undefined || rawSubject === null ? undefined : ref(rawSubject);
	const invitationId = optionalId(source.invitationId);
	const fromTenantId = optionalId(source.fromTenantId);
	const toTenantId = optionalId(source.toTenantId);
	const occurredAt = source.occurredAt;
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		id.length > 256 ||
		!validOpaqueId(tenantId) ||
		!validOpaqueId(resourceType) ||
		typeof resourceId !== "string" ||
		resourceId.length === 0 ||
		resourceId.length > 256 ||
		!action ||
		!actor ||
		(action === "member.left" && (subject?.type !== actor.type || subject.id !== actor.id)) ||
		(rawSubject !== undefined && rawSubject !== null && !subject) ||
		invitationId === null ||
		fromTenantId === null ||
		toTenantId === null ||
		typeof occurredAt !== "string" ||
		!ISO_INSTANT.test(occurredAt) ||
		!Number.isFinite(Date.parse(occurredAt))
	)
		return undefined;
	return Object.freeze({
		id,
		tenantId,
		resourceType,
		resourceId,
		actor,
		action,
		...(subject === undefined ? {} : { subject }),
		...(invitationId === undefined ? {} : { invitationId }),
		...(fromTenantId === undefined ? {} : { fromTenantId }),
		...(toTenantId === undefined ? {} : { toTenantId }),
		occurredAt,
	});
}

/**
 * The delivery ID of an access change: stable for the same audit event across retries, requeues
 * and drains, distinct across resource types, tenants and resources (audit event IDs are unique
 * only per resource). `evt_` and 32 lowercase hex characters of SHA-256.
 */
export async function accessChangeDeliveryId(input: {
	readonly resourceType: string;
	readonly tenantId: string;
	readonly resourceId: string;
	readonly auditEventId: string;
}): Promise<string> {
	const material = new TextEncoder().encode(
		JSON.stringify([
			"rolebook/access-change/v1",
			input.resourceType,
			input.tenantId,
			input.resourceId,
			input.auditEventId,
		]),
	);
	const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", material));
	let hex = "";
	for (const byte of digest.subarray(0, 16)) hex += byte.toString(16).padStart(2, "0");
	return `evt_${hex}`;
}

/** Bounds shared by the adapters' delivery stores. */
export const ACCESS_CHANGE_LIMITS = Object.freeze({
	maxDrainLimit: 1000,
	maxClaimLimit: 1000,
	maxLeaseMs: 300_000,
	maxDelayMs: 300_000,
	maxReasonLength: 1024,
	maxInspectLimit: 1000,
	maxPruneLimit: 1000,
	maxRetainMs: 31_536_000_000,
});

export function validDeadLetterReason(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= ACCESS_CHANGE_LIMITS.maxReasonLength &&
		!value.includes("\0")
	);
}
