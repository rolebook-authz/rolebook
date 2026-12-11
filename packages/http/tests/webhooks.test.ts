import { describe, expect, test } from "bun:test";
import {
	DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
	serializeAccessChangeWebhook,
	signAccessChangeWebhook,
	timingSafeEqualBytes,
	verifyAccessChangeWebhook,
	WEBHOOK_ID_HEADER,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "../src/webhooks.js";

const SECRET = "test-secret-0123456789abcdefghijklmnop";
const OTHER_SECRET = "other-secret-0123456789abcdefghijklmn";
const ID = "evt_0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const TIMESTAMP = Math.floor(NOW / 1000);

const event = {
	id: "audit-1",
	tenantId: "tenant-a",
	resourceType: "project",
	resourceId: "project-1",
	actor: { type: "user", id: "owner" },
	action: "invitation.issued",
	subject: { type: "user", id: "invitee" },
	invitationId: "inv-1",
	occurredAt: "2026-11-22T11:59:59.000Z",
} as const;

async function signed(body: string, secret = SECRET, timestamp = TIMESTAMP) {
	const signature = await signAccessChangeWebhook({ secret, id: ID, timestamp, body });
	return {
		[WEBHOOK_ID_HEADER]: ID,
		[WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
		[WEBHOOK_SIGNATURE_HEADER]: signature,
	};
}

describe("access-change webhook body", () => {
	test("is the allow-listed wire event in a fixed order, identical on every call", () => {
		const body = serializeAccessChangeWebhook({ id: ID, environmentId: "production", event });
		expect(body).toBe(serializeAccessChangeWebhook({ id: ID, environmentId: "production", event }));
		expect(JSON.parse(body)).toEqual({
			id: ID,
			type: "invitation.issued",
			environmentId: "production",
			event: {
				id: "audit-1",
				tenantId: "tenant-a",
				resourceType: "project",
				resourceId: "project-1",
				actor: { type: "user", id: "owner" },
				action: "invitation.issued",
				subject: { type: "user", id: "invitee" },
				invitationId: "inv-1",
				occurredAt: "2026-11-22T11:59:59.000Z",
			},
		});
	});

	test("never carries an invitation token, idempotency key or any field outside the allow-list", () => {
		const secretToken = "rbk1_SECRET_INVITATION_TOKEN_VALUE";
		const body = serializeAccessChangeWebhook({
			id: ID,
			environmentId: "production",
			event: {
				...event,
				token: secretToken,
				tokenDigest: "digest-value",
				idempotencyKey: "idem-key-value",
				lineageDirect: "[]",
				lineageWitness: "{}",
				incarnationId: "incarnation-value",
				policy: { internal: true },
				actor: { type: "user", id: "owner", email: "owner@example.test" },
			},
		});
		for (const leaked of [
			secretToken,
			"digest-value",
			"idem-key-value",
			"lineage",
			"incarnation",
			"policy",
			"owner@example.test",
		])
			expect(body).not.toContain(leaked);
		const parsed = JSON.parse(body) as { event: Record<string, unknown> };
		const allowed = new Set([
			"id",
			"tenantId",
			"resourceType",
			"resourceId",
			"actor",
			"action",
			"subject",
			"invitationId",
			"fromTenantId",
			"toTenantId",
			"occurredAt",
		]);
		expect(Object.keys(parsed).sort()).toEqual(["environmentId", "event", "id", "type"]);
		for (const key of Object.keys(parsed.event)) expect(allowed.has(key)).toBe(true);
		expect(Object.keys(parsed.event.actor as object).sort()).toEqual(["id", "type"]);
	});

	test("refuses actions that are not access changes and malformed input", () => {
		expect(() =>
			serializeAccessChangeWebhook({
				id: ID,
				environmentId: "production",
				event: { ...event, action: "resource.deleted" },
			}),
		).toThrow(TypeError);
		expect(() =>
			serializeAccessChangeWebhook({ id: "not-an-id", environmentId: "production", event }),
		).toThrow(TypeError);
		expect(() =>
			serializeAccessChangeWebhook({ id: ID, environmentId: " spaced ", event }),
		).toThrow(TypeError);
		for (const bad of [
			{ ...event, occurredAt: "yesterday" },
			{ ...event, actor: { type: "user" } },
			{ ...event, subject: { type: "user", id: "" } },
			{ ...event, subject: "user:invitee" },
			{ ...event, invitationId: 7 },
			{ ...event, tenantId: "t".repeat(129) },
			new (class Event {
				readonly id = "audit-1";
			})(),
			[event],
			null,
		])
			expect(() =>
				serializeAccessChangeWebhook({ id: ID, environmentId: "production", event: bad }),
			).toThrow(TypeError);
		const nullPrototype = Object.assign(Object.create(null) as object, event, {
			subject: null,
			invitationId: null,
			fromTenantId: "tenant-a",
			toTenantId: "tenant-b",
		});
		expect(
			JSON.parse(
				serializeAccessChangeWebhook({ id: ID, environmentId: "production", event: nullPrototype }),
			).event,
		).toEqual({
			id: "audit-1",
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-1",
			actor: { type: "user", id: "owner" },
			action: "invitation.issued",
			fromTenantId: "tenant-a",
			toTenantId: "tenant-b",
			occurredAt: "2026-11-22T11:59:59.000Z",
		});
	});
});

describe("access-change webhook verification", () => {
	const body = serializeAccessChangeWebhook({ id: ID, environmentId: "production", event });
	const now = () => NOW;

	test("member.left requires the same actor and subject and survives signed delivery", async () => {
		const { invitationId: _invitationId, ...base } = event;
		const left = { ...base, action: "member.left" } as const;
		const serialize = (subject: typeof event.actor | typeof event.subject) =>
			serializeAccessChangeWebhook({
				id: ID,
				environmentId: "production",
				event: { ...left, subject },
			});
		expect(() => serialize(event.subject)).toThrow(TypeError);
		const payload = serialize(event.actor);
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(payload),
				body: payload,
				now,
			}),
		).toMatchObject({
			ok: true,
			webhook: { type: "member.left", event: { actor: event.actor, subject: event.actor } },
		});
	});

	test("accepts a valid signature and returns the allow-listed body", async () => {
		const result = await verifyAccessChangeWebhook({
			secret: SECRET,
			headers: await signed(body),
			body,
			now,
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.id).toBe(ID);
		expect(result.timestamp).toBe(TIMESTAMP);
		expect(result.webhook.event.invitationId).toBe("inv-1");
	});

	test("accepts a Headers object and a rotated secret list", async () => {
		const headers = new Headers(await signed(body));
		const result = await verifyAccessChangeWebhook({
			secret: [OTHER_SECRET, SECRET],
			headers,
			body,
			now,
		});
		expect(result.ok).toBe(true);
	});

	test("rejects a wrong secret", async () => {
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(body, OTHER_SECRET),
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "invalid-signature" });
	});

	test("rejects a tampered body", async () => {
		const headers = await signed(body);
		const tampered = body.replace('"user","id":"invitee"', '"user","id":"mallory"');
		expect(tampered).not.toBe(body);
		expect(
			await verifyAccessChangeWebhook({ secret: SECRET, headers, body: tampered, now }),
		).toEqual({
			ok: false,
			reason: "invalid-signature",
		});
	});

	test("rejects a tampered ID or timestamp header", async () => {
		const headers = await signed(body);
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: { ...headers, [WEBHOOK_ID_HEADER]: "evt_ffffffffffffffffffffffffffffffff" },
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "invalid-signature" });
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: { ...headers, [WEBHOOK_TIMESTAMP_HEADER]: String(TIMESTAMP - 1) },
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "invalid-signature" });
	});

	test("rejects a stale or future timestamp even with a valid signature", async () => {
		const old = TIMESTAMP - DEFAULT_WEBHOOK_TOLERANCE_SECONDS - 1;
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(body, SECRET, old),
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "stale-timestamp" });
		const future = TIMESTAMP + DEFAULT_WEBHOOK_TOLERANCE_SECONDS + 1;
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(body, SECRET, future),
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "stale-timestamp" });
		expect(
			(
				await verifyAccessChangeWebhook({
					secret: SECRET,
					headers: await signed(body, SECRET, old),
					body,
					now,
					toleranceSeconds: 3600,
				})
			).ok,
		).toBe(true);
	});

	test("rejects missing and malformed headers and bodies", async () => {
		const headers = await signed(body);
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: { [WEBHOOK_ID_HEADER]: ID },
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "missing-header" });
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: { ...headers, [WEBHOOK_SIGNATURE_HEADER]: "sha256=abc" },
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-header" });
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: { ...headers, [WEBHOOK_TIMESTAMP_HEADER]: "soon" },
				body,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-header" });
		const notJson = "not json";
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(notJson),
				body: notJson,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
		const otherId = JSON.stringify({
			...JSON.parse(body),
			id: "evt_ffffffffffffffffffffffffffffffff",
		});
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(otherId),
				body: otherId,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
		const huge = "x".repeat(70_000);
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(huge),
				body: huge,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
	});

	test("reads the body once, so the event returned is the one whose signature was checked", async () => {
		const other = serializeAccessChangeWebhook({
			id: ID,
			environmentId: "production",
			event: { ...event, subject: { type: "user", id: "intruder" } },
		});
		let reads = 0;
		const input = {
			secret: SECRET,
			headers: await signed(body),
			now,
			get body() {
				reads += 1;
				// A mutable options object: the first read is the signed body, later reads another.
				return reads === 1 ? body : other;
			},
		};
		const result = await verifyAccessChangeWebhook(input);
		expect(reads).toBe(1);
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.webhook.event.subject?.id).toBe("invitee");
	});

	test("verifies the raw bytes: strict UTF-8, size checked before decoding", async () => {
		const bytes = new TextEncoder().encode(body);
		const headers = await signed(body);
		const ok = await verifyAccessChangeWebhook({ secret: SECRET, headers, body: bytes, now });
		expect(ok.ok).toBe(true);
		// The bytes are copied: changing the caller's buffer afterwards changes nothing.
		const copy = new Uint8Array(bytes);
		const pending = verifyAccessChangeWebhook({ secret: SECRET, headers, body: copy, now });
		copy.fill(0x20);
		expect((await pending).ok).toBe(true);
		const invalid = new Uint8Array([...bytes.subarray(0, 10), 0xff, ...bytes.subarray(10)]);
		expect(
			await verifyAccessChangeWebhook({ secret: SECRET, headers, body: invalid, now }),
		).toEqual({ ok: false, reason: "malformed-body" });
		// A byte-order mark is kept, so it is part of what was signed, and the body is not JSON.
		const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]);
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(`\ufeff${body}`),
				body: marked,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers,
				body: new Uint8Array(64 * 1024 + 1),
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
	});

	test("rejects a signed body whose environment ID is not printable ASCII", async () => {
		const spaced = body.replace('"environmentId":"production"', '"environmentId":"pro duction"');
		expect(
			await verifyAccessChangeWebhook({
				secret: SECRET,
				headers: await signed(spaced),
				body: spaced,
				now,
			}),
		).toEqual({ ok: false, reason: "malformed-body" });
	});

	test("refuses a clock that is not a finite number instead of passing every timestamp", async () => {
		const headers = await signed(body, SECRET, 0);
		for (const reading of [Number.NaN, Number.POSITIVE_INFINITY, "now" as unknown as number])
			await expect(
				verifyAccessChangeWebhook({ secret: SECRET, headers, body, now: () => reading }),
			).rejects.toThrow(TypeError);
	});

	test("refuses weak secrets and bad options instead of verifying", async () => {
		const headers = await signed(body);
		await expect(
			verifyAccessChangeWebhook({ secret: "short", headers, body, now }),
		).rejects.toThrow(TypeError);
		await expect(verifyAccessChangeWebhook({ secret: [], headers, body, now })).rejects.toThrow(
			TypeError,
		);
		await expect(
			verifyAccessChangeWebhook({ secret: SECRET, headers, body, now, toleranceSeconds: 0 }),
		).rejects.toThrow(RangeError);
		await expect(
			verifyAccessChangeWebhook({ secret: SECRET, headers, body: 1 as unknown as string, now }),
		).rejects.toThrow(TypeError);
		await expect(
			signAccessChangeWebhook({ secret: "short", id: ID, timestamp: TIMESTAMP, body }),
		).rejects.toThrow(TypeError);
		await expect(
			signAccessChangeWebhook({ secret: SECRET, id: ID, timestamp: -1, body }),
		).rejects.toThrow(TypeError);
	});

	test("compares in constant time over equal lengths", () => {
		expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
		expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
		expect(timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1]))).toBe(false);
	});
});
