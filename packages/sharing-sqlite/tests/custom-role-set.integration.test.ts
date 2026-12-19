/**
 * `customRoles.set` and `writeTenantRoleSet` on SQLite beyond the shared contract: a stored row that
 * does not decode, and writers on two connections racing for the write lock.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { TenantRoleSetWrite } from "@rolebook/sharing";
import { createSqlitePolicyStore } from "../src/index.js";
import {
	openFilePolicyDatabase,
	policyDatabaseFor,
	policyVersionsSqliteFactory,
} from "./policy-sqlite-harness.js";

const actor = { type: "user", id: "owner" } as const;
const now = new Date("2025-01-01T00:00:00.000Z");
const reader = {
	resourceType: "project",
	name: "custom:reader" as const,
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
});

function roleSet(expectedRevision: string, expectedGeneration: string): TenantRoleSetWrite {
	return {
		tenantId: "tenant_a",
		define: [
			{
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:raced",
				template: "viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			},
		],
		remove: [],
		expectedRevision,
		expectedGeneration,
		removedAt: now,
		removedBy: actor,
		audit: [
			{
				id: "raced",
				tenantId: "tenant_a",
				action: "custom_role.defined",
				resourceType: "project",
				roleName: "custom:raced",
				actor,
				occurredAt: now,
			},
		],
	};
}

describe("SQLite customRoles.set", () => {
	test("a stored row that does not decode refuses every set until it is repaired", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		await fixture.seed();
		const roles = fixture.sharing.customRoles;
		const set = roles.set;
		if (!set) throw new Error("the SQLite store implements writeTenantRoleSet");
		const defined = await roles.define({
			tenantId: "tenant_a",
			...reader,
			expectedRevision: "0",
			actor,
		});
		expect(defined).toMatchObject({ ok: true, revision: "1" });
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("missing policy database");
		await database.executor.query(
			"UPDATE rolebook_tenant_role SET created_by_type = '' WHERE tenant_id = 'tenant_a' AND name = 'custom:reader'",
		);
		const unreadable = {
			ok: false,
			code: "CUSTOM_ROLE_UNREADABLE",
			role: { resourceType: "project", name: "custom:reader" },
		};
		// Omitted, or named with a valid definition: refused either way, and final.
		expect(await set({ tenantId: "tenant_a", roles: [], expectedRevision: "1", actor })).toEqual(
			unreadable as never,
		);
		expect(
			await set({ tenantId: "tenant_a", roles: [reader], expectedRevision: "1", actor }),
		).toEqual(unreadable as never);
		expect(await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe("1");
		// Removing it does not help: its tombstone still does not decode, and still refuses.
		expect(
			await roles.remove({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: "1",
				actor,
			}),
		).toMatchObject({ ok: true, revision: "2" });
		expect(await set({ tenantId: "tenant_a", roles: [], expectedRevision: "2", actor })).toEqual(
			unreadable as never,
		);
		// Repairing the row in the database is what lets sets apply again.
		await database.executor.query(
			"UPDATE rolebook_tenant_role SET created_by_type = 'user' WHERE tenant_id = 'tenant_a' AND name = 'custom:reader'",
		);
		expect(
			await set({
				tenantId: "tenant_a",
				roles: [{ ...reader, name: "custom:other" }],
				expectedRevision: "2",
				actor,
			}),
		).toMatchObject({ ok: true, code: "SET", revision: "3" });
	});
});

describe("SQLite writeTenantRoleSet refusals", () => {
	test("a generation conflict for a tenant with no rows creates no revision row", async () => {
		const file = await openFilePolicyDatabase();
		cleanup.push(() => file.dispose());
		const store = createSqlitePolicyStore({ executor: file.primary.executor });
		const write = store.writeTenantRoleSet;
		if (!write) throw new Error("the SQLite store implements writeTenantRoleSet");
		expect(await write.call(store, roleSet("0", "9"))).toEqual({ status: "generation_conflict" });
		const rows = await file.primary.executor.query(
			"SELECT count(*) AS n FROM rolebook_tenant_role_revision WHERE tenant_id = 'tenant_a'",
		);
		expect(Number(rows.rows[0]?.n)).toBe(0);
	});
});

describe("SQLite writeTenantRoleSet on a fresh tenant", () => {
	test("an insert of the revision row that inserts nothing answers conflict and writes nothing", async () => {
		const file = await openFilePolicyDatabase();
		cleanup.push(() => file.dispose());
		const inner = file.primary.executor;
		// Another writer's row is there by the time the set inserts, at the same revision 0 the set
		// expects: its insert inserts nothing, and an equal revision must not pass for its own insert.
		const store = createSqlitePolicyStore({
			executor: {
				query: (sql, values) => inner.query(sql, values),
				transaction: (options, operation) =>
					inner.transaction(options, (transaction) =>
						operation({
							async query(sql, values) {
								if (/^INSERT INTO \S*tenant_role_revision\b[\s\S]*RETURNING/.test(sql))
									await transaction.query(
										"INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('tenant_a', 0)",
									);
								return transaction.query(sql, values);
							},
							transaction: transaction.transaction.bind(transaction),
						}),
					),
			},
		});
		const write = store.writeTenantRoleSet;
		if (!write) throw new Error("the SQLite store implements writeTenantRoleSet");
		expect(await write.call(store, roleSet("0", "0"))).toEqual({ status: "conflict" });
		expect(await store.readTenantRoles({ tenantId: "tenant_a" })).toMatchObject({
			revision: "0",
			roles: [],
		});
		expect((await store.listAudit({ limit: 10, tenantId: "tenant_a" })).events).toEqual([]);
	});
});

describe("SQLite writeTenantRoleSet on two connections", () => {
	async function racing(change: (run: (sql: string) => void) => void) {
		const file = await openFilePolicyDatabase();
		cleanup.push(() => file.dispose());
		const writer = createSqlitePolicyStore({ executor: file.secondary.executor });
		const reading = createSqlitePolicyStore({ executor: file.primary.executor });
		const pointer = await reading.readActivePointer();
		const revision = await reading.readTenantRolesRevision({ tenantId: "tenant_a" });
		// Another connection (the test's own) holds the write lock while it makes its change.
		const other = file.primary.database;
		if (!other) throw new Error("the file harness opens a connection of the test's own");
		other.run("BEGIN IMMEDIATE");
		change((sql) => other.run(sql));
		const write = writer.writeTenantRoleSet;
		if (!write) throw new Error("the SQLite store implements writeTenantRoleSet");
		let settled = false;
		const setting = write.call(writer, roleSet(revision, pointer.generation)).finally(() => {
			settled = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(settled).toBe(false);
		other.run("COMMIT");
		const result = await setting;
		const roles = await reading.readTenantRoles({ tenantId: "tenant_a" });
		expect(roles.roles.some((role) => role.name === "custom:raced")).toBe(false);
		return result;
	}

	test("waits on another connection's role write, then conflicts and writes nothing", async () => {
		const result = await racing((run) => {
			run(
				"INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('tenant_a', 1) ON CONFLICT (tenant_id) DO UPDATE SET revision = revision + 1",
			);
		});
		expect(result).toEqual({ status: "conflict" });
	});

	test("waits on another connection's publish, then conflicts on the generation and writes nothing", async () => {
		const result = await racing((run) => {
			const digest = `sha256:${"ab".repeat(32)}`;
			run(
				`INSERT INTO rolebook_policy_version (digest, document, created_at, created_by_type, created_by_id) VALUES ('${digest}', '{}', 0, 'user', 'owner')`,
			);
			run(
				`UPDATE rolebook_policy_active SET generation = generation + 1, digest = '${digest}' WHERE singleton = 1`,
			);
		});
		expect(result).toEqual({ status: "generation_conflict" });
	});
});
