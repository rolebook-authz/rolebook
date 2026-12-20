import { test, expect } from "bun:test";
import { createMembershipActivator, verifyActivation } from "../src/membership-activation.js";
import { captureBinding } from "../src/membership-binding-config.js";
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
