import { Database } from "bun:sqlite";
import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { copyFileSync } from "node:fs";
import * as runtime from "@rolebook/sharing/internal/transaction-runtime";
import pg from "pg";
import { bindReconciliation } from "../src/membership-reconciliation-actions.js";
import {
	createMembershipReconciler,
	type ReconcilerHooks,
	type ReconcilerHost,
} from "../src/membership-reconciliation.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
import { SETUP_CAPS } from "./pg-setup.js";

setDefaultTimeout(60_000);

// A transparent recording wrapper around the one port the reconciler executes through.
const realPort = runtime.mutationTransactionPort;
const executed: object[] = [];
mock.module("@rolebook/sharing/internal/transaction-runtime", () => ({
	...runtime,
	mutationTransactionPort(tenant: object) {
		const port = realPort(tenant);
		if (!port) return port;
		return Object.freeze({
			adapter: (type: string) => port.adapter(type),
			execute(command: never, hooks: never) {
				executed.push(hooks);
				return port.execute(command, hooks);
			},
		});
	},
}));

async function jobs(w: Fixture) {
	return w.query(`SELECT state FROM ${w.rec}job`);
}
async function actions(w: Fixture) {
	return w.query(`SELECT operation_id FROM ${w.rec}action WHERE operation_id='op'`);
}

for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);

	run(`${dialect} H1/H2/H3: approval only on the exact object handed to execute`, async () => {
		const plain = await fixture(dialect);
		const w = await fixture(dialect, { hosted: true });
		try {
			for (const f of [plain, w]) {
				await f.initialize();
				await f.seed("grantRole");
			}
			// Without a host the R18 path runs unchanged and nothing is approved.
			expect(await plain.gate.start(plain.request("start"))).toEqual({ status: "blocked" });
			expect(await plain.gate.step(plain.request("step"))).toEqual({ status: "progress" });
			expect(await plain.gate.finish(plain.request("finish"))).toEqual({ status: "retired" });
			expect(plain.approved).toEqual([]);

			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(w.approved).toEqual([]);
			executed.length = 0;
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
			expect(w.approved).toHaveLength(1);
			const [hooks] = w.approved;
			if (!hooks) throw Error();
			expect(executed).toHaveLength(1);
			expect(executed[0]).toBe(hooks);
			expect(Object.isFrozen(hooks)).toBe(true);
			expect(Object.isFrozen(hooks.deadline)).toBe(true);
			expect(Object.keys(hooks).sort()).toEqual(["beforeCommit", "deadline", "enter"]);
			expect(hooks.deadline.remainingMs()).toBeLessThanOrEqual(15000);
			// The spent object refuses reuse.
			expect(await hooks.beforeCommit({}, "2").catch((error: Error) => error)).toMatchObject({
				reason: "unproven",
			});
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "blocked" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "already_applied" });
			expect(w.approved).toHaveLength(1);
			// Both owners leave the same journal row.
			const row = `SELECT tenant_id,family,resource_id,namespace,native_key,operation_id,digest,actor,
 CAST(actor_generation AS text) AS ag,subject_id,CAST(subject_generation AS text) AS sg,incarnation,version,
 CAST(expected_revision AS text) AS er,kind,target,state,result_revision,event_id IS NOT NULL AS has_event,native_fingerprint
 FROM ${w.rec}action WHERE operation_id='op'`;
			const [mine] = await w.query(row.replace("native_key,", "").replace("digest,", ""));
			const [theirs] = await plain.query(row.replace("native_key,", "").replace("digest,", ""));
			expect({ ...mine, incarnation: 0 }).toEqual({ ...theirs, incarnation: 0 });
		} finally {
			await plain.close();
			await w.close();
		}
	});

	run(`${dialect} H4: a refused approval aborts the step before any effect`, async () => {
		const marker = new Error("not approved");
		const w = await fixture(dialect, {
			hosted: true,
			approve() {
				throw marker;
			},
		});
		try {
			await w.initialize();
			await w.seed("grantRole");
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await w.gate.step(w.request("step")).catch((error: Error) => error)).toBe(marker);
			expect(await actions(w)).toEqual([]);
			expect(await jobs(w)).toEqual([{ state: "pending" }]);
			expect(
				await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
			).toHaveLength(1);
		} finally {
			await w.close();
		}
	});

	run(`${dialect} H5/H6: only a plain, exact host with a trusted connection`, async () => {
		const w = await fixture(dialect, { hosted: true });
		const other =
			dialect === "postgres" ? undefined : await fixture("postgres").catch(() => undefined);
		try {
			const { c, seal, issuer, sharing, executor } = w;
			const host = w.host as ReconcilerHost;
			const build = (h: unknown) =>
				createMembershipReconciler(c, seal, issuer, sharing, executor, h as ReconcilerHost);
			const accessor = { connection: host.connection } as Record<string, unknown>;
			Object.defineProperty(accessor, "approve", { get: () => host.approve, enumerable: true });
			const foreignPool = new pg.Pool({ connectionString: "postgres://127.0.0.1:1/none" });
			const pipelining = Object.assign(Object.create(pg.Pool.prototype), {
				connect: foreignPool.connect.bind(foreignPool),
				on: foreignPool.on.bind(foreignPool),
				options: { pipeline: true },
			});
			const sqliteDb = new Database(":memory:");
			for (const bad of [
				null,
				"host",
				new Proxy({ ...host }, {}),
				{ ...host, extra: 1 },
				{ approve: host.approve },
				{ approve: host.approve, other: host.connection },
				accessor,
				{ approve: "fn", connection: host.connection },
				{ approve: new Proxy(host.approve, {}), connection: host.connection },
				Object.assign(Object.create({}), host),
				{ approve: host.approve, connection: {} },
				{ approve: host.approve, connection: new Proxy(host.connection, {}) },
				dialect === "postgres"
					? { approve: host.approve, connection: pipelining }
					: { approve: host.approve, connection: foreignPool },
				dialect === "postgres"
					? { approve: host.approve, connection: sqliteDb }
					: { approve: host.approve, connection: null },
			])
				expect(() => build(bad)).toThrow(TypeError);
			if (dialect === "sqlite")
				expect(() =>
					build({ approve: host.approve, connection: sqliteDb, extra: undefined }),
				).toThrow(TypeError);
			// A null-prototype host is plain.
			expect(() =>
				build(Object.assign(Object.create(null), { approve() {}, connection: host.connection })),
			).not.toThrow();
			await foreignPool.end();
			sqliteDb.close();

			// The approval is read once: replacing it later changes nothing.
			const calls: string[] = [];
			const mutable: { approve: (h: ReconcilerHooks) => void; connection: unknown } = {
				approve: () => calls.push("original"),
				connection: host.connection,
			};
			const gate = build(mutable);
			mutable.approve = () => calls.push("replaced");
			await w.initialize();
			await w.seed("grantRole");
			expect(await gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await gate.step(w.request("step"))).toEqual({ status: "progress" });
			expect(calls).toEqual(["original"]);
		} finally {
			await other?.close();
			await w.close();
		}
	});

	run(`${dialect} T7: a host connection violating the sealed layout writes nothing`, async () => {
		const w = await fixture(dialect, { hosted: true });
		let bad: Database | pg.Pool | undefined;
		try {
			if (w.pool) {
				const url = new URL(String(w.pool.options.connectionString));
				bad = new pg.Pool({
					connectionString: url.toString(),
					// Bare catalog names no longer resolve to the sealed relations.
					options: "-c search_path=pg_catalog",
					max: 2,
				});
			} else {
				bad = new Database(w.filename);
				bad.exec("PRAGMA busy_timeout=50");
			}
			const gate = createMembershipReconciler(w.c, w.seal, w.issuer, w.sharing, w.executor, {
				approve() {},
				connection: bad as never,
			});
			expect(await gate.start(w.request("start"))).toEqual({
				status: "refused",
				reason: "unproven",
			});
			expect(await jobs(w)).toEqual([]);
		} finally {
			if (bad instanceof Database) bad.close();
			else await bad?.end();
			await w.close();
		}
	});
}

test("sqlite T2: hosted planning holds the database write lock for its whole body", async () => {
	const w = await fixture("sqlite", { hosted: true });
	const other = new Database(w.filename);
	try {
		other.exec("PRAGMA busy_timeout=0");
		const db = w.hostDb as Database;
		const prepare = db.prepare.bind(db);
		const busy: unknown[] = [];
		db.prepare = ((sql: string) => {
			if (sql.startsWith("INSERT") && sql.includes("rblm_rec_job")) {
				try {
					other.prepare("BEGIN IMMEDIATE").run();
					other.prepare("ROLLBACK").run();
				} catch (error) {
					busy.push((error as { code?: unknown }).code);
				}
			}
			return prepare(sql);
		}) as typeof db.prepare;
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(busy).toEqual(["SQLITE_BUSY"]);
		expect(other.inTransaction).toBe(false);
	} finally {
		other.close();
		await w.close();
	}
});

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres T2: hosted planning runs SERIALIZABLE READ WRITE and commits on return",
	async () => {
		const w = await fixture("postgres", { hosted: true });
		try {
			const pool = w.pool as pg.Pool;
			const log = new Map<object, string[]>();
			pool.on("acquire", (client) => {
				if (log.has(client)) return;
				const statements: string[] = [];
				log.set(client, statements);
				const query = client.query.bind(client);
				client.query = ((...args: unknown[]) => {
					const sql = args[0];
					statements.push(typeof sql === "string" ? sql : String((sql as { text?: string }).text));
					return Reflect.apply(query, client, args);
				}) as typeof client.query;
			});
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			const owner = [...log.values()].find((s) => s.some((q) => q.includes("rblm_rec_job")));
			if (!owner) throw Error();
			const begin = owner.indexOf("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
			expect(begin).toBeGreaterThanOrEqual(0);
			expect(owner.slice(begin + 1, begin + 3)).toEqual([
				"SHOW transaction_isolation",
				"SHOW transaction_read_only",
			]);
			expect(owner.at(-1)).toBe("COMMIT");
			const barrier = owner.findIndex(
				(q) => q.includes("ctl_tenant_writer_barrier") && q.startsWith("UPDATE"),
			);
			expect(barrier).toBeGreaterThan(begin);
			expect(owner.slice(begin, barrier).some((q) => q.startsWith("SET LOCAL lock_timeout"))).toBe(
				true,
			);
		} finally {
			await w.close();
		}
	},
);

for (const dialect of ["sqlite", "postgres"] as const)
	test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb)(
		`${dialect} T3: the tenant barrier serializes hosted planning and adapter mutations in both orders`,
		async () => {
			let release: (() => void) | undefined;
			let paused: (() => void) | undefined;
			let hold = false;
			let deny = false;
			// The paused mutation holds the writer, then is refused: it leaves no native record.
			const w = await fixture(dialect, {
				hosted: true,
				eligible: () => {
					const allowed = !deny;
					deny = false;
					return allowed;
				},
				pause: (subjects) =>
					hold && subjects.some((subject) => subject.id === "ben")
						? new Promise<void>((resolve) => {
								deny = true;
								release = resolve;
								paused?.();
							})
						: Promise.resolve(),
			});
			try {
				await w.initialize();
				const tenant = w.sharing.forTenant({ tenantId: "t", actor: { type: "user", id: "boss" } });
				const grant = (id: string) =>
					tenant.execute({
						kind: "grantRole",
						resource: { type: "item", id: "r" },
						subject: { type: "user", id },
						role: "viewer",
						idempotencyKey: `grant-${id}`,
					});
				// Order 1: an adapter mutation inside its transaction blocks a hosted start.
				hold = true;
				const inside = new Promise<void>((resolve) => {
					paused = resolve;
				});
				const mutation = grant("ben");
				await inside;
				hold = false;
				let started = false;
				const start = w.gate.start(w.request("start")).then((r) => {
					started = true;
					return r;
				});
				await Bun.sleep(300);
				expect(started).toBe(false);
				release?.();
				expect(await mutation).toMatchObject({ ok: false });
				expect(await start).toEqual({ status: "blocked" });

				// Order 2: a hosted finish holding the barrier blocks an adapter mutation.
				const revoke = () =>
					tenant.execute({
						kind: "revokeMember",
						resource: { type: "item", id: "r" },
						subject: { type: "user", id: "ben" },
						idempotencyKey: "revoke-ben",
					});
				if (w.pool) {
					let open: (() => void) | undefined;
					const opened = new Promise<void>((resolve) => {
						open = resolve;
					});
					let reached: (() => void) | undefined;
					const atBarrier = new Promise<void>((resolve) => {
						reached = resolve;
					});
					const seen = new WeakSet<object>();
					w.pool.on("acquire", (client) => {
						if (seen.has(client)) return;
						seen.add(client);
						const query = client.query.bind(client);
						client.query = (async (...args: unknown[]) => {
							const sql = typeof args[0] === "string" ? args[0] : "";
							if (sql.startsWith("UPDATE") && sql.includes("rblm_rec_job")) {
								reached?.();
								await opened;
							}
							return Reflect.apply(query, client, args);
						}) as typeof client.query;
					});
					const finish = w.gate.finish(w.request("finish"));
					await atBarrier;
					let applied = false;
					const second = revoke().then((r) => {
						applied = true;
						return r;
					});
					await Bun.sleep(300);
					expect(applied).toBe(false);
					open?.();
					expect(await finish).toEqual({ status: "retired" });
					await second;
				} else {
					const db = w.hostDb as Database;
					const prepare = db.prepare.bind(db);
					const other = new Database(w.filename);
					other.exec("PRAGMA busy_timeout=0");
					const codes: unknown[] = [];
					db.prepare = ((sql: string) => {
						if (sql.startsWith("UPDATE") && sql.includes("rblm_rec_job"))
							try {
								other.prepare("BEGIN IMMEDIATE").run();
							} catch (error) {
								codes.push((error as { code?: unknown }).code);
							}
						return prepare(sql);
					}) as typeof db.prepare;
					expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
					expect(codes).toEqual(["SQLITE_BUSY"]);
					expect(other.inTransaction).toBe(false);
					other.close();
					await revoke();
				}
			} finally {
				release?.();
				await w.close();
			}
		},
		20000,
	);

test("sqlite T8: hosted start inside the caller's own Sharing transaction is refused with no write", async () => {
	const w = await fixture("sqlite", { hosted: true });
	try {
		const gate = bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, 250, w.host);
		const adapter = w.adapters.get("item");
		if (!adapter) throw Error();
		let outcome: unknown;
		await adapter
			.withLifecycleTransaction(async () => {
				outcome = await gate.start(w.request("start")).catch((error: Error) => error);
			})
			.catch(() => undefined);
		// The file identity probe already refuses inside the executor's open transaction.
		expect(String(outcome)).toContain("transaction open");
		expect(await jobs(w)).toEqual([]);
	} finally {
		await w.close();
	}
});

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres T8: hosted start behind a held barrier ends at its lock timeout with no write",
	async () => {
		const w = await fixture("postgres", { hosted: true });
		const pool = w.pool as pg.Pool;
		const held = await pool.connect();
		try {
			const gate = bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, 400, w.host);
			await w.initialize();
			await held.query("BEGIN");
			expect(
				(
					await held.query(
						"SELECT 1 FROM ctl.ctl_tenant_writer_barrier WHERE tenant_id='t' FOR SHARE",
					)
				).rows,
			).toHaveLength(1);
			const started = performance.now();
			const outcome = await gate.start(w.request("start")).then(
				(r) => r,
				(error: { code?: unknown }) => error.code,
			);
			expect(["55P03", "57014"]).toContain(outcome as string);
			expect(performance.now() - started).toBeLessThan(3000);
			await held.query("ROLLBACK");
			expect(await jobs(w)).toEqual([]);
		} finally {
			held.release();
			await w.close();
		}
	},
);

test("sqlite T6: enter refuses a mutation transaction on another file than planning", async () => {
	const results: unknown[] = [];
	const w: Fixture = await fixture("sqlite", {
		hosted: true,
		async approve(hooks: ReconcilerHooks) {
			const fake = {
				executor: w?.executor,
				dialect: "sqlite",
				async query() {
					return { rows: [{ seq: 0, name: "main", file: "/elsewhere.db" }] };
				},
			};
			results.push(await hooks.enter(fake).catch((error: { reason?: unknown }) => error.reason));
		},
	} as never);
	try {
		await w.initialize();
		await w.seed("grantRole");
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
		expect(results).toEqual(["unsupported"]);
	} finally {
		await w.close();
	}
});

test("sqlite T6: a host connection on a byte copy cannot certify the live file", async () => {
	const w = await fixture("sqlite", { hosted: true });
	const copy = `${w.filename}.copy`;
	let replica: Database | undefined;
	try {
		await w.initialize();
		await w.seed("grantRole");
		(w.hostDb as Database).exec("PRAGMA wal_checkpoint(TRUNCATE)");
		copyFileSync(w.filename, copy);
		replica = new Database(copy);
		replica.exec(
			"PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=0",
		);
		const gate = createMembershipReconciler(w.c, w.seal, w.issuer, w.sharing, w.executor, {
			approve() {},
			connection: replica as never,
		});
		expect(await gate.start(w.request("start")).catch((error: Error) => error)).toMatchObject({
			reason: "dependency_unavailable",
		});
		expect(await jobs(w)).toEqual([]);
		expect(replica.prepare("SELECT count(*) AS n FROM rblm_rec_job").get()).toEqual({ n: 0 });
	} finally {
		replica?.close();
		await w.close();
	}
});
