import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	type CommandParams,
	commandSchemas,
	commandTtlMs,
	parseCommandResult,
} from "../src/commands.js";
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
const page = { events: [auditEvent], nextCursor: null, exhausted: true as const };
const partial = { events: [auditEvent], nextCursor: "c2VhbGVk", exhausted: false as const };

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
		["a resourceId of 128 code points", { resourceId: "r".repeat(128) }],
		["a cursor of 2,048 code points", { cursor: "c".repeat(2048) }],
		["a cursor with a supplementary code point", { cursor: "a😀" }],
	];
	test.each(accepted)("accepts %s", (_name, change) => {
		expect(schemas.params.safeParse({ ...required, ...change }).success).toBe(true);
	});
	const refused: [string, object][] = [
		["limit 0", { limit: 0 }],
		["limit 101", { limit: 101 }],
		["a fractional limit", { limit: 1.5 }],
		["an unknown order", { order: "newest" }],
		["a resourceId of 129 code points", { resourceId: "r".repeat(129) }],
		["an empty resourceId", { resourceId: "" }],
		["an authorizationId of 129 code points", { authorizationId: "a".repeat(129) }],
		["a cursor of 2,049 code points", { cursor: "c".repeat(2049) }],
		["an empty cursor", { cursor: "" }],
		["a cursor with an isolated high surrogate", { cursor: "a\ud800" }],
		["a cursor with an isolated low surrogate", { cursor: "a\udc00" }],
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
		for (const result of [
			page,
			example.result,
			{ ...page, events: [] },
			{ ...partial, events: [] },
		])
			expect(
				parseCommandResult("audit.list", example.params, JSON.parse(JSON.stringify(result))),
			).toEqual(result);
	});
	test("a page has exactly events, nextCursor and exhausted", () => {
		for (const field of ["events", "nextCursor", "exhausted"] as const) {
			const { [field]: _left, ...rest } = page;
			expect([field, schemas.result.safeParse(rest).success]).toEqual([field, false]);
		}
		for (const base of [page, partial])
			for (const extra of [{ total: 1 }, { count: 1 }, { scanned: 1 }])
				expect(schemas.result.safeParse({ ...base, ...extra }).success).toBe(false);
	});
	const inconsistent: [string, object][] = [
		["the last page with a cursor", { ...page, nextCursor: "c2VhbGVk" }],
		["the last page with an empty cursor", { ...page, nextCursor: "" }],
		["another page with a null cursor", { ...partial, nextCursor: null }],
		["another page with an empty cursor", { ...partial, nextCursor: "" }],
		[
			"an empty page that is not the last, with a null cursor",
			{ ...page, events: [], exhausted: false },
		],
		["a cursor with an isolated high surrogate", { ...partial, nextCursor: "a\ud800" }],
		["a cursor with an isolated low surrogate", { ...partial, nextCursor: "a\udc00" }],
		["an exhausted that is not a boolean", { ...page, exhausted: "true" }],
	];
	test.each(inconsistent)("refuses %s", (_name, result) => {
		expect(schemas.result.safeParse(result).success).toBe(false);
	});
	test("a page holds at most 100 events and a cursor that is valid in a request", () => {
		const events = (count: number) => Array.from({ length: count }, () => auditEvent);
		for (const base of [page, partial]) {
			expect(schemas.result.safeParse({ ...base, events: events(100) }).success).toBe(true);
			expect(schemas.result.safeParse({ ...base, events: events(101) }).success).toBe(false);
		}
		const cursor = (length: number) => ({ ...partial, nextCursor: "c".repeat(length) });
		expect(schemas.result.safeParse(cursor(2048)).success).toBe(true);
		expect(schemas.result.safeParse(cursor(2049)).success).toBe(false);
	});
	const refusal = (run: () => unknown): string => {
		try {
			run();
		} catch (error) {
			return (error as Error).message;
		}
		return "accepted";
	};
	test("a page has no more events than the request's limit", () => {
		const message = "Audit page larger than the requested limit";
		const params = { ...example.params, limit: 2 };
		for (const base of [page, partial]) {
			const parse = (count: number) =>
				parseCommandResult("audit.list", params, {
					...base,
					events: Array.from({ length: count }, () => auditEvent),
				});
			expect(parse(2).events).toHaveLength(2);
			expect(refusal(() => parse(3))).toBe(message);
		}
	});
	test("a request that leaves out limit and order gets up to 100 events", () => {
		// The parameters as sent, before parsing fills in the defaults.
		const params = required as CommandParams<"audit.list">;
		const events = (count: number) => Array.from({ length: count }, () => auditEvent);
		for (const base of [page, partial]) {
			const parse = (count: number) =>
				parseCommandResult("audit.list", params, { ...base, events: events(count) });
			expect(parse(100).events).toHaveLength(100);
			// The result schema's own bound of 100 refuses 101 events before the limit is compared.
			expect(() => parse(101)).toThrow(z.ZodError);
		}
	});
	test("a page that is not the last has another cursor than the request", () => {
		const message = "Audit page repeats the requested cursor";
		const params = { ...example.params, cursor: "abc" };
		for (const events of [[], [auditEvent]]) {
			const parse = (nextCursor: string) =>
				parseCommandResult("audit.list", params, { events, nextCursor, exhausted: false });
			expect(refusal(() => parse("abc"))).toBe(message);
			expect(parse("abd").nextCursor).toBe("abd");
		}
	});
	test("a page is refused when the context is not an audit.list request", () => {
		const { range: _range, ...withoutRange } = example.params;
		for (const params of [
			withoutRange,
			commandExamples["directory.getCustomer"].params,
			commandExamples["delegation.listGrants"].params,
			{},
			undefined,
		])
			for (const result of [page, partial, { ...page, events: [] }])
				expect(refusal(() => parseCommandResult("audit.list", params as never, result))).toBe(
					"Audit result without an audit.list request",
				);
	});
	describe("the requested scope", () => {
		const { resourceId: _filter, ...unfiltered } = example.params;
		const filtered = { ...unfiltered, resourceId: auditEvent.resourceId };
		const parse = (params: typeof unfiltered & { resourceId?: string }, events: object[]) =>
			parseCommandResult("audit.list", params, { ...page, events });
		const other = { ...auditEvent, resourceId: "another_resource" };
		const message = "Audit event outside the requested scope";
		test("without a filter, a page may name several resources", () => {
			expect(parse(unfiltered, [auditEvent, other]).events).toEqual([auditEvent, other]);
		});
		test("with a filter, a page of that resource is accepted", () => {
			expect(parse(filtered, [auditEvent, auditEvent]).events).toHaveLength(2);
		});
		test("another tenant, resource type or filtered resource is refused, without naming it", () => {
			for (const params of [unfiltered, filtered]) {
				expect(refusal(() => parse(params, [{ ...auditEvent, tenantId: "ws_2" }]))).toBe(message);
				expect(refusal(() => parse(params, [{ ...auditEvent, resourceType: "folder" }]))).toBe(
					message,
				);
			}
			expect(refusal(() => parse(filtered, [other]))).toBe(message);
		});
		test("one event outside the scope refuses the whole page", () => {
			const events = [auditEvent, auditEvent, { ...auditEvent, tenantId: "ws_2" }];
			expect(refusal(() => parse(unfiltered, events))).toBe(message);
		});
		test("a move out of the requested tenant is in scope", () => {
			const moved = {
				...auditEvent,
				action: "resource.moved",
				tenantId: "ws_1",
				fromTenantId: "ws_1",
				toTenantId: "ws_2",
			};
			expect(parse(unfiltered, [moved]).events).toHaveLength(1);
		});
		test("an empty page is in scope", () => {
			expect(parse(filtered, []).events).toEqual([]);
		});
	});
	test("a full page with every ID at its limit fits one frame", () => {
		// A control character is one character to the schema and six bytes in JSON. This is not the
		// largest page the schema accepts: a timestamp may have any number of fractional digits. The
		// connector will enforce its own page budget of 512 KiB, in a later pull request.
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
	test("IDs are counted in Unicode code points, not UTF-16 units", () => {
		// 65 of these are 130 UTF-16 units, over the bound Sharing applies. The connector enforces it.
		for (const [count, accepted] of [
			[65, true],
			[129, false],
		] as const) {
			const resourceId = "😀".repeat(count);
			expect(AuditEvent.safeParse({ ...auditEvent, resourceId }).success).toBe(accepted);
			expect(schemas.params.safeParse({ ...required, resourceId }).success).toBe(accepted);
		}
	});
	test("its ID has the format of a delivery ID", () => {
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
	test("a cursor accepted in a result is valid in a request and can be signed", async () => {
		const key = await generateSigningKeyPair();
		for (const nextCursor of ["c", "c".repeat(2048), "😀".repeat(2048)]) {
			const frame = parseFrame(
				JSON.stringify({
					type: "command.result",
					v: 1,
					envelopeId: "cmd_1",
					ok: true,
					result: { events: [], nextCursor, exhausted: false },
				}),
			) as { result: unknown };
			const answer = parseCommandResult("audit.list", schemas.params.parse(required), frame.result);
			const params = { ...required, cursor: answer.nextCursor };
			const signed = await signEnvelope(
				UnsignedEnvelope.parse({ ...read, params, kid: key.kid }),
				key.privateKey,
			);
			const received = parseFrame(JSON.stringify(signed)) as Command;
			expect(received.params).toEqual(params);
			const options = { environmentId: "env_test", now: new Date(time) };
			expect(await verifyEnvelope(received, [key], options)).toEqual({ ok: true });
		}
	});
	test("a command ID is a malformed frame, on this read only", async () => {
		const command = { ...read, sig: envelope.sig };
		const parsed = Command.safeParse({ ...command, commandId: "cmd_1" });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([["commandId"]]);
		const key = await generateSigningKeyPair();
		// `UnsignedEnvelope` does not apply the check, so such an envelope can be signed.
		const sign = (commandId: string | null) =>
			signEnvelope(UnsignedEnvelope.parse({ ...read, commandId, kid: key.kid }), key.privateKey);
		expect(parseFrame(JSON.stringify(await sign(null)))).toMatchObject({ name: "audit.list" });
		const signed = await sign("cmd_1");
		expect(() => parseFrame(JSON.stringify(signed))).toThrow("This read has no command ID");
		expect(
			Command.safeParse({
				...command,
				commandId: "cmd_1",
				name: "directory.getCustomer",
				params: { tenantId: "ws_1" },
			}).success,
		).toBe(true);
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
