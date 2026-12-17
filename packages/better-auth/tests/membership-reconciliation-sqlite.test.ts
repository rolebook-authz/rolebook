import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { bindReconciliation } from "../src/membership-reconciliation-actions.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { profile, verifyDeployment } from "../src/membership-reconciliation-plan.js";
import { sqliteLayout } from "../src/membership-reconciliation-sqlite.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
test("SQLite retirement and rejoin retain the tombstone and burn the old tenure", async () => {
	const w = await fixture();
	try {
		const { gate, request, query } = w;
		expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
		expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
		expect(await gate.finish(request("finish"))).toEqual({ status: "already_applied" });
		const next = { intent: "rejoin", nextM: "next", operationId: "next" } as const;
		expect(await gate.start(request("start", next))).toMatchObject({ reason: "conflict" });
		await query("UPDATE member SET tenure='next' WHERE uid='alice'");
		expect(await gate.start(request("start", next))).toEqual({ status: "blocked" });
		expect(await gate.finish(request("finish", next))).toEqual({ status: "rebound" });
		expect(await query("SELECT generation,state FROM rb_binding WHERE subject_id='alice'")).toEqual(
			[{ generation: 2, state: "active" }],
		);
	} finally {
		await w.close();
	}
});

test("suspension, changed proposal and ABA reversal preserve the exact generation fence", async () => {
	const w = await fixture();
	try {
		const { gate, request, query } = w;
		const change = { intent: "replace", nextM: "m2" } as const;
		await query("UPDATE member SET status='off' WHERE uid='alice'");
		expect(await gate.start(request("start", change))).toMatchObject({ reason: "conflict" });
		await query("UPDATE member SET status='on' WHERE uid='alice'");
		expect(await gate.start(request("start", change))).toMatchObject({ reason: "conflict" });
		await query("UPDATE member SET tenure='m2' WHERE uid='alice'");
		expect(await gate.start(request("start", change))).toEqual({ status: "blocked" });
		expect(await gate.start(request("start", change))).toEqual({ status: "blocked" });
		await query("UPDATE member SET tenure='m-alice' WHERE uid='alice'");
		expect(await gate.finish(request("finish", change))).toMatchObject({ reason: "conflict" });
		expect(await query("SELECT state,generation FROM rb_binding WHERE subject_id='alice'")).toEqual(
			[{ state: "reconciling", generation: 1 }],
		);
		await query("UPDATE member SET tenure='m2' WHERE uid='alice'");
		expect(await gate.finish(request("finish", change))).toEqual({ status: "rebound" });
		await query("UPDATE member SET tenure='m-alice' WHERE uid='alice'");
		expect(
			await gate.start(
				request("start", {
					...change,
					operationId: "aba",
					nextM: "m-alice",
					expectedGeneration: 2n,
					oldM: "m2",
				}),
			),
		).toMatchObject({ reason: "conflict" });
		expect(await query("SELECT revision FROM rblm_rec_tenant_counter")).toEqual([{ revision: 2 }]);
	} finally {
		await w.close();
	}
});

test("global account replacement freezes first and requires each tenant and fresh tenure", async () => {
	const w = await fixture("sqlite", { account: true, twoTenants: true });
	try {
		const { query, request, gate } = w;
		const replace = { intent: "replace", nextM: "m2", nextU: "new" } as const;
		await query(`UPDATE "user" SET account='new' WHERE id='alice'`);
		expect(await gate.start(request("start", replace))).toMatchObject({ reason: "conflict" });
		await query("UPDATE member SET tenure='m2' WHERE uid='alice'");
		expect(
			await gate.start(request("start", { ...replace, sessionsInvalidated: false })),
		).toMatchObject({ reason: "invalid_authority" });
		const head = () =>
			query("SELECT current_u,state FROM rblm_rec_account_head WHERE subject_id='alice'");
		for (const tenantId of ["t", "u"]) {
			const scope = { ...replace, tenantId };
			expect(await gate.start(request("start", scope))).toEqual({ status: "blocked" });
			expect(await head()).toEqual([{ current_u: "a-alice", state: "frozen" }]);
			if (tenantId === "t") {
				await query("INSERT INTO member VALUES ('z','alice','third','on')");
				expect(await gate.finish(request("finish", scope))).toMatchObject({ reason: "conflict" });
				await query("DELETE FROM member WHERE tenant='z'");
			}
			expect(await gate.finish(request("finish", scope))).toEqual({ status: "rebound" });
		}
		expect(await head()).toEqual([{ current_u: "new", state: "active" }]);
		await query(`UPDATE "user" SET account='a-alice' WHERE id='alice'`);
		await query("UPDATE member SET tenure='m3' WHERE uid='alice'");
		expect(
			await gate.start(
				request("start", {
					...replace,
					expectedGeneration: 2n,
					operationId: "reuse",
					nextM: "m3",
					nextU: "a-alice",
					oldU: "new",
					oldM: "m2",
				}),
			),
		).toMatchObject({ reason: "conflict" });
	} finally {
		await w.close();
	}
});

for (const account of [true, false])
	test(`single tenant replacement requires a fresh account ${account}`, async () => {
		const w = await fixture("sqlite", { single: true, account });
		try {
			await w.query(`UPDATE "user" SET account='new' WHERE id='alice'`);
			const change = { intent: "replace", nextU: "new" } as const;
			expect(await w.gate.start(w.request("start", change))).toMatchObject(
				account ? { status: "blocked" } : { reason: "conflict" },
			);
			if (account)
				expect(await w.gate.finish(w.request("finish", change))).toEqual({ status: "rebound" });
		} finally {
			await w.close();
		}
	});

test("offline arming seal, namespace, immutable records and overflow fail closed", async () => {
	const w = await fixture();
	try {
		const { query, gate, request } = w;
		expect(
			await query("SELECT initial_count,length(sha256_digest) AS size FROM rblm_rec_arming"),
		).toEqual([{ initial_count: 3, size: 64 }]);
		expect(
			await query("SELECT name FROM sqlite_schema WHERE name GLOB 'rblm_rec_*' AND type='table'"),
		).toHaveLength(9);
		await expect(w.offline((q) => w.arm.arm(q, w.pinned))).rejects.toThrow();
		for (const table of [
			"rblm_deployment_anchor",
			"rblm_rec_history",
			"rblm_rec_arming",
			"rblm_rec_tenure_claim",
		]) {
			await expect(query(`DELETE FROM ${table}`)).rejects.toThrow();
		}
		await expect(
			query("UPDATE rblm_rec_tenant_counter SET revision=9223372036854775807"),
		).rejects.toThrow();
		await query(
			"INSERT INTO rolebook_control_tenant_writer_barrier (tenant_id,revision) VALUES ('t',9223372036854775807)",
		);
		expect(await gate.start(request("start"))).toMatchObject({ reason: "exhausted" });
		await query("UPDATE rolebook_control_tenant_writer_barrier SET revision=1");
		await query("CREATE TABLE rblm_rec_extension (a TEXT)");
		expect(await gate.start(request("start"))).toMatchObject({ reason: "unproven" });
	} finally {
		await w.close();
	}
});

test("busy writer retries preserve the captured request, a WAL reader retains its coherent old snapshot", async () => {
	let resume!: () => void, signal!: () => void;
	const resumed = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const waiting = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const w = await fixture("sqlite", {
		wait: async () => {
			signal();
			await resumed;
		},
	});
	const db = w.db;
	if (!db) throw Error();
	try {
		db.exec("BEGIN IMMEDIATE");
		const mutable = { ...w.request("start") };
		const started = w.gate.start(mutable);
		await waiting;
		mutable.operationId = "changed";
		db.exec("ROLLBACK;BEGIN");
		const read = () => db.query("SELECT state FROM rb_binding WHERE subject_id='alice'").get();
		expect(read()).toEqual({ state: "active" });
		resume();
		expect(await started).toEqual({ status: "blocked" });
		expect(read()).toEqual({ state: "active" });
		db.exec("ROLLBACK");
		expect(read()).toEqual({ state: "reconciling" });
		expect(await w.query("SELECT operation_id FROM rblm_rec_job")).toEqual([
			{ operation_id: "op" },
		]);
	} finally {
		resume();
		if (db.inTransaction) db.exec("ROLLBACK");
		await w.close();
	}
});

for (const sql of [
	"UPDATE member SET tenure='drift' WHERE uid='alice'",
	"DELETE FROM rb_binding WHERE subject_id='alice'",
	"CREATE TABLE rblm_rec_intruder(x TEXT)",
	"INSERT INTO items (tenant_id,id,version) VALUES ('t','r','1')",
])
	test(`offline arming refuses ${sql}`, async () => {
		await expect(
			fixture("sqlite", {
				beforeArm: async (q) => {
					await q(sql, []);
				},
			}),
		).rejects.toThrow();
	});
test("maximum family catalog arms and verifies all 594 structure relations", async () => {
	const w = await fixture("sqlite", { families: 64 });
	try {
		expect(w.c.catalog.families).toHaveLength(64);
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
}, 30000);

test("an authority revoked while waiting on the SQLite writer cannot commit the barrier", async () => {
	let signal!: () => void;
	const paused = new Promise<void>((resolve) => {
		signal = resolve;
	});
	let release!: () => void;
	const resumed = new Promise<void>((resolve) => {
		release = resolve;
	});
	const w = await fixture("sqlite", {
		wait: async () => {
			signal();
			await resumed;
		},
	});
	const { db, query, gate, issuer } = w;
	if (!db) throw Error();
	try {
		db.exec("BEGIN IMMEDIATE");
		const request = w.request("start");
		const pending = gate.start(request);
		await paused;
		issuer.revoke(request.authority);
		db.exec("ROLLBACK");
		release();
		expect(await pending).toEqual({ status: "refused", reason: "invalid_authority" });
		expect(await query("SELECT * FROM rblm_rec_job")).toEqual([]);
		expect(await query("SELECT state FROM rb_binding WHERE subject_id='alice'")).toEqual([
			{ state: "active" },
		]);
	} finally {
		release();
		if (db.inTransaction) db.exec("ROLLBACK");
		await w.close();
	}
});

test("a suspended replacement tuple cannot satisfy the old permanent removal receipt", async () => {
	const w = await fixture("sqlite", { account: true });
	try {
		await w.query("UPDATE member SET status='off',tenure='replacement' WHERE uid='alice'");
		expect(await w.gate.start(w.request("start"))).toMatchObject({ reason: "conflict" });
		expect(await w.query("SELECT * FROM rblm_rec_job")).toEqual([]);
	} finally {
		await w.close();
	}
});

const replacement = "\uFFFDa";
const malformed = "CAST(X'FF61' AS TEXT)";
const unproven = { status: "refused", reason: "unproven" } as const;

// Simulate a restored row with the original immutable guard still in place.
async function restore(w: Fixture, guard: string, sql: string) {
	const [trigger] = await w.query("SELECT sql FROM sqlite_schema WHERE name=?", [guard]);
	await w.query(`DROP TRIGGER ${guard}`);
	await w.query(sql);
	await w.query(String(trigger?.sql));
}

for (const [table, guard] of [
	["rblm_deployment_anchor", "rblm_anchor_no_update"],
	["rb_deployment", ""],
	["rb_family", ""],
	["rblm_rec_arming", "rblm_rec_arming_no_update"],
] as const)
	test(`SQLite checks sealed deployment_id bytes in ${table}`, async () => {
		const w = await fixture("sqlite", { deploymentId: replacement });
		try {
			const change = async (value: string) => {
				await w.query("PRAGMA foreign_keys=OFF");
				const sql = `UPDATE ${table} SET deployment_id=${value}`;
				if (guard) await restore(w, guard, sql);
				else await w.query(sql);
				await w.query("PRAGMA foreign_keys=ON");
			};
			await change(malformed);
			expect(await w.gate.start(w.request("start"))).toEqual(unproven);
			await change(`'${replacement}'`);
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		} finally {
			await w.close();
		}
	});

for (const [field, sealKey] of [
	["sha256_digest", "witness"],
	["layout_digest", "layout"],
] as const)
	test(`SQLite checks sealed ${field} bytes before reading the layout`, async () => {
		const w = await fixture();
		try {
			// A real hash cannot contain U+FFFD. Supply the matching decoded seal
			// and stop at the next read so a later hash mismatch cannot mask this check.
			const pad = "a".repeat(62);
			await restore(
				w,
				"rblm_rec_arming_no_update",
				`UPDATE rblm_rec_arming SET ${field}=${malformed} || '${pad}'`,
			);
			const s = session(w.c, async (sql, values) => {
				if (sql === "PRAGMA database_list") throw Error("unchecked digest reached layout");
				return w.raw(sql, values);
			});
			await expect(
				verifyDeployment(s, { ...w.seal, [sealKey]: replacement + pad }),
			).rejects.toMatchObject({ reason: "unproven" });
		} finally {
			await w.close();
		}
	});

for (const field of ["tenure", "account"])
	test(`SQLite checks sealed generation-one ${field} bytes with a matching claim`, async () => {
		const w = await fixture("sqlite", { account: true, otherUser: replacement });
		try {
			const value = `'${field === "tenure" ? "m" : "a"}-' || ${malformed}`;
			for (const table of ["history", `${field}_claim`])
				await restore(
					w,
					`rblm_rec_${table}_no_update`,
					`UPDATE rblm_rec_${table} SET ${field}=${value} WHERE subject_id='${replacement}'`,
				);
			expect(await w.gate.start(w.request("start"))).toEqual(unproven);
		} finally {
			await w.close();
		}
	});

for (const field of ["deployment_id", "subject_id", "membership_incarnation", "user_incarnation"])
	test(`SQLite checks offline binding ${field} bytes before copying enrollment`, async () => {
		// Isolate the binding scan. Restore the original bytes before any
		// subsequent foreign-key, claim or source lookup can detect the change.
		let scanned = false;
		const attempt = fixture("sqlite", {
			deploymentId: replacement,
			otherUser: replacement,
			account: true,
			armDriver(q) {
				return async (sql, values) => {
					if (!sql.includes('FROM main."rb_binding" ORDER BY')) return q(sql, values);
					scanned = true;
					await q("SAVEPOINT damage", []);
					await q("PRAGMA defer_foreign_keys=ON", []);
					const prefix =
						field === "membership_incarnation" ? "m-" : field === "user_incarnation" ? "a-" : "";
					await q(`UPDATE rb_binding SET ${field}='${prefix}' || ${malformed} WHERE subject_id=?`, [
						replacement,
					]);
					const rows = await q(sql, values);
					await q("ROLLBACK TO damage", []);
					await q("RELEASE damage", []);
					await q("PRAGMA defer_foreign_keys=OFF", []);
					return rows;
				};
			},
		});
		await expect(attempt.then((w) => w.close())).rejects.toMatchObject({ reason: "unproven" });
		expect(scanned).toBe(true);
	});

for (const [field, sql] of [
	["tenant", `INSERT INTO member VALUES (${malformed},'alice','other','off')`],
	["subject", `INSERT INTO member VALUES ('t',${malformed},'other','off')`],
	["single user", `INSERT INTO "user" VALUES (${malformed},'other')`],
] as const)
	test(`SQLite checks offline source ${field} bytes even outside the eligible set`, async () => {
		const attempt = fixture("sqlite", {
			single: field === "single user",
			otherUser: replacement,
			async beforeArm(q) {
				await q(sql, []);
			},
		});
		await expect(attempt.then((w) => w.close())).rejects.toMatchObject({ reason: "unproven" });
	});

for (const field of ["type", "name", "tbl_name", "sql"])
	test(`SQLite checks schema ${field} bytes before hashing`, async () => {
		const w = await fixture();
		try {
			// Exercise the real projection without editing sqlite_schema. Include
			// the NULL SQL of an automatic index in the same snapshot.
			const read = (value: string) =>
				sqliteLayout(
					session(w.c, (sql, values) => {
						const row = ["type", "name", "tbl_name", "sql"].map((name) =>
							name === field ? value : "'rblm_rec_extra'",
						);
						return w.raw(
							sql.replace(
								"FROM main.sqlite_schema",
								`FROM (SELECT type,name,tbl_name,sql FROM main.sqlite_schema UNION ALL SELECT ${row.join(",")})`,
							),
							values,
						);
					}),
				);
			expect(await read(`'${replacement}'`)).toHaveLength(64);
			await expect(read(malformed)).rejects.toMatchObject({ reason: "unproven" });
		} finally {
			await w.close();
		}
	});

for (const [role, field] of [
	["control_descriptorProfile", "profile_id"],
	["descriptor_hierarchy_binding", "profile_id"],
	["sharing_descriptor_binding", "descriptor_binding"],
	["control_tenantKeyCodec", "profile_id"],
] as const)
	test(`SQLite checks profile bytes for ${role}`, async () => {
		const w = await fixture();
		try {
			// Isolate each registration, including the codec seed normally
			// supplied only by PostgreSQL, with a matching decoded expectation.
			const { catalog } = w.c;
			const relation = catalog.relations.find((r) => r.role === "control_descriptorProfile");
			if (!relation) throw Error();
			const c = {
				...w.c,
				catalog: {
					...catalog,
					relations: [{ ...relation, role }],
					control: { ...catalog.control, profileId: replacement },
					families: catalog.families.map((f) => ({
						...f,
						storage: { ...f.storage, descriptorBinding: replacement },
					})),
				},
			};
			const read = (value: string) =>
				profile(
					session(c, (sql, values) =>
						w.raw(
							sql.replace(
								/ FROM .+ LIMIT/,
								` FROM (SELECT ${field === "profile_id" ? value : "NULL"} AS profile_id,${field === "descriptor_binding" ? value : `'${replacement}'`} AS descriptor_binding,'item' AS resource_type,'rb_item' AS sharing_table_prefix,1 AS version,'unbound' AS state,NULL AS codec) LIMIT`,
							),
							values,
						),
					),
				);
			await read(`'${replacement}'`);
			await expect(read(malformed)).rejects.toMatchObject({ reason: "unproven" });
		} finally {
			await w.close();
		}
	});

test("SQLite checks frozen cross-tenant bytes and the sealed restore_epoch before activation", async () => {
	const w = await fixture("sqlite", { account: true, twoTenants: true, epoch: replacement });
	try {
		const { gate, request, query } = w;
		const change = { intent: "replace", nextM: replacement, nextU: "new" } as const;
		await query(`UPDATE "user" SET account='new' WHERE id='alice'`);
		await query("UPDATE member SET tenure=? WHERE uid='alice'", [replacement]);
		for (const tenantId of ["t", "u"])
			expect(await gate.start(request("start", { ...change, tenantId }))).toEqual({
				status: "blocked",
			});
		expect(await gate.finish(request("finish", change))).toEqual({ status: "rebound" });
		const finish = () => gate.finish(request("finish", { ...change, tenantId: "u" }));
		const frozen = async () => {
			expect(await finish()).toEqual(unproven);
			expect(
				await query("SELECT state,current_u FROM rblm_rec_account_head WHERE subject_id='alice'"),
			).toEqual([{ state: "frozen", current_u: "a-alice" }]);
			expect(
				await query(
					"SELECT state,generation FROM rb_binding WHERE subject_id='alice' AND tenant_id='u'",
				),
			).toEqual([{ state: "reconciling", generation: 1 }]);
		};
		await query(
			`UPDATE rb_binding SET membership_incarnation=${malformed} WHERE tenant_id='t' AND subject_id='alice'`,
		);
		await frozen();
		await query(
			"UPDATE rb_binding SET membership_incarnation=? WHERE tenant_id='t' AND subject_id='alice'",
			[replacement],
		);
		await query(`INSERT INTO member VALUES (${malformed},'alice','other','on')`);
		await frozen();
		await query(`DELETE FROM member WHERE tenant=${malformed}`);
		await restore(
			w,
			"rblm_rec_arming_no_update",
			`UPDATE rblm_rec_arming SET restore_epoch=${malformed}`,
		);
		await frozen();
		await restore(
			w,
			"rblm_rec_arming_no_update",
			`UPDATE rblm_rec_arming SET restore_epoch='${replacement}'`,
		);
		expect(await finish()).toEqual({ status: "rebound" });
	} finally {
		await w.close();
	}
});

test("T5: hosted planning retries a busy BEGIN IMMEDIATE within its budget only", async () => {
	const w = await fixture("sqlite", { hosted: true });
	const other = new Database(w.filename);
	try {
		other.exec("PRAGMA busy_timeout=0");
		other.exec("BEGIN IMMEDIATE");
		setTimeout(() => other.exec("ROLLBACK"), 200);
		const started = performance.now();
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(performance.now() - started).toBeGreaterThanOrEqual(150);
		const short = bindReconciliation(w.c, w.seal, w.issuer, w.sharing, w.executor, 250, w.host);
		other.exec("BEGIN IMMEDIATE");
		const error = await short.finish(w.request("finish")).catch((e: Error) => e);
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		other.exec("ROLLBACK");
		expect(await w.query("SELECT state FROM rblm_rec_job")).toEqual([{ state: "pending" }]);
		expect((w.hostDb as Database).inTransaction).toBe(false);
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
	} finally {
		other.close();
		await w.close();
	}
});
