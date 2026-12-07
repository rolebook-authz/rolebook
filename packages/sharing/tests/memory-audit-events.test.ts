import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	type SharingAuditEvent,
	type SharingClock,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const otherTenant = "workspace-b";
const owner = { type: "user", id: "owner" } as const;
const project = { type: "project", id: "project-a" } as const;
const sibling = { type: "project", id: "project-b" } as const;
const start = new Date("2025-01-01T00:00:00.000Z");

class Clock implements SharingClock {
	value = new Date(start);

	now(): Date {
		return new Date(this.value);
	}

	advance(milliseconds: number): void {
		this.value = new Date(this.value.getTime() + milliseconds);
	}
}

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

/**
 * Seven audited mutations on `project-a` (two of them at one instant) and one on `project-b`, so
 * paging must keep to one resource and order a same-instant pair by event ID.
 */
async function setup() {
	const clock = new Clock();
	const memory = createMemorySharingAdapter({ clock });
	for (const [tenant, resource] of [
		[tenantId, project],
		[tenantId, sibling],
		[otherTenant, project],
	] as const) {
		memory.seed({
			tenantId: tenant,
			resourceId: resource.id,
			resource: trustedResource(resource),
			owner,
		});
	}
	let sequence = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter: memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
		// Descending IDs make the same-instant pair's ID order the reverse of its insertion order.
		ids: {
			next: () => {
				sequence += 1;
				return `event-${String(99 - sequence).padStart(2, "0")}`;
			},
		},
	});
	const grant = (resource: typeof project | typeof sibling, id: string) =>
		sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "grantRole",
			resource,
			subject: { type: "user", id },
			role: "viewer",
			idempotencyKey: `grant-${resource.id}-${id}`,
		});
	for (const [index, id] of ["a", "b", "c", "d", "e"].entries()) {
		clock.advance(1_000);
		await grant(project, id);
		if (index === 2) await grant(project, "c-same-instant");
		if (index === 3) await grant(sibling, "elsewhere");
	}
	clock.advance(1_000);
	await grant(project, "f");
	return { memory };
}

function newestFirst(events: readonly SharingAuditEvent[]): readonly string[] {
	return [...events]
		.sort(
			(left, right) =>
				right.occurredAt.getTime() - left.occurredAt.getTime() ||
				(left.id < right.id ? 1 : left.id > right.id ? -1 : 0),
		)
		.map((event) => event.id);
}

type MemoryAdapter = ReturnType<typeof createMemorySharingAdapter>;

/** A page the caller expects: a read naming no stale incarnation never answers `undefined`. */
async function listedPage(
	memory: MemoryAdapter,
	input: Parameters<MemoryAdapter["listAuditEvents"]>[0],
) {
	const page = await memory.listAuditEvents(input);
	if (!page) throw new Error("the audit listing must answer a page");
	return page;
}

async function pendingOf(
	memory: MemoryAdapter,
	input: Parameters<MemoryAdapter["listPendingInvitations"]>[0],
) {
	const pending = await memory.listPendingInvitations(input);
	if (!pending) throw new Error("the invitation listing must answer a list");
	return pending;
}

describe("memory listAuditEvents", () => {
	test("pages one resource's events newest first without duplicates or gaps", async () => {
		const { memory } = await setup();
		const expected = newestFirst(
			memory
				.readAudit()
				.filter((event) => event.tenantId === tenantId && event.resourceId === project.id),
		);
		// Seven mutations and the seed's resource.initialized event.
		expect(expected).toHaveLength(8);
		const seen: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		for (;;) {
			const page = await listedPage(memory, {
				tenantId,
				resourceId: project.id,
				limit: 2,
				...(cursor === undefined ? {} : { cursor }),
			});
			pages += 1;
			seen.push(...page.events.map((event) => event.id));
			expect(page.events.every((event) => event.idempotencyKey.length > 0)).toBe(true);
			if (page.exhausted) {
				expect(page.nextCursor).toBeUndefined();
				break;
			}
			expect(typeof page.nextCursor).toBe("string");
			cursor = page.nextCursor;
		}
		expect(pages).toBe(4);
		expect(seen).toEqual([...expected]);
		const whole = await listedPage(memory, {
			tenantId,
			resourceId: project.id,
			limit: MAX_AUDIT_PAGE_LIMIT,
		});
		expect(whole.exhausted).toBe(true);
		expect(whole.events.map((event) => event.id)).toEqual([...expected]);
	});

	test("answers an empty exhausted page for a key with no events", async () => {
		const { memory } = await setup();
		for (const [tenant, resourceId] of [
			[otherTenant, sibling.id],
			[tenantId, "missing"],
		] as const) {
			await expect(
				memory.listAuditEvents({ tenantId: tenant, resourceId, limit: 1 }),
			).resolves.toEqual({
				events: [],
				exhausted: true,
			});
		}
	});

	test("rejects a cursor it did not issue for this tenant and resource", async () => {
		const { memory } = await setup();
		const issued = (await listedPage(memory, { tenantId, resourceId: project.id, limit: 1 }))
			.nextCursor;
		if (!issued) throw new Error("the first page must return a cursor");
		const cursors: readonly unknown[] = [
			"",
			"c".repeat(MAX_AUDIT_CURSOR_LENGTH + 1),
			42,
			"{}",
			"not json",
			"[1]",
			`[1.5,"event-01"]`,
			`["1","event-01"]`,
			`[1,""]`,
			JSON.stringify([start.getTime(), "event-unknown"]),
		];
		for (const cursor of cursors) {
			await expect(
				memory.listAuditEvents({
					tenantId,
					resourceId: project.id,
					limit: 1,
					cursor: cursor as never,
				}),
			).rejects.toBeInstanceOf(InvalidCursorError);
		}
		for (const [tenant, resourceId] of [
			[otherTenant, project.id],
			[tenantId, sibling.id],
		] as const) {
			await expect(
				memory.listAuditEvents({ tenantId: tenant, resourceId, limit: 1, cursor: issued }),
			).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		}
	});

	test("rejects a limit outside 1 to MAX_AUDIT_PAGE_LIMIT with a RangeError", async () => {
		const { memory } = await setup();
		for (const limit of [0, MAX_AUDIT_PAGE_LIMIT + 1, 1.5, Number.NaN]) {
			const rejection = memory.listAuditEvents({ tenantId, resourceId: project.id, limit });
			await expect(rejection).rejects.toBeInstanceOf(RangeError);
			await expect(rejection).rejects.not.toBeInstanceOf(InvalidCursorError);
		}
	});
});

/** Append one audit event to `project-a` through an applied grant of a fresh subject. */
async function appendEvent(
	memory: ReturnType<typeof createMemorySharingAdapter>,
	id: string,
	occurredAt: Date,
): Promise<void> {
	const state = await memory.readAccess({
		tenantId,
		resourceId: project.id,
		requiredEligibleSubjects: [],
	});
	if (!state) throw new Error("project-a must be seeded");
	const subject = { type: "user", id: `subject-${state.sharingRevision}` };
	const result = await memory.applyMutation({
		tenantId,
		resourceId: project.id,
		expectedResourceVersion: state.resourceVersion,
		expectedSharingRevision: state.sharingRevision,
		actor: owner,
		requiredEligibleSubjects: [],
		mutation: { kind: "grantRole", subject, role: "viewer" },
		audit: {
			id,
			tenantId,
			resourceType: project.type,
			resourceId: project.id,
			actor: owner,
			action: "member.granted",
			subject,
			occurredAt,
			idempotencyKey: `key-${state.sharingRevision}`,
		},
		idempotencyKey: `key-${state.sharingRevision}`,
		idempotencyFingerprint: "fingerprint",
	});
	expect(result.status).toBe("applied");
}

describe("memory audit incarnations and event IDs", () => {
	test("seeding records resource.initialized at the seed instant", () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		const createdAt = new Date(start.getTime() - 60_000);
		memory.seed({
			tenantId,
			resourceId: sibling.id,
			resource: trustedResource(sibling),
			owner,
			createdAt,
		});
		expect(memory.readAudit()).toEqual([
			{
				id: "resource.initialized:1",
				tenantId,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				subject: owner,
				action: "resource.initialized",
				occurredAt: start,
				idempotencyKey: "resource.initialized",
			},
			{
				id: "resource.initialized:2",
				tenantId,
				resourceType: sibling.type,
				resourceId: sibling.id,
				actor: owner,
				subject: owner,
				action: "resource.initialized",
				occurredAt: createdAt,
				idempotencyKey: "resource.initialized",
			},
		]);
	});

	test("lists only the current incarnation and refuses a cursor into an earlier one", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		clock.advance(1_000);
		await appendEvent(memory, "first-a", clock.now());
		await appendEvent(memory, "first-b", clock.now());
		const kept = (await listedPage(memory, { tenantId, resourceId: project.id, limit: 1 }))
			.nextCursor;
		if (!kept) throw new Error("the first incarnation must page");
		clock.advance(1_000);
		await expect(
			memory.resourceDeleted({
				tenantId,
				resourceId: project.id,
				actor: owner,
				idempotencyKey: "delete-1",
				occurredAt: clock.now(),
			}),
		).resolves.toBe("applied");
		// Between the delete and a re-creation the key lists nothing.
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 10 }),
		).resolves.toEqual({ events: [], exhausted: true });
		clock.advance(60_000);
		const reseeded = clock.now();
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		await appendEvent(memory, "second-a", reseeded);
		const page = await listedPage(memory, { tenantId, resourceId: project.id, limit: 10 });
		expect(page.exhausted).toBe(true);
		expect(page.events.map((event) => event.id)).toEqual(["second-a", "resource.initialized:2"]);
		expect(page.events.every((event) => event.occurredAt >= reseeded)).toBe(true);
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 10, cursor: kept }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		// An older resource.initialized does not reopen the earlier incarnation either.
		const first = JSON.stringify([start.getTime(), "resource.initialized:1"]);
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 10, cursor: first }),
		).rejects.toBeInstanceOf(InvalidCursorError);
		const fresh = (await listedPage(memory, { tenantId, resourceId: project.id, limit: 1 }))
			.nextCursor;
		await expect(
			memory.listAuditEvents({
				tenantId,
				resourceId: project.id,
				limit: 10,
				cursor: fresh as string,
			}),
		).resolves.toMatchObject({ events: [{ id: "resource.initialized:2" }], exhausted: true });
	});

	test("lists nothing for a deleted key, whatever the event timestamps", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		// Stamped after the deletion that follows, as a skewed clock on another instance could.
		await appendEvent(memory, "late", new Date(start.getTime() + 60_000));
		await memory.resourceDeleted({
			tenantId,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: start,
		});
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 10 }),
		).resolves.toEqual({ events: [], exhausted: true });
		await expect(
			memory.listAuditEvents({
				tenantId,
				resourceId: project.id,
				limit: 10,
				cursor: JSON.stringify([start.getTime() + 60_000, "late"]),
			}),
		).rejects.toBeInstanceOf(InvalidCursorError);
		expect(memory.readAudit().map((event) => event.action)).toEqual([
			"resource.initialized",
			"member.granted",
			"resource.deleted",
		]);
	});

	test("separates incarnations by identifier, not by time", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		// The first incarnation's last event is stamped later than everything that follows.
		await appendEvent(memory, "old-late", new Date(start.getTime() + 60_000));
		const kept = JSON.stringify([start.getTime() + 60_000, "old-late"]);
		// Deleted and re-created at the very same instant.
		await memory.resourceDeleted({
			tenantId,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: start,
		});
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		// The new incarnation's events include one stamped before the re-creation instant.
		await appendEvent(memory, "new-early", new Date(start.getTime() - 60_000));
		await appendEvent(memory, "new-same", start);
		const page = await listedPage(memory, { tenantId, resourceId: project.id, limit: 10 });
		expect(page.events.map((event) => event.id)).toEqual([
			"resource.initialized:2",
			"new-same",
			"new-early",
		]);
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 10, cursor: kept }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
	});

	test("answers undefined to a list read naming an incarnation that is not live", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		const read = () =>
			memory.readAccess({ tenantId, resourceId: project.id, requiredEligibleSubjects: [] });
		const first = (await read())?.incarnationId;
		expect(typeof first).toBe("string");
		expect(first?.length).toBeGreaterThan(0);
		// A transfer of ownership keeps the incarnation.
		const state = await read();
		await memory.applyMutation({
			tenantId,
			resourceId: project.id,
			expectedResourceVersion: state?.resourceVersion as string,
			expectedSharingRevision: state?.sharingRevision as string,
			actor: owner,
			requiredEligibleSubjects: [],
			mutation: { kind: "transferOwnership", to: { type: "user", id: "heir" } },
			audit: {
				id: "transfer",
				tenantId,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				action: "ownership.transferred",
				occurredAt: start,
				idempotencyKey: "transfer",
			},
			idempotencyKey: "transfer",
			idempotencyFingerprint: "transfer",
		});
		expect((await read())?.incarnationId).toBe(first);
		const named = { tenantId, resourceId: project.id, incarnationId: first as string };
		await expect(listedPage(memory, { ...named, limit: 10 })).resolves.toMatchObject({
			exhausted: true,
		});
		await expect(pendingOf(memory, named)).resolves.toEqual([]);
		await memory.resourceDeleted({
			tenantId,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: start,
		});
		// No live owner at all.
		await expect(memory.listAuditEvents({ ...named, limit: 10 })).resolves.toBeUndefined();
		await expect(memory.listPendingInvitations(named)).resolves.toBeUndefined();
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		expect((await read())?.incarnationId).not.toBe(first);
		// A live owner of another incarnation.
		await expect(memory.listAuditEvents({ ...named, limit: 10 })).resolves.toBeUndefined();
		await expect(memory.listPendingInvitations(named)).resolves.toBeUndefined();
		// A malformed cursor still throws before the incarnation is judged.
		await expect(
			memory.listAuditEvents({ ...named, limit: 10, cursor: "nope" }),
		).rejects.toBeInstanceOf(InvalidCursorError);
	});

	test("refuses to write an audit event ID a history read would refuse", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		for (const id of [
			"",
			"e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1),
			"\u0001".repeat(120),
			7 as unknown as string,
		]) {
			const writing = appendEvent(memory, id, start);
			await expect(writing).rejects.toBeInstanceOf(RangeError);
			await expect(writing).rejects.not.toBeInstanceOf(InvalidCursorError);
		}
		// Nothing was written.
		const state = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.sharingRevision).toBe("1");
		expect(memory.readAudit().map((event) => event.action)).toEqual(["resource.initialized"]);
	});

	test("names a deletion event resource.deleted:<key>, or by the key's digest when it must", async () => {
		const digest = (key: string) =>
			`resource.deleted:${createHash("sha256").update(key, "utf8").digest("hex")}`;
		const shaped = "a".repeat(64);
		for (const [key, id] of [
			["delete-1", "resource.deleted:delete-1"],
			["k".repeat(200), digest("k".repeat(200))],
			["\u0001".repeat(80), digest("\u0001".repeat(80))],
			[shaped, digest(shaped)],
			["", "resource.deleted:"],
		] as const) {
			const memory = createMemorySharingAdapter({ clock: new Clock() });
			memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
			await expect(
				memory.resourceDeleted({
					tenantId,
					resourceId: project.id,
					actor: owner,
					idempotencyKey: key,
					occurredAt: start,
				}),
			).resolves.toBe("applied");
			expect(memory.readAudit().at(-1)).toMatchObject({
				id,
				action: "resource.deleted",
				idempotencyKey: key,
			});
		}
	});

	test("opens a cursor naming an event ID of up to MAX_AUDIT_EVENT_ID_LENGTH characters", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		const long = "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
		clock.advance(1_000);
		await appendEvent(memory, long, clock.now());
		const first = await listedPage(memory, { tenantId, resourceId: project.id, limit: 1 });
		expect(first.events.map((event) => event.id)).toEqual([long]);
		expect(first.nextCursor).toBe(JSON.stringify([clock.now().getTime(), long]));
		await expect(
			memory.listAuditEvents({
				tenantId,
				resourceId: project.id,
				limit: 1,
				cursor: first.nextCursor as string,
			}),
		).resolves.toMatchObject({ events: [{ id: "resource.initialized:1" }], exhausted: true });
		const tooLong = JSON.stringify([clock.now().getTime(), `${long}e`]);
		await expect(
			memory.listAuditEvents({ tenantId, resourceId: project.id, limit: 1, cursor: tooLong }),
		).rejects.toBeInstanceOf(InvalidCursorError);
	});
});

describe("memory listPendingInvitations", () => {
	test("orders invitations created at one instant by ID", async () => {
		const memory = createMemorySharingAdapter();
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		for (const [revision, id] of [
			["1", "invitation-b"],
			["2", "invitation-a"],
			["3", "invitation-c"],
		] as const) {
			const result = await memory.applyMutation({
				tenantId,
				resourceId: project.id,
				expectedResourceVersion: "1",
				expectedSharingRevision: revision,
				actor: owner,
				requiredEligibleSubjects: [],
				mutation: {
					kind: "issueInvitation",
					invitation: {
						id,
						recipient: { type: "email", email: `${id}@example.test` },
						role: "viewer",
						tokenDigest: `digest-${id}`,
						expiresAt: new Date(start.getTime() + 60_000),
						createdAt: id === "invitation-c" ? new Date(start.getTime() - 1) : start,
						createdBy: owner,
					},
				},
				audit: {
					id: `audit-${id}`,
					tenantId,
					resourceType: project.type,
					resourceId: project.id,
					actor: owner,
					action: "invitation.issued",
					invitationId: id,
					occurredAt: start,
					idempotencyKey: id,
				},
				idempotencyKey: id,
				idempotencyFingerprint: id,
			});
			expect(result.status).toBe("applied");
		}
		const pending = await pendingOf(memory, { tenantId, resourceId: project.id });
		expect(pending.map((invitation) => invitation.id)).toEqual([
			"invitation-c",
			"invitation-a",
			"invitation-b",
		]);
	});

	test("answers an empty list for a resource it does not hold", async () => {
		const memory = createMemorySharingAdapter();
		await expect(
			memory.listPendingInvitations({ tenantId, resourceId: "missing" }),
		).resolves.toEqual([]);
	});
});

describe("memory revision floor", () => {
	test("a re-created resource never repeats a revision a stale authorization expects", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		// Authorize against the first incarnation, then delete and re-create the key.
		const stale = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		if (!stale) throw new Error("project-a must be seeded");
		await expect(
			memory.resourceDeleted({
				tenantId,
				resourceId: project.id,
				actor: owner,
				idempotencyKey: "delete-floor",
				occurredAt: clock.now(),
			}),
		).resolves.toBe("applied");
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		const fresh = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		if (!fresh) throw new Error("project-a must be re-seeded");
		expect(BigInt(fresh.sharingRevision) > BigInt(stale.sharingRevision)).toBe(true);
		const subject = { type: "user", id: "late" };
		const result = await memory.applyMutation({
			tenantId,
			resourceId: project.id,
			expectedResourceVersion: stale.resourceVersion,
			expectedSharingRevision: stale.sharingRevision,
			actor: owner,
			requiredEligibleSubjects: [],
			mutation: { kind: "grantRole", subject, role: "viewer" },
			audit: {
				id: "stale-grant",
				tenantId,
				resourceType: project.type,
				resourceId: project.id,
				actor: owner,
				action: "member.granted",
				subject,
				occurredAt: clock.now(),
				idempotencyKey: "stale-grant",
			},
			idempotencyKey: "stale-grant",
			idempotencyFingerprint: "fingerprint",
		});
		expect(result).toEqual({ status: "conflict" });
		const after = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect(after?.memberships ?? []).toEqual([]);
	});

	test("the floor survives several incarnations and later mutations", async () => {
		const clock = new Clock();
		const memory = createMemorySharingAdapter({ clock });
		const seen: string[] = [];
		for (let round = 0; round < 3; round += 1) {
			memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
			await appendEvent(memory, `event-${round}`, clock.now());
			const state = await memory.readAccess({
				tenantId,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			});
			if (!state) throw new Error("project-a must be seeded");
			seen.push(state.sharingRevision);
			await memory.resourceDeleted({
				tenantId,
				resourceId: project.id,
				actor: owner,
				idempotencyKey: `delete-${round}`,
				occurredAt: clock.now(),
			});
		}
		expect(seen).toEqual(["2", "4", "6"]);
	});
});
