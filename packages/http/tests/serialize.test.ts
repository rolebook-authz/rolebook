import { expect, test } from "bun:test";
import { serializeResult } from "../src/index.js";

const at = new Date("2025-01-01T00:00:00.000Z");
const later = new Date("2025-02-01T00:00:00.000Z");
const membership = new Date("2025-03-01T00:00:00.000Z");
const owner = { type: "user", id: "owner", extra: true };
const editor = { type: "user", id: "editor" };
const project = { type: "project", id: "project_1", snapshot: { visibility: "private" } };

function nestedObjects(value: unknown, found: object[] = []): object[] {
	if (value !== null && typeof value === "object") {
		found.push(value);
		for (const item of Object.values(value)) nestedObjects(item, found);
	}
	return found;
}

test("authorize copies allowed and code only", () => {
	const result = {
		allowed: true,
		code: "ALLOWED",
		decision: { allowed: true, reason: "policy", matched: { role: "owner" } },
		extra: 1,
	};
	expect(serializeResult("sharing.authorize", result, {})).toEqual({
		allowed: true,
		code: "ALLOWED",
	});
	expect(
		serializeResult("sharing.authorize", { allowed: false, code: "FORBIDDEN", decision: {} }, {}),
	).toEqual({
		allowed: false,
		code: "FORBIDDEN",
	});
});

test("permissions reduces decisions to allowed", () => {
	const allowed = { read: true, manage_members: false };
	const decisions = {
		read: { allowed: true, reason: "role", matched: { role: "editor" } },
		manage_members: { allowed: false, reason: "none", matched: null },
	};
	expect(
		serializeResult(
			"sharing.permissions",
			{
				ok: true,
				code: "EVALUATED",
				permissions: { resource: project, sharingRevision: "4", allowed, decisions, extra: true },
				extra: true,
			},
			{},
		),
	).toEqual({
		ok: true,
		code: "EVALUATED",
		permissions: {
			resource: { type: "project", id: "project_1" },
			sharingRevision: "4",
			allowed: { read: true, manage_members: false },
			decisions: { read: { allowed: true }, manage_members: { allowed: false } },
		},
	});
	expect(
		serializeResult(
			"sharing.permissions",
			{ ok: false, code: "NOT_FOUND_OR_DENIED", extra: 1 },
			{},
		),
	).toEqual({
		ok: false,
		code: "NOT_FOUND_OR_DENIED",
	});
});

test("describeAccess rebuilds the allow-list and shares no objects", () => {
	const access = {
		resource: project,
		sharingRevision: "5",
		owner: { subject: owner, createdAt: at, createdBy: owner, tokenDigest: "hidden" },
		members: [
			{
				subject: editor,
				role: "editor",
				createdAt: at,
				createdBy: owner,
				expiresAt: later,
				unknown: 1,
			},
			{ subject: { type: "user", id: "viewer" }, role: "viewer", createdAt: at, createdBy: owner },
		],
		invitations: [
			{
				id: "inv_1",
				recipient: { type: "subject", subject: { type: "user", id: "invitee", extra: true } },
				role: "viewer",
				expiresAt: later,
				membershipExpiresAt: membership,
				createdAt: at,
				createdBy: owner,
				tokenDigest: "digest",
			},
			{
				id: "inv_2",
				recipient: { type: "email", email: "invitee@example.test", extra: true },
				role: "viewer",
				expiresAt: later,
				createdAt: at,
				createdBy: owner,
				tokenDigest: "digest",
			},
		],
		unknown: true,
	};
	const result = { ok: true, code: "DESCRIBED", access, extra: true };
	const output = serializeResult("sharing.describeAccess", result, {});
	expect(output).toEqual({
		ok: true,
		code: "DESCRIBED",
		access: {
			resource: { type: "project", id: "project_1" },
			sharingRevision: "5",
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
					membershipExpiresAt: membership.toISOString(),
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
	});
	for (const item of nestedObjects(output)) expect(item).not.toBe(result);
	for (const item of nestedObjects(output)) {
		for (const source of nestedObjects(result)) expect(item).not.toBe(source);
	}
	const hidden = serializeResult(
		"sharing.describeAccess",
		{
			ok: true,
			code: "DESCRIBED",
			access: { ...access, invitations: undefined },
		},
		{},
	) as { access: Record<string, unknown> };
	expect(Object.hasOwn(hidden.access, "invitations")).toBe(false);
	expect(
		serializeResult(
			"sharing.describeAccess",
			{ ok: false, code: "NOT_FOUND_OR_DENIED", extra: 1 },
			{},
		),
	).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
});

test("listAccessible drops snapshots", () => {
	expect(
		serializeResult(
			"sharing.listAccessible",
			{
				resources: [{ resource: project, snapshot: { visibility: "private" }, extra: 1 }],
				nextCursor: "cursor",
				exhausted: false,
				extra: true,
			},
			{},
		),
	).toEqual({
		resources: [{ resource: { type: "project", id: "project_1" } }],
		nextCursor: "cursor",
		exhausted: false,
	});
	expect(serializeResult("sharing.listAccessible", { resources: [], exhausted: true }, {})).toEqual(
		{ resources: [], exhausted: true },
	);
});

test("auditHistory drops idempotency keys and shares no objects", () => {
	const page = {
		resource: project,
		events: [
			{
				id: "event_1",
				tenantId: "tenant_a",
				resourceType: "project",
				resourceId: "project_1",
				actor: owner,
				action: "member.granted",
				subject: editor,
				invitationId: "inv_1",
				fromTenantId: "tenant_a",
				toTenantId: "tenant_b",
				occurredAt: at,
				idempotencyKey: "k-1",
				extra: true,
			},
			{
				id: "event_2",
				tenantId: "tenant_a",
				resourceType: "project",
				resourceId: "project_1",
				actor: owner,
				action: "resource.initialized",
				occurredAt: later,
				idempotencyKey: "resource.initialized",
			},
		],
		nextCursor: "cursor",
		exhausted: false,
	};
	const result = { ok: true, code: "LISTED", page, extra: true };
	const output = serializeResult("sharing.auditHistory", result, {});
	expect(output).toEqual({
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
					subject: { type: "user", id: "editor" },
					invitationId: "inv_1",
					fromTenantId: "tenant_a",
					toTenantId: "tenant_b",
					occurredAt: at.toISOString(),
				},
				{
					id: "event_2",
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: { type: "user", id: "owner" },
					action: "resource.initialized",
					occurredAt: later.toISOString(),
				},
			],
			nextCursor: "cursor",
			exhausted: false,
		},
	});
	for (const item of nestedObjects(output)) {
		for (const source of nestedObjects(result)) expect(item).not.toBe(source);
	}
	expect(
		serializeResult("sharing.auditHistory", { ok: false, code: "NOT_FOUND_OR_DENIED" }, {}),
	).toEqual({
		ok: false,
		code: "NOT_FOUND_OR_DENIED",
	});
});

test("execute sends an invitation token only for an applied issue", () => {
	const invitation = { id: "inv_1", token: "secret", tokenDigest: "digest" };
	const issued = { kind: "issueInvitation", resource: project };
	expect(
		serializeResult(
			"sharing.execute",
			{ ok: true, code: "APPLIED", sharingRevision: "2", invitation, extra: true },
			{ command: issued },
		),
	).toEqual({
		ok: true,
		code: "APPLIED",
		sharingRevision: "2",
		invitation: { id: "inv_1", token: "secret" },
	});
	const granted = serializeResult(
		"sharing.execute",
		{ ok: true, code: "APPLIED", sharingRevision: "3", invitation },
		{ command: { kind: "grantRole" } },
	);
	expect(granted).toEqual({ ok: true, code: "APPLIED", sharingRevision: "3" });
	const replay = serializeResult(
		"sharing.execute",
		{ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2", invitation },
		{ command: issued },
	);
	expect(replay).toEqual({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" });
	expect(
		serializeResult(
			"sharing.execute",
			{ ok: false, code: "CONFLICT", invitation },
			{ command: issued },
		),
	).toEqual({ ok: false, code: "CONFLICT" });
	const output = serializeResult(
		"sharing.execute",
		{ ok: true, code: "APPLIED", sharingRevision: "2", invitation },
		{ command: issued },
	);
	for (const item of nestedObjects(output)) expect(item).not.toBe(invitation);
});

test("the inherited description preserves the strict v1 description and revives inherited expiry", async () => {
	const { reviveResult, isValidResult } = await import("../src/index.js");
	const direct = {
		resource: project,
		sharingRevision: "5",
		owner: { subject: owner, createdAt: at, createdBy: owner },
		members: [],
	};
	const inherited = [
		{
			from: project,
			depth: 1,
			subject: editor,
			role: "viewer",
			expiresAt: later,
			roleUnavailable: true,
		},
	];
	const input = { ok: true, code: "DESCRIBED", access: { ...direct, inherited } };
	const legacy = serializeResult("sharing.describeAccess", input, {});
	const wire = serializeResult("sharing.describeInheritedAccess", input, {});
	expect(wire).toMatchObject({
		access: {
			direct: (legacy as { access: unknown }).access,
			inherited: [{ expiresAt: later.toISOString() }],
		},
	});
	expect(isValidResult("sharing.describeInheritedAccess", wire)).toBe(true);
	expect(reviveResult("sharing.describeInheritedAccess", wire)).toMatchObject({
		access: { inherited: [{ expiresAt: later }] },
	});
	expect(
		serializeResult(
			"sharing.describeInheritedAccess",
			{ ok: false, code: "NOT_FOUND_OR_DENIED" },
			{},
		),
	).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	expect(
		serializeResult(
			"sharing.describeInheritedAccess",
			{ ...input, access: { ...direct, inherited: Array(4097).fill(inherited[0]) } },
			{},
		),
	).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	const row = { ...inherited[0], expiresAt: later.toISOString(), privateField: true };
	const dirty = {
		ok: true,
		code: "DESCRIBED",
		privateField: true,
		access: { direct: (legacy as { access: unknown }).access, inherited: [row] },
	};
	const revived = reviveResult("sharing.describeInheritedAccess", dirty) as {
		access: { inherited: typeof inherited };
	};
	expect(revived).not.toHaveProperty("privateField");
	expect(revived.access.inherited[0]).not.toHaveProperty("privateField");
	expect(revived.access.inherited[0]?.subject).not.toBe(row.subject);
	expect(revived.access.inherited[0]?.from).not.toBe(row.from);
	const member = { subject: editor, role: "viewer", createdAt: at, createdBy: owner };
	expect(
		serializeResult(
			"sharing.describeInheritedAccess",
			{ ...input, access: { ...direct, members: Array(4097).fill(member), inherited } },
			{},
		),
	).toMatchObject({ ok: true });
});

test("the details description adds direct roleUnavailable flags the older operations omit", async () => {
	const { reviveResult, isValidResult } = await import("../src/index.js");
	const input = {
		ok: true,
		code: "DESCRIBED",
		access: {
			resource: project,
			sharingRevision: "5",
			owner: { subject: owner, createdAt: at, createdBy: owner },
			members: [
				{ subject: editor, role: "editor", createdAt: at, createdBy: owner },
				{
					subject: { type: "user", id: "viewer" },
					role: "legacy",
					roleUnavailable: true,
					createdAt: at,
					createdBy: owner,
					expiresAt: later,
				},
			],
			invitations: [
				{
					id: "inv_1",
					recipient: { type: "email", email: "invitee@example.test" },
					role: "legacy",
					roleUnavailable: true,
					expiresAt: later,
					createdAt: at,
					createdBy: owner,
				},
			],
			inherited: [
				{ from: project, depth: 1, subject: editor, role: "viewer", roleUnavailable: true },
			],
		},
	};
	const details = serializeResult("sharing.describeAccessDetails", input, {}) as {
		access: {
			direct: {
				members: readonly Record<string, unknown>[];
				invitations: readonly Record<string, unknown>[];
			};
			inherited: readonly Record<string, unknown>[];
		};
	};
	expect(isValidResult("sharing.describeAccessDetails", details)).toBe(true);
	expect(details.access.direct.members[0]).not.toHaveProperty("roleUnavailable");
	expect(details.access.direct.members[1]).toMatchObject({ roleUnavailable: true });
	expect(details.access.direct.invitations[0]).toMatchObject({ roleUnavailable: true });
	expect(details.access.inherited[0]).toMatchObject({ roleUnavailable: true });
	// The frozen v1 payloads omit the direct flags even though the library provides them.
	for (const operation of ["sharing.describeAccess", "sharing.describeInheritedAccess"] as const) {
		const wire = serializeResult(operation, input, {}) as {
			access: Record<string, unknown>;
		};
		const direct = (operation === "sharing.describeAccess" ? wire.access : wire.access.direct) as {
			members: readonly Record<string, unknown>[];
			invitations: readonly Record<string, unknown>[];
		};
		expect(direct.members[1]).not.toHaveProperty("roleUnavailable");
		expect(direct.invitations[0]).not.toHaveProperty("roleUnavailable");
		expect(isValidResult(operation, wire)).toBe(true);
	}
	// Revival restores the flags and dates for the details operation only.
	const revived = reviveResult("sharing.describeAccessDetails", details) as {
		access: {
			direct: {
				members: readonly Record<string, unknown>[];
				invitations: readonly Record<string, unknown>[];
			};
			inherited: readonly Record<string, unknown>[];
		};
	};
	expect(revived.access.direct.members[1]).toMatchObject({
		roleUnavailable: true,
		expiresAt: later,
	});
	expect(revived.access.direct.invitations[0]).toMatchObject({ roleUnavailable: true });
	expect(revived.access.inherited[0]).toMatchObject({ roleUnavailable: true });
	// A flat description (no inherited section) serializes as an empty inherited list.
	const flat = serializeResult(
		"sharing.describeAccessDetails",
		{ ok: true, code: "DESCRIBED", access: { ...input.access, inherited: undefined } },
		{},
	) as { access: { inherited: unknown[] } };
	expect(flat.access.inherited).toEqual([]);
	expect(
		serializeResult(
			"sharing.describeAccessDetails",
			{ ok: false, code: "NOT_FOUND_OR_DENIED" },
			{},
		),
	).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	// A direct flag on an older operation's payload fails its closed schema.
	const dirty = JSON.parse(JSON.stringify(serializeResult("sharing.describeAccess", input, {})));
	dirty.access.members[1].roleUnavailable = true;
	expect(isValidResult("sharing.describeAccess", dirty)).toBe(false);
});
