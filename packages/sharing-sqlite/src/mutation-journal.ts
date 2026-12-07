import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import {
	type AuthorizationDecisionMetadata,
	captureAuthorizationDecisionMetadata,
} from "@rolebook/sharing";
import {
	captureProtectedBinding,
	isProtectedReceiptOperation,
	type DelegatedReceiptBinding,
	type ProtectedSlot,
} from "@rolebook/sharing/internal/delegation";
import {
	assertHierarchyBatchReceiptResult,
	captureHierarchyBatchDecisionMetadata,
	captureHierarchyDecisionMetadata,
	type HierarchyAuthorizationDecisionMetadata,
	type HierarchyBatchAuthorizationDecisionMetadata,
} from "@rolebook/sharing/internal/transaction-runtime";
import { SQLITE_CLOCK_MS, exactMilliseconds } from "./authorization-clock.js";
import { quoteIdentifier } from "./schema.js";
import { type ParameterizedSqliteExecutor, withImmediateRetry } from "./sql.js";

/** Private protected-write receipt/outbox substrate; ordinary Sharing keeps its existing journal. */
export interface ReceiptIntent {
	readonly environmentId: string;
	readonly scopeId: string;
	readonly actorType: string;
	readonly actorId: string;
	readonly idempotencyKey: string;
	readonly operation: string;
	/** Computed by trusted application code over the complete canonical intent. */
	readonly payloadDigest: string;
}

export interface MutationReceipt {
	readonly receiptId: string;
	readonly result: unknown;
	/**
	 * The stored decision metadata, decoded by its OWN metadata version: 1 for flat protected writes
	 * (and every pre-enrollment receipt), 2 for one enrolled target (including a one-update batch
	 * and a legacy multi-target row), 3 for an enrolled batch of 2–32 targets. Version 3 is
	 * evidence, not a capability and not a journal-table schema. Never upgraded or re-evaluated.
	 */
	readonly metadata:
		| AuthorizationDecisionMetadata
		| HierarchyAuthorizationDecisionMetadata
		| HierarchyBatchAuthorizationDecisionMetadata;
	/** Seal time recorded inside the transaction, not an exact COMMIT timestamp. */
	readonly sealedAt: string;
}

export interface JournalEvent {
	readonly eventId: string;
	readonly kind: string;
	readonly payload: unknown;
}

export interface OutboxClaim extends JournalEvent {
	readonly deliveryToken: {
		readonly environmentId: string;
		readonly eventId: string;
		readonly generation: string;
	};
}

export interface OutboxDeadLetter {
	readonly eventId: string;
	/** Null when the stored event kind cannot be decoded. */
	readonly kind: string | null;
	readonly reason: string;
	readonly quarantinedAt: string;
	readonly quarantineToken: OutboxClaim["deliveryToken"];
}
/** Caller-supplied attribution, not an authentication credential. */
export interface OutboxOperator {
	readonly type: string;
	readonly id: string;
}
export interface OutboxOperatorAction {
	readonly environmentId: string;
	readonly eventId: string;
	readonly actionId: string;
	/** Resulting fencing generation, not the consumed token generation. */
	readonly generation: string;
	readonly action: "quarantine" | "requeue";
	readonly operator: OutboxOperator | null;
	readonly reason: string | null;
	/** Transition time inside the transaction, not an exact COMMIT time. */
	readonly recordedAt: string;
}
export function captureOutboxOperator(value?: OutboxOperator | null): OutboxOperator | null {
	if (value === undefined || value === null) return null;
	const { type, id } = value;
	if (!validText(type) || !type.trim() || !validText(id) || !id.trim())
		throw new TypeError("Invalid outbox operator identity");
	return Object.freeze({ type, id });
}

function captureToken(token: OutboxClaim["deliveryToken"]) {
	const { environmentId, eventId, generation } = token;
	if (!validText(environmentId) || !validText(eventId) || !validGeneration(generation))
		throw new TypeError("Invalid delivery token");
	return { environmentId, eventId, generation };
}

export class IdempotencyConflictError extends Error {
	readonly code = "IDEMPOTENCY_CONFLICT" as const;
	constructor() {
		super("The idempotency key is already bound to a different intent");
		this.name = "IdempotencyConflictError";
	}
}

export class MutationJournalRowError extends Error {
	readonly code = "MUTATION_JOURNAL_CORRUPT" as const;
	constructor(cause: unknown) {
		super("Invalid durable mutation journal record", { cause });
		this.name = "MutationJournalRowError";
	}
}

function validText(value: unknown): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0")
	);
}

function validGeneration(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[1-9][0-9]{0,18}$/.test(value) &&
		BigInt(value) <= 9223372036854775807n
	);
}

function captureJson(value: unknown): unknown {
	const copy: unknown = JSON.parse(canonicalValueJson(value));
	const freeze = (item: unknown): void => {
		if (item !== null && typeof item === "object") {
			for (const child of Object.values(item)) freeze(child);
			Object.freeze(item);
		}
	};
	freeze(copy);
	return copy;
}

export function protectedIntentDigest(payload: unknown): string {
	return createHash("sha256").update(canonicalValueJson(payload)).digest("hex");
}

function names(prefix: string, qualified = true) {
	quoteIdentifier(prefix);
	const receipt = `${prefix}_receipt_v1`;
	const outbox = `${prefix}_outbox_v1`;
	const quarantine = `${prefix}_dead_v1`;
	const history = `${prefix}_actions_v1`;
	quoteIdentifier(receipt);
	quoteIdentifier(outbox);
	quoteIdentifier(quarantine);
	quoteIdentifier(history);
	return {
		receipt: quoteIdentifier(qualified ? ["main", receipt] : receipt),
		outbox: quoteIdentifier(qualified ? ["main", outbox] : outbox),
		quarantine: quoteIdentifier(qualified ? ["main", quarantine] : quarantine),
		history: quoteIdentifier(qualified ? ["main", history] : history),
	};
}

/**
 * Explicit v1 schema for the shared environment journal. No application-resource FK/cascade:
 * a resource move, delete or recreation must not erase its committed outcome.
 * Run once through the application's migration owner; incompatible tables fail.
 */
export function mutationJournalSchema(prefix: string): string {
	const { receipt, outbox, quarantine, history } = names(prefix, false);
	return `CREATE TABLE ${receipt} (
  environment_id text NOT NULL, scope_id text NOT NULL,
  actor_type text NOT NULL, actor_id text NOT NULL, idempotency_key text NOT NULL,
  operation text NOT NULL, payload_digest text NOT NULL,
  receipt_id text NOT NULL, result TEXT NOT NULL, metadata TEXT NOT NULL,
  sealed_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, scope_id, actor_type, actor_id, idempotency_key),
  UNIQUE (environment_id, receipt_id)
);
CREATE TABLE ${outbox} (
  environment_id text NOT NULL, event_id text NOT NULL, receipt_id text NOT NULL,
  kind text NOT NULL, payload TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (${SQLITE_CLOCK_MS}),
  claim_generation INTEGER NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  lease_until INTEGER, delivered_at INTEGER,
  PRIMARY KEY (environment_id, event_id),
  FOREIGN KEY (environment_id, receipt_id) REFERENCES ${receipt} (environment_id, receipt_id)
);
CREATE INDEX ${quoteIdentifier(`${prefix}_pending_idx`)} ON ${outbox} (environment_id, created_at, event_id) WHERE delivered_at IS NULL;
CREATE TABLE ${quarantine} (
  environment_id text NOT NULL, event_id text NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  reason text NOT NULL, quarantined_at INTEGER NOT NULL, requeued_at INTEGER,
  PRIMARY KEY (environment_id, event_id),
  FOREIGN KEY (environment_id, event_id) REFERENCES ${outbox} (environment_id, event_id)
);
CREATE TABLE ${history} (
  environment_id TEXT NOT NULL, event_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  action_id TEXT NOT NULL, action TEXT NOT NULL,
  operator TEXT NOT NULL, reason TEXT, recorded_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, event_id, generation),
  FOREIGN KEY (environment_id, event_id) REFERENCES ${outbox} (environment_id, event_id)
);`;
}

function lookupKey(intent: Omit<ReceiptIntent, "operation" | "payloadDigest">) {
	const fields = [
		intent.environmentId,
		intent.scopeId,
		intent.actorType,
		intent.actorId,
		intent.idempotencyKey,
	] as const;
	for (const value of fields) {
		if (!validText(value)) {
			throw new TypeError("Journal identifiers must be non-empty bounded strings");
		}
	}
	return fields;
}

function key(intent: ReceiptIntent) {
	const fields = lookupKey(intent);
	if (!validText(intent.operation)) throw new TypeError("Invalid journal operation");
	if (!/^[a-f0-9]{64}$/.test(intent.payloadDigest))
		throw new TypeError("Expected a SHA-256 intent digest");
	return fields;
}

/**
 * Stored metadata dispatch (PostgreSQL twin): version 1, 2, or 3. Any other version is closed.
 */
function captureReceiptMetadata(value: unknown): MutationReceipt["metadata"] {
	const version =
		value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as { readonly schemaVersion?: unknown }).schemaVersion
			: undefined;
	if (version === 1) return captureAuthorizationDecisionMetadata(value);
	if (version === 2) return captureHierarchyDecisionMetadata(value);
	if (version === 3) return captureHierarchyBatchDecisionMetadata(value);
	throw new TypeError("Unsupported receipt metadata schema");
}

function decodeReceipt(row: Readonly<Record<string, unknown>>, scopeId: string): MutationReceipt {
	try {
		if (!validText(row.receipt_id) || !Number.isSafeInteger(row.sealed_at))
			throw new TypeError("Invalid receipt identity or time");
		const result = captureJson(JSON.parse(String(row.result)));
		const metadata = captureReceiptMetadata(JSON.parse(String(row.metadata)));
		if (metadata.schemaVersion === 3) assertHierarchyBatchReceiptResult(result, metadata);
		if (metadata.scopeId !== scopeId) throw new TypeError("Receipt scope mismatch");
		const sealedAt = new Date(exactMilliseconds(row.sealed_at)).toISOString();
		if (Date.parse(sealedAt) < Date.parse(metadata.evaluatedAt)) {
			throw new TypeError("Receipt seal precedes authorization evaluation");
		}
		return Object.freeze({
			receiptId: row.receipt_id,
			result,
			metadata,
			sealedAt,
		});
	} catch (cause) {
		throw new MutationJournalRowError(cause);
	}
}

type RawEventId = string | Uint8Array;

function readRawEventId(value: unknown): RawEventId | undefined {
	if (typeof value === "string") return value;
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value))
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function formatRawEventId(eventId: RawEventId): string {
	return typeof eventId === "string" ? eventId : `blob:${bytesToHex(eventId)}`;
}

function sameRawEventId(left: unknown, right: RawEventId): boolean {
	const normalized = readRawEventId(left);
	if (typeof right === "string") return normalized === right;
	return (
		normalized instanceof Uint8Array &&
		normalized.byteLength === right.byteLength &&
		normalized.every((byte, index) => byte === right[index])
	);
}

function decodeScopedReceipt(
	row: Readonly<Record<string, unknown>>,
	values: ReturnType<typeof lookupKey>,
) {
	try {
		const envelope = JSON.parse(String(row.metadata)) as Record<string, unknown>;
		if (!Object.hasOwn(envelope, "binding")) return { receipt: decodeReceipt(row, values[1]) };
		if (Object.keys(envelope).length !== 2)
			throw new TypeError("Invalid protected receipt envelope");
		const binding = captureProtectedBinding(
			envelope.binding as DelegatedReceiptBinding,
			{
				tenantId: values[1],
				actor: { type: values[2], id: values[3] },
				idempotencyKey: values[4],
			},
			row.operation,
		);
		if (row.payload_digest !== binding.intentDigest.slice(7))
			throw new TypeError("Invalid protected digest");
		const receipt = decodeReceipt(
			{ ...row, metadata: JSON.stringify(envelope.decision) },
			values[1],
		);
		return { receipt, binding };
	} catch (cause) {
		if (cause instanceof MutationJournalRowError) throw cause;
		throw new MutationJournalRowError(cause);
	}
}

/** Trusted server use only. These low-level operations do not authorize access. */
export function createMutationJournal(prefix: string) {
	const { receipt, outbox, quarantine, history } = names(prefix);
	async function appendAction(
		tx: ParameterizedSqliteExecutor,
		environmentId: string,
		eventId: RawEventId,
		generation: string,
		action: "quarantine" | "requeue",
		operator: OutboxOperator | null,
		reason: string | null,
	) {
		const digestEventId = typeof eventId === "string" ? eventId : { blobHex: bytesToHex(eventId) };
		const actionId = protectedIntentDigest({
			environmentId,
			eventId: digestEventId,
			generation,
			action,
		});
		const timestamp = action === "quarantine" ? "quarantined_at" : "requeued_at";
		const result = await tx.query(
			`INSERT INTO ${history} (environment_id,event_id,generation,action_id,action,operator,reason,recorded_at)
 SELECT ?,?,?,?,?,?,?,${timestamp} FROM ${quarantine} WHERE environment_id=? AND event_id=? RETURNING action_id`,
			[
				environmentId,
				eventId,
				generation,
				actionId,
				action,
				JSON.stringify(operator),
				reason,
				environmentId,
				eventId,
			],
		);
		if (result.rowCount !== 1 || result.rows[0]?.action_id !== actionId)
			throw new MutationJournalRowError(new TypeError("Operator action was not recorded"));
	}

	async function recordQuarantine(
		tx: ParameterizedSqliteExecutor,
		environmentId: string,
		eventId: RawEventId,
		generation: string,
		reason: string,
		attribution: OutboxOperator | null,
	) {
		const saved = await tx.query(
			`INSERT INTO ${quarantine} (environment_id,event_id,generation,reason,quarantined_at,requeued_at)
VALUES (?,?,?,?,(${SQLITE_CLOCK_MS}),NULL)
ON CONFLICT (environment_id,event_id) DO UPDATE SET generation=excluded.generation,reason=excluded.reason,quarantined_at=excluded.quarantined_at,requeued_at=NULL RETURNING event_id`,
			[environmentId, eventId, generation, reason],
		);
		if (saved.rowCount !== 1 || !sameRawEventId(saved.rows[0]?.event_id, eventId))
			throw new MutationJournalRowError(new TypeError("Quarantine was not recorded"));
		await appendAction(tx, environmentId, eventId, generation, "quarantine", attribution, reason);
	}

	/** Quarantine an exact live claim and retain all original event/receipt data. */
	async function quarantineClaim(
		executor: ParameterizedSqliteExecutor,
		value: OutboxClaim["deliveryToken"],
		reason: string,
		operator?: OutboxOperator | null,
	): Promise<OutboxClaim["deliveryToken"] | undefined> {
		const { environmentId, eventId, generation } = captureToken(value);
		const attribution = captureOutboxOperator(operator);
		if (!validText(reason) || !reason.trim())
			throw new TypeError(
				"Quarantine reason must be a non-empty string of at most 1024 characters",
			);
		return withImmediateRetry(executor, async (tx) => {
			await assertNoJournalTriggers(tx, prefix);
			const row = (
				await tx.query(
					`UPDATE ${outbox} SET claim_generation = claim_generation + 1, lease_until = NULL
WHERE environment_id = ? AND event_id = ? AND claim_generation = ?
AND claim_generation < 9223372036854775805 AND delivered_at IS NULL AND lease_until > (${SQLITE_CLOCK_MS})
AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) RETURNING CAST(claim_generation AS TEXT) AS generation`,
					[environmentId, eventId, generation],
				)
			).rows[0];
			if (!row) return undefined;
			if (!validGeneration(row.generation))
				throw new MutationJournalRowError(new TypeError("Invalid quarantine generation"));
			await recordQuarantine(tx, environmentId, eventId, row.generation, reason, attribution);
			return Object.freeze({ environmentId, eventId, generation: row.generation });
		});
	}

	return Object.freeze({
		async lookup(
			executor: ParameterizedSqliteExecutor,
			intent: ReceiptIntent,
		): Promise<MutationReceipt | undefined> {
			// Capture all caller values before awaiting storage.
			const values = key(intent);
			const operation = intent.operation;
			const digest = intent.payloadDigest;
			const row = (
				await executor.query(
					`SELECT operation, payload_digest, receipt_id, result, metadata, sealed_at FROM ${receipt}
WHERE environment_id = ? AND scope_id = ? AND actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
					values,
				)
			).rows[0];
			if (!row) return undefined;
			if (row.operation !== operation || row.payload_digest !== digest)
				throw new IdempotencyConflictError();
			return decodeReceipt(row, values[1]);
		},

		/**
		 * Read an actor-scoped committed outcome; does not verify a proposed retry payload.
		 * Not a route: protected callers run the current flat/enrolled gate in the same snapshot
		 * before this read. Stored metadata is decoded by its own schema version and returned verbatim.
		 * `undefined` is a successful-gate miss, not proof that an uncertain COMMIT aborted.
		 */
		async lookupOutcome(
			executor: ParameterizedSqliteExecutor,
			scope: Omit<ReceiptIntent, "operation" | "payloadDigest">,
		): Promise<MutationReceipt | undefined> {
			const values = lookupKey(scope);
			const row = (
				await executor.query(
					`SELECT receipt_id, result, metadata, sealed_at, operation, payload_digest FROM ${receipt}
WHERE environment_id = ? AND scope_id = ? AND actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
					values,
				)
			).rows[0];
			return row ? decodeScopedReceipt(row, values).receipt : undefined;
		},

		async readProtectedSlot(
			executor: ParameterizedSqliteExecutor,
			scope: Omit<ReceiptIntent, "operation" | "payloadDigest">,
		): Promise<ProtectedSlot | undefined> {
			const values = lookupKey(scope);
			const row = (
				await executor.query(
					`SELECT operation, payload_digest, receipt_id, result, metadata, sealed_at FROM ${receipt}
WHERE environment_id = ? AND scope_id = ? AND actor_type = ? AND actor_id = ? AND idempotency_key = ?`,
					values,
				)
			).rows[0];
			if (!row) return undefined;
			try {
				if (
					!isProtectedReceiptOperation(row.operation) ||
					typeof row.payload_digest !== "string" ||
					!/^[a-f0-9]{64}$/.test(row.payload_digest)
				)
					throw new TypeError("Invalid protected intent");
				const { receipt, binding } = decodeScopedReceipt(row, values);
				if (!binding) return { kind: "direct" };
				return {
					kind: "delegated",
					delegatedLookupKey: binding.delegatedLookupKey,
					intentDigest: binding.intentDigest,
					receipt,
				};
			} catch {
				return { kind: "unverifiable" };
			}
		},

		/**
		 * Append AFTER a successful seal on the business transaction. A duplicate
		 * key raises a SQL constraint error and aborts that transaction, including
		 * any duplicate business work. Reconcile on a fresh transaction; never
		 * swallow the collision and commit the callback's work.
		 */
		async record(
			transaction: ParameterizedSqliteExecutor,
			intent: ReceiptIntent,
			entry: {
				readonly receiptId: string;
				readonly result: unknown;
				/** Flat writes v1, one enrolled target v2, an enrolled batch of 2–32 targets v3 when the admission floor is 3. */
				readonly metadata: MutationReceipt["metadata"];
				readonly sealedAt: string;
				readonly events: readonly JournalEvent[];
				readonly binding?: DelegatedReceiptBinding;
			},
		): Promise<void> {
			await assertNoJournalTriggers(transaction, prefix);
			const metadata = captureReceiptMetadata(entry.metadata);
			const binding =
				entry.binding === undefined
					? undefined
					: captureProtectedBinding(
							entry.binding,
							{
								tenantId: intent.scopeId,
								actor: { type: intent.actorType, id: intent.actorId },
								idempotencyKey: intent.idempotencyKey,
							},
							intent.operation,
						);
			if (binding && binding.intentDigest.slice(7) !== intent.payloadDigest)
				throw new TypeError("Invalid protected digest");
			if (metadata.schemaVersion === 3) assertHierarchyBatchReceiptResult(entry.result, metadata);
			if (
				typeof entry.sealedAt !== "string" ||
				!Number.isFinite(Date.parse(entry.sealedAt)) ||
				new Date(entry.sealedAt).toISOString() !== entry.sealedAt
			)
				throw new TypeError("Invalid verified seal timestamp");
			if (Date.parse(entry.sealedAt) < Date.parse(metadata.evaluatedAt))
				throw new TypeError("Seal precedes authorization evaluation");
			if (metadata.scopeId !== intent.scopeId || !validText(entry.receiptId))
				throw new TypeError("Invalid receipt identity/scope");
			if (!Array.isArray(entry.events) || entry.events.length > 1000)
				throw new RangeError("At most 1000 journal events per operation");
			const values = [
				...key(intent),
				intent.operation,
				intent.payloadDigest,
				entry.receiptId,
				canonicalValueJson(entry.result),
				canonicalValueJson(binding ? { binding, decision: metadata } : metadata),
				Date.parse(entry.sealedAt),
			];
			const events = entry.events.map((event) => {
				if (!validText(event.eventId) || !validText(event.kind))
					throw new TypeError("Invalid journal event identity/kind");
				return [
					intent.environmentId,
					event.eventId,
					entry.receiptId,
					event.kind,
					canonicalValueJson(event.payload),
				];
			});
			await transaction.query(
				`INSERT INTO ${receipt}
(environment_id, scope_id, actor_type, actor_id, idempotency_key, operation, payload_digest, receipt_id, result, metadata, sealed_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				values,
			);
			for (const event of events) {
				await transaction.query(
					`INSERT INTO ${outbox} (environment_id, event_id, receipt_id, kind, payload) VALUES (?, ?, ?, ?, ?)`,
					event,
				);
			}
		},

		/**
		 * Claim and quarantine malformed rows under the same SQLite writer lock.
		 * Claims exact pending IDs; no sequence/timestamp high-watermark. Do not hold
		 * an authorization transaction open while dispatching external effects.
		 */
		async claim(
			executor: ParameterizedSqliteExecutor,
			environmentId: string,
			limit: number,
			leaseMs: number,
		): Promise<readonly OutboxClaim[]> {
			if (!validText(environmentId)) throw new TypeError("Invalid outbox environment");
			if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
				throw new RangeError("Claim limit must be 1–1000");
			if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000)
				throw new RangeError("Lease must be 1–300000ms");
			return withImmediateRetry(executor, async (transaction) => {
				await assertNoJournalTriggers(transaction, prefix);
				const rows = await transaction.query(
					`UPDATE ${outbox} SET claim_generation = claim_generation + 1, lease_until = (${SQLITE_CLOCK_MS}) + ?
WHERE environment_id = ? AND event_id IN (SELECT event_id FROM ${outbox}
WHERE environment_id = ? AND delivered_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) AND (lease_until IS NULL OR lease_until <= (${SQLITE_CLOCK_MS}))
AND claim_generation < 9223372036854775807 ORDER BY created_at, event_id LIMIT ?)
RETURNING event_id, kind, payload, CAST(claim_generation AS TEXT) AS generation`,
					[leaseMs, environmentId, environmentId, limit],
				);
				const claims: OutboxClaim[] = [];
				for (const row of rows.rows) {
					const rawEventId = readRawEventId(row.event_id);
					if (rawEventId === undefined || !validGeneration(row.generation))
						throw new MutationJournalRowError(
							new TypeError("Invalid outbox claim identity or generation"),
						);
					try {
						if (typeof rawEventId !== "string" || !validText(rawEventId) || !validText(row.kind))
							throw new TypeError("Invalid outbox identity or kind");
						const deliveryToken = Object.freeze({
							environmentId,
							eventId: rawEventId,
							generation: row.generation,
						});
						claims.push(
							Object.freeze({
								eventId: rawEventId,
								kind: row.kind,
								payload: captureJson(JSON.parse(String(row.payload))),
								deliveryToken,
							}),
						);
					} catch {
						// The claim transaction owns the row. Its generation has never left this process.
						try {
							await recordQuarantine(
								transaction,
								environmentId,
								rawEventId,
								row.generation,
								"Invalid protected-write outbox entry",
								null,
							);
						} catch (cause) {
							throw new MutationJournalRowError(cause);
						}
					}
				}
				return Object.freeze(claims);
			});
		},

		/** Bounded oldest-pending snapshot, including leased/repeatedly claimed events. */
		async inspectPending(
			executor: ParameterizedSqliteExecutor,
			environmentId: string,
			limit: number,
		) {
			if (!validText(environmentId)) throw new TypeError("Invalid outbox environment");
			if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
				throw new RangeError("Inspection limit must be 1–1000");
			const rows = await executor.query(
				`SELECT event_id, kind, CAST(claim_generation AS TEXT) AS generation,
CASE WHEN lease_until > (${SQLITE_CLOCK_MS}) THEN 'leased' ELSE 'ready' END AS state
FROM ${outbox} WHERE environment_id = ? AND delivered_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) ORDER BY created_at, event_id LIMIT ?`,
				[environmentId, limit],
			);
			return Object.freeze(
				rows.rows.map((row) => {
					if (
						!validText(row.event_id) ||
						!validText(row.kind) ||
						(row.generation !== "0" && !validGeneration(row.generation)) ||
						(row.state !== "leased" && row.state !== "ready")
					)
						throw new MutationJournalRowError(new TypeError("Invalid outbox inspection row"));
					return Object.freeze({
						eventId: row.event_id,
						kind: row.kind,
						generation: row.generation,
						state: row.state,
					});
				}),
			);
		},
		/** Release only a live current lease; fence its token immediately, optionally defer reclaim. */
		async retry(
			executor: ParameterizedSqliteExecutor,
			token: OutboxClaim["deliveryToken"],
			delayMs: number,
		): Promise<boolean> {
			const { environmentId, eventId, generation } = token;
			if (!validText(environmentId) || !validText(eventId) || !validGeneration(generation))
				throw new TypeError("Invalid delivery token");
			if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 300_000)
				throw new RangeError("Retry delay must be 0–300000ms");
			return withImmediateRetry(executor, async (transaction) => {
				await assertNoJournalTriggers(transaction, prefix);
				const result = await transaction.query(
					`UPDATE ${outbox} SET claim_generation = claim_generation + 1, lease_until = (${SQLITE_CLOCK_MS}) + ?
WHERE environment_id = ? AND event_id = ? AND claim_generation = ? AND claim_generation < 9223372036854775807
AND delivered_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) AND lease_until > (${SQLITE_CLOCK_MS}) RETURNING event_id`,
					[delayMs, environmentId, eventId, generation],
				);
				return result.rowCount === 1;
			});
		},

		/** Exact-event operator lease without payload decoding; never bypasses current ownership. */
		async claimForInspection(
			executor: ParameterizedSqliteExecutor,
			environmentId: string,
			eventId: string,
			leaseMs: number,
		): Promise<OutboxClaim["deliveryToken"] | undefined> {
			if (!validText(environmentId) || !validText(eventId))
				throw new TypeError("Invalid outbox identity");
			if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000)
				throw new RangeError("Lease must be 1–300000ms");
			return withImmediateRetry(executor, async (tx) => {
				await assertNoJournalTriggers(tx, prefix);
				const row = (
					await tx.query(
						`UPDATE ${outbox} SET claim_generation = claim_generation + 1, lease_until = (${SQLITE_CLOCK_MS}) + ?
WHERE environment_id = ? AND event_id = ? AND delivered_at IS NULL
AND (lease_until IS NULL OR lease_until <= (${SQLITE_CLOCK_MS})) AND claim_generation < 9223372036854775807
AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) RETURNING CAST(claim_generation AS TEXT) AS generation`,
						[leaseMs, environmentId, eventId],
					)
				).rows[0];
				if (!row) return undefined;
				if (!validGeneration(row.generation))
					throw new MutationJournalRowError(new TypeError("Invalid claim generation"));
				return Object.freeze({ environmentId, eventId, generation: row.generation });
			});
		},
		quarantine: quarantineClaim,
		/** A stale operator cannot requeue a later quarantine. */
		async requeue(
			executor: ParameterizedSqliteExecutor,
			value: OutboxClaim["deliveryToken"],
			operator?: OutboxOperator | null,
		): Promise<boolean> {
			const { environmentId, eventId, generation } = captureToken(value);
			const attribution = captureOutboxOperator(operator);
			return withImmediateRetry(executor, async (tx) => {
				await assertNoJournalTriggers(tx, prefix);
				const row = (
					await tx.query(
						`UPDATE ${outbox} SET claim_generation=claim_generation+1,lease_until=NULL
WHERE environment_id=? AND event_id=? AND claim_generation=?
AND claim_generation < 9223372036854775807 AND delivered_at IS NULL
AND EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id=${outbox}.environment_id AND quarantine.event_id=${outbox}.event_id AND quarantine.generation=${outbox}.claim_generation AND quarantine.requeued_at IS NULL)
RETURNING event_id`,
						[environmentId, eventId, generation],
					)
				).rows[0];
				if (!row) return false;
				const result = await tx.query(
					`UPDATE ${quarantine} SET requeued_at=(${SQLITE_CLOCK_MS}) WHERE environment_id=? AND event_id=? AND generation=? AND requeued_at IS NULL RETURNING event_id`,
					[environmentId, eventId, generation],
				);
				if (result.rowCount !== 1)
					throw new MutationJournalRowError(new TypeError("Quarantine changed during requeue"));
				await appendAction(
					tx,
					environmentId,
					eventId,
					(BigInt(generation) + 1n).toString(),
					"requeue",
					attribution,
					null,
				);
				return true;
			});
		},

		async inspectOperatorActions(
			executor: ParameterizedSqliteExecutor,
			environmentId: string,
			eventId: string,
			limit: number,
			afterGeneration = "0",
		): Promise<readonly OutboxOperatorAction[]> {
			if (
				!validText(environmentId) ||
				!validText(eventId) ||
				!Number.isInteger(limit) ||
				limit < 1 ||
				limit > 1000 ||
				(afterGeneration !== "0" && !validGeneration(afterGeneration))
			)
				throw new TypeError("Invalid operator action inspection");
			const result = await executor.query(
				`SELECT environment_id,event_id,CAST(generation AS TEXT) AS generation,action_id,action,operator,reason,recorded_at FROM ${history} AS history_entry WHERE environment_id=? AND event_id=? AND history_entry.generation > CAST(? AS INTEGER) ORDER BY history_entry.generation LIMIT ?`,
				[environmentId, eventId, afterGeneration, limit],
			);
			return Object.freeze(
				result.rows.map((row) => {
					try {
						if (
							row.environment_id !== environmentId ||
							row.event_id !== eventId ||
							!validGeneration(row.generation) ||
							(row.action !== "quarantine" && row.action !== "requeue") ||
							row.action_id !==
								protectedIntentDigest({
									environmentId,
									eventId,
									generation: row.generation,
									action: row.action,
								})
						)
							throw new TypeError("Invalid operator action");
						const raw: unknown = JSON.parse(String(row.operator));
						if (
							raw !== null &&
							(typeof raw !== "object" ||
								Array.isArray(raw) ||
								Object.keys(raw).sort().join(",") !== "id,type")
						)
							throw new TypeError("Invalid operator attribution");
						const operator = captureOutboxOperator(raw as OutboxOperator | null);
						if (
							row.action === "quarantine"
								? !validText(row.reason) || !row.reason.trim()
								: row.reason !== null
						)
							throw new TypeError("Invalid operator reason");
						const recordedAt = new Date(exactMilliseconds(row.recorded_at)).toISOString();
						return Object.freeze({
							environmentId,
							eventId,
							generation: row.generation,
							actionId: row.action_id,
							action: row.action,
							operator,
							reason: row.reason as string | null,
							recordedAt,
						});
					} catch (cause) {
						throw new MutationJournalRowError(cause);
					}
				}),
			);
		},
		async inspectDeadLetters(
			executor: ParameterizedSqliteExecutor,
			environmentId: string,
			limit: number,
		): Promise<readonly OutboxDeadLetter[]> {
			if (!validText(environmentId)) throw new TypeError("Invalid outbox environment");
			if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
				throw new RangeError("Inspection limit must be 1–1000");
			const rows = await executor.query(
				`SELECT event.event_id,event.kind,quarantine.reason,quarantine.quarantined_at,
CAST(quarantine.generation AS TEXT) AS generation,
CAST(event.claim_generation AS TEXT) AS current_generation, event.delivered_at
FROM ${quarantine} AS quarantine JOIN ${outbox} AS event ON event.environment_id=quarantine.environment_id AND event.event_id=quarantine.event_id
WHERE quarantine.environment_id=? AND quarantine.requeued_at IS NULL ORDER BY quarantine.quarantined_at,quarantine.event_id LIMIT ?`,
				[environmentId, limit],
			);
			return Object.freeze(
				rows.rows.map((row) => {
					try {
						const rawEventId = readRawEventId(row.event_id);
						if (
							rawEventId === undefined ||
							!validText(row.reason) ||
							!row.reason.trim() ||
							!validGeneration(row.generation) ||
							row.generation !== row.current_generation ||
							row.delivered_at !== null
						)
							throw new TypeError("Invalid quarantined event");
						const eventId = formatRawEventId(rawEventId);
						// Non-string BLOB keys cannot be bound back as TEXT; prefix with NUL so captureToken
						// always rejects the token (even after cloning/JSON) and it can never requeue a
						// literal TEXT row whose id happens to equal `blob:<hex>`.
						const tokenEventId = typeof rawEventId === "string" ? rawEventId : `\0${eventId}`;
						const quarantinedAt = new Date(exactMilliseconds(row.quarantined_at)).toISOString();
						return Object.freeze({
							eventId,
							kind: validText(row.kind) ? row.kind : null,
							reason: row.reason,
							quarantinedAt,
							quarantineToken: Object.freeze({
								environmentId,
								eventId: tokenEventId,
								generation: row.generation,
							}),
						});
					} catch (cause) {
						throw new MutationJournalRowError(cause);
					}
				}),
			);
		},

		/** A stale/expired worker cannot ACK a later lease, including after reclaim. */
		async acknowledge(
			executor: ParameterizedSqliteExecutor,
			token: OutboxClaim["deliveryToken"],
		): Promise<boolean> {
			const { generation, environmentId, eventId } = token;
			if (!validGeneration(generation) || !validText(environmentId) || !validText(eventId))
				throw new TypeError("Invalid claim generation");
			return withImmediateRetry(executor, async (transaction) => {
				await assertNoJournalTriggers(transaction, prefix);
				const result = await transaction.query(
					`UPDATE ${outbox} SET delivered_at = (${SQLITE_CLOCK_MS}), lease_until = NULL
WHERE environment_id = ? AND event_id = ? AND claim_generation = ?
AND delivered_at IS NULL AND NOT EXISTS (SELECT 1 FROM ${quarantine} AS quarantine WHERE quarantine.environment_id = ${outbox}.environment_id AND quarantine.event_id = ${outbox}.event_id AND quarantine.requeued_at IS NULL) AND lease_until > (${SQLITE_CLOCK_MS}) RETURNING event_id`,
					[environmentId, eventId, generation],
				);
				return result.rowCount === 1;
			});
		},
	});
}

/** Caller holds BEGIN IMMEDIATE, including workers; TEMP schema belongs to that same connection. */
export async function assertNoJournalTriggers(
	tx: ParameterizedSqliteExecutor,
	prefix: string,
): Promise<void> {
	const rows = (
		await tx.query(
			"SELECT name FROM main.sqlite_schema WHERE type='trigger' AND (tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE) UNION ALL SELECT name FROM temp.sqlite_schema WHERE type='trigger' AND (tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE OR tbl_name=? COLLATE NOCASE)",
			[
				`${prefix}_receipt_v1`,
				`${prefix}_outbox_v1`,
				`${prefix}_dead_v1`,
				`${prefix}_actions_v1`,
				`${prefix}_receipt_v1`,
				`${prefix}_outbox_v1`,
				`${prefix}_dead_v1`,
				`${prefix}_actions_v1`,
			],
		)
	).rows;
	if (rows.length) throw new TypeError("Protected-write journal triggers are unsupported");
}
