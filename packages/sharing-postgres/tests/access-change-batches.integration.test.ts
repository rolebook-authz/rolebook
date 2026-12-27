/**
 * Batched queue inserts of an access-change drain: statement counts, the second write with lookups
 * after a replay or duplicate, ordinals, the byte bound, races, and rollback of the whole page when
 * a batch fails or answers with other rows than it was given. Runs against a real server when ROLEBOOK_POSTGRES_TEST_URL is
 * set, otherwise on embedded PGlite.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import {
	asSerializablePostgresTransaction,
	createAccessChangeDeliveryMigrations,
	createPostgresAccessChangeDeliveryStore,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

const serverTest = postgresTestUrl ? test : test.skip;

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const wrap = (queryable: Pick<PGlite, "query" | "exec">): ParameterizedSqlExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			if (values.length === 0) {
				const last = (await queryable.exec(sql)).at(-1);
				return { rows: (last?.rows ?? []) as TRow[], rowCount: last?.affectedRows ?? 0 };
			}
			const result = await queryable.query<TRow>(sql, [...values]);
			return { rows: result.rows, rowCount: result.rows.length || (result.affectedRows ?? 0) };
		},
		transaction: async (_options, operation) =>
			database.transaction(async (current) => {
				await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation(asSerializablePostgresTransaction(wrap(current)));
			}),
	});
	return wrap(database);
}

const QUEUE = "acdb_access_delivery_v1";
const CURSOR = "acdb_access_cursor_v1";
const AUDIT = "acdbatch_rolebook_audit";
const isPrecheck = (sql: string) => sql.startsWith(`SELECT event_id FROM "${QUEUE}"`);
const isInsert = (sql: string) => sql.startsWith(`INSERT INTO "${QUEUE}"`);

describe("batched access-change queue inserts", () => {
	const schema = `acdb_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = postgresTestUrl
		? new Pool({
				max: 4,
				connectionTimeoutMillis: 2000,
				connectionString: postgresTestUrl,
				options: `-c search_path=${schema}`,
			})
		: undefined;
	const embedded = pool ? undefined : new PGlite();
	const executor = pool ? createPgExecutor(pool) : pgliteExecutor(embedded as PGlite);
	const descriptor = {
		resourceType: "document",
		table: "document",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "acdbatch",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {}),
	};

	interface Hooks {
		/** Runs before each transaction is opened. */
		readonly beforeTransaction?: () => Promise<unknown>;
		/** Replaces the result of the `nth` (from 1) queue statement of its kind, or throws. */
		readonly precheck?: (nth: number, result: SqlResult) => SqlResult;
		readonly insert?: (nth: number, result: SqlResult) => SqlResult;
		/** Replaces the audit page a drain read. */
		readonly page?: (rows: readonly SqlRow[]) => readonly SqlRow[];
	}
	/** A store of its own environment, with what it sent to the queue. */
	function observed(environmentId: string, hooks: Hooks = {}, via = executor) {
		const seen = {
			prechecks: 0,
			inserts: 0,
			transactions: 0,
			committed: 0,
			/** Transactions PostgreSQL aborted with SQLSTATE 40001. */
			conflicts: 0,
		};
		/** The parameters of every insert. */
		const batches: (readonly SqlValue[])[] = [];
		const wrap = (inner: ParameterizedSqlExecutor): ParameterizedSqlExecutor => ({
			async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
				let result: SqlResult = await inner.query(sql, values);
				if (isPrecheck(sql)) {
					seen.prechecks += 1;
					result = hooks.precheck?.(seen.prechecks, result) ?? result;
				} else if (isInsert(sql)) {
					seen.inserts += 1;
					batches.push(values ?? []);
					result = hooks.insert?.(seen.inserts, result) ?? result;
				} else if (hooks.page && sql.startsWith("SELECT audit.tenant_id"))
					result = { ...result, rows: hooks.page(result.rows) };
				return result as SqlResult<TRow>;
			},
			async transaction(options, operation) {
				seen.transactions += 1;
				await hooks.beforeTransaction?.();
				try {
					const value = await inner.transaction(options, (tx) =>
						operation(asSerializablePostgresTransaction(wrap(tx))),
					);
					seen.committed += 1;
					return value;
				} catch (error) {
					if ((error as { code?: unknown }).code === "40001") seen.conflicts += 1;
					throw error;
				}
			},
		});
		const store = createPostgresAccessChangeDeliveryStore({
			executor: wrap(via),
			tablePrefix: "acdb",
			environmentId,
			resources: [descriptor],
		});
		return { store, seen, batches };
	}

	/** `count` access changes of `tenant` in one transaction, each on its own resource. */
	async function seed(tenant: string, count: number, actor = "owner") {
		await executor.query(
			`INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key)
SELECT 'e' || lpad(n::text, 5, '0'), $1, 'r' || lpad(n::text, 5, '0'), 'user', $3, 'member.granted', 'user', 'u' || n, '2026-01-01T00:00:00Z', n::text
FROM generate_series(1, $2::int) AS n`,
			[tenant, count, actor],
		);
	}
	const name = (n: number) => `e${String(n).padStart(5, "0")}`;
	const range = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, index) => from + index);

	/** The queue in ordinal order: each audit event ID with its ordinal. */
	async function queued(environmentId: string) {
		return (
			await executor.query(
				`SELECT payload->>'id' AS id, ordinal::int AS ordinal FROM ${QUEUE} WHERE environment_id = $1 ORDER BY ordinal`,
				[environmentId],
			)
		).rows.map((row) => [row.id, row.ordinal]);
	}
	async function cursor(environmentId: string) {
		return (
			await executor.query(
				`SELECT position_xid::text AS xid, position_resource, position_event, next_ordinal::int AS next FROM ${CURSOR} WHERE environment_id = $1`,
				[environmentId],
			)
		).rows[0];
	}
	/** Move the cursor back to the start, as a drain that lost its cursor write would find it. */
	async function rewind(environmentId: string) {
		await executor.query(
			`UPDATE ${CURSOR} SET position_xid = '0'::xid8, position_resource = '', position_event = '' WHERE environment_id = $1`,
			[environmentId],
		);
	}
	const drain = (store: ReturnType<typeof observed>["store"], tenantId: string) =>
		store.drain({ subscriptionId: "sub", tenantId, limit: 1000 });

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		if (embedded) await embedded.exec(`SET search_path = ${schema}`);
		await executor.query(
			"CREATE TABLE document (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))",
		);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createAccessChangeDeliveryMigrations({ tablePrefix: "acdb" }))
			await executor.query(migration.sql);
		// With statistics PostgreSQL reads a cursor table this small with a sequential scan, whose
		// predicate lock covers the whole table, so concurrent drains conflict there whatever they do
		// to the queue. An autovacuum must not collect them while the tests of the queue run.
		await executor.query(`ALTER TABLE ${CURSOR} SET (autovacuum_enabled = false)`);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool?.end();
			await embedded?.close();
		}
	});

	test("1,000 new changes take no lookup and 16 inserts, in order and unchanged", async () => {
		await seed("t-many", 1000);
		const { store, seen } = observed("many");
		expect(await drain(store, "t-many")).toEqual({ enqueued: 1000, caughtUp: false });
		expect(seen).toMatchObject({ prechecks: 0, inserts: 16, transactions: 1, committed: 1 });
		expect(await queued("many")).toEqual(range(1, 1000).map((n) => [name(n), n]));
		expect(await cursor("many")).toMatchObject({
			position_resource: "r01000",
			position_event: "e01000",
			next: 1001,
		});
		const claims = await store
			.outbox({ subscriptionId: "sub", tenantId: "t-many" })
			.claim({ limit: 1000, leaseMs: 60_000 });
		const payloads = claims.map((claim) => claim.payload);
		expect(payloads.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
			range(1, 1000).map((n) => ({
				id: name(n),
				tenantId: "t-many",
				resourceType: "document",
				resourceId: name(n).replace("e", "r"),
				actor: { type: "user", id: "owner" },
				action: "member.granted",
				subject: { type: "user", id: `u${n}` },
				occurredAt: "2026-01-01T00:00:00.000Z",
			})),
		);
	});

	test("queued and repeated changes take no ordinal; new ones stay contiguous in source order", async () => {
		await seed("t-mixed", 200);
		await drain(observed("mixed").store, "t-mixed");
		// Every third change is missing from the queue; the others are spread over all batches.
		await executor.query(`DELETE FROM ${QUEUE} WHERE environment_id = 'mixed' AND ordinal % 3 = 0`);
		await rewind("mixed");
		// The page also repeats a missing change of the first batch and a queued one, further on.
		const { store, seen } = observed("mixed", {
			page: (rows) => [
				...rows.slice(0, 150),
				rows[2] as SqlRow,
				rows[3] as SqlRow,
				...rows.slice(150),
			],
		});
		expect((await drain(store, "t-mixed")).enqueued).toBe(66);
		// One insert met a queued change; the second write looked up and inserted all four batches.
		expect(seen).toMatchObject({ prechecks: 4, inserts: 5, transactions: 2, committed: 1 });
		const missing = range(1, 200).filter((n) => n % 3 === 0);
		expect((await queued("mixed")).filter(([, ordinal]) => Number(ordinal) > 200)).toEqual(
			missing.map((n, index) => [name(n), 201 + index]),
		);
		expect(await cursor("mixed")).toMatchObject({ position_event: "e00200", next: 267 });
	});

	test("a queued change in the second batch rolls the first one back and leaves no ordinal gap", async () => {
		await seed("t-second", 200);
		await drain(observed("second").store, "t-second");
		await executor.query(`DELETE FROM ${QUEUE} WHERE environment_id = 'second' AND ordinal <> 100`);
		await rewind("second");
		const { store, seen, batches } = observed("second");
		expect((await drain(store, "t-second")).enqueued).toBe(199);
		// Two inserts before the rollback, then four lookups and four inserts.
		expect(seen).toMatchObject({ prechecks: 4, inserts: 6, transactions: 2, committed: 1 });
		// The first batch was sent twice with the same ordinals: the first time left nothing.
		expect(batches[2]).toEqual(batches[0] as readonly SqlValue[]);
		expect(await queued("second")).toEqual([
			[name(100), 100],
			...range(1, 200)
				.filter((n) => n !== 100)
				.map((n, index) => [name(n), 201 + index]),
		]);
		expect(await cursor("second")).toMatchObject({ position_event: "e00200", next: 400 });
	});

	test("a complete replay queues nothing, takes no ordinal and moves the cursor", async () => {
		await seed("t-replay", 100);
		await drain(observed("replay").store, "t-replay");
		const before = { queue: await queued("replay"), cursor: await cursor("replay") };
		await rewind("replay");
		const { store, seen } = observed("replay");
		expect((await drain(store, "t-replay")).enqueued).toBe(0);
		// The first insert returned no row; the second write only looked up.
		expect(seen).toMatchObject({ prechecks: 2, inserts: 1, transactions: 2, committed: 1 });
		expect({ queue: await queued("replay"), cursor: await cursor("replay") }).toEqual(before);
	});

	test("large payloads split a batch before 64 rows, by encoded bytes", async () => {
		// U+0001 is one character and one stored byte, and six bytes in JSON.
		const wide = "\u0001".repeat(128);
		await executor.query(
			`INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, invitation_id, from_tenant_id, to_tenant_id, occurred_at, idempotency_key)
SELECT 'e' || lpad(n::text, 5, '0'), 't-wide', 'r' || lpad(n::text, 5, '0'), $1, $1, 'member.granted', $1, $1, $1, $1, $1, '2026-01-01T00:00:00Z', n::text
FROM generate_series(1, 64) AS n`,
			[wide],
		);
		const { store, seen, batches } = observed("wide");
		expect((await drain(store, "t-wide")).enqueued).toBe(64);
		expect(seen.inserts).toBe(2);
		for (const values of batches) {
			// After the four shared values, each row has five, the payload last.
			const payloads = values.filter((_, index) => index >= 4 && (index - 4) % 5 === 4);
			const bytes = payloads.reduce<number>(
				(sum, value) => sum + Buffer.byteLength(String(value)),
				0,
			);
			expect(bytes).toBeLessThanOrEqual(262_144);
		}
		expect(await queued("wide")).toEqual(range(1, 64).map((n) => [name(n), n]));
	});

	test("a page another drain queued first is discarded without a queue statement", async () => {
		await seed("t-stale", 100);
		let raced = false;
		const { store, seen } = observed("stale", {
			beforeTransaction: async () => {
				if (raced) return;
				raced = true;
				await store.drain({ subscriptionId: "sub", tenantId: "t-stale", limit: 70 });
			},
		});
		expect(await drain(store, "t-stale")).toEqual({ enqueued: 0, caughtUp: false });
		// Only the drain that won wrote: 70 changes in two batches.
		expect(seen).toMatchObject({ prechecks: 0, inserts: 2 });
		expect(await queued("stale")).toEqual(range(1, 70).map((n) => [name(n), n]));
		expect(await cursor("stale")).toMatchObject({ position_event: "e00070", next: 71 });
	});

	serverTest("concurrent drains of one subscription queue every change once", async () => {
		await seed("t-race", 300);
		const { store } = observed("race");
		await store.drain({ subscriptionId: "sub", tenantId: "t-race", limit: 1 });
		const results = await Promise.allSettled(
			range(1, 4).map(() => store.drain({ subscriptionId: "sub", tenantId: "t-race", limit: 150 })),
		);
		// A drain that lost every retry to a serialization failure wrote nothing and may run again.
		for (const result of results)
			if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "40001" });
		await drain(store, "t-race");
		expect(await queued("race")).toEqual(range(1, 300).map((n) => [name(n), n]));
		expect(await cursor("race")).toMatchObject({ position_event: "e00300", next: 301 });
	});

	serverTest("concurrent drains of different subscriptions never abort each other", async () => {
		const subscribers = range(1, 8);
		const pages = 6;
		const wide = new Pool({
			max: subscribers.length,
			connectionTimeoutMillis: 5000,
			connectionString: postgresTestUrl,
			options: `-c search_path=${schema}`,
		});
		try {
			for (const n of subscribers) await seed(`t-fan-${n}`, pages * 100);
			// Every connection is open before the first drain, so the drains do overlap.
			await Promise.all(subscribers.map(() => wide.query("SELECT pg_sleep(0.05)")));
			const { store, seen } = observed("fan", {}, createPgExecutor(wide));
			const results = await Promise.allSettled(
				subscribers.map(async (n) => {
					for (let page = 0; page < pages; page += 1)
						expect(
							await store.drain({ subscriptionId: `sub-${n}`, tenantId: `t-fan-${n}`, limit: 100 }),
						).toMatchObject({ enqueued: 100 });
				}),
			);
			const drains = subscribers.length * pages;
			// One transaction for each drain: none was aborted, so none was retried.
			expect(seen).toEqual({
				prechecks: 0,
				inserts: drains * 2,
				transactions: drains,
				committed: drains,
				conflicts: 0,
			});
			expect(results.filter((result) => result.status === "rejected")).toEqual([]);
			for (const n of subscribers) {
				const { rows } = await executor.query(
					`SELECT payload->>'id' AS id, tenant_id, ordinal::int AS ordinal FROM ${QUEUE} WHERE environment_id = 'fan' AND subscription_id = $1 ORDER BY ordinal`,
					[`sub-${n}`],
				);
				expect(rows).toEqual(
					range(1, pages * 100).map((change) => ({
						id: name(change),
						tenant_id: `t-fan-${n}`,
						ordinal: change,
					})),
				);
			}
		} finally {
			await wide.end();
		}
	});

	test("a serialization failure in the second batch retries the page without serializing again", async () => {
		await seed("t-retry", 100);
		const { store, seen, batches } = observed("retry", {
			insert: (nth, result) => {
				if (nth === 2) throw Object.assign(new Error("could not serialize"), { code: "40001" });
				return result;
			},
		});
		const stringify = spyOn(JSON, "stringify");
		try {
			expect((await drain(store, "t-retry")).enqueued).toBe(100);
			const events = stringify.mock.calls.filter(
				([value]) => typeof value === "object" && value !== null && "occurredAt" in value,
			);
			expect(events).toHaveLength(100);
		} finally {
			stringify.mockRestore();
		}
		expect(seen).toMatchObject({ transactions: 2, prechecks: 0, inserts: 4 });
		expect(batches.slice(2)).toEqual(batches.slice(0, 2));
		expect(await queued("retry")).toEqual(range(1, 100).map((n) => [name(n), n]));
	});

	describe("a failure in the second batch leaves nothing behind", () => {
		/** Changes the answer to the second statement of its kind, and of a second write too. */
		const second =
			(change: (rows: readonly SqlRow[]) => readonly SqlRow[]) =>
			(nth: number, result: SqlResult): SqlResult =>
				nth % 2 === 0 ? { ...result, rows: change(result.rows) } : result;
		const invalid = { code: "invalid-row" };
		// Too few rows look like a change already queued, so the page is written again with lookups.
		// Every other wrong answer is refused at once.
		const once = { transactions: 1, prechecks: 0, inserts: 2 };
		const twice = { transactions: 2, prechecks: 2, inserts: 4 };
		const looked = { transactions: 2, prechecks: 2, inserts: 3 };
		const cases: readonly (readonly [string, Hooks, object, object])[] = [
			[
				"the insert fails",
				{
					insert: (nth, result) => {
						if (nth === 2) throw Object.assign(new Error("disk full"), { code: "53100" });
						return result;
					},
				},
				{ code: "53100" },
				once,
			],
			["a returned row is missing", { insert: second((rows) => rows.slice(1)) }, invalid, twice],
			["no row is returned", { insert: second(() => []) }, invalid, twice],
			[
				"no row is returned for the first batch either",
				{ insert: (_nth, result) => ({ ...result, rows: [] }) },
				invalid,
				{ transactions: 2, prechecks: 1, inserts: 2 },
			],
			[
				"another event ID is returned",
				{ insert: second((rows) => [...rows.slice(1), { event_id: "evt_other" }]) },
				invalid,
				once,
			],
			[
				"an event ID is returned twice in place of another",
				{ insert: second((rows) => [...rows.slice(1), rows[1] as SqlRow]) },
				invalid,
				once,
			],
			[
				"a row is returned twice in addition",
				{ insert: second((rows) => [...rows, rows[0] as SqlRow]) },
				invalid,
				once,
			],
			[
				"a returned event ID does not decode",
				{ insert: second((rows) => [...rows.slice(1), { event_id: 7 }]) },
				invalid,
				once,
			],
			[
				"a looked-up event ID does not decode",
				{ insert: second(() => []), precheck: second(() => [{ event_id: null }]) },
				invalid,
				looked,
			],
			[
				"another event ID is looked up",
				{ insert: second(() => []), precheck: second(() => [{ event_id: "evt_other" }]) },
				invalid,
				looked,
			],
		];
		for (const [index, [title, hooks, error, sent]] of cases.entries())
			test(title, async () => {
				const environmentId = `fail-${index}`;
				const tenant = `t-fail-${index}`;
				// The first drain records the cursor, so the failed one has a row to leave unchanged.
				await drain(observed(environmentId).store, tenant);
				const before = await cursor(environmentId);
				expect(before).toMatchObject({ xid: "0", next: 1 });
				await seed(tenant, 100);
				const { store, seen } = observed(environmentId, hooks);
				await expect(drain(store, tenant)).rejects.toMatchObject(error);
				expect(seen).toMatchObject({ ...sent, committed: 0 });
				expect(await queued(environmentId)).toEqual([]);
				expect(await cursor(environmentId)).toEqual(before);
				// The same changes are queued by the next drain, from the first ordinal.
				expect((await drain(observed(environmentId).store, tenant)).enqueued).toBe(100);
				expect(await queued(environmentId)).toEqual(range(1, 100).map((n) => [name(n), n]));
			});
	});

	test("one insert that wrongly returns no row costs a second write, not a change", async () => {
		await seed("t-empty", 100);
		const { store, seen } = observed("empty", {
			insert: (nth, result) => (nth === 1 ? { ...result, rows: [] } : result),
		});
		expect((await drain(store, "t-empty")).enqueued).toBe(100);
		expect(seen).toMatchObject({ prechecks: 2, inserts: 3, transactions: 2, committed: 1 });
		expect(await queued("empty")).toEqual(range(1, 100).map((n) => [name(n), n]));
	});

	test("a returned row order other than the inserted one is accepted", async () => {
		await seed("t-order", 100);
		const { store } = observed("order", {
			insert: (_nth, result) => ({ ...result, rows: result.rows.toReversed() }),
		});
		expect((await drain(store, "t-order")).enqueued).toBe(100);
		expect(await queued("order")).toEqual(range(1, 100).map((n) => [name(n), n]));
	});

	test("rebaseline queues restored changes in batches, after the ones already queued", async () => {
		await seed("t-rebase", 150);
		const { store, seen } = observed("rebase");
		await store.drain({ subscriptionId: "sub", tenantId: "t-rebase", limit: 10 });
		expect(await store.rebaseline({ force: true })).toMatchObject({
			rebaselined: true,
			subscriptions: 1,
			entries: 140,
			rowsSkipped: 0,
		});
		// One insert for the drain; three lookups and inserts for the 140 changes of the rebaseline.
		expect(seen).toMatchObject({ prechecks: 3, inserts: 4, transactions: 2, committed: 2 });
		expect(await queued("rebase")).toEqual(range(1, 150).map((n) => [name(n), n]));
		expect(await cursor("rebase")).toMatchObject({ next: 151 });
	});

	test("rebaseline moves past a page whose rows are all set aside without a queue statement", async () => {
		const { store, seen } = observed("skipped");
		await drain(store, "t-skipped");
		await seed("t-skipped", 70, "");
		expect(await store.rebaseline({ force: true })).toMatchObject({
			rebaselined: true,
			subscriptions: 0,
			entries: 0,
			rowsSkipped: 70,
		});
		expect(seen).toMatchObject({ prechecks: 0, inserts: 0 });
		expect(await queued("skipped")).toEqual([]);
		expect(await cursor("skipped")).toMatchObject({ position_event: "e00070", next: 1 });
	});
});
