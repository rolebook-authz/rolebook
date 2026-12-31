import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { Pool } from "pg";
import { projectionContract } from "../../../.github/fixtures/identity-projection/contract.js";
import { createWorkOSPostgresIdentityProjectionKit } from "../src/postgres.js";
import { createWorkOSSqliteIdentityProjectionKit } from "../src/sqlite.js";
projectionContract(
	"workos",
	createWorkOSPostgresIdentityProjectionKit,
	createWorkOSSqliteIdentityProjectionKit,
	(schema) =>
		new Pool({
			connectionString: process.env.ROLEBOOK_POSTGRES_TEST_URL,
			options: `-c search_path=${schema}`,
		}),
);

function webhook(group: boolean) {
	const now = Date.now();
	const body = JSON.stringify({
		id: crypto.randomUUID(),
		created_at: new Date(now).toISOString(),
		event: group ? "group.member_added" : "dsync.group.updated",
		data: group
			? { group_id: "team", organization_membership_id: "member" }
			: { id: "team", organization_id: "org" },
	});
	const signature = createHmac("sha256", "test-key").update(`${now}.${body}`).digest("hex");
	return { body, headers: { "workos-signature": `t=${now}, v1=${signature}` } };
}

for (const group of [false, true]) {
	test(`WorkOS ${group ? "group membership" : "directory"} webhooks commit pages without locking SQLite during callbacks`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "workos-sweep-"));
		const filename = join(directory, "db");
		const other = new Database(filename);

		const executor = createBunSqliteExecutor(filename);
		try {
			const event = webhook(group);
			let phase = group ? "binding timeout" : "page timeout";
			let calls = 0;
			const writeOther = () =>
				other.run("INSERT OR REPLACE INTO workos_identity_sync_sweeps VALUES ('other',1,1)");
			const never = new Promise<never>(() => {});
			const options = { executor, webhookSecret: "test-key" };
			const second = createWorkOSSqliteIdentityProjectionKit({
				...options,
				listPage: async () => ({ members: [], nextCursor: null }),
			});
			const kit = createWorkOSSqliteIdentityProjectionKit({
				...options,
				callbackTimeoutMs: 1_000,
				async getGroupMemberOrganizations(input) {
					calls++;
					writeOther();
					if (phase === "binding timeout") return never;
					return { ...input, groupTenantId: "org", membershipTenantId: "org" };
				},
				async listPage({ tenantId, cursor }) {
					calls++;
					writeOther();
					if (!cursor)
						return {
							members: [{ id: "user", tenantId, eligible: true, sourceVersionMs: 10 }],
							nextCursor: "next",
						};
					expect(
						other.query("SELECT id FROM workos_identity_projection WHERE tenant_id='org'").all(),
					).toEqual([{ id: "user" }]);
					if (phase === "page timeout") return never;
					if (phase === "failure") throw new Error("failed page");
					if (phase === "superseded") await second.reconcileTenant(tenantId);
					if (phase === "concurrent") expect(await second.handleWebhook(event)).toBe("accepted");
					return { members: [], nextCursor: null };
				},
			});
			await kit.migrations.apply();
			await expect(kit.handleWebhook(event)).rejects.toThrow("callback timed out");
			writeOther();
			phase = "failure";
			await expect(kit.handleWebhook(event)).rejects.toThrow("failed page");
			phase = "superseded";
			await expect(kit.handleWebhook(event)).rejects.toThrow("Superseded identity sweep");
			expect(other.query("SELECT * FROM workos_identity_sync_events").all()).toEqual([]);
			phase = group ? "success" : "concurrent";
			expect(await kit.handleWebhook(event)).toBe(group ? "accepted" : "duplicate");
			const completedCalls = calls;
			expect(await kit.handleWebhook(event)).toBe("duplicate");
			expect(calls).toBe(completedCalls);
			expect(other.query("SELECT * FROM workos_identity_sync_events").all()).toHaveLength(1);
		} finally {
			await executor.close();
			other.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
