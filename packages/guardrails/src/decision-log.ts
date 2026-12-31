import type { ResourceRef, Subject, TrustedResource } from "@rolebook/core";
import type { GuardedCheckEvent } from "./evaluate.js";
import { RECORD_LIMITS, snapshot } from "./snapshot.js";
import type { GuardedDecisionCode } from "./types.js";

/**
 * A fact bag a record does not hold: left out by `recordFrom()`, or never supplied to the check.
 * A replayed condition on it is unknown, never absent.
 */
export type DroppedFacts = "subjectAttributes" | "resourceAttributes" | "context" | "principals";

/**
 * One recorded check. It keeps the facts guardrail conditions read, so a draft policy can be
 * replayed against real traffic. Records hold subject, resource and context attributes: choose
 * what to keep with `recordFrom()`'s `keep` option, and apply your own retention.
 */
export interface DecisionRecord {
	readonly tenantId: string;
	readonly id: string;
	readonly at: string;
	readonly subject: Subject;
	readonly principals: readonly ResourceRef[];
	readonly permission: string;
	readonly field?: string;
	readonly resource: TrustedResource;
	readonly context: Readonly<Record<string, unknown>>;
	/** The bags left out of this record. */
	readonly dropped?: readonly DroppedFacts[];
	/** Whether core Rolebook allowed it. Guardrails only ever apply to allowed checks. */
	readonly coreAllowed: boolean;
	readonly code: GuardedDecisionCode;
	readonly enforced: readonly string[];
	readonly monitored: readonly string[];
}

export interface DecisionLog {
	append(record: DecisionRecord): void | Promise<void>;
	/** Records with `since <= at < until`, oldest first, at most `limit`. */
	read(query: {
		readonly tenantId: string;
		readonly since: Date;
		readonly until: Date;
		readonly limit: number;
	}): Promise<readonly DecisionRecord[]>;
}

export interface RecordOptions {
	readonly id: string;
	/** Which attributes to keep. Each bag requires explicit opt-in. */
	readonly keep?: {
		readonly subjectAttributes?: boolean;
		readonly resourceAttributes?: boolean;
		readonly context?: boolean;
	};
}

function ownOption(options: unknown, key: string): unknown {
	if (options === null || typeof options !== "object") return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(options, key);
	return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/** Turn a guarded check event into a frozen log record holding deep copies of its facts. */
export function recordFrom(event: GuardedCheckEvent, options: RecordOptions): DecisionRecord {
	const keep = ownOption(options, "keep");
	const keepSubject = ownOption(keep, "subjectAttributes") === true;
	const keepResource = ownOption(keep, "resourceAttributes") === true;
	const keepContext = ownOption(keep, "context") === true;
	const dropped: DroppedFacts[] = [];
	if (!keepSubject) dropped.push("subjectAttributes");
	if (!keepResource) dropped.push("resourceAttributes");
	if (!keepContext || event.context === undefined) dropped.push("context");
	if (event.principals === undefined) dropped.push("principals");
	const { attributes: subjectAttributes, ...subject } = event.subject;
	return snapshot<DecisionRecord>(
		{
			tenantId: validateTenantId(event.tenantId),
			id: options.id,
			at: event.at,
			subject:
				!keepSubject || subjectAttributes === undefined
					? subject
					: { ...subject, attributes: subjectAttributes },
			principals: event.principals ?? [],
			permission: event.permission,
			...(event.field === undefined ? {} : { field: event.field }),
			resource: !keepResource ? { ...event.resource, attributes: {} } : event.resource,
			context: !keepContext || event.context === undefined ? {} : event.context,
			...(dropped.length === 0 ? {} : { dropped }),
			coreAllowed: event.decision.decision.allowed,
			code: event.decision.code,
			enforced: event.decision.enforced.map((entry) => entry.policyId),
			monitored: event.decision.monitored.map((entry) => entry.policyId),
		},
		RECORD_LIMITS,
	);
}

/**
 * A bounded in-process ring buffer. Oldest records are dropped first once `capacity` is reached.
 * Each record is copied on append. Suitable for development and single-instance previews;
 * production deployments should append to their own store.
 */
export function createMemoryDecisionLog(capacity = 10_000): DecisionLog & {
	readonly size: number;
	readonly droppedCount: number;
} {
	if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be >= 1");
	const records: DecisionRecord[] = [];
	let droppedCount = 0;
	return {
		get droppedCount() {
			return droppedCount;
		},
		get size() {
			return records.length;
		},
		append(record) {
			const copy = snapshot<DecisionRecord>(record, RECORD_LIMITS);
			validateTenantId(copy.tenantId);
			records.push(copy);
			if (records.length > capacity) {
				records.shift();
				droppedCount++;
			}
		},
		async read({ tenantId, since, until, limit }) {
			validateTenantId(tenantId);
			const from = since.getTime();
			const to = until.getTime();
			const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
			return records
				.filter((record) => validateTenantId(record.tenantId) === tenantId)
				.map((record) => ({ record, at: Date.parse(record.at) }))
				.filter((entry) => entry.at >= from && entry.at < to)
				.sort((left, right) => left.at - right.at)
				.slice(0, count)
				.map((entry) => entry.record);
		},
	};
}

export function validateTenantId(value: unknown): string {
	if (typeof value !== "string" || value.length < 1 || value.length > 128)
		throw new TypeError("Invalid tenantId");
	return value;
}
