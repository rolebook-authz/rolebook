import { expect, test } from "bun:test";
import { fixture } from "./membership-reconciliation-fixtures.js";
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
