/**
 * C2 (required journal tests): the SQLite protected-write journal
 * records and decodes stored receipt metadata by its OWN `schemaVersion` on every supported driver
 * — v1 → authorization metadata, v2 → hierarchy metadata — verbatim (never upgraded), and refuses an
 * unknown, absent or malformed version at record and at decode.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalValueJson } from "@rolebook/core";
import {
	type AuthorizationDecisionMetadata,
	captureHierarchyBatchDecisionMetadata,
	decisionMetadataUtf8Bytes,
	HIERARCHY_BATCH_METADATA_MAX_BYTES,
} from "@rolebook/sharing";
import {
	createBunSqliteQueryExecutorWithHost,
	isBunSqliteQueryExecutor,
} from "../src/bun-query-executor.js";
import { MAX_QUERY_IPC_BYTES, utf8Length, withinIpcCap } from "../src/bun-query-protocol.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	createMutationJournal,
	mutationJournalSchema,
	protectedIntentDigest,
	type ReceiptIntent,
} from "../src/mutation-journal.js";
import { portWorkerHost } from "./bun-query-support.js";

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
		authorityEpoch: "epoch",
		policyVersion: "v1",
		revisions: revisions ?? [{ domain: "policy", scope: "env", revision: "1" }],
		evaluatedAt: "2026-11-08T00:00:00.000Z",
		consistency: {
			mode: "consistentLocalSnapshot" as const,
			snapshotId: "snapshot",
			snapshotObservedAt: "2026-11-08T00:00:00.000Z",
		},
		targets: ids.map((id, target) => ({
			resource: { type: "document", id },
			hierarchy: batchHierarchy([
				{ type: "document", id, linkRevision: "4" },
				...(lengths?.[target] ?? []).map((length, index) => ({
					type: "folder",
					id: `${String(index).padStart(2, "0")}${"a".repeat(length)}`,
					linkRevision: "1",
				})),
			]),
		})),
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

describe.each(["bun", "libsql", "worker"] as const)(
	"C2 stored-schema journal SQLite %s",
	(driver) => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-c2-journal-"));
		const path = join(directory, "journal.sqlite");
		const db = new Database(path);
		db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
		const bun = driver === "bun" ? createBunSqliteExecutor(path) : undefined;
		const libsql =
			driver === "bun" || driver === "worker"
				? undefined
				: createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
		const executor =
			bun ??
			libsql ??
			createBunSqliteQueryExecutorWithHost({ filename: path, maxConnections: 1 }, portWorkerHost());
		const prefix = "c2j";
		const journal = createMutationJournal(prefix);
		const tx = <T>(work: Parameters<typeof executor.transaction<T>>[1]) =>
			executor.transaction({ behavior: "immediate" }, work);
		beforeAll(() => {
			db.exec(mutationJournalSchema(prefix));
			db.exec(`CREATE TABLE ${prefix}_resource (id text PRIMARY KEY, version integer NOT NULL)`);
		});
		afterAll(async () => {
			if (isBunSqliteQueryExecutor(executor)) await executor.close();
			await bun?.close();
			await libsql?.close();
			db.close();
			rmSync(directory, { recursive: true, force: true });
		});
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
		const intent = (): ReceiptIntent => ({
			environmentId: "env",
			scopeId: "tenant",
			actorType: "user",
			actorId: "alice",
			idempotencyKey: crypto.randomUUID(),
			operation: "protected.update.v1",
			payloadDigest: protectedIntentDigest({ resource: "d1", title: "new" }),
		});
		const entry = (value: unknown = metadata) => ({
			receiptId: crypto.randomUUID(),
			result: { version: "2" },
			metadata: value as never,
			sealedAt: "2026-11-08T00:00:00.000Z",
			events: [{ eventId: crypto.randomUUID(), kind: "audit", payload: { ok: true } }],
		});

		test("C2 stored schema: v1 and v2 receipts record and decode by their own schemaVersion, verbatim", async () => {
			const v1Intent = intent();
			const v1 = entry();
			const v2Intent = intent();
			const v2 = entry(metadataV2);
			await tx((t) => journal.record(t, v1Intent, v1));
			await tx((t) => journal.record(t, v2Intent, v2));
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
			const stored = new Map(
				(
					db.query(`SELECT idempotency_key, metadata FROM ${prefix}_receipt_v1`).all() as {
						idempotency_key: string;
						metadata: string;
					}[]
				).map((row) => [row.idempotency_key, JSON.parse(row.metadata)]),
			);
			expect(stored.get(v1Intent.idempotencyKey)).toEqual(metadata);
			expect(stored.get(v2Intent.idempotencyKey)).toEqual(metadataV2);
		});

		test("C2 closed schema: unknown, absent and malformed metadata are refused at record and decode", async () => {
			for (const bad of [
				{ ...metadata, schemaVersion: 3 },
				{ ...metadata, schemaVersion: undefined },
				{ ...metadataV2, hierarchy: { ...metadataV2.hierarchy, links: [] } },
				{ ...metadata, hierarchy: metadataV2.hierarchy },
				{ ...metadataV2, hierarchy: undefined },
			])
				await expect(tx((t) => journal.record(t, intent(), entry(bad)))).rejects.toThrow();
			for (const [index, corrupt] of [
				{ ...metadata, schemaVersion: 3 },
				{ ...metadataV2, schemaVersion: 1 },
				{ ...metadataV2, hierarchy: { ...metadataV2.hierarchy, receiptDigest: "" } },
			].entries()) {
				const stored = intent();
				await tx((t) => journal.record(t, stored, entry()));
				db.run(`UPDATE ${prefix}_receipt_v1 SET metadata = ? WHERE idempotency_key = ?`, [
					JSON.stringify(corrupt),
					stored.idempotencyKey,
				]);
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
			const scopeId = "tenant";
			const tooMany = v3Value(
				scopeId,
				[[1], [1]],
				[
					{ domain: "policy", scope: "env", revision: "1" },
					...Array.from({ length: 64 }, (_, index) => ({
						domain: "sharing",
						scope: `s${String(index).padStart(2, "0")}`,
						revision: "1",
					})),
				],
			);
			const over = v3Value(scopeId, paddedLengths(scopeId, 1));
			const outboxCount = () =>
				Number(
					(
						db.query(`SELECT count(*) AS n FROM ${prefix}_outbox_v1`).get() as {
							n: number | bigint;
						}
					).n,
				);
			for (const [id, value] of [
				["rev-65", tooMany],
				["over-cap", over],
			] as const) {
				const request = { ...intent(), idempotencyKey: id };
				const before = outboxCount();
				await expect(
					tx(async (t) => {
						await t.query(`INSERT INTO ${prefix}_resource (id, version) VALUES (?, 1)`, [id]);
						await journal.record(t, request, { ...entry(value), result: batchResult(value) });
					}),
				).rejects.toThrow("authorization decision metadata");
				expect(db.query(`SELECT id FROM ${prefix}_resource WHERE id = ?`).get(id)).toBeNull();
				expect(await journal.lookup(executor, request)).toBeUndefined();
				expect(outboxCount()).toBe(before);
			}
			const exact = captureHierarchyBatchDecisionMetadata(
				v3Value(scopeId, paddedLengths(scopeId, 0)),
			);
			expect(decisionMetadataUtf8Bytes(exact)).toBe(HIERARCHY_BATCH_METADATA_MAX_BYTES);
			const request = { ...intent(), idempotencyKey: "exact-cap" };
			const result = {
				updates: exact.targets.map((target) => ({ resource: target.resource, version: "v2" })),
			};
			await tx(async (t) => {
				await t.query(`INSERT INTO ${prefix}_resource (id, version) VALUES (?, 1)`, [
					request.idempotencyKey,
				]);
				await journal.record(t, request, { ...entry(exact), result });
			});
			expect(canonicalValueJson((await journal.lookup(executor, request))?.metadata)).toBe(
				canonicalValueJson(exact),
			);
			const framed = JSON.stringify({
				id: 1,
				op: "query",
				sql: "INSERT",
				values: [canonicalValueJson(exact), canonicalValueJson({ ...result, metadata: exact })],
			});
			expect(utf8Length(framed)).toBeLessThan(MAX_QUERY_IPC_BYTES);
			expect(withinIpcCap(framed)).toBe(true);
			if (driver === "worker") {
				await expect(
					tx(async (t) => {
						await t.query(`INSERT INTO ${prefix}_resource (id, version) VALUES (?, 1)`, ["ipc"]);
						await t.query("SELECT length(?) AS n", ["x".repeat(MAX_QUERY_IPC_BYTES)]);
					}),
				).rejects.toThrow();
				expect(db.query(`SELECT id FROM ${prefix}_resource WHERE id = ?`).get("ipc")).toBeNull();
			}
			const storedOver = { ...intent(), idempotencyKey: "stored-over" };
			const retained = v3Value(scopeId, paddedLengths(scopeId, 1));
			await tx((t) => journal.record(t, storedOver, { ...entry(exact), result }));
			db.run(`UPDATE ${prefix}_receipt_v1 SET metadata = ?, result = ? WHERE idempotency_key = ?`, [
				canonicalValueJson(retained),
				canonicalValueJson({
					updates: retained.targets.map((target) => ({
						resource: target.resource,
						version: "v2",
					})),
				}),
				storedOver.idempotencyKey,
			]);
			await expect(journal.lookup(executor, storedOver)).rejects.toMatchObject({
				name: "MutationJournalRowError",
			});
			const storedMany = { ...intent(), idempotencyKey: "stored-65" };
			await tx((t) => journal.record(t, storedMany, entry()));
			db.run(`UPDATE ${prefix}_receipt_v1 SET metadata = ?, result = ? WHERE idempotency_key = ?`, [
				canonicalValueJson(tooMany),
				canonicalValueJson(batchResult(tooMany)),
				storedMany.idempotencyKey,
			]);
			await expect(journal.lookup(executor, storedMany)).rejects.toMatchObject({
				name: "MutationJournalRowError",
				cause: { message: expect.stringContaining("authorization decision metadata") },
			});
			const sixtyFour = captureHierarchyBatchDecisionMetadata(
				v3Value(
					scopeId,
					[[1], [1]],
					[
						{ domain: "policy", scope: "env", revision: "1" },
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
				await t.query(`INSERT INTO ${prefix}_resource (id, version) VALUES (?, 1)`, [
					withinCap.idempotencyKey,
				]);
				await journal.record(t, withinCap, {
					...entry(sixtyFour),
					result: batchResult(sixtyFour),
				});
			});
			expect(canonicalValueJson((await journal.lookup(executor, withinCap))?.metadata)).toBe(
				canonicalValueJson(sixtyFour),
			);
			expect(
				db
					.query(`SELECT id, version FROM ${prefix}_resource WHERE id = ?`)
					.get(withinCap.idempotencyKey),
			).toEqual({ id: "rev-64", version: 1 });
		}, 30_000);
	},
);
