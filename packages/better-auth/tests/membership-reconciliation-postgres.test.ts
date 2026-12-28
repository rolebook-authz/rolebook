import { afterAll, expect, test } from "bun:test";
import { mutationTransactionPort } from "@rolebook/sharing/internal/transaction-runtime";
import pg from "pg";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { bindReconciliation } from "../src/membership-reconciliation-actions.js";
import {
	createActionJournal,
	type JournalEntry,
	type JournalStatement,
} from "../src/membership-reconciliation-journal.js";
import { one, Refusal, session } from "../src/membership-reconciliation-layout.js";
import { postgresLayout, withPinnedSearchPath } from "../src/membership-reconciliation-postgres.js";
import { turnsOf } from "../src/membership-turns.js";
import { fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, requireSetupCapabilities, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);
requireSetupCapabilities("membership reconciliation");
test.skipIf(!SETUP_CAPS.createdb)("PostgreSQL retirement", async () => {
	const w = await fixture("postgres");
	try {
		const { gate, request } = w;
		expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
		expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres shared writer waits, ordered locks, independent committed effects",
	async () => {
		const w = await fixture("postgres", { families: 2, twoTenants: true });
		const pool = w.pool;
		if (!pool) throw Error();
		const held = await pool.connect();
		try {
			await w.initialize();
			await w.seed("grantRole");
			await w.initialize("other", "item1");
			await w.seed("issueInvitation", "other", "item1");
			await w.initialize("r", "item", "u");
			await w.seed("grantRole", "r", "item", "u");
			const statements: string[] = [];
			const seen = new WeakSet<object>();
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const run = client.query.bind(client);
				client.query = ((...args: unknown[]) => {
					const sql = args[0];
					statements.push(typeof sql === "string" ? sql : String((sql as { text: string }).text));
					return Reflect.apply(run, client, args);
				}) as typeof client.query;
			});
			await held.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			const blocker = (
				await held.query(
					"SELECT pg_backend_pid() AS pid FROM ctl.ctl_tenant_writer_barrier WHERE tenant_id='t' FOR SHARE",
				)
			).rows[0].pid;
			const started = w.gate.start(w.request("start"));
			const deadline = performance.now() + 4000;
			let waiting = false;
			while (!waiting && performance.now() < deadline) {
				waiting =
					(
						await held.query(
							"SELECT 1 FROM pg_catalog.pg_locks WHERE NOT granted AND locktype='transactionid' AND $1=ANY(pg_blocking_pids(pid))",
							[blocker],
						)
					).rows.length > 0;
			}
			await held.query("COMMIT");
			expect(await started).toEqual({ status: "blocked" });
			expect(waiting).toBe(true);
			const locks = statements.filter((s) =>
				/FOR (SHARE|UPDATE)|UPDATE .*tenant_writer_barrier/i.test(s),
			);
			expect(locks[0]).toContain("UPDATE");
			expect(locks.some((s) => s.includes("rolebook_owner"))).toBe(false);
			expect(locks.filter((s) => s.includes("tenant_writer_barrier"))).toHaveLength(1);
			statements.length = 0;
			for (let i = 0; i < 2; i++)
				expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
			const prefix = statements.filter((s) => s.includes("FOR UPDATE OF r"));
			expect(prefix[0]).toContain('"res"."items"');
			expect(prefix[1]).toContain("rolebook_owner");
			expect(prefix[2]).toContain("rolebook_member");
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			expect(await w.query("SELECT tenant_id FROM rb_item_rolebook_member")).toEqual([
				{ tenant_id: "u" },
			]);
			expect(
				await w.query(
					"SELECT actor_id,action,delivery_xid IS NOT NULL AS positioned FROM rb_item_rolebook_audit WHERE action='member.revoked'",
				),
			).toEqual([{ actor_id: "boss", action: "member.revoked", positioned: true }]);
			expect(
				await w.query(
					"SELECT state FROM rolebook_reconciliation.rblm_rec_action WHERE operation_id='op'",
				),
			).toEqual([{ state: "committed" }, { state: "committed" }]);
		} finally {
			await held.query("ROLLBACK");
			held.release();
			await w.close();
		}
	},
	20000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"attempt rollback, serialization/deadlock retries and lost acknowledgements keep the exact proposal",
	async () => {
		const w = await fixture("postgres", { single: true, account: true });
		const pool = w.pool;
		if (!pool) throw Error();
		try {
			await w.initialize();
			await w.seed("grantRole");
			const seen = new WeakSet<object>();
			const attempts: string[] = [];
			let fault = "40001";
			let lost = false;
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const run = client.query.bind(client);
				client.query = ((...args: unknown[]) => {
					const text =
						typeof args[0] === "string" ? args[0] : String((args[0] as { text: string }).text);
					const result = Reflect.apply(run, client, args) as Promise<unknown>;
					if (text.includes("INSERT INTO") && text.includes("rblm_rec_job")) {
						attempts.push(JSON.stringify(args[1]));
						if (fault === "40001" || fault === "40P01") {
							const code = fault;
							fault = code === "40001" ? "40P01" : "block-ack";
							return result.then(() => {
								throw Object.assign(Error("retry"), { code });
							});
						}
					}
					if (
						text.startsWith("INSERT INTO") &&
						text.includes("rblm_rec_action") &&
						fault === "completion"
					) {
						fault = "";
						return result.then(() => {
							throw Error("completion");
						});
					}
					if (
						fault === "block-ack" &&
						text.startsWith("INSERT INTO") &&
						text.includes("rblm_rec_job")
					)
						lost = true;
					if (
						fault === "effect-ack" &&
						text.startsWith("INSERT INTO") &&
						text.includes("rblm_rec_action")
					)
						lost = true;
					if (text.startsWith("UPDATE") && text.includes("rblm_rec_job") && fault === "ack")
						lost = true;
					if (text === "COMMIT" && lost) {
						lost = false;
						fault = "";
						return result.then(() => {
							throw Error("lost acknowledgement");
						});
					}
					return result;
				}) as typeof client.query;
			});
			const { gate, request, query } = w;
			await expect(gate.start(request("start"))).rejects.toThrow();
			expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
			expect(attempts.length).toBe(3);
			expect(new Set(attempts).size).toBe(1);
			fault = "completion";
			await expect(gate.step(request("step"))).rejects.toThrow();
			expect(fault).toBe("");
			expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
				{ subject_id: "alice" },
			]);
			expect(
				await query("SELECT event_id FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
			).toEqual([]);
			expect(
				await query(
					"SELECT * FROM rolebook_reconciliation.rblm_rec_action WHERE operation_id='op'",
				),
			).toEqual([]);
			fault = "effect-ack";
			await expect(gate.step(request("step"))).rejects.toThrow();
			expect(fault).toBe("");
			expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
			await query("DELETE FROM rb_item_rolebook_idempotency WHERE idempotency_key LIKE 'rec_%'");
			expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
			expect(
				await query("SELECT actor_id FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
			).toEqual([{ actor_id: "boss" }]);
			fault = "ack";
			await expect(gate.finish(request("finish"))).rejects.toThrow();
			expect(await gate.finish(request("finish"))).toEqual({ status: "already_applied" });
			expect(await query("SELECT state FROM app.rb_binding WHERE subject_id='alice'")).toEqual([
				{ state: "retired" },
			]);
		} finally {
			await w.close();
		}
	},
	20000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"origin epoch change and competing removals fail closed",
	async () => {
		const w = await fixture("postgres");
		try {
			const { gate, query, request } = w;
			const results = await Promise.all([
				gate.start(request("start")),
				gate.start(request("start", { operationId: "other" })),
			]);
			expect(results.map((r) => r.status).sort()).toEqual(["blocked", "refused"]);
			expect(await query("SELECT state FROM rolebook_reconciliation.rblm_rec_job")).toEqual([
				{ state: "pending" },
			]);
			await query("UPDATE rolebook_access_delivery_origin SET epoch=2");
			expect(await gate.finish(request("finish"))).toMatchObject({ reason: "unproven" });
			expect(await query("SELECT state FROM app.rb_binding WHERE subject_id='alice'")).toEqual([
				{ state: "reconciling" },
			]);
		} finally {
			await w.close();
		}
	},
	15000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"64 registered PostgreSQL families, exact seal and disjoint authority triggers",
	async () => {
		const w = await fixture("postgres", { families: 64 });
		try {
			expect(w.c.catalog.families).toHaveLength(64);
			const { gate, query, request } = w;
			expect(
				await query(
					"SELECT count(*)::text AS n FROM pg_tables WHERE schemaname='rolebook_reconciliation'",
				),
			).toEqual([{ n: "9" }]);
			await expect(query("TRUNCATE rolebook_reconciliation.rblm_rec_history")).rejects.toThrow();
			await expect(
				query("UPDATE rolebook_reconciliation.rblm_rec_arming SET initial_count=0"),
			).rejects.toThrow();
			expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
			expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
		} finally {
			await w.close();
		}
	},
	90000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"expiry seal after journal completion rolls back the effect and receipt",
	async () => {
		const w = await fixture("postgres");
		const pool = w.pool;
		if (!pool) throw Error();
		try {
			await w.initialize();
			await w.seed("grantRole", "r", "item", "t", false, "manager");
			await w.seed("grantRole", "r", "item", "t", true);
			await w.query(
				"UPDATE rb_item_rolebook_member SET expires_at=clock_timestamp()+interval '1 hour' WHERE subject_id='alice'",
			);
			const { gate, request, query } = w;
			const target = { subjectId: "ben", oldM: "m-ben", operationId: "ben-leaving" };
			expect(await gate.start(request("start", target))).toEqual({ status: "blocked" });
			let completed = false,
				sealed = false;
			const seen = new WeakSet<object>();
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const run = client.query.bind(client);
				client.query = ((...args: unknown[]) => {
					const sql =
						typeof args[0] === "string" ? args[0] : String((args[0] as { text: string }).text);
					const result = Reflect.apply(run, client, args) as Promise<unknown>;
					if (sql.startsWith("INSERT INTO") && sql.includes("rblm_rec_action")) completed = true;
					if (completed && sql.includes("AS live") && sql.includes("timestamptz")) {
						sealed = true;
						return result.then(() => ({ rows: [{ live: false }], rowCount: 1 }));
					}
					return result;
				}) as typeof client.query;
			});
			expect(await gate.step(request("step", { ...target, actor: "alice" }))).toMatchObject({
				status: "refused",
			});
			expect([completed, sealed]).toEqual([true, true]);
			expect(
				await query("SELECT subject_id FROM rb_item_rolebook_member ORDER BY subject_id"),
			).toEqual([{ subject_id: "alice" }, { subject_id: "ben" }]);
			expect(
				await query("SELECT event_id FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
			).toEqual([]);
			expect(
				await query(
					"SELECT * FROM rolebook_reconciliation.rblm_rec_action WHERE operation_id='ben-leaving'",
				),
			).toEqual([]);
			expect(await gate.step(request("step", target))).toEqual({ status: "progress" });
			expect(await gate.finish(request("finish", target))).toEqual({ status: "retired" });
		} finally {
			await w.close();
		}
	},
	20000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL bounds metadata lock waits inside the database",
	async () => {
		const w = await fixture("postgres");
		const held = await w.pool?.connect();
		if (!held) throw Error();
		try {
			await w.initialize();
			await held.query("BEGIN");
			expect(
				(
					await held.query(
						"SELECT 1 FROM ctl.ctl_tenant_writer_barrier WHERE tenant_id='t' FOR UPDATE",
					)
				).rowCount,
			).toBe(1);
			const short = bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, 250);
			const started = performance.now();
			// Release even if a regression removes both server-side timeouts.
			const fallback = setTimeout(() => {
				void held.query("ROLLBACK");
			}, 3000);
			try {
				expect(await short.start(w.request("start"))).toEqual({
					status: "refused",
					reason: "busy",
				});
				expect(performance.now() - started).toBeLessThan(2000);
			} finally {
				clearTimeout(fallback);
			}
			expect(await w.query(`SELECT * FROM ${w.rec}job`)).toEqual([]);
			await held.query("ROLLBACK");
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		} finally {
			await held.query("ROLLBACK");
			held.release();
			await w.close();
		}
	},
	10000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL refuses a renamed internal FK trigger in the second family",
	async () => {
		const w = await fixture("postgres", { families: 2 });
		try {
			const [trigger] =
				await w.query(`SELECT format('ALTER TRIGGER %I ON rolebook.rb_item1_rolebook_member RENAME TO renamed_fk', t.tgname) AS ddl
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_constraint k ON k.oid=t.tgconstraint
 WHERE t.tgrelid='rolebook.rb_item1_rolebook_member'::regclass AND t.tgisinternal AND k.contype='f'
 ORDER BY t.oid LIMIT 1`);
			if (typeof trigger?.ddl !== "string") throw Error("Missing internal FK trigger");
			await w.query(trigger.ddl);
			expect(await w.gate.start(w.request("start"))).toEqual({
				status: "refused",
				reason: "unproven",
			});
			expect(await w.query(`SELECT 1 FROM ${w.rec}job`)).toEqual([]);
		} finally {
			await w.close();
		}
	},
);

// Only the fixture DDL needs a superuser. The gate still runs as the contract role.
const adminUrl = process.env.ROLEBOOK_POSTGRES_ADMIN_URL?.trim();
test.skipIf(!SETUP_CAPS.createdb || !adminUrl)(
	"PostgreSQL refuses disabled internal FK triggers on a Sharing table",
	async () => {
		const w = await fixture("postgres");
		try {
			const [row] = await w.query("SELECT current_database() AS db");
			const url = new URL(String(adminUrl));
			url.pathname = `/${row?.db}`;
			const admin = new pg.Client({ connectionString: url.toString() });
			await admin.connect();
			try {
				await admin.query("ALTER TABLE rolebook.rb_item_rolebook_member DISABLE TRIGGER ALL");
			} finally {
				await admin.end();
			}
			expect(
				await w.query(`SELECT 1 FROM pg_catalog.pg_trigger
 WHERE tgrelid='rolebook.rb_item_rolebook_member'::regclass AND tgisinternal AND tgenabled='D'`),
			).not.toHaveLength(0);
			expect(await w.gate.start(w.request("start"))).toEqual({
				status: "refused",
				reason: "unproven",
			});
			expect(await w.query(`SELECT 1 FROM ${w.rec}job`)).toEqual([]);
		} finally {
			await w.close();
		}
	},
);

test.skipIf(!SETUP_CAPS.createdb)("PostgreSQL accepts unrelated foreign keys", async () => {
	const w = await fixture("postgres");
	try {
		await w.query("CREATE TABLE app.unrelated_parent (id int PRIMARY KEY)");
		await w.query("CREATE TABLE app.unrelated_child (id int REFERENCES app.unrelated_parent)");
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL accepts unrelated inheritance and another session’s temporary anchor",
	async () => {
		const w = await fixture("postgres");
		const other = await w.pool?.connect();
		if (!other) throw Error();
		try {
			await other.query("CREATE TEMP TABLE rblm_deployment_anchor (x int)");
			await w.query("CREATE TABLE app.unrelated_parent (x int)");
			await w.query("CREATE TABLE app.unrelated_child () INHERITS (app.unrelated_parent)");
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		} finally {
			other.release();
			await w.close();
		}
	},
);

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL reads trigger definitions from the pinned catalog",
	async () => {
		const w = await fixture("postgres");
		try {
			await w.query(`CREATE TABLE app.saved_triggers AS
 SELECT oid,pg_catalog.pg_get_triggerdef(oid) AS definition FROM pg_catalog.pg_trigger`);
			await w.query(`CREATE FUNCTION rolebook.pg_get_triggerdef(oid) RETURNS text LANGUAGE sql
 AS $$ SELECT definition FROM app.saved_triggers WHERE oid=$1 $$`);
			await w.query(`CREATE OR REPLACE TRIGGER rblm_rec_guard BEFORE TRUNCATE ON ${w.rec}history
 FOR EACH STATEMENT EXECUTE FUNCTION rolebook_reconciliation.rblm_rec_guard()`);
			expect(
				await w.query(`SELECT pg_get_triggerdef(oid) <> pg_catalog.pg_get_triggerdef(oid) AS shadowed
 FROM pg_catalog.pg_trigger WHERE tgrelid='${w.rec}history'::regclass AND tgname='rblm_rec_guard'`),
			).toEqual([{ shadowed: true }]);
			expect(await w.gate.start(w.request("start"))).toEqual({
				status: "refused",
				reason: "unproven",
			});
			expect(await w.query(`SELECT 1 FROM ${w.rec}job`)).toEqual([]);
		} finally {
			await w.close();
		}
	},
);

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL restores the caller's path without masking an aborted transaction",
	async () => {
		const w = await fixture("postgres");
		try {
			await w.offline(async (q) => {
				await q("SET LOCAL search_path = rolebook, app, pg_catalog", []);
				expect(await postgresLayout(session(w.c, q), true)).toBe(w.seal.layout);
				expect(await q("SHOW search_path", [])).toEqual([
					{ search_path: "rolebook, app, pg_catalog" },
				]);
			});
			let attemptedRestore = false;
			await expect(
				w.offline((q) =>
					postgresLayout(
						session(w.c, async (text, values) => {
							if (text.includes("pg_catalog.json_build_array"))
								return q("DO $$ BEGIN RAISE EXCEPTION 'retry' USING ERRCODE='40001'; END $$", []);
							if (text.includes("AS restored")) attemptedRestore = true;
							return q(text, values);
						}),
						true,
					),
				),
			).rejects.toMatchObject({ code: "40001" });
			expect(attemptedRestore).toBe(true);
		} finally {
			await w.close();
		}
	},
);

// Mirrors the bound transaction's statement admission: no transaction control, session
// configuration or embedded statement separator.
function boundStatement(text: string) {
	let i = 0;
	for (;;) {
		while (i < text.length && (/\s/.test(text[i] as string) || text[i] === ";")) i++;
		if (text.startsWith("--", i)) {
			const end = text.indexOf("\n", i);
			i = end < 0 ? text.length : end + 1;
		} else if (text.startsWith("/*", i)) {
			let depth = 0;
			do {
				if (text.startsWith("/*", i)) {
					depth++;
					i += 2;
				} else if (text.startsWith("*/", i)) {
					depth--;
					i += 2;
				} else if (i >= text.length) return false;
				else i++;
			} while (depth > 0);
		} else break;
	}
	const rest = text.slice(i);
	return (
		!/^(?:begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard)\b/i.test(
			rest,
		) && !rest.includes(";")
	);
}

test("the bound-statement mirror rejects control and configuration statements", () => {
	for (const text of [
		"SET LOCAL search_path = pg_catalog, pg_temp",
		"  ; -- note\n /* a /* nested */ b */ reset all",
		"Begin",
		"SELECT 1; SELECT 2",
		"/* unterminated",
	])
		expect([text, boundStatement(text)]).toEqual([text, false]);
	for (const text of [
		"SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true) AS pinned",
		"-- c\n/* x */ SELECT settings FROM t",
		";",
	])
		expect([text, boundStatement(text)]).toEqual([text, true]);
});

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL pins and restores search_path with bound statements only",
	async () => {
		const w = await fixture("postgres", { hosted: true });
		const pool = w.pool;
		if (!pool) throw Error();
		try {
			const rejected: string[] = [];
			const show = async (q: InspectionQuery) =>
				String(one(await q("SHOW search_path", [])).search_path);
			// Direct calls in a transaction whose caller chose its own path.
			await w.offline(async (q) => {
				const guarded: typeof q = async (text, values) => {
					if (!boundStatement(text)) rejected.push(text);
					return q(text, values);
				};
				await q("SET LOCAL search_path = rolebook, app, pg_catalog", []);
				const s = session(w.c, guarded);
				expect(await withPinnedSearchPath(s, () => show(q))).toBe("pg_catalog, pg_temp");
				expect(await show(q)).toBe("rolebook, app, pg_catalog");
				let inside = "";
				const failed = await withPinnedSearchPath(s, async () => {
					inside = await show(q);
					throw new Refusal("conflict");
				}).catch((error: unknown) => error);
				expect(failed).toBeInstanceOf(Refusal);
				expect(inside).toBe("pg_catalog, pg_temp");
				expect(await show(q)).toBe("rolebook, app, pg_catalog");
				expect(await postgresLayout(session(w.c, guarded), true)).toBe(w.seal.layout);
				expect(await show(q)).toBe("rolebook, app, pg_catalog");
			});
			expect(await w.query("SHOW search_path")).toEqual([{ search_path: "rolebook,pg_catalog" }]);

			// Every statement of Sharing's bound transactions: the journal's writes and the
			// reconciler's enter and beforeCommit hooks.
			const windows: { depth: number; inside: string; after?: string }[] = [];
			const seen = new WeakSet<object>();
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const run = client.query.bind(client) as (...args: unknown[]) => Promise<pg.QueryResult>;
				// The executor sets its own waits between BEGIN and its isolation check; a caller's
				// statements follow that check.
				let opened = false;
				let bound = false;
				const open: { depth: number; inside: string; after?: string }[] = [];
				const path = async () => String((await run("SHOW search_path")).rows[0]?.search_path);
				client.query = (async (...args: unknown[]) => {
					const text =
						typeof args[0] === "string" ? args[0] : String((args[0] as { text: string }).text);
					if (text === "BEGIN ISOLATION LEVEL SERIALIZABLE") opened = true;
					else if (/^(COMMIT|ROLLBACK)\b/.test(text)) {
						opened = false;
						bound = false;
					} else if (opened && text === "SHOW transaction_isolation") bound = true;
					else if (bound && !boundStatement(text)) rejected.push(text);
					const result = await Reflect.apply(run, client, args);
					if (bound && (text.includes("AS pinned") || text.includes("SET LOCAL search_path"))) {
						const window = { depth: open.length, inside: await path() };
						open.push(window);
						windows.push(window);
					} else if (bound && text.includes("AS restored")) {
						const window = open.pop();
						if (window) window.after = await path();
					}
					return result;
				}) as typeof client.query;
			});
			await w.initialize();
			const journal = createActionJournal(w.c, w.seal);
			const tenant = w.sharing.forTenant({ tenantId: "t", actor: { type: "user", id: "boss" } });
			const port = mutationTransactionPort(tenant);
			if (!port) throw Error();
			let entry: JournalEntry | undefined;
			const answer = await port.execute(
				{
					resource: { type: "item", id: "r" },
					kind: "grantRole",
					subject: { type: "user", id: "alice" },
					role: "viewer",
					idempotencyKey: "k-bound",
				} as never,
				{
					deadline: { remainingMs: () => 10000 },
					async enter() {},
					async beforeCommit(tx: { query: JournalStatement }) {
						const run: JournalStatement = async (sql, values) =>
							(await (tx.query(sql, values) as unknown as Promise<{ rows: [] }>)).rows;
						const [receipt] = await run(
							"SELECT idempotency_fingerprint AS f,CAST(resulting_sharing_revision AS text) AS rev FROM rb_item_rolebook_idempotency WHERE tenant_id=$1 AND idempotency_key=$2",
							["t", "k-bound"],
						);
						const [event] = await run(
							"SELECT event_id,incarnation_id FROM rb_item_rolebook_audit WHERE tenant_id=$1 AND idempotency_key=$2",
							["t", "k-bound"],
						);
						const revision = String(receipt?.rev);
						entry = {
							tenantId: "t",
							family: "item",
							resourceId: "r",
							namespace: "mutation",
							kind: "grantRole",
							nativeKey: "k-bound",
							nativeFingerprint: String(receipt?.f),
							incarnation: String(event?.incarnation_id),
							version: "v1",
							expectedRevision: String(BigInt(revision) - 1n),
							resultRevision: revision,
							eventId: String(event?.event_id),
							actor: "boss",
							actorGeneration: 1n,
							subject: "alice",
							subjectGeneration: 1n,
							target: "alice",
							participants: [
								{ role: "actor", subject: "boss", generation: 1n },
								{ role: "subject", subject: "alice", generation: 1n },
							],
						};
						await journal.complete(run, entry);
						await journal.verify(run, entry);
					},
				} as never,
			);
			expect(answer).toMatchObject({ ok: true, code: "APPLIED" });
			const journaled = windows.length;
			expect(journaled).toBe(2);
			await w.seed("issueInvitation");
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			for (let i = 0; i < 2; i++)
				expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "blocked" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			expect(
				await w.query(`SELECT kind FROM ${w.rec}action WHERE operation_id='op' ORDER BY kind`),
			).toEqual([{ kind: "revokeInvitation" }, { kind: "revokeMember" }]);
			expect(
				await w.query(`SELECT settlement IS NOT NULL AS settled FROM ${w.rec}invitation`),
			).toEqual([{ settled: true }]);
			// Each step: enter, beforeCommit, and inside it complete; revokeInvitation also settles.
			expect(windows.length - journaled).toBe(7);
			for (const window of windows) {
				expect(window.inside).toBe("pg_catalog, pg_temp");
				expect(window.after).toBe(window.depth ? "pg_catalog, pg_temp" : "rolebook,pg_catalog");
			}
			expect(rejected).toEqual([]);
		} finally {
			await w.close();
		}
	},
	30000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"PostgreSQL refuses a search_path pin that did not take effect",
	async () => {
		const w = await fixture("postgres");
		try {
			await w.offline(async (q) => {
				let worked = false;
				const failed = await withPinnedSearchPath(
					session(w.c, async (text, values) =>
						text.includes("AS pinned") ? [{ pinned: "public" }] : q(text, values),
					),
					async () => {
						worked = true;
					},
				).catch((error: unknown) => error);
				expect(failed).toMatchObject({ reason: "unproven" });
				expect(failed).toBeInstanceOf(Refusal);
				expect(worked).toBe(false);
				expect(await q("SHOW search_path", [])).toEqual([{ search_path: "rolebook,pg_catalog" }]);
			});
		} finally {
			await w.close();
		}
	},
);

test.skipIf(!SETUP_CAPS.createdb)(
	"caller equality cannot hide grants or redefine the pending index",
	async () => {
		const w = await fixture("postgres", {
			async beforeArm(q) {
				await q(
					`CREATE FUNCTION rolebook.eq(text,text) RETURNS boolean LANGUAGE sql IMMUTABLE
				AS $$ SELECT $1 OPERATOR(pg_catalog.=) $2 AND $2 OPERATOR(pg_catalog.<>) 'pending' AND $2 OPERATOR(pg_catalog.<>) 'user' $$`,
					[],
				);
				await q(
					"CREATE OPERATOR rolebook.= (LEFTARG=text, RIGHTARG=text, FUNCTION=rolebook.eq)",
					[],
				);
			},
		});
		try {
			expect(await w.query("SELECT 'user'::text = 'user'::text AS visible")).toEqual([
				{ visible: false },
			]);
			const [index] = await w.query(
				"SELECT pg_catalog.pg_get_indexdef('rolebook_reconciliation.rblm_rec_job_one_pending'::regclass) AS ddl",
			);
			expect(index?.ddl).toContain("OPERATOR(pg_catalog.=)");
			// Native Sharing seeds use row comparisons that require a btree equality operator.
			// Keep the same operator out of their path only while preparing the grant.
			await w.query("ALTER OPERATOR rolebook.= (text,text) SET SCHEMA app");
			await w.initialize();
			await w.seed("grantRole");
			await w.query("ALTER OPERATOR app.= (text,text) SET SCHEMA rolebook");
			expect(
				await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_type='user'"),
			).toEqual([]);
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({
				status: "refused",
				reason: "conflict",
			});
			expect(await w.query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
				{ subject_id: "alice" },
			]);
		} finally {
			await w.close();
		}
	},
);

for (const mutation of [
	"ALTER TABLE rolebook_membership.rblm_deployment_anchor RENAME CONSTRAINT rblm_anchor_one TO rblm_anchor_one_renamed",
	"ALTER FUNCTION rolebook_membership.rblm_anchor_refuse() PARALLEL SAFE",
	"ALTER FUNCTION rolebook_membership.rblm_anchor_refuse() STRICT",
	"ALTER TABLE rolebook_membership.rblm_deployment_anchor REPLICA IDENTITY FULL",
	"CREATE TABLE app.inbound (anchor smallint REFERENCES rolebook_membership.rblm_deployment_anchor(singleton))",
	"CREATE TABLE app.binding_ref (d text,t text,k text,s text, FOREIGN KEY (d,t,k,s) REFERENCES app.rb_binding(deployment_id,tenant_id,subject_type,subject_id))",
	"CREATE TABLE rolebook_membership.extra (x int)",
	"CREATE TABLE app.rblm_deployment_anchor (x int)",
	"CREATE TEMP TABLE rblm_deployment_anchor (x int)",
	"ALTER DEFAULT PRIVILEGES IN SCHEMA rolebook_membership GRANT SELECT ON TABLES TO PUBLIC",
	"ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC",
	"CREATE TABLE app.extra (x int); CREATE TRIGGER extra BEFORE DELETE ON app.extra FOR EACH STATEMENT EXECUTE FUNCTION rolebook_membership.rblm_anchor_refuse()",
	"CREATE OPERATOR rolebook_reconciliation.=== (LEFTARG=int, RIGHTARG=int, FUNCTION=pg_catalog.int4eq)",
	"CREATE FUNCTION rolebook_membership.extra() RETURNS int LANGUAGE sql AS 'SELECT 1'",
	"CREATE TYPE rolebook_membership.extra AS ENUM ('x')",
	'CREATE COLLATION rolebook_reconciliation.extra FROM pg_catalog."C"',

	"GRANT UPDATE (state) ON rolebook_reconciliation.rblm_rec_job TO PUBLIC",
	"GRANT UPDATE (state) ON app.rb_binding TO PUBLIC",
	"GRANT SELECT (deployment_id) ON rolebook_membership.rblm_deployment_anchor TO PUBLIC",
	"ALTER TABLE app.rb_binding ALTER COLUMN generation ADD GENERATED BY DEFAULT AS IDENTITY",
	"GRANT EXECUTE ON FUNCTION rolebook_reconciliation.rblm_rec_guard() TO PUBLIC",
	"CREATE RULE binding_rule AS ON INSERT TO app.rb_binding DO ALSO NOTHING",
	"CREATE RULE job_rule AS ON DELETE TO rolebook_reconciliation.rblm_rec_job DO INSTEAD NOTHING",
	"GRANT INSERT ON rolebook_reconciliation.rblm_rec_action TO PUBLIC",
	"CREATE TABLE app.child () INHERITS (app.member)",
	"CREATE POLICY member_policy ON app.member USING (true)",
	"GRANT USAGE ON SCHEMA rolebook_membership TO PUBLIC",
]) {
	test.skipIf(!SETUP_CAPS.createdb)(`PostgreSQL refuses post-arm drift: ${mutation}`, async () => {
		const w = await fixture("postgres");
		try {
			await w.query(mutation);
			expect(await w.gate.start(w.request("start"))).toEqual({
				status: "refused",
				reason: "unproven",
			});
			expect(await w.query(`SELECT 1 FROM ${w.rec}job`)).toEqual([]);
		} finally {
			await w.close();
		}
	});
}

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres T4: hosted planning retries 40001 and 40P01 within its budget",
	async () => {
		const w = await fixture("postgres", { hosted: true });
		try {
			const pool = w.pool;
			if (!pool) throw Error();
			const inject: unknown[] = [];
			let begins = 0;
			let delay = 0;
			const seen = new WeakSet<object>();
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const query = client.query.bind(client);
				client.query = (async (...args: unknown[]) => {
					const sql = typeof args[0] === "string" ? args[0] : "";
					if (sql.startsWith("BEGIN ISOLATION LEVEL SERIALIZABLE")) begins++;
					if (
						sql.startsWith("UPDATE") &&
						sql.includes("ctl_tenant_writer_barrier") &&
						inject.length
					) {
						if (delay) await Bun.sleep(delay);
						throw inject.shift();
					}
					return Reflect.apply(query, client, args);
				}) as typeof client.query;
			});
			const failure = (code: string, message = code) => Object.assign(new Error(message), { code });
			// A serialization failure, then a deadlock found on the cause chain: retried.
			inject.push(failure("40001"), new Error("wrapped", { cause: failure("40P01") }));
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(begins).toBe(3);
			expect(inject).toEqual([]);
			const brief = (budgetMs: number) =>
				bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, budgetMs, w.host);
			const busy = { status: "refused", reason: "busy" } as const;
			// Contention that outlasts the budget is a typed refusal, never the driver's error.
			inject.push(...Array.from({ length: 200 }, () => failure("40001")));
			begins = 0;
			expect(await brief(400).finish(w.request("finish"))).toEqual(busy);
			expect(begins).toBeGreaterThan(3);
			inject.length = 0;
			// So is a turn that does not come in time, before any connection is taken.
			let release = () => {};
			const turns = turnsOf(pool);
			const holder = turns.run(
				"t",
				() => 0,
				() =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			);
			begins = 0;
			expect(await brief(100).finish(w.request("finish"))).toEqual(busy);
			expect(begins).toBe(0);
			release();
			await holder;
			expect(turns.size).toBe(0);
			// Anything else, including a cyclic cause, is never retried.
			const cyclic: Error & { cause?: unknown } = new Error("cyclic");
			cyclic.cause = cyclic;
			for (const error of [failure("23505"), cyclic]) {
				inject.push(error);
				begins = 0;
				expect(await w.gate.finish(w.request("finish")).catch((e: Error) => e)).toBe(error);
				expect(begins).toBe(1);
			}
			// Without budget left no further attempt starts.
			inject.push(failure("40001", "slow"), failure("40001"));
			delay = 300;
			begins = 0;
			expect(await brief(250).finish(w.request("finish"))).toEqual(busy);
			expect(begins).toBe(1);
			inject.length = 0;
			delay = 0;
			expect(await w.query(`SELECT state FROM ${w.rec}job`)).toEqual([{ state: "pending" }]);
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		} finally {
			await w.close();
		}
	},
	20000,
);

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres: a server timeout is busy only once the budget is spent and nothing was committed",
	async () => {
		const w = await fixture("postgres", { hosted: true });
		try {
			const pool = w.pool;
			if (!pool) throw Error();
			let fail: { code: string; at: "statement" | "COMMIT"; rollback: boolean } | undefined;
			let delay = 0;
			const seen = new WeakSet<object>();
			pool.on("acquire", (client) => {
				if (seen.has(client)) return;
				seen.add(client);
				const run = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
				client.query = (async (...args: unknown[]) => {
					const sql = typeof args[0] === "string" ? args[0] : "";
					if (sql === "ROLLBACK" && fail && !fail.rollback) throw Error("connection ended");
					const answer = await run(...args);
					if (
						fail &&
						(fail.at === "COMMIT"
							? sql === "COMMIT"
							: sql.startsWith("UPDATE") && sql.includes("ctl_tenant_writer_barrier"))
					) {
						await Bun.sleep(delay);
						throw Object.assign(Error(fail.code), { code: fail.code });
					}
					return answer;
				}) as typeof client.query;
			});
			const start = (budgetMs: number) =>
				bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, budgetMs, w.host)
					.start(w.request("start"))
					.catch((error: { code?: unknown }) => error.code);
			const busy = { status: "refused", reason: "busy" };
			const at = "statement";
			for (const code of ["57014", "55P03", "25P04"]) {
				// The budget is spent and the server confirmed the rollback.
				delay = 200;
				fail = { code, at, rollback: true };
				expect([code, await start(150)]).toEqual([code, busy]);
				// Budget is left, so another limit or an operator ended the statement.
				delay = 0;
				expect([code, await start(5_000)]).toEqual([code, code]);
				// No rollback was confirmed. Only `transaction_timeout` proves the session ended.
				delay = 200;
				fail = { code, at, rollback: false };
				expect([code, await start(150)]).toEqual([code, code === "25P04" ? busy : code]);
			}
			expect(await w.query(`SELECT 1 FROM ${w.rec}job`)).toEqual([]);
			// The answer to a COMMIT was lost: the transaction did commit, so it is never `busy`.
			fail = { code: "25P04", at: "COMMIT", rollback: false };
			expect(await start(400)).toBe("25P04");
			fail = undefined;
			expect(await w.query(`SELECT state FROM ${w.rec}job`)).toEqual([{ state: "pending" }]);
		} finally {
			await w.close();
		}
	},
	20_000,
);

for (const hosted of [true, false])
	test.skipIf(!SETUP_CAPS.createdb)(
		`postgres: a transaction_timeout set by someone else is rethrown while budget is left (hosted=${hosted})`,
		async () => {
			const w = await fixture("postgres", { hosted });
			try {
				const pool = w.pool;
				if (!pool) throw Error();
				await w.initialize();
				await w.seed("grantRole");
				let fail: ((sql: string) => boolean) | undefined;
				let ended: Error | undefined;
				let begins = 0;
				const seen = new WeakSet<object>();
				pool.on("acquire", (client) => {
					if (seen.has(client)) return;
					seen.add(client);
					const run = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
					client.query = (async (...args: unknown[]) => {
						const first = args[0] as string | { readonly text: string };
						const sql = typeof first === "string" ? first : first.text;
						if (sql.startsWith("BEGIN")) begins++;
						const answer = await run(...args);
						if (fail?.(sql)) {
							fail = undefined;
							ended = Object.assign(Error("transaction timeout"), { code: "25P04" });
							throw ended;
						}
						return answer;
					}) as typeof client.query;
				});
				const gate = bindReconciliation(
					w.c,
					w.seal,
					w.issuer,
					w.sharing,
					w.executor,
					15_000,
					...(w.host ? [w.host] : []),
				);
				const answers: unknown[] = [];
				/** What the call answers when the server ends it there, long before its budget ends. */
				const end = async (phase: "start" | "step", at: (sql: string) => boolean) => {
					fail = at;
					ended = undefined;
					begins = 0;
					const answer = await gate[phase](w.request(phase)).catch((error: unknown) => error);
					// Planning is the first transaction; the mutation follows it.
					const during = begins === 1 ? "planning" : "execute";
					answers.push([phase, during, ended && answer === ended ? "rethrown" : answer]);
				};
				if (!hosted)
					await end(
						"start",
						(sql) => sql.startsWith("UPDATE") && sql.includes("ctl_tenant_writer_barrier"),
					);
				expect(await gate.start(w.request("start"))).toEqual({ status: "blocked" });
				if (!hosted) await end("step", (sql) => sql.includes("rblm_rec_job"));
				await end(
					"step",
					(sql) => sql.startsWith("INSERT INTO") && sql.includes("rblm_rec_action"),
				);
				const planning = [
					["start", "planning", "rethrown"],
					["step", "planning", "rethrown"],
				];
				expect(answers).toEqual([...(hosted ? [] : planning), ["step", "execute", "rethrown"]]);
				// Nothing was committed, so the same call still has its work to do.
				expect(await w.query("SELECT subject_id FROM rb_item_rolebook_member")).toHaveLength(1);
				expect(await gate.step(w.request("step"))).toEqual({ status: "progress" });
			} finally {
				await w.close();
			}
		},
		20_000,
	);

for (const hosted of [true, false])
	test.skipIf(!SETUP_CAPS.createdb)(
		`postgres: a step behind a held resource is busy at its deadline (hosted=${hosted})`,
		async () => {
			const w = await fixture("postgres", { hosted });
			const held = await w.pool?.connect();
			if (!held) throw Error();
			try {
				await w.initialize();
				await w.seed("grantRole");
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				await held.query("BEGIN");
				await held.query("SELECT 1 FROM res.items FOR UPDATE");
				const step = (budgetMs: number) =>
					bindReconciliation(
						w.c,
						w.seal,
						w.issuer,
						w.sharing,
						w.executor,
						budgetMs,
						...(w.host ? [w.host] : []),
					).step(w.request("step"));
				// Three server timeouts end within milliseconds of each other: any may come first.
				for (let i = 0; i < 5; i++)
					expect(await step(500)).toEqual({ status: "refused", reason: "busy" });
				await held.query("ROLLBACK");
				expect(await w.query("SELECT subject_id FROM rb_item_rolebook_member")).toHaveLength(1);
				expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
			} finally {
				held.release(true);
				await w.close();
			}
		},
		20_000,
	);
