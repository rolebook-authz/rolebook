import { test, expect } from "bun:test";
import { createMembershipActivator, verifyActivation } from "../src/membership-activation.js";
import { captureBinding } from "../src/membership-binding-config.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { replayWitness } from "../src/membership-reconciliation-plan.js";
import {
	membership,
	single,
	sqlite,
	sqliteWorld,
	versions,
} from "./membership-enrollment-fixtures.js";

for (const tenancy of [single, membership]) {
	test(`atomic activation and exact replay after source changes, ${tenancy.mode}`, async () => {
		const w = await sqliteWorld(tenancy);
		try {
			const owner = createMembershipActivator(w.config, sqlite);
			w.db.exec("INSERT INTO user VALUES ('a','A',0),('b','B',1)");
			if (tenancy === membership)
				w.db.exec("INSERT INTO member VALUES ('t','a','m',''),('t','b','n','')");
			const first = await owner.activate(w.db, "deploy");
			expect(first.status).toBe("activated");
			if (first.status === "refused") throw Error(first.reason);
			expect(first.seal.count).toBe(tenancy === membership ? "1" : "2");
			w.db.exec("UPDATE user SET disabled=1; INSERT INTO user VALUES ('c','C',0)");
			const before = versions(w.observer);
			expect(await owner.activate(w.db, "deploy")).toEqual({
				...first,
				status: "already_activated",
			});
			expect(await owner.activate(w.db, "other")).toEqual({
				status: "refused",
				reason: "activation_mismatch",
			});
			const bad = { ...first.seal, count: "0" };
			expect((await owner.activate(w.db, "deploy", bad)).status).toBe("refused");
			expect(versions(w.observer)).toEqual(before);
			await expect(
				verifyActivation(
					captureBinding(w.config, sqlite),
					bad,
					async (sql, values) => w.db.query(sql).all(...values) as Record<string, unknown>[],
				),
			).rejects.toThrow();
			w.db.exec(
				tenancy === single
					? "DROP TRIGGER rblm_rec_arming_no_update"
					: "DROP TRIGGER rblm_rec_operation_no_replace",
			);
			expect((await owner.activate(w.db, "deploy")).status).toBe("refused");
		} finally {
			w.close();
		}
	});
}
test("a conflicting pin rolls back the ledger and anchor", async () => {
	const w = await sqliteWorld(single);
	try {
		const before = versions(w.observer);
		expect(
			(
				await createMembershipActivator(w.config, sqlite).activate(w.db, "deploy", {
					epoch: "other",
					count: "0",
					witness: "bad",
					layout: "bad",
				})
			).status,
		).toBe("refused");
		expect(versions(w.observer)).toEqual(before);
		expect(
			w.db
				.query(
					"SELECT name FROM sqlite_schema WHERE name IN ('rb_binding','rblm_deployment_anchor','rblm_rec_arming')",
				)
				.all(),
		).toEqual([]);
	} finally {
		w.close();
	}
});
test("history batches preserve the exact enrollment witness across page boundaries", async () => {
	const w = await sqliteWorld(membership);
	try {
		for (let i = 0; i < 131; i++) {
			w.db.exec(
				`INSERT INTO user VALUES ('u${i}','a${i}',0);INSERT INTO member VALUES ('t','u${i}','m${i}','')`,
			);
		}
		const owner = createMembershipActivator(w.config, sqlite);
		const result = await owner.activate(w.db, "deploy");
		if (result.status === "refused") throw Error(result.reason);
		expect(result.seal.count).toBe("131");
		expect((await owner.activate(w.db, "deploy", result.seal)).status).toBe("already_activated");
		expect(w.db.query("SELECT COUNT(*) AS n FROM rblm_rec_tenure_claim").get()).toEqual({ n: 131 });
	} finally {
		w.close();
	}
});

test("the activation fence covers marker insertion and an uncertain commit is replayable", async () => {
	const w = await sqliteWorld(membership);
	try {
		w.db.exec("INSERT INTO user VALUES ('a','A',0); INSERT INTO member VALUES ('t','a','m','')");
		w.observer.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
		const owner = createMembershipActivator(w.config, sqlite);
		let committing = false,
			probes = 0;
		const connection = {
			get inTransaction() {
				return w.db.inTransaction;
			},
			prepare(sql: string) {
				const statement = w.db.prepare(sql);
				return {
					all(...values: never[]) {
						const rows = statement.all(...values);
						if (sql.startsWith('INSERT INTO "main"."rblm_rec_arming"')) {
							probes++;
							expect(() => w.observer.exec("INSERT INTO user VALUES ('b','B',0)")).toThrow();
							expect(() => w.observer.exec("UPDATE member SET status='off'")).toThrow();
							expect(
								w.observer.query("SELECT name FROM sqlite_schema WHERE name='rb_binding'").get(),
							).toBeNull();
							if (!committing) throw Error("failed after arming");
						}
						if (sql === "COMMIT") throw Error("lost commit response");
						return rows;
					},
					finalize() {
						statement.finalize();
					},
				};
			},
			close(force?: boolean) {
				w.db.close(force);
			},
		};
		await expect(owner.activate(connection, "deploy")).rejects.toThrow("failed after arming");
		expect(
			w.observer.query("SELECT name FROM sqlite_schema WHERE name='rb_binding'").get(),
		).toBeNull();
		committing = true;
		await expect(owner.activate(connection, "deploy")).rejects.toThrow("lost commit response");
		expect(probes).toBe(2);
		expect((await owner.activate(w.observer, "deploy")).status).toBe("already_activated");
	} finally {
		w.close();
	}
});

test("activation pins eligibility predicates, ledger names and enrolled catalog evidence", async () => {
	const w = await sqliteWorld(membership);
	try {
		const first = await createMembershipActivator(w.config, sqlite).activate(w.db, "deploy");
		if (first.status === "refused") throw Error(first.reason);
		const check = (config: typeof w.config) =>
			verifyActivation(
				captureBinding(config, sqlite),
				first.seal,
				async (sql, values) => w.db.query(sql).all(...values) as Record<string, unknown>[],
			);
		await check(w.config);
		const user = {
			...membership.user,
			eligibility: { ...membership.user.eligibility, equals: true },
		};
		await expect(check({ ...w.config, tenancy: { ...membership, user } })).rejects.toThrow();
		await expect(
			check({ ...w.config, ledger: { ...w.config.ledger, bindings: "other_binding" } }),
		).rejects.toThrow();
		w.db.exec("UPDATE rb_deployment SET catalog='{}'");
		await expect(check(w.config)).rejects.toThrow();
	} finally {
		w.close();
	}
});

test("replay rejects oversized fields, hex expansion and excess keys before projecting history", async () => {
	const w = await sqliteWorld(membership);
	try {
		let projections = 0;
		const s = session(captureBinding(w.config, sqlite), async (sql, values) => {
			if (!sql.includes("sum(cost)")) projections++;
			return w.db.query(sql).all(...values) as Record<string, unknown>[];
		});
		w.db.exec(
			"CREATE TABLE rblm_rec_history(tenant_id TEXT,subject_id TEXT,tenure TEXT,account TEXT,generation INTEGER,phase TEXT)",
		);
		for (const [count, width] of [
			[1, 4097],
			[5500, 4096],
			[100001, 1],
		] as const) {
			w.db.exec(`DELETE FROM rblm_rec_history;
 WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${count})
 INSERT INTO rblm_rec_history SELECT 't',i,printf('%0*d',${width},1),NULL,1,'admit' FROM seq`);
			await expect(
				replayWitness(s, { epoch: "e", layout: "l", witness: "w", count: String(count) }),
			).rejects.toThrow();
			expect(projections).toBe(0);
		}
	} finally {
		w.close();
	}
});
