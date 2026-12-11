import type { ResourceRef } from "@rolebook/core";
import type {
	InvitationRecipient,
	SharingAuditEvent,
	SharingInvitation,
	SharingMembership,
	SharingOwnership,
} from "@rolebook/sharing";
import { MAX_AUDIT_EVENT_ID_LENGTH } from "@rolebook/sharing";
import type { SqlRow, SqlValue } from "./sql.js";

/*
 * Decoding for rows the adapter reads back and encoding for the parameters it sends. Every
 * decoder returns `undefined` for a malformed row rather than a partial value.
 */

export type ResourceRow = SqlRow;

/** A sharing revision is a non-negative integer with no leading zeros. */
export const SHARING_REVISION_PATTERN = /^(0|[1-9][0-9]*)$/;

/** The largest value an SQLite INTEGER holds; the revision CAS refuses to overflow into REAL. */
export const MAX_SQLITE_INTEGER = "9223372036854775807";

export function first<TRow extends SqlRow>(result: {
	readonly rows: readonly TRow[];
}): TRow | undefined {
	return result.rows[0];
}

/** The only row of a result that must hold exactly one; anything else reads as absent. */
export function single<TRow extends SqlRow>(result: {
	readonly rows: readonly TRow[];
}): TRow | undefined {
	return result.rows.length === 1 ? result.rows[0] : undefined;
}

export function asString(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "bigint")
		return String(value);
	return undefined;
}

/**
 * Timestamps are stored as INTEGER milliseconds since the Unix epoch. Drivers return them as
 * numbers or, with safe-integer modes, bigints; ISO strings are accepted for hand-written rows.
 */
export function asDate(value: unknown): Date | undefined {
	if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value);
	if (typeof value === "bigint") return asDate(Number(value));
	if (typeof value === "string" || typeof value === "number") {
		const parsed = new Date(value);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	return undefined;
}

/** Encode a timestamp for an INTEGER column, refusing an invalid date instead of storing NULL. */
export function epochMilliseconds(value: Date): number {
	const milliseconds = value instanceof Date ? value.getTime() : Number.NaN;
	if (!Number.isFinite(milliseconds)) throw new RangeError("Expected a valid Date");
	return milliseconds;
}

export function refFrom(
	row: SqlRow,
	typeColumn: string,
	idColumn: string,
): ResourceRef | undefined {
	const type = asString(row[typeColumn]);
	const id = asString(row[idColumn]);
	return type && id ? Object.freeze({ type, id }) : undefined;
}

export function ownershipFrom(row: SqlRow): SharingOwnership | undefined {
	const subject = refFrom(row, "subject_type", "subject_id");
	const createdBy = refFrom(row, "created_by_type", "created_by_id");
	const createdAt = asDate(row.created_at);
	return subject && createdBy && createdAt
		? Object.freeze({ subject, createdBy, createdAt })
		: undefined;
}

function isPresent(value: unknown): boolean {
	return value !== null && value !== undefined;
}

/**
 * An optional timestamp column: `{ present: false }` for NULL, the date when it decodes, and
 * `undefined` for a non-NULL value that does not, so the caller fails the row rather than reading
 * a corrupted expiry as permanent.
 */
function optionalDateFrom(
	value: unknown,
): { readonly present: false } | { readonly present: true; readonly at: Date } | undefined {
	if (!isPresent(value)) return { present: false };
	const at = asDate(value);
	return at ? { present: true, at } : undefined;
}

export function membershipFrom(row: SqlRow): SharingMembership | undefined {
	const subject = refFrom(row, "subject_type", "subject_id");
	const createdBy = refFrom(row, "created_by_type", "created_by_id");
	const createdAt = asDate(row.created_at);
	const role = asString(row.role);
	const expiry = optionalDateFrom(row.expires_at);
	return subject && createdBy && createdAt && role && expiry
		? Object.freeze({
				subject,
				role,
				createdBy,
				createdAt,
				...(expiry.present ? { expiresAt: expiry.at } : {}),
			})
		: undefined;
}

/** A recipient is an email or a subject, never both. */
export function recipientFrom(row: SqlRow): InvitationRecipient | undefined {
	const hasEmail = isPresent(row.recipient_email);
	const hasSubject = isPresent(row.recipient_subject_type) || isPresent(row.recipient_subject_id);
	if (hasEmail && hasSubject) return undefined;
	const email = asString(row.recipient_email);
	if (email) return Object.freeze({ type: "email", email });
	const subject = refFrom(row, "recipient_subject_type", "recipient_subject_id");
	return subject ? Object.freeze({ type: "subject", subject }) : undefined;
}

/**
 * A consumption or revocation is all three columns or none. A partial transition is malformed,
 * never read as "not consumed" or "not revoked".
 */
function invitationTransitionFrom(
	row: SqlRow,
	atColumn: string,
	byTypeColumn: string,
	byIdColumn: string,
):
	| { readonly present: false }
	| { readonly present: true; readonly at: Date; readonly by: ResourceRef }
	| undefined {
	const present =
		isPresent(row[atColumn]) || isPresent(row[byTypeColumn]) || isPresent(row[byIdColumn]);
	if (!present) return { present: false };
	const at = asDate(row[atColumn]);
	const by = refFrom(row, byTypeColumn, byIdColumn);
	return at && by ? { present: true, at, by } : undefined;
}

export function invitationFrom(row: SqlRow): SharingInvitation | undefined {
	const id = asString(row.invitation_id);
	const recipient = recipientFrom(row);
	const role = asString(row.role);
	const tokenDigest = asString(row.token_digest);
	const expiresAt = asDate(row.expires_at);
	const createdAt = asDate(row.created_at);
	const createdBy = refFrom(row, "created_by_type", "created_by_id");
	const membershipExpiry = optionalDateFrom(row.membership_expires_at);
	if (
		!id ||
		!recipient ||
		!role ||
		!tokenDigest ||
		!expiresAt ||
		!createdAt ||
		!createdBy ||
		!membershipExpiry
	)
		return undefined;
	const consumed = invitationTransitionFrom(
		row,
		"consumed_at",
		"consumed_by_type",
		"consumed_by_id",
	);
	const revoked = invitationTransitionFrom(row, "revoked_at", "revoked_by_type", "revoked_by_id");
	if (!consumed || !revoked || (consumed.present && revoked.present)) return undefined;
	return Object.freeze({
		id,
		recipient,
		role,
		tokenDigest,
		expiresAt,
		createdAt,
		createdBy,
		...(membershipExpiry.present ? { membershipExpiresAt: membershipExpiry.at } : {}),
		...(consumed.present ? { consumedAt: consumed.at, consumedBy: consumed.by } : {}),
		...(revoked.present ? { revokedAt: revoked.at, revokedBy: revoked.by } : {}),
	});
}

const AUDIT_ACTIONS: ReadonlySet<string> = new Set<SharingAuditEvent["action"]>([
	"member.granted",
	"member.role_changed",
	"member.revoked",
	"member.left",
	"ownership.transferred",
	"invitation.issued",
	"invitation.consumed",
	"invitation.revoked",
	"resource.initialized",
	"resource.deleted",
	"resource.moved",
]);

/**
 * An optional reference: both columns or neither. One without the other is malformed, never read
 * as absent.
 */
function optionalRefFrom(
	row: SqlRow,
	typeColumn: string,
	idColumn: string,
): { readonly present: false } | { readonly present: true; readonly ref: ResourceRef } | undefined {
	if (!isPresent(row[typeColumn]) && !isPresent(row[idColumn])) return { present: false };
	const ref = refFrom(row, typeColumn, idColumn);
	return ref ? { present: true, ref } : undefined;
}

/** An optional text column: absent for NULL, `undefined` for a non-NULL value that is not text. */
function optionalTextFrom(
	value: unknown,
): { readonly present: false } | { readonly present: true; readonly text: string } | undefined {
	if (!isPresent(value)) return { present: false };
	const text = asString(value);
	return text ? { present: true, text } : undefined;
}

/**
 * One audit row as a `SharingAuditEvent`. The audit table has no resource type column (one family
 * of tables serves one descriptor), so the caller supplies it. A row with an unknown action, a
 * partial reference, an event ID longer than `MAX_AUDIT_EVENT_ID_LENGTH` UTF-16 units, or any
 * undecodable column is `undefined`.
 */
export function auditEventFrom(row: SqlRow, resourceType: string): SharingAuditEvent | undefined {
	const id = asString(row.event_id);
	const tenantId = asString(row.tenant_id);
	const resourceId = asString(row.resource_id);
	const actor = refFrom(row, "actor_type", "actor_id");
	const action = row.action;
	const subject = optionalRefFrom(row, "subject_type", "subject_id");
	const invitationId = optionalTextFrom(row.invitation_id);
	const fromTenantId = optionalTextFrom(row.from_tenant_id);
	const toTenantId = optionalTextFrom(row.to_tenant_id);
	const source = optionalTextFrom(row.source);
	const planDigest = optionalTextFrom(row.plan_digest);
	const lineageDirect = optionalTextFrom(row.lineage_direct);
	const lineageWitness = optionalTextFrom(row.lineage_witness);
	const occurredAt = asDate(row.occurred_at);
	const idempotencyKey = asString(row.idempotency_key);
	if (
		!id ||
		id.length > MAX_AUDIT_EVENT_ID_LENGTH ||
		!tenantId ||
		!resourceId ||
		!actor ||
		typeof action !== "string" ||
		!AUDIT_ACTIONS.has(action) ||
		!subject ||
		(action === "member.left" &&
			(!subject.present || subject.ref.type !== actor.type || subject.ref.id !== actor.id)) ||
		!invitationId ||
		!fromTenantId ||
		!toTenantId ||
		!source ||
		!planDigest ||
		!lineageDirect ||
		!lineageWitness ||
		!occurredAt ||
		!idempotencyKey
	)
		return undefined;
	return Object.freeze({
		id,
		tenantId,
		resourceType,
		resourceId,
		actor,
		action: action as SharingAuditEvent["action"],
		...(subject.present ? { subject: subject.ref } : {}),
		...(invitationId.present ? { invitationId: invitationId.text } : {}),
		...(fromTenantId.present ? { fromTenantId: fromTenantId.text } : {}),
		...(toTenantId.present ? { toTenantId: toTenantId.text } : {}),
		occurredAt,
		idempotencyKey,
		...(source.present ? { source: source.text } : {}),
		...(planDigest.present ? { planDigest: planDigest.text } : {}),
		...(lineageDirect.present ? { lineageDirect: lineageDirect.text } : {}),
		...(lineageWitness.present ? { lineageWitness: lineageWitness.text } : {}),
	});
}

export function values(...items: SqlValue[]): readonly SqlValue[] {
	return items;
}

export function subjectValues(subject: ResourceRef): readonly SqlValue[] {
	return [subject.type, subject.id];
}
