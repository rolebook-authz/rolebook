import { expect, test } from "bun:test";
import { inFreshSchema, withClient } from "./fresh-schema.js";
import { postgresTestUrl } from "./postgres-gate.js";

test("a pg parse failure does not expose credentials", async () => {
	const secret = crypto.randomUUID();
	try {
		await withClient(`postgres://user:${secret}@[::1/db`, async () => {});
	} catch (error) {
		expect(Bun.inspect(error).includes(secret)).toBe(false);
		expect(error instanceof Error && error.message === "Invalid ROLEBOOK_POSTGRES_TEST_URL.").toBe(
			true,
		);
		return;
	}
	throw new Error("Expected pg to reject the malformed URL");
});

test.skipIf(!postgresTestUrl)("a schema collision leaves the original schema intact", async () => {
	const url = postgresTestUrl;
	if (!url) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	await inFreshSchema(url, async (admin, schema) => {
		const code = await inFreshSchema(url, async () => {}, schema).catch(
			(error: { code?: string }) => error.code,
		);
		expect(code).toBe("42P06");
		const result = await admin.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
		expect(result.rowCount).toBe(1);
	});
});
