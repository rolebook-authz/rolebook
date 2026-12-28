import type { ResourceRef } from "@rolebook/core";
import {
	type InvitationRecipient,
	MAX_AUDIT_EVENT_ID_LENGTH,
	type SharingAuditEvent,
	type SharingInvitation,
	type SharingMembership,
	type SharingOwnership,
} from "@rolebook/sharing";
import type { SqlRow, SqlValue } from "./sql.js";

/*
 * Decoding for rows the adapter reads back and encoding for the parameters it sends. Every
 * decoder returns `undefined` for a malformed row rather than a partial value.
 */

export type ResourceRow = SqlRow;

/** A sharing revision is a non-negative integer with no leading zeros. */
export const SHARING_REVISION_PATTERN = /^(0|[1-9][0-9]*)$/;

export function first<TRow extends SqlRow>(result: {
	readonly rows: readonly TRow[];
}): TRow | undefined {
	return result.rows[0];
}

export function single<TRow extends SqlRow>(result: {
	readonly rowCount: number;
	readonly rows: readonly TRow[];
}): TRow | undefined {
	return result.rowCount === 1 && result.rows.length === 1 ? result.rows[0] : undefined;
}

export function asString(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "bigint")
		return String(value);
	return undefined;
}

export function asDate(value: unknown): Date | undefined {
	if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value);
	if (typeof value === "string" || typeof value === "number") {
		const parsed = new Date(value);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	return undefined;
}

/**
 * A column's exact instant as text, since a `Date` drops its microseconds. NULL outside the years
 * 0001 to 9999, which this pattern does not write as four digits of one era.
 */
export function exactInstantSql(column: string): string {
	return `CASE WHEN ${column} >= '0001-01-01T00:00:00Z'::timestamptz AND ${column} < '10000-01-01T00:00:00Z'::timestamptz
    THEN to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`;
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

/**
 * The snapshot field for an owner row's incarnation identifier: present when the row carries a
 * non-empty text identifier (the column is `NOT NULL` after the migration), absent otherwise.
 */
export function incarnationFrom(row: SqlRow): { readonly incarnationId?: string } {
	const incarnationId = row.incarnation_id;
	return typeof incarnationId === "string" && incarnationId.length > 0 ? { incarnationId } : {};
}

function isPresent(value: unknown): boolean {
	return value !== null && value !== undefined;
}

/**
 * An optional timestamp column: `{ present: false }` for SQL `NULL`, the decoded date when it
 * decodes, and `undefined` when a non-null value does not, so the caller fails the row.
 */
export function optionalDateFrom(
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
	const remainder = row.expiry_remainder_micros;
	if (
		remainder != null &&
		(typeof remainder !== "number" ||
			!Number.isInteger(remainder) ||
			remainder < 0 ||
			remainder > 999)
	)
		return undefined;
	return subject && createdBy && createdAt && role && expiry
		? Object.freeze({
				subject,
				role,
				createdBy,
				createdAt,
				...(expiry.present ? { expiresAt: expiry.at } : {}),
				...(typeof remainder === "number" && remainder > 0 && { expiryRemainderMicros: remainder }),
			})
		: undefined;
}

export function recipientFrom(row: SqlRow): InvitationRecipient | undefined {
	const hasEmail = isPresent(row.recipient_email);
	const hasSubject = isPresent(row.recipient_subject_type) || isPresent(row.recipient_subject_id);
	if (hasEmail && hasSubject) return undefined;
	const email = asString(row.recipient_email);
	if (email) return Object.freeze({ type: "email", email });
	const subject = refFrom(row, "recipient_subject_type", "recipient_subject_id");
	return subject ? Object.freeze({ type: "subject", subject }) : undefined;
}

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
		...(consumed.present ? { consumedAt: consumed.at, consumedBy: consumed.by } : {}),
		...(revoked.present ? { revokedAt: revoked.at, revokedBy: revoked.by } : {}),
		...(membershipExpiry.present ? { membershipExpiresAt: membershipExpiry.at } : {}),
	});
}

const AUDIT_ACTIONS: ReadonlySet<string> = new Set<SharingAuditEvent["action"]>([
	"resource.initialized",
	"member.granted",
	"member.role_changed",
	"member.revoked",
	"member.left",
	"ownership.transferred",
	"invitation.issued",
	"invitation.consumed",
	"invitation.revoked",
	"resource.deleted",
	"resource.moved",
]);

/** An optional text column: absent for SQL `NULL`, `undefined` when a non-null value is not text. */
function optionalTextFrom(
	value: unknown,
): { readonly present: false } | { readonly present: true; readonly text: string } | undefined {
	if (!isPresent(value)) return { present: false };
	return typeof value === "string" && value.length > 0 ? { present: true, text: value } : undefined;
}

/**
 * Decode one audit row. The audit table has no resource type column (one family of tables serves
 * one resource type), so the caller passes the descriptor's. The subject is both columns or
 * neither; an event ID longer than `MAX_AUDIT_EVENT_ID_LENGTH`, an action this package never
 * writes, or any column that does not decode, fails the row. With `key`, the event carries the
 * caller's tenant and resource ID spelling rather than the row's: a `uuid` column returns its
 * canonical spelling, and the query that matched the row already proved the two equal.
 */
export function auditEventFrom(
	row: SqlRow,
	resourceType: string,
	key?: { readonly tenantId: string; readonly resourceId: string },
): SharingAuditEvent | undefined {
	const id = asString(row.event_id);
	const tenantId = asString(row.tenant_id);
	const resourceId = asString(row.resource_id);
	const actor = refFrom(row, "actor_type", "actor_id");
	const action = asString(row.action);
	const occurredAt = asDate(row.occurred_at);
	const idempotencyKey = asString(row.idempotency_key);
	const hasSubject = isPresent(row.subject_type) || isPresent(row.subject_id);
	const subject = hasSubject ? refFrom(row, "subject_type", "subject_id") : undefined;
	const invitationId = optionalTextFrom(row.invitation_id);
	const fromTenantId = optionalTextFrom(row.from_tenant_id);
	const toTenantId = optionalTextFrom(row.to_tenant_id);
	const source = optionalTextFrom(row.source);
	const planDigest = optionalTextFrom(row.plan_digest);
	const lineageDirect = optionalTextFrom(row.lineage_direct);
	const lineageWitness = optionalTextFrom(row.lineage_witness);
	if (
		!id ||
		id.length > MAX_AUDIT_EVENT_ID_LENGTH ||
		!tenantId ||
		!resourceId ||
		!actor ||
		!action ||
		!AUDIT_ACTIONS.has(action) ||
		!occurredAt ||
		!idempotencyKey ||
		(hasSubject && !subject) ||
		(action === "member.left" && (subject?.type !== actor.type || subject.id !== actor.id)) ||
		!invitationId ||
		!fromTenantId ||
		!toTenantId ||
		!source ||
		!planDigest ||
		!lineageDirect ||
		!lineageWitness
	)
		return undefined;
	return Object.freeze({
		id,
		tenantId: key ? key.tenantId : tenantId,
		resourceType,
		resourceId: key ? key.resourceId : resourceId,
		actor,
		action: action as SharingAuditEvent["action"],
		...(subject ? { subject } : {}),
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
