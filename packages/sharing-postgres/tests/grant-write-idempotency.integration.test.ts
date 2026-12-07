import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresDelegationMigrations } from "../src/delegation-migrations.js";
import { createPostgresDelegationStore } from "../src/delegation-store.js";
import { withSerializableRetry } from "../src/sql.js";
import { pgliteExecutor } from "./policy-postgres-harness.js";

test("embedded PostgreSQL upgrades grant receipts and rejects table drift at replay", async () => {
	const db = new PGlite();
	try {
		const options = { schema: "public", tablePrefix: "embedded" };
		const steps = createPostgresDelegationMigrations(options);
		const install = async () => {
			for (const step of steps) await db.exec(step.sql);
		};
		await install();
		const store = createPostgresDelegationStore(options);
		const table = store.tables.writeIdempotency;
		await db.exec(`DROP TABLE "${table}"`);
		await install();
		const sql = pgliteExecutor(db);
		const key = {
			tenantId: "tenant",
			actor: { type: "user", id: "issuer" },
			op: "issueRoot" as const,
			idempotencyKey: "key",
		};
		const receipt = { intentDigest: `sha256:${"1".repeat(64)}`, grantId: "grant" };
		const read = () =>
			withSerializableRetry(sql, async (tx) => (await store.grantSession(tx)).readWrite?.(key));
		expect(await read()).toBeUndefined();
		await withSerializableRetry(sql, async (tx) => {
			const session = await store.grantSession(tx);
			expect(await session.claimWrite?.(key, receipt, 1)).toBe(true);
			expect(await session.claimWrite?.(key, receipt, 2)).toBe(false);
		});
		expect(await read()).toEqual(receipt);
		await db.exec(`ALTER TABLE "${table}" ADD COLUMN extra text`);
		await expect(read()).rejects.toThrow();
		await expect(install()).rejects.toThrow();
	} finally {
		await db.close();
	}
});
