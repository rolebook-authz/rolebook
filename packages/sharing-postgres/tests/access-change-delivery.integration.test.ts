/**
 * Access-change delivery on PostgreSQL: the audit commit-order column, drain ordering under
 * concurrent transactions that commit out of timestamp order, head-of-line claims, crash and
 * resume at each step, dead-letter isolation and tenant binding. Against a real server when
 * ROLEBOOK_POSTGRES_TEST_URL is set; otherwise on embedded PGlite, where the tests that need
 * several connections or a second role are skipped. This file does not print that URL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import type { AccessChangeDeliveryStore } from "@rolebook/sharing";
import { Pool } from "pg";
import {
	AccessChangeDeliveryError,
	asSerializablePostgresTransaction,
	createAccessChangeDeliveryMigrations,
	createPostgresAccessChangeDeliveryStore,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresAccessChangeDeliveryStore,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresLegacyRoleUrl, postgresTestUrl } from "./postgres-gate.js";

/** Tests that need several connections, or a second role, run only against a server. */
const serverTest = postgresTestUrl ? test : test.skip;
/** Tests that create a role run only embedded: the server's contract role may not. */
const embeddedTest = postgresTestUrl ? test.skip : test;

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const wrap = (queryable: Pick<PGlite, "query" | "exec">): ParameterizedSqlExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			// A call without values may hold several statements (a migration step), as a simple
			// query does on a server.
			if (values.length === 0) {
				const results = await queryable.exec(sql);
				const last = results.at(-1);
				return {
					rows: (last?.rows ?? []) as TRow[],
					rowCount: last?.rows.length || (last?.affectedRows ?? 0),
				};
			}
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction: async (_options, operation) =>
			database.transaction(async (current) => {
				await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation(asSerializablePostgresTransaction(wrap(current)));
			}),
	});
	return wrap(database);
}

describe("access-change delivery on PostgreSQL", () => {
	const schema = `acd_${crypto.randomUUID().replaceAll("-", "")}`;
	const options = `-c search_path=${schema}`;
	const pool = postgresTestUrl
		? new Pool({
				max: 4,
				connectionTimeoutMillis: 2000,
				connectionString: postgresTestUrl,
				options,
			})
		: undefined;
	const embedded = pool ? undefined : new PGlite();
	const executor = pool ? createPgExecutor(pool) : pgliteExecutor(embedded as PGlite);
	/** A dedicated connection; only a server has more than one. */
	const connect = async () => {
		if (!pool) throw new Error("needs a PostgreSQL server");
		return pool.connect();
	};
	const descriptor = {
		resourceType: "document",
		table: "document",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "acddoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {}),
	};
	const folders = {
		...descriptor,
		resourceType: "folder",
		table: "folder",
		sharingTablePrefix: "acdfold",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "folder", id: String(row.id) }, [], {}),
	};
	const boards = {
		...descriptor,
		resourceType: "board",
		table: "board",
		tenantSqlType: "uuid" as const,
		sharingTablePrefix: "acdboard",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "board", id: String(row.id) }, [], {}),
	};
	const boardAudit = "acdboard_rolebook_audit";
	const audit = "acddoc_rolebook_audit";
	const folderAudit = "acdfold_rolebook_audit";
	let counter = 0;
	let store: AccessChangeDeliveryStore;
	/** The worker port of a subscription bound to `tenant`. */
	const port = (subscriptionId: string, tenantId: string) =>
		store.outbox({ subscriptionId, tenantId });

	const insertSql = `INSERT INTO ${audit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ($1, $2, $3, 'user', 'owner', $4, 'user', $5, $6, $7)`;
	function row(input: {
		readonly tenant?: string;
		readonly resource: string;
		readonly action?: string;
		readonly subject?: string;
		readonly at: string;
	}) {
		counter += 1;
		return [
			`audit-${counter}`,
			input.tenant ?? "tenant-a",
			input.resource,
			input.action ?? "member.granted",
			input.subject ?? `user-${counter}`,
			input.at,
			`key-${counter}`,
		];
	}
	async function write(input: Parameters<typeof row>[0]): Promise<string> {
		const values = row(input);
		await executor.query(insertSql, values);
		return values[0] as string;
	}
	async function expireLeases() {
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET lease_until = clock_timestamp() - interval '1 second' WHERE lease_until IS NOT NULL`,
		);
	}
	async function ready() {
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET next_attempt_at = clock_timestamp() - interval '1 second'`,
		);
	}

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		if (embedded) await embedded.exec(`SET search_path = ${schema}`);
		for (const table of ["document", "folder"])
			await executor.query(
				`CREATE TABLE ${table} (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createResourceSharingMigrations(folders))
			await executor.query(migration.sql);
		await executor.query(
			`CREATE TABLE board (tenant_id uuid NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
		);
		for (const migration of createResourceSharingMigrations(boards))
			await executor.query(migration.sql);
		for (const migration of createAccessChangeDeliveryMigrations({ tablePrefix: "acd" }))
			await executor.query(migration.sql);
		store = createPostgresAccessChangeDeliveryStore({
			executor,
			tablePrefix: "acd",
			environmentId: "env-test",
			resources: [descriptor],
		});
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool?.end();
			await embedded?.close();
		}
	});

	test("the migration is repeatable and gives new audit rows a commit-order position", async () => {
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createAccessChangeDeliveryMigrations({ tablePrefix: "acd" }))
			await executor.query(migration.sql);
		const id = await write({
			resource: "probe",
			at: "2026-01-01T00:00:00Z",
			tenant: "tenant-probe",
		});
		const stamped = (
			await executor.query(
				`SELECT delivery_xid IS NOT NULL AS has_xid FROM ${audit} WHERE event_id = $1`,
				[id],
			)
		).rows[0];
		expect(stamped).toEqual({ has_xid: true });
		// No sequence: the position needs no privilege beyond INSERT on the audit table.
		const sequences = (
			await executor.query(
				`SELECT count(*)::int AS count FROM pg_class WHERE relkind = 'S' AND relnamespace = $1::regnamespace`,
				[schema],
			)
		).rows[0];
		expect(sequences).toEqual({ count: 0 });
	});

	test("the column step holds its ACCESS EXCLUSIVE lock without building the index", () => {
		const steps = createResourceSharingMigrations(descriptor);
		const names = steps.map((step) => step.name);
		const position = names.indexOf("acddoc_rolebook_owner:audit-delivery-position");
		expect(names[position + 1]).toBe("acddoc_rolebook_owner:audit-delivery-index");
		expect(steps[position]?.sql).not.toContain("CREATE INDEX");
		expect(steps[position + 1]?.sql).not.toContain("ALTER TABLE");
		expect(steps[position + 1]?.sql).toContain("acddoc_rolebook_audit_dpos_idx");
	});

	serverTest(
		"an application role with only INSERT on the audit table still writes positioned rows",
		async () => {
			if (!postgresLegacyRoleUrl) {
				console.warn(
					"! ROLEBOOK_POSTGRES_LEGACY_ROLE_URL is not set: non-owner writer not checked",
				);
				return;
			}
			await executor.query(`GRANT USAGE ON SCHEMA ${schema} TO rolebook_legacy_writer`);
			await executor.query(`GRANT SELECT, INSERT ON ${audit} TO rolebook_legacy_writer`);
			const writer = new Pool({ max: 1, connectionString: postgresLegacyRoleUrl, options });
			try {
				const values = row({
					tenant: "tenant-writer",
					resource: "doc-1",
					at: "2026-01-01T00:00:00Z",
				});
				await writer.query(insertSql, values);
				const stamped = (
					await executor.query(
						`SELECT delivery_xid IS NOT NULL AS has_xid FROM ${audit} WHERE event_id = $1`,
						[values[0] as string],
					)
				).rows[0];
				expect(stamped).toEqual({ has_xid: true });
				// The same restricted role drains: it reads the cluster identity, the origin and the
				// audit table, and writes only the delivery tables. Without the delivery-table grants
				// it is told what is missing.
				await executor.query(
					"GRANT SELECT ON rolebook_access_delivery_origin TO rolebook_legacy_writer",
				);
				const ungranted = createPostgresAccessChangeDeliveryStore({
					executor: createPgExecutor(writer),
					tablePrefix: "acd",
					environmentId: "env-test",
					resources: [descriptor],
				});
				await expect(
					ungranted.drain({ subscriptionId: "writer", tenantId: "tenant-writer", limit: 10 }),
				).rejects.toMatchObject({ code: "missing-privilege" });
				await executor.query(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON acd_access_subscription_v1, acd_access_cursor_v1, acd_access_delivery_v1 TO rolebook_legacy_writer`,
				);
				const restricted = createPostgresAccessChangeDeliveryStore({
					executor: createPgExecutor(writer),
					tablePrefix: "acd",
					environmentId: "env-test",
					resources: [descriptor],
				});
				const drained = await restricted.drain({
					subscriptionId: "writer",
					tenantId: "tenant-writer",
					limit: 10,
				});
				expect(drained.enqueued).toBe(1);
			} finally {
				await writer.end();
				await executor.query(
					`REVOKE ALL ON acd_access_subscription_v1, acd_access_cursor_v1, acd_access_delivery_v1, rolebook_access_delivery_origin FROM rolebook_legacy_writer`,
				);
				await executor.query(`REVOKE ALL ON ${audit} FROM rolebook_legacy_writer`);
				await executor.query(`REVOKE USAGE ON SCHEMA ${schema} FROM rolebook_legacy_writer`);
			}
		},
	);

	test("pages cross a digit boundary of the transaction ID without skipping a row", async () => {
		const tenant = "tenant-digits";
		// Explicit positions 9 and 10: as text "10" sorts before "9", numerically after.
		for (const [id, xid] of [
			["digits-9", "9"],
			["digits-10", "10"],
		] as const)
			await executor.query(
				`INSERT INTO ${audit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, delivery_xid)
VALUES ($1, $2, 'doc-1', 'user', 'owner', 'member.granted', 'user', $1, now(), $1, $3::xid8)`,
				[id, tenant, xid],
			);
		for (let page = 0; page < 3; page += 1)
			await store.drain({ subscriptionId: "digits", tenantId: tenant, limit: 1 });
		const seen: string[] = [];
		const digits = port("digits", tenant);
		for (let pass = 0; pass < 3; pass += 1)
			for (const claim of await digits.claim({ limit: 10, leaseMs: 60_000 })) {
				seen.push(claim.payload.id);
				expect(await digits.acknowledge(claim.deliveryToken)).toBe(true);
			}
		expect(seen).toEqual(["digits-9", "digits-10"]);
	});

	test("rows written before the columns existed keep NULL and are never delivered", async () => {
		await executor.query(
			`INSERT INTO ${audit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key, delivery_xid)
VALUES ('legacy', 'tenant-legacy', 'r', 'user', 'u', 'member.granted', now(), 'legacy', NULL)`,
		);
		const drained = await store.drain({
			subscriptionId: "legacy",
			tenantId: "tenant-legacy",
			limit: 100,
		});
		expect(drained.enqueued).toBe(0);
	});

	serverTest("a writer that commits after a later-stamped one is not skipped", async () => {
		const tenant = "tenant-concurrent";
		// Transaction A stamps the earlier time but commits last.
		const early = await connect();
		const late = await connect();
		try {
			await early.query(`SET search_path = ${schema}`);
			await late.query(`SET search_path = ${schema}`);
			await early.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			const earlyValues = row({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
			await early.query(insertSql, earlyValues);
			await late.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			const lateValues = row({ tenant, resource: "doc-2", at: "2026-01-01T00:00:05Z" });
			await late.query(insertSql, lateValues);
			await late.query("COMMIT");

			// The later-stamped row is committed, but an older transaction is still open, so the
			// drain holds back everything from the oldest running transaction on.
			const first = await store.drain({
				subscriptionId: "concurrent",
				tenantId: tenant,
				limit: 100,
			});
			expect(first.enqueued).toBe(0);

			await early.query("COMMIT");
			const second = await store.drain({
				subscriptionId: "concurrent",
				tenantId: tenant,
				limit: 100,
			});
			expect(second.enqueued).toBe(2);
			const claims = await port("concurrent", tenant).claim({ limit: 10, leaseMs: 60_000 });
			// Two resources: no order between them is promised, only that both arrive.
			expect(claims.map((claim) => claim.payload.id).sort()).toEqual(
				[earlyValues[0] as string, lateValues[0] as string].sort(),
			);
		} finally {
			early.release();
			late.release();
		}
	});

	serverTest(
		"a timestamp cursor would skip the late commit; the delivery cursor does not",
		async () => {
			const tenant = "tenant-skew";
			const slow = await connect();
			try {
				await slow.query(`SET search_path = ${schema}`);
				await slow.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const slowValues = row({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
				await slow.query(insertSql, slowValues);
				const fast = await write({ tenant, resource: "doc-1", at: "2026-01-01T00:01:00Z" });
				// A reader ordering by occurred_at sees only the fast row now and would advance past
				// 00:01:00, never to return to the slow row stamped 00:00:00.
				const visible = (
					await executor.query(
						`SELECT event_id FROM ${audit} WHERE tenant_id = $1 ORDER BY occurred_at, event_id`,
						[tenant],
					)
				).rows.map((value) => value.event_id);
				expect(visible).toEqual([fast]);
				await store.drain({ subscriptionId: "skew", tenantId: tenant, limit: 100 });
				await slow.query("COMMIT");
				await store.drain({ subscriptionId: "skew", tenantId: tenant, limit: 100 });
				const skew = port("skew", tenant);
				const seen: string[] = [];
				for (let pass = 0; pass < 3; pass += 1) {
					for (const claim of await skew.claim({ limit: 10, leaseMs: 60_000 })) {
						seen.push(claim.payload.id);
						expect(await skew.acknowledge(claim.deliveryToken)).toBe(true);
					}
				}
				// Both rows arrive: the late commit is not skipped. These direct inserts do not update a
				// sharing revision, so this order is transaction-ID order (the slow transaction started
				// first). Sharing mutations update the resource's revision under SERIALIZABLE, which
				// makes transaction-ID order the commit order for changes to one resource.
				expect(seen).toEqual([slowValues[0] as string, fast]);
			} finally {
				slow.release();
			}
		},
	);

	test("crash after claim, after send and before acknowledge loses and reorders nothing", async () => {
		const tenant = "tenant-crash";
		const ids: string[] = [];
		for (let index = 0; index < 3; index += 1)
			ids.push(await write({ tenant, resource: "doc-1", at: `2026-01-01T00:00:0${index}Z` }));
		ids.push(await write({ tenant, resource: "doc-2", at: "2026-01-01T00:00:00Z" }));
		await store.drain({ subscriptionId: "crash", tenantId: tenant, limit: 100 });
		const crash = port("crash", tenant);
		const delivered: string[] = [];
		const deliveryIds = new Map<string, string>();

		// Crash after claim: the worker dies holding the leases; nothing else may be claimed.
		const held = await crash.claim({ limit: 10, leaseMs: 60_000 });
		expect(held.map((claim) => claim.payload.id).sort()).toEqual(
			[ids[0] as string, ids[3] as string].sort(),
		);
		expect(await crash.claim({ limit: 10, leaseMs: 60_000 })).toEqual([]);
		for (const claim of held) deliveryIds.set(claim.payload.id, claim.eventId);
		await expireLeases();

		// Crash after send, before acknowledge: delivered externally, but the ack is lost.
		const resent = await crash.claim({ limit: 10, leaseMs: 60_000 });
		for (const claim of resent) {
			expect(claim.attempt).toBe(2);
			expect(claim.eventId).toBe(deliveryIds.get(claim.payload.id) as string);
			delivered.push(claim.payload.id);
		}
		await expireLeases();

		// Resume: everything is claimed again, in order, and acknowledged.
		for (let pass = 0; pass < 6; pass += 1) {
			for (const claim of await crash.claim({ limit: 10, leaseMs: 60_000 })) {
				delivered.push(claim.payload.id);
				expect(await crash.acknowledge(claim.deliveryToken)).toBe(true);
			}
		}
		const doc1 = delivered.filter((id) => ids.slice(0, 3).includes(id));
		// At least once: the first entry is sent twice, then the rest follow in order.
		expect(doc1).toEqual([ids[0], ids[0], ids[1], ids[2]] as string[]);
		expect(new Set(delivered)).toEqual(new Set(ids));
		// A stale token from before the crash no longer settles anything.
		expect(await crash.acknowledge(held[0]?.deliveryToken as never)).toBe(false);
	});

	test("a dead-lettered head holds back only its own resource, and requeue releases it", async () => {
		const tenant = "tenant-dead";
		const poisoned = await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		const behind = await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:01Z" });
		const other = await write({ tenant, resource: "doc-2", at: "2026-01-01T00:00:02Z" });
		await store.drain({ subscriptionId: "dead", tenantId: tenant, limit: 100 });
		const deadPort = port("dead", tenant);
		const first = await deadPort.claim({ limit: 10, leaseMs: 60_000 });
		const poisonClaim = first.find((claim) => claim.payload.id === poisoned);
		const otherClaim = first.find((claim) => claim.payload.id === other);
		if (!poisonClaim || !otherClaim) throw new Error("expected both heads");
		expect(
			await deadPort.quarantine(poisonClaim.deliveryToken, {
				reason: "dead-lettered after 1 attempt: http-500",
			}),
		).toBeDefined();
		expect(await deadPort.acknowledge(otherClaim.deliveryToken)).toBe(true);
		expect(await deadPort.claim({ limit: 10, leaseMs: 60_000 })).toEqual([]);
		const dead = await store.inspectDeadLetters({
			subscriptionId: "dead",
			tenantId: tenant,
			limit: 10,
		});
		expect(dead.map((entry) => entry.reason)).toEqual(["dead-lettered after 1 attempt: http-500"]);
		expect(await store.requeue(dead[0]?.token as never)).toBe(true);
		expect(await store.requeue(dead[0]?.token as never)).toBe(false);
		const again = await deadPort.claim({ limit: 10, leaseMs: 60_000 });
		expect(again.map((claim) => [claim.payload.id, claim.attempt])).toEqual([[poisoned, 1]]);
		expect(await deadPort.acknowledge(again[0]?.deliveryToken as never)).toBe(true);
		const next = await deadPort.claim({ limit: 10, leaseMs: 60_000 });
		expect(next.map((claim) => claim.payload.id)).toEqual([behind]);
	});

	test("a subscription drains exactly its tenant and refuses to change tenant", async () => {
		await write({ tenant: "tenant-x", resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await write({ tenant: "tenant-y", resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await write({
			tenant: "tenant-x",
			resource: "doc-1",
			at: "2026-01-01T00:00:00Z",
			action: "resource.initialized",
		});
		await store.drain({ subscriptionId: "only-x", tenantId: "tenant-x", limit: 100 });
		const claims = await port("only-x", "tenant-x").claim({ limit: 10, leaseMs: 60_000 });
		expect(claims.map((claim) => [claim.payload.tenantId, claim.kind])).toEqual([
			["tenant-x", "member.granted"],
		]);
		await expect(
			store.drain({ subscriptionId: "only-x", tenantId: "tenant-y", limit: 100 }),
		).rejects.toThrow("bound to another tenant");
		expect(await port("only-x", "tenant-y").claim({ limit: 10, leaseMs: 60_000 })).toEqual([]);
		const foreign = createPostgresAccessChangeDeliveryStore({
			executor,
			tablePrefix: "acd",
			environmentId: "env-other",
			resources: [descriptor],
		});
		const foreignPort = foreign.outbox({ subscriptionId: "only-x", tenantId: "tenant-x" });
		expect(await foreignPort.claim({ limit: 10, leaseMs: 60_000 })).toEqual([]);
		expect(await foreignPort.acknowledge(claims[0]?.deliveryToken as never)).toBe(false);
	});

	test("retry, dead-letter and requeue are fenced by the exact generation", async () => {
		const tenant = "tenant-fence";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "fence", tenantId: tenant, limit: 100 });
		const fence = port("fence", tenant);
		const [first] = await fence.claim({ limit: 5, leaseMs: 60_000 });
		if (!first) throw new Error("expected a claim");
		expect(await fence.retry(first.deliveryToken, { delayMs: 300_000 })).toBe(true);
		expect(await fence.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await fence.quarantine(first.deliveryToken, { reason: "stale" })).toBeUndefined();
		expect(await fence.claim({ limit: 5, leaseMs: 60_000 })).toEqual([]);
		await ready();
		const [second] = await fence.claim({ limit: 5, leaseMs: 60_000 });
		if (!second) throw new Error("expected a second claim");
		expect(second.attempt).toBe(2);
		expect(second.eventId).toBe(first.eventId);
		const foreign = { ...second.deliveryToken, environmentId: "env-other" };
		expect(await fence.retry(foreign, { delayMs: 0 })).toBe(false);
		expect(await fence.quarantine(foreign, { reason: "x" })).toBeUndefined();
		expect(await fence.quarantine(second.deliveryToken, { reason: "dead" })).toMatchObject({
			eventId: `fence/${first.eventId}`,
		});
		const [dead] = await store.inspectDeadLetters({
			subscriptionId: "fence",
			tenantId: tenant,
			limit: 5,
		});
		if (!dead) throw new Error("expected a dead letter");
		expect(dead).toMatchObject({
			kind: "member.granted",
			resourceType: "document",
			resourceId: "doc-1",
			attempts: 2,
		});
		expect(dead.deadAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		expect(await store.requeue({ ...dead.token, environmentId: "env-other" })).toBe(false);
		expect(await store.requeue(dead.token)).toBe(true);
	});

	test("refuses invalid input before any storage access", async () => {
		const token = { environmentId: "env-test", eventId: "inputs/evt_x", generation: "1" };
		const inputs = port("inputs", "t");
		expect(() =>
			createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acd",
				environmentId: "",
				resources: [descriptor],
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acd",
				environmentId: "e",
				resources: [],
			}),
		).toThrow(TypeError);
		expect(() =>
			createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acd",
				environmentId: "e",
				resources: [descriptor, descriptor],
			}),
		).toThrow(TypeError);
		expect(() => createAccessChangeDeliveryMigrations({ tablePrefix: "bad prefix" })).toThrow();
		expect(() => store.outbox({ subscriptionId: "bad id", tenantId: "t" })).toThrow(TypeError);
		expect(() => store.outbox({ subscriptionId: "inputs", tenantId: "" })).toThrow(TypeError);
		await expect(inputs.acknowledge({ ...token, generation: "0" })).rejects.toThrow(TypeError);
		expect(await inputs.acknowledge({ ...token, eventId: "evt_x" })).toBe(false);
		const prune = (overrides: object) =>
			store.pruneDelivered({
				subscriptionId: "inputs",
				tenantId: "t",
				retainMs: 0,
				limit: 1,
				...overrides,
			});
		await expect(prune({ subscriptionId: "bad id" })).rejects.toThrow(TypeError);
		await expect(prune({ tenantId: "" })).rejects.toThrow(TypeError);
		await expect(prune({ limit: 0 })).rejects.toThrow(RangeError);
		await expect(prune({ retainMs: 31_536_000_001 })).rejects.toThrow(RangeError);
		expect(store.resourceTypes).toEqual(["document"]);
		await expect(
			store.drain({ subscriptionId: "bad id", tenantId: "t", limit: 1 }),
		).rejects.toThrow(TypeError);
		await expect(store.drain({ subscriptionId: "inputs", tenantId: "", limit: 1 })).rejects.toThrow(
			TypeError,
		);
		await expect(
			store.drain({ subscriptionId: "inputs", tenantId: "t", limit: 1001 }),
		).rejects.toThrow(RangeError);
		await expect(inputs.claim({ limit: 0, leaseMs: 1 })).rejects.toThrow(RangeError);
		await expect(inputs.claim({ limit: 1, leaseMs: 0 })).rejects.toThrow(RangeError);
		await expect(inputs.retry(token, { delayMs: 300_001 })).rejects.toThrow(RangeError);
		await expect(inputs.quarantine(token, { reason: "" })).rejects.toThrow(TypeError);
		await expect(inputs.acknowledge({ ...token, generation: "x" })).rejects.toThrow(TypeError);
		await expect(
			store.inspectDeadLetters({ subscriptionId: "bad id", tenantId: "t", limit: 1 }),
		).rejects.toThrow(TypeError);
		await expect(
			store.inspectDeadLetters({ subscriptionId: "inputs", tenantId: "t", limit: 0 }),
		).rejects.toThrow(RangeError);
		await expect(
			store.requeue({ ...token, tenantId: "t", subscriptionId: "bad id" }),
		).rejects.toThrow(TypeError);
		await expect(
			store.discardDeadLetter({ ...token, subscriptionId: "inputs", tenantId: "" }),
		).rejects.toThrow(TypeError);
		await expect(
			(store as PostgresAccessChangeDeliveryStore).rebaseline({ force: "yes" as never }),
		).rejects.toThrow(TypeError);
	});

	test("fails closed on rows that do not decode", async () => {
		const tenant = "tenant-corrupt";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "corrupt", tenantId: tenant, limit: 100 });
		const scope = `subscription_id = 'corrupt'`;
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET dead_at = clock_timestamp(), dead_reason = '' WHERE ${scope}`,
		);
		await expect(
			store.inspectDeadLetters({ subscriptionId: "corrupt", tenantId: tenant, limit: 5 }),
		).rejects.toBeInstanceOf(AccessChangeDeliveryError);
		await executor.query(`UPDATE ${audit} SET actor_id = '' WHERE tenant_id = $1`, [tenant]);
		await expect(
			store.drain({ subscriptionId: "corrupt-2", tenantId: tenant, limit: 100 }),
		).rejects.toMatchObject({ code: "invalid-row" });
	});

	test("a claimed entry that does not decode is dead-lettered alone; the rest are handed out", async () => {
		const tenant = "tenant-bad-entry";
		for (const resource of ["doc-1", "doc-2", "doc-3", "doc-4"])
			await write({ tenant, resource, at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "bad-entry", tenantId: tenant, limit: 10 });
		const scope = `subscription_id = 'bad-entry'`;
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET payload = '{"id":"x"}'::jsonb WHERE ${scope} AND resource_id = 'doc-1'`,
		);
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET payload = jsonb_set(payload, '{tenantId}', '"tenant-other"') WHERE ${scope} AND resource_id = 'doc-2'`,
		);
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET kind = 'member.revoked' WHERE ${scope} AND resource_id = 'doc-3'`,
		);
		const badEntry = port("bad-entry", tenant);
		const claims = await badEntry.claim({ limit: 10, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["doc-4"]);
		const dead = await store.inspectDeadLetters({
			subscriptionId: "bad-entry",
			tenantId: tenant,
			limit: 10,
		});
		expect(dead.map((entry) => [entry.resourceId, entry.reason]).sort()).toEqual([
			["doc-1", "dead-lettered: the stored entry does not decode"],
			["doc-2", "dead-lettered: the stored entry does not decode"],
			["doc-3", "dead-lettered: the stored entry does not decode"],
		]);
		await expireLeases();
		const again = await badEntry.claim({ limit: 10, leaseMs: 60_000 });
		expect(again.map((claim) => claim.payload.resourceId)).toEqual(["doc-4"]);
	});

	test("a discarded dead letter is gone and no longer holds back its resource", async () => {
		const tenant = "tenant-discard";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		const behind = await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:01Z" });
		await store.drain({ subscriptionId: "discard", tenantId: tenant, limit: 10 });
		const discard = port("discard", tenant);
		const [head] = await discard.claim({ limit: 5, leaseMs: 60_000 });
		await discard.quarantine(head?.deliveryToken as never, { reason: "bad" });
		const [dead] = await store.inspectDeadLetters({
			subscriptionId: "discard",
			tenantId: tenant,
			limit: 5,
		});
		if (!dead) throw new Error("expected a dead letter");
		expect(await store.discardDeadLetter({ ...dead.token, generation: "1" })).toBe(false);
		expect(await store.discardDeadLetter(dead.token)).toBe(true);
		expect(await store.discardDeadLetter(dead.token)).toBe(false);
		const [next] = await discard.claim({ limit: 5, leaseMs: 60_000 });
		expect(next?.payload.id).toBe(behind);
	});

	test("pages never split rows that share a transaction ID and an event ID", async () => {
		const tenant = "tenant-ties";
		// One transaction, one event ID, three resources: the first row is not an access change.
		for (const [resource, action] of [
			["doc-a", "resource.deleted"],
			["doc-b", "member.granted"],
			["doc-c", "member.granted"],
		] as const)
			await executor.query(
				`INSERT INTO ${audit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, delivery_xid)
VALUES ('tie', $1, $2, 'user', 'owner', $3, 'user', 'u', now(), $2, '20'::xid8)`,
				[tenant, resource, action],
			);
		for (let page = 0; page < 4; page += 1)
			await store.drain({ subscriptionId: "ties", tenantId: tenant, limit: 1 });
		const ties = port("ties", tenant);
		const seen = (await ties.claim({ limit: 10, leaseMs: 60_000 })).map(
			(claim) => claim.payload.resourceId,
		);
		// Different resources: no order between them is promised, only that neither is lost.
		expect(seen.sort()).toEqual(["doc-b", "doc-c"]);
	});

	test("a UUID tenant is drained only under the spelling it is stored with", async () => {
		const stored = "0f8fad5b-d9cb-469f-a165-70867728950e";
		await executor.query(
			`INSERT INTO ${boardAudit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('board-1', $1::uuid, 'b1', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'board-1')`,
			[stored],
		);
		const boardStore = createPostgresAccessChangeDeliveryStore({
			executor,
			tablePrefix: "acd",
			environmentId: "env-test",
			resources: [boards],
		});
		await expect(
			boardStore.drain({
				subscriptionId: "board-upper",
				tenantId: stored.toUpperCase(),
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "tenant-spelling" });
		expect(
			(await boardStore.drain({ subscriptionId: "board-lower", tenantId: stored, limit: 10 }))
				.enqueued,
		).toBe(1);
	});

	test("draining leaves the audit rows untouched", async () => {
		const before = (await executor.query(`SELECT * FROM ${audit} ORDER BY event_id`)).rows;
		await write({ tenant: "tenant-untouched", resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		const withNew = (await executor.query(`SELECT * FROM ${audit} ORDER BY event_id`)).rows;
		await store.drain({ subscriptionId: "untouched", tenantId: "tenant-untouched", limit: 100 });
		await ready();
		const untouched = port("untouched", "tenant-untouched");
		for (const claim of await untouched.claim({ limit: 10, leaseMs: 60_000 }))
			await untouched.acknowledge(claim.deliveryToken);
		const after = (await executor.query(`SELECT * FROM ${audit} ORDER BY event_id`)).rows;
		expect(after).toEqual(withNew);
		expect(after.length).toBe(before.length + 1);
	});
	test("a subscription is bound to one tenant across resource types and stores", async () => {
		await write({ tenant: "tenant-crm-a", resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		expect(
			(await store.drain({ subscriptionId: "crm", tenantId: "tenant-crm-a", limit: 10 })).enqueued,
		).toBe(1);
		// Reconfigured for another tenant with a store over a type it never drained: no drain, and
		// tenant A's queued change is not claimed for tenant B.
		await executor.query(
			`INSERT INTO ${folderAudit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('folder-b', 'tenant-crm-b', 'f1', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'folder-b')`,
		);
		const folderStore = createPostgresAccessChangeDeliveryStore({
			executor,
			tablePrefix: "acd",
			environmentId: "env-test",
			resources: [folders],
		});
		await expect(
			folderStore.drain({ subscriptionId: "crm", tenantId: "tenant-crm-b", limit: 10 }),
		).rejects.toThrow("bound to another tenant");
		expect(
			await folderStore
				.outbox({ subscriptionId: "crm", tenantId: "tenant-crm-b" })
				.claim({ limit: 10, leaseMs: 60_000 }),
		).toEqual([]);
		const cursors = (
			await executor.query(
				`SELECT count(*)::int AS count FROM acd_access_cursor_v1 WHERE subscription_id = 'crm' AND resource_type = 'folder'`,
			)
		).rows[0];
		expect(cursors).toEqual({ count: 0 });
		const [claim] = await port("crm", "tenant-crm-a").claim({ limit: 10, leaseMs: 60_000 });
		expect(claim?.payload.tenantId).toBe("tenant-crm-a");
	});

	test("settlement after the lease expired is refused, even before another worker reclaims", async () => {
		const tenant = "tenant-expiry";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "expiry", tenantId: tenant, limit: 10 });
		const expiry = port("expiry", tenant);
		const [claim] = await expiry.claim({ limit: 5, leaseMs: 60_000 });
		if (!claim) throw new Error("expected a claim");
		await expireLeases();
		expect(await expiry.acknowledge(claim.deliveryToken)).toBe(false);
		expect(await expiry.retry(claim.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await expiry.quarantine(claim.deliveryToken, { reason: "late" })).toBeUndefined();
		const [reclaimed] = await expiry.claim({ limit: 5, leaseMs: 60_000 });
		expect(reclaimed?.attempt).toBe(2);
		expect(await expiry.acknowledge(reclaimed?.deliveryToken as never)).toBe(true);
	});

	test("a token of one subscription never settles the same event queued for another", async () => {
		const tenant = "tenant-twin";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "twin-1", tenantId: tenant, limit: 10 });
		await store.drain({ subscriptionId: "twin-2", tenantId: tenant, limit: 10 });
		const [one] = await port("twin-1", tenant).claim({ limit: 5, leaseMs: 60_000 });
		const [two] = await port("twin-2", tenant).claim({ limit: 5, leaseMs: 60_000 });
		if (!one || !two) throw new Error("expected both claims");
		expect(one.eventId).toBe(two.eventId);
		expect(one.deliveryToken.generation).toBe(two.deliveryToken.generation);
		expect(await port("twin-2", tenant).acknowledge(one.deliveryToken)).toBe(false);
		expect(await port("twin-2", tenant).acknowledge(two.deliveryToken)).toBe(true);
		expect(await port("twin-1", tenant).acknowledge(one.deliveryToken)).toBe(true);
	});

	test("positions from another cluster stop the drain instead of skipping new rows", async () => {
		const tenant = "tenant-restored";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "restored", tenantId: tenant, limit: 10 });
		// A cursor restored from a cluster whose transaction counter was far ahead.
		await executor.query(
			`UPDATE acd_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'restored'`,
		);
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:01Z" });
		await expect(
			store.drain({ subscriptionId: "restored", tenantId: tenant, limit: 10 }),
		).rejects.toMatchObject({ code: "foreign-cluster" });
		// Audit rows restored with such positions stop a fresh subscription too.
		await executor.query(
			`INSERT INTO ${audit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, delivery_xid)
VALUES ('restored-row', $1, 'doc-1', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'restored-row', '900000000000'::xid8)`,
			[tenant],
		);
		await expect(
			store.drain({ subscriptionId: "restored-fresh", tenantId: tenant, limit: 10 }),
		).rejects.toBeInstanceOf(AccessChangeDeliveryError);
	});

	serverTest(
		"two drains of one subscription at once both succeed and queue each change once",
		async () => {
			const tenant = "tenant-parallel";
			for (let index = 0; index < 6; index += 1)
				await write({ tenant, resource: `doc-${index % 2}`, at: `2026-01-01T00:00:0${index}Z` });
			const results = await Promise.all([
				store.drain({ subscriptionId: "parallel", tenantId: tenant, limit: 100 }),
				store.drain({ subscriptionId: "parallel", tenantId: tenant, limit: 100 }),
			]);
			expect(results.reduce((sum, result) => sum + result.enqueued, 0)).toBe(6);
			const queued = (
				await executor.query(
					`SELECT count(*)::int AS count FROM acd_access_delivery_v1 WHERE subscription_id = 'parallel'`,
				)
			).rows[0];
			expect(queued).toEqual({ count: 6 });
		},
	);

	test("the cursor moves past rows that are not access changes, so a pass does bounded work", async () => {
		const tenant = "tenant-quiet";
		for (let index = 0; index < 3; index += 1)
			await write({
				tenant,
				resource: "doc-1",
				at: "2026-01-01T00:00:00Z",
				action: "resource.deleted",
			});
		const drain = () => store.drain({ subscriptionId: "quiet", tenantId: tenant, limit: 2 });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: false });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: true });
		expect(await drain()).toEqual({ enqueued: 0, caughtUp: true });
		const cursor = (
			await executor.query(
				`SELECT position_xid::text <> '0' AS moved FROM acd_access_cursor_v1 WHERE subscription_id = 'quiet'`,
			)
		).rows[0];
		expect(cursor).toEqual({ moved: true });
	});

	test("prunes delivered entries only, oldest first, within the limit", async () => {
		const tenant = "tenant-prune";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await write({ tenant, resource: "doc-2", at: "2026-01-01T00:00:01Z" });
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:02Z" });
		await store.drain({ subscriptionId: "prune", tenantId: tenant, limit: 10 });
		const prunePort = port("prune", tenant);
		const prune = (retainMs: number, limit = 10) =>
			store.pruneDelivered({ subscriptionId: "prune", tenantId: tenant, retainMs, limit });
		const claims = await prunePort.claim({ limit: 5, leaseMs: 60_000 });
		expect(claims.length).toBe(2);
		for (const claim of claims) expect(await prunePort.acknowledge(claim.deliveryToken)).toBe(true);
		expect(await prune(60_000)).toBe(0);
		expect(await prune(0, 1)).toBe(1);
		expect(await prune(0)).toBe(1);
		expect(await prune(0)).toBe(0);
		expect(
			(await store.drain({ subscriptionId: "prune", tenantId: tenant, limit: 10 })).enqueued,
		).toBe(0);
		const [next] = await prunePort.claim({ limit: 5, leaseMs: 60_000 });
		expect(next?.payload.resourceId).toBe("doc-1");
	});

	test("a wrong tenant spelling is refused before binding, so it can be corrected", async () => {
		const stored = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
		await executor.query(
			`INSERT INTO ${boardAudit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('board-fix', $1::uuid, 'b2', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'board-fix')`,
			[stored],
		);
		const boardStore = createPostgresAccessChangeDeliveryStore({
			executor,
			tablePrefix: "acd",
			environmentId: "env-test",
			resources: [boards],
		});
		await expect(
			boardStore.drain({ subscriptionId: "board-fix", tenantId: stored.toUpperCase(), limit: 10 }),
		).rejects.toMatchObject({ code: "tenant-spelling" });
		expect(
			(await boardStore.drain({ subscriptionId: "board-fix", tenantId: stored, limit: 10 }))
				.enqueued,
		).toBe(1);
	});

	test("an empty or mismatched entry in a claimed batch is set aside; the rest go out", async () => {
		const tenant = "tenant-mixed";
		for (const resource of ["doc-1", "doc-2", "doc-3"])
			await write({ tenant, resource, at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "mixed", tenantId: tenant, limit: 10 });
		const scope = `subscription_id = 'mixed'`;
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET event_id = '' WHERE ${scope} AND resource_id = 'doc-1'`,
		);
		// A payload copied from another resource of the same tenant.
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET payload = jsonb_set(payload, '{resourceId}', '"doc-9"') WHERE ${scope} AND resource_id = 'doc-2'`,
		);
		const mixed = port("mixed", tenant);
		const claims = await mixed.claim({ limit: 10, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["doc-3"]);
		expect((mixed.takeDeadLettered?.() ?? []).length).toBe(2);
		expect(mixed.takeDeadLettered?.()).toEqual([]);
		const dead = await store.inspectDeadLetters({
			subscriptionId: "mixed",
			tenantId: tenant,
			limit: 5,
		});
		expect(dead.map((entry) => entry.resourceId).sort()).toEqual(["doc-1", "doc-2"]);
		// The empty-keyed entry can still be discarded by its exact token.
		const empty = dead.find((entry) => entry.eventId === "");
		expect(await store.discardDeadLetter(empty?.token as never)).toBe(true);
	});

	test("discard refuses a live entry, a leased dead letter and another tenant's token", async () => {
		const tenant = "tenant-refuse";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await write({ tenant, resource: "doc-2", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "refuse", tenantId: tenant, limit: 10 });
		const refuse = port("refuse", tenant);
		const claims = await refuse.claim({ limit: 10, leaseMs: 60_000 });
		const live = claims[1];
		await refuse.quarantine(claims[0]?.deliveryToken as never, { reason: "bad" });
		const [dead] = await store.inspectDeadLetters({
			subscriptionId: "refuse",
			tenantId: tenant,
			limit: 5,
		});
		if (!dead || !live) throw new Error("expected a dead letter and a live claim");
		expect(
			await store.discardDeadLetter({
				...dead.token,
				eventId: live.eventId,
				generation: live.deliveryToken.generation,
			}),
		).toBe(false);
		expect(await store.discardDeadLetter({ ...dead.token, tenantId: "tenant-other" })).toBe(false);
		expect(await store.requeue({ ...dead.token, tenantId: "tenant-other" })).toBe(false);
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET lease_until = clock_timestamp() + interval '1 hour' WHERE subscription_id = 'refuse' AND dead_at IS NOT NULL`,
		);
		expect(await store.discardDeadLetter(dead.token)).toBe(false);
		await executor.query(
			"UPDATE acd_access_delivery_v1 SET lease_until = NULL WHERE subscription_id = 'refuse' AND dead_at IS NOT NULL",
		);
		expect(await store.discardDeadLetter(dead.token)).toBe(true);
	});

	test("a bad entry at the last generation is left to its lease, not overflowed", async () => {
		const tenant = "tenant-maxgen";
		await write({ tenant, resource: "doc-1", at: "2026-01-01T00:00:00Z" });
		await write({ tenant, resource: "doc-2", at: "2026-01-01T00:00:00Z" });
		await store.drain({ subscriptionId: "maxgen", tenantId: tenant, limit: 10 });
		await executor.query(
			`UPDATE acd_access_delivery_v1 SET payload = '{"id":"x"}'::jsonb, claim_generation = 9223372036854775806
WHERE subscription_id = 'maxgen' AND resource_id = 'doc-1'`,
		);
		const claims = await port("maxgen", tenant).claim({ limit: 10, leaseMs: 60_000 });
		expect(claims.map((claim) => claim.payload.resourceId)).toEqual(["doc-2"]);
		const row = (
			await executor.query(
				"SELECT dead_at IS NULL AS live, claim_generation::text AS generation FROM acd_access_delivery_v1 WHERE subscription_id = 'maxgen' AND resource_id = 'doc-1'",
			)
		).rows[0];
		expect(row).toEqual({ live: true, generation: "9223372036854775807" });
	});

	serverTest("a halt waiting on a rebaseline's lock sees its epoch and does not halt", async () => {
		const tenant = "tenant-halt-wait";
		await store.drain({ subscriptionId: "halt-wait", tenantId: tenant, limit: 10 });
		await executor.query(
			"UPDATE acd_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'halt-wait'",
		);
		const operator = await connect();
		try {
			await operator.query(`SET search_path = ${schema}`);
			// What a rebaseline does to this row and the origin, held open while the drain halts.
			await operator.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			await operator.query(
				"SELECT 1 FROM acd_access_subscription_v1 WHERE subscription_id = 'halt-wait' FOR UPDATE",
			);
			await operator.query(
				"UPDATE acd_access_subscription_v1 SET halted = false WHERE subscription_id = 'halt-wait'",
			);
			await operator.query(
				"UPDATE rolebook_access_delivery_origin SET epoch = epoch + 1 WHERE audit_table = 'acddoc_rolebook_audit'",
			);
			const drained = store
				.drain({ subscriptionId: "halt-wait", tenantId: tenant, limit: 10 })
				.catch((error: unknown) => error);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await operator.query("COMMIT");
			expect(await drained).toMatchObject({ code: "foreign-cluster" });
		} finally {
			operator.release();
		}
		const halted = (
			await executor.query(
				"SELECT halted FROM acd_access_subscription_v1 WHERE subscription_id = 'halt-wait'",
			)
		).rows[0];
		expect(halted).toEqual({ halted: false });
	});

	describe("cluster identity", () => {
		const notes = {
			...descriptor,
			resourceType: "note",
			table: "note",
			sharingTablePrefix: "acdnote",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: "note", id: String(row.id) }, [], {}),
		};
		const noteAudit = "acdnote_rolebook_audit";
		let notesStore: PostgresAccessChangeDeliveryStore;
		let noteCounter = 0;
		const notePort = (subscriptionId: string, tenantId: string) =>
			notesStore.outbox({ subscriptionId, tenantId });
		async function note(tenant: string, resource: string, action = "member.granted") {
			noteCounter += 1;
			const id = `note-${noteCounter}`;
			await executor.query(
				`INSERT INTO ${noteAudit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ($1, $2, $3, 'user', 'owner', $4, 'user', 'u', now(), $1)`,
				[id, tenant, resource, action],
			);
			return id;
		}
		/** As after a logical restore: the origin row names the cluster the dump came from. */
		async function restored() {
			await executor.query(
				"UPDATE rolebook_access_delivery_origin SET cluster_id = 'the-cluster-that-was-dumped'",
			);
		}
		async function deliverAll(subscriptionId: string, tenantId: string) {
			const seen: string[] = [];
			for (let pass = 0; pass < 6; pass += 1)
				for (const claim of await notePort(subscriptionId, tenantId).claim({
					limit: 10,
					leaseMs: 60_000,
				})) {
					seen.push(claim.payload.id);
					await notePort(subscriptionId, tenantId).acknowledge(claim.deliveryToken);
				}
			return seen;
		}

		beforeAll(async () => {
			await executor.query(
				`CREATE TABLE note (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
			for (const migration of createResourceSharingMigrations(notes))
				await executor.query(migration.sql);
			for (const migration of createAccessChangeDeliveryMigrations({ tablePrefix: "acdr" }))
				await executor.query(migration.sql);
			notesStore = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
		});
		afterEach(async () => {
			await executor.query(
				"UPDATE rolebook_access_delivery_origin SET cluster_id = (SELECT system_identifier::text FROM pg_control_system())",
			);
		});

		test("the sharing migration records the cluster the positions are written on", async () => {
			const rows = (
				await executor.query(
					"SELECT cluster_id = (SELECT system_identifier::text FROM pg_control_system()) AS here FROM rolebook_access_delivery_origin",
				)
			).rows;
			// One row per audit table that carries positions.
			expect(rows.length).toBeGreaterThan(1);
			expect(rows.every((row) => row.here === true)).toBe(true);
		});

		test("a first binding after a restore is refused, not bound to the new cluster", async () => {
			await note("tenant-first", "n1");
			await restored();
			await expect(
				notesStore.drain({ subscriptionId: "first", tenantId: "tenant-first", limit: 10 }),
			).rejects.toMatchObject({ code: "foreign-cluster" });
			const bound = (
				await executor.query(
					"SELECT count(*)::int AS count FROM acdr_access_subscription_v1 WHERE subscription_id = 'first'",
				)
			).rows[0];
			expect(bound).toEqual({ count: 0 });
		});

		test("a position ahead of the counter halts the subscription until an operator acts", async () => {
			await note("tenant-halt", "n1");
			await notesStore.drain({ subscriptionId: "halt", tenantId: "tenant-halt", limit: 10 });
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'halt'",
			);
			const drain = () =>
				notesStore.drain({ subscriptionId: "halt", tenantId: "tenant-halt", limit: 10 });
			await expect(drain()).rejects.toMatchObject({ code: "foreign-cluster" });
			// Adopting needs a continuous counter, which this position contradicts.
			await expect(notesStore.adoptCluster()).rejects.toMatchObject({ code: "foreign-cluster" });
			// Even once nothing is ahead any more, the halt stays until an operator clears it.
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '0'::xid8 WHERE subscription_id = 'halt'",
			);
			await expect(drain()).rejects.toMatchObject({ code: "foreign-cluster" });
			// A halt is a logical restore's signature: adopting is refused, and rebaseline clears it.
			await expect(notesStore.adoptCluster()).rejects.toThrow("use rebaseline");
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true, subscriptions: 0 });
			await drain();
		});

		test("adopting a new identity with a continuous counter keeps every cursor", async () => {
			await note("tenant-adopt", "n1");
			await note("tenant-adopt", "n2");
			const drain = () =>
				notesStore.drain({ subscriptionId: "adopt", tenantId: "tenant-adopt", limit: 10 });
			expect((await drain()).enqueued).toBe(2);
			// As after pg_upgrade: a new identity, the same counter.
			await restored();
			await expect(drain()).rejects.toMatchObject({ code: "foreign-cluster" });
			expect(await notesStore.adoptCluster()).toEqual({ adopted: true });
			expect(await notesStore.adoptCluster()).toEqual({ adopted: false });
			expect((await drain()).enqueued).toBe(0);
			await note("tenant-adopt", "n1");
			expect((await drain()).enqueued).toBe(1);
		});

		test("rebaseline queues the restored changes still outstanding, in order, before switching", async () => {
			const tenant = "tenant-rebase";
			const a1 = await note(tenant, "r1");
			const a2 = await note(tenant, "r1");
			const b1 = await note(tenant, "r2");
			// Only the first change was drained before the dump.
			await notesStore.drain({ subscriptionId: "rebase", tenantId: tenant, limit: 1 });
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true });
			const positioned = (
				await executor.query(
					`SELECT count(*)::int AS count FROM ${noteAudit} WHERE delivery_xid IS NOT NULL`,
				)
			).rows[0];
			expect(positioned).toEqual({ count: 0 });
			const c1 = await note(tenant, "r1");
			expect(
				(await notesStore.drain({ subscriptionId: "rebase", tenantId: tenant, limit: 10 }))
					.enqueued,
			).toBe(1);
			const seen = await deliverAll("rebase", tenant);
			// Per resource, in order, nothing lost: r1 is a1, a2 (restored, undrained), then c1.
			expect(seen.filter((id) => id !== b1)).toEqual([a1, a2, c1]);
			expect(seen).toContain(b1);
			// Positions now belong to this cluster: a second call has nothing to do.
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: false });
		});

		test("rebaseline on a healthy cluster changes nothing unless forced, and never brings back a discarded entry", async () => {
			const tenant = "tenant-healthy";
			const first = await note(tenant, "r1");
			const second = await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "healthy", tenantId: tenant, limit: 10 });
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: false });
			const port = notePort("healthy", tenant);
			const [head] = await port.claim({ limit: 5, leaseMs: 60_000 });
			expect(head?.payload.id).toBe(first);
			await port.quarantine(head?.deliveryToken as never, { reason: "bad" });
			const [dead] = await notesStore.inspectDeadLetters({
				subscriptionId: "healthy",
				tenantId: tenant,
				limit: 5,
			});
			expect(await notesStore.discardDeadLetter(dead?.token as never)).toBe(true);
			expect(await deliverAll("healthy", tenant)).toEqual([second]);
			expect(await notesStore.rebaseline({ force: true })).toMatchObject({ rebaselined: true });
			await notesStore.drain({ subscriptionId: "healthy", tenantId: tenant, limit: 10 });
			expect(await deliverAll("healthy", tenant)).toEqual([]);
		});

		test("rebaseline keeps retained entries and the ordinal that orders them", async () => {
			const tenant = "tenant-retained";
			const kept = await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "retained", tenantId: tenant, limit: 10 });
			const port = notePort("retained", tenant);
			const [claim] = await port.claim({ limit: 5, leaseMs: 60_000 });
			await port.quarantine(claim?.deliveryToken as never, { reason: "receiver down" });
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true });
			const after = await note(tenant, "r1");
			expect(
				(await notesStore.drain({ subscriptionId: "retained", tenantId: tenant, limit: 10 }))
					.enqueued,
			).toBe(1);
			// The retained dead letter still comes first for its resource.
			expect(await port.claim({ limit: 10, leaseMs: 60_000 })).toEqual([]);
			const [dead] = await notesStore.inspectDeadLetters({
				subscriptionId: "retained",
				tenantId: tenant,
				limit: 5,
			});
			expect(await notesStore.requeue(dead?.token as never)).toBe(true);
			expect(await deliverAll("retained", tenant)).toEqual([kept, after]);
		});

		test("rebaseline queues only subscriptions that exist; a later one starts after it, and the counts say so", async () => {
			const subscribed = "tenant-counted";
			const unsubscribed = "tenant-uncounted";
			await note(subscribed, "r1");
			await notesStore.drain({ subscriptionId: "counted", tenantId: subscribed, limit: 10 });
			await deliverAll("counted", subscribed);
			const outstanding = await note(subscribed, "r1");
			await note(unsubscribed, "r1");
			await note(unsubscribed, "r2");
			await restored();
			const result = await notesStore.rebaseline();
			expect(result).toMatchObject({ rebaselined: true, entries: 1, rowsSkipped: 0 });
			expect(result.subscriptions).toBeGreaterThanOrEqual(1);
			expect(result.positionsCleared).toBeGreaterThanOrEqual(4);
			expect(await deliverAll("counted", subscribed)).toEqual([outstanding]);
			// The tenant without a subscription at the rebaseline: its earlier changes are not
			// delivered to a subscription created afterwards; changes committed after it are.
			expect(
				(await notesStore.drain({ subscriptionId: "late", tenantId: unsubscribed, limit: 10 }))
					.enqueued,
			).toBe(0);
			const after = await note(unsubscribed, "r1");
			await notesStore.drain({ subscriptionId: "late", tenantId: unsubscribed, limit: 10 });
			expect(await deliverAll("late", unsubscribed)).toEqual([after]);
		});

		test("rebaselining a dump with no subscriptions reports none and clears every position", async () => {
			const empty = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-without-subscriptions",
				resources: [notes],
			});
			await note("tenant-none", "r1");
			await restored();
			const result = await empty.rebaseline();
			expect(result).toMatchObject({ rebaselined: true, subscriptions: 0, entries: 0 });
			expect(result.positionsCleared).toBeGreaterThanOrEqual(1);
		});

		test("two stores sharing a prefix and environment: one's rebaseline leaves the other's cursors and origin alone", async () => {
			await executor.query(
				`CREATE TABLE memo (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
			const memos = {
				...notes,
				resourceType: "memo",
				table: "memo",
				sharingTablePrefix: "acdmemo",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "memo", id: String(row.id) }, [], {}),
			};
			for (const migration of createResourceSharingMigrations(memos))
				await executor.query(migration.sql);
			const memoStore = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [memos],
			});
			const tenant = "tenant-pair";
			await executor.query(
				`INSERT INTO acdmemo_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('memo-1', $1, 'm1', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'memo-1')`,
				[tenant],
			);
			await note(tenant, "r1");
			await memoStore.drain({ subscriptionId: "pair", tenantId: tenant, limit: 10 });
			await notesStore.drain({ subscriptionId: "pair", tenantId: tenant, limit: 10 });
			const memoCursor = () =>
				executor.query(
					"SELECT position_xid::text AS xid FROM acdr_access_cursor_v1 WHERE subscription_id = 'pair' AND resource_type = 'memo'",
				);
			const before = (await memoCursor()).rows[0];
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true });
			// The memo cursor was not reset by the notes store.
			expect((await memoCursor()).rows[0]).toEqual(before);
			// The memo store still refuses, and says what to run.
			await expect(
				memoStore.drain({ subscriptionId: "pair", tenantId: tenant, limit: 10 }),
			).rejects.toThrow("rebaseline");
			expect(await memoStore.rebaseline()).toMatchObject({ rebaselined: true });
			await memoStore.drain({ subscriptionId: "pair", tenantId: tenant, limit: 10 });
		});

		test("a drain that read before a rebaseline committed writes nothing stale after it", async () => {
			const tenant = "tenant-race";
			await note(tenant, "r1");
			let hook: (() => Promise<unknown>) | undefined;
			const racing: ParameterizedSqlExecutor = {
				query: (sql, values) => executor.query(sql, values),
				async transaction(options, operation) {
					const run = hook;
					hook = undefined;
					// The rebaseline commits between the drain's read and its queue transaction.
					if (run) await run();
					return executor.transaction(options, operation);
				},
			};
			const raced = createPostgresAccessChangeDeliveryStore({
				executor: racing,
				tablePrefix: "acdr",
				environmentId: "env-race",
				resources: [notes],
			});
			// Bind first, from cursor 0, then race the drain that reads the row.
			await raced
				.drain({ subscriptionId: "race", tenantId: tenant, limit: 1 })
				.catch(() => undefined);
			await executor.query(
				"DELETE FROM acdr_access_delivery_v1 WHERE subscription_id = 'race'; UPDATE acdr_access_cursor_v1 SET position_xid = '0'::xid8, position_resource = '', position_event = '' WHERE subscription_id = 'race'",
			);
			hook = () => notesStore.rebaseline({ force: true });
			expect(
				(await raced.drain({ subscriptionId: "race", tenantId: tenant, limit: 10 })).enqueued,
			).toBe(0);
			const cursor = (
				await executor.query(
					"SELECT position_xid::text AS xid FROM acdr_access_cursor_v1 WHERE subscription_id = 'race'",
				)
			).rows[0];
			// The stale page was not written: the cursor holds no position of the cleared epoch.
			expect(cursor).toEqual({ xid: "0" });
		});

		test("a role that may not read the origin or the cluster identity is told which grant is missing", async () => {
			const refusing = (pattern: RegExp): ParameterizedSqlExecutor => ({
				query: (sql, values) =>
					pattern.test(sql)
						? Promise.reject(Object.assign(new Error("permission denied"), { code: "42501" }))
						: executor.query(sql, values),
				transaction: (options, operation) => executor.transaction(options, operation),
			});
			for (const [pattern, grant] of [
				[/FROM "rolebook_access_delivery_origin"/, "GRANT SELECT"],
				[/pg_control_system/, "pg_control_system"],
			] as const) {
				const store = createPostgresAccessChangeDeliveryStore({
					executor: refusing(pattern),
					tablePrefix: "acdr",
					environmentId: "env-restore",
					resources: [notes],
				});
				await expect(
					store.drain({ subscriptionId: "privilege", tenantId: "tenant-privilege", limit: 1 }),
				).rejects.toMatchObject({
					code: "missing-privilege",
					message: expect.stringContaining(grant),
				});
			}
		});

		embeddedTest(
			"a migration role that may not read the cluster identity leaves the origin unrecorded",
			async () => {
				const table = "limited_rolebook_audit";
				await executor.query(`CREATE ROLE limited_migrator NOSUPERUSER`);
				await executor.query(`GRANT USAGE, CREATE ON SCHEMA ${schema} TO limited_migrator`);
				await executor.query(
					`GRANT SELECT, INSERT ON rolebook_access_delivery_origin TO limited_migrator`,
				);
				await executor.query("REVOKE EXECUTE ON FUNCTION pg_control_system() FROM PUBLIC");
				try {
					await executor.query("SET ROLE limited_migrator");
					await executor.query(
						`CREATE TABLE ${table} (tenant_id text NOT NULL, resource_id text NOT NULL, event_id text NOT NULL)`,
					);
					const step = createResourceSharingMigrations({
						...notes,
						table: "limited",
						sharingTablePrefix: "limited",
					}).find((migration) => migration.name.endsWith(":audit-delivery-position"));
					await executor.query(step?.sql as string);
					await executor.query("RESET ROLE");
					const recorded = (
						await executor.query(
							"SELECT count(*)::int AS count FROM rolebook_access_delivery_origin WHERE audit_table = $1",
							[table],
						)
					).rows[0];
					expect(recorded).toEqual({ count: 0 });
					const store = createPostgresAccessChangeDeliveryStore({
						executor,
						tablePrefix: "acdr",
						environmentId: "env-limited",
						resources: [
							{
								...notes,
								resourceType: "limited",
								table: "limited",
								sharingTablePrefix: "limited",
							},
						],
					});
					await expect(
						store.drain({ subscriptionId: "limited", tenantId: "tenant-limited", limit: 1 }),
					).rejects.toMatchObject({ code: "missing-origin" });
				} finally {
					await executor.query("RESET ROLE");
					await executor.query("GRANT EXECUTE ON FUNCTION pg_control_system() TO PUBLIC");
				}
			},
		);

		test("rebaseline sets aside a restored row that does not decode and queues the rest", async () => {
			const tenant = "tenant-skip";
			await notesStore.drain({ subscriptionId: "skip", tenantId: tenant, limit: 10 });
			const bad = await note(tenant, "r1");
			const good = await note(tenant, "r2");
			await executor.query(`UPDATE ${noteAudit} SET actor_id = '' WHERE event_id = $1`, [bad]);
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true, rowsSkipped: 1 });
			expect(await deliverAll("skip", tenant)).toEqual([good]);
		});

		test("rebaseline restarts a cursor left above every new change, even with no position to clear", async () => {
			const tenant = "tenant-above";
			await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "above", tenantId: tenant, limit: 10 });
			await deliverAll("above", tenant);
			// Retention removed every positioned row; the cursor still holds an old-cluster position.
			await executor.query(`UPDATE ${noteAudit} SET delivery_xid = NULL`);
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'above'",
			);
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({
				rebaselined: true,
				positionsCleared: 0,
			});
			const after = await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "above", tenantId: tenant, limit: 10 });
			expect(await deliverAll("above", tenant)).toEqual([after]);
		});

		test("another store's cursor above every new change restarts after a rebaseline of the same table", async () => {
			const tenant = "tenant-reader";
			const reader = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-reader",
				resources: [notes],
			});
			await note(tenant, "r1");
			await reader.drain({ subscriptionId: "reader", tenantId: tenant, limit: 10 });
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE environment_id = 'env-reader'",
			);
			await restored();
			await notesStore.rebaseline();
			await note(tenant, "r1");
			expect(
				(await reader.drain({ subscriptionId: "reader", tenantId: tenant, limit: 10 })).enqueued,
			).toBe(1);
		});

		test("adopt ignores an idle cursor of an earlier epoch", async () => {
			const tenant = "tenant-idle";
			await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "idle", tenantId: tenant, limit: 10 });
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'idle'",
			);
			// A logical restore, rebaselined: the idle cursor keeps its old position in an old epoch.
			await executor.query(`UPDATE ${noteAudit} SET delivery_xid = NULL WHERE tenant_id = $1`, [
				tenant,
			]);
			await restored();
			await notesStore.rebaseline();
			// Then a pg_upgrade: a new identity, the same counter.
			await restored();
			expect(await notesStore.adoptCluster()).toEqual({ adopted: true });
		});

		test("rebaselining a uuid-tenant store skips a text tenant even where it has a cursor", async () => {
			const boardsR = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [boards],
			});
			await note("tenant-text-only", "r1");
			await notesStore.drain({
				subscriptionId: "text-only",
				tenantId: "tenant-text-only",
				limit: 10,
			});
			// A board cursor for the text-tenant subscription: only the tenant check keeps the uuid
			// predicate from seeing a text tenant.
			await executor.query(
				`INSERT INTO acdr_access_cursor_v1 (environment_id, subscription_id, resource_type, position_xid, epoch, audit_table, position_resource, position_event, next_ordinal)
VALUES ('env-restore', 'text-only', 'board', '0'::xid8, 1, 'acdboard_rolebook_audit', '', '', 1) ON CONFLICT DO NOTHING`,
			);
			await restored();
			expect(await boardsR.rebaseline()).toMatchObject({ rebaselined: true, subscriptions: 0 });
			await notesStore.rebaseline();
		});

		test("rebaseline queues only sources a subscription has drained", async () => {
			const boardTenant = "1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7a8b";
			const boardsR = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [boards],
			});
			// Bound through the notes store, never drained from boards: no board cursor.
			await notesStore.drain({ subscriptionId: "notes-only", tenantId: boardTenant, limit: 10 });
			await executor.query(
				`INSERT INTO ${boardAudit} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
VALUES ('board-unserved', $1::uuid, 'b9', 'user', 'owner', 'member.granted', 'user', 'u', now(), 'board-unserved')`,
				[boardTenant],
			);
			await restored();
			expect(await boardsR.rebaseline()).toMatchObject({ rebaselined: true, entries: 0 });
			await notesStore.rebaseline();
		});

		test("a drain records its cursor on first sight, so an idle subscription's restored changes are queued", async () => {
			const tenant = "tenant-first-sight";
			// Drained while there was nothing to read: only the cursor is recorded.
			await notesStore.drain({ subscriptionId: "first-sight", tenantId: tenant, limit: 10 });
			const outstanding = await note(tenant, "r1");
			await restored();
			expect(await notesStore.rebaseline()).toMatchObject({ rebaselined: true });
			expect(await deliverAll("first-sight", tenant)).toEqual([outstanding]);
		});

		test("a halt decided before a concurrent rebaseline committed does not undo it", async () => {
			const tenant = "tenant-spurious";
			await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "spurious", tenantId: tenant, limit: 10 });
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET position_xid = '900000000000'::xid8 WHERE subscription_id = 'spurious'",
			);
			let hook: (() => Promise<unknown>) | undefined = () => notesStore.rebaseline({ force: true });
			// The halt is the drain's first transaction here: the rebaseline commits just before it.
			const hooked: ParameterizedSqlExecutor = {
				query: (sql, values) => executor.query(sql, values),
				async transaction(options, operation) {
					const run = hook;
					hook = undefined;
					if (run) await run();
					return executor.transaction(options, operation);
				},
			};
			const store = createPostgresAccessChangeDeliveryStore({
				executor: hooked,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
			await expect(
				store.drain({ subscriptionId: "spurious", tenantId: tenant, limit: 10 }),
			).rejects.toMatchObject({ code: "foreign-cluster" });
			const halted = (
				await executor.query(
					"SELECT halted FROM acdr_access_subscription_v1 WHERE environment_id = 'env-restore' AND subscription_id = 'spurious'",
				)
			).rows[0];
			expect(halted).toEqual({ halted: false });
		});

		test("a halt set after a drain read is honoured in its queue transaction", async () => {
			const tenant = "tenant-late-halt";
			await notesStore.drain({ subscriptionId: "late-halt", tenantId: tenant, limit: 10 });
			await note(tenant, "r1");
			const hooked: ParameterizedSqlExecutor = {
				query: (sql, values) => executor.query(sql, values),
				async transaction(options, operation) {
					await executor.query(
						"UPDATE acdr_access_subscription_v1 SET halted = true WHERE subscription_id = 'late-halt'",
					);
					return executor.transaction(options, operation);
				},
			};
			const store = createPostgresAccessChangeDeliveryStore({
				executor: hooked,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
			expect(
				(await store.drain({ subscriptionId: "late-halt", tenantId: tenant, limit: 10 })).enqueued,
			).toBe(0);
			await notesStore.rebaseline();
		});

		test("a restore without the origin row never re-queues changes a cursor already passed", async () => {
			const tenant = "tenant-no-origin";
			// The table's epoch has advanced past the first one before the dump.
			await notesStore.rebaseline({ force: true });
			await note(tenant, "r1");
			await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "no-origin", tenantId: tenant, limit: 10 });
			expect((await deliverAll("no-origin", tenant)).length).toBe(2);
			await notesStore.pruneDelivered({
				subscriptionId: "no-origin",
				tenantId: tenant,
				retainMs: 0,
				limit: 10,
			});
			// The dump carried cursors and queue but not the origin row, whose epoch had advanced.
			await executor.query(
				"DELETE FROM rolebook_access_delivery_origin WHERE audit_table = 'acdnote_rolebook_audit'",
			);
			await expect(
				notesStore.drain({ subscriptionId: "no-origin", tenantId: tenant, limit: 10 }),
			).rejects.toMatchObject({ code: "missing-origin" });
			// Without force it refuses: a missing row is usually a missing grant, not a restore.
			await expect(notesStore.rebaseline()).rejects.toMatchObject({ code: "missing-origin" });
			expect(await notesStore.rebaseline({ force: true })).toMatchObject({
				rebaselined: true,
				entries: 0,
			});
			expect(await deliverAll("no-origin", tenant)).toEqual([]);
		});

		test("a forced rebaseline without the origin row restarts a cursor of the newest epoch", async () => {
			const tenant = "tenant-forced";
			await notesStore.drain({ subscriptionId: "forced", tenantId: tenant, limit: 10 });
			// The steady state after one earlier rebaseline: the cursor is at epoch 2, and its
			// position belongs to the old cluster's counter, far above this one's.
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET epoch = 2, position_xid = '900000000000'::xid8 WHERE subscription_id = 'forced'",
			);
			await executor.query(
				"DELETE FROM rolebook_access_delivery_origin WHERE audit_table = 'acdnote_rolebook_audit'",
			);
			expect(await notesStore.rebaseline({ force: true })).toMatchObject({ rebaselined: true });
			const after = await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "forced", tenantId: tenant, limit: 10 });
			expect(await deliverAll("forced", tenant)).toEqual([after]);
		});

		test("two audit tables exposing one resource type cannot share a cursor", async () => {
			await executor.query(
				`CREATE TABLE note2 (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
			const notes2 = { ...notes, table: "note2", sharingTablePrefix: "acdnote2" };
			for (const migration of createResourceSharingMigrations(notes2))
				await executor.query(migration.sql);
			const tenant = "tenant-twin-table";
			await note(tenant, "r1");
			await notesStore.drain({ subscriptionId: "twin-table", tenantId: tenant, limit: 10 });
			const other = createPostgresAccessChangeDeliveryStore({
				executor,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes2],
			});
			await expect(
				other.drain({ subscriptionId: "twin-table", tenantId: tenant, limit: 10 }),
			).rejects.toMatchObject({ code: "source-conflict" });
		});

		test("a drain whose page was discarded does not report caughtUp", async () => {
			const tenant = "tenant-discarded";
			await notesStore.drain({ subscriptionId: "discarded", tenantId: tenant, limit: 10 });
			await note(tenant, "r1");
			let hook: (() => Promise<unknown>) | undefined = () =>
				notesStore.drain({ subscriptionId: "discarded", tenantId: tenant, limit: 100 });
			const hooked: ParameterizedSqlExecutor = {
				query: (sql, values) => executor.query(sql, values),
				async transaction(options, operation) {
					const run = hook;
					hook = undefined;
					if (run) await run();
					return executor.transaction(options, operation);
				},
			};
			const store = createPostgresAccessChangeDeliveryStore({
				executor: hooked,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
			expect(
				await store.drain({ subscriptionId: "discarded", tenantId: tenant, limit: 10 }),
			).toEqual({ enqueued: 0, caughtUp: false });
		});

		test("a role without grants on the delivery tables is told which are missing", async () => {
			const refusing: ParameterizedSqlExecutor = {
				query: (sql, values) =>
					/INSERT INTO "acdr_access_subscription_v1"/.test(sql)
						? Promise.reject(Object.assign(new Error("permission denied"), { code: "42501" }))
						: executor.query(sql, values),
				transaction: (options, operation) => executor.transaction(options, operation),
			};
			const store = createPostgresAccessChangeDeliveryStore({
				executor: refusing,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
			await expect(
				store.drain({ subscriptionId: "no-grants", tenantId: "tenant-no-grants", limit: 1 }),
			).rejects.toMatchObject({ code: "missing-privilege" });
		});

		test("a cursor another table's store recorded first is a source conflict under lock too", async () => {
			const tenant = "tenant-race-source";
			await note(tenant, "r1");
			let hook: (() => Promise<unknown>) | undefined = () =>
				executor.query(
					`INSERT INTO acdr_access_cursor_v1 (environment_id, subscription_id, resource_type, position_xid, epoch, audit_table, position_resource, position_event, next_ordinal)
VALUES ('env-restore', 'race-source', 'note', '0'::xid8, 1, 'acdnote2_rolebook_audit', '', '', 1)`,
				);
			const hooked: ParameterizedSqlExecutor = {
				async query(sql, values) {
					// The other store's first drain records the cursor between this drain's read and
					// its queue transaction (the first-sight insert then does nothing).
					if (hook && sql.startsWith('INSERT INTO "acdr_access_cursor_v1"')) {
						const run = hook;
						hook = undefined;
						await run();
					}
					return executor.query(sql, values);
				},
				transaction: (options, operation) => executor.transaction(options, operation),
			};
			const store = createPostgresAccessChangeDeliveryStore({
				executor: hooked,
				tablePrefix: "acdr",
				environmentId: "env-restore",
				resources: [notes],
			});
			await expect(
				store.drain({ subscriptionId: "race-source", tenantId: tenant, limit: 10 }),
			).rejects.toMatchObject({ code: "source-conflict" });
		});

		test("a forced rebaseline with cursors at two epochs delivers new changes to both", async () => {
			const tenant = "tenant-two-epochs";
			await notesStore.drain({ subscriptionId: "epoch-new", tenantId: tenant, limit: 10 });
			await notesStore.drain({ subscriptionId: "epoch-old", tenantId: tenant, limit: 10 });
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET epoch = 3, position_xid = '900000000000'::xid8 WHERE subscription_id = 'epoch-new'",
			);
			await executor.query(
				"UPDATE acdr_access_cursor_v1 SET epoch = 2, position_xid = '900000000000'::xid8 WHERE subscription_id = 'epoch-old'",
			);
			await executor.query(
				"DELETE FROM rolebook_access_delivery_origin WHERE audit_table = 'acdnote_rolebook_audit'",
			);
			expect(await notesStore.rebaseline({ force: true })).toMatchObject({ rebaselined: true });
			const epoch = (
				await executor.query(
					"SELECT epoch > 1000000000000 AS large FROM rolebook_access_delivery_origin WHERE audit_table = 'acdnote_rolebook_audit'",
				)
			).rows[0];
			// Recorded above every cursor epoch and a clock reading: a large number by design.
			expect(epoch).toEqual({ large: true });
			const after = await note(tenant, "r1");
			for (const subscription of ["epoch-new", "epoch-old"]) {
				await notesStore.drain({ subscriptionId: subscription, tenantId: tenant, limit: 10 });
				expect(await deliverAll(subscription, tenant)).toEqual([after]);
			}
		});

		embeddedTest(
			"a migration role with INSERT but not SELECT on the origin table records it",
			async () => {
				const table = "insertonly_rolebook_audit";
				await executor.query("CREATE ROLE insert_only_migrator NOSUPERUSER");
				await executor.query(`GRANT USAGE, CREATE ON SCHEMA ${schema} TO insert_only_migrator`);
				await executor.query(
					"GRANT INSERT ON rolebook_access_delivery_origin TO insert_only_migrator",
				);
				try {
					await executor.query("SET ROLE insert_only_migrator");
					await executor.query(
						`CREATE TABLE ${table} (tenant_id text NOT NULL, resource_id text NOT NULL, event_id text NOT NULL)`,
					);
					const step = createResourceSharingMigrations({
						...notes,
						table: "insertonly",
						sharingTablePrefix: "insertonly",
					}).find((migration) => migration.name.endsWith(":audit-delivery-position"));
					await executor.query(step?.sql as string);
				} finally {
					await executor.query("RESET ROLE");
				}
				const recorded = (
					await executor.query(
						"SELECT count(*)::int AS count FROM rolebook_access_delivery_origin WHERE audit_table = $1",
						[table],
					)
				).rows[0];
				expect(recorded).toEqual({ count: 1 });
			},
		);

		embeddedTest(
			"adoptCluster run by a role that may read but not update the origin names UPDATE",
			async () => {
				await executor.query("CREATE ROLE origin_reader NOSUPERUSER");
				await executor.query(`GRANT USAGE ON SCHEMA ${schema} TO origin_reader`);
				await executor.query("GRANT SELECT ON rolebook_access_delivery_origin TO origin_reader");
				try {
					await executor.query("SET ROLE origin_reader");
					await expect(notesStore.adoptCluster()).rejects.toMatchObject({
						code: "missing-privilege",
						message: expect.stringContaining("GRANT SELECT, UPDATE"),
					});
				} finally {
					await executor.query("RESET ROLE");
				}
			},
		);
	});
});
