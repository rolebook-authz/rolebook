import { describe, expect, test } from "bun:test";
import { MAX_AUDIT_EVENT_ID_LENGTH } from "@rolebook/sharing";
import {
	asDate,
	asString,
	auditEventFrom,
	invitationFrom,
	membershipFrom,
	ownershipFrom,
	recipientFrom,
} from "../src/rows.js";

describe("PostgreSQL row decoding", () => {
	test("accepts finite numbers, bigints, and strings while rejecting non-finite numbers", () => {
		expect(asString("project-a")).toBe("project-a");
		expect(asString(42)).toBe("42");
		expect(asString(42n)).toBe("42");
		for (const value of [
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			null,
			undefined,
			{},
		]) {
			expect(asString(value)).toBeUndefined();
		}
	});

	test("accepts driver timestamps given as dates, ISO strings, or epoch milliseconds", () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		expect(asDate(instant)).toEqual(instant);
		expect(asDate(instant)).not.toBe(instant);
		expect(asDate("2026-01-01T00:00:00.000Z")).toEqual(instant);
		expect(asDate(instant.getTime())).toEqual(instant);
	});

	test("rejects unparseable and non-temporal values", () => {
		for (const value of ["not a date", Number.NaN, new Date(Number.NaN), null, undefined, {}]) {
			expect(asDate(value)).toBeUndefined();
		}
	});

	test("rejects malformed ownership and membership rows", () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		expect(
			ownershipFrom({
				subject_type: "user",
				subject_id: "owner",
				created_by_type: "user",
				created_by_id: "owner",
				created_at: "not-a-date",
			}),
		).toBeUndefined();
		expect(
			membershipFrom({
				subject_type: "user",
				subject_id: "member",
				created_by_type: "user",
				created_by_id: "owner",
				created_at: instant,
				role: null,
			}),
		).toBeUndefined();
	});

	test("rejects invitation recipients that populate both email and subject columns", () => {
		expect(
			recipientFrom({
				recipient_email: "invitee@example.test",
				recipient_subject_type: null,
				recipient_subject_id: null,
			}),
		).toEqual({ type: "email", email: "invitee@example.test" });
		expect(
			recipientFrom({
				recipient_email: null,
				recipient_subject_type: "user",
				recipient_subject_id: "invitee",
			}),
		).toEqual({ type: "subject", subject: { type: "user", id: "invitee" } });
		expect(
			recipientFrom({
				recipient_email: "invitee@example.test",
				recipient_subject_type: "user",
				recipient_subject_id: "invitee",
			}),
		).toBeUndefined();
		expect(
			recipientFrom({
				recipient_email: "invitee@example.test",
				recipient_subject_type: "user",
				recipient_subject_id: null,
			}),
		).toBeUndefined();
	});

	test("rejects invitations with partial, malformed, or conflicting consumed/revoked columns", () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		const baseRow = {
			invitation_id: "inv-1",
			recipient_email: "invitee@example.test",
			recipient_subject_type: null,
			recipient_subject_id: null,
			role: "viewer",
			token_digest: "digest-1",
			expires_at: new Date("2026-01-02T00:00:00.000Z"),
			created_at: instant,
			created_by_type: "user",
			created_by_id: "owner",
			consumed_at: null,
			consumed_by_type: null,
			consumed_by_id: null,
			revoked_at: null,
			revoked_by_type: null,
			revoked_by_id: null,
		};
		expect(invitationFrom(baseRow)).toMatchObject({ id: "inv-1", role: "viewer" });
		expect(
			invitationFrom({
				...baseRow,
				consumed_at: instant,
				consumed_by_type: "user",
				consumed_by_id: "invitee",
			}),
		).toMatchObject({
			id: "inv-1",
			consumedAt: instant,
			consumedBy: { type: "user", id: "invitee" },
		});
		expect(
			invitationFrom({
				...baseRow,
				revoked_at: instant,
				revoked_by_type: "user",
				revoked_by_id: "owner",
			}),
		).toMatchObject({
			id: "inv-1",
			revokedAt: instant,
			revokedBy: { type: "user", id: "owner" },
		});
		for (const invalid of [
			{ ...baseRow, invitation_id: null },
			{ ...baseRow, consumed_at: instant },
			{ ...baseRow, consumed_by_type: "user", consumed_by_id: "invitee" },
			{ ...baseRow, consumed_at: "bad-date", consumed_by_type: "user", consumed_by_id: "invitee" },
			{ ...baseRow, revoked_at: instant },
			{ ...baseRow, revoked_by_type: "user", revoked_by_id: "owner" },
			{ ...baseRow, revoked_at: "bad-date", revoked_by_type: "user", revoked_by_id: "owner" },
			{
				...baseRow,
				consumed_at: instant,
				consumed_by_type: "user",
				consumed_by_id: "invitee",
				revoked_at: instant,
				revoked_by_type: "user",
				revoked_by_id: "owner",
			},
		]) {
			expect(invitationFrom(invalid)).toBeUndefined();
		}
	});

	test("decodes membership and invitation expiries, failing a row whose expiry does not decode", () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		const expiry = new Date("2026-02-01T00:00:00.000Z");
		const member = {
			subject_type: "user",
			subject_id: "member",
			created_by_type: "user",
			created_by_id: "owner",
			created_at: instant,
			role: "viewer",
		};
		expect(membershipFrom({ ...member, expires_at: null })).not.toHaveProperty("expiresAt");
		expect(membershipFrom(member)).not.toHaveProperty("expiresAt");
		expect(membershipFrom({ ...member, expires_at: expiry })).toMatchObject({ expiresAt: expiry });
		expect(membershipFrom({ ...member, expires_at: "not-a-date" })).toBeUndefined();
		const invitation = {
			invitation_id: "inv-1",
			recipient_email: "invitee@example.test",
			role: "viewer",
			token_digest: "digest",
			expires_at: instant,
			created_at: instant,
			created_by_type: "user",
			created_by_id: "owner",
		};
		expect(invitationFrom({ ...invitation, membership_expires_at: null })).not.toHaveProperty(
			"membershipExpiresAt",
		);
		expect(invitationFrom({ ...invitation, membership_expires_at: expiry })).toMatchObject({
			membershipExpiresAt: expiry,
		});
		expect(invitationFrom({ ...invitation, membership_expires_at: {} })).toBeUndefined();
	});

	test("decodes audit rows with the descriptor's resource type and fails malformed ones", () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		const row = {
			event_id: "event-1",
			tenant_id: "tenant",
			resource_id: "project",
			actor_type: "user",
			actor_id: "owner",
			action: "member.granted",
			subject_type: "user",
			subject_id: "member",
			invitation_id: null,
			from_tenant_id: null,
			to_tenant_id: null,
			occurred_at: instant,
			idempotency_key: "grant",
		};
		expect(auditEventFrom(row, "project")).toEqual({
			id: "event-1",
			tenantId: "tenant",
			resourceType: "project",
			resourceId: "project",
			actor: { type: "user", id: "owner" },
			action: "member.granted",
			subject: { type: "user", id: "member" },
			occurredAt: instant,
			idempotencyKey: "grant",
		});
		expect(
			auditEventFrom(
				{
					...row,
					action: "resource.moved",
					subject_type: null,
					subject_id: null,
					invitation_id: "inv-1",
					from_tenant_id: "tenant",
					to_tenant_id: "other",
				},
				"project",
			),
		).toEqual({
			id: "event-1",
			tenantId: "tenant",
			resourceType: "project",
			resourceId: "project",
			actor: { type: "user", id: "owner" },
			action: "resource.moved",
			invitationId: "inv-1",
			fromTenantId: "tenant",
			toTenantId: "other",
			occurredAt: instant,
			idempotencyKey: "grant",
		});
		const key = { tenantId: "tenant", resourceId: "project" };
		for (const invalid of [
			{ ...row, event_id: null },
			{ ...row, tenant_id: null },
			{ ...row, resource_id: null },
			{ ...row, actor_id: null },
			{ ...row, action: "member.left" },
			{ ...row, action: "member.left", subject_id: row.actor_id, subject_type: "team" },
			{ ...row, action: "member.left", subject_id: null, subject_type: null },
			{ ...row, action: "member.deleted" },
			{ ...row, action: null },
			{ ...row, occurred_at: "not-a-date" },
			{ ...row, idempotency_key: null },
			{ ...row, subject_id: null },
			{ ...row, subject_type: null },
			{ ...row, invitation_id: 42 },
			{ ...row, from_tenant_id: "" },
			{ ...row, to_tenant_id: {} },
			{ ...row, event_id: "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1) },
		]) {
			expect(auditEventFrom(invalid, "project")).toBeUndefined();
			expect(auditEventFrom(invalid, "project", key)).toBeUndefined();
		}
		// The widest event ID decodes, wider than an opaque ID.
		const widest = "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
		expect(auditEventFrom({ ...row, event_id: widest }, "project")).toMatchObject({ id: widest });
	});

	test("carries the caller's tenant and resource ID spelling when given a key", () => {
		const row = {
			event_id: "event-1",
			tenant_id: "6f0c1f9e-0000-4000-8000-0000000000ab",
			resource_id: "6f0c1f9e-0000-4000-8000-0000000000cd",
			actor_type: "user",
			actor_id: "owner",
			action: "resource.initialized",
			subject_type: null,
			subject_id: null,
			invitation_id: null,
			from_tenant_id: null,
			to_tenant_id: null,
			occurred_at: new Date("2026-01-01T00:00:00.000Z"),
			idempotency_key: "resource.initialized",
		};
		expect(auditEventFrom(row, "doc")).toMatchObject({
			tenantId: row.tenant_id,
			resourceId: row.resource_id,
		});
		expect(
			auditEventFrom(row, "doc", {
				tenantId: row.tenant_id.toUpperCase(),
				resourceId: row.resource_id.toUpperCase(),
			}),
		).toMatchObject({
			tenantId: row.tenant_id.toUpperCase(),
			resourceId: row.resource_id.toUpperCase(),
		});
	});
});
