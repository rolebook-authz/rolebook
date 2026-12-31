import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { canonicalValueJson } from "@rolebook/core";
import {
	type AuthorizationDecisionMetadata,
	captureHierarchyBatchDecisionMetadata,
	decisionMetadataUtf8Bytes,
	HIERARCHY_BATCH_METADATA_MAX_BYTES,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createMutationJournal,
	mutationJournalSchema,
	protectedIntentDigest,
	type ReceiptIntent,
} from "../src/mutation-journal.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

/** Privately constructed v3 metadata. A public enrolled batch cannot reach 65 revisions or 256 KiB. */
function batchHierarchy(
	links: readonly { readonly type: string; readonly id: string; readonly linkRevision: string }[],
) {
	return {
		controlProfileId: '["main","rolebook_control"]',
		lifecycleGeneration: "7",
		receiptDigest: "sha256:receipt",
		policyIdentity: {
			policyStoreId: '["main","rolebook"]',
			activeGeneration: "1",
			activeDigest: `sha256:${"b".repeat(64)}`,
			catalogGeneration: "1",
			controlProfileId: '["main","rolebook_control"]',
			tenantRolesRevision: "0",
		},
		links,
		validUntil: "2026-11-09T00:00:00.000Z",
		bootstrap: {
			type: "tenant_admin",
			id: "admin",
			incarnation: "1",
			version: "v1",
			descriptorDigest: `sha256:${"c".repeat(64)}`,
		},
		membershipRevision: "0",
		principalGenerations: [{ type: "user", id: "alice", generation: "2" }],
	};
}

function v3Value(
	scopeId: string,
	lengths?: readonly (readonly number[])[],
	revisions?: readonly {
		readonly domain: string;
		readonly scope: string;
		readonly revision: string;
	}[],
) {
	const ids = Array.from({ length: 32 }, (_, index) => `d${String(index).padStart(2, "0")}`);
	return {
		schemaVersion: 3 as const,
		scopeId,
		authorityEpoch: "epoch-a",
		policyVersion: "fixture-v1",
		revisions: revisions ?? [{ domain: "policy", scope: "environment-a", revision: "1" }],
		evaluatedAt: "2026-11-08T00:00:00.000Z",
		consistency: {
			mode: "consistentLocalSnapshot" as const,
			snapshotId: "fixture-snapshot",
			snapshotObservedAt: "2026-11-08T00:00:00.000Z",
		},
		targets: ids.map((id, target) => {
			const links = [
				{ type: "document", id, linkRevision: "4" },
				...(lengths?.[target] ?? []).map((length, index) => ({
					type: "folder",
					id: `${String(index).padStart(2, "0")}${"a".repeat(length)}`,
					linkRevision: "1",
				})),
			];
			return { resource: { type: "document", id }, hierarchy: batchHierarchy(links) };
		}),
	};
}

function paddedLengths(scopeId: string, extra: number): number[][] {
	const pads = Array.from({ length: 32 }, () => Array.from({ length: 16 }, () => 1));
	const measured = decisionMetadataUtf8Bytes(
		captureHierarchyBatchDecisionMetadata(v3Value(scopeId, pads)),
	);
	let deficit = HIERARCHY_BATCH_METADATA_MAX_BYTES - measured + extra;
	for (const row of pads) {
		for (const [index, length] of row.entries()) {
			if (deficit === 0) break;
			const add = Math.min(1000 - length, deficit);
			row[index] = length + add;
			deficit -= add;
		}
	}
	if (deficit !== 0) throw new Error(`metadata pad missed the cap by ${deficit}`);
	return pads;
}

function batchResult(value: {
	readonly targets: readonly {
		readonly resource: { readonly type: string; readonly id: string };
	}[];
}) {
	return {
		updates: value.targets.map((target) => ({ resource: target.resource, version: "v2" })),
	};
}

function first<T>(items: readonly T[]): T {
	const item = items[0];
	if (item === undefined) throw new Error("Expected a fixture row");
	return item;
}

const suite = postgresTestUrl ? describe : describe.skip;
suite("31/32 protected-write journal substrate", () => {
	const schema = `journal_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool);
	const prefix = `journal_${crypto.randomUUID().replaceAll("-", "")}`;
	const journal = createMutationJournal(prefix);
	const tx = <T>(work: Parameters<typeof executor.transaction<T>>[1]) =>
		executor.transaction({ isolationLevel: "serializable" }, work);
	const metadata: AuthorizationDecisionMetadata = {
		schemaVersion: 1,
		scopeId: "scope-a",
		authorityEpoch: "epoch-a",
		policyVersion: "fixture-v1",
		revisions: [{ domain: "policy", scope: "environment-a", revision: "1" }],
		evaluatedAt: "2026-11-08T00:00:00.000Z",
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: "fixture-snapshot",
			snapshotObservedAt: "2026-11-08T00:00:00.000Z",
		},
	};
	const intent = (): ReceiptIntent => ({
		environmentId: "env",
		scopeId: "scope-a",
		actorType: "user",
		actorId: "alice",
		idempotencyKey: crypto.randomUUID(),
		operation: "document:update",
		payloadDigest: protectedIntentDigest({ resource: "a", title: "new" }),
	});
	const entry = () => ({
		sealedAt: "2026-11-08T00:00:00.000Z",
		receiptId: crypto.randomUUID(),
		result: { version: "2" },
		metadata,
		events: [
			{ eventId: crypto.randomUUID(), kind: "audit", payload: { action: "document:update" } },
		],
	});
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(mutationJournalSchema(prefix));
		await executor.query(
			`CREATE TABLE ${prefix}_resource (id text PRIMARY KEY, version integer NOT NULL)`,
		);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("canonical payload hashes ignore object key order and distinguish changed intent", () => {
		expect(protectedIntentDigest({ b: 2, a: 1 })).toBe(protectedIntentDigest({ a: 1, b: 2 }));
		expect(protectedIntentDigest({ a: 1 })).not.toBe(protectedIntentDigest({ a: 2 }));
		expect(() => protectedIntentDigest({ a: undefined })).toThrow();
	});

	test("business state, receipt and outbox roll back together", async () => {
		const request = intent(),
			record = entry();
		await expect(
			tx(async (t) => {
				await t.query(`INSERT INTO ${prefix}_resource VALUES ($1, 1)`, [request.idempotencyKey]);
				await journal.record(t, request, record);
				throw new Error("seal failure");
			}),
		).rejects.toThrow("seal failure");
		expect(await journal.lookup(executor, request)).toBeUndefined();
		expect(
			(
				await executor.query(`SELECT * FROM ${prefix}_resource WHERE id = $1`, [
					request.idempotencyKey,
				])
			).rows,
		).toHaveLength(0);
		expect(
			(
				await executor.query(`SELECT * FROM ${prefix}_outbox_v1 WHERE event_id = $1`, [
					first(record.events).eventId,
				])
			).rows,
		).toHaveLength(0);
	});

	test("receipt survives deletion/recreation; actor and scope isolate lookup; altered intent conflicts", async () => {
		const request = intent(),
			record = entry();
		await tx(async (t) => {
			await t.query(`INSERT INTO ${prefix}_resource VALUES ($1, 1)`, [request.idempotencyKey]);
			await journal.record(t, request, record);
		});
		await executor.query(`DELETE FROM ${prefix}_resource WHERE id = $1`, [request.idempotencyKey]);
		await executor.query(`INSERT INTO ${prefix}_resource VALUES ($1, 0)`, [request.idempotencyKey]);
		expect((await journal.lookup(executor, request))?.receiptId).toBe(record.receiptId);
		expect(await journal.lookup(executor, { ...request, actorId: "bob" })).toBeUndefined();
		expect(await journal.lookup(executor, { ...request, scopeId: "scope-b" })).toBeUndefined();
		expect(await journal.lookup(executor, { ...request, environmentId: "other" })).toBeUndefined();
		await expect(
			journal.lookup(executor, {
				...request,
				payloadDigest: protectedIntentDigest({ title: "other" }),
			}),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await expect(
			journal.lookup(executor, { ...request, operation: "document:delete" }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		// Even a caller swallowing a duplicate SQL failure must not commit duplicate business work.
		await expect(
			tx(async (t) => {
				await t.query(`UPDATE ${prefix}_resource SET version = 99 WHERE id = $1`, [
					request.idempotencyKey,
				]);
				try {
					await journal.record(t, request, entry());
				} catch {
					/* deliberate misuse */
				}
			}),
		).rejects.toMatchObject({ code: "23505" });
		expect(
			(
				await executor.query(`SELECT version FROM ${prefix}_resource WHERE id = $1`, [
					request.idempotencyKey,
				])
			).rows[0]?.version,
		).toBe(0);
	});

	test("crash/reclaim fences late ACK; event ID remains stable for sink deduplication", async () => {
		const request = { ...intent(), environmentId: "reclaim" },
			record = entry();
		await tx((t) => journal.record(t, request, record));
		const initial = first(await tx((t) => journal.claim(t, "reclaim", 10, 10)));
		await executor.query("SELECT pg_sleep(0.03)");
		expect(await journal.acknowledge(executor, initial.deliveryToken)).toBe(false);
		const second = first(await tx((t) => journal.claim(t, "reclaim", 10, 30000)));
		expect(second.eventId).toBe(initial.eventId);
		expect(second.deliveryToken.generation).not.toBe(initial.deliveryToken.generation);
		expect(await journal.acknowledge(executor, initial.deliveryToken)).toBe(false);
		expect(await journal.acknowledge(executor, second.deliveryToken)).toBe(true);
		expect(await journal.acknowledge(executor, second.deliveryToken)).toBe(false);
		expect(await tx((t) => journal.claim(t, "reclaim", 10, 1000))).toHaveLength(0);
	});
	test("corrupt stored metadata fails closed instead of becoming a replay success", async () => {
		const request = intent(),
			record = entry();
		await tx((t) => journal.record(t, request, record));
		await executor.query(
			`UPDATE ${prefix}_receipt_v1 SET metadata = '{"schemaVersion":99}'::jsonb WHERE receipt_id = $1`,
			[record.receiptId],
		);
		await expect(journal.lookup(executor, request)).rejects.toMatchObject({
			code: "MUTATION_JOURNAL_CORRUPT",
		});
		await expect(
			tx((t) => journal.record(t, intent(), { ...entry(), receiptId: "" })),
		).rejects.toThrow("identity/scope");
	});

	test("stored seal before evaluation is corrupt recovery evidence", async () => {
		const request = intent(),
			record = entry();
		await tx((t) => journal.record(t, request, record));
		await executor.query(
			`UPDATE ${prefix}_receipt_v1 SET sealed_at = '2000-01-01T00:00:00Z' WHERE receipt_id = $1`,
			[record.receiptId],
		);
		await expect(journal.lookup(executor, request)).rejects.toMatchObject({
			code: "MUTATION_JOURNAL_CORRUPT",
		});
	});

	test("claims capture immutable payloads in oldest-first order and reject out-of-range tokens", async () => {
		const request = { ...intent(), environmentId: "ordered" };
		const record = {
			...entry(),
			events: [
				{ eventId: "z-first", kind: "audit", payload: { nested: { action: "update" } } },
				{ eventId: "a-second", kind: "audit", payload: { nested: { action: "delete" } } },
			],
		};
		await tx((t) => journal.record(t, request, record));
		await executor.query(
			`UPDATE ${prefix}_outbox_v1 SET created_at = CASE event_id WHEN 'z-first' THEN '2026-01-01'::timestamptz ELSE '2026-01-02'::timestamptz END WHERE environment_id = 'ordered'`,
		);
		const claims = await journal.claim(executor, "ordered", 10, 30000);
		expect(claims.map((c) => c.eventId)).toEqual(["z-first", "a-second"]);
		expect(Object.isFrozen(first(claims).payload)).toBe(true);
		await expect(
			journal.acknowledge(executor, {
				environmentId: "ordered",
				eventId: "z-first",
				generation: "9999999999999999999",
			}),
		).rejects.toThrow("Invalid claim generation");
	});

	test("an ordinary claim rechecks a quarantine committed after its candidate snapshot", async () => {
		const environmentId = "overlap";
		const record = entry();
		const { eventId } = first(record.events);
		await tx((t) => journal.record(t, { ...intent(), environmentId }, record));
		await executor.query(`INSERT INTO ${prefix}_resource VALUES ('gate', 0)`);

		// OFFSET is evaluated under the candidate statement's snapshot, before any
		// outbox row is locked. Block it on an unrelated row owned by the operator.
		let candidates: unknown;
		const worker = createPgExecutor({
			async connect() {
				const client = await pool.connect();
				return {
					async query(sql, values) {
						if (!sql.includes("SKIP LOCKED")) return client.query(sql, values);
						const gate = `OFFSET (SELECT version FROM ${prefix}_resource WHERE id = 'gate' FOR UPDATE)`;
						const result = await client.query(sql.replace("LIMIT $2", `LIMIT $2 ${gate}`), values);
						candidates = result.rows;
						return result;
					},
					release: (error) => client.release(error),
				};
			},
		});
		let claim: ReturnType<typeof journal.claim> | undefined;
		const recovery = await tx(async (t) => {
			await t.query(`SELECT version FROM ${prefix}_resource WHERE id = 'gate' FOR UPDATE`);
			claim = journal.claim(worker, environmentId, 1, 30000);
			claim.catch(() => {});
			const deadline = Date.now() + 5000;
			while (
				!(
					await t.query(
						`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
					)
				).rows.length
			) {
				if (Date.now() >= deadline) throw new Error("Claim never reached the snapshot gate");
				await Bun.sleep(5);
			}
			const operator = {
				...t,
				transaction: <T>(_options: unknown, work: (session: typeof t) => Promise<T>) => work(t),
			};
			const lease = await journal.claimForInspection(operator, environmentId, eventId, 30000);
			if (!lease) throw new Error("Missing inspection lease");
			return journal.quarantine(operator, lease, "review");
		});
		expect(await claim).toEqual([]);
		expect(candidates).toEqual([{ environment_id: environmentId, event_id: eventId }]);
		if (!recovery) throw new Error("Missing quarantine token");
		expect(recovery.generation).toBe("2");
		expect(
			first(await journal.inspectDeadLetters(executor, environmentId, 1)).quarantineToken,
		).toEqual(recovery);
		expect(await journal.requeue(executor, recovery)).toBe(true);
		expect(first(await journal.claim(executor, environmentId, 1, 30000)).eventId).toBe(eventId);
	});

	test("late commit remains pending after newer committed events were delivered", async () => {
		const lateIntent = { ...intent(), environmentId: "late" },
			late = entry();
		const earlyIntent = { ...intent(), environmentId: "late" },
			early = entry();
		await tx(async (older) => {
			await journal.record(older, lateIntent, late);
			await tx((newer) => journal.record(newer, earlyIntent, early));
			const claims = await journal.claim(executor, "late", 10, 30000);
			expect(claims.map((c) => c.eventId)).toEqual([first(early.events).eventId]);
			expect(await journal.acknowledge(executor, first(claims).deliveryToken)).toBe(true);
		});
		const claims = await journal.claim(executor, "late", 10, 30000);
		expect(claims.map((c) => c.eventId)).toEqual([first(late.events).eventId]);
	});

	// C2: stored-schema dispatch. Decoding follows the row's OWN `schemaVersion`, never today's route:
	// v1 → authorization metadata, v2 → hierarchy metadata, anything else closed.
	const metadataV2 = {
		...metadata,
		schemaVersion: 2 as const,
		hierarchy: {
			controlProfileId: '["journal","rolebook_control"]',
			lifecycleGeneration: "3",
			receiptDigest: `sha256:${"a".repeat(64)}`,
			policyIdentity: {
				policyStoreId: '["journal","rolebook"]',
				activeGeneration: "1",
				activeDigest: `sha256:${"b".repeat(64)}`,
				catalogGeneration: "1",
				controlProfileId: '["journal","rolebook_control"]',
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

	test("C2 stored schema: v1 and v2 receipts record and decode by their own schemaVersion, verbatim", async () => {
		const v1Intent = intent();
		const v1 = entry();
		const v2Intent = intent();
		const v2 = { ...entry(), metadata: metadataV2 };
		await tx((t) => journal.record(t, v1Intent, v1));
		await tx((t) => journal.record(t, v2Intent, v2 as never));
		expect(await journal.lookup(executor, v1Intent)).toEqual({
			receiptId: v1.receiptId,
			result: v1.result,
			metadata,
			sealedAt: v1.sealedAt,
		});
		expect(await journal.lookup(executor, v2Intent)).toEqual({
			receiptId: v2.receiptId,
			result: v2.result,
			metadata: metadataV2,
			sealedAt: v2.sealedAt,
		});
		// Stored verbatim: a v1 row is never upgraded, a v2 row never loses its hierarchy block.
		const stored = await executor.query(
			`SELECT idempotency_key, metadata FROM ${prefix}_receipt_v1 WHERE idempotency_key = ANY($1::text[])`,
			[[v1Intent.idempotencyKey, v2Intent.idempotencyKey]],
		);
		const byKey = new Map(stored.rows.map((row) => [row.idempotency_key, row.metadata]));
		expect(byKey.get(v1Intent.idempotencyKey)).toEqual(metadata);
		expect(byKey.get(v2Intent.idempotencyKey)).toEqual(metadataV2);
	});

	test("C2 closed schema: unknown, absent and malformed metadata are refused at record and decode", async () => {
		for (const bad of [
			{ ...metadata, schemaVersion: 3 },
			{ ...metadata, schemaVersion: undefined },
			{ ...metadataV2, hierarchy: { ...metadataV2.hierarchy, links: [] } },
			{ ...metadata, hierarchy: metadataV2.hierarchy },
			{ ...metadataV2, hierarchy: undefined },
		])
			await expect(
				tx((t) => journal.record(t, intent(), { ...entry(), metadata: bad as never })),
			).rejects.toThrow();
		for (const [index, corrupt] of [
			{ ...metadata, schemaVersion: 3 },
			{ ...metadataV2, schemaVersion: 1 },
			{ ...metadataV2, hierarchy: { ...metadataV2.hierarchy, receiptDigest: "" } },
		].entries()) {
			const stored = intent();
			await tx((t) => journal.record(t, stored, entry()));
			await executor.query(
				`UPDATE ${prefix}_receipt_v1 SET metadata = $1::jsonb WHERE idempotency_key = $2`,
				[JSON.stringify(corrupt), stored.idempotencyKey],
			);
			const error = await journal.lookup(executor, stored).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect({ index, name: (error as Error | undefined)?.name }).toEqual({
				index,
				name: "MutationJournalRowError",
			});
		}
	});

	test("65 revisions and 262145 bytes roll the effect back; 262144 commits and a stored over-cap row is corrupt", async () => {
		const scopeId = "scope-a";
		// A supported enrolled write cannot reach 65 revisions: one identity revision, policy,
		// tenant roles, and one sharing scope per target. This is the journal boundary.
		const tooMany = v3Value(
			scopeId,
			[[1], [1]],
			[
				{ domain: "policy", scope: "environment-a", revision: "1" },
				...Array.from({ length: 64 }, (_, index) => ({
					domain: "sharing",
					scope: `s${String(index).padStart(2, "0")}`,
					revision: "1",
				})),
			],
		);
		const overLengths = paddedLengths(scopeId, 1);
		const over = v3Value(scopeId, overLengths);
		for (const [id, value] of [
			["rev-65", tooMany],
			["over-cap", over],
		] as const) {
			const request = { ...intent(), idempotencyKey: id };
			const record = {
				...entry(),
				metadata: value as never,
				result: batchResult(value),
			};
			await expect(
				tx(async (t) => {
					await t.query(`INSERT INTO ${prefix}_resource VALUES ($1, 1)`, [id]);
					await journal.record(t, request, record);
				}),
			).rejects.toThrow("authorization decision metadata");
			expect(
				(await executor.query(`SELECT id FROM ${prefix}_resource WHERE id = $1`, [id])).rows,
			).toEqual([]);
			expect(await journal.lookup(executor, request)).toBeUndefined();
			expect(
				(
					await executor.query(`SELECT * FROM ${prefix}_outbox_v1 WHERE event_id = $1`, [
						first(record.events).eventId,
					])
				).rows,
			).toHaveLength(0);
		}
		const exact = captureHierarchyBatchDecisionMetadata(
			v3Value(scopeId, paddedLengths(scopeId, 0)),
		);
		expect(decisionMetadataUtf8Bytes(exact)).toBe(HIERARCHY_BATCH_METADATA_MAX_BYTES);
		const request = { ...intent(), idempotencyKey: "exact-cap" };
		await tx(async (t) => {
			await t.query(`INSERT INTO ${prefix}_resource VALUES ($1, 1)`, [request.idempotencyKey]);
			await journal.record(t, request, {
				...entry(),
				metadata: exact,
				result: {
					updates: exact.targets.map((target) => ({ resource: target.resource, version: "v2" })),
				},
			});
		});
		const decoded = await journal.lookup(executor, request);
		expect(canonicalValueJson(decoded?.metadata)).toBe(canonicalValueJson(exact));
		const storedOver = { ...intent(), idempotencyKey: "stored-over" };
		const retained = v3Value(scopeId, overLengths);
		const retainedResult = {
			updates: retained.targets.map((target) => ({ resource: target.resource, version: "v2" })),
		};
		await tx((t) =>
			journal.record(t, storedOver, {
				...entry(),
				metadata: exact,
				result: {
					updates: exact.targets.map((target) => ({ resource: target.resource, version: "v2" })),
				},
			}),
		);
		await executor.query(
			`UPDATE ${prefix}_receipt_v1 SET metadata = $1::jsonb, result = $2::jsonb WHERE idempotency_key = $3`,
			[canonicalValueJson(retained), canonicalValueJson(retainedResult), storedOver.idempotencyKey],
		);
		await expect(journal.lookup(executor, storedOver)).rejects.toMatchObject({
			name: "MutationJournalRowError",
		});
		const storedMany = { ...intent(), idempotencyKey: "stored-65" };
		await tx((t) => journal.record(t, storedMany, entry()));
		await executor.query(
			`UPDATE ${prefix}_receipt_v1 SET metadata = $1::jsonb, result = $2::jsonb WHERE idempotency_key = $3`,
			[
				canonicalValueJson(tooMany),
				canonicalValueJson(batchResult(tooMany)),
				storedMany.idempotencyKey,
			],
		);
		await expect(journal.lookup(executor, storedMany)).rejects.toMatchObject({
			name: "MutationJournalRowError",
			cause: { message: expect.stringContaining("authorization decision metadata") },
		});
		const sixtyFour = captureHierarchyBatchDecisionMetadata(
			v3Value(
				scopeId,
				[[1], [1]],
				[
					{ domain: "policy", scope: "environment-a", revision: "1" },
					...Array.from({ length: 63 }, (_, index) => ({
						domain: "sharing",
						scope: `s${String(index).padStart(2, "0")}`,
						revision: "1",
					})),
				],
			),
		);
		expect(sixtyFour.revisions).toHaveLength(64);
		const withinCap = { ...intent(), idempotencyKey: "rev-64" };
		await tx(async (t) => {
			await t.query(`INSERT INTO ${prefix}_resource VALUES ($1, 1)`, [withinCap.idempotencyKey]);
			await journal.record(t, withinCap, {
				...entry(),
				metadata: sixtyFour,
				result: batchResult(sixtyFour),
			});
		});
		expect(canonicalValueJson((await journal.lookup(executor, withinCap))?.metadata)).toBe(
			canonicalValueJson(sixtyFour),
		);
		expect(
			(
				await executor.query(`SELECT id FROM ${prefix}_resource WHERE id = $1`, [
					withinCap.idempotencyKey,
				])
			).rows,
		).toEqual([{ id: "rev-64" }]);
	});
});
