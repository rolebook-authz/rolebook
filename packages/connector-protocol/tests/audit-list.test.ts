import { describe, expect, test } from "bun:test";
import { commandSchemas, commandTtlMs, parseCommandResult } from "../src/commands.js";
import { MAX_FRAME_BYTES } from "../src/constants.js";
import { Capability, Command, Hello, parseFrame, UnsignedEnvelope } from "../src/frames.js";
import { generateSigningKeyPair, signEnvelope, verifyEnvelope } from "../src/signing.js";
import { AuditEvent, OutboxEvent } from "../src/wire.js";
import { auditEvent, commandExamples, envelope, hello, person, time } from "./examples.js";

const schemas = commandSchemas["audit.list"];
const example = commandExamples["audit.list"];
const required = {
	tenantId: "ws_1",
	resourceType: "document",
	range: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
};
const page = { events: [auditEvent], nextCursor: null, exhausted: true };

describe("audit.list parameters", () => {
	test("order and limit default to the newest 100", () => {
		expect(schemas.params.parse(required)).toEqual({ ...required, order: "desc", limit: 100 });
		expect(schemas.params.parse(example.params)).toEqual(example.params);
	});
	test("tenant, resource type and both range bounds are required", () => {
		for (const field of ["tenantId", "resourceType", "range"] as const) {
			const { [field]: _left, ...rest } = required;
			expect([field, schemas.params.safeParse(rest).success]).toEqual([field, false]);
		}
		const { from, to } = required.range;
		for (const range of [{}, { from }, { to }, { from, to, extra: 1 }, { from: null, to }])
			expect(schemas.params.safeParse({ ...required, range }).success).toBe(false);
	});
	test("range bounds keep the precision they were sent with and name their offset", () => {
		for (const from of [
			"2026-10-01T00:00:00Z",
			"2026-10-01T00:00:00.123456Z",
			"2026-10-01T02:00:00.123+02:00",
		]) {
			const parsed = schemas.params.parse({ ...required, range: { ...required.range, from } });
			expect(parsed.range.from).toBe(from);
		}
		for (const from of ["2026-10-01", "2026-10-01T00:00:00", 1_790_000_000_000])
			expect(
				schemas.params.safeParse({ ...required, range: { ...required.range, from } }).success,
			).toBe(false);
	});
	const accepted: [string, object][] = [
		["limit 1", { limit: 1 }],
		["limit 100", { limit: 100 }],
		["order asc", { order: "asc" }],
		["a 128-character resourceId", { resourceId: "r".repeat(128) }],
		["a 2,048-character cursor", { cursor: "c".repeat(2048) }],
	];
	test.each(accepted)("accepts %s", (_name, change) => {
		expect(schemas.params.safeParse({ ...required, ...change }).success).toBe(true);
	});
	const refused: [string, object][] = [
		["limit 0", { limit: 0 }],
		["limit 101", { limit: 101 }],
		["a fractional limit", { limit: 1.5 }],
		["an unknown order", { order: "newest" }],
		["a 129-character resourceId", { resourceId: "r".repeat(129) }],
		["an empty resourceId", { resourceId: "" }],
		["a 129-character authorizationId", { authorizationId: "a".repeat(129) }],
		["a 2,049-character cursor", { cursor: "c".repeat(2049) }],
		["an unknown field", { includeTotal: true }],
		["an actions filter", { actions: ["member.granted"] }],
		["an actor filter", { actor: person.subject }],
		["a subject filter", { subject: person.subject }],
		["a purpose", { purpose: "review" }],
	];
	test.each(refused)("refuses %s", (_name, change) => {
		expect(schemas.params.safeParse({ ...required, ...change }).success).toBe(false);
	});
});

describe("audit.list result", () => {
	test("a page round-trips through JSON", () => {
		for (const result of [page, example.result, { ...page, events: [], exhausted: false }])
			expect(
				parseCommandResult("audit.list", example.params, JSON.parse(JSON.stringify(result))),
			).toEqual(result);
	});
	test("a page has exactly events, nextCursor and exhausted", () => {
		for (const field of ["events", "nextCursor", "exhausted"] as const) {
			const { [field]: _left, ...rest } = page;
			expect([field, schemas.result.safeParse(rest).success]).toEqual([field, false]);
		}
		for (const extra of [{ total: 1 }, { count: 1 }, { scanned: 1 }])
			expect(schemas.result.safeParse({ ...page, ...extra }).success).toBe(false);
	});
	test("a page holds at most 100 events and a cursor that can be sent back", () => {
		const events = (count: number) => Array.from({ length: count }, () => auditEvent);
		expect(schemas.result.safeParse({ ...page, events: events(100) }).success).toBe(true);
		expect(schemas.result.safeParse({ ...page, events: events(101) }).success).toBe(false);
		expect(schemas.result.safeParse({ ...page, nextCursor: "c".repeat(2049) }).success).toBe(false);
	});
	test("the largest page fits one frame", () => {
		// A control character is one character to the schema and six bytes in JSON, the worst case.
		const id = "\u0001".repeat(128);
		const ref = { type: id, id };
		const event = {
			id: auditEvent.id,
			tenantId: id,
			resourceType: id,
			resourceId: id,
			actor: ref,
			action: "ownership.transferred",
			subject: ref,
			invitationId: id,
			fromTenantId: id,
			toTenantId: id,
			occurredAt: "2026-11-01T12:00:00.123456+00:00",
		};
		const frame = {
			type: "command.result",
			v: 1,
			envelopeId: id,
			ok: true,
			result: {
				events: Array.from({ length: 100 }, () => event),
				nextCursor: "c".repeat(2048),
				exhausted: false,
			},
		};
		expect(schemas.result.safeParse(frame.result).success).toBe(true);
		const text = JSON.stringify(frame);
		expect(Buffer.byteLength(text)).toBeLessThan(MAX_FRAME_BYTES);
		expect(parseFrame(text)).toMatchObject({ type: "command.result", ok: true });
	});
});

describe("an audit event", () => {
	test("covers every Sharing audit action", () => {
		expect([...AuditEvent.shape.action.options].sort()).toEqual([
			"invitation.consumed",
			"invitation.issued",
			"invitation.revoked",
			"member.granted",
			"member.left",
			"member.revoked",
			"member.role_changed",
			"ownership.transferred",
			"resource.deleted",
			"resource.initialized",
			"resource.moved",
		]);
		for (const action of AuditEvent.shape.action.options)
			expect(AuditEvent.safeParse({ ...auditEvent, action }).success).toBe(true);
		expect(AuditEvent.safeParse({ ...auditEvent, action: "member.viewed" }).success).toBe(false);
	});
	test("carries the optional fields and microseconds unchanged", () => {
		const moved = {
			...auditEvent,
			action: "resource.moved" as const,
			subject: person.subject,
			invitationId: "inv_1",
			fromTenantId: "ws_1",
			toTenantId: "ws_2",
			occurredAt: "2026-11-01T12:00:00.123456Z",
		};
		expect(AuditEvent.parse(moved)).toEqual(moved);
	});
	test("its ID is a delivery ID, never a stored event ID", () => {
		// accessChangeDeliveryId() of document doc_one in ws_1 and the stored event ID raw_1.
		const id = "evt_5028f3e44ce55ac00cf53995d41ee57e";
		expect(AuditEvent.safeParse({ ...auditEvent, id }).success).toBe(true);
		for (const other of ["raw_1", "evt_1", id.toUpperCase(), `${id}0`, `${id}\n`])
			expect(AuditEvent.safeParse({ ...auditEvent, id: other }).success).toBe(false);
	});
	const forbidden = [
		"idempotencyKey",
		"token",
		"tokenHash",
		"email",
		"recipient",
		"incarnation",
		"incarnationId",
		"lineage",
		"lineageDirect",
		"lineageWitness",
		"source",
		"planDigest",
		"plan_digest",
		"eventId",
		"auditEventId",
	];
	test.each(forbidden)("has no place for %s", (field) => {
		const event = { ...auditEvent, [field]: "x" };
		expect(AuditEvent.safeParse(event).success).toBe(false);
		expect(schemas.result.safeParse({ ...page, events: [event] }).success).toBe(false);
	});
	test("a reference carries no email or name", () => {
		for (const extra of [{ email: "dana@example.com" }, { name: "Dana Lee" }])
			for (const field of ["actor", "subject"])
				expect(
					AuditEvent.safeParse({ ...auditEvent, [field]: { ...person.subject, ...extra } }).success,
				).toBe(false);
	});
	test("differs from an outbox event, which may carry its idempotency key", () => {
		const event = { ...auditEvent, idempotencyKey: "key_1" };
		expect(OutboxEvent.safeParse(event).success).toBe(true);
		expect(AuditEvent.safeParse(event).success).toBe(false);
	});
});

describe("audit.list on the wire", () => {
	const { sig: _sig, ...base } = envelope;
	const read = {
		...base,
		commandId: null,
		seq: 0,
		expiresAt: new Date(Date.parse(time) + commandTtlMs("audit.list")).toISOString(),
		name: "audit.list" as const,
		params: required,
	};
	test("a signed command verifies as sent, defaults left out, and binds its parameters", async () => {
		const key = await generateSigningKeyPair();
		const signed = await signEnvelope(
			UnsignedEnvelope.parse({ ...read, kid: key.kid }),
			key.privateKey,
		);
		const received = parseFrame(JSON.stringify(signed)) as Command;
		// The defaults are not written into the signed parameters.
		expect(received.params).toEqual(required);
		const options = { environmentId: "env_test", now: new Date(time) };
		expect(await verifyEnvelope(received, [key], options)).toEqual({ ok: true });
		for (const params of [
			{ ...required, tenantId: "ws_2" },
			{ ...required, resourceId: "doc_one" },
			{ ...required, limit: 100 },
		])
			expect(await verifyEnvelope({ ...received, params }, [key], options)).toEqual({
				ok: false,
				code: "BAD_SIGNATURE",
			});
	});
	test("it has the read window and no sequence, and an unknown filter is a malformed frame", () => {
		const command = { ...read, sig: envelope.sig };
		expect(commandTtlMs("audit.list")).toBe(15_000);
		expect(Command.safeParse(command).success).toBe(true);
		expect(Command.safeParse({ ...command, seq: 1 }).success).toBe(false);
		expect(() =>
			parseFrame(JSON.stringify({ ...command, params: { ...required, actions: [] } })),
		).toThrow();
	});
	test("audit.read is a capability of its own and adds nothing else to a hello", () => {
		expect(Capability.options).toContain("audit.read");
		expect(Hello.safeParse({ ...hello, capabilities: ["audit.read"] }).success).toBe(true);
		expect(Hello.safeParse({ ...hello, capabilities: ["audit.list"] }).success).toBe(false);
	});
});
