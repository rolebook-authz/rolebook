import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { createDecisionEvent } from "@rolebook/core";
import { decisionEventSql } from "../src/decision-store.js";

test("decision store paginates equal timestamps and refuses corrupted tenant payloads", async () => {
	const db = new Database(":memory:");
	try {
		db.exec(`CREATE TABLE events (
			tenant_id, decision_id, evaluated_at, surface, guarantee, actor_type, actor_id, credential_id,
			subject_type, subject_id, operation, resource_type, resource_id, outcome, code, payload, created_at,
			PRIMARY KEY (tenant_id, decision_id))`);
		const store = decisionEventSql("events", false, "0").store(async (fn) =>
			fn({
				async query(sql, params = []) {
					const rows = db.query(sql).all(...params) as Record<string, unknown>[];
					return {
						rows,
						rowCount: sql.startsWith("DELETE")
							? (db.query<{ n: number }, []>("SELECT changes() n").get()?.n ?? 0)
							: rows.length,
					};
				},
			}),
		);
		const make = () =>
			createDecisionEvent({
				surface: "core",
				guarantee: "best-effort",
				tenantId: "a",
				actor: { type: "user", id: "a" },
				operation: "read",
				resource: { type: "doc", id: "b" },
				code: "ALLOWED",
				outcome: "allowed",
				evaluatedAt: 100,
			});
		const ordered = [make(), make()].sort((a, b) => a.decisionId.localeCompare(b.decisionId));
		const [first, last] = ordered;
		if (!first || !last) throw new Error("Missing test event");
		const options = { signal: new AbortController().signal };
		for (const e of [...ordered, first]) await store.append(e, options);
		await expect(store.append({ ...first, operation: "write" }, options)).rejects.toThrow();
		const query = { tenantId: "a", limit: 1, since: 100, until: 101 };
		expect(await store.read(query)).toEqual([first]);
		expect(await store.read({ ...query, cursor: first })).toEqual([last]);
		await expect(
			store.read({ ...query, cursor: { evaluatedAt: 100, decisionId: "x" } }),
		).rejects.toThrow();
		await expect(store.read({ ...query, tenantId: "" })).rejects.toThrow();
		db.run("UPDATE events SET payload = ? WHERE decision_id = ?", [
			JSON.stringify({ ...first, tenantId: "b" }),
			first.decisionId,
		]);
		await expect(store.read(query)).rejects.toThrow();
		expect(await store.pruneDecisionEvents({ olderThan: 101 })).toBe(2);
	} finally {
		db.close();
	}
});
