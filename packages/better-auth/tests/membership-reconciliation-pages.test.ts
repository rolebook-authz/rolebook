import { expect, test } from "bun:test";
import { fixture } from "./membership-reconciliation-fixtures.js";

// Reconciliation reads SQLite evidence 256 rows at a time, seeking on the last key of each page.
test("a malformed audit row on the third page blocks retirement until it is repaired", async () => {
	const w = await fixture("sqlite");
	try {
		await w.query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<513)
 INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,occurred_at,idempotency_key)
 SELECT 'event','t',printf('r%03d',i),'user','boss','resource.initialized',1,'init' FROM seq`);
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		const setSubject = (value: string) =>
			w.query(`UPDATE rb_item_rolebook_audit SET subject_id=${value} WHERE resource_id='r513'`);
		await setSubject("CAST(X'FF61' AS TEXT)");
		expect(await w.gate.finish(w.request("finish"))).toEqual({
			status: "refused",
			reason: "unproven",
		});
		await setSubject("NULL");
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});
