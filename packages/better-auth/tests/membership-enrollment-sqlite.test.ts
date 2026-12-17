import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { QueryExecutor } from "../src/directory.js";
import { captureBinding } from "../src/membership-binding-config.js";
import {
	createMembershipBindingVerifier,
	withSqliteBindingWrite,
} from "../src/membership-binding.js";
import { sqliteEnrollment } from "../src/membership-enrollment-sqlite.js";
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
	replay,
	single,
	sqlite,
	sqliteWorld,
	versions,
} from "./membership-enrollment-fixtures.js";

for (const safe of [false, true])
	for (const precreated of [false, true]) {
		test(`WAL creation and exact rollback replay, safeIntegers=${safe}, existing=${precreated}`, async () => {
			const w = await sqliteWorld(membership, 2, safe);
			const { db, observer, owner } = w;
			try {
				if (precreated)
					await createMembershipLedgerMigrator({ dialect: "sqlite", ledger }).apply(db);
				db.exec(`INSERT INTO "user" VALUES ('u','A',0),('v','V',1),('z',null,null);
 INSERT INTO member VALUES ('b','u','M2',''),('a','u','M1',''),('a','v','M3',''),('a','z',null,null)`);
				observer.exec("BEGIN");
				const before = versions(observer);
				expect(await owner.enroll(db)).toEqual(created);
				expect(versions(observer)).toEqual(before);
				expect(
					observer
						.query("SELECT name FROM sqlite_schema WHERE name='rblm_deployment_anchor'")
						.get(),
				).toBeNull();
				observer.exec("COMMIT");
				const c = captureBinding(w.config, sqlite);
				expect(observer.query("SELECT * FROM rb_deployment").values()).toEqual([
					["dep", "enrolled", c.expectedSource, c.expectedCatalog],
				]);
				expect(observer.query("SELECT * FROM rb_family ORDER BY family").values()).toEqual(
					c.catalog.families.map((f) => ["dep", f.family, f.expectedStorage, "enrolled"]),
				);
				expect(observer.query("SELECT * FROM rb_binding ORDER BY tenant_id").values()).toEqual(
					["a", "b"].map((id, i) => [
						"dep",
						id,
						"user",
						"u",
						"membership-table",
						1,
						"active",
						`M${i + 1}`,
						"A",
					]),
				);
				const sealed = versions(observer);
				expect(await owner.enroll(db)).toEqual(replay);
				expect(versions(observer)).toEqual(sealed);
				db.exec("UPDATE member SET tenure='new' WHERE org='a' AND uid='u'");
				expect(await owner.enroll(db)).toEqual(denied("enrollment_mismatch"));
				expect(db.inTransaction).toBe(false);
			} finally {
				w.close();
			}
		});
	}
test("zero eligible single mode", async () => {
	const w = await sqliteWorld(single);
	try {
		expect(await w.owner.enroll(w.db)).toEqual(created);
		expect(await w.owner.enroll(w.db)).toEqual(replay);
		expect(w.observer.query("SELECT * FROM rb_binding").all()).toEqual([]);
	} finally {
		w.close();
	}
});

test("writer settings, temp shadows, attachments, existing transaction, read-only and busy handles", async () => {
	const w = await sqliteWorld();
	const { db, observer, owner } = w;
	const memory = new Database();
	try {
		expect(await owner.enroll(memory)).toEqual(denied("boundary_unproven"));
		for (const [bad, good] of [
			["PRAGMA foreign_keys=OFF", "PRAGMA foreign_keys=ON"],
			["PRAGMA synchronous=NORMAL", "PRAGMA synchronous=FULL"],
			["PRAGMA busy_timeout=1", "PRAGMA busy_timeout=0"],
			["PRAGMA ignore_check_constraints=ON", "PRAGMA ignore_check_constraints=OFF"],
			["PRAGMA read_uncommitted=ON", "PRAGMA read_uncommitted=OFF"],
			["CREATE TEMP TABLE member(x)", "DROP TABLE temp.member"],
			[
				"CREATE TEMP TRIGGER trap BEFORE INSERT ON main.member BEGIN SELECT 1; END",
				"DROP TRIGGER temp.trap",
			],
			["ATTACH DATABASE ':memory:' AS other", "DETACH DATABASE other"],
			["CREATE TABLE RBLM_REC_arming(x)", "DROP TABLE RBLM_REC_arming"],
		] as const) {
			db.exec(bad);
			const before = versions(observer);
			expect(await owner.enroll(db)).toEqual(denied("boundary_unproven"));
			expect(versions(observer)).toEqual(before);
			db.exec(good);
		}
		db.exec("BEGIN");
		await expect(owner.enroll(db)).rejects.toThrow();
		expect(db.inTransaction).toBe(true);
		db.exec("ROLLBACK;PRAGMA query_only=ON");
		await expect(owner.enroll(db)).rejects.toThrow();
		db.exec("PRAGMA query_only=OFF");
		observer.exec("BEGIN IMMEDIATE");
		await expect(owner.enroll(db)).rejects.toMatchObject({ code: "SQLITE_BUSY" });
		observer.exec("ROLLBACK");
		expect(await owner.enroll(db)).toEqual(created);
		const ro = new Database(w.path, { readonly: true });
		try {
			ro.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
			await expect(owner.enroll(ro)).rejects.toMatchObject({ code: "SQLITE_READONLY" });
		} finally {
			ro.close();
		}
	} finally {
		memory.close();
		w.close();
	}
});

for (const encoding of ["UTF-8", "UTF-16be", "UTF-16le"])
	for (const safe of [false, true]) {
		test(`${encoding}, safeIntegers=${safe} pages in native BINARY order under EXTRA`, async () => {
			const w = await sqliteWorld(single, 1, safe, encoding);
			try {
				w.db.exec("PRAGMA synchronous=EXTRA");
				const insert = w.db.prepare('INSERT INTO "user"(id) VALUES (?)');
				for (const prefix of ["A", "Ā", "é", "e\u0301", "中", "🧭", "\uE000"]) {
					for (let i = 0; i < 21; i++) insert.run(prefix + i);
				}
				insert.finalize();
				expect(await w.owner.enroll(w.db)).toEqual(created);
				expect(await w.owner.enroll(w.db)).toEqual(replay);
				w.db.exec("DELETE FROM rb_binding WHERE subject_id='中1'");
				expect(await w.owner.enroll(w.db)).toEqual(denied("enrollment_mismatch"));
			} finally {
				w.close();
			}
		});
	}

test("DELETE journal is not admitted", async () => {
	const w = await sqliteWorld();
	try {
		w.observer.close();
		w.db.exec("PRAGMA journal_mode=DELETE");
		expect(await w.owner.enroll(w.db)).toEqual(denied("boundary_unproven"));
	} finally {
		w.close();
	}
});

function instrument(
	db: Database,
	hook: (sql: string, stage: "before" | "after" | "finalize", rows?: readonly unknown[]) => void,
) {
	const trace: string[] = [];
	let prepared = 0,
		finalized = 0;
	const handle = {
		get inTransaction() {
			return db.inTransaction;
		},
		prepare(sql: string) {
			const stmt = db.prepare(sql);
			prepared++;
			trace.push(sql);
			return {
				all(...values: never[]) {
					hook(sql, "before");
					const result = stmt.all(...values);
					hook(sql, "after", result);
					return result;
				},
				finalize() {
					stmt.finalize();
					finalized++;
					hook(sql, "finalize");
				},
			};
		},
		close(force?: boolean) {
			db.close(force);
		},
	};
	return {
		handle,
		trace,
		check() {
			expect(finalized).toBe(prepared);
		},
	};
}

test("DDL, writes, probes, final verification and commit failures leave no durable change", async () => {
	const w = await sqliteWorld(single);
	const { db, owner, observer } = w;
	try {
		db.exec("INSERT INTO \"user\"(id) VALUES ('u')");
		const before = versions(observer);
		const migration = createMembershipLedgerMigrator({ dialect: "sqlite", ledger });
		for (const prefix of [
			...migration.statements(),
			'INSERT INTO main."rb_deployment"',
			'INSERT INTO main."rb_family"',
			'INSERT INTO main."rb_binding"',
			'CREATE TABLE main."rblm_deployment_anchor"',
			'INSERT INTO main."rblm_deployment_anchor"',
			"CREATE TRIGGER main.",
			"ROLLBACK TO rb_ledger_migration",
			"RELEASE rb_ledger_migration",
			"COMMIT",
			"SELECT hex(CAST('A' AS BLOB)) AS rb_encoding, (SELECT",
		]) {
			const failure = Error("injected");
			let hit = false;
			const probe = instrument(db, (sql, stage) => {
				if (
					!hit &&
					sql.startsWith(prefix) &&
					stage === (prefix === "COMMIT" ? "before" : "after")
				) {
					hit = true;
					throw failure;
				}
			});
			await expect(owner.enroll(probe.handle)).rejects.toBe(failure);
			expect(hit).toBe(true);
			probe.check();
			expect(db.inTransaction).toBe(false);
			expect(versions(observer)).toEqual(before);
			expect(
				observer
					.query(
						"SELECT name FROM sqlite_schema WHERE name IN ('rb_deployment','rblm_deployment_anchor')",
					)
					.all(),
			).toEqual([]);
		}
		const finalization = Error("finalize");
		const bad = instrument(db, (sql, stage) => {
			if (sql.startsWith("INSERT INTO main.") && stage === "finalize") throw finalization;
		});
		await expect(owner.enroll(bad.handle)).rejects.toBe(finalization);
		bad.check();
		expect(versions(observer)).toEqual(before);
		const lost = Error("lost commit response");
		const uncertain = instrument(db, (sql, stage) => {
			if (sql === "COMMIT" && stage === "after") throw lost;
		});
		await expect(owner.enroll(uncertain.handle)).rejects.toBe(lost);
		uncertain.check();
		observer.exec("PRAGMA busy_timeout=0;PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL");
		expect(await owner.enroll(observer)).toEqual(replay);
	} finally {
		w.close();
	}
});

test("competing WAL writer stays out through discovery and each savepoint is local", async () => {
	const w = await sqliteWorld();
	try {
		w.observer.exec("PRAGMA busy_timeout=0");
		let blocked = false;
		const probe = instrument(w.db, (sql, stage) => {
			if (sql.startsWith("INSERT INTO main.") && stage === "before" && !blocked) {
				expect(() => w.observer.exec("INSERT INTO member VALUES ('a','u','M','')")).toThrow();
				blocked = true;
			}
		});
		expect(await w.owner.enroll(probe.handle)).toEqual(created);
		expect(blocked).toBe(true);
		probe.check();
		expect(probe.trace[0]).toBe("BEGIN IMMEDIATE");
		expect(probe.trace.at(-1)).toBe("COMMIT");
		const scopes = probe.trace.filter((s) => s.startsWith("SAVEPOINT ")).map((s) => s.slice(10));
		expect(scopes.filter((s) => s.includes("structure"))).toHaveLength(1);
		expect(probe.trace.filter((s) => s.startsWith("ROLLBACK TO ")).map((s) => s.slice(12))).toEqual(
			scopes,
		);
		expect(probe.trace.filter((s) => s.startsWith("RELEASE ")).map((s) => s.slice(8))).toEqual(
			scopes,
		);
		const before = versions(w.observer);
		const rollback = instrument(w.db, () => {});
		expect(await w.owner.enroll(rollback.handle)).toEqual(replay);
		expect(rollback.trace.at(-1)).toBe("ROLLBACK");
		expect(rollback.trace).toContain("SAVEPOINT rb_ledger_migration");
		rollback.check();
		expect(versions(w.observer)).toEqual(before);
	} finally {
		w.close();
	}
});

test("outer rollback and close failure preserve first error and blacklist uncertain handle", async () => {
	const w = await sqliteWorld();
	try {
		const first = Error("original");
		const probe = instrument(w.db, (sql, stage) => {
			if (stage === "before" && sql === "ROLLBACK") throw Error("rollback");
			if (sql.startsWith("CREATE TABLE main.") && stage === "before") throw first;
		});
		let discarded = false;
		probe.handle.close = (force) => {
			discarded = force === true;
			w.db.close(true);
			throw Error("close");
		};
		await expect(w.owner.enroll(probe.handle)).rejects.toBe(first);
		expect(discarded).toBe(true);
		await expect(w.owner.enroll(probe.handle)).rejects.toMatchObject({
			reason: "dependency_unavailable",
		});
		probe.check();
	} finally {
		w.close();
	}
});

function forceRow(db: Database, table: string): void {
	const columns = db.prepare(`PRAGMA main.table_xinfo("${table}")`).all() as {
		name: string;
		type: string;
	}[];
	const values = columns.map((column) => {
		const type = column.type.toUpperCase();
		return type === "INTEGER" || type === "REAL" ? "0" : type === "BLOB" ? "X'00'" : `'x'`;
	});
	db.exec("PRAGMA foreign_keys = OFF");
	db.exec("PRAGMA ignore_check_constraints = ON");
	const triggers = db
		.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1")
		.all(table) as { name: string; sql: string }[];
	for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
	db.exec(
		`INSERT INTO "${table}" (${columns.map((column) => `"${column.name}"`).join(", ")}) VALUES (${values.join(", ")})`,
	);
	for (const trigger of triggers) db.exec(trigger.sql);
	db.exec("PRAGMA ignore_check_constraints = OFF");
	db.exec("PRAGMA foreign_keys = ON");
}

test("each residual control, authority, history or resource row independently prevents enrollment", async () => {
	const plan = captureBinding({ ...options(false, single) }, sqlite);
	const targets = plan.catalog.relations.filter(
		(t) =>
			["authority_state", "retry_state", "history"].includes(t.content) || t.role === "resource",
	);
	expect(targets.length).toBe(24);
	for (const t of targets) {
		const w = await sqliteWorld(single);
		try {
			forceRow(w.db, t.name);
			const before = versions(w.observer);
			expect([t.name, await w.owner.enroll(w.db)]).toEqual([t.name, denied("state_nonempty")]);
			expect(versions(w.observer)).toEqual(before);
		} finally {
			w.close();
		}
	}
}, 30000);

test("partial, incompatible, occupied and unanchored ledger sets never become fresh", async () => {
	const w = await sqliteWorld();
	try {
		const migration = createMembershipLedgerMigrator({ dialect: "sqlite", ledger });
		const ddl = migration.statements();
		w.db.exec(ddl[0] as string);
		expect(await w.owner.enroll(w.db)).toEqual(denied("ledger_partial"));
		for (const sql of ddl.slice(1)) w.db.exec(sql);
		w.db.exec("CREATE INDEX extra ON rb_family(family)");
		expect(await w.owner.enroll(w.db)).toEqual(denied("ledger_incompatible"));
		w.db.exec("DROP INDEX extra;INSERT INTO rb_deployment VALUES ('foreign','enrolled','{}','{}')");
		expect(await w.owner.enroll(w.db)).toEqual(denied("anchor_mismatch"));
		w.db.exec("DELETE FROM rb_deployment");
		expect(await w.owner.enroll(w.db)).toEqual(created);
		w.db.exec("UPDATE rb_family SET storage='{}'");
		expect(await w.owner.enroll(w.db)).toEqual(denied("enrollment_mismatch"));
		w.db.exec("DROP TABLE rblm_deployment_anchor");
		expect(await w.owner.enroll(w.db)).toEqual(denied("anchor_mismatch"));
	} finally {
		w.close();
	}
});

test("reserved store, changed registration cache and missing family registry withhold enrollment", async () => {
	const w = await sqliteWorld();
	try {
		w.db.exec("CREATE TABLE old_rolebook_owner(id TEXT)");
		expect(await w.owner.enroll(w.db)).toEqual(denied("boundary_unproven"));
		w.db.exec(
			"DROP TABLE old_rolebook_owner;UPDATE rolebook_sharing_descriptor_binding SET collation_validation='{}'",
		);
		expect(await w.owner.enroll(w.db)).toEqual(denied("catalog_mismatch"));
		w.db.exec("DELETE FROM rolebook_sharing_descriptor_binding");
		expect(await w.owner.enroll(w.db)).toEqual(denied("catalog_mismatch"));
	} finally {
		w.close();
	}
});

test("generation-one evidence works on strict reads and owned writes, including the empty-page tenant check", async () => {
	const w = await sqliteWorld(single);
	try {
		w.db.exec("INSERT INTO \"user\"(id) VALUES ('u')");
		expect(await w.owner.enroll(w.db)).toEqual(created);
		const verifier = createMembershipBindingVerifier(w.config, sqlite);
		const executor: QueryExecutor = {
			async query(sql, values = []) {
				const stmt = w.observer.prepare(sql);
				try {
					return { rows: stmt.all(...(values as never[])) } as never;
				} finally {
					stmt.finalize();
				}
			},
		};
		const input = {
			tenantId: "workspace",
			subjects: [{ id: "u", type: "user", expectedGeneration: 1n }],
		};
		const read = await verifier.verify({ ...input, purpose: "read", executor });
		expect(read).toEqual({
			verified: true,
			evidence: {
				tenantId: "workspace",
				deploymentId: "dep",
				mode: "single",
				subjects: [{ id: "u", type: "user", generation: 1n }],
			},
		});
		expect(
			await withSqliteBindingWrite(w.db, verifier, (lease) =>
				verifier.verify({ ...input, purpose: "write", lease }),
			),
		).toEqual(read);
		expect(
			await verifier.verify({ tenantId: "foreign", subjects: [], executor, purpose: "read" }),
		).toEqual({ verified: false, reason: "foreign_tenant" });
	} finally {
		w.close();
	}
});

test("replay never repairs moved tenants, changed eligibility, generation or foreign rows", async () => {
	const w = await sqliteWorld();
	try {
		const { db, owner, observer } = w;
		db.exec(`INSERT INTO "user" VALUES ('u','A',0);INSERT INTO member VALUES ('a','u','M','')`);
		expect(await owner.enroll(db)).toEqual(created);
		for (const [alter, undo] of [
			["UPDATE member SET org='b'", "UPDATE member SET org='a'"],
			["UPDATE member SET status=NULL", "UPDATE member SET status=''"],
			["UPDATE rb_binding SET generation=2", "UPDATE rb_binding SET generation=1"],
			["UPDATE rb_binding SET state='retired'", "UPDATE rb_binding SET state='active'"],
			["UPDATE rb_family SET status='pending'", "UPDATE rb_family SET status='enrolled'"],
			[
				"INSERT INTO rb_binding SELECT deployment_id,'b',subject_type,subject_id,mode,generation,state,membership_incarnation,user_incarnation FROM rb_binding",
				"DELETE FROM rb_binding WHERE tenant_id='b'",
			],
		] as const) {
			db.exec(alter);
			const before = versions(observer);
			expect(await owner.enroll(db)).toEqual(denied("enrollment_mismatch"));
			expect(versions(observer)).toEqual(before);
			db.exec(undo);
		}
		expect(await owner.enroll(db)).toEqual(replay);
	} finally {
		w.close();
	}
});

test("64 families retain their complete physical catalog and one global state boundary", async () => {
	const w = await sqliteWorld(single, 64);
	try {
		expect(await w.owner.enroll(w.db)).toEqual(created);
		expect(w.observer.query("SELECT count(*) AS n FROM rb_family").get()).toEqual({ n: 64 });
		w.db.exec("INSERT INTO f63s(tenant_id,id,version) VALUES('outside','r',0)");
		expect(await w.owner.enroll(w.db)).toEqual(denied("state_nonempty"));
	} finally {
		w.close();
	}
}, 60000);

for (const [count, size] of [
	[63, MiB],
	[1, 32 * MiB - 1],
] as const) {
	test(`SQLite bounds scan and facts responses for ${count} × ${size} bytes`, async () => {
		const w = await sqliteWorld({
			...single,
			user: { eligibility: { column: "account", equals: "x".repeat(size) } },
		});
		try {
			w.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count})
				INSERT INTO "user"(id,account) SELECT CAST(i AS TEXT),printf('%.*c',${size},'x') FROM n`);
			for (const expected of count === 1 ? [denied("batch_limit")] : [created, replay]) {
				const meter = responseMeter();
				const { handle } = instrument(w.db, (sql, stage, rows) => {
					if (stage === "after" && rows) meter.measure(sql, rows);
				});
				expect(await w.owner.enroll(handle)).toEqual(expected);
				expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
				expect(meter.stats.scans > 0).toBe(count !== 1);
				if (count === 1) expect(meter.stats.facts).toBe(0);
				else expect(meter.stats.facts).toBeGreaterThan(1);
			}
		} finally {
			w.close();
		}
	}, 60000);
}

test("empty SQLite source refuses oversized configuration before first and replay reads", async () => {
	const w = await sqliteWorld(single);
	try {
		for (const expected of [created, replay]) {
			for (const equals of ["\x01".repeat(6 * MiB), "x".repeat(33 * MiB)]) {
				const large = createMembershipEnroller(
					{
						...w.config,
						tenancy: { ...single, user: { eligibility: { column: "account", equals } } },
					},
					sqlite,
				);
				const { handle, trace } = instrument(w.db, () => {});
				expect(await large.enroll(handle)).toEqual(denied("batch_limit"));
				expect(
					trace.some((sql) => /rblm_deployment_anchor|rb_deployment|AS u_id_long/.test(sql)),
				).toBe(false);
			}
			expect(await w.owner.enroll(w.db)).toEqual(expected);
		}
	} finally {
		w.close();
	}
}, 60000);

test("SQLite compares 64 wide bindings on creation and replay", async () => {
	const w = await sqliteWorld(single);
	try {
		w.db.exec(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<64) INSERT INTO "user"(id) SELECT CAST(i AS TEXT) FROM n`,
		);
		const owner = createMembershipEnroller(
			{ ...w.config, deploymentId: "d".repeat(524288) },
			sqlite,
		);
		for (const expected of [created, replay]) {
			const meter = responseMeter();
			const { handle, trace } = instrument(w.db, (sql, stage, rows) => {
				if (stage === "after" && rows) meter.measure(sql, rows);
			});
			expect(await owner.enroll(handle)).toEqual(expected);
			expect(trace.some((sql) => sql.includes("WHERE (r.deployment_id COLLATE"))).toBe(true);
			expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
		}
	} finally {
		w.close();
	}
}, 60000);

test("SQLite seeks by family alone across bounded pages on creation and replay", async () => {
	const w = await sqliteWorld(single, 32);
	try {
		const enroll = sqliteEnrollment(wideFamilies(w.config, false));
		for (const expected of [created, replay]) {
			w.db.exec("BEGIN IMMEDIATE");
			const meter = responseMeter();
			let seeks = 0;
			const result = await enroll(async (sql, values) => {
				const stmt = w.db.prepare(sql);
				try {
					const rows = stmt.all(...values) as Record<string, unknown>[];
					if (sql.includes("WHERE r.family COLLATE")) seeks++;
					meter.measure(sql, rows);
					return rows;
				} finally {
					stmt.finalize();
				}
			});
			expect(result).toEqual(expected);
			w.db.exec(expected === created ? "COMMIT" : "ROLLBACK");
			expect(seeks).toBeGreaterThan(0);
			expect(meter.stats.max).toBeLessThanOrEqual(64 * MiB);
		}
	} finally {
		w.close();
	}
}, 60000);
