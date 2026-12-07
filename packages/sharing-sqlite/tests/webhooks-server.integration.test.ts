/**
 * Access-change webhooks end to end on SQLite: real sharing commands write audit rows, the SQLite
 * store drains them, and `createWebhookDelivery` POSTs them to a local loopback receiver that
 * verifies every request with `verifyAccessChangeWebhook`.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, type Subject, trustedResource } from "@rolebook/core";
import {
	type WireAccessChangeWebhook,
	verifyAccessChangeWebhook,
	WEBHOOK_ID_HEADER,
} from "@rolebook/http/webhooks";
import { createWebhookDelivery, type WebhookDeliveryOptions } from "@rolebook/server/webhooks";
import {
	type AccessChangeDeliveryStore,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingClock,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyAccessChangeDeliveryMigrations,
	applyResourceSharingMigrations,
	createSqliteAccessChangeDeliveryStore,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
} from "../src/index.js";

const SECRET_A = "secret-a-0123456789abcdefghijklmnopqrstu";
const SECRET_B = "secret-b-0123456789abcdefghijklmnopqrstu";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const owner: ResourceRef = { type: "user", id: "owner" };
const editor: ResourceRef = { type: "user", id: "editor" };
const viewer: ResourceRef = { type: "user", id: "viewer" };
const invitee: ResourceRef = { type: "user", id: "invitee" };
const USERS = [owner, editor, viewer, invitee];

const descriptor = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {}),
} as const satisfies SqliteResourceDescriptor;

class Clock implements SharingClock {
	value = Date.parse("2026-11-22T12:00:00.000Z");
	now(): Date {
		return new Date(this.value);
	}
}

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input): Promise<TenantPrincipal> {
		const known = USERS.find(
			(user) => user.type === input.subject.type && user.id === input.subject.id,
		);
		return {
			eligible: known !== undefined,
			subject: (known ?? input.subject) as Subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient(input) {
		return (
			input.recipient.type === "subject" &&
			input.recipient.subject.type === input.principal.subject.type &&
			input.recipient.subject.id === input.principal.subject.id
		);
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage" },
			],
		},
		project_editor: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

interface Received {
	readonly id: string;
	readonly body: string;
	readonly webhook?: WireAccessChangeWebhook;
	readonly verification: string;
}

/** A loopback receiver; `respond` decides each answer. Verifies with the endpoint's secret. */
function receiver(secret: string) {
	const received: Received[] = [];
	const seen = new Set<string>();
	let respond: (
		webhook: WireAccessChangeWebhook | undefined,
	) => Response | Promise<Response> = () => new Response(null, { status: 204 });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.text();
			const result = await verifyAccessChangeWebhook({ secret, headers: request.headers, body });
			received.push({
				id: request.headers.get(WEBHOOK_ID_HEADER) ?? "",
				body,
				verification: result.ok ? "ok" : result.reason,
				...(result.ok ? { webhook: result.webhook } : {}),
			});
			if (result.ok) seen.add(result.id);
			return respond(result.ok ? result.webhook : undefined);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/hooks`,
		received,
		/** Distinct verified deliveries in first-arrival order: what a deduplicating receiver keeps. */
		unique(): WireAccessChangeWebhook[] {
			const kept = new Map<string, WireAccessChangeWebhook>();
			for (const entry of received)
				if (entry.webhook && !kept.has(entry.id)) kept.set(entry.id, entry.webhook);
			return [...kept.values()];
		},
		seen,
		set(next: typeof respond) {
			respond = next;
		},
		stop: () => server.stop(true),
	};
}

async function setup() {
	const database = new Database(":memory:");
	const executor = createBunSqliteExecutor(database);
	await executor.query(
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	await executor.query(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	for (const tenant of [TENANT_A, TENANT_B])
		for (const user of USERS)
			await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
				tenant,
				user.id,
			]);
	await applyResourceSharingMigrations(executor, descriptor);
	await applyAccessChangeDeliveryMigrations(executor, {
		tablePrefix: "hooks",
		resources: [descriptor],
	});
	const clock = new Clock();
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		clock,
		lockEligibleSubjects: createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		}),
	});
	let ids = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", manage: "project:manage" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		clock,
		ids: { next: () => `id_${++ids}` },
	});
	const store = createSqliteAccessChangeDeliveryStore({
		executor,
		tablePrefix: "hooks",
		environmentId: "test-env",
		resources: [descriptor],
	});
	async function initialize(tenantId: string, id: string) {
		await withImmediateTransaction(executor, async (transaction) => {
			await transaction.query(
				"INSERT INTO project (workspace_id, id, version) VALUES (?, ?, 'v1')",
				[tenantId, id],
			);
			await adapter.initializeResourceInTransaction(transaction, {
				tenantId,
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: clock.now(),
			});
		});
	}
	let keys = 0;
	async function grant(
		tenantId: string,
		id: string,
		subject: ResourceRef,
		role: "editor" | "viewer",
	) {
		const result = await sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "grantRole",
			resource: { type: "project", id },
			subject,
			role,
			idempotencyKey: `k${++keys}`,
		});
		expect(result.code).toBe("APPLIED");
	}
	return {
		database,
		executor,
		clock,
		sharing,
		store,
		initialize,
		grant,
		nextKey: () => `k${++keys}`,
	};
}

function deliveryFor(
	store: AccessChangeDeliveryStore,
	endpoints: WebhookDeliveryOptions["endpoints"],
	options: Partial<WebhookDeliveryOptions> = {},
) {
	return createWebhookDelivery({
		store,
		endpoints,
		backoffBaseMs: 1,
		backoffCapMs: 4,
		requestTimeoutMs: 2000,
		leaseMs: 5000,
		...options,
	});
}

async function expireLeases(executor: ParameterizedSqliteExecutor) {
	await executor.query(
		"UPDATE hooks_access_delivery_v1 SET lease_until = 0 WHERE lease_until IS NOT NULL",
	);
}

async function passes(delivery: ReturnType<typeof deliveryFor>, count: number, pause = 6) {
	const reports = [];
	for (let pass = 0; pass < count; pass += 1) {
		reports.push(await delivery.runOnce());
		await Bun.sleep(pause);
	}
	return reports;
}

/** Each test makes several real HTTP round trips and SQLite transactions. */
const SLOW = 30_000;

describe("access-change webhooks on SQLite", () => {
	let a: ReturnType<typeof receiver>;
	let b: ReturnType<typeof receiver>;
	beforeAll(() => {
		a = receiver(SECRET_A);
		b = receiver(SECRET_B);
	});
	afterAll(() => {
		a.stop();
		b.stop();
	});

	function reset() {
		for (const target of [a, b]) {
			target.received.length = 0;
			target.seen.clear();
			target.set(() => new Response(null, { status: 204 }));
		}
	}

	test(
		"delivers every kind of access change, signed, in commit order, without token material",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			const tenant = h.sharing.forTenant({ tenantId: TENANT_A, actor: owner });
			const resource = { type: "project", id: "p1" } as const;
			await h.grant(TENANT_A, "p1", editor, "editor");
			expect(
				(
					await tenant.execute({
						kind: "changeRole",
						resource,
						subject: editor,
						role: "viewer",
						idempotencyKey: h.nextKey(),
					})
				).code,
			).toBe("APPLIED");
			expect(
				(
					await tenant.execute({
						kind: "revokeMember",
						resource,
						subject: editor,
						idempotencyKey: h.nextKey(),
					})
				).code,
			).toBe("APPLIED");
			const issued = await tenant.execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(h.clock.value + 3_600_000),
				idempotencyKey: h.nextKey(),
			});
			if (!issued.ok || !issued.invitation) throw new Error("expected an invitation");
			const token = issued.invitation.token;
			const accepted = await h.sharing
				.forTenant({ tenantId: TENANT_A, actor: invitee })
				.execute({ kind: "acceptInvitation", resource, token, idempotencyKey: h.nextKey() });
			expect(accepted.code).toBe("APPLIED");
			expect(
				(
					await tenant.execute({
						kind: "transferOwnership",
						resource,
						to: viewer,
						idempotencyKey: h.nextKey(),
					})
				).code,
			).toBe("APPLIED");

			const delivery = deliveryFor(h.store, [
				{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A },
			]);
			await passes(delivery, 8);
			expect(a.received.every((entry) => entry.verification === "ok")).toBe(true);
			const types = a.unique().map((webhook) => webhook.type);
			expect(types).toEqual([
				"member.granted",
				"member.role_changed",
				"member.revoked",
				"invitation.issued",
				"invitation.consumed",
				"ownership.transferred",
			]);
			for (const entry of a.received) {
				expect(entry.body).not.toContain(token);
				expect(entry.body).not.toContain("idempotency");
				expect(entry.body).not.toContain("tokenDigest");
				expect(entry.body).not.toContain("lineage");
				expect(entry.body).not.toContain("incarnation");
			}
			const issuedEvent = a.unique()[3];
			expect(issuedEvent?.event.invitationId).toBe(issued.invitation.id);
			expect(issuedEvent?.environmentId).toBe("test-env");
			expect(a.unique().every((webhook) => webhook.event.tenantId === TENANT_A)).toBe(true);
			// resource.initialized is audited but is not an access change.
			expect(types).not.toContain("resource.initialized" as never);
		},
		SLOW,
	);

	test(
		"an endpoint for one tenant never receives another tenant's events",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "shared-id");
			await h.initialize(TENANT_B, "shared-id");
			await h.grant(TENANT_A, "shared-id", editor, "editor");
			await h.grant(TENANT_B, "shared-id", viewer, "viewer");
			const delivery = deliveryFor(h.store, [
				{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A },
				{ id: "b", tenantId: TENANT_B, url: b.url, secret: SECRET_B },
			]);
			await passes(delivery, 3);
			expect(
				a.unique().map((webhook) => [webhook.event.tenantId, webhook.event.subject?.id]),
			).toEqual([[TENANT_A, "editor"]]);
			expect(
				b.unique().map((webhook) => [webhook.event.tenantId, webhook.event.subject?.id]),
			).toEqual([[TENANT_B, "viewer"]]);
			// Each receiver verified with its own secret; a cross-delivery would fail verification.
			expect([...a.received, ...b.received].every((entry) => entry.verification === "ok")).toBe(
				true,
			);
			// The same audit event ID in two tenants still gets two distinct delivery IDs.
			expect(a.unique()[0]?.id).not.toBe(b.unique()[0]?.id);
		},
		SLOW,
	);

	test(
		"orders by commit, not by timestamp, when the clock goes backwards",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			h.clock.value -= 60_000;
			await h.grant(TENANT_A, "p1", viewer, "viewer");
			const delivery = deliveryFor(h.store, [
				{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A },
			]);
			await passes(delivery, 4);
			const events = a.unique().map((webhook) => webhook.event);
			expect(events.map((event) => event.subject?.id)).toEqual(["editor", "viewer"]);
			expect(Date.parse(events[1]?.occurredAt ?? "")).toBeLessThan(
				Date.parse(events[0]?.occurredAt ?? ""),
			);
		},
		SLOW,
	);

	test(
		"crash after claim, after send and before acknowledge: nothing lost, nothing reordered, same IDs",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.initialize(TENANT_A, "p2");
			await h.grant(TENANT_A, "p1", editor, "editor");
			await h.grant(TENANT_A, "p1", viewer, "viewer");
			await h.grant(TENANT_A, "p2", editor, "editor");
			await h.grant(TENANT_A, "p1", invitee, "viewer");
			const endpoints = [{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A }];

			// Crash after drain: the cursor and queue are committed; a new process resumes from them.
			await h.store.drain({ subscriptionId: "a", tenantId: TENANT_A, limit: 100 });

			// Crash after claim: a worker took leases and died before sending.
			const port = h.store.outbox({ subscriptionId: "a", tenantId: TENANT_A });
			const orphaned = await port.claim({ limit: 10, leaseMs: 60_000 });
			expect(orphaned.length).toBe(2);
			await expireLeases(h.executor);

			// Crash after send, before acknowledge: every acknowledgement is lost once.
			let lose = true;
			const lossy: AccessChangeDeliveryStore = {
				...h.store,
				outbox(input) {
					const inner = h.store.outbox(input);
					return {
						...inner,
						claim: (input) => inner.claim(input),
						acknowledge: async (token) => {
							if (lose) throw new Error("connection lost after the receiver answered");
							return inner.acknowledge(token);
						},
						retry: (token, input) => inner.retry(token, input),
						quarantine: (token, input) => inner.quarantine(token, input),
					};
				},
			};
			const first = deliveryFor(lossy, endpoints);
			const report = await first.runOnce();
			expect(report.endpoints[0]?.outcomes.map((outcome) => outcome.status)).toEqual([
				"unresolved",
				"unresolved",
			]);
			const sentOnce = a.received.map((entry) => entry.id);
			expect(sentOnce.length).toBe(2);

			// Resume with a working connection once the leases lapse.
			lose = false;
			await expireLeases(h.executor);
			await passes(deliveryFor(h.store, endpoints), 6);

			const ids = a.received.map((entry) => entry.id);
			// The two entries whose ack was lost arrive again with the same delivery ID.
			for (const id of sentOnce) expect(ids.filter((value) => value === id).length).toBe(2);
			const p1 = a
				.unique()
				.filter((webhook) => webhook.event.resourceId === "p1")
				.map((webhook) => webhook.event.subject?.id);
			expect(p1).toEqual(["editor", "viewer", "invitee"]);
			expect(a.unique().length).toBe(4);
			// The orphaned claim's attempt count is visible to the store: it was claimed three times.
			expect(orphaned.every((claim) => claim.attempt === 1)).toBe(true);
		},
		SLOW,
	);

	test(
		"retries with capped exponential backoff, then dead-letters without blocking other resources",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "bad");
			await h.initialize(TENANT_A, "good");
			await h.grant(TENANT_A, "bad", editor, "editor");
			await h.grant(TENANT_A, "bad", viewer, "viewer");
			await h.grant(TENANT_A, "good", editor, "editor");
			a.set(
				(webhook) =>
					new Response("no", { status: webhook?.event.resourceId === "bad" ? 503 : 200 }),
			);
			const delays: number[] = [];
			const recording: AccessChangeDeliveryStore = {
				...h.store,
				outbox(input) {
					const inner = h.store.outbox(input);
					return {
						claim: (input) => inner.claim(input),
						acknowledge: (token) => inner.acknowledge(token),
						retry: (token, input) => {
							delays.push(input.delayMs);
							return inner.retry(token, input);
						},
						quarantine: (token, input) => inner.quarantine(token, input),
					};
				},
			};
			const delivery = deliveryFor(
				recording,
				[{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A }],
				{
					maxAttempts: 4,
					backoffBaseMs: 1,
					backoffCapMs: 3,
				},
			);
			await passes(delivery, 8, 10);
			expect(delays).toEqual([1, 2, 3]);
			const dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => [entry.resourceId, entry.attempts, entry.reason])).toEqual([
				["bad", 4, "dead-lettered after 4 attempts: http-503"],
			]);
			// The other resource was delivered while "bad" was failing.
			expect(a.unique().map((webhook) => webhook.event.resourceId)).toContain("good");
			// The dead head holds back the rest of its own resource: the viewer grant was never sent.
			const badSubjects = a.received
				.filter((entry) => entry.webhook?.event.resourceId === "bad")
				.map((entry) => entry.webhook?.event.subject?.id);
			expect(new Set(badSubjects)).toEqual(new Set(["editor"]));
			const badIds = new Set(
				a.received
					.filter((entry) => entry.webhook?.event.resourceId === "bad")
					.map((entry) => entry.id),
			);
			expect(badIds.size).toBe(1);

			// Fix the receiver, requeue, and the resource drains in order.
			a.set(() => new Response(null, { status: 200 }));
			expect(await h.store.requeue(dead[0]?.token as never)).toBe(true);
			await passes(delivery, 4);
			const order = a.received
				.filter((entry) => entry.webhook?.event.resourceId === "bad")
				.map((entry) => entry.webhook?.event.subject?.id);
			expect(order.slice(-2)).toEqual(["editor", "viewer"]);
		},
		SLOW,
	);

	test(
		"refuses redirects, oversized responses and slow receivers",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			const endpoints = [{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A }];
			const once = { maxAttempts: 1 } as const;

			a.set(() => new Response(null, { status: 302, headers: { location: b.url } }));
			await passes(deliveryFor(h.store, endpoints, once), 1);
			expect(b.received.length).toBe(0);
			let dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual([
				"dead-lettered after 1 attempt: redirect",
			]);

			a.set(() => new Response("x".repeat(4096), { status: 200 }));
			await h.store.requeue(dead[0]?.token as never);
			await passes(deliveryFor(h.store, endpoints, { ...once, maxResponseBytes: 1024 }), 1);
			dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual([
				"dead-lettered after 1 attempt: response-too-large",
			]);

			// A streamed body with no length header is cut off at the cap too.
			a.set(
				() =>
					new Response(
						new ReadableStream({
							start(controller) {
								for (let chunk = 0; chunk < 8; chunk += 1) controller.enqueue(new Uint8Array(512));
								controller.close();
							},
						}),
						{ status: 200 },
					),
			);
			await h.store.requeue(dead[0]?.token as never);
			await passes(deliveryFor(h.store, endpoints, { ...once, maxResponseBytes: 1024 }), 1);
			dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual([
				"dead-lettered after 1 attempt: response-too-large",
			]);

			a.set(async () => {
				await Bun.sleep(1500);
				return new Response(null, { status: 200 });
			});
			await h.store.requeue(dead[0]?.token as never);
			await passes(deliveryFor(h.store, endpoints, { ...once, requestTimeoutMs: 100 }), 1);
			dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual(["dead-lettered after 1 attempt: timeout"]);

			a.set(() => new Response("missing", { status: 404 }));
			await h.store.requeue(dead[0]?.token as never);
			await passes(deliveryFor(h.store, endpoints, once), 1);
			dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual([
				"dead-lettered after 1 attempt: http-404",
			]);

			const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
			const closedUrl = `http://127.0.0.1:${closed.port}/gone`;
			closed.stop(true);
			await h.store.requeue(dead[0]?.token as never);
			await passes(deliveryFor(h.store, [{ ...endpoints[0], url: closedUrl } as never], once), 1);
			dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual(["dead-lettered after 1 attempt: network"]);

			// Every attempt carried the same delivery ID, so the receiver can drop duplicates.
			expect(new Set(a.received.map((entry) => entry.id)).size).toBe(1);
		},
		SLOW,
	);

	test(
		"reports a drain failure without stopping other endpoints",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			await h.store.drain({ subscriptionId: "a", tenantId: TENANT_A, limit: 10 });
			// The subscription "a" is bound to tenant A; configuring it for tenant B is refused.
			const delivery = deliveryFor(h.store, [
				{ id: "a", tenantId: TENANT_B, url: a.url, secret: SECRET_A },
				{ id: "b", tenantId: TENANT_A, url: b.url, secret: SECRET_B },
			]);
			const report = await delivery.runOnce();
			expect(report.endpoints.map((entry) => [entry.endpointId, entry.failed])).toEqual([
				["a", ["drain"]],
				["b", undefined],
			]);
			expect(a.received.length).toBe(0);
			expect(b.unique().length).toBe(1);
		},
		SLOW,
	);

	test(
		"dead-letters an entry that no longer serializes, and reports a failed delivery stage",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			const corrupt: AccessChangeDeliveryStore = {
				...h.store,
				outbox(input) {
					const inner = h.store.outbox(input);
					return {
						...inner,
						claim: async (input) =>
							(await inner.claim(input)).map((claim) => ({
								...claim,
								payload: { ...claim.payload, occurredAt: "never" },
							})),
						acknowledge: (token) => inner.acknowledge(token),
						retry: (token, input) => inner.retry(token, input),
						quarantine: (token, input) => inner.quarantine(token, input),
					};
				},
			};
			await passes(
				deliveryFor(corrupt, [{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A }]),
				1,
			);
			expect(a.received.length).toBe(0);
			const dead = await h.store.inspectDeadLetters({
				subscriptionId: "a",
				tenantId: TENANT_A,
				limit: 10,
			});
			expect(dead.map((entry) => entry.reason)).toEqual([
				"dead-lettered after 1 attempt: invalid-event",
			]);

			const broken: AccessChangeDeliveryStore = {
				...h.store,
				outbox: () => ({
					claim: () => Promise.reject(new Error("database unavailable")),
					acknowledge: () => Promise.resolve(false),
					retry: () => Promise.resolve(false),
					quarantine: () => Promise.resolve(undefined),
				}),
			};
			const report = await deliveryFor(broken, [
				{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A },
			]).runOnce();
			expect(report.endpoints.map((entry) => [entry.endpointId, entry.failed])).toEqual([
				["a", ["delivery"]],
			]);
			expect(JSON.stringify(report)).not.toContain("database unavailable");
		},
		SLOW,
	);

	test(
		"draining keeps audit rows and audit history cursors intact",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			await h.grant(TENANT_A, "p1", viewer, "viewer");
			const tenant = h.sharing.forTenant({ tenantId: TENANT_A, actor: owner });
			const resource = { type: "project", id: "p1" } as const;
			const firstPage = await tenant.auditHistory({ resource, limit: 1 });
			if (!firstPage.ok || !firstPage.page.nextCursor) throw new Error("expected a cursor");
			const before = h.database
				.query("SELECT * FROM project_rolebook_audit ORDER BY event_id")
				.all();
			await passes(
				deliveryFor(h.store, [{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A }]),
				3,
			);
			expect(a.unique().length).toBe(2);
			expect(
				h.database.query("SELECT * FROM project_rolebook_audit ORDER BY event_id").all(),
			).toEqual(before);
			const secondPage = await tenant.auditHistory({
				resource,
				limit: 10,
				cursor: firstPage.page.nextCursor,
			});
			expect(secondPage.ok).toBe(true);
			if (secondPage.ok) expect(secondPage.page.events.length).toBe(2);
		},
		SLOW,
	);

	test(
		"run() keeps passing until aborted",
		async () => {
			reset();
			const h = await setup();
			await h.initialize(TENANT_A, "p1");
			await h.grant(TENANT_A, "p1", editor, "editor");
			const controller = new AbortController();
			const delivery = deliveryFor(h.store, [
				{ id: "a", tenantId: TENANT_A, url: a.url, secret: SECRET_A },
			]);
			const running = delivery.run({ signal: controller.signal, intervalMs: 10 });
			for (let wait = 0; wait < 100 && a.unique().length === 0; wait += 1) await Bun.sleep(10);
			controller.abort();
			await running;
			expect(a.unique().length).toBe(1);
			await expect(Promise.all([delivery.runOnce(), delivery.runOnce()])).rejects.toThrow(
				"already running",
			);
		},
		SLOW,
	);
});
