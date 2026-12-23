import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	AuditHistoryError,
	type AuditHistoryResult,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	InvalidCandidatePageError,
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingAuditEvent,
	type SharingClock,
	type TenantIdentityAdapter,
} from "../src/index.js";
import {
	registerSharingAuditReader,
	type SharingAuditReadError,
	sharingAuditReader,
} from "../src/internal/transaction-runtime.js";
import { staticPageIdentity } from "./page-hooks.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const auditor = { type: "user", id: "auditor" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const outsider = { type: "user", id: "outsider" } as const;
const project = { type: "project", id: "project-a" } as const;
const sibling = { type: "project", id: "project-b" } as const;
const start = new Date("2025-01-01T00:00:00.000Z");
const SECOND = 1_000;

class Clock implements SharingClock {
	value = new Date(start);

	now(): Date {
		return new Date(this.value);
	}

	advance(milliseconds: number): void {
		this.value = new Date(this.value.getTime() + milliseconds);
	}
}

/** `inspect` is its own action, held by the auditor, who may manage nothing. */
const policy = definePolicy({
	resources: { project: { actions: ["read", "inspect", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_auditor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:inspect" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function setup(
	options: {
		readonly inspect?: "project:inspect";
		readonly withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter;
		readonly listingCursorKey?: string;
	} = {},
) {
	const clock = new Clock();
	const memory = createMemorySharingAdapter({ clock });
	for (const resource of [project, sibling]) {
		memory.seed({
			tenantId,
			resourceId: resource.id,
			resource: trustedResource(resource),
			owner,
			memberships: [
				{ subject: auditor, role: "auditor" },
				{ subject: viewer, role: "viewer" },
			],
		});
	}
	const calls = { identity: 0, audit: 0 };
	const identity: TenantIdentityAdapter = staticPageIdentity({
		async resolvePrincipal(input) {
			calls.identity += 1;
			return {
				eligible: input.tenantId === tenantId && input.subject.id !== outsider.id,
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	});
	const base = options.withAdapter?.(memory) ?? memory;
	const adapter: SharingAdapter = {
		...base,
		async listAuditEvents(input) {
			calls.audit += 1;
			return base.listAuditEvents(input);
		},
	};
	let sequence = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						auditor: "project_auditor",
						viewer: "project_viewer",
						guest: "project_viewer",
					},
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
						...(options.inspect ? { inspect: options.inspect } : {}),
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
		ids: {
			next() {
				sequence += 1;
				return `event-${String(sequence).padStart(3, "0")}`;
			},
		},
		...(options.listingCursorKey === undefined
			? {}
			: { listingCursorKey: options.listingCursorKey }),
	});
	const as = (actor: ResourceRef, tenant = tenantId) =>
		sharing.forTenant({ tenantId: tenant, actor });
	/** Five audited grants and revocations on `project-a`, one second apart, and one on `project-b`. */
	async function mutate(): Promise<void> {
		const tenant = as(owner);
		const subjects = ["a", "b", "c"].map((id) => ({ type: "user", id }));
		for (const [index, subject] of subjects.entries()) {
			clock.advance(SECOND);
			await tenant.execute({
				kind: "grantRole",
				resource: project,
				subject,
				role: "guest",
				idempotencyKey: `grant-${index}`,
			});
		}
		for (const [index, subject] of subjects.slice(0, 2).entries()) {
			clock.advance(SECOND);
			await tenant.execute({
				kind: "revokeMember",
				resource: project,
				subject,
				idempotencyKey: `revoke-${index}`,
			});
		}
		await tenant.execute({
			kind: "grantRole",
			resource: sibling,
			subject: subjects[0] as ResourceRef,
			role: "guest",
			idempotencyKey: "elsewhere",
		});
	}
	return { clock, memory, calls, as, mutate, sharing };
}

function listed(
	result: AuditHistoryResult,
): NonNullable<Extract<AuditHistoryResult, { ok: true }>["page"]> {
	if (!result.ok) throw new Error("expected an audit page");
	return result.page;
}

async function rejectsWith(
	operation: Promise<unknown>,
	type: abstract new (...args: never[]) => Error,
	code: string,
) {
	await expect(operation).rejects.toBeInstanceOf(type);
	await expect(operation).rejects.toMatchObject({ code });
}

describe("auditHistory()", () => {
	test("pages a resource's events newest first without the idempotency key", async () => {
		const { memory, as, mutate } = setup();
		await mutate();
		const tenant = as(owner);
		const first = listed(await tenant.auditHistory({ resource: project, limit: 2 }));
		expect(first.resource).toEqual(project);
		expect(first.exhausted).toBe(false);
		expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]{1423}$/);
		expect(first.nextCursor).not.toContain("event-");
		const events = [...first.events];
		let cursor = first.nextCursor;
		while (cursor !== undefined) {
			const page = listed(await tenant.auditHistory({ resource: project, limit: 2, cursor }));
			events.push(...page.events);
			cursor = page.nextCursor;
			expect(page.exhausted).toBe(cursor === undefined);
		}
		const stored = memory
			.readAudit()
			.filter((event) => event.resourceId === project.id)
			.reverse();
		expect(events.map((event) => event.id)).toEqual(stored.map((event) => event.id));
		expect(events.map((event) => event.action)).toEqual([
			"member.revoked",
			"member.revoked",
			"member.granted",
			"member.granted",
			"member.granted",
			"resource.initialized",
		]);
		for (const [index, event] of events.entries()) {
			expect(Object.isFrozen(event)).toBe(true);
			expect(Object.hasOwn(event, "idempotencyKey")).toBe(false);
			const { idempotencyKey: _key, ...expected } = stored[index] as SharingAuditEvent;
			expect(event).toEqual(expected);
		}
		// Exhausted on a page that exactly fills the limit: no cursor follows.
		const whole = listed(await tenant.auditHistory({ resource: project, limit: 6 }));
		expect(whole.exhausted).toBe(true);
		expect(Object.hasOwn(whole, "nextCursor")).toBe(false);
	});

	test("answers NOT_FOUND_OR_DENIED to everyone who may not inspect, and for a deleted resource", async () => {
		const { memory, as, mutate } = setup();
		await mutate();
		for (const [actor, resource, tenant] of [
			[viewer, project, tenantId],
			[auditor, project, tenantId],
			[outsider, project, tenantId],
			[owner, { ...project, id: "missing" }, tenantId],
			[owner, { ...project, id: "" }, tenantId],
			[owner, project, "workspace-b"],
			[{ type: "user", id: "" }, project, tenantId],
		] as const) {
			await expect(as(actor, tenant).auditHistory({ resource, limit: 10 })).resolves.toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
		await memory.resourceDeleted({
			tenantId,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: new Date(),
		});
		await expect(as(owner).auditHistory({ resource: project, limit: 10 })).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("lets a configured inspect permission read history without managing members", async () => {
		const { as, mutate } = setup({ inspect: "project:inspect" });
		await mutate();
		const page = listed(await as(auditor).auditHistory({ resource: project, limit: 100 }));
		// Five mutations and the seed's resource.initialized event.
		expect(page.events).toHaveLength(6);
		expect(page.exhausted).toBe(true);
		await expect(as(viewer).auditHistory({ resource: project, limit: 1 })).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("checks limit, then type, then cursor, before any callback", async () => {
		const { as, calls } = setup();
		const tenant = as(owner);
		for (const limit of [0, 101, 1.5, Number.NaN, "10", undefined]) {
			await rejectsWith(
				tenant.auditHistory({ resource: { type: "folder", id: "x" }, limit, cursor: 42 } as never),
				AuditHistoryError,
				"INVALID_LIMIT",
			);
		}
		for (const resource of [
			{ type: "folder", id: "x" },
			{ type: "toString", id: "x" },
			null,
			"project",
		]) {
			await rejectsWith(
				tenant.auditHistory({ resource, limit: 1, cursor: 42 } as never),
				AuditHistoryError,
				"UNKNOWN_RESOURCE_TYPE",
			);
		}
		await rejectsWith(tenant.auditHistory(undefined as never), AuditHistoryError, "INVALID_LIMIT");
		for (const cursor of ["", "x".repeat(MAX_AUDIT_CURSOR_LENGTH), 42, null]) {
			await rejectsWith(
				tenant.auditHistory({ resource: project, limit: 1, cursor } as never),
				InvalidCursorError,
				"INVALID_CURSOR",
			);
		}
		// A cursor cannot reach a malformed resource ID either: none was ever issued for it.
		await rejectsWith(
			tenant.auditHistory({ resource: { type: "project", id: "" }, limit: 1, cursor: "x" }),
			InvalidCursorError,
			"INVALID_CURSOR",
		);
		const error = new AuditHistoryError("UNKNOWN_RESOURCE_TYPE", "message");
		expect(error).toBeInstanceOf(RangeError);
		expect(calls).toEqual({ identity: 0, audit: 0 });
	});

	test("binds a cursor to its tenant, actor, and resource, and refuses a listing cursor", async () => {
		const key = generateListingCursorKey();
		const { as, calls, mutate, sharing } = setup({
			inspect: "project:inspect",
			listingCursorKey: key,
		});
		await mutate();
		const { nextCursor: cursor } = listed(
			await as(owner).auditHistory({ resource: project, limit: 1 }),
		);
		if (cursor === undefined) throw new Error("expected a continuation cursor");
		const before = { ...calls };
		for (const [actor, resource, tenant] of [
			[auditor, project, tenantId],
			[owner, sibling, tenantId],
			[owner, project, "workspace-b"],
		] as const) {
			await rejectsWith(
				as(actor, tenant).auditHistory({ resource, limit: 1, cursor }),
				InvalidCursorError,
				"INVALID_CURSOR",
			);
		}
		const listing = await sharing
			.forTenant({ tenantId, actor: owner })
			.listAccessible({ type: "project", action: "read", limit: 1 });
		if (listing.nextCursor === undefined) throw new Error("expected a listing cursor");
		await rejectsWith(
			as(owner).auditHistory({ resource: project, limit: 1, cursor: listing.nextCursor }),
			InvalidCursorError,
			"INVALID_CURSOR",
		);
		await rejectsWith(
			sharing
				.forTenant({ tenantId, actor: owner })
				.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
			InvalidCursorError,
			"INVALID_CURSOR",
		);
		expect(calls.audit).toBe(before.audit);
		// The owner, for whom it was issued, continues the history with it.
		const next = listed(await as(owner).auditHistory({ resource: project, limit: 1, cursor }));
		expect(next.events).toHaveLength(1);
	});

	test("copies optional event fields and keeps an exhausted page's stray cursor to itself", async () => {
		const occurredAt = new Date(start.getTime() + SECOND);
		const event = {
			id: "moved-1",
			tenantId,
			resourceType: project.type,
			resourceId: project.id,
			actor: owner,
			action: "resource.moved",
			subject: viewer,
			invitationId: "invitation-1",
			fromTenantId: "workspace-z",
			toTenantId: tenantId,
			occurredAt,
			idempotencyKey: "move",
		} satisfies SharingAuditEvent;
		const { as } = setup({
			withAdapter: (memory) => ({
				...memory,
				async listAuditEvents() {
					return { events: [event], nextCursor: "stray", exhausted: true };
				},
			}),
		});
		const page = listed(await as(owner).auditHistory({ resource: project, limit: 1 }));
		const { idempotencyKey: _key, ...expected } = event;
		expect(page.events).toEqual([expected]);
		expect(page.events[0]?.occurredAt).not.toBe(occurredAt);
		expect(page.exhausted).toBe(true);
		expect(Object.hasOwn(page, "nextCursor")).toBe(false);
	});

	test("throws InvalidCandidatePageError for an adapter page that breaks its contract", async () => {
		const valid: SharingAuditEvent = {
			id: "event-1",
			tenantId,
			resourceType: project.type,
			resourceId: project.id,
			actor: owner,
			action: "member.granted",
			occurredAt: start,
			idempotencyKey: "k",
		};
		const hole: unknown[] = [];
		hole.length = 1;
		const getter = Object.defineProperty([], "0", { enumerable: true, get: () => valid });
		const hidden = Object.defineProperty([], "0", { enumerable: false, value: valid });
		const pages: unknown[] = [
			null,
			[],
			{ events: [], exhausted: "true" },
			{ events: "none", exhausted: true },
			{ events: [valid, valid], exhausted: true },
			{ events: hole, exhausted: true },
			{ events: getter, exhausted: true },
			{ events: hidden, exhausted: true },
			{ events: [], exhausted: false },
			{ events: [], nextCursor: "", exhausted: false },
			{ events: [], nextCursor: 7, exhausted: false },
			{ events: [], nextCursor: "c".repeat(MAX_AUDIT_CURSOR_LENGTH + 1), exhausted: false },
			...[
				{ id: "" },
				{ id: "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1) },
				{ id: 7 },
				{ tenantId: "workspace-b" },
				{ resourceId: sibling.id },
				{ resourceType: "folder" },
				{ action: "member.promoted" },
				{ action: "member.left" },
				{ action: "member.left", subject: viewer },
				{ action: 7 },
				{ actor: { type: "user" } },
				{ subject: { id: "x" } },
				{ invitationId: "" },
				{ fromTenantId: 7 },
				{ toTenantId: "x".repeat(129) },
				{ occurredAt: "2025-01-01" },
				{ occurredAt: new Date(Number.NaN) },
			].map((override) => ({ events: [{ ...valid, ...override }], exhausted: true })),
			{ events: [new Map()], exhausted: true },
		];
		let current: unknown;
		const { as } = setup({
			withAdapter: (memory) => ({
				...memory,
				async listAuditEvents() {
					return current as never;
				},
			}),
		});
		for (const page of pages) {
			current = page;
			await rejectsWith(
				as(owner).auditHistory({ resource: project, limit: 1 }),
				InvalidCandidatePageError,
				"INVALID_CANDIDATE_PAGE",
			);
		}
		// A page that does not move past the incoming position would loop forever.
		current = { events: [], nextCursor: "position", exhausted: false };
		const { nextCursor } = listed(await as(owner).auditHistory({ resource: project, limit: 1 }));
		await rejectsWith(
			as(owner).auditHistory({ resource: project, limit: 1, cursor: nextCursor as string }),
			InvalidCandidatePageError,
			"INVALID_CANDIDATE_PAGE",
		);
	});
	test("lists the incarnation it authorized, and denies when that one is gone", async () => {
		const seen: unknown[] = [];
		let recreate = false;
		const { as, memory, mutate } = setup({
			withAdapter: (memory) => ({
				...memory,
				async listAuditEvents(input) {
					seen.push(input.incarnationId);
					if (recreate) {
						await memory.resourceDeleted({
							tenantId,
							resourceId: project.id,
							actor: owner,
							idempotencyKey: "race",
							occurredAt: start,
						});
						memory.seed({
							tenantId,
							resourceId: project.id,
							resource: trustedResource(project),
							owner,
						});
					}
					return memory.listAuditEvents(input);
				},
			}),
		});
		await mutate();
		const live = await memory.readAccess({
			tenantId,
			resourceId: project.id,
			requiredEligibleSubjects: [],
		});
		expect((await as(owner).auditHistory({ resource: project, limit: 1 })).ok).toBe(true);
		expect(seen.at(-1)).toBe(live?.incarnationId);
		recreate = true;
		await expect(as(owner).auditHistory({ resource: project, limit: 1 })).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});

	test("refuses a snapshot whose incarnation identifier does not decode", async () => {
		for (const incarnationId of ["", 7]) {
			const { as } = setup({
				withAdapter: (memory) => ({
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						return state && ({ ...state, incarnationId } as never);
					},
				}),
			});
			await expect(as(owner).auditHistory({ resource: project, limit: 1 })).resolves.toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});

	test("reads an event ID longer than an opaque ID, up to MAX_AUDIT_EVENT_ID_LENGTH", async () => {
		const id = `resource.moved:${"k".repeat(MAX_AUDIT_EVENT_ID_LENGTH - "resource.moved:".length)}`;
		expect(id.length).toBeGreaterThan(MAX_OPAQUE_ID_LENGTH);
		const { as } = setup({
			withAdapter: (memory) => ({
				...memory,
				async listAuditEvents() {
					return {
						events: [
							{
								id,
								tenantId,
								resourceType: project.type,
								resourceId: project.id,
								actor: owner,
								action: "resource.moved",
								occurredAt: start,
								idempotencyKey: "k",
							},
						],
						exhausted: true,
					};
				},
			}),
		});
		const page = listed(await as(owner).auditHistory({ resource: project, limit: 1 }));
		expect(page.events.map((event) => event.id)).toEqual([id]);
	});

	test("lists only the current incarnation after a delete and a re-creation", async () => {
		const { clock, memory, as, mutate } = setup();
		await mutate();
		const before = listed(await as(owner).auditHistory({ resource: project, limit: 1 }));
		clock.advance(SECOND);
		await memory.resourceDeleted({
			tenantId,
			resourceId: project.id,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: clock.now(),
		});
		clock.advance(60 * SECOND);
		const reseeded = clock.now();
		memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
		await as(owner).execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "after",
		});
		const after = listed(await as(owner).auditHistory({ resource: project, limit: 100 }));
		// Both share the re-seed instant, so the larger event ID comes first.
		expect(after.events.map((event) => event.action)).toEqual([
			"resource.initialized",
			"member.granted",
		]);
		expect(after.events.every((event) => event.occurredAt >= reseeded)).toBe(true);
		await expect(
			as(owner).auditHistory({
				resource: project,
				limit: 1,
				cursor: before.nextCursor as string,
			}),
		).rejects.toBeInstanceOf(InvalidCursorError);
	});
});

describe("mutation audit event IDs", () => {
	for (const [label, id] of [
		["an empty", ""],
		["a 257-character", "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1)],
		// 120 units, but its JSON encoding would not fit an audit cursor.
		["a control-character", "\u0001".repeat(120)],
		["a non-string", 7 as unknown as string],
	] as const) {
		test(`refuses ${label} generated audit event ID before the adapter applies anything`, async () => {
			const clock = new Clock();
			const memory = createMemorySharingAdapter({ clock });
			memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
			let applied = 0;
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
							adapter: {
								...memory,
								async applyMutation(input) {
									applied += 1;
									return memory.applyMutation(input);
								},
							},
						},
					},
				}),
				identity: staticPageIdentity({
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
				}),
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				clock,
				ids: { next: () => id },
			});
			const execution = sharing.forTenant({ tenantId, actor: owner }).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "viewer",
				idempotencyKey: "grant",
			});
			await expect(execution).rejects.toThrow(
				new TypeError("Sharing id generator returned an invalid audit event id"),
			);
			expect(applied).toBe(0);
			expect(memory.readAudit().map((event) => event.action)).toEqual(["resource.initialized"]);
		});
	}
});

describe("the audit reader's decoder", () => {
	/**
	 * Shapes a stored row can have, whatever its action. Only the reader refuses the `stricter` ones.
	 * Only auditHistory refuses the `unselected` ones: a scan does not select `source` or `planDigest`.
	 */
	const shapes: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
		"no optional field": {},
		"a subject": { subjectType: "user", subjectId: "viewer" },
		"the actor as subject": { subjectType: "user", subjectId: "owner" },
		"a subject of another type": { subjectType: "team", subjectId: "owner" },
		"a subject without an ID": { subjectType: "user" },
		"a subject without a type": { subjectId: "viewer" },
		"a long subject": { subjectType: "user", subjectId: "s".repeat(MAX_OPAQUE_ID_LENGTH + 1) },
		"an invitation": { invitationId: "invitation-1" },
		"an empty invitation": { invitationId: "" },
		"two tenants": { fromTenantId: "workspace-x", toTenantId: "workspace-y" },
		"one tenant": { fromTenantId: "workspace-x" },
		"a long tenant": { fromTenantId: tenantId, toTenantId: "t".repeat(MAX_OPAQUE_ID_LENGTH + 1) },
		"every field": {
			subjectType: "user",
			subjectId: "owner",
			invitationId: "invitation-1",
			fromTenantId: tenantId,
			toTenantId: "workspace-y",
		},
		"an actor without an ID": { actorId: "" },
		"a long event ID": { eventId: "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1) },
		"stricter: an ID that UTF-8 cannot hold": { actorId: "\ud800" },
		"stricter: an instant before the year 1": { occurredAt: "0000-06-01T00:00:00.000000Z" },
		"a source and a plan digest": { source: "import", planDigest: "sha256:0" },
		"unselected: an empty source": { source: "" },
		"unselected: a long source": { source: "s".repeat(MAX_OPAQUE_ID_LENGTH + 1) },
		"unselected: an empty plan digest": { planDigest: "" },
		"unselected: a long plan digest": { planDigest: "d".repeat(MAX_OPAQUE_ID_LENGTH + 1) },
	};
	const actions = [
		"member.granted",
		"member.role_changed",
		"member.revoked",
		"member.left",
		"ownership.transferred",
		"invitation.issued",
		"invitation.consumed",
		"invitation.revoked",
		"resource.initialized",
		"resource.deleted",
		"resource.moved",
		"member.unknown",
	];

	test("refuses what auditHistory refuses in the columns it reads, and three things more", async () => {
		const seen = { both: 0, neither: 0, onlyReader: 0, onlyHistory: 0 };
		for (const action of actions)
			for (const [shape, columns] of Object.entries(shapes)) {
				const row = {
					tenantId,
					resourceId: project.id,
					eventId: "event-1",
					occurredAt: "2025-01-01T00:00:00.000000Z",
					actorType: "user",
					actorId: "owner",
					action,
					subjectType: null,
					subjectId: null,
					invitationId: null,
					fromTenantId: null,
					toTenantId: null,
					source: null,
					planDigest: null,
					...columns,
				};
				const { subjectType, subjectId, invitationId, fromTenantId, toTenantId } = row;
				const { source, planDigest, ...selected } = row;
				const event = {
					id: row.eventId,
					tenantId,
					resourceType: project.type,
					resourceId: project.id,
					actor: { type: row.actorType, id: row.actorId },
					action,
					...(subjectType === null && subjectId === null
						? {}
						: { subject: { type: subjectType, id: subjectId } }),
					...(invitationId === null ? {} : { invitationId }),
					...(fromTenantId === null ? {} : { fromTenantId }),
					...(toTenantId === null ? {} : { toTenantId }),
					...(source === null ? {} : { source }),
					...(planDigest === null ? {} : { planDigest }),
					occurredAt: new Date(row.occurredAt),
					idempotencyKey: "key",
				} as unknown as SharingAuditEvent;
				const { as } = setup({
					withAdapter: (memory) => ({
						...memory,
						listAuditEvents: async () => ({ events: [event], exhausted: true }),
					}),
				});
				const history = await as(owner)
					.auditHistory({ resource: project, limit: 1 })
					.then(
						(result) => (result.ok ? "reads" : "denied"),
						(error: unknown) =>
							error instanceof InvalidCandidatePageError ? "refuses" : "fails otherwise",
					);
				const adapter = {};
				registerSharingAuditReader(adapter, {
					resourceType: "project",
					scan: async () => [selected],
				});
				const reader = await sharingAuditReader(adapter)
					?.read({
						tenantId,
						resourceType: "project",
						range: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" },
						order: "desc",
						limit: 1,
					})
					.then(
						() => "reads",
						(error: unknown) =>
							(error as SharingAuditReadError).code === "INVALID_AUDIT_ROW"
								? "refuses"
								: "fails otherwise",
					);
				// The three: an incomplete move, an ID UTF-8 cannot hold, an instant out of bounds.
				const stricter =
					shape.startsWith("stricter") ||
					(action === "resource.moved" && (fromTenantId === null || toTenantId === null));
				const unselected = shape.startsWith("unselected");
				if (unselected) expect([action, shape, history]).toEqual([action, shape, "refuses"]);
				// Without its two columns, such a row has no optional field. These actions refuse that too.
				const refusesPlain = action === "member.unknown" || action === "member.left";
				const refused = stricter || (unselected ? refusesPlain : history === "refuses");
				expect(["reads", "refuses"]).toContain(history);
				expect([action, shape, reader]).toEqual([action, shape, refused ? "refuses" : "reads"]);
				if (history === "reads") seen[reader === "reads" ? "neither" : "onlyReader"] += 1;
				else seen[reader === "reads" ? "onlyHistory" : "both"] += 1;
			}
		// Every outcome occurred, so the table compares something.
		expect(Math.min(...Object.values(seen))).toBeGreaterThan(5);
	});
});
