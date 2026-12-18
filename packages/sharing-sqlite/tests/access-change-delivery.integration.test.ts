import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import type { AccessChangeDeadLetterToken, OutboxDeliveryToken } from "@rolebook/sharing";
import { sharingAdapterContractSubjects } from "@rolebook/sharing-testkit";
import type { OwnedExecutor } from "../src/bun.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	AccessChangeDeliveryError,
	applyAccessChangeDeliveryMigrations,
	applyResourceSharingMigrations,
	createAccessChangeDeliveryMigrations,
	createSqliteAccessChangeDeliveryStore,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	ContractClock,
	contractSharing,
	contractTenant,
	resource,
	temporaryDirectory,
	sqlAll,
	sqlGet,
	sqlRun,
} from "./support.js";

const { owner, editor, viewer } = sharingAdapterContractSubjects;
const QUEUE = "hooks_access_delivery_v1";
const AUDIT = "project_rolebook_audit";
const DOCUMENT_AUDIT = "document_rolebook_audit";
const OTHER_TENANT = "tenant-other";

const documents = {
	resourceType: "document",
	table: "document",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "document", id: String(row.id) }),
} as const satisfies SqliteResourceDescriptor;

const deliveryOptions = { tablePrefix: "hooks", resources: [resource, documents] } as const;

/** An audit row as a writer of an earlier release inserts it: no delivery position. */
async function insertAudit(
	executor: ParameterizedSqliteExecutor,
	row: {
		readonly table?: string;
		readonly id: string;
		readonly tenantId?: string;
		readonly resourceId?: string;
		readonly action?: string;
		readonly subject?: string;
	},
) {
	await executor.query(
		`INSERT INTO ${row.table ?? AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES (?, ?, ?, 'user', 'owner', ?, 'user', ?, 1735689600000, ?)`,
		[
			row.id,
			row.tenantId ?? contractTenant,
			row.resourceId ?? "p1",
			row.action ?? "member.granted",
			row.subject ?? "editor",
			`key-${row.id}`,
		],
	);
}

async function setup(path = ":memory:", options: { readonly delivery?: boolean } = {}) {
	const executor = createBunSqliteExecutor(path);
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await executor.query(
		"CREATE TABLE document (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	for (const subject of [owner, editor, viewer])
		await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
			contractTenant,
			subject.id,
		]);
	await applyResourceSharingMigrations(executor, resource);
	await applyResourceSharingMigrations(executor, documents);
	if (options.delivery !== false)
		await applyAccessChangeDeliveryMigrations(executor, deliveryOptions);
	const clock = new ContractClock();
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		clock,
		lockEligibleSubjects: createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		}),
	});
	const sharing = contractSharing(adapter, clock);
	const store = createSqliteAccessChangeDeliveryStore({
		executor,
		tablePrefix: "hooks",
		environmentId: "env-test",
		resources: [resource],
	});
	let keys = 0;
	return {
		database: executor,
		executor,
		clock,
		store,
		port: (subscriptionId = "s1", tenantId = contractTenant) =>
			store.outbox({ subscriptionId, tenantId }),
		async initialize(id: string) {
			await withImmediateTransaction(executor, async (transaction) => {
				await transaction.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
					[contractTenant, id],
				);
				await adapter.initializeResourceInTransaction(transaction, {
					tenantId: contractTenant,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: clock.now(),
				});
			});
		},
		async grant(id: string, subject: ResourceRef, role: "editor" | "viewer" = "viewer") {
			const result = await sharing.forTenant({ tenantId: contractTenant, actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id },
				subject,
				role,
				idempotencyKey: `key-${++keys}`,
			});
			expect(result.code).toBe("APPLIED");
		},
	};
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function drainAll(store: Harness["store"], subscriptionId = "s1") {
	return store.drain({ subscriptionId, tenantId: contractTenant, limit: 100 });
}

async function cursorPosition(database: OwnedExecutor, subscriptionId = "s1") {
	return (
		(await sqlGet(
			database,
			"SELECT position_seq FROM hooks_access_cursor_v1 WHERE subscription_id = ?",
			subscriptionId,
		)) as { position_seq: number } | null
	)?.position_seq;
}

describe("SQLite access-change delivery store", () => {
	test("migrations are repeatable and refuse a drifted definition", async () => {
		const h = await setup(":memory:", { delivery: false });
		await applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions);
		await applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions);
		expect(createAccessChangeDeliveryMigrations(deliveryOptions).map((step) => step.name)).toEqual([
			"access-change-delivery:hooks_access_subscription_v1",
			"access-change-delivery:hooks_access_position_v1",
			"access-change-delivery:hooks_access_cursor_v1",
			"access-change-delivery:hooks_access_delivery_v1",
			"access-change-delivery:hooks_access_delivery_head_idx",
			"access-change-delivery:hooks_access_delivery_dead_idx",
			"access-change-delivery:hooks_access_delivery_done_idx",
			"access-change-delivery:project_rolebook_audit_delivery_position",
			"access-change-delivery:document_rolebook_audit_delivery_position",
		]);
		await sqlRun(h.database, "DROP INDEX hooks_access_delivery_dead_idx");
		await sqlRun(h.database, `CREATE INDEX hooks_access_delivery_dead_idx ON ${QUEUE} (event_id)`);
		await expect(applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions)).rejects.toThrow(
			"Incompatible access-change delivery schema",
		);
		expect(() =>
			createAccessChangeDeliveryMigrations({ ...deliveryOptions, tablePrefix: "Bad-Prefix" }),
		).toThrow(TypeError);
		expect(() =>
			createAccessChangeDeliveryMigrations({ tablePrefix: "hooks", resources: [] }),
		).toThrow(TypeError);
		expect(() =>
			createAccessChangeDeliveryMigrations({
				tablePrefix: "hooks",
				resources: [resource, resource],
			}),
		).toThrow(TypeError);
	});

	test("every new audit row gets a commit-order position; rows without one are never delivered", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		const positions = await sqlAll(
			h.database,
			`SELECT action, delivery_seq FROM ${AUDIT} ORDER BY delivery_seq`,
		);
		expect(positions).toEqual([
			{ action: "resource.initialized", delivery_seq: 1 },
			{ action: "member.granted", delivery_seq: 2 },
		]);
		await sqlRun(h.database, `UPDATE ${AUDIT} SET delivery_seq = NULL`);
		expect((await drainAll(h.store)).enqueued).toBe(0);
	});

	test("rows written before the delivery migration are not delivered; rows after it are", async () => {
		const h = await setup(":memory:", { delivery: false });
		await h.initialize("p1");
		await h.grant("p1", editor);
		await applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions);
		expect((await drainAll(h.store)).enqueued).toBe(0);
		await h.grant("p1", viewer);
		expect((await drainAll(h.store)).enqueued).toBe(1);
	});

	test("an upgrade adds the column to an existing audit table and keeps old rows undelivered", async () => {
		const h = await setup(":memory:", { delivery: false });
		const database = h.database;
		await h.initialize("p1");
		await h.grant("p1", editor);
		// The audit table as an earlier release created it: no delivery_seq column.
		await sqlRun(database, `DROP INDEX ${AUDIT}_delivery_idx`);
		await sqlRun(database, `ALTER TABLE ${AUDIT} DROP COLUMN delivery_seq`);
		await applyResourceSharingMigrations(h.executor, resource);
		const columns = await sqlAll(database, `SELECT name FROM pragma_table_info('${AUDIT}')`);
		expect(columns).toContainEqual({ name: "delivery_seq" });
		await applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions);
		expect((await drainAll(h.store)).enqueued).toBe(0);
		await h.grant("p1", viewer);
		expect((await drainAll(h.store)).enqueued).toBe(1);
	});

	test("a row written by a writer of an earlier release, which sets no position, is still delivered", async () => {
		const h = await setup();
		await h.initialize("p1");
		await insertAudit(h.executor, { id: "old-writer" });
		const row = (await sqlGet(
			h.database,
			`SELECT delivery_seq FROM ${AUDIT} WHERE event_id = 'old-writer'`,
		)) as { delivery_seq: number | null };
		expect(row.delivery_seq).toBe(2);
		expect((await drainAll(h.store)).enqueued).toBe(1);
		const [claim] = await h.port().claim({ limit: 5, leaseMs: 60_000 });
		expect(claim?.payload.id).toBe("old-writer");
	});

	test("deleting audit rows never makes a position be used twice", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await h.grant("p1", viewer);
		expect((await drainAll(h.store)).enqueued).toBe(2);
		expect(await cursorPosition(h.database)).toBe(3);
		// External retention removes every audit row the cursor has passed.
		await sqlRun(h.database, `DELETE FROM ${AUDIT}`);
		await insertAudit(h.executor, { id: "after-retention", subject: "viewer" });
		const row = (await sqlGet(
			h.database,
			`SELECT delivery_seq FROM ${AUDIT} WHERE event_id = 'after-retention'`,
		)) as { delivery_seq: number };
		expect(row.delivery_seq).toBe(4);
		expect((await drainAll(h.store)).enqueued).toBe(1);
	});

	test("a drain never passes a row that is not committed yet", async () => {
		const directory = temporaryDirectory();
		try {
			const path = join(directory.path, "delivery.sqlite");
			const h = await setup(path);
			await h.initialize("p1");
			await drainAll(h.store);
			const writer = new Database(path);
			writer.run("PRAGMA busy_timeout = 0");
			writer.run("BEGIN IMMEDIATE");
			writer.run(
				`INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('held', ?, 'p1', 'user', 'owner', 'member.granted', 'user', 'editor', 0, 'held')`,
				[contractTenant],
			);
			await sqlRun(h.database, "PRAGMA busy_timeout = 0");
			// The uncommitted row is invisible to the drain, which reads without the write lock.
			expect((await drainAll(h.store)).enqueued).toBe(0);
			writer.run("COMMIT");
			writer.close();
			expect((await drainAll(h.store)).enqueued).toBe(1);
			await h.database.close();
		} finally {
			directory.dispose();
		}
	});

	test("a drain rerun from an older cursor never queues an entry twice", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await h.grant("p1", viewer);
		expect(await drainAll(h.store)).toEqual({ enqueued: 2, caughtUp: true });
		await sqlRun(h.database, "UPDATE hooks_access_cursor_v1 SET position_seq = 0");
		expect(await drainAll(h.store)).toEqual({ enqueued: 0, caughtUp: true });
		expect(await sqlGet(h.database, `SELECT count(*) AS count FROM ${QUEUE}`)).toEqual({
			count: 2,
		});
		await sqlRun(h.database, "UPDATE hooks_access_cursor_v1 SET position_seq = 0");
		expect(
			await h.store.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 1 }),
		).toEqual({ enqueued: 0, caughtUp: false });
	});

	test("the cursor moves past rows that are not access changes, so a pass does bounded work", async () => {
		const h = await setup();
		for (let index = 0; index < 5; index += 1)
			await insertAudit(h.executor, { id: `deleted-${index}`, action: "resource.deleted" });
		const drain = () => h.store.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 2 });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: false });
		expect(await cursorPosition(h.database)).toBe(2);
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: false });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: true });
		expect(await cursorPosition(h.database)).toBe(5);
		// Another tenant's rows are never read for this subscription.
		await insertAudit(h.executor, { id: "foreign", tenantId: OTHER_TENANT });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: true });
		expect(await cursorPosition(h.database)).toBe(5);
	});

	test("claim, retry, dead-letter and requeue are fenced by the exact generation", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		const port = h.port();
		const [first] = await port.claim({ limit: 5, leaseMs: 60_000 });
		if (!first) throw new Error("expected a claim");
		expect(first.attempt).toBe(1);
		expect(first.kind).toBe("member.granted");
		expect(first.deliveryToken.eventId).toBe(`s1/${first.eventId}`);
		expect(await port.retry(first.deliveryToken, { delayMs: 0 })).toBe(true);
		expect(await port.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await port.acknowledge(first.deliveryToken)).toBe(false);
		expect(await port.quarantine(first.deliveryToken, { reason: "stale" })).toBeUndefined();
		const [second] = await port.claim({ limit: 5, leaseMs: 60_000 });
		if (!second) throw new Error("expected a second claim");
		expect(second.attempt).toBe(2);
		expect(second.eventId).toBe(first.eventId);
		const quarantined = await port.quarantine(second.deliveryToken, {
			reason: "dead-lettered after 2 attempts: network",
		});
		expect(quarantined?.eventId).toBe(`s1/${first.eventId}`);
		const [dead] = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		expect(dead).toMatchObject({
			eventId: first.eventId,
			kind: "member.granted",
			resourceType: "project",
			resourceId: "p1",
			attempts: 2,
			reason: "dead-lettered after 2 attempts: network",
		});
		expect(dead?.deadAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(await port.claim({ limit: 5, leaseMs: 60_000 })).toEqual([]);
		expect(
			await h.store.requeue({
				...(dead?.token as AccessChangeDeadLetterToken),
				environmentId: "env-other",
			}),
		).toBe(false);
		expect(await h.store.requeue(dead?.token as AccessChangeDeadLetterToken)).toBe(true);
		const [third] = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(third?.attempt).toBe(1);
		expect(await port.acknowledge(third?.deliveryToken as OutboxDeliveryToken)).toBe(true);
		expect(
			await port.acknowledge({
				...(third?.deliveryToken as OutboxDeliveryToken),
				environmentId: "env-other",
			}),
		).toBe(false);
		expect(
			await port.retry(
				{ ...(third?.deliveryToken as OutboxDeliveryToken), environmentId: "env-other" },
				{ delayMs: 0 },
			),
		).toBe(false);
	});

	test("settlement after the lease expired is refused, even before another worker reclaims", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		const port = h.port();
		const [claim] = await port.claim({ limit: 5, leaseMs: 60_000 });
		if (!claim) throw new Error("expected a claim");
		await sqlRun(h.database, `UPDATE ${QUEUE} SET lease_until = 0`);
		expect(await port.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await port.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await port.quarantine(claim.deliveryToken, { reason: "late" })).toBeUndefined();
		const [reclaimed] = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(reclaimed?.attempt).toBe(2);
		expect(await port.acknowledge(reclaimed?.deliveryToken as OutboxDeliveryToken)).toBe(true);
	});

	test("an entry that was never claimed cannot be settled with generation 0", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		const { event_id: eventId } = (await sqlGet(h.database, `SELECT event_id FROM ${QUEUE}`)) as {
			event_id: string;
		};
		const token = { environmentId: "env-test", eventId: `s1/${eventId}`, generation: "0" };
		await expect(h.port().acknowledge(token)).rejects.toThrow(TypeError);
		await expect(h.port().quarantine(token, { reason: "x" })).rejects.toThrow(TypeError);
		expect(await sqlGet(h.database, `SELECT delivered_at, dead_at FROM ${QUEUE}`)).toEqual({
			delivered_at: null,
			dead_at: null,
		});
	});

	test("a token of one subscription never settles the same event queued for another", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store, "s1");
		await drainAll(h.store, "s2");
		const [one] = await h.port("s1").claim({ limit: 5, leaseMs: 60_000 });
		const [two] = await h.port("s2").claim({ limit: 5, leaseMs: 60_000 });
		if (!one || !two) throw new Error("expected both claims");
		expect(one.eventId).toBe(two.eventId);
		expect(one.deliveryToken.generation).toBe(two.deliveryToken.generation);
		expect(await h.port("s2").acknowledge(one.deliveryToken)).toBe(false);
		expect(await h.port("s2").retry(one.deliveryToken, { delayMs: 0 })).toBe(false);
		const delivered = await sqlAll(
			h.database,
			`SELECT subscription_id FROM ${QUEUE} WHERE delivered_at IS NOT NULL`,
		);
		expect(delivered).toEqual([]);
		expect(await h.port("s2").acknowledge(two.deliveryToken)).toBe(true);
	});

	test("a subscription is bound to one tenant across resource types and stores", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		// Subscription "crm" queues tenant A's project change and has not delivered it yet.
		expect((await drainAll(h.store, "crm")).enqueued).toBe(1);
		// The same subscription ID, reconfigured for another tenant with a store over a resource
		// type it never drained, must neither drain nor see tenant A's queued change.
		await insertAudit(h.executor, {
			table: DOCUMENT_AUDIT,
			id: "doc-b",
			tenantId: OTHER_TENANT,
			resourceId: "d1",
		});
		const documentStore = createSqliteAccessChangeDeliveryStore({
			executor: h.executor,
			tablePrefix: "hooks",
			environmentId: "env-test",
			resources: [documents],
		});
		await expect(
			documentStore.drain({ subscriptionId: "crm", tenantId: OTHER_TENANT, limit: 10 }),
		).rejects.toThrow("bound to another tenant");
		expect(
			await documentStore
				.outbox({ subscriptionId: "crm", tenantId: OTHER_TENANT })
				.claim({ limit: 10, leaseMs: 60_000 }),
		).toEqual([]);
		expect(
			await sqlGet(
				h.database,
				"SELECT count(*) AS count FROM hooks_access_cursor_v1 WHERE resource_type = 'document'",
			),
		).toEqual({ count: 0 });
		// Its own tenant still gets it.
		const [claim] = await h.port("crm").claim({ limit: 10, leaseMs: 60_000 });
		expect(claim?.payload.tenantId).toBe(contractTenant);
	});

	test("binds a subscription to one environment", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		const other = createSqliteAccessChangeDeliveryStore({
			executor: h.executor,
			tablePrefix: "hooks",
			environmentId: "env-other",
			resources: [resource],
		});
		expect(
			await other
				.outbox({ subscriptionId: "s1", tenantId: contractTenant })
				.claim({ limit: 5, leaseMs: 1000 }),
		).toEqual([]);
		expect(
			await other.inspectDeadLetters({ subscriptionId: "s1", tenantId: contractTenant, limit: 5 }),
		).toEqual([]);
		expect(
			(await other.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 10 })).enqueued,
		).toBe(1);
	});

	test("prunes delivered entries only, oldest first, within the limit", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.initialize("p2");
		await h.grant("p1", editor);
		await h.grant("p2", editor);
		await h.grant("p1", viewer);
		await drainAll(h.store);
		const port = h.port();
		const prune = (retainMs: number, limit = 10) =>
			h.store.pruneDelivered({ subscriptionId: "s1", tenantId: contractTenant, retainMs, limit });
		const claims = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(claims.length).toBe(2);
		for (const claim of claims) expect(await port.acknowledge(claim.deliveryToken)).toBe(true);
		expect(await prune(60_000)).toBe(0);
		expect(
			await h.store.pruneDelivered({
				subscriptionId: "s1",
				tenantId: OTHER_TENANT,
				retainMs: 0,
				limit: 10,
			}),
		).toBe(0);
		expect(await prune(0, 1)).toBe(1);
		expect(await prune(0)).toBe(1);
		expect(await prune(0)).toBe(0);
		// The undelivered entry stays, and the drain never queues the pruned ones again.
		expect(await sqlGet(h.database, `SELECT count(*) AS count FROM ${QUEUE}`)).toEqual({
			count: 1,
		});
		expect((await drainAll(h.store)).enqueued).toBe(0);
		const [next] = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(next?.payload.resourceId).toBe("p1");
	});

	test("a retry delay holds the entry back until it is due", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		const port = h.port();
		const [claim] = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(await port.retry(claim?.deliveryToken as never, { delayMs: 300_000 })).toBe(true);
		expect(await port.claim({ limit: 5, leaseMs: 60_000 })).toEqual([]);
		await sqlRun(h.database, `UPDATE ${QUEUE} SET next_attempt_at = 0`);
		expect((await port.claim({ limit: 5, leaseMs: 60_000 })).length).toBe(1);
	});

	test("refuses invalid input before any storage access", async () => {
		const h = await setup();
		const port = h.port();
		const token = { environmentId: "env-test", eventId: "s1/evt_x", generation: "1" };
		const create = (overrides: object) =>
			createSqliteAccessChangeDeliveryStore({
				executor: h.executor,
				tablePrefix: "hooks",
				environmentId: "e",
				resources: [resource],
				...overrides,
			});
		expect(() => create({ environmentId: "" })).toThrow(TypeError);
		expect(() => create({ resources: [] })).toThrow(TypeError);
		expect(() => create({ resources: [resource, resource] })).toThrow(TypeError);
		expect(() => h.store.outbox({ subscriptionId: "bad id", tenantId: contractTenant })).toThrow(
			TypeError,
		);
		expect(() => h.store.outbox({ subscriptionId: "s1", tenantId: "" })).toThrow(TypeError);
		await expect(
			h.store.drain({ subscriptionId: "bad id", tenantId: contractTenant, limit: 1 }),
		).rejects.toThrow(TypeError);
		await expect(h.store.drain({ subscriptionId: "s1", tenantId: "", limit: 1 })).rejects.toThrow(
			TypeError,
		);
		await expect(
			h.store.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 0 }),
		).rejects.toThrow(RangeError);
		await expect(port.claim({ limit: 0, leaseMs: 1 })).rejects.toThrow(RangeError);
		await expect(port.claim({ limit: 1, leaseMs: 300_001 })).rejects.toThrow(RangeError);
		await expect(port.retry(token, { delayMs: -1 })).rejects.toThrow(RangeError);
		await expect(port.quarantine(token, { reason: " " })).rejects.toThrow(TypeError);
		await expect(port.acknowledge({ ...token, generation: "01" })).rejects.toThrow(TypeError);
		expect(await port.acknowledge({ ...token, eventId: "evt_x" })).toBe(false);
		const prune = (overrides: object) =>
			h.store.pruneDelivered({
				subscriptionId: "s1",
				tenantId: contractTenant,
				retainMs: 0,
				limit: 1,
				...overrides,
			});
		await expect(prune({ subscriptionId: "bad id" })).rejects.toThrow(TypeError);
		await expect(prune({ tenantId: "" })).rejects.toThrow(TypeError);
		await expect(prune({ limit: 1001 })).rejects.toThrow(RangeError);
		await expect(prune({ retainMs: -1 })).rejects.toThrow(RangeError);
		await expect(
			h.store.inspectDeadLetters({ subscriptionId: "bad id", tenantId: contractTenant, limit: 1 }),
		).rejects.toThrow(TypeError);
		await expect(
			h.store.inspectDeadLetters({ subscriptionId: "s1", tenantId: contractTenant, limit: 1001 }),
		).rejects.toThrow(RangeError);
		await expect(
			h.store.discardDeadLetter({ ...token, subscriptionId: "s1", tenantId: "" }),
		).rejects.toThrow(TypeError);
		await expect(
			h.store.requeue({ ...token, tenantId: contractTenant, subscriptionId: "bad id" }),
		).rejects.toThrow(TypeError);
		expect(h.store.resourceTypes).toEqual(["project"]);
	});

	test("fails closed on rows that do not decode", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		await sqlRun(h.database, `UPDATE ${QUEUE} SET dead_at = 1, dead_reason = ''`);
		await expect(
			h.store.inspectDeadLetters({ subscriptionId: "s1", tenantId: contractTenant, limit: 5 }),
		).rejects.toBeInstanceOf(AccessChangeDeliveryError);

		await sqlRun(h.database, `UPDATE ${AUDIT} SET actor_id = '' WHERE action = 'member.granted'`);
		await expect(drainAll(h.store, "s2")).rejects.toMatchObject({ code: "invalid-row" });
		await sqlRun(h.database, "UPDATE hooks_access_subscription_v1 SET tenant_id = ''");
		await expect(drainAll(h.store)).rejects.toMatchObject({ code: "invalid-row" });
	});

	test("a claimed entry that does not decode is dead-lettered alone; the rest are handed out", async () => {
		const h = await setup();
		for (const id of ["p1", "p2", "p3"]) await h.initialize(id);
		await h.grant("p1", editor);
		await h.grant("p2", editor);
		await h.grant("p3", editor);
		await drainAll(h.store);
		const queued = (await sqlAll(
			h.database,
			`SELECT event_id, resource_id FROM ${QUEUE} ORDER BY resource_id`,
		)) as { event_id: string; resource_id: string }[];
		await sqlRun(h.database, `UPDATE ${QUEUE} SET payload = '{"id":"x"}' WHERE resource_id = 'p1'`);
		await sqlRun(
			h.database,
			`UPDATE ${QUEUE} SET payload = replace(payload, ?, 'tenant-other') WHERE resource_id = 'p2'`,
			[contractTenant],
		);
		const claims = await h.port().claim({ limit: 5, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["p3"]);
		const dead = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		// Dead letters are listed by time and ID, not in delivery order; sort for a stable comparison.
		expect(dead.map((entry) => [entry.resourceId, entry.reason, entry.kind]).sort()).toEqual([
			["p1", "dead-lettered: the stored entry does not decode", "member.granted"],
			["p2", "dead-lettered: the stored entry does not decode", "member.granted"],
		]);
		await sqlRun(h.database, `UPDATE ${QUEUE} SET kind = 'unknown' WHERE resource_id = 'p1'`);
		const listed = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		expect(listed.find((entry) => entry.resourceId === "p1")?.kind).toBeUndefined();
		// After every lease expires only the healthy entry comes back; the bad ones stay set aside.
		await sqlRun(h.database, `UPDATE ${QUEUE} SET lease_until = 0 WHERE delivered_at IS NULL`);
		const again = await h.port().claim({ limit: 5, leaseMs: 60_000 });
		expect(again.map((claim) => claim.payload.resourceId)).toEqual(["p3"]);
		expect(queued.length).toBe(3);
	});

	test("an empty or mismatched entry in a claimed batch is set aside; the rest go out", async () => {
		const h = await setup();
		for (const id of ["p1", "p2", "p3"]) await h.initialize(id);
		for (const id of ["p1", "p2", "p3"]) await h.grant(id, editor);
		await drainAll(h.store);
		await sqlRun(h.database, `UPDATE ${QUEUE} SET event_id = '' WHERE resource_id = 'p1'`);
		// A payload copied from another resource of the same tenant.
		await sqlRun(
			h.database,
			`UPDATE ${QUEUE} SET payload = replace(payload, '"resourceId":"p2"', '"resourceId":"p9"') WHERE resource_id = 'p2'`,
		);
		const port = h.port();
		const claims = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["p3"]);
		expect((port.takeDeadLettered?.() ?? []).length).toBe(2);
		expect(port.takeDeadLettered?.()).toEqual([]);
		const dead = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		expect(dead.map((entry) => entry.resourceId).sort()).toEqual(["p1", "p2"]);
		const empty = dead.find((entry) => entry.eventId === "");
		expect(await h.store.discardDeadLetter(empty?.token as AccessChangeDeadLetterToken)).toBe(true);
	});

	test("a bad entry at the last generation is left to its lease, not overflowed", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.initialize("p2");
		await h.grant("p1", editor);
		await h.grant("p2", editor);
		await drainAll(h.store);
		await sqlRun(
			h.database,
			`UPDATE ${QUEUE} SET payload = '{"id":"x"}', claim_generation = 9223372036854775806 WHERE resource_id = 'p1'`,
		);
		const claims = await h.port().claim({ limit: 5, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["p2"]);
		expect(
			await sqlGet(
				h.database,
				`SELECT dead_at, CAST(claim_generation AS TEXT) AS generation FROM ${QUEUE} WHERE resource_id = 'p1'`,
			),
		).toEqual({ dead_at: null, generation: "9223372036854775807" });
	});

	test("discard refuses a live entry, a leased dead letter and another tenant's token", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.initialize("p2");
		await h.grant("p1", editor);
		await h.grant("p2", editor);
		await drainAll(h.store);
		const port = h.port();
		const claims = await port.claim({ limit: 5, leaseMs: 60_000 });
		const live = claims[1];
		await port.quarantine(claims[0]?.deliveryToken as OutboxDeliveryToken, { reason: "bad" });
		const [dead] = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		if (!dead || !live) throw new Error("expected a dead letter and a live claim");
		expect(
			await h.store.discardDeadLetter({
				...dead.token,
				eventId: live.eventId,
				generation: live.deliveryToken.generation,
			}),
		).toBe(false);
		expect(await h.store.discardDeadLetter({ ...dead.token, tenantId: OTHER_TENANT })).toBe(false);
		expect(await h.store.requeue({ ...dead.token, tenantId: OTHER_TENANT })).toBe(false);
		await sqlRun(
			h.database,
			`UPDATE ${QUEUE} SET lease_until = 9999999999999 WHERE dead_at IS NOT NULL`,
		);
		expect(await h.store.discardDeadLetter(dead.token)).toBe(false);
		await sqlRun(h.database, `UPDATE ${QUEUE} SET lease_until = NULL WHERE dead_at IS NOT NULL`);
		expect(await h.store.discardDeadLetter(dead.token)).toBe(true);
	});

	test("reinstalling after the counter row was lost never reuses a position a cursor passed", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await h.grant("p1", viewer);
		await drainAll(h.store);
		expect(await cursorPosition(h.database)).toBe(3);
		// Retention removed the drained rows, then the counter row was lost.
		await sqlRun(h.database, `DELETE FROM ${AUDIT}`);
		await sqlRun(h.database, "DELETE FROM hooks_access_position_v1");
		await applyAccessChangeDeliveryMigrations(h.executor, deliveryOptions);
		await insertAudit(h.executor, { id: "after-repair", subject: "viewer" });
		const row = (await sqlGet(
			h.database,
			`SELECT delivery_seq FROM ${AUDIT} WHERE event_id = 'after-repair'`,
		)) as { delivery_seq: number };
		expect(row.delivery_seq).toBe(4);
		expect((await drainAll(h.store)).enqueued).toBe(1);
	});

	test("two audit tables exposing one resource type cannot share a cursor", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		// The documents table, described as a second source of "project".
		const projects2 = { ...documents, resourceType: "project" } as const;
		const store = createSqliteAccessChangeDeliveryStore({
			executor: h.executor,
			tablePrefix: "hooks",
			environmentId: "env-test",
			resources: [projects2],
		});
		await expect(drainAll(store)).rejects.toMatchObject({ code: "source-conflict" });
	});

	test("a cursor another table's store recorded first is a source conflict under lock too", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		// Bound, but no project cursor yet.
		await sqlRun(
			h.database,
			"INSERT INTO hooks_access_subscription_v1 (environment_id, subscription_id, tenant_id) VALUES ('env-test', 's1', ?)",
			[contractTenant],
		);
		let hook: (() => unknown) | undefined = async () =>
			await sqlRun(
				h.database,
				"INSERT INTO hooks_access_cursor_v1 (environment_id, subscription_id, resource_type, position_seq, audit_table, next_ordinal) VALUES ('env-test', 's1', 'project', 0, 'document_rolebook_audit', 1)",
			);
		const hooked: ParameterizedSqliteExecutor = {
			...h.executor,
			query: (sql, values) => h.executor.query(sql, values),
			async transaction(options, operation) {
				const run = hook;
				hook = undefined;
				run?.();
				return h.executor.transaction(options, operation);
			},
		};
		const store = createSqliteAccessChangeDeliveryStore({
			executor: hooked,
			tablePrefix: "hooks",
			environmentId: "env-test",
			resources: [resource],
		});
		await expect(drainAll(store)).rejects.toMatchObject({ code: "source-conflict" });
	});

	test("a drain whose page was discarded does not report caughtUp", async () => {
		const h = await setup();
		await h.initialize("p1");
		await drainAll(h.store);
		await h.grant("p1", editor);
		let hook: (() => Promise<unknown>) | undefined = () =>
			h.store.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 100 });
		const hooked: ParameterizedSqliteExecutor = {
			...h.executor,
			query: (sql, values) => h.executor.query(sql, values),
			async transaction(options, operation) {
				const run = hook;
				hook = undefined;
				if (run) await run();
				return h.executor.transaction(options, operation);
			},
		};
		const store = createSqliteAccessChangeDeliveryStore({
			executor: hooked,
			tablePrefix: "hooks",
			environmentId: "env-test",
			resources: [resource],
		});
		expect(
			await store.drain({ subscriptionId: "s1", tenantId: contractTenant, limit: 10 }),
		).toEqual({
			enqueued: 0,
			caughtUp: false,
		});
	});

	test("a discarded dead letter is gone and no longer holds back its resource", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await h.grant("p1", viewer);
		await drainAll(h.store);
		const port = h.port();
		const [first] = await port.claim({ limit: 5, leaseMs: 60_000 });
		await port.quarantine(first?.deliveryToken as OutboxDeliveryToken, { reason: "bad" });
		expect(await port.claim({ limit: 5, leaseMs: 60_000 })).toEqual([]);
		const [dead] = await h.store.inspectDeadLetters({
			subscriptionId: "s1",
			tenantId: contractTenant,
			limit: 5,
		});
		const token = dead?.token as AccessChangeDeadLetterToken;
		expect(await h.store.discardDeadLetter({ ...token, environmentId: "env-other" })).toBe(false);
		expect(await h.store.discardDeadLetter({ ...token, generation: "1" })).toBe(false);
		expect(await h.store.discardDeadLetter(token)).toBe(true);
		expect(await h.store.discardDeadLetter(token)).toBe(false);
		expect(
			await h.store.inspectDeadLetters({
				subscriptionId: "s1",
				tenantId: contractTenant,
				limit: 5,
			}),
		).toEqual([]);
		const [next] = await port.claim({ limit: 5, leaseMs: 60_000 });
		expect(next?.payload.subject?.id).toBe(viewer.id);
		await expect(h.store.discardDeadLetter({ ...token, subscriptionId: "bad id" })).rejects.toThrow(
			TypeError,
		);
	});

	test("the position trigger reads the counter by key and updates the new row by its primary key", async () => {
		const h = await setup();
		const trigger = (await sqlGet(
			h.database,
			"SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
			`${AUDIT}_delivery_position`,
		)) as { sql: string };
		// No aggregate over the audit table: the cost of an insert does not grow with history.
		expect(trigger.sql).not.toMatch(/MAX\s*\(|COUNT\s*\(/i);
		expect(trigger.sql).not.toMatch(/WHEN NEW\.delivery_seq IS NULL/i);
		const plan = async (sql: string) =>
			((await sqlAll(h.database, `EXPLAIN QUERY PLAN ${sql}`)) as { detail: string }[])
				.map((row) => row.detail)
				.join("; ");
		expect(
			await plan(
				`UPDATE ${AUDIT} SET delivery_seq = 1 WHERE tenant_id = 't' AND resource_id = 'r' AND event_id = 'e'`,
			),
		).toMatch(/USING (PRIMARY KEY|INDEX sqlite_autoindex)/);
		expect(
			await plan(
				`UPDATE hooks_access_position_v1 SET last_seq = last_seq + 1 WHERE audit_table = '${AUDIT}'`,
			),
		).toMatch(/USING (PRIMARY KEY|INDEX sqlite_autoindex)/);
	});

	test("a writer that supplies its own position still gets the next one from the counter", async () => {
		const h = await setup();
		await h.initialize("p1");
		await h.grant("p1", editor);
		await drainAll(h.store);
		expect(await cursorPosition(h.database)).toBe(2);
		await h.executor.query(
			`INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, delivery_seq)
VALUES ('own', ?, 'p1', 'user', 'owner', 'member.granted', 'user', 'viewer', 0, 'own', 1)`,
			[contractTenant],
		);
		const row = (await sqlGet(
			h.database,
			`SELECT delivery_seq FROM ${AUDIT} WHERE event_id = 'own'`,
		)) as { delivery_seq: number };
		expect(row.delivery_seq).toBe(3);
		expect((await drainAll(h.store)).enqueued).toBe(1);
	});

	test("an insert fails rather than going unpositioned when its counter row is missing", async () => {
		const h = await setup();
		await sqlRun(h.database, "DELETE FROM hooks_access_position_v1");
		await expect(insertAudit(h.executor, { id: "lost" })).rejects.toThrow("position counter");
	});

	test("the queue transaction retries SQLITE_BUSY", async () => {
		const directory = temporaryDirectory();
		try {
			const path = join(directory.path, "busy.sqlite");
			const h = await setup(path);
			await h.initialize("p1");
			// Bind the subscription first: binding retries too, and would otherwise absorb the wait.
			await drainAll(h.store, "busy");
			await h.grant("p1", editor);
			await sqlRun(h.database, "PRAGMA busy_timeout = 0");
			const writer = new Database(path);
			writer.run("BEGIN IMMEDIATE");
			setTimeout(() => {
				writer.run("COMMIT");
				writer.close();
			}, 25);
			// The read finds the row without the lock; the queue write meets the held lock, retries,
			// and commits once it is released.
			expect((await drainAll(h.store, "busy")).enqueued).toBe(1);
			await h.database.close();
		} finally {
			directory.dispose();
		}
	});
});
