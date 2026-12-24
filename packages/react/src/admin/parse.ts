/**
 * Readers for transport data. Each returns a fresh, plain copy of a well-formed value, or
 * `undefined` for anything else: a missing field, a wrong type, an unknown status, an accessor or
 * a prototype trick. A component that gets `undefined` renders an explicit unreadable state; it
 * never renders a partial or "all clear" view of data it could not read.
 */
import type {
	AdminRef,
	CustomRolePreviewChange,
	CustomRolePreviewStatus,
	GovernanceCommandKind,
	GovernancePublicStatus,
	GovernanceRequestSummary,
	GuardrailHold,
	GuardrailHoldStatus,
	SubjectAccessItem,
	SubjectAccessPage,
	SubjectAccessReason,
} from "./types.js";

type Fields = Readonly<Record<string, unknown>>;

/**
 * Own enumerable data properties of a plain object (prototype `Object.prototype` or `null`), on a
 * null-prototype copy, or `undefined`. Getters are refused, not invoked; an own `__proto__` key
 * (as `JSON.parse` creates) is refused, and a Proxy whose traps throw is unreadable.
 */
export function record(value: unknown): Fields | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	try {
		if (Array.isArray(value)) return undefined;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		const out: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(value)) {
			if (key === "__proto__") return undefined;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true)
				return undefined;
			out[key] = descriptor.value;
		}
		return out;
	} catch {
		return undefined;
	}
}

/**
 * The elements of a real array read through `read`, or `undefined` if any is unreadable. Elements
 * are read as own data properties: a hole, an accessor or a Proxy trap that throws is unreadable.
 */
export function list<T>(value: unknown, read: (item: unknown) => T | undefined): T[] | undefined {
	const items: unknown[] = [];
	try {
		if (!Array.isArray(value)) return undefined;
		const length = Object.getOwnPropertyDescriptor(value, "length");
		if (length === undefined || !("value" in length) || !Number.isSafeInteger(length.value))
			return undefined;
		for (let index = 0; index < (length.value as number); index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (descriptor === undefined || !("value" in descriptor)) return undefined;
			items.push(descriptor.value);
		}
	} catch {
		return undefined;
	}
	const out: T[] = [];
	for (const element of items) {
		const item = read(element);
		if (item === undefined) return undefined;
		out.push(item);
	}
	return out;
}

/** The time of a genuine `Date`, or `undefined`; a hostile subclass or Proxy is unreadable. */
function dateTime(value: unknown): number | undefined {
	try {
		const time = Date.prototype.getTime.call(value);
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

export const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

const count = (value: unknown): number | undefined =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;

/** Unix milliseconds a `Date` can hold. */
const epochMs = (value: unknown): number | undefined =>
	typeof value === "number" && Math.abs(value) <= 8.64e15 ? value : undefined;

/** A valid ISO-like time string, as its Unix milliseconds. */
export function isoTime(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const time = Date.parse(value);
	return Number.isFinite(time) ? time : undefined;
}

function oneOf<T extends string>(allowed: readonly T[]) {
	return (value: unknown): T | undefined =>
		typeof value === "string" && (allowed as readonly string[]).includes(value)
			? (value as T)
			: undefined;
}

export function ref(value: unknown): AdminRef | undefined {
	const fields = record(value);
	const type = text(fields?.type);
	const id = text(fields?.id);
	return type === undefined || id === undefined ? undefined : { type, id };
}

export const GOVERNANCE_STATUSES: readonly GovernancePublicStatus[] = [
	"PENDING",
	"APPROVED",
	"REJECTED",
	"APPLIED",
	"VOID",
	"REFUSED",
	"UNAVAILABLE",
	"UNKNOWN_REQUEST",
];
export const governanceStatus = oneOf(GOVERNANCE_STATUSES);
const commandKind = oneOf<GovernanceCommandKind>([
	"grantRole",
	"changeRole",
	"revokeMember",
	"transferOwnership",
]);

export function governanceSummary(value: unknown): GovernanceRequestSummary | undefined {
	const fields = record(value);
	if (fields === undefined) return undefined;
	const requestId = text(fields.requestId);
	const kind = commandKind(fields.commandKind);
	const resource = ref(fields.resource);
	const status = governanceStatus(fields.status);
	const createdAt = epochMs(fields.createdAt);
	const expiresAt = epochMs(fields.expiresAt);
	const requester = ref(fields.requester);
	const approvalCount = count(fields.approvalCount);
	const threshold = count(fields.threshold);
	if (
		requestId === undefined ||
		kind === undefined ||
		resource === undefined ||
		status === undefined ||
		createdAt === undefined ||
		expiresAt === undefined ||
		requester === undefined ||
		approvalCount === undefined ||
		threshold === undefined ||
		threshold < 1
	)
		return undefined;
	return {
		requestId,
		commandKind: kind,
		resource,
		status,
		createdAt,
		expiresAt,
		requester,
		approvalCount,
		threshold,
	};
}

export interface GovernancePage {
	readonly items: readonly GovernanceRequestSummary[];
	readonly nextCursor: string | undefined;
	/** Not exhausted, yet no cursor to continue with: more requests may exist. */
	readonly incomplete: boolean;
}

/** An `OK` page, `"UNAVAILABLE"`, or `undefined` when unreadable. */
export function governancePage(value: unknown): GovernancePage | "UNAVAILABLE" | undefined {
	const fields = record(value);
	if (fields?.status === "UNAVAILABLE") return "UNAVAILABLE";
	if (fields?.status !== "OK" || typeof fields.exhausted !== "boolean") return undefined;
	const items = list(fields.items, governanceSummary);
	const cursor = fields.nextCursor;
	if (items === undefined || (cursor !== null && text(cursor) === undefined)) return undefined;
	if (fields.exhausted && cursor !== null) return undefined;
	const nextCursor = text(cursor);
	return { items, nextCursor, incomplete: !fields.exhausted && nextCursor === undefined };
}

export const holdStatus = oneOf<GuardrailHoldStatus>([
	"pending",
	"approved",
	"rejected",
	"cancelled",
	"expired",
]);

const optionalText = (value: unknown): string | undefined | false =>
	value === undefined ? undefined : (text(value) ?? false);

export function guardrailHold(value: unknown): GuardrailHold | undefined {
	const fields = record(value);
	if (fields === undefined) return undefined;
	const id = text(fields.id);
	const tenant = text(fields.tenant);
	const key = text(fields.key);
	const policyId = text(fields.policyId);
	const terms = text(fields.terms);
	const status = holdStatus(fields.status);
	const subject = ref(fields.subject);
	const permission = text(fields.permission);
	const resource = ref(fields.resource);
	const ancestors = list(fields.ancestors, ref);
	const approvers = list(fields.approvers, ref);
	const createdAt = isoTime(fields.createdAt) === undefined ? undefined : text(fields.createdAt);
	const expiresAt = isoTime(fields.expiresAt) === undefined ? undefined : text(fields.expiresAt);
	const grantTtlSeconds = count(fields.grantTtlSeconds);
	const field = optionalText(fields.field);
	// Free text the requester may leave empty: an empty reason is no reason, not a malformed hold.
	const reason = fields.reason === "" ? undefined : optionalText(fields.reason);
	const revision = fields.revision === undefined ? undefined : count(fields.revision);
	if (
		id === undefined ||
		tenant === undefined ||
		key === undefined ||
		policyId === undefined ||
		terms === undefined ||
		status === undefined ||
		subject === undefined ||
		permission === undefined ||
		resource === undefined ||
		ancestors === undefined ||
		approvers === undefined ||
		createdAt === undefined ||
		expiresAt === undefined ||
		grantTtlSeconds === undefined ||
		field === false ||
		reason === false ||
		(fields.revision !== undefined && revision === undefined)
	)
		return undefined;
	let resolution: GuardrailHold["resolution"];
	if (fields.resolution !== undefined) {
		const raw = record(fields.resolution);
		const by = ref(raw?.by);
		const at = isoTime(raw?.at) === undefined ? undefined : text(raw?.at);
		const comment = raw?.comment;
		const grant = raw?.grantExpiresAt;
		if (
			by === undefined ||
			at === undefined ||
			(comment !== undefined && typeof comment !== "string") ||
			(grant !== undefined && isoTime(grant) === undefined)
		)
			return undefined;
		resolution = {
			by,
			at,
			...(comment === undefined ? {} : { comment: comment as string }),
			...(grant === undefined ? {} : { grantExpiresAt: grant as string }),
		};
	}
	// An approval without a grant deadline cannot be shown truthfully as a repeatable grant.
	if (status === "approved" && resolution?.grantExpiresAt === undefined) return undefined;
	return {
		id,
		tenant,
		key,
		policyId,
		...(revision === undefined ? {} : { revision }),
		terms,
		status,
		subject,
		permission,
		...(field === undefined ? {} : { field }),
		resource,
		ancestors,
		approvers,
		...(reason === undefined ? {} : { reason }),
		createdAt,
		expiresAt,
		grantTtlSeconds,
		...(resolution === undefined ? {} : { resolution }),
	};
}

function accessReason(value: unknown): SubjectAccessReason | undefined {
	const fields = record(value);
	if (fields?.kind === "owner") return { kind: "owner" };
	if (fields?.kind === "other") return { kind: "other" };
	if (fields?.kind !== "member") return undefined;
	const role = text(fields.role);
	if (role === undefined) return undefined;
	const expiresAt = fields.expiresAt;
	if (expiresAt === undefined) return { kind: "member", role };
	if (typeof expiresAt === "object" && expiresAt !== null) {
		const time = dateTime(expiresAt);
		return time === undefined ? undefined : { kind: "member", role, expiresAt: new Date(time) };
	}
	if (isoTime(expiresAt) !== undefined)
		return { kind: "member", role, expiresAt: expiresAt as string };
	return undefined;
}

function accessItem(value: unknown): SubjectAccessItem | undefined {
	const fields = record(value);
	const resource = ref(fields?.resource);
	const sharingRevision = text(fields?.sharingRevision);
	const allowedFields = record(fields?.allowed);
	const reasons = list(fields?.reasons, accessReason);
	if (
		resource === undefined ||
		sharingRevision === undefined ||
		allowedFields === undefined ||
		reasons === undefined
	)
		return undefined;
	const allowed: Record<string, boolean> = Object.create(null);
	for (const [action, value] of Object.entries(allowedFields)) {
		if (typeof value !== "boolean") return undefined;
		allowed[action] = value;
	}
	return { resource, sharingRevision, allowed, reasons };
}

/** A readable page for exactly `subject`, or `undefined`. */
export function subjectAccessPage(
	value: unknown,
	subject: AdminRef,
): SubjectAccessPage | undefined {
	const fields = record(value);
	const pageSubject = ref(fields?.subject);
	const items = list(fields?.items, accessItem);
	const eligible = fields?.subjectEligible;
	const cursor = fields?.nextCursor;
	if (
		fields === undefined ||
		pageSubject === undefined ||
		pageSubject.type !== subject.type ||
		pageSubject.id !== subject.id ||
		items === undefined ||
		typeof fields.exhausted !== "boolean" ||
		(eligible !== undefined && typeof eligible !== "boolean") ||
		(cursor !== undefined && text(cursor) === undefined) ||
		(fields.exhausted && cursor !== undefined) ||
		(!fields.exhausted && cursor === undefined)
	)
		return undefined;
	return {
		subject: pageSubject,
		...(eligible === undefined ? {} : { subjectEligible: eligible as boolean }),
		items,
		...(cursor === undefined ? {} : { nextCursor: cursor as string }),
		exhausted: fields.exhausted,
	};
}

export const ROLE_STATUSES: readonly CustomRolePreviewStatus[] = [
	"available",
	"retired",
	"template_missing",
	"invalid",
	"exceeds_template",
	"absent",
];
const roleStatus = oneOf(ROLE_STATUSES);
const strings = (value: unknown) => list(value, text);

export function previewChange(value: unknown): CustomRolePreviewChange | undefined {
	const fields = record(value);
	const resourceType = text(fields?.resourceType);
	const name = text(fields?.name);
	const before = roleStatus(fields?.before);
	const after = roleStatus(fields?.after);
	const permissions = record(fields?.permissions);
	const gained = strings(permissions?.gained);
	const lost = strings(permissions?.lost);
	if (
		resourceType === undefined ||
		name === undefined ||
		!name.startsWith("custom:") ||
		before === undefined ||
		after === undefined ||
		gained === undefined ||
		lost === undefined
	)
		return undefined;
	return {
		resourceType,
		name: name as `custom:${string}`,
		before,
		after,
		permissions: { gained, lost },
	};
}

export interface UsageRow {
	readonly resourceType: string;
	readonly label: string;
	readonly memberships: number;
	readonly invitations: number;
}

export function usageRow(value: unknown): UsageRow | undefined {
	const fields = record(value);
	const resourceType = text(fields?.resourceType);
	const label = text(fields?.label);
	const memberships = count(fields?.memberships);
	const invitations = count(fields?.invitations);
	if (
		resourceType === undefined ||
		label === undefined ||
		memberships === undefined ||
		invitations === undefined
	)
		return undefined;
	return { resourceType, label, memberships, invitations };
}
