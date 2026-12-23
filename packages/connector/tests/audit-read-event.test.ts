/**
 * `@rolebook/sharing` may not depend on the protocol, so it defines the events and the instants of its
 * audit reader itself. The connector depends on both; here the two definitions must agree.
 */
import { describe, expect, test } from "bun:test";
import { commandSchemas, OutboxEvent } from "@rolebook/connector-protocol";
import {
	type AuditReadRequest,
	registerSharingAuditReader,
	sharingAuditReader,
	type StoredAuditRow,
} from "@rolebook/sharing/internal/transaction-runtime";

const request: AuditReadRequest = {
	tenantId: "tenant_a",
	resourceType: "project",
	range: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
	order: "asc",
	limit: 100,
};

const subject = { subjectType: "user", subjectId: "owner" };
const invitationId = "invitation_1";
const rows = Object.entries({
	"member.granted": subject,
	"member.role_changed": subject,
	"member.revoked": subject,
	"member.left": subject,
	"ownership.transferred": subject,
	"invitation.issued": { invitationId },
	"invitation.consumed": { ...subject, invitationId },
	"invitation.revoked": { invitationId },
	"resource.initialized": subject,
	"resource.deleted": {},
	"resource.moved": { fromTenantId: "tenant_a", toTenantId: "tenant_b" },
}).map(([action, columns], index): StoredAuditRow => ({
	tenantId: "tenant_a",
	resourceId: "project_1",
	eventId: `event_${String(index).padStart(2, "0")}`,
	occurredAt: "2026-01-02T03:04:05.123456Z",
	actorType: "user",
	actorId: "owner",
	action,
	subjectType: null,
	subjectId: null,
	invitationId: null,
	fromTenantId: null,
	toTenantId: null,
	...columns,
}));

function read(stored: readonly StoredAuditRow[], values: Partial<AuditReadRequest> = {}) {
	const adapter = {};
	registerSharingAuditReader(adapter, { resourceType: "project", scan: async () => stored });
	const reader = sharingAuditReader(adapter);
	if (!reader) throw new Error("No reader");
	return reader.read({ ...request, ...values });
}

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
/**
 * Present once the protocol has the `audit.list` command (pull request #124). When that is on `main`,
 * remove this lookup and the `skipIf` below, so the check can never be skipped.
 */
const auditList = (
	commandSchemas as Readonly<Record<string, { params: Schema; result: Schema } | undefined>>
)["audit.list"];

describe("the events Sharing's audit reader releases", () => {
	test("cover every protocol action and parse as strict outbox events, without a key", async () => {
		const events = (await read(rows)).rows.map((row) => row.event);
		expect(events.map((event) => event.action).sort()).toEqual(
			[...OutboxEvent.shape.action.options].sort(),
		);
		for (const event of events) {
			expect(OutboxEvent.parse(event)).toEqual(event);
			expect(Object.keys(event)).not.toContain("idempotencyKey");
			expect(event.id).toMatch(/^evt_[0-9a-f]{32}$/);
		}
		const { idempotencyKey: _, ...allowed } = OutboxEvent.shape;
		expect([...new Set(events.flatMap((event) => Object.keys(event)))].sort()).toEqual(
			Object.keys(allowed).sort(),
		);
	});

	test.skipIf(!auditList)("are exactly what an audit.list result accepts", async () => {
		const events = (await read(rows)).rows.map((row) => row.event);
		const result = { events, nextCursor: null, exhausted: true };
		expect(auditList?.result.safeParse(result)).toEqual({ success: true, data: result });
	});

	test("stop at Sharing's ID bound, which is stricter than the protocol's", async () => {
		// 65 code points, which the protocol admits, are 130 UTF-16 units, which Sharing does not.
		const resourceId = "\u{1F600}".repeat(65);
		const [event] = (await read(rows.slice(0, 1))).rows.map((row) => row.event);
		expect(OutboxEvent.safeParse({ ...event, resourceId }).success).toBe(true);
		const stored = { ...(rows[0] as StoredAuditRow), resourceId };
		await expect(read([stored])).rejects.toMatchObject({ code: "INVALID_AUDIT_ROW" });
		await expect(read([], { resourceId })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
	});
});

test("the reader and the protocol agree on the form of an instant", async () => {
	const { occurredAt } = OutboxEvent.shape;
	const samples: Readonly<Record<string, boolean>> = {
		"2026-01-01T00:00:00Z": true,
		"2026-01-01T00:00:00.1Z": true,
		"2026-01-01T00:00:00.1234567890123Z": true,
		"2026-01-01T00:00:00+05:30": true,
		"2026-01-01T00:00:00-23:59": true,
		"2026-01-01T00:00:00-00:00": true,
		"2028-02-29T00:00:00Z": true,
		"2026-02-29T00:00:00Z": false,
		"2026-01-01T00:00Z": false,
		"2026-01-01T00:00:60Z": false,
		"2026-01-01T24:00:00Z": false,
		"2026-01-01T00:00:00": false,
		"2026-01-01T00:00:00.Z": false,
		"2026-01-01T00:00:00,1Z": false,
		"2026-01-01T00:00:00+24:00": false,
		"2026-01-01T00:00:00+0530": false,
		"2026-01-01t00:00:00z": false,
		"2026-01-01 00:00:00Z": false,
		"2026-01-01": false,
	};
	for (const [from, valid] of Object.entries(samples)) {
		const accepted = await read([], { range: { from, to: from } }).then(
			() => true,
			() => false,
		);
		expect([from, occurredAt.safeParse(from).success, accepted]).toEqual([from, valid, valid]);
	}
});

test("the reader refuses two kinds of instant the protocol admits, by design", async () => {
	// Year 0000, and a bound whose digits past the microsecond carry it into the year 10000.
	for (const from of ["0000-06-01T00:00:00Z", "9999-12-31T23:59:59.9999999Z"]) {
		expect(OutboxEvent.shape.occurredAt.safeParse(from).success).toBe(true);
		await expect(read([], { range: { from, to: request.range.to } })).rejects.toMatchObject({
			code: "INVALID_REQUEST",
		});
	}
});
