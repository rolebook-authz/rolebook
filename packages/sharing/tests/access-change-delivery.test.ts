import { describe, expect, test } from "bun:test";
import {
	ACCESS_CHANGE_ACTIONS,
	accessChangeAction,
	accessChangeDeliveryId,
	captureAccessChangeEvent,
	validDeadLetterReason,
	validSubscriptionId,
} from "../src/index.js";

const event = {
	id: "audit-1",
	tenantId: "tenant-a",
	resourceType: "project",
	resourceId: "project-1",
	actor: { type: "user", id: "owner" },
	action: "member.granted",
	subject: { type: "user", id: "editor" },
	occurredAt: "2026-11-22T12:00:00.000Z",
};

describe("access-change events", () => {
	test("delivers exactly the seven access-change actions", () => {
		expect([...ACCESS_CHANGE_ACTIONS]).toEqual([
			"member.granted",
			"member.role_changed",
			"member.revoked",
			"member.left",
			"ownership.transferred",
			"invitation.issued",
			"invitation.consumed",
		]);
		for (const action of ACCESS_CHANGE_ACTIONS) expect(accessChangeAction(action)).toBe(action);
		for (const other of [
			"invitation.revoked",
			"resource.initialized",
			"resource.deleted",
			"resource.moved",
			1,
		])
			expect(accessChangeAction(other)).toBeUndefined();
	});

	test("only delivers a leave with the actor as subject", () => {
		const left = { ...event, action: "member.left" } as const;
		expect(captureAccessChangeEvent(left)).toBeUndefined();
		expect(captureAccessChangeEvent({ ...left, subject: event.actor })).toEqual({
			...left,
			subject: event.actor,
		});
	});

	test("captures only allow-listed fields", () => {
		const captured = captureAccessChangeEvent({
			...event,
			idempotencyKey: "secret-key",
			tokenDigest: "digest",
			lineageDirect: "[]",
			subject: { type: "user", id: "editor", email: "e@example.test" },
		});
		expect(captured).toEqual(event as never);
		expect(Object.isFrozen(captured)).toBe(true);
		expect(
			captureAccessChangeEvent({
				...event,
				subject: null,
				invitationId: "inv-1",
				fromTenantId: "tenant-a",
				toTenantId: "tenant-b",
			}),
		).toEqual({
			id: "audit-1",
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-1",
			actor: { type: "user", id: "owner" },
			action: "member.granted",
			invitationId: "inv-1",
			fromTenantId: "tenant-a",
			toTenantId: "tenant-b",
			occurredAt: "2026-11-22T12:00:00.000Z",
		});
		expect(
			captureAccessChangeEvent(Object.assign(Object.create(null) as object, event)),
		).toBeDefined();
	});

	test("reads each field once, so the value it checks is the value it copies", () => {
		const reads: Record<string, number> = {};
		const counted = (name: string, first: string, later: string) => ({
			get() {
				reads[name] = (reads[name] ?? 0) + 1;
				return reads[name] === 1 ? first : later;
			},
			enumerable: true,
		});
		const source = Object.defineProperties(
			{
				...event,
				actor: Object.defineProperties(
					{},
					{ type: counted("actorType", "user", ""), id: counted("actorId", "owner", "") },
				),
			},
			{ tenantId: counted("tenantId", "tenant-a", "tenant-b"), id: counted("id", "audit-1", "") },
		);
		const captured = captureAccessChangeEvent(source);
		expect(captured?.tenantId).toBe("tenant-a");
		expect(captured?.id).toBe("audit-1");
		expect(captured?.actor).toEqual({ type: "user", id: "owner" });
		expect(reads).toEqual({ tenantId: 1, id: 1, actorType: 1, actorId: 1 });
	});

	test("refuses anything malformed", () => {
		for (const bad of [
			null,
			[event],
			new Date(0),
			{ ...event, id: "" },
			{ ...event, id: "x".repeat(257) },
			{ ...event, tenantId: 1 },
			{ ...event, resourceType: "" },
			{ ...event, resourceId: "" },
			{ ...event, resourceId: "x".repeat(257) },
			{ ...event, action: "resource.deleted" },
			{ ...event, actor: { type: "user" } },
			{ ...event, actor: "user:owner" },
			{ ...event, subject: { id: "editor" } },
			{ ...event, invitationId: "" },
			{ ...event, fromTenantId: 3 },
			{ ...event, toTenantId: {} },
			{ ...event, occurredAt: 1 },
			{ ...event, occurredAt: "2026-11-22T12:00:00Z" },
			{ ...event, occurredAt: "2026-13-45T12:00:00.000Z" },
		])
			expect(captureAccessChangeEvent(bad)).toBeUndefined();
	});

	test("delivery IDs are stable and distinct per resource, tenant and type", async () => {
		const base = {
			resourceType: "project",
			tenantId: "tenant-a",
			resourceId: "p1",
			auditEventId: "e1",
		};
		const id = await accessChangeDeliveryId(base);
		expect(id).toMatch(/^evt_[0-9a-f]{32}$/);
		expect(await accessChangeDeliveryId({ ...base })).toBe(id);
		const others = await Promise.all([
			accessChangeDeliveryId({ ...base, resourceType: "folder" }),
			accessChangeDeliveryId({ ...base, tenantId: "tenant-b" }),
			accessChangeDeliveryId({ ...base, resourceId: "p2" }),
			accessChangeDeliveryId({ ...base, auditEventId: "e2" }),
		]);
		expect(new Set([id, ...others]).size).toBe(5);
	});

	test("subscription IDs and dead-letter reasons are bounded", () => {
		for (const value of ["a", "primary", "tenant-a.hooks_1", "x".repeat(64)])
			expect(validSubscriptionId(value)).toBe(true);
		for (const value of ["", "-a", "has space", "x".repeat(65), "a/b", 5])
			expect(validSubscriptionId(value)).toBe(false);
		expect(validDeadLetterReason("dead-lettered after 3 attempts: http-500")).toBe(true);
		for (const value of ["", "   ", "x".repeat(1025), "a\0b", 7])
			expect(validDeadLetterReason(value)).toBe(false);
	});
});
