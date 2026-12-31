import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { Pool } from "pg";
import { projectionContract } from "../../../.github/fixtures/identity-projection/contract.js";
import { createClerkPostgresIdentityProjectionKit } from "../src/postgres.js";
import { createClerkSqliteIdentityProjectionKit } from "../src/sqlite.js";
projectionContract(
	"clerk",
	createClerkPostgresIdentityProjectionKit,
	createClerkSqliteIdentityProjectionKit,
	(schema) =>
		new Pool({
			connectionString: process.env.ROLEBOOK_POSTGRES_TEST_URL,
			options: `-c search_path=${schema}`,
		}),
);

test("callback deadlines roll back Clerk membership and user writes and release SQLite", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clerk-deadlines-"));
	const filename = join(directory, "db");
	const other = new Database(filename);

	const executor = createBunSqliteExecutor(filename);
	try {
		const now = Date.now();
		const options = { executor, webhookSecret: "whsec_dGVzdC1rZXk=", now: () => now };
		for (const callbackTimeoutMs of [
			0,
			-1,
			1.1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			60001,
			null,
			"1",
		]) {
			expect(() =>
				createClerkSqliteIdentityProjectionKit({
					...options,
					callbackTimeoutMs: callbackTimeoutMs as number,
				}),
			).toThrow("callbackTimeoutMs");
		}
		const body = JSON.stringify({
			type: "organizationMembership.updated",
			timestamp: now,
			data: { organization: { id: "org" }, public_user_data: { user_id: "user" } },
		});
		const timestamp = String(Math.floor(now / 1000));
		const signature = createHmac("sha256", "test-key")
			.update(`event.${timestamp}.${body}`)
			.digest("base64");
		const event = {
			body,
			headers: {
				"svix-id": "event",
				"svix-timestamp": timestamp,
				"svix-signature": `v1,${signature}`,
			},
		};
		const normal = createClerkSqliteIdentityProjectionKit(options);
		await normal.migrations.apply();
		for (const callback of ["mapMembership", "getUser", "getMembership", "listPage"]) {
			const pending = Promise.withResolvers<never>();
			const kit = createClerkSqliteIdentityProjectionKit({
				...options,
				callbackTimeoutMs: 20,
				mapMembership: () => pending.promise,
				getUser: async ({ userId }) =>
					callback === "getUser" ? pending.promise : { id: userId, locked: false, banned: false },
				getMembership: () => pending.promise,
				listPage: () => pending.promise,
			});
			const operation =
				callback === "mapMembership"
					? kit.handleWebhook(event)
					: callback === "listPage"
						? kit.reconcileTenant("org")
						: kit.refetchUser("user", "org");
			await expect(operation).rejects.toThrow("callback timed out");
			pending.reject(new Error("late rejection"));
			other.run("INSERT INTO clerk_identity_sync_sweeps VALUES (?,1,1)", [`other-${callback}`]);
			expect(other.query("SELECT * FROM clerk_identity_sync_global_revocations").all()).toEqual([]);
			expect(other.query("SELECT * FROM clerk_identity_sync_events").all()).toEqual([]);
		}
		expect(await normal.handleWebhook(event)).toBe("accepted");
	} finally {
		await executor.close();
		other.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
