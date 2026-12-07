import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import type {
	OutboxDeliveryDecision,
	OutboxDeliveryDiagnosticsOptions,
	OutboxDeliveryObservation,
	OutboxDeliverySink,
} from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type AuthorizationDecisionMetadata,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createPolicyStoreMigrations,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteDeliveryWorker,
	createPostgresProtectedWriteOutbox,
	createPostgresProtectedWriteReceipts,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "../src/index.js";
import {
	createMutationJournal,
	mutationJournalSchema,
	protectedIntentDigest,
} from "../src/mutation-journal.js";
import { createPgExecutor } from "../src/pg-executor.js";
import type { ParameterizedSqlExecutor } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";
function first<T>(items: readonly T[]): T {
	const item = items[0];
	if (item === undefined) throw new Error("Expected fixture row");
	return item;
}

const suite = postgresTestUrl ? describe : describe.skip;
suite("run-once delivery PostgreSQL", () => {
	const schema = `ops_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		max: 1,
		connectionTimeoutMillis: 2000,
		connectionString: postgresTestUrl,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool);
	const prefix = "ops";
	const journal = createMutationJournal(prefix);
	const tx = <T>(work: Parameters<typeof executor.transaction<T>>[1]) =>
		executor.transaction({ isolationLevel: "serializable" }, work);
	const routeDescriptor = {
		resourceType: "document",
		table: "document",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "opsdoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], { title: row.title }),
	};
	let bindReceipts!: (
		environmentId: string,
	) => ReturnType<typeof createPostgresProtectedWriteReceipts>;
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(mutationJournalSchema(prefix));
		await executor.query(
			`CREATE TABLE document (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL, PRIMARY KEY (tenant_id, id))`,
		);
		for (const migration of createResourceSharingMigrations(routeDescriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
		const routeAdapter = createPostgresSharingAdapter({
			executor,
			resource: routeDescriptor,
			fencePolicy: createPostgresPolicyFence({ schema }),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const store = createPostgresPolicyStore({ executor, schema });
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					version: "ops-v1",
					resources: { document: { actions: ["update"] } },
					roles: {
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
						editor: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter: routeAdapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor" },
						actions: { update: "document:update" },
						management: {
							members: "document:update",
							invitations: "document:update",
							ownership: "document:update",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity must not be used");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		bindReceipts = (environmentId) =>
			createPostgresProtectedWriteReceipts({
				receiptRoute: createPostgresProtectedWriteAdapter({
					adapter: routeAdapter,
					sharing,
					identity: projection.identity,
					environmentId,
					authorityEpoch: "epoch",
					journalPrefix: prefix,
				}).receiptRoute(),
			});
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});
	const expire = (env: string) =>
		executor.query(
			`UPDATE ops_outbox_v1 SET lease_until = clock_timestamp() - interval '1 second' WHERE environment_id=$1`,
			[env],
		);

	const metadata: AuthorizationDecisionMetadata = {
		schemaVersion: 1,
		scopeId: "tenant",
		authorityEpoch: "epoch",
		policyVersion: "v1",
		revisions: [{ domain: "policy", scope: "env", revision: "1" }],
		evaluatedAt: "2026-11-08T00:00:00.000Z",
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: "snapshot",
			snapshotObservedAt: "2026-11-08T00:00:00.000Z",
		},
	};
	function fixture(environmentId = crypto.randomUUID()) {
		const intent = {
			environmentId,
			scopeId: "tenant",
			actorType: "user",
			actorId: "alice",
			idempotencyKey: crypto.randomUUID(),
			operation: "document:update",
			payloadDigest: protectedIntentDigest({ title: "updated" }),
		};
		const entry = {
			receiptId: crypto.randomUUID(),
			result: { version: "2" },
			metadata,
			sealedAt: metadata.evaluatedAt,
			events: [{ eventId: crypto.randomUUID(), kind: "updated", payload: { title: "updated" } }],
		};
		const receipts = bindReceipts(environmentId);
		const worker = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: prefix,
			environmentId,
		});
		const scoped = receipts.forScope({ tenantId: "tenant", actor: { type: "user", id: "alice" } });
		return { intent, entry, receipts, worker, scoped };
	}
	async function seed() {
		const f = fixture();
		await tx((t) => journal.record(t, f.intent, f.entry));
		return f;
	}

	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((yes) => {
			resolve = yes;
		});
		return { promise, resolve };
	}
	const make = (
		environmentId: string,
		deliver: OutboxDeliverySink,
		extra: Partial<Parameters<typeof createPostgresProtectedWriteDeliveryWorker>[0]> = {},
	) =>
		createPostgresProtectedWriteDeliveryWorker({
			executor,
			tablePrefix: prefix,
			environmentId,
			deliver,
			batchSize: 2,
			leaseMs: 30000,
			deliveryTimeoutMs: 10000,
			...extra,
		});
	test("delivery claims one bounded batch and releases storage before invoking sink", async () => {
		const f = await seed();
		for (let i = 0; i < 2; i++) {
			const next = fixture(f.intent.environmentId);
			await tx((t) => journal.record(t, next.intent, next.entry));
		}
		const effects = new Set<string>();
		const worker = make(f.intent.environmentId, async (event) => {
			expect((await executor.query("SELECT 1 AS free")).rows[0]?.free).toBe(1);
			expect(Object.isFrozen(event)).toBe(true);
			expect(Object.isFrozen(event.payload)).toBe(true);
			effects.add(JSON.stringify([event.environmentId, event.eventId]));
			return { status: "delivered" };
		});
		const firstRun = await worker.runOnce();
		expect(firstRun.outcomes).toHaveLength(2);
		expect(firstRun.outcomes.every((x) => x.status === "acknowledged")).toBe(true);
		expect(await f.worker.inspectPending({ limit: 10 })).toHaveLength(1);
		expect((await worker.runOnce()).outcomes).toHaveLength(1);
		expect(effects.size).toBe(3);
		expect((await worker.runOnce()).outcomes).toEqual([]);
		expect(
			await f.worker.inspectOperatorActions({ eventId: first(f.entry.events).eventId, limit: 10 }),
		).toEqual([]);
	});
	test("caller retry then terminal quarantine retain payload receipt and copied operator attribution", async () => {
		const f = await seed();
		const operator = { type: "service", id: "delivery-worker" };
		let selected: OutboxDeliveryDecision = { status: "retry", delayMs: 0 };
		const received: unknown[] = [];
		const worker = make(
			f.intent.environmentId,
			async (event) => {
				received.push(event.payload);
				return selected;
			},
			{ operator },
		);
		operator.id = "mutated";
		const receipt = await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey });
		const retried = first((await worker.runOnce()).outcomes);
		expect(retried.status).toBe("retried");
		expect(await f.worker.acknowledge(retried)).toBe(false);
		selected = { status: "quarantine", reason: "caller terminal classification" };
		expect(first((await worker.runOnce()).outcomes).status).toBe("quarantined");
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await f.worker.inspectDeadLetters({ limit: 10 })).toHaveLength(1);
		const actions = await f.worker.inspectOperatorActions({
			eventId: first(f.entry.events).eventId,
			limit: 10,
		});
		expect(actions).toHaveLength(1);
		expect(first(actions)).toMatchObject({
			action: "quarantine",
			operator: { type: "service", id: "delivery-worker" },
			reason: "caller terminal classification",
		});
		expect(received).toEqual([first(f.entry.events).payload, first(f.entry.events).payload]);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toEqual(receipt);
	});
	test("unknown sink failure remains replayable and never guesses retry or quarantine", async () => {
		const f = await seed();
		const result = await make(f.intent.environmentId, async () => {
			throw Error("private sink failure");
		}).runOnce();
		expect(first(result.outcomes)).toMatchObject({ status: "unresolved", reason: "sink-error" });
		expect(JSON.stringify(result)).not.toContain("private");
		expect(first(await f.worker.inspectPending({ limit: 10 })).state).toBe("leased");
		expect(
			await f.worker.inspectOperatorActions({ eventId: first(f.entry.events).eventId, limit: 10 }),
		).toEqual([]);
		await expire(f.intent.environmentId);
		expect(
			first(
				(await make(f.intent.environmentId, async () => ({ status: "delivered" })).runOnce())
					.outcomes,
			).status,
		).toBe("acknowledged");
	});
	test("superseded token cannot acknowledge delivery even if sink reports success", async () => {
		const f = await seed();
		const worker = make(f.intent.environmentId, async () => {
			await expire(f.intent.environmentId);
			expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toHaveLength(1);
			return { status: "delivered" };
		});
		expect(first((await worker.runOnce()).outcomes).status).toBe("stale");
		expect(first(await f.worker.inspectPending({ limit: 10 })).state).toBe("leased");
	});
	test("abort ignores late delivery and replay reuses external dedup identity", async () => {
		const f = await seed();
		const started = deferred<undefined>(),
			finish = deferred<OutboxDeliveryDecision>();
		const keys = new Set<string>();
		let attempts = 0;
		const sink: OutboxDeliverySink = async (event) => {
			attempts++;
			keys.add(JSON.stringify([event.environmentId, event.eventId]));
			started.resolve(undefined);
			return finish.promise;
		};
		const worker = make(f.intent.environmentId, sink);
		const abort = new AbortController();
		const pending = worker.runOnce({ signal: abort.signal });
		await started.promise;
		abort.abort();
		expect(first((await pending).outcomes)).toMatchObject({
			status: "unresolved",
			reason: "aborted",
		});
		await expect(worker.runOnce()).rejects.toThrow("busy");
		finish.resolve({ status: "delivered" });
		await finish.promise;
		await Promise.resolve(undefined);
		expect(await f.worker.inspectPending({ limit: 10 })).toHaveLength(1);
		await expire(f.intent.environmentId);
		expect(
			first(
				(
					await make(f.intent.environmentId, async (event) => {
						attempts++;
						keys.add(JSON.stringify([event.environmentId, event.eventId]));
						return { status: "delivered" };
					}).runOnce()
				).outcomes,
			).status,
		).toBe("acknowledged");
		expect(attempts).toBe(2);
		expect(keys.size).toBe(1);
	});

	test("lost acknowledgement response reports uncertainty without repeating committed settlement", async () => {
		const f = await seed();
		const ambiguous: ParameterizedSqlExecutor = {
			transaction: executor.transaction.bind(executor),
			async query(sql, values) {
				const result = await executor.query(sql, values);
				if (sql.includes("SET delivered_at")) throw Error("lost ACK response after commit");
				return result as never;
			},
		};
		const worker = make(f.intent.environmentId, async () => ({ status: "delivered" }), {
			executor: ambiguous,
		});
		expect(first((await worker.runOnce()).outcomes)).toMatchObject({
			status: "unresolved",
			reason: "settlement-error",
		});
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual([]);
		expect((await worker.runOnce()).outcomes).toEqual([]);
		expect(
			await f.worker.inspectOperatorActions({ eventId: first(f.entry.events).eventId, limit: 10 }),
		).toEqual([]);
	});
	test("factory forwards diagnostics: validation, redacted observation and snapshot", async () => {
		const f = await seed();
		const environmentId = f.intent.environmentId;
		const eventId = first(f.entry.events).eventId;
		const deliver: OutboxDeliverySink = async () => ({ status: "delivered" });
		const before = await f.worker.inspectPending({ limit: 10 });
		for (const diagnostics of [
			{ observe: "not a function" },
			{ observe: () => {}, queueLimit: 0 },
			{ observe: () => {}, observerTimeoutMs: 60001 },
		])
			expect(() =>
				make(environmentId, deliver, {
					diagnostics: diagnostics as OutboxDeliveryDiagnosticsOptions,
				}),
			).toThrow("Invalid outbox delivery diagnostics options");
		// Rejected construction claimed nothing: same pending row, same fencing generation.
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual(before);
		expect(make(environmentId, deliver).diagnostics().observation.status).toBe("disabled");

		const observations: OutboxDeliveryObservation[] = [];
		const worker = make(environmentId, deliver, {
			diagnostics: { observe: (observation) => void observations.push(observation) },
		});
		expect((await worker.runOnce()).outcomes).toMatchObject([
			{ environmentId, eventId, status: "acknowledged" },
		]);
		for (let turn = 0; turn < 500 && observations.length === 0; turn++)
			await new Promise((resolve) => setTimeout(resolve, 1));
		expect(observations).toMatchObject([
			{ type: "run", sequence: 1, result: "completed", claimed: 1, acknowledged: 1, unresolved: 0 },
		]);
		const snapshot = worker.diagnostics();
		expect(snapshot).toMatchObject({
			scope: "worker-local",
			worker: "idle",
			delivery: "clear",
			totals: { claimed: 1, acknowledged: 1 },
			observation: { status: "healthy", completed: 1, queueLimit: 64 },
		});
		const text = JSON.stringify([observations, snapshot]);
		for (const secret of [environmentId, eventId, "tenant", "alice", "updated"])
			expect(text).not.toContain(secret);
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual([]);
	});
});
