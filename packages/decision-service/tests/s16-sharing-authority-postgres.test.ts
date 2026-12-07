// Qualifies the PostgreSQL Sharing authority provider against real Sharing tables (PGlite, built by
// the real `@rolebook/sharing-postgres` migrations). See tests/fixtures/sharing-authority-contract.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decode, loadInput } from "./fixtures/sharing-authority-contract.js";
import { type EngineDatabase, openPostgres } from "./fixtures/sharing-authority-engines.js";
import { sharingAuthorityQualification } from "./fixtures/sharing-authority-suite.js";

sharingAuthorityQualification("PostgreSQL", openPostgres);

describe("PostgreSQL expiry at microsecond precision", () => {
	// The load's clock is pinned to this instant by rewriting the one `clock_timestamp()` read.
	const NOW = "2026-12-02T10:00:00.123456Z";
	let database: EngineDatabase;
	beforeAll(async () => {
		database = await openPostgres();
		const insert = `INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ($1, $2, $3, $4, $5, '2000-01-01T00:00:00Z', 'user', 'seed', $6)`;
		// A deny 500 microseconds after the load's instant, in the same millisecond: still live.
		await database.exec(insert, [
			"tenant-acme",
			"p2",
			"user",
			"frank",
			"blocked",
			"2026-12-02T10:00:00.123956Z",
		]);
		// An editor membership of frank's team expiring exactly at the load's instant: expired.
		await database.exec(insert, ["tenant-acme", "p2", "team", "ops", "editor", NOW]);
	}, 60_000);
	afterAll(async () => {
		await database.close();
	});

	test("a deny expiring later in the same millisecond is served; one expiring at the instant is not", async () => {
		let rewrites = 0;
		const provider = database.rewritten((sql) => {
			if (!sql.includes("clock_timestamp()")) return sql;
			rewrites += 1;
			return sql.replace("clock_timestamp()", `'${NOW}'::timestamptz`);
		});
		const result = await provider.load(
			loadInput("acme", { type: "user", id: "frank" }, { type: "project", id: "p2" }),
		);
		expect(rewrites).toBe(1);
		const document = decode(result);
		expect(document?.binding.assignments).toEqual([
			{
				subject: { type: "user", id: "frank" },
				role: "project_blocked",
				scope: { resource: { type: "project", id: "p2" }, appliesTo: "self" },
			},
		]);
		expect(document?.["observedAtMs"]).toBe(Date.parse(NOW));
	});
});
