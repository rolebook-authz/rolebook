import { expect, test } from "bun:test";
import { encodeRequestBody, reviveResult, toWireJson } from "../src/index.js";

const at = new Date("2025-01-01T00:00:00.000Z");
const later = new Date("2025-02-01T00:00:00.000Z");

test("toWireJson copies dates, arrays, and plain objects", () => {
	expect(toWireJson(at)).toBe(at.toISOString());
	expect(toWireJson(new Date(Number.NaN))).toBe("Invalid Date");
	expect(toWireJson(1)).toBe(1);
	expect(toWireJson("x")).toBe("x");
	expect(toWireJson(null)).toBeNull();
	expect(toWireJson(true)).toBe(true);
	expect(toWireJson({ nested: [at, { flag: false }], empty: null })).toEqual({
		nested: [at.toISOString(), { flag: false }],
		empty: null,
	});
});

test("encodeRequestBody wraps execute commands", () => {
	expect(encodeRequestBody("sharing.authorize", { action: "read" })).toBe(
		JSON.stringify({ action: "read" }),
	);
	expect(encodeRequestBody("sharing.execute", { kind: "grantRole", expiresAt: at })).toBe(
		JSON.stringify({ command: { kind: "grantRole", expiresAt: at.toISOString() } }),
	);
});

test("encodeRequestBody lifts a precondition beside the conditional command", () => {
	expect(
		encodeRequestBody("sharing.executeIfUnchanged", {
			kind: "grantRole",
			expiresAt: at,
			expectedSharingRevision: "4",
		}),
	).toBe(
		JSON.stringify({
			command: { kind: "grantRole", expiresAt: at.toISOString() },
			expectedSharingRevision: "4",
		}),
	);
	// Without a precondition to lift, none is sent, and the server refuses the request.
	expect(encodeRequestBody("sharing.executeIfUnchanged", { kind: "revokeMember" })).toBe(
		JSON.stringify({ command: { kind: "revokeMember" } }),
	);
	expect(encodeRequestBody("sharing.executeIfUnchanged", null)).toBe(
		JSON.stringify({ command: null }),
	);
});

test("reviveResult restores the documented dates", () => {
	const unchanged = { allowed: true, code: "ALLOWED" };
	expect(reviveResult("sharing.authorize", unchanged)).toBe(unchanged);
	expect(reviveResult("sharing.permissions", unchanged)).toBe(unchanged);
	expect(reviveResult("sharing.listAccessible", unchanged)).toBe(unchanged);
	expect(reviveResult("sharing.execute", unchanged)).toBe(unchanged);
	const denied = { ok: false, code: "NOT_FOUND_OR_DENIED" };
	expect(reviveResult("sharing.describeAccess", denied)).toBe(denied);
	expect(reviveResult("sharing.auditHistory", denied)).toBe(denied);

	const described = reviveResult("sharing.describeAccess", {
		ok: true,
		code: "DESCRIBED",
		access: {
			resource: { type: "project", id: "project_1" },
			sharingRevision: "1",
			owner: {
				subject: { type: "user", id: "owner" },
				createdAt: at.toISOString(),
				createdBy: { type: "user", id: "owner" },
			},
			members: [
				{
					subject: { type: "user", id: "editor" },
					role: "editor",
					createdAt: at.toISOString(),
					createdBy: { type: "user", id: "owner" },
					expiresAt: later.toISOString(),
				},
				{
					subject: { type: "user", id: "viewer" },
					role: "viewer",
					createdAt: at.toISOString(),
					createdBy: { type: "user", id: "owner" },
				},
			],
			invitations: [
				{
					id: "inv_1",
					recipient: { type: "subject", subject: { type: "user", id: "invitee" } },
					role: "viewer",
					expiresAt: later.toISOString(),
					membershipExpiresAt: later.toISOString(),
					createdAt: at.toISOString(),
					createdBy: { type: "user", id: "owner" },
				},
				{
					id: "inv_2",
					recipient: { type: "email", email: "invitee@example.test" },
					role: "viewer",
					expiresAt: later.toISOString(),
					createdAt: at.toISOString(),
					createdBy: { type: "user", id: "owner" },
				},
			],
		},
	}) as {
		access: {
			owner: { createdAt: Date };
			members: { expiresAt?: Date; createdAt: Date }[];
			invitations: { expiresAt: Date; membershipExpiresAt?: Date; createdAt: Date }[];
		};
	};
	expect(described.access.owner.createdAt).toBeInstanceOf(Date);
	expect(described.access.owner.createdAt.getTime()).toBe(at.getTime());
	expect(described.access.members[0]?.expiresAt?.getTime()).toBe(later.getTime());
	expect(Object.hasOwn(described.access.members[1] ?? {}, "expiresAt")).toBe(false);
	expect(described.access.invitations[0]?.membershipExpiresAt?.getTime()).toBe(later.getTime());
	expect(Object.hasOwn(described.access.invitations[1] ?? {}, "membershipExpiresAt")).toBe(false);
	expect(described.access.invitations[0]?.createdAt.getTime()).toBe(at.getTime());

	const history = reviveResult("sharing.auditHistory", {
		ok: true,
		code: "LISTED",
		page: {
			resource: { type: "project", id: "project_1" },
			events: [
				{
					id: "event_1",
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: { type: "user", id: "owner" },
					action: "member.granted",
					occurredAt: at.toISOString(),
				},
			],
			exhausted: true,
		},
	}) as { page: { events: { occurredAt: Date }[] } };
	expect(history.page.events[0]?.occurredAt.getTime()).toBe(at.getTime());

	expect(() =>
		reviveResult("sharing.describeAccess", {
			ok: true,
			code: "DESCRIBED",
			access: {
				resource: { type: "project", id: "project_1" },
				sharingRevision: "1",
				owner: {
					subject: { type: "user", id: "owner" },
					createdAt: "nope",
					createdBy: { type: "user", id: "owner" },
				},
				members: [],
			},
		}),
	).toThrow(new TypeError("Invalid date in sharing response"));
});

test("grant listing revives only documented fields and copies every ref", () => {
	const ref = { type: "user", id: "u", extra: 1 };
	const row = {
		id: "g",
		issuer: ref,
		delegate: ref,
		representedSubject: ref,
		revision: 1,
		expiresAt: 2,
		status: "active",
		extra: 2,
	};
	const result = reviveResult("sharing.delegated.listGrants", {
		ok: true,
		grants: [row],
		nextCursor: "c",
		extra: 3,
	});
	ref.id = "changed";
	const expected = { type: "user", id: "u" };
	expect(result).toEqual({
		ok: true,
		nextCursor: "c",
		grants: [
			{
				id: "g",
				issuer: expected,
				delegate: expected,
				representedSubject: expected,
				revision: 1,
				expiresAt: 2,
				status: "active",
			},
		],
	});
});
