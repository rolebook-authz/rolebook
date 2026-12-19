import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type AuthorizationDecisionMetadata,
} from "@rolebook/sharing";
import {
	createBunSqliteQueryExecutorWithHost,
	isBunSqliteQueryExecutor,
} from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteOutbox,
	createSqliteProtectedWriteReceipts,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { MutationJournalRowError } from "../src/mutation-journal.js";
import {
	createMutationJournal,
	mutationJournalSchema,
	protectedIntentDigest,
} from "../src/mutation-journal.js";
import { bindProtectedReceiptRoute } from "../src/protected-write-receipts.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { portWorkerHost } from "./bun-query-support.js";
function first<T>(items: readonly T[]): T {
	const item = items[0];
	if (item === undefined) throw new Error("Expected fixture row");
	return item;
}

const DRIVERS = ["bun", "libsql", "worker"] as const;
describe.each(DRIVERS)("receipt/outbox operations SQLite %s", (driver) => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-ops-"));
	const path = join(directory, "test.sqlite");
	const db = new Database(path);
	db.exec(
		"PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0",
	);
	// One worker on a real thread; see portWorkerHost.
	const bun = driver === "bun" ? createBunSqliteExecutor(path) : undefined;
	const libsql =
		driver === "bun" || driver === "worker"
			? undefined
			: createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
	const executor =
		bun ??
		libsql ??
		createBunSqliteQueryExecutorWithHost({ filename: path, maxConnections: 1 }, portWorkerHost());
	const prefix = "ops";
	const journal = createMutationJournal(prefix);
	const tx = <T>(work: Parameters<typeof executor.transaction<T>>[1]) =>
		executor.transaction({ behavior: "immediate" }, work);
	const routeDescriptor = {
		resourceType: "document",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "opsdoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], { title: row.title }),
	};
	let mintRoute!: (environmentId: string) => object;
	let bindReceipts!: (
		environmentId: string,
	) => ReturnType<typeof createSqliteProtectedWriteReceipts>;
	beforeAll(async () => {
		db.exec(mutationJournalSchema(prefix));
		db.exec(
			"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY (tenant_id, id))",
		);
		await applyResourceSharingMigrations(executor, routeDescriptor);
		await applyPolicyStoreMigrations(executor);
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const routeAdapter = createSqliteSharingAdapter({
			executor,
			resource: routeDescriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		const store = createSqlitePolicyStore({ executor });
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
		mintRoute = (environmentId) =>
			createSqliteProtectedWriteAdapter({
				adapter: routeAdapter,
				sharing,
				identity: projection.identity,
				environmentId,
				authorityEpoch: "epoch",
				journalPrefix: prefix,
			}).receiptRoute();
		bindReceipts = (environmentId) =>
			createSqliteProtectedWriteReceipts({ receiptRoute: mintRoute(environmentId) });
	});
	afterAll(async () => {
		if (isBunSqliteQueryExecutor(executor)) await executor.close();
		else if (bun) await bun.close();
		await libsql?.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const expire = (env: string) =>
		executor.query(`UPDATE main.ops_outbox_v1 SET lease_until = 0 WHERE environment_id=?`, [env]);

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
		const worker = createSqliteProtectedWriteOutbox({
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

	test("operator history appends immutable attributed transitions with exclusive bounded pagination", async () => {
		const f = await seed();
		const operator = { type: "service", id: "recovery-worker" };
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: prefix,
			environmentId: f.intent.environmentId,
			operator,
		});
		operator.id = "mutated";
		const claim = first(await worker.claim({ limit: 1, leaseMs: 30000 }));
		const inspection = { eventId: claim.eventId, limit: 1 };
		expect(await worker.inspectOperatorActions(inspection)).toEqual([]);
		const receipt = await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey });
		const dead = await worker.quarantine(claim.deliveryToken, { reason: "invalid destination" });
		if (!dead) throw new Error("Missing token");
		const before = await worker.inspectOperatorActions(inspection);
		const firstAction = first(before);
		expect(firstAction).toMatchObject({
			environmentId: f.intent.environmentId,
			eventId: claim.eventId,
			generation: dead.generation,
			action: "quarantine",
			operator: { type: "service", id: "recovery-worker" },
			reason: "invalid destination",
		});
		expect(firstAction.actionId).toMatch(/^[a-f0-9]{64}$/);
		expect(Number.isFinite(Date.parse(firstAction.recordedAt))).toBe(true);
		expect(Object.isFrozen(before)).toBe(true);
		expect(Object.isFrozen(firstAction)).toBe(true);
		expect(Object.isFrozen(firstAction.operator)).toBe(true);
		expect(
			await worker.quarantine(claim.deliveryToken, { reason: "retry after lost response" }),
		).toBeUndefined();
		expect(await worker.requeue(dead)).toBe(true);
		expect(await worker.requeue(dead)).toBe(false);
		const secondAction = first(
			await worker.inspectOperatorActions({
				...inspection,
				afterGeneration: firstAction.generation,
			}),
		);
		expect(secondAction).toMatchObject({
			action: "requeue",
			operator: firstAction.operator,
			reason: null,
			generation: (BigInt(dead.generation) + 1n).toString(),
		});
		expect(secondAction.actionId).not.toBe(firstAction.actionId);
		const reclaimed = first(await worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(reclaimed.payload).toEqual(claim.payload);
		const secondDead = await worker.quarantine(reclaimed.deliveryToken, { reason: "again" });
		if (!secondDead) throw new Error("Missing token");
		expect(await worker.inspectOperatorActions({ ...inspection, limit: 10 })).toHaveLength(3);
		expect(
			await worker.inspectOperatorActions({
				...inspection,
				afterGeneration: secondAction.generation,
			}),
		).toHaveLength(1);
		expect(await worker.inspectOperatorActions(inspection)).toEqual(before);
		expect(await worker.requeue(secondDead)).toBe(true);
		const last = first(await worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(last.payload).toEqual(claim.payload);
		expect(await worker.acknowledge(last.deliveryToken)).toBe(true);
		expect(await worker.retry(last.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await worker.inspectOperatorActions({ ...inspection, limit: 10 })).toHaveLength(4);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toEqual(receipt);
		expect(await worker.inspectOperatorActions({ ...inspection, eventId: "missing" })).toEqual([]);
		const foreign = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: prefix,
			environmentId: "foreign-history",
		});
		expect(await foreign.quarantine(claim.deliveryToken, { reason: "foreign" })).toBeUndefined();
		expect(await foreign.requeue(secondDead)).toBe(false);
		expect(await foreign.inspectOperatorActions(inspection)).toEqual([]);
	});
	test("operator history preserves legacy unattributed factories and rejects malformed identities and cursors", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "legacy caller" });
		if (!dead) throw new Error("Missing token");
		expect(
			first(await f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 1 })).operator,
		).toBeNull();
		for (const operator of [
			null,
			{},
			{ type: "user" },
			{ id: "u" },
			{ type: "", id: "u" },
			{ type: "user", id: " " },
			{ type: "user", id: "x\0" },
			{ type: "x".repeat(1025), id: "u" },
			false,
			42,
		]) {
			expect(() =>
				createSqliteProtectedWriteOutbox({
					executor,
					tablePrefix: prefix,
					environmentId: f.intent.environmentId,
					operator: operator as never,
				}),
			).toThrow();
		}
		for (const afterGeneration of ["", "-1", "01", "1.5", "9223372036854775808", "1e2"])
			await expect(
				f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 1, afterGeneration }),
			).rejects.toThrow();
		for (const limit of [0, -1, 1.5, 1001, Number.NaN])
			await expect(
				f.worker.inspectOperatorActions({ eventId: claim.eventId, limit }),
			).rejects.toThrow();
		await expect(f.worker.inspectOperatorActions({ eventId: "", limit: 1 })).rejects.toThrow();
		expect(
			await f.worker.inspectOperatorActions({
				eventId: claim.eventId,
				limit: 1,
				afterGeneration: "9223372036854775807",
			}),
		).toEqual([]);
	});
	test("operator history append failure rolls back quarantine and requeue atomically", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const broken: ParameterizedSqliteExecutor = {
			query: executor.query.bind(executor),
			transaction(options, operation) {
				return executor.transaction(options, (tx) =>
					operation({
						query(sql, values) {
							if (sql.startsWith("INSERT INTO") && sql.includes("actions_v1"))
								return Promise.resolve({ rows: [], rowCount: 0 });
							return tx.query(sql, values);
						},
						transaction: tx.transaction.bind(tx),
					}),
				);
			},
		};
		const worker = createSqliteProtectedWriteOutbox({
			executor: broken,
			tablePrefix: prefix,
			environmentId: f.intent.environmentId,
			operator: { type: "user", id: "operator" },
		});
		const inspection = { eventId: claim.eventId, limit: 10 };
		await expect(
			worker.quarantine(claim.deliveryToken, { reason: "append lost" }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
		expect(await f.worker.inspectOperatorActions(inspection)).toEqual([]);
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toEqual([]);
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		if (!dead) throw new Error("Missing token");
		const before = await f.worker.inspectOperatorActions(inspection);
		await expect(worker.requeue(dead)).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
		expect(await f.worker.inspectOperatorActions(inspection)).toEqual(before);
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).quarantineToken).toEqual(dead);
		expect(await f.worker.requeue(dead)).toBe(true);
		expect(await f.worker.inspectOperatorActions(inspection)).toHaveLength(2);
	});
	test("operator history migration upgrades quarantine-era schemas without fabricating history", async () => {
		const migrationPrefix = "history_upgrade";
		const legacy = mutationJournalSchema(migrationPrefix)
			.split(";")
			.slice(0, 4)
			.filter((x) => x.trim());
		for (const sql of legacy) await executor.query(sql);
		const f = fixture();
		const legacyJournal = createMutationJournal(migrationPrefix);
		await tx((t) => legacyJournal.record(t, f.intent, f.entry));
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: migrationPrefix,
			environmentId: f.intent.environmentId,
		});
		const claim = first(await worker.claim({ limit: 1, leaseMs: 30000 }));
		await expect(
			worker.quarantine(claim.deliveryToken, { reason: "missing migration" }),
		).rejects.toThrow();
		expect(await worker.inspectDeadLetters({ limit: 1 })).toEqual([]);
		await migrate(migrationPrefix);
		expect(await worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 })).toEqual([]);
		const dead = await worker.quarantine(claim.deliveryToken, { reason: "migrated" });
		if (!dead) throw new Error("Missing token");
		const before = await worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 });
		await migrate(migrationPrefix);
		expect(await worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 })).toEqual(
			before,
		);
		expect(await worker.requeue(dead)).toBe(true);
	});

	test("operator history rejects corrupt action", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(`UPDATE ops_actions_v1 SET action='invented' WHERE environment_id=?`, [
			f.intent.environmentId,
		]);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt id", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(`UPDATE ops_actions_v1 SET action_id='wrong' WHERE environment_id=?`, [
			f.intent.environmentId,
		]);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt generation", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(
			`UPDATE ops_actions_v1 SET generation=generation+1 WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt operator", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(`UPDATE ops_actions_v1 SET operator='{}' WHERE environment_id=?`, [
			f.intent.environmentId,
		]);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt partial-operator", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(
			`UPDATE ops_actions_v1 SET operator='{"type":"user"}'  WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt reason", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(`UPDATE ops_actions_v1 SET reason=NULL WHERE environment_id=?`, [
			f.intent.environmentId,
		]);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history rejects corrupt time", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		await executor.query(
			`UPDATE ops_actions_v1 SET recorded_at='not-time' WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await expect(
			f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});

	test("operator history SQL append failure preserves the original live lease", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const broken: ParameterizedSqliteExecutor = {
			query: executor.query.bind(executor),
			transaction(options, operation) {
				return executor.transaction(options, (tx) =>
					operation({
						query(sql, values) {
							if (sql.startsWith("INSERT INTO") && sql.includes("actions_v1"))
								throw new Error("injected append failure");
							return tx.query(sql, values);
						},
						transaction: tx.transaction.bind(tx),
					}),
				);
			},
		};
		const worker = createSqliteProtectedWriteOutbox({
			executor: broken,
			tablePrefix: prefix,
			environmentId: f.intent.environmentId,
		});
		await expect(worker.quarantine(claim.deliveryToken, { reason: "fails" })).rejects.toThrow(
			"injected append failure",
		);
		expect(await f.worker.inspectOperatorActions({ eventId: claim.eventId, limit: 10 })).toEqual(
			[],
		);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(true);
	});

	test("operator history migration rejects columns drift", async () => {
		const migrationPrefix = "history_drift_columns";
		const statements = mutationJournalSchema(migrationPrefix)
			.split(";")
			.filter((x) => x.trim());
		for (const [index, sql] of statements.entries())
			await executor.query(
				index === 4 ? sql.replace("action_id TEXT NOT NULL", "action_id TEXT") : sql,
			);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});

	test("operator history migration rejects key drift", async () => {
		const migrationPrefix = "history_drift_key";
		const statements = mutationJournalSchema(migrationPrefix)
			.split(";")
			.filter((x) => x.trim());
		for (const [index, sql] of statements.entries())
			await executor.query(
				index === 4
					? sql.replace(
							"PRIMARY KEY (environment_id, event_id, generation)",
							"PRIMARY KEY (environment_id, event_id)",
						)
					: sql,
			);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});

	test("operator history migration rejects check drift", async () => {
		const migrationPrefix = "history_drift_check";
		const statements = mutationJournalSchema(migrationPrefix)
			.split(";")
			.filter((x) => x.trim());
		for (const [index, sql] of statements.entries())
			await executor.query(
				index === 4 ? sql.replace("CHECK (generation > 0)", "CHECK (generation >= 0)") : sql,
			);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});

	test("operator history migration rejects cascade drift", async () => {
		const migrationPrefix = "history_drift_cascade";
		const statements = mutationJournalSchema(migrationPrefix)
			.split(";")
			.filter((x) => x.trim());
		for (const [index, sql] of statements.entries())
			await executor.query(
				index === 4
					? sql

							.replace(
								"(environment_id, event_id)\n)",
								"(environment_id, event_id) ON DELETE CASCADE\n)",
							)
					: sql,
			);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});

	for (const temporary of [false, true])
		test(`operator history rejects ${temporary ? "temporary" : "main"} triggers`, async () => {
			const migrationPrefix = temporary ? "history_temp_trigger" : "history_main_trigger";
			await migrate(migrationPrefix);
			// libSQL may release standalone-query connections; inject TEMP state on the migration connection.
			const guarded: ParameterizedSqliteExecutor = {
				query: executor.query.bind(executor),
				transaction(options, operation) {
					return executor.transaction(options, async (tx) => {
						await tx.query(
							`CREATE ${temporary ? "TEMP " : ""}TRIGGER ${migrationPrefix}_trigger AFTER INSERT ON main.${migrationPrefix}_actions_v1 BEGIN SELECT 1; END`,
						);
						try {
							return await operation(tx);
						} finally {
							await tx.query(
								`DROP TRIGGER ${temporary ? "temp" : "main"}.${migrationPrefix}_trigger`,
							);
						}
					});
				},
			};
			await expect(
				applyProtectedWriteMigrations(guarded, { tablePrefix: migrationPrefix }),
			).rejects.toThrow("triggers");
		});

	test("operator history migration rejects a view replacing its table", async () => {
		const migrationPrefix = "history_view";
		for (const sql of mutationJournalSchema(migrationPrefix)
			.split(";")
			.slice(0, 4)
			.filter((x) => x.trim()))
			await executor.query(sql);
		await executor.query(`CREATE VIEW history_view_actions_v1 AS SELECT 'env' AS environment_id`);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});

	test("operator history upgrade retains an existing quarantine without inventing its actor", async () => {
		const migrationPrefix = "history_existing";
		for (const sql of mutationJournalSchema(migrationPrefix)
			.split(";")
			.slice(0, 4)
			.filter((x) => x.trim()))
			await executor.query(sql);
		const f = fixture();
		await tx((t) => createMutationJournal(migrationPrefix).record(t, f.intent, f.entry));
		const eventId = first(f.entry.events).eventId;
		await executor.query(
			`UPDATE history_existing_outbox_v1 SET claim_generation=2 WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await executor.query(
			`INSERT INTO history_existing_dead_v1(environment_id,event_id,generation,reason,quarantined_at) VALUES (?,?,2,'pre-upgrade',1)`,
			[f.intent.environmentId, eventId],
		);
		await migrate(migrationPrefix);
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: migrationPrefix,
			environmentId: f.intent.environmentId,
			operator: { type: "user", id: "current-operator" },
		});
		expect(await worker.inspectOperatorActions({ eventId, limit: 10 })).toEqual([]);
		expect(
			await worker.requeue(first(await worker.inspectDeadLetters({ limit: 1 })).quarantineToken),
		).toBe(true);
		expect(await worker.inspectOperatorActions({ eventId, limit: 10 })).toMatchObject([
			{ action: "requeue", generation: "3", operator: { type: "user", id: "current-operator" } },
		]);
	});

	test("operator history reconciles actual post-COMMIT response loss without duplicate actions", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const lost: ParameterizedSqliteExecutor = {
			query: executor.query.bind(executor),
			async transaction(options, operation) {
				await executor.transaction(options, operation);
				throw new Error("injected response loss after COMMIT");
			},
		};
		const worker = createSqliteProtectedWriteOutbox({
			executor: lost,
			tablePrefix: prefix,
			environmentId: f.intent.environmentId,
			operator: { type: "service", id: "lost-response-worker" },
		});
		const inspection = { eventId: claim.eventId, limit: 10 };
		await expect(
			worker.quarantine(claim.deliveryToken, { reason: "committed but response lost" }),
		).rejects.toThrow("after COMMIT");
		const quarantined = await f.worker.inspectOperatorActions(inspection);
		expect(quarantined).toHaveLength(1);
		expect(first(quarantined)).toMatchObject({
			action: "quarantine",
			operator: { type: "service", id: "lost-response-worker" },
		});
		const dead = first(await f.worker.inspectDeadLetters({ limit: 1 })).quarantineToken;
		expect(dead.generation).toBe(first(quarantined).generation);
		expect(await f.worker.quarantine(claim.deliveryToken, { reason: "retry" })).toBeUndefined();
		expect(await f.worker.inspectOperatorActions(inspection)).toEqual(quarantined);
		await expect(worker.requeue(dead)).rejects.toThrow("after COMMIT");
		const recovered = await f.worker.inspectOperatorActions(inspection);
		expect(recovered).toHaveLength(2);
		expect(recovered[1]).toMatchObject({
			action: "requeue",
			generation: (BigInt(dead.generation) + 1n).toString(),
			operator: { type: "service", id: "lost-response-worker" },
		});
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toEqual([]);
		expect(await f.worker.requeue(dead)).toBe(false);
		expect(await f.worker.inspectOperatorActions(inspection)).toEqual(recovered);
		const next = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(next.payload).toEqual(claim.payload);
		expect(await f.worker.acknowledge(next.deliveryToken)).toBe(true);
		expect(await f.worker.inspectOperatorActions(inspection)).toEqual(recovered);
	});
	test("operator history paginates exact generations above MAX_SAFE_INTEGER without skips", async () => {
		const f = await seed();
		const eventId = first(f.entry.events).eventId;
		const start = 9007199254740993n;
		await setGeneration(f.intent.environmentId, start.toString());
		const expected: string[] = [];
		for (let i = 0; i < 3; i++) {
			const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
			const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "high generation" });
			if (!dead) throw new Error("Missing token");
			expected.push(dead.generation, (BigInt(dead.generation) + 1n).toString());
			expect(await f.worker.requeue(dead)).toBe(true);
		}
		expect(expected).toEqual([2n, 3n, 5n, 6n, 8n, 9n].map((offset) => (start + offset).toString()));
		const rows = await f.worker.inspectOperatorActions({ eventId, limit: 100 });
		expect(rows.map((row) => row.generation)).toEqual(expected);
		const paged: (typeof rows)[number][] = [];
		let afterGeneration = "0";
		for (let i = 0; i < expected.length; i++) {
			const page = await f.worker.inspectOperatorActions({ eventId, limit: 1, afterGeneration });
			expect(page).toHaveLength(1);
			const row = first(page);
			paged.push(row);
			afterGeneration = row.generation;
		}
		expect(await f.worker.inspectOperatorActions({ eventId, limit: 1, afterGeneration })).toEqual(
			[],
		);
		expect(paged).toEqual([...rows]);
		expect(new Set(paged.map((row) => row.actionId)).size).toBe(6);
		expect(
			await f.worker.inspectOperatorActions({
				eventId,
				limit: 2,
				afterGeneration: (start + 3n).toString(),
			}),
		).toEqual(rows.slice(2, 4));
	});

	test("operator history orders numeric generations across a digit boundary on every page size", async () => {
		const f = await seed();
		const eventId = first(f.entry.events).eventId;
		const start = 9999999999999995n;
		await setGeneration(f.intent.environmentId, start.toString());
		for (let i = 0; i < 3; i++) {
			const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
			const token = await f.worker.quarantine(claim.deliveryToken, { reason: "digit boundary" });
			if (!token) throw new Error("Missing quarantine token");
			expect(await f.worker.requeue(token)).toBe(true);
		}
		const expected = [2n, 3n, 5n, 6n, 8n, 9n].map((n) => (start + n).toString());
		const receiptBefore = await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey });
		const pendingBefore = await f.worker.inspectPending({ limit: 10 });
		const rows = await f.worker.inspectOperatorActions({ eventId, limit: 100 });
		expect(rows.map((row) => row.generation)).toEqual(expected);
		for (const limit of [1, 2, 3]) {
			const paged: (typeof rows)[number][] = [];
			let afterGeneration = "0";
			for (let offset = 0; offset < expected.length; offset += limit) {
				const page = await f.worker.inspectOperatorActions({ eventId, limit, afterGeneration });
				expect(page).toEqual(rows.slice(offset, offset + limit));
				paged.push(...page);
				afterGeneration = first(page.slice(-1)).generation;
			}
			expect(paged.map((row) => row.generation)).toEqual(expected);
			expect(new Set(paged.map((row) => row.actionId)).size).toBe(expected.length);
			expect(await f.worker.inspectOperatorActions({ eventId, limit, afterGeneration })).toEqual(
				[],
			);
		}
		expect(await f.worker.inspectOperatorActions({ eventId, limit: 100 })).toEqual(rows);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toEqual(
			receiptBefore,
		);
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual(pendingBefore);
	});

	test("lookup returns immutable committed outcome only within bound environment, tenant and actor", async () => {
		const f = await seed();
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toEqual({
			receiptId: f.entry.receiptId,
			result: f.entry.result,
			metadata,
			sealedAt: metadata.evaluatedAt,
		});
		for (const scope of [
			{ tenantId: "other", actor: { type: "user", id: "alice" } },
			{ tenantId: "tenant", actor: { type: "user", id: "bob" } },
			{ tenantId: "tenant", actor: { type: "service", id: "alice" } },
		])
			expect(
				await f.receipts.forScope(scope).lookup({ idempotencyKey: f.intent.idempotencyKey }),
			).toBeUndefined();
		expect(
			await bindReceipts("other")
				.forScope({ tenantId: "tenant", actor: { type: "user", id: "alice" } })
				.lookup({ idempotencyKey: f.intent.idempotencyKey }),
		).toBeUndefined();
		expect(await f.scoped.lookup({ idempotencyKey: "absent" })).toBeUndefined();
		const scope = { tenantId: "tenant", actor: { type: "user", id: "alice" } };
		const bound = f.receipts.forScope(scope);
		scope.actor.id = "bob";
		scope.tenantId = "other";
		const outcome = await bound.lookup({ idempotencyKey: f.intent.idempotencyKey });
		expect(Object.isFrozen(outcome)).toBe(true);
		expect(Object.isFrozen(outcome?.result)).toBe(true);
		await expect(
			journal.lookup(executor, {
				...f.intent,
				payloadDigest: protectedIntentDigest({ title: "changed" }),
			}),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("lookup applies nothing and rolled back receipts remain absent", async () => {
		const f = fixture();
		await expect(
			tx(async (t) => {
				await journal.record(t, f.intent, f.entry);
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toBeUndefined();
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual([]);
	});
	test("inspection includes unclaimed and leased events; retry fences old token before reclaim", async () => {
		const f = await seed();
		expect(await f.worker.inspectPending({ limit: 1 })).toEqual([
			{ eventId: first(f.entry.events).eventId, kind: "updated", generation: "0", state: "ready" },
		]);
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect((await f.worker.inspectPending({ limit: 1 }))[0]?.state).toBe("leased");
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 0 })).toBe(true);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		const second = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(BigInt(second.deliveryToken.generation)).toBeGreaterThan(
			BigInt(claim.deliveryToken.generation),
		);
		expect(second.eventId).toBe(claim.eventId);
		expect(await f.worker.acknowledge(second.deliveryToken)).toBe(true);
		expect(await f.worker.retry(second.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await f.worker.inspectPending({ limit: 1 })).toEqual([]);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toBeDefined();
	});
	test("retry delay prevents immediate reclaim and a foreign environment cannot release", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const other = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: prefix,
			environmentId: "other",
		});
		expect(await other.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await other.inspectPending({ limit: 10 })).toEqual([]);
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 300000 })).toBe(true);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
		await expire(f.intent.environmentId);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toHaveLength(1);
	});
	test("expired current lease cannot be retried or acknowledged", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await expire(f.intent.environmentId);
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toHaveLength(1);
	});
	test("input bounds reject invalid requests without changing the current lease", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		for (const delayMs of [-1, 300001, 0.5, Number.NaN, Infinity])
			await expect(f.worker.retry(claim.deliveryToken, { delayMs })).rejects.toThrow();
		for (const limit of [0, 1001, 0.5, Number.NaN])
			await expect(f.worker.inspectPending({ limit })).rejects.toThrow();
		await expect(f.scoped.lookup({ idempotencyKey: "" })).rejects.toThrow();
		expect(() =>
			f.receipts.forScope({ tenantId: "", actor: { type: "user", id: "alice" } }),
		).toThrow();
		expect(() => bindReceipts("")).toThrow(TypeError);
		await expect(
			f.worker.retry({ ...claim.deliveryToken, generation: "0" }, { delayMs: 0 }),
		).rejects.toThrow();
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(true);
	});

	test("missing, cloned and foreign receipt routes throw before journal SQL", async () => {
		let lookups = 0;
		const token = bindProtectedReceiptRoute({
			resourceType: "document",
			tablePrefix: prefix,
			environmentId: "route-proof",
			routedOutcomeLookup: async () => {
				lookups += 1;
				throw new Error("receipt route rejection reached journal lookup");
			},
		});
		expect(() => {
			const legacy = { executor, tablePrefix: prefix, environmentId: "production" };
			// @ts-expect-error receipt lookup accepts only the adapter's receiptRoute
			createSqliteProtectedWriteReceipts(legacy);
		}).toThrow(TypeError);
		expect(() => createSqliteProtectedWriteReceipts({ receiptRoute: {} })).toThrow(TypeError);
		expect(() => createSqliteProtectedWriteReceipts({ receiptRoute: { ...token } })).toThrow(
			TypeError,
		);
		expect(() => createSqliteProtectedWriteReceipts({ receiptRoute: { foreign: true } })).toThrow(
			TypeError,
		);
		const scoped = createSqliteProtectedWriteReceipts({ receiptRoute: token }).forScope({
			tenantId: "tenant",
			actor: { type: "user", id: "alice" },
		});
		for (const idempotencyKey of ["", "bad\0key", "a".repeat(129)])
			await expect(scoped.lookup({ idempotencyKey })).rejects.toThrow(
				"Invalid receipt idempotency key",
			);
		expect(lookups).toBe(0);
	});

	test("inspection stays bounded and exposes exhausted events", async () => {
		const f = await seed();
		const second = fixture(f.intent.environmentId);
		await tx((t) => journal.record(t, second.intent, second.entry));
		expect(await f.worker.inspectPending({ limit: 1 })).toHaveLength(1);
		expect(await f.worker.inspectPending({ limit: 2 })).toHaveLength(2);
		await executor.query(
			`UPDATE main.ops_outbox_v1 SET claim_generation=9223372036854775807, payload='null' WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		expect(
			(await f.worker.inspectPending({ limit: 2 })).every(
				(row) => row.generation === "9223372036854775807",
			),
		).toBe(true);
		expect(await f.worker.claim({ limit: 2, leaseMs: 30000 })).toEqual([]);
	});
	test("scoped lookup fails closed on corrupt metadata", async () => {
		const f = await seed();
		await executor.query(
			`UPDATE main.ops_receipt_v1 SET metadata='{"schemaVersion":99}' WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await expect(
			f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
	});
	test("competing releases cannot both succeed", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const attempts = await Promise.allSettled([
			f.worker.retry(claim.deliveryToken, { delayMs: 0 }),
			f.worker.retry(claim.deliveryToken, { delayMs: 0 }),
		]);
		expect(attempts.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(
			1,
		);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
	});

	test("retry rejects journal triggers rather than silently diverting a lease update", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await executor.query(
			`CREATE TRIGGER main.ops_trap BEFORE UPDATE ON ops_outbox_v1 BEGIN SELECT RAISE(IGNORE); END`,
		);
		try {
			await expect(f.worker.retry(claim.deliveryToken, { delayMs: 0 })).rejects.toThrow(
				"triggers are unsupported",
			);
		} finally {
			await executor.query(`DROP TRIGGER main.ops_trap`);
		}
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(true);
	});
	if (driver === "bun")
		test("acknowledge retries while another connection holds the write lock", async () => {
			const f = await seed();
			const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
			const other = new Database(path);
			other.run("BEGIN IMMEDIATE");
			const release = setTimeout(() => other.run("ROLLBACK"), 1);
			try {
				expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(true);
			} finally {
				clearTimeout(release);
				other.close();
			}
		});
	test("a poison payload is quarantined while a healthy batch peer is delivered", async () => {
		const f = await seed();
		await executor.query(
			`UPDATE main.ops_outbox_v1 SET payload='{"value":1e1000}' WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		const healthy = fixture(f.intent.environmentId);
		await tx((t) => journal.record(t, healthy.intent, healthy.entry));
		const claims = await f.worker.claim({ limit: 2, leaseMs: 30000 });
		expect(claims.map((claim) => claim.eventId)).toEqual([first(healthy.entry.events).eventId]);
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).eventId).toBe(
			first(f.entry.events).eventId,
		);
	});
	const migrate = (tablePrefix: string) => applyProtectedWriteMigrations(executor, { tablePrefix });
	const poison = (env: string) =>
		executor.query(
			`UPDATE main.ops_outbox_v1 SET payload='{"value":1e1000}' WHERE environment_id=?`,
			[env],
		);
	const setGeneration = (env: string, generation: string) =>
		executor.query(`UPDATE main.ops_outbox_v1 SET claim_generation=? WHERE environment_id=?`, [
			generation,
			env,
		]);
	const corruptGeneration = (env: string) =>
		executor.query(`UPDATE main.ops_dead_v1 SET generation=generation+1 WHERE environment_id=?`, [
			env,
		]);
	const retained = async (env: string) => ({
		events: Number(
			(
				await executor.query(
					`SELECT count(*) AS count FROM main.ops_outbox_v1 WHERE environment_id=?`,
					[env],
				)
			).rows[0]?.count,
		),
		dead: Number(
			(
				await executor.query(
					`SELECT count(*) AS count FROM main.ops_dead_v1 WHERE environment_id=?`,
					[env],
				)
			).rows[0]?.count,
		),
	});

	test("quarantine/requeue fences workers and retains exact event and receipt", async () => {
		const f = await seed();
		const receipt = await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey });
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const dead = await f.worker.quarantine(claim.deliveryToken, {
			reason: "destination rejects this event",
		});
		if (!dead) throw new Error("Missing quarantine token");
		expect(BigInt(dead.generation)).toBeGreaterThan(BigInt(claim.deliveryToken.generation));
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await f.worker.quarantine(claim.deliveryToken, { reason: "stale" })).toBeUndefined();
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
		expect(
			await f.worker.claimForInspection({ eventId: claim.eventId, leaseMs: 30000 }),
		).toBeUndefined();
		expect(await f.worker.inspectPending({ limit: 10 })).toEqual([]);
		const entry = first(await f.worker.inspectDeadLetters({ limit: 1 }));
		expect(entry).toMatchObject({
			eventId: claim.eventId,
			kind: claim.kind,
			reason: "destination rejects this event",
			quarantineToken: dead,
		});
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(entry.quarantineToken)).toBe(true);
		expect(await f.worker.requeue(claim.deliveryToken)).toBe(false);
		expect(await f.worker.requeue(dead)).toBe(true);
		expect(await f.worker.requeue(dead)).toBe(false);
		expect(await f.worker.acknowledge(dead)).toBe(false);
		expect(await f.worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		const next = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect({ eventId: next.eventId, kind: next.kind, payload: next.payload }).toEqual({
			eventId: claim.eventId,
			kind: claim.kind,
			payload: claim.payload,
		});
		expect(BigInt(next.deliveryToken.generation)).toBeGreaterThan(BigInt(dead.generation));
		expect(await f.worker.acknowledge(next.deliveryToken)).toBe(true);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toEqual(receipt);
		expect(await retained(f.intent.environmentId)).toEqual({ events: 1, dead: 1 });
	});
	test("an old operator token cannot requeue a later quarantine", async () => {
		const f = await seed();
		let claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const firstDead = await f.worker.quarantine(claim.deliveryToken, { reason: "first" });
		if (!firstDead) throw new Error("Missing token");
		expect(await f.worker.requeue(firstDead)).toBe(true);
		claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const secondDead = await f.worker.quarantine(claim.deliveryToken, { reason: "second" });
		expect(await f.worker.requeue(firstDead)).toBe(false);
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 }))).toMatchObject({
			reason: "second",
			quarantineToken: secondDead,
		});
	});
	test("inspection lease cannot steal a live claim and expired claims recover after crashes", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(
			await f.worker.claimForInspection({ eventId: claim.eventId, leaseMs: 30000 }),
		).toBeUndefined();
		await expire(f.intent.environmentId);
		expect(await f.worker.quarantine(claim.deliveryToken, { reason: "expired" })).toBeUndefined();
		const inspection = await f.worker.claimForInspection({
			eventId: claim.eventId,
			leaseMs: 30000,
		});
		if (!inspection) throw new Error("Missing inspection lease");
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		await expire(f.intent.environmentId);
		const recovered = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(await f.worker.quarantine(inspection, { reason: "stale inspection" })).toBeUndefined();
		expect(
			await f.worker.quarantine(recovered.deliveryToken, { reason: "current worker" }),
		).toBeDefined();
	});
	test("ACK captures each caller field once before settling the lease", async () => {
		const f = await seed();
		const { deliveryToken } = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		let envReads = 0,
			eventReads = 0,
			generationReads = 0;
		expect(
			await f.worker.acknowledge({
				get environmentId() {
					return ++envReads === 1 ? deliveryToken.environmentId : "other";
				},
				get eventId() {
					return ++eventReads === 1 ? deliveryToken.eventId : "swapped";
				},
				get generation() {
					return ++generationReads === 1 ? deliveryToken.generation : "99";
				},
			}),
		).toBe(true);
		expect([envReads, eventReads, generationReads]).toEqual([1, 1, 1]);
	});
	test.each<[string | Uint8Array, string, string, string]>([
		["", "updated", "", ""],
		["bad-kind", "", "bad-kind", "bad-kind"],
		[new Uint8Array([0xde, 0xad, 0xbe, 0xef]), "updated", "blob:deadbeef", "\0blob:deadbeef"],
	])(
		"corrupt event %j with kind %j is inspectable without starving the next claim",
		async (storedEventId, kind, expectedEventId, expectedTokenEventId) => {
			const f = await seed();
			await executor.query(
				"UPDATE ops_outbox_v1 SET event_id=?, kind=?, created_at=0 WHERE environment_id=?",
				[storedEventId, kind, f.intent.environmentId],
			);
			const healthy = fixture(f.intent.environmentId);
			await tx((t) => journal.record(t, healthy.intent, healthy.entry));
			expect(await f.worker.claim({ limit: 1, leaseMs: 1 })).toEqual([]);
			await expire(f.intent.environmentId);
			const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
			expect(claim.eventId).toBe(first(healthy.entry.events).eventId);
			await f.worker.quarantine(claim.deliveryToken, { reason: "operator hold" });
			const page = await f.worker.inspectDeadLetters({ limit: 2 });
			expect(page).toHaveLength(2);
			expect(page).toContainEqual(
				expect.objectContaining({
					eventId: expectedEventId,
					kind: kind || null,
					reason: "Invalid protected-write outbox entry",
					quarantineToken: expect.objectContaining({ eventId: expectedTokenEventId }),
				}),
			);
			expect(page).toContainEqual(
				expect.objectContaining({
					eventId: claim.eventId,
					kind: "updated",
					reason: "operator hold",
				}),
			);
		},
	);
	test("a BLOB dead-letter token is non-actionable and cannot requeue a matching TEXT row", async () => {
		const f = await seed();
		const blobBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
		await executor.query(
			"UPDATE ops_outbox_v1 SET event_id=?, created_at=0 WHERE environment_id=?",
			[blobBytes, f.intent.environmentId],
		);
		const textCollision = fixture(f.intent.environmentId);
		const collisionEntry = {
			...textCollision.entry,
			events: [{ ...first(textCollision.entry.events), eventId: "blob:deadbeef" }],
		};
		await tx((t) => journal.record(t, textCollision.intent, collisionEntry));
		// Quarantine the BLOB row via claim(), then claim & quarantine the literal "blob:deadbeef" TEXT row.
		expect(await f.worker.claim({ limit: 1, leaseMs: 1 })).toEqual([]);
		const textClaim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(textClaim.eventId).toBe("blob:deadbeef");
		const textQuarantine = await f.worker.quarantine(textClaim.deliveryToken, {
			reason: "literal text hold",
		});
		if (!textQuarantine) throw new Error("expected text quarantine token");
		// Bump BLOB quarantine generation to match if needed, and verify using the BLOB token fails
		// closed (never requeues the literal "blob:deadbeef" TEXT row).
		const page = await f.worker.inspectDeadLetters({ limit: 5 });
		const blobDead = page.find((row) => row.reason === "Invalid protected-write outbox entry");
		if (!blobDead) throw new Error("expected BLOB dead letter");
		expect(blobDead.eventId).toBe("blob:deadbeef");
		await expect(f.worker.requeue(blobDead.quarantineToken)).rejects.toThrow(TypeError);
		await expect(
			f.worker.requeue({
				...blobDead.quarantineToken,
				generation: textQuarantine.generation,
			}),
		).rejects.toThrow(TypeError);
		// Literal TEXT row remains quarantined and unclaimable.
		expect(await f.worker.claim({ limit: 5, leaseMs: 30000 })).toEqual([]);
		expect(
			(await f.worker.inspectDeadLetters({ limit: 5 })).some(
				(row) => row.eventId === "blob:deadbeef" && row.reason === "literal text hold",
			),
		).toBe(true);
	});
	test("a failed quarantine history insert rolls the claim back", async () => {
		const f = await seed();
		await poison(f.intent.environmentId);
		await executor.query(
			`INSERT INTO ops_actions_v1 (environment_id,event_id,generation,action_id,action,operator,reason,recorded_at)
 SELECT environment_id,event_id,1,'collision','quarantine','null','test',created_at FROM ops_outbox_v1 WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		await expect(f.worker.claim({ limit: 1, leaseMs: 1 })).rejects.toBeInstanceOf(
			MutationJournalRowError,
		);
		expect(await retained(f.intent.environmentId)).toEqual({ events: 1, dead: 0 });
		expect(
			(
				await executor.query(
					"SELECT CAST(claim_generation AS TEXT) AS generation FROM ops_outbox_v1 WHERE environment_id=?",
					[f.intent.environmentId],
				)
			).rows,
		).toEqual([{ generation: "0" }]);
	});

	test("malformed stored payload can be quarantined using the exact-event inspection lease", async () => {
		const f = await seed();
		await poison(f.intent.environmentId);
		const token = await f.worker.claimForInspection({
			eventId: first(f.entry.events).eventId,
			leaseMs: 30000,
		});
		if (!token) throw new Error("Missing inspection lease");
		const dead = await f.worker.quarantine(token, { reason: "payload decode failure" });
		if (!dead) throw new Error("Missing quarantine token");
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).reason).toBe(
			"payload decode failure",
		);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
		expect(await f.worker.requeue(dead)).toBe(true);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).reason).toBe(
			"Invalid protected-write outbox entry",
		);
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toBeDefined();
	});
	test("foreign environments and invalid bounds cannot operate on quarantine", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const other = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: prefix,
			environmentId: "other",
		});
		expect(
			await other.claimForInspection({ eventId: claim.eventId, leaseMs: 30000 }),
		).toBeUndefined();
		expect(await other.quarantine(claim.deliveryToken, { reason: "wrong env" })).toBeUndefined();
		for (const reason of ["", " ", "x".repeat(1025), "bad\0reason"])
			await expect(f.worker.quarantine(claim.deliveryToken, { reason })).rejects.toThrow();
		for (const limit of [0, 1001, Number.NaN])
			await expect(f.worker.inspectDeadLetters({ limit })).rejects.toThrow();
		for (const leaseMs of [0, 300001, 0.5])
			await expect(
				f.worker.claimForInspection({ eventId: claim.eventId, leaseMs }),
			).rejects.toThrow();
		await expect(f.worker.claimForInspection({ eventId: "", leaseMs: 1 })).rejects.toThrow();
		await expect(
			f.worker.quarantine({ ...claim.deliveryToken, generation: "0" }, { reason: "invalid" }),
		).rejects.toThrow();
		await expect(f.worker.requeue({ ...claim.deliveryToken, generation: "0" })).rejects.toThrow();
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "valid" });
		if (!dead) throw new Error("Missing token");
		expect(await other.requeue(dead)).toBe(false);
		expect(await other.inspectDeadLetters({ limit: 10 })).toEqual([]);
	});
	test("quarantine competes atomically with acknowledgement and retry", async () => {
		for (const action of ["acknowledge", "retry"] as const) {
			const f = await seed();
			const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
			const outcomes = await Promise.allSettled([
				f.worker.quarantine(claim.deliveryToken, { reason: "racing" }),
				action === "acknowledge"
					? f.worker.acknowledge(claim.deliveryToken)
					: f.worker.retry(claim.deliveryToken, { delayMs: 0 }),
			]);
			expect(
				outcomes.filter((result) => result.status === "fulfilled" && Boolean(result.value)),
			).toHaveLength(1);
			expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toBeDefined();
		}
	});
	test("competing requeues cannot both succeed or expose a partially quarantined event", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "race" });
		if (!dead) throw new Error("Missing token");
		const results = await Promise.allSettled([f.worker.requeue(dead), f.worker.requeue(dead)]);
		expect(results.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(
			1,
		);
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toEqual([]);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toHaveLength(1);
	});
	test("exhausted generations never wrap and quarantine reserves recovery increments", async () => {
		const f = await seed();
		await setGeneration(f.intent.environmentId, "9223372036854775804");
		const token = await f.worker.claimForInspection({
			eventId: first(f.entry.events).eventId,
			leaseMs: 30000,
		});
		if (!token) throw new Error("Missing token");
		expect(token.generation).toBe("9223372036854775805");
		expect(await f.worker.quarantine(token, { reason: "too close to exhaustion" })).toBeUndefined();
		expect(await f.worker.acknowledge(token)).toBe(true);
		expect(await f.worker.inspectOperatorActions({ eventId: token.eventId, limit: 10 })).toEqual(
			[],
		);
	});
	test("bounded dead-letter inspection fails closed on inconsistent durable generation", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.quarantine(claim.deliveryToken, { reason: "first" });
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toHaveLength(1);
		await corruptGeneration(f.intent.environmentId);
		await expect(f.worker.inspectDeadLetters({ limit: 1 })).rejects.toMatchObject({
			code: "MUTATION_JOURNAL_CORRUPT",
		});
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
	});
	test("fresh/repeated/legacy migration preserves existing outcomes and missing migration fails closed", async () => {
		const migrationPrefix = "upgrade_ops";
		const legacy = mutationJournalSchema(migrationPrefix)
			.split(";")
			.slice(0, 3)
			.filter((x) => x.trim());
		for (const statement of legacy) await executor.query(statement);
		const legacyJournal = createMutationJournal(migrationPrefix);
		const f = fixture();
		await tx((t) => legacyJournal.record(t, f.intent, f.entry));
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: migrationPrefix,
			environmentId: f.intent.environmentId,
		});
		await expect(worker.claim({ limit: 1, leaseMs: 30000 })).rejects.toThrow();
		await expect(worker.inspectDeadLetters({ limit: 1 })).rejects.toThrow();
		await migrate(migrationPrefix);
		await migrate(migrationPrefix);
		expect((await legacyJournal.lookup(executor, f.intent))?.receiptId).toBe(f.entry.receiptId);
		const claim = first(await worker.claim({ limit: 1, leaseMs: 30000 }));
		expect(await worker.quarantine(claim.deliveryToken, { reason: "migrated" })).toBeDefined();
		await migrate(migrationPrefix);
		expect(await worker.inspectDeadLetters({ limit: 1 })).toHaveLength(1);
		await migrate("fresh_ops");
		await migrate("fresh_ops");
	});
	test("migration rejects a malformed pre-existing quarantine table", async () => {
		const migrationPrefix = "corrupt_ops";
		for (const statement of mutationJournalSchema(migrationPrefix)
			.split(";")
			.slice(0, 3)
			.filter((x) => x.trim()))
			await executor.query(statement);
		await executor.query(`CREATE TABLE corrupt_ops_dead_v1 (environment_id text, event_id text)`);
		await expect(migrate(migrationPrefix)).rejects.toThrow();
	});
	test("dead-letter limit is enforced and delivered events cannot acquire operator leases", async () => {
		const f = await seed();
		const second = fixture(f.intent.environmentId);
		await tx((t) => journal.record(t, second.intent, second.entry));
		const claims = await f.worker.claim({ limit: 2, leaseMs: 30000 });
		for (const claim of claims)
			await f.worker.quarantine(claim.deliveryToken, { reason: "two poison events" });
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toHaveLength(1);
		expect(await f.worker.inspectDeadLetters({ limit: 2 })).toHaveLength(2);
		const dead = first(await f.worker.inspectDeadLetters({ limit: 1 }));
		await f.worker.requeue(dead.quarantineToken);
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await f.worker.acknowledge(claim.deliveryToken);
		expect(
			await f.worker.claimForInspection({ eventId: claim.eventId, leaseMs: 30000 }),
		).toBeUndefined();
		expect(await f.worker.quarantine(claim.deliveryToken, { reason: "delivered" })).toBeUndefined();
	});
	test("quarantine and requeue roll back their first write if the side-table write is lost", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const broken: ParameterizedSqliteExecutor = {
			query: executor.query.bind(executor),
			transaction(options, operation) {
				return executor.transaction(options, (tx) =>
					operation({
						query(sql, values) {
							if (sql.startsWith("INSERT INTO") && sql.includes("dead_v1"))
								return Promise.resolve({ rows: [], rowCount: 0 });
							return tx.query(sql, values);
						},
						transaction: tx.transaction.bind(tx),
					}),
				);
			},
		};
		const worker = createSqliteProtectedWriteOutbox({
			executor: broken,
			tablePrefix: prefix,
			environmentId: f.intent.environmentId,
		});
		await expect(
			worker.quarantine(claim.deliveryToken, { reason: "not saved" }),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
		expect(await f.worker.inspectDeadLetters({ limit: 1 })).toEqual([]);
		// Original lease is still valid because the generation update rolled back.
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "saved" });
		if (!dead) throw new Error("Missing token");
		const lost: ParameterizedSqliteExecutor = {
			query: executor.query.bind(executor),
			transaction(options, operation) {
				return executor.transaction(options, (tx) =>
					operation({
						query(sql, values) {
							if (sql.startsWith("UPDATE") && sql.includes("SET requeued_at"))
								return Promise.resolve({ rows: [], rowCount: 0 });
							return tx.query(sql, values);
						},
						transaction: tx.transaction.bind(tx),
					}),
				);
			},
		};
		await expect(
			createSqliteProtectedWriteOutbox({
				executor: lost,
				tablePrefix: prefix,
				environmentId: f.intent.environmentId,
			}).requeue(dead),
		).rejects.toMatchObject({ code: "MUTATION_JOURNAL_CORRUPT" });
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).quarantineToken).toEqual(dead);
		expect(await f.worker.claim({ limit: 1, leaseMs: 30000 })).toEqual([]);
		expect(await f.worker.requeue(dead)).toBe(true);
	});
	test("requeue at the generation maximum is rejected without losing quarantine", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "exhausted" });
		if (!dead) throw new Error("Missing token");
		await setGeneration(f.intent.environmentId, "9223372036854775807");
		await executor.query(
			`UPDATE main.ops_dead_v1 SET generation=9223372036854775807 WHERE environment_id=?`,
			[f.intent.environmentId],
		);
		const max = { ...dead, generation: "9223372036854775807" };
		expect(await f.worker.requeue(max)).toBe(false);
		expect(first(await f.worker.inspectDeadLetters({ limit: 1 })).quarantineToken).toEqual(max);
		expect(
			await f.worker.claimForInspection({ eventId: dead.eventId, leaseMs: 30000 }),
		).toBeUndefined();
	});

	test("quarantine side-table triggers are rejected", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		await executor.query(
			`CREATE TRIGGER main.dead_trap BEFORE INSERT ON ops_dead_v1 BEGIN SELECT RAISE(IGNORE); END`,
		);
		try {
			await expect(f.worker.quarantine(claim.deliveryToken, { reason: "trigger" })).rejects.toThrow(
				"triggers are unsupported",
			);
			await expect(migrate(prefix)).rejects.toThrow("triggers are unsupported");
		} finally {
			await executor.query(`DROP TRIGGER main.dead_trap`);
		}
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(true);
	});
	test("migration refuses a quarantine schema with a cascading event FK", async () => {
		const name = "cascade_ops";
		for (const statement of mutationJournalSchema(name)
			.split(";")
			.filter((x) => x.trim()))
			await executor.query(
				statement.includes('CREATE TABLE "cascade_ops_dead_v1"')
					? statement.replace(
							'REFERENCES "cascade_ops_outbox_v1" (environment_id, event_id)',
							'REFERENCES "cascade_ops_outbox_v1" (environment_id, event_id) ON DELETE CASCADE',
						)
					: statement,
			);
		await expect(migrate(name)).rejects.toThrow("Incompatible protected-write schema");
	});
	test("claim racing requeue sees either quarantine or the new fenced delivery", async () => {
		const f = await seed();
		const claim = first(await f.worker.claim({ limit: 1, leaseMs: 30000 }));
		const dead = await f.worker.quarantine(claim.deliveryToken, { reason: "claim race" });
		if (!dead) throw new Error("Missing token");
		const results = await Promise.allSettled([
			f.worker.requeue(dead),
			f.worker.claim({ limit: 1, leaseMs: 30000 }),
		]);
		const requeued = results[0];
		if (requeued.status === "rejected") throw requeued.reason;
		expect(requeued.value).toBe(true);
		const racing = results[1];
		const claims = racing.status === "fulfilled" ? racing.value : [];
		const delivered = claims.length ? claims : await f.worker.claim({ limit: 1, leaseMs: 30000 });
		expect(delivered).toHaveLength(1);
		expect(BigInt(first(delivered).deliveryToken.generation)).toBeGreaterThan(
			BigInt(dead.generation),
		);
		expect(await f.worker.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await f.worker.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await f.worker.acknowledge(first(delivered).deliveryToken)).toBe(true);
	});

	test("C2: the public receipts facade returns a stored schema-2 receipt verbatim beside schema-1 rows", async () => {
		const f = fixture();
		const metadataV2 = {
			...metadata,
			schemaVersion: 2 as const,
			hierarchy: {
				controlProfileId: '["main","rolebook_control"]',
				lifecycleGeneration: "3",
				receiptDigest: `sha256:${"a".repeat(64)}`,
				policyIdentity: {
					policyStoreId: '["main","rolebook"]',
					activeGeneration: "1",
					activeDigest: `sha256:${"b".repeat(64)}`,
					catalogGeneration: "1",
					controlProfileId: '["main","rolebook_control"]',
					tenantRolesRevision: "0",
				},
				links: [
					{ type: "document", id: "d1", linkRevision: "1" },
					{ type: "folder", id: "f1", linkRevision: "2" },
				],
				validUntil: null,
				bootstrap: {
					type: "tenant_admin",
					id: "admin",
					incarnation: "1",
					version: "v1",
					descriptorDigest: `sha256:${"c".repeat(64)}`,
				},
				membershipRevision: "0",
				principalGenerations: [{ type: "user", id: "alice", generation: "0" }],
			},
		};
		await tx((t) => journal.record(t, f.intent, { ...f.entry, metadata: metadataV2 as never }));
		expect(await f.scoped.lookup({ idempotencyKey: f.intent.idempotencyKey })).toMatchObject({
			receiptId: f.entry.receiptId,
			metadata: metadataV2,
		});
		const v1 = await seed();
		expect(await v1.scoped.lookup({ idempotencyKey: v1.intent.idempotencyKey })).toMatchObject({
			metadata: { schemaVersion: 1 },
		});
	});
});
