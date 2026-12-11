import { describe, expect, test } from "bun:test";
import { MAX_AUDIT_EVENT_ID_LENGTH } from "@rolebook/sharing";
import {
	asString,
	auditEventFrom,
	invitationFrom,
	membershipFrom,
	ownershipFrom,
	recipientFrom,
	single,
} from "../src/rows.js";

describe("SQLite row decoding", () => {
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

	test("reads exactly one row from a result that must hold one", () => {
		expect(single({ rows: [{ id: "a" }] })).toEqual({ id: "a" });
		expect(single({ rows: [] })).toBeUndefined();
		expect(single({ rows: [{ id: "a" }, { id: "b" }] })).toBeUndefined();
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
	test("decodes a membership expiry, absent for NULL and failing the row when it does not decode", () => {
		const row = {
			subject_type: "user",
			subject_id: "viewer",
			role: "viewer",
			created_at: 0,
			created_by_type: "user",
			created_by_id: "owner",
		};
		expect(membershipFrom({ ...row, expires_at: null })).toEqual({
			subject: { type: "user", id: "viewer" },
			role: "viewer",
			createdAt: new Date(0),
			createdBy: { type: "user", id: "owner" },
		});
		expect(membershipFrom({ ...row, expires_at: 5n })?.expiresAt).toEqual(new Date(5));
		for (const expires_at of ["soon", 9_000_000_000_000_000, Number.NaN, {}]) {
			expect(membershipFrom({ ...row, expires_at })).toBeUndefined();
		}
	});

	test("decodes audit events and rejects partial or unknown values", () => {
		const row = {
			event_id: "event-1",
			tenant_id: "tenant-a",
			resource_id: "project-a",
			actor_type: "user",
			actor_id: "owner",
			action: "member.revoked",
			subject_type: "user",
			subject_id: "viewer",
			invitation_id: null,
			from_tenant_id: null,
			to_tenant_id: null,
			occurred_at: 7,
			idempotency_key: "key-1",
		};
		const event = auditEventFrom(row, "project");
		expect(Object.isFrozen(event)).toBe(true);
		expect(event).toEqual({
			id: "event-1",
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-a",
			actor: { type: "user", id: "owner" },
			action: "member.revoked",
			subject: { type: "user", id: "viewer" },
			occurredAt: new Date(7),
			idempotencyKey: "key-1",
		});
		expect(Object.hasOwn(event ?? {}, "invitationId")).toBe(false);
		// Event IDs are read up to MAX_AUDIT_EVENT_ID_LENGTH, wider than an opaque ID.
		const widest = "x".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
		expect(auditEventFrom({ ...row, event_id: widest }, "project")?.id).toBe(widest);
		for (const invalid of [
			{ ...row, event_id: null },
			{ ...row, event_id: `${widest}x` },
			{ ...row, tenant_id: "" },
			{ ...row, resource_id: undefined },
			{ ...row, actor_id: null },
			{ ...row, action: "member.left" },
			{ ...row, action: "member.left", subject_id: row.actor_id, subject_type: "team" },
			{ ...row, action: "member.left", subject_id: null, subject_type: null },
			{ ...row, action: 1 },
			{ ...row, action: "member.promoted" },
			{ ...row, subject_id: null },
			{ ...row, subject_type: null },
			{ ...row, invitation_id: "" },
			{ ...row, from_tenant_id: {} },
			{ ...row, to_tenant_id: "" },
			{ ...row, occurred_at: "never" },
			{ ...row, idempotency_key: null },
		]) {
			expect(auditEventFrom(invalid, "project")).toBeUndefined();
		}
	});
});
