import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import { createMembershipBindingVerifier, type BindingPgPool } from "../src/membership-binding.js";
import { postgresEnrollment } from "../src/membership-enrollment-postgres.js";
import { scanSource } from "../src/membership-enrollment-source.js";
import { createMembershipEnroller } from "../src/membership-enrollment.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import {
	MiB,
	responseMeter,
	wideFamilies,
	created,
	denied,
	ledger,
	membership,
	options,
	postgres,
	replay,
	single,
	sources,
} from "./membership-enrollment-fixtures.js";
import {
	createScratchCopy,
	dropScratchTemplates,
	requireSetupCapabilities,
	SETUP_CAPS,
} from "./pg-setup.js";

requireSetupCapabilities("membership enrollment");
setDefaultTimeout(300_000);
const real = test.skipIf(!SETUP_CAPS.createdb);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(dropScratchTemplates, 60_000);
const connect = (url: string) =>
	new pg.Pool({
		connectionString: url,
		options: "-c search_path=rolebook,pg_catalog -c statement_timeout=60000",
		max: 6,
	});
async function migrate(
	url: string,
	config: ReturnType<typeof options>,
	memberTable: boolean,
	uuid: boolean,
) {
	const pool = connect(url);
	try {
		await pool.query(
			`CREATE SCHEMA app;CREATE SCHEMA rolebook;CREATE SCHEMA res;CREATE SCHEMA ctl;CREATE SCHEMA rolebook_membership;${sources(true, memberTable, uuid)}`,
		);
		for (const d of Object.values(config.catalog.descriptors)) {
			await pool.query(
				`CREATE TABLE res.${d.resourceType}s (tenant_id ${uuid ? "uuid" : "text"} NOT NULL,id text NOT NULL,version text NOT NULL,PRIMARY KEY(tenant_id,id))`,
			);
			await applyPostgresMigrations(
				createPgExecutor(pool),
				createResourceSharingMigrations(d as never),
				{ attempts: 1 },
			);
		}
	} finally {
		await pool.end();
	}
}
async function world(tenancy: unknown = membership, count = 1, uuid = false) {
	const config = options(true, tenancy, count, uuid);
	const scratch = await createScratchCopy(
		`enroll_${crypto.randomUUID().replaceAll("-", "")}`,
		JSON.stringify(["enroll", count, tenancy === membership, uuid]),
		(url) => migrate(url, config, tenancy === membership, uuid),
	);
	cleanup.push(async () => {
		const deadline = performance.now() + 5000;
		for (;;)
			try {
				await scratch.drop();
				return;
			} catch (e) {
				if (
					!["42501", "55006"].includes((e as pg.DatabaseError).code ?? "") ||
					performance.now() >= deadline
				)
					throw e;
			}
	});
	const pool = connect(scratch.url);
	cleanup.push(() => pool.end());
	const db = pool as unknown as BindingPgPool;
	const owner = createMembershipEnroller(config, postgres);
	const migration = createMembershipLedgerMigrator({
		dialect: "postgres",
		ledger: { ...ledger, schema: "app" },
	});
	return { owner, db, pool, config, migration, url: scratch.url };
}

for (const precreated of [true, false]) {
	real(`restricted PostgreSQL initial enrollment and replay, existing=${precreated}`, async () => {
		const { owner, db, pool, migration } = await world(membership, 2);
		if (precreated) await migration.apply(db);
		await pool.query(`INSERT INTO app."user" VALUES ('u','A',false),('v','V',true);
 INSERT INTO app.member VALUES ('b','u','M2',''),('a','u','M1',''),('a','v','M3','')`);
		const observer = await pool.connect();
		try {
			expect(await owner.enroll(db)).toEqual(created);
			expect(
				(
					await observer.query(
						"SELECT tenant_id,subject_id,generation,membership_incarnation,user_incarnation FROM app.rb_binding ORDER BY tenant_id",
					)
				).rows,
			).toEqual(
				["a", "b"].map((tenant_id, i) => ({
					tenant_id,
					subject_id: "u",
					generation: "1",
					membership_incarnation: `M${i + 1}`,
					user_incarnation: "A",
				})),
			);
			expect(await owner.enroll(db)).toEqual(replay);
			await observer.query("DELETE FROM app.rb_binding WHERE tenant_id='a'");
			expect(await owner.enroll(db)).toEqual(denied("enrollment_mismatch"));
		} finally {
			observer.release();
		}
	});
}
real("empty single mode and reconciliation boundary", async () => {
	const { owner, db, pool } = await world(single);
	expect(await owner.enroll(db)).toEqual(created);
	await pool.query("CREATE SCHEMA rolebook_reconciliation");
	expect(await owner.enroll(db)).toEqual(denied("boundary_unproven"));
});

real("maximum 64 families fence all 594 structures", async () => {
	const { owner, db, pool } = await world(single, 64);
	expect(await owner.enroll(db)).toEqual(created);
	expect((await pool.query("SELECT count(*)::int AS n FROM app.rb_family")).rows).toEqual([
		{ n: 64 },
	]);
});

real("UUID tenants, two pages and independent per-tenant groups", async () => {
	const w = await world(membership, 1, true);
	await w.pool
		.query(`INSERT INTO app."user" SELECT i::text,'A',false FROM generate_series(1,65) AS i;
 INSERT INTO app.member SELECT '00000000-0000-4000-8000-000000000001',id,'M','' FROM app."user"`);
	let checked = false;
	const { db } = traced(w.url, async (sql, stage, rows) => {
		if (stage !== "after" || !sql.endsWith("LIMIT 1") || !sql.includes("AS m_subject_long")) return;
		checked = true;
		expect(Object.keys(rows[0] ?? {}).sort()).toEqual([
			"m_subject",
			"m_subject_long",
			"m_tenant",
			"m_tenant_long",
			"rb_client_encoding",
			"rb_member_oid",
			"rb_server_encoding",
			"rb_user_oid",
			"u_id",
			"u_id_long",
		]);
		expect(sql).not.toMatch(
			/u_incarnation|m_tenure|u_eligible|m_eligible|account|tenure|disabled|status/,
		);
	});
	expect(await w.owner.enroll(db)).toEqual(created);
	expect(checked).toBe(true);
	expect(await w.owner.enroll(w.db)).toEqual(replay);
	expect(
		(await w.pool.query("SELECT count(*)::int AS n FROM app.rb_binding WHERE generation=1")).rows,
	).toEqual([{ n: 65 }]);
});

/** Instrument the physical checkout, never replace the owner's checkout or transaction. */
function traced(
	url: string,
	hook?: (sql: string, stage: "before" | "after", rows: pg.QueryResultRow[]) => Promise<void>,
	compression = "",
) {
	const pool = new pg.Pool({
		connectionString: url,
		max: 1,
		options: `-c search_path=rolebook,pg_catalog -c statement_timeout=60000${compression}`,
	});
	cleanup.push(() => pool.end());
	const trace: { sql: string; values: unknown[] }[] = [];
	pool.on("connect", (client) => {
		const transport = client as unknown as {
			query: (sql: string, values?: unknown[]) => Promise<pg.QueryResult>;
		};
		const send = transport.query.bind(client);
		transport.query = async (sql, values) => {
			trace.push({ sql, values: values ?? [] });
			await hook?.(sql, "before", []);
			const answer = await send(sql, values);
			await hook?.(sql, "after", answer.rows);
			return answer;
		};
	});
	return { trace, db: pool as unknown as BindingPgPool };
}

async function waitForBlock(observer: pg.PoolClient, blocker: number) {
	const deadline = performance.now() + 4000;
	do {
		const { rows } = await observer.query(
			"SELECT pid FROM pg_locks WHERE NOT granted AND $1::int=ANY(pg_blocking_pids(pid))",
			[blocker],
		);
		if (rows.length) return rows[0].pid as number;
	} while (performance.now() < deadline);
	throw Error("expected wait edge");
}

real(
	"fixed writer order, independent lock sets and serialized same and changed enrollers",
	async () => {
		const w = await world();
		await w.migration.apply(w.db);
		const observer = await w.pool.connect();
		try {
			let inspected = false;
			const run = traced(w.url, async (sql, stage) => {
				if (stage !== "before" || !sql.startsWith('INSERT INTO "app"."rb_deployment"')) return;
				const locks = await observer.query(`SELECT l.mode,l.relation,l.pid FROM pg_locks l
 JOIN pg_class c ON c.oid=l.relation WHERE l.granted AND c.relkind='r' AND c.oid>=16384
 AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
 AND l.mode IN ('ShareRowExclusiveLock','AccessShareLock') AND l.pid<>pg_backend_pid()`);
				const held = (mode: string) =>
					new Set(locks.rows.filter((r) => r.mode === mode).map((r) => r.relation));
				expect(held("ShareRowExclusiveLock").size).toBe(32);
				expect(held("AccessShareLock")).toEqual(held("ShareRowExclusiveLock"));
				const pid = locks.rows[0].pid;
				for (const write of [
					`INSERT INTO app."user"(id) VALUES ('late')`,
					"INSERT INTO res.f00s (tenant_id,id,version) VALUES ('t','r','1')",
					"DELETE FROM app.rb_family",
					"DELETE FROM rolebook.rolebook_sharing_descriptor_binding",
				]) {
					const writer = await w.pool.connect();
					try {
						const pending = writer.query(write).catch((e: pg.DatabaseError) => e.code);
						const waiting = await waitForBlock(observer, pid);
						await observer.query("SELECT pg_cancel_backend($1)", [waiting]);
						expect(await pending).toBe("57014");
					} finally {
						writer.release();
					}
				}
				inspected = true;
			});
			expect(await w.owner.enroll(run.db)).toEqual(created);
			expect(inspected).toBe(true);
			const sql = run.trace.map((t) => t.sql).filter(Boolean);
			expect(sql.slice(0, 6)).toEqual([
				"BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE",
				"SHOW transaction_isolation",
				"SHOW transaction_read_only",
				"SET LOCAL lock_timeout = '5s'",
				expect.stringContaining("pg_catalog.pg_locks"),
				"SELECT pg_catalog.pg_advisory_xact_lock(1380076365::pg_catalog.int4, 1::pg_catalog.int4)",
			]);
			const keys = run.trace
				.filter((t) => t.sql.includes("pg_advisory_xact_lock($1"))
				.map((t) => BigInt(t.values[0] as string));
			expect(keys).toHaveLength(3);
			expect(keys).toEqual([...keys].sort((a, b) => (a < b ? -1 : 1)));
			const exclusive = sql.filter((s) => s.endsWith("IN SHARE ROW EXCLUSIVE MODE"));
			expect(exclusive.length).toBe(32);
			expect(exclusive.slice(0, 5)).toEqual(
				["rb_deployment", "rb_family", "member", "user", "rb_binding"].map(
					(n) => `LOCK TABLE ONLY "app"."${n}" IN SHARE ROW EXCLUSIVE MODE`,
				),
			);
			expect(sql.some((s) => s.startsWith("LOCK TABLE") && s.includes("pg_catalog"))).toBe(false);
			expect(sql.at(-1)).toBe("COMMIT");
			const again = traced(w.url);
			expect(await w.owner.enroll(again.db)).toEqual(replay);
			expect(again.trace.find((t) => t.sql.startsWith("LOCK TABLE"))?.sql).toBe(
				'LOCK TABLE ONLY "rolebook_membership"."rblm_deployment_anchor" IN SHARE ROW EXCLUSIVE MODE',
			);
			expect(again.trace.at(-1)?.sql).toBe("ROLLBACK");
			expect(
				(
					await observer.query(
						"SELECT pid FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory'",
					)
				).rows,
			).toEqual([]);
		} finally {
			observer.release();
		}
	},
);

real(
	"a waiting advisory SELECT has a stale snapshot, the next statement sees the earlier commit",
	async () => {
		const w = await world(single);
		const first = await w.pool.connect();
		const second = await w.pool.connect();
		try {
			const { rows } = await first.query("SELECT pg_backend_pid() AS pid");
			await first.query(
				`BEGIN; SELECT pg_advisory_xact_lock(1380076365,1); INSERT INTO app."user"(id) VALUES ('a')`,
			);
			await second.query("BEGIN ISOLATION LEVEL READ COMMITTED");
			const old = second.query(
				'SELECT pg_advisory_xact_lock(1380076365,1), (SELECT count(*)::int FROM app."user") AS n',
			);
			await waitForBlock(first, rows[0].pid);
			await first.query("COMMIT");
			expect((await old).rows[0].n).toBe(0);
			expect((await second.query('SELECT count(*)::int AS n FROM app."user"')).rows[0].n).toBe(1);
			await second.query("ROLLBACK");
			await first.query(
				`BEGIN; SELECT pg_advisory_xact_lock(1380076365,1); INSERT INTO app."user"(id) VALUES ('b')`,
			);
			const creating = w.owner.enroll(w.db);
			await waitForBlock(first, rows[0].pid);
			await first.query("COMMIT");
			expect(await creating).toEqual(created);
			expect(
				(await first.query("SELECT subject_id FROM app.rb_binding ORDER BY subject_id")).rows,
			).toEqual([{ subject_id: "a" }, { subject_id: "b" }]);
		} finally {
			first.release(true);
			second.release(true);
		}
	},
);

real(
	"parallel enrollment and migration serialize without duplicate creation or adoption",
	async () => {
		const w = await world(single);
		const observer = await w.pool.connect();
		const changed = createMembershipEnroller({ ...w.config, deploymentId: "elsewhere" }, postgres);
		let same: ReturnType<typeof w.owner.enroll> | undefined;
		let other: typeof same;
		let migration: ReturnType<typeof w.migration.apply> | undefined;
		try {
			const run = traced(w.url, async (sql, stage) => {
				if (stage !== "before" || !sql.startsWith('CREATE TABLE "app"."rb_deployment"')) return;
				const { rows } = await observer.query(
					"SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=1380076365 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
				);
				same = w.owner.enroll(w.db);
				other = changed.enroll(w.db);
				migration = w.migration.apply(w.db);
				await waitForBlock(observer, rows[0].pid);
			});
			expect(await w.owner.enroll(run.db)).toEqual(created);
			expect(await same).toEqual(replay);
			expect(await other).toEqual(denied("anchor_mismatch"));
			expect(await migration).toEqual({ status: "already_migrated" });
		} finally {
			observer.release();
		}
	},
);

real("permission refusal, missing and altered origin seeds, partial ledgers", async () => {
	const w = await world(single);
	await w.pool.query('REVOKE UPDATE, DELETE, TRUNCATE, MAINTAIN ON app."user" FROM CURRENT_USER');
	expect(await w.owner.enroll(w.db)).toEqual(denied("privilege_missing"));
	await w.pool.query('GRANT UPDATE ON app."user" TO CURRENT_USER');
	const origin = "rolebook.rolebook_access_delivery_origin";
	for (const sql of [
		`UPDATE ${origin} SET epoch=2`,
		`UPDATE ${origin} SET cluster_id='0'`,
		`DELETE FROM ${origin}`,
		`INSERT INTO ${origin}(audit_table,cluster_id) VALUES ('other','1')`,
	]) {
		await w.pool.query(sql);
		expect(await w.owner.enroll(w.db)).toEqual(denied("catalog_mismatch"));
	}
	await w.pool.query(w.migration.statements()[0] as string);
	expect(await w.owner.enroll(w.db)).toEqual(denied("ledger_partial"));
});

for (const phase of ["before lock", "acquisition", "rows", "before insert", "swap back"]) {
	real(`live schema swap at ${phase} cannot redirect enrollment`, async () => {
		const w = await world(single);
		await w.migration.apply(w.db);
		await w.pool.query(`INSERT INTO app."user"(id) VALUES ('original')`);
		let swapped = false;
		const run = traced(w.url, async (sql, stage) => {
			if (phase === "swap back" && swapped && stage === "after" && sql.includes("AS rb_user_oid")) {
				await w.pool.query(
					"BEGIN; ALTER SCHEMA app RENAME TO replacement; ALTER SCHEMA displaced RENAME TO app; COMMIT",
				);
			}
			if (stage !== "before" || swapped) return;
			const hit =
				phase === "before lock"
					? sql.startsWith('LOCK TABLE ONLY "app"."rb_deployment"')
					: phase === "acquisition"
						? sql.startsWith('LOCK TABLE ONLY "app"."user"')
						: phase === "rows"
							? sql.includes("AS rb_empty")
							: phase === "swap back"
								? sql.includes("AS rb_user_oid")
								: sql.startsWith('INSERT INTO "app"."rb_deployment"');
			if (!hit) return;
			swapped = true;
			await w.pool.query(`BEGIN;ALTER SCHEMA app RENAME TO displaced;CREATE SCHEMA app;
 CREATE TABLE app."user" (LIKE displaced."user" INCLUDING ALL);
 CREATE TABLE app.rb_deployment (LIKE displaced.rb_deployment INCLUDING ALL);
 CREATE TABLE app.rb_family (LIKE displaced.rb_family INCLUDING ALL);
 CREATE TABLE app.rb_binding (LIKE displaced.rb_binding INCLUDING ALL);COMMIT`);
		});
		const answer = await w.owner.enroll(run.db).catch(() => undefined);
		expect(swapped).toBe(true);
		expect(answer?.enrolled).not.toBe(true);
		for (const schema of ["app", phase === "swap back" ? "replacement" : "displaced"]) {
			expect((await w.pool.query(`SELECT * FROM ${schema}.rb_deployment`)).rows).toEqual([]);
		}
		await w.pool.query(
			phase === "swap back"
				? "DROP SCHEMA replacement CASCADE"
				: "DROP SCHEMA app CASCADE; ALTER SCHEMA displaced RENAME TO app",
		);
		expect(await w.owner.enroll(w.db)).toEqual(created);
		expect((await w.pool.query("SELECT subject_id FROM app.rb_binding")).rows).toEqual([
			{ subject_id: "original" },
		]);
	});
}

real(
	"wrong source and RETURNING OIDs, failed commit and lost response preserve atomicity",
	async () => {
		const w = await world(single);
		await w.pool.query(`INSERT INTO app."user"(id) VALUES ('u')`);
		for (const field of ["rb_user_oid", "rb_tableoid", "commit"]) {
			let hit = false;
			const failure = Error("commit interrupted");
			const run = traced(w.url, async (sql, stage, rows) => {
				if (field === "commit" && sql === "COMMIT" && stage === "before") {
					hit = true;
					throw failure;
				}
				if (
					stage === "after" &&
					(field === "rb_user_oid"
						? sql.includes("AS rb_user_oid")
						: field === "rb_tableoid" && sql.startsWith('INSERT INTO "app"."rb_binding"'))
				) {
					(rows[0] as pg.QueryResultRow)[field] = "1";
					hit = true;
				}
			});
			const result = w.owner.enroll(run.db);
			if (field === "commit") await expect(result).rejects.toBe(failure);
			else await expect(result).rejects.toMatchObject({ reason: "dependency_unavailable" });
			expect(hit).toBe(true);
			expect((await w.pool.query("SELECT to_regclass('app.rb_deployment') AS d")).rows).toEqual([
				{ d: null },
			]);
		}
		const lost = Error("commit acknowledged by server");
		const run = traced(w.url, async (sql, stage) => {
			if (sql === "COMMIT" && stage === "after") throw lost;
		});
		await expect(w.owner.enroll(run.db)).rejects.toBe(lost);
		expect(await w.owner.enroll(w.db)).toEqual(replay);
	},
);

real(
	"source schema aliases, view substitution, codec state and stale resources refuse",
	async () => {
		const w = await world(single);
		const codec = "ctl.ctl_tenant_key_codec";
		const change = async (fields: string) =>
			w.pool.query(
				`ALTER TABLE ${codec} DISABLE TRIGGER USER; UPDATE ${codec} SET ${fields};ALTER TABLE ${codec} ENABLE TRIGGER USER`,
			);
		await change("state='bound',codec='text'");
		expect(await w.owner.enroll(w.db)).toEqual(denied("state_nonempty"));
		await change("state='unbound',codec=NULL");
		await w.pool.query("INSERT INTO res.f00s(tenant_id,id,version) VALUES ('elsewhere','r','0')");
		expect(await w.owner.enroll(w.db)).toEqual(denied("state_nonempty"));
		await w.pool.query(
			'ALTER TABLE app."user" RENAME TO previous; CREATE VIEW app."user" AS SELECT * FROM app.previous',
		);
		expect(await w.owner.enroll(w.db)).toEqual(denied("schema_incompatible"));
	},
);

async function expectRenameRefusal(w: Awaited<ReturnType<typeof world>>) {
	let anchorResolved = false;
	let renamed = false;
	const run = traced(w.url, async (sql, stage, rows) => {
		if (!sql.includes("json_to_recordset") || !sql.includes("AS bare")) return;
		// The newly bound anchor resolves alone, then all pinned targets resolve together.
		if (stage === "after" && rows.length === 1) anchorResolved = true;
		if (stage !== "before" || !anchorResolved || renamed) return;
		const other = await w.pool.connect();
		try {
			await other.query("SET lock_timeout='250ms'");
			await other.query("ALTER SCHEMA app RENAME TO displaced");
			renamed = true;
		} finally {
			other.release(true);
		}
	});
	await expect(w.owner.enroll(run.db)).rejects.toMatchObject({ reason: "dependency_unavailable" });
	expect(renamed).toBe(true);
	expect(
		(
			await w.pool.query(
				"SELECT to_regclass('rolebook_membership.rblm_deployment_anchor') AS anchor",
			)
		).rows,
	).toEqual([{ anchor: null }]);
}

real("existing ledgers detect a schema owner rename at final resolution", async () => {
	const w = await world(single);
	await w.migration.apply(w.db);
	await expectRenameRefusal(w);
	expect((await w.pool.query("SELECT * FROM displaced.rb_deployment")).rows).toEqual([]);
});

// PostgreSQL 18.7 added a conflicting lock to RENAME. The maintenance window still excludes DDL through commit.
real("pending ledger CREATE and a concurrent schema owner rename", async () => {
	const w = await world(single);
	const version = await w.pool.query("SHOW server_version_num");
	if (Number(version.rows[0].server_version_num) < 180007) {
		await expectRenameRefusal(w);
		expect(
			(
				await w.pool.query(`SELECT to_regclass('displaced.rb_deployment') AS deployment,
 to_regclass('displaced.rb_family') AS family, to_regclass('displaced.rb_binding') AS binding`)
			).rows,
		).toEqual([{ deployment: null, family: null, binding: null }]);
		return;
	}
	let attempted = false;
	const run = traced(w.url, async (sql, stage) => {
		if (sql !== "COMMIT" || stage !== "before") return;
		const other = await w.pool.connect();
		try {
			await other.query("SET lock_timeout='250ms'");
			await expect(other.query("ALTER SCHEMA app RENAME TO displaced")).rejects.toMatchObject({
				code: "55P03",
			});
			attempted = true;
		} finally {
			other.release(true);
		}
	});
	expect(await w.owner.enroll(run.db)).toEqual(created);
	expect(attempted).toBe(true);
	await w.pool.query("ALTER SCHEMA app RENAME TO displaced");
	expect((await w.pool.query("SELECT status FROM displaced.rb_deployment")).rows).toEqual([
		{ status: "enrolled" },
	]);
});

real(
	"a session lock on the same enrollment key evicts the checkout before acquisition",
	async () => {
		const { pool, owner, db } = await world(single);
		const client = await pool.connect();
		const { rows } = await client.query(
			"SELECT pg_backend_pid() AS pid,pg_advisory_lock(1380076365,1)",
		);
		client.release();
		await expect(owner.enroll(db)).rejects.toMatchObject({ reason: "dependency_unavailable" });
		expect(pool.totalCount).toBe(0);
		expect(
			(
				await pool.query("SELECT pid FROM pg_locks WHERE locktype='advisory' AND pid=$1", [
					rows[0].pid,
				])
			).rows,
		).toEqual([]);
		expect(await owner.enroll(db)).toEqual(created);
	},
);

real("a post-acquisition advisory count mismatch fails closed", async () => {
	const w = await world(single);
	const run = traced(w.url, async (sql, stage, rows) => {
		if (stage === "after" && sql.includes("AS held") && rows[0] && rows[0].held > 0) rows[0].held++;
	});
	await expect(w.owner.enroll(run.db)).rejects.toMatchObject({ reason: "dependency_unavailable" });
});

real("anchor inventory and catalog lock refusals retain their reason", async () => {
	const w = await world(single);
	await w.pool.query("REVOKE CREATE ON SCHEMA rolebook_membership FROM CURRENT_USER");
	expect(await w.owner.enroll(w.db)).toEqual(denied("privilege_missing"));
	await w.pool.query(
		"GRANT CREATE ON SCHEMA rolebook_membership TO CURRENT_USER; CREATE TABLE rolebook_membership.extra(i int)",
	);
	expect(await w.owner.enroll(w.db)).toEqual(denied("anchor_mismatch"));
	await w.pool.query("DROP TABLE rolebook_membership.extra");
	for (const code of ["42501", "42P01"]) {
		const run = traced(w.url, async (sql, stage) => {
			if (
				stage === "before" &&
				sql === 'LOCK TABLE ONLY "app"."rb_deployment" IN ACCESS SHARE MODE'
			)
				throw Object.assign(Error("lock refused"), { code });
		});
		expect(await w.owner.enroll(run.db)).toEqual(
			denied(code === "42501" ? "privilege_missing" : "schema_incompatible"),
		);
	}
});

real("final facts use ONLY and reject a foreign tableoid in every aggregate", async () => {
	const w = await world();
	await w.pool.query(
		`INSERT INTO app."user" VALUES ('u','A',false); INSERT INTO app.member VALUES ('t','u','M','')`,
	);
	expect(await w.owner.enroll(w.db)).toEqual(created);
	for (const [alias, key] of [
		["rb_deployment", "d"],
		["rb_families", "f"],
		["rb_binding_0", "b"],
		["rb_source_0", "u"],
		["rb_source_0", "m"],
	] as const) {
		let checked = false;
		const run = traced(w.url, async (sql, stage, rows) => {
			if (stage !== "after" || !sql.includes("AS rb_source_0")) return;
			for (const name of ["rb_deployment", "rb_family", "rb_binding", "member"])
				expect(sql).toContain(`FROM ONLY "app"."${name}"`);
			expect(sql).toContain('LEFT JOIN ONLY "app"."user"');
			const header = rows[0] as pg.QueryResultRow;
			const facts = JSON.parse(header[alias]);
			expect(facts[0][`rb_${key}_oid`]).toMatch(/^\d+$/);
			facts[0][`rb_${key}_oid`] = "1";
			header[alias] = JSON.stringify(facts);
			checked = true;
		});
		await expect(w.owner.enroll(run.db)).rejects.toMatchObject({
			reason: "dependency_unavailable",
		});
		expect(checked).toBe(true);
	}
});

test("standalone PostgreSQL facts SQL and parameter traces match the pre-enrollment verifier", async () => {
	for (const [mode, digest] of [
		[membership, "3da7bd34262296d756eef42598fcc2adc24550b645b3afe15a0efe52fb640541"],
		[single, "e556f54f7b95cad71f125f2bb67791534f955fc07c6d3bfed2812a1df8b8d87c"],
	] as const) {
		const stop = Error("captured");
		const verifier = createMembershipBindingVerifier(options(true, mode), postgres);
		await expect(
			verifier.verify({
				purpose: "read",
				tenantId: "workspace",
				subjects: [{ type: "user", id: "u" }],
				executor: {
					async query(sql, values) {
						expect(
							new Bun.CryptoHasher("sha256").update(JSON.stringify([sql, values])).digest("hex"),
						).toBe(digest);
						throw stop;
					},
				},
			}),
		).rejects.toBe(stop);
	}
});

real(
	"multi-MiB PostgreSQL eligibility bounds each page and suppresses values beyond the remaining budget",
	async () => {
		const { pool } = await world(single);
		const size = 2 * 1024 * 1024;
		const c = captureBinding(
			options(true, {
				...single,
				user: { eligibility: { column: "account", equals: "x".repeat(size) } },
			}),
			postgres,
		);
		const oid = (await pool.query(`SELECT 'app."user"'::regclass::oid::text AS oid`)).rows[0].oid;
		await pool.query(
			`INSERT INTO app."user"(id,account) SELECT i::text,repeat('x',$1) FROM generate_series(1,33) AS i`,
			[size],
		);
		const pages: number[] = [];
		const answer = await scanSource(
			c,
			async (sql, values) => {
				const { rows } = await pool.query(sql, [...values]);
				pages.push(rows.length);
				if (pages.length === 2) expect(rows[0]).not.toHaveProperty("u_eligible");
				if (pages.length === 3)
					for (const row of rows) {
						expect(row.u_eligible_long).toBe(true);
						expect(row.u_eligible).toBeNull();
					}
				return rows;
			},
			new Map([["source_user", oid]]),
		);
		expect(answer).toBe("batch_limit");
		expect(pages).toEqual([31, 1, 1]);
	},
);

real("PostgreSQL never projects two 33 MiB eligibility values together", async () => {
	const size = 33 * 1024 * 1024;
	const { pool, owner, db, config } = await world({
		...single,
		user: { eligibility: { column: "account", equals: "x".repeat(size) } },
	});
	const oid = (await pool.query(`SELECT 'app."user"'::regclass::oid::text AS oid`)).rows[0].oid;
	await pool.query(
		`INSERT INTO app."user"(id,account) VALUES ('a',repeat('y',$1)),('b',repeat('x',$1))`,
		[size],
	);
	const pages: number[] = [];
	const answer = await scanSource(
		captureBinding(config, postgres),
		async (sql, values) => {
			const { rows } = await pool.query(sql, [...values]);
			let bytes = 0;
			for (const row of rows)
				for (const value of Object.values(row))
					if (typeof value === "string") bytes += Buffer.byteLength(value);
			expect(bytes).toBeLessThanOrEqual(64 * 1024 * 1024);
			pages.push(rows.length);
			const row = rows[0];
			if (pages.length === 1) expect(row.u_eligible.length).toBe(size);
			if (pages.length === 2) {
				expect(row.u_id).toBe("b");
				expect(sql).not.toContain("account");
				expect(row).not.toHaveProperty("u_eligible");
			}
			if (pages.length === 3) {
				expect(row.u_eligible === null).toBe(true);
				expect(row.u_eligible_long).toBe(true);
			}
			return rows;
		},
		new Map([["source_user", oid]]),
	);
	expect(answer).toBe("batch_limit");
	expect(pages).toEqual([1, 1, 1]);
	expect(await owner.enroll(db)).toEqual(denied("batch_limit"));
});

real(
	"PostgreSQL accepts exactly 100,000 keys and 64 MiB and refuses one more key or byte",
	async () => {
		const { pool } = await world(single);
		const oid = (await pool.query(`SELECT 'app."user"'::regclass::oid::text AS oid`)).rows[0].oid;
		const run = (tenancy: unknown) =>
			scanSource(
				captureBinding(options(true, tenancy), postgres),
				async (sql, values) => (await pool.query(sql, [...values])).rows,
				new Map([["source_user", oid]]),
			);
		// Match the scanner's explicit collation so the boundary test can seek by index.
		await pool.query(`CREATE INDEX ON app."user" (id COLLATE "C")`);
		await pool.query(
			`INSERT INTO app."user"(id) SELECT lpad(i::text,6,'0') FROM generate_series(1,100000) AS i`,
		);
		expect(await run(single)).toHaveLength(100000);
		await pool.query(`INSERT INTO app."user"(id) VALUES ('100001')`);
		expect(await run(single)).toBe("batch_limit");
		await pool.query(
			`DELETE FROM app."user" WHERE id>'016384';UPDATE app."user" SET account=repeat('x',4081)`,
		);
		const large = { ...single, user: { incarnation: "account" } };
		expect(await run(large)).toHaveLength(16384);
		await pool.query(`UPDATE app."user" SET account=account||'x' WHERE id='016384'`);
		expect(await run(large)).toBe("batch_limit");
	},
);

for (const [count, size, character] of [
	[63, MiB, "\x01"],
	[1, 5 * MiB, "\x01"], // The deployment and subject fit separately but exceed the cap together.
	[1, 11 * MiB, "\x01"],
	[1, 64 * MiB - 1, "x"],
] as const) {
	real(`PostgreSQL bounds scan and facts responses for ${count} × ${size} bytes`, async () => {
		const { pool, owner, url } = await world({
			...single,
			user: { eligibility: { column: "account", equals: character.repeat(size) } },
		});
		await pool.query(
			'INSERT INTO app."user"(id,account) SELECT i::text,repeat($1,$2) FROM generate_series(1,$3) i',
			[character, size, count],
		);
		for (const expected of count === 1 ? [denied("batch_limit")] : [created, replay]) {
			const meter = responseMeter();
			const { db } = traced(url, async (sql, stage, rows) => {
				if (stage === "after") meter.measure(sql, rows);
			});
			expect(await owner.enroll(db)).toEqual(expected);
			expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
			expect(meter.stats.scans > 0).toBe(size < 11 * MiB);
			if (count === 1) expect(meter.stats.facts).toBe(0);
			else expect(meter.stats.facts).toBeGreaterThan(1);
		}
	});
}

real(
	"empty PostgreSQL source refuses oversized configuration before first and replay reads",
	async () => {
		const w = await world(single);
		const large = createMembershipEnroller(
			{
				...w.config,
				tenancy: {
					...single,
					user: { eligibility: { column: "account", equals: "\x01".repeat(11 * MiB) } },
				},
			},
			postgres,
		);
		for (const expected of [created, replay]) {
			const { db, trace } = traced(w.url);
			expect(await large.enroll(db)).toEqual(denied("batch_limit"));
			expect(
				trace.some(({ sql }) => /rblm_deployment_anchor|rb_deployment|AS u_id_long/.test(sql)),
			).toBe(false);
			expect(await w.owner.enroll(w.db)).toEqual(expected);
		}
	},
);

real(
	"PostgreSQL scan reserves DataRow and complete statement framing at the byte boundary",
	async () => {
		const { pool } = await world(single);
		const client = await pool.connect();
		try {
			const oid = (await client.query(`SELECT 'app."user"'::regclass::oid::text AS oid`)).rows[0]
				.oid;
			const stream = (client as unknown as { connection: { stream: import("node:net").Socket } })
				.connection.stream;
			// 3 metadata columns, 3 ID columns and 4 eligibility columns.
			const size = 64 * MiB - 4096 - (7 + 4 * 10) - (8 + 10 + 5) - 1;
			const c = captureBinding(
				options(true, {
					...single,
					user: { eligibility: { column: "account", equals: "x".repeat(size + 1) } },
				}),
				postgres,
			);
			for (const extra of [0, 1]) {
				await client.query(
					`INSERT INTO app."user"(id,account) VALUES ('a',repeat('y',$1)) ON CONFLICT(id) DO UPDATE SET account=excluded.account`,
					[size + extra],
				);
				let measured = false;
				const result = await scanSource(
					c,
					async (sql, values) => {
						if (!sql.includes("AS u_eligible_long"))
							return (await client.query(sql, [...values])).rows;
						let total = 0;
						const prefix = Buffer.alloc(4096);
						const count = (chunk: Buffer) => {
							if (total < prefix.length) chunk.copy(prefix, total);
							total += chunk.length;
						};
						stream.on("data", count);
						try {
							const { rows } = await client.query(sql, [...values]);
							let offset = 0;
							while (offset < prefix.length - 5 && prefix[offset] !== 68)
								offset += 1 + prefix.readUInt32BE(offset + 1);
							expect(prefix[offset]).toBe(68);
							const dataRow = 1 + prefix.readUInt32BE(offset + 1);
							expect(dataRow).toBeLessThanOrEqual(64 * MiB);
							expect(total).toBeGreaterThan(dataRow);
							expect(total).toBeLessThanOrEqual(64 * MiB);
							expect(rows[0].u_eligible_long).toBe(extra === 1);
							if (extra) expect(rows[0].u_eligible).toBeNull();
							else expect(rows[0].u_eligible.length).toBe(size);
							measured = true;
							return rows;
						} finally {
							stream.off("data", count);
						}
					},
					new Map([["source_user", oid]]),
				);
				expect(measured).toBe(true);
				expect(result).toEqual(extra ? "batch_limit" : []);
			}
		} finally {
			client.release();
		}
	},
);

real("PostgreSQL compares 64 wide bindings on creation and replay", async () => {
	const w = await world(single);
	await w.pool.query(`INSERT INTO app."user"(id) SELECT i::text FROM generate_series(1,64) i`);
	const owner = createMembershipEnroller(
		{ ...w.config, deploymentId: "d".repeat(524288) },
		postgres,
	);
	for (const expected of [created, replay]) {
		const meter = responseMeter();
		// LZ4 keeps this repeated ID inside the B-tree index tuple limit.
		const { db } = traced(
			w.url,
			async (sql, stage, rows) => {
				if (stage === "after") meter.measure(sql, rows);
			},
			" -c default_toast_compression=lz4",
		);
		expect(await owner.enroll(db)).toEqual(expected);
		expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
	}
});

real("PostgreSQL seeks by family alone across bounded pages on creation and replay", async () => {
	const w = await world(single, 4);
	const enroll = postgresEnrollment(wideFamilies(w.config, true));
	const client = await w.pool.connect();
	try {
		for (const expected of [created, replay]) {
			await client.query("BEGIN");
			const meter = responseMeter();
			let seeks = 0;
			const result = await enroll(
				async (sql, values) => {
					const { rows } = await client.query(sql, [...values]);
					if (sql.includes("WHERE r.family COLLATE")) seeks++;
					meter.measure(sql, rows);
					return rows;
				},
				() => {
					throw Error("tainted");
				},
			);
			expect(result).toEqual(expected);
			await client.query(expected === created ? "COMMIT" : "ROLLBACK");
			expect(seeks).toBeGreaterThan(0);
			expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
		}
	} finally {
		client.release(true);
	}
});
