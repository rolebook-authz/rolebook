import { describe, expect, test } from "bun:test";
import {
	isPolicyStoreRowError,
	MAX_POLICY_CURSOR_LENGTH,
	PolicyAdministrationError,
} from "@rolebook/sharing";
import {
	customRolesContract,
	policyStoreContract,
	policyVersionsContract,
} from "@rolebook/sharing-testkit";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
	createSqlitePolicyStore,
	policyStoreTables,
} from "../src/index.js";
import { policyStoreSqliteFactory, policyVersionsSqliteFactory } from "./policy-sqlite-harness.js";
import { sqlAll, sqlRun } from "./support.js";

const versions = policyVersionsSqliteFactory();
const stores = policyStoreSqliteFactory();

/** The one policy case that lists: on an in-memory database a strict page is capability_missing. */
const LISTING_CASE = "reports the active policy version on a listing result";

describe("SQLite policy contracts", () => {
	for (const contract of [
		...policyVersionsContract(versions),
		...customRolesContract(versions),
		...policyStoreContract(stores),
	]) {
		// The listing case runs strictly on the worker executor (bun-query-compat); here its strict
		// listing is refused, asserted below.
		if (contract.name === LISTING_CASE) continue;
		test(contract.name, contract.run);
	}
});

describe("SQLite policy contracts: in-memory strict listing profile", () => {
	test("a versioned listing on an in-memory database is capability_missing", async () => {
		const fixture = await versions.create();
		await fixture.seed("project_1");
		const tenant = fixture.sharing.forTenant({
			tenantId: "tenant_a",
			actor: { type: "user", id: "owner" },
		});
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		).rejects.toMatchObject({ code: "ACCESS_LISTING_UNAVAILABLE", reason: "capability_missing" });
		expect(policyVersionsContract(versions).some((entry) => entry.name === LISTING_CASE)).toBe(
			true,
		);
	});
});

describe("SQLite policy store schema", () => {
	test("policy store migrations are idempotent and fail closed on drift", async () => {
		const database = createBunSqliteExecutor(":memory:");
		try {
			const executor = database;
			await applyPolicyStoreMigrations(executor);
			await applyPolicyStoreMigrations(executor);
			await sqlRun(database, "ALTER TABLE rolebook_policy_version DROP COLUMN label");
			await expect(applyPolicyStoreMigrations(executor)).rejects.toThrow(
				/incompatible required column label/,
			);
		} finally {
			await database.close();
		}
	});

	test("rollback removes every policy table", async () => {
		const database = createBunSqliteExecutor(":memory:");
		try {
			const executor = database;
			await applyPolicyStoreMigrations(executor);
			for (const step of createPolicyStoreRollbackMigrations()) {
				expect(step.dataLoss?.length).toBeGreaterThan(0);
				await executor.query(step.sql);
			}
			for (const table of Object.values(policyStoreTables())) {
				const found = await sqlAll<{ name: string }>(
					database,
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
					table,
				);
				expect(found).toEqual([]);
			}
		} finally {
			await database.close();
		}
	});

	test("activation history is gap-free and monotonic", async () => {
		const database = createBunSqliteExecutor(":memory:");
		try {
			const executor = database;
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			const store = createSqlitePolicyStore({ executor });
			const actor = { type: "user", id: "owner" };
			const now = new Date("2025-01-01T00:00:00.000Z");
			const later = new Date("2025-01-01T00:00:01.000Z");
			const first = `sha256:${"ab".repeat(32)}`;
			const second = `sha256:${"cd".repeat(32)}`;
			await store.saveVersion({
				version: { digest: first, document: "{}", createdAt: now, createdBy: actor },
				audit: { id: "save-1", action: "policy.version_saved", actor, occurredAt: now },
			});
			await store.saveVersion({
				version: { digest: second, document: "{}", createdAt: later, createdBy: actor },
				audit: { id: "save-2", action: "policy.version_saved", actor, occurredAt: later },
			});
			const one = await store.activate({
				digest: first,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: { id: "act-1", action: "policy.activated", actor, occurredAt: now },
			});
			const two = await store.activate({
				digest: second,
				expectedGeneration: "1",
				activatedAt: later,
				activatedBy: actor,
				audit: { id: "act-2", action: "policy.activated", actor, occurredAt: later },
			});
			expect(one).toEqual({ status: "activated", generation: "1" });
			expect(two).toEqual({ status: "activated", generation: "2" });
			const page = await store.listActivations({ limit: 1 });
			expect(page.activations.map((activation) => activation.generation)).toEqual(["2"]);
			if (page.nextCursor === undefined) throw new Error("activation page omitted its cursor");
			const rest = await store.listActivations({ limit: 10, cursor: page.nextCursor });
			expect(rest.activations.map((activation) => activation.generation)).toEqual(["1"]);
			expect(
				BigInt(page.activations[0]?.generation ?? "0") -
					BigInt(rest.activations[0]?.generation ?? "0"),
			).toBe(1n);
			const listed = await store.listVersions({ limit: 1 });
			if (listed.nextCursor === undefined) throw new Error("version page omitted its cursor");
			const older = await store.listVersions({ limit: 10, cursor: listed.nextCursor });
			expect(older.versions).toHaveLength(1);
			await expect(
				store.listActivations({ limit: 1, cursor: "not-a-cursor" }),
			).rejects.toBeInstanceOf(PolicyAdministrationError);
			const rows = await sqlAll<{ generation: string }>(
				database,
				"SELECT CAST(generation AS TEXT) AS generation FROM rolebook_policy_activation ORDER BY generation",
			);
			expect(rows.map((row) => row.generation)).toEqual(["1", "2"]);
		} finally {
			await database.close();
		}
	});

	test("the store returns decodable rows as records and only undecodable rows as UndecodableCustomRole", async () => {
		const database = createBunSqliteExecutor(":memory:");
		try {
			const executor = database;
			await applyPolicyStoreMigrations(executor);
			const store = createSqlitePolicyStore({ executor });
			const actor = { type: "user", id: "owner" };
			const now = new Date("2025-01-01T00:00:00.000Z");
			const role = {
				tenantId: "tenant_a",
				resourceType: "project",
				template: "viewer",
				rules: "{",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			};
			expect(
				(
					await store.writeTenantRole({
						role: { ...role, name: "custom:broken" },
						expectedRevision: "0",
						expectedGeneration: "0",
						audit: { id: "role-1", action: "custom_role.defined", actor, occurredAt: now },
					})
				).status,
			).toBe("applied");
			expect(
				(
					await store.writeTenantRole({
						role: { ...role, name: "custom:unknown", template: "missing" },
						expectedRevision: "1",
						expectedGeneration: "0",
						audit: { id: "role-2", action: "custom_role.defined", actor, occurredAt: now },
					})
				).status,
			).toBe("applied");
			const decoded = await store.readTenantRoles({ tenantId: "tenant_a" });
			expect(decoded.roles.every((entry) => !("undecodable" in entry))).toBe(true);
			await sqlRun(database, "PRAGMA ignore_check_constraints = ON");
			await sqlRun(
				database,
				"UPDATE rolebook_tenant_role SET defined_at_revision = 0 WHERE name = 'custom:broken'",
			);
			const mixed = await store.readTenantRoles({ tenantId: "tenant_a" });
			expect(mixed.roles.find((entry) => entry.name === "custom:broken")).toEqual({
				resourceType: "project",
				name: "custom:broken",
				undecodable: true,
			});
			expect(mixed.roles.find((entry) => entry.name === "custom:unknown")).toMatchObject({
				template: "missing",
				rules: "{",
			});
			await sqlRun(
				database,
				"UPDATE rolebook_tenant_role_revision SET revision = -1 WHERE tenant_id = 'tenant_a'",
			);
			await sqlRun(database, "PRAGMA ignore_check_constraints = OFF");
			let corrupt = false;
			try {
				await store.readTenantRoles({ tenantId: "tenant_a" });
			} catch (error) {
				corrupt = isPolicyStoreRowError(error);
			}
			expect(corrupt).toBe(true);
			const at = now.getTime();
			await sqlRun(
				database,
				`INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES ('tenant_c', 'project', 'custom:other', 'viewer', '[]', 1, ${at}, 'user', 'owner', ${at}, 'user', 'owner')`,
			);
			await sqlRun(
				database,
				"INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('tenant_c', 1)",
			);
			const tenants = await store.listTenantsWithCustomRoles({ limit: 1 });
			expect(tenants.tenantIds).toEqual(["tenant_a"]);
			if (tenants.nextCursor === undefined) throw new Error("tenant page omitted its cursor");
			const rest = await store.listTenantsWithCustomRoles({
				limit: 10,
				cursor: tenants.nextCursor,
			});
			expect(rest.tenantIds).toEqual(["tenant_c"]);
		} finally {
			await database.close();
		}
	});

	test("corrupt policy rows and cursors fail closed", async () => {
		const database = createBunSqliteExecutor(":memory:");
		try {
			const executor = database;
			await applyPolicyStoreMigrations(executor);
			const store = createSqlitePolicyStore({ executor });
			const actor = { type: "user", id: "owner" };
			const now = new Date("2025-01-01T00:00:00.000Z");
			const digest = `sha256:${"ab".repeat(32)}`;
			await store.saveVersion({
				version: { digest, document: "{}", label: "kept", createdAt: now, createdBy: actor },
				audit: {
					id: "labeled",
					action: "policy.version_saved",
					tenantId: "tenant_a",
					digest,
					generation: "1",
					actor,
					occurredAt: now,
				},
			});
			expect((await store.readVersion({ digest }))?.label).toBe("kept");
			expect(
				(await store.listAudit({ limit: 10, tenantId: "tenant_a" })).events.map(
					(event) => event.id,
				),
			).toEqual(["labeled"]);
			await expect(store.listAudit({ limit: 1, cursor: "" })).rejects.toBeInstanceOf(
				PolicyAdministrationError,
			);
			await expect(
				store.listAudit({ limit: 1, cursor: "x".repeat(MAX_POLICY_CURSOR_LENGTH + 1) }),
			).rejects.toBeInstanceOf(PolicyAdministrationError);
			const payload = Buffer.from(
				JSON.stringify({ v: 1, kind: "audit", payload: "nope" }),
				"utf8",
			).toString("base64url");
			await expect(store.listAudit({ limit: 1, cursor: payload })).rejects.toBeInstanceOf(
				PolicyAdministrationError,
			);
			const blank = Buffer.from(
				JSON.stringify({ v: 1, kind: "audit", payload: { occurredAt: "", id: "labeled" } }),
				"utf8",
			).toString("base64url");
			await expect(store.listAudit({ limit: 1, cursor: blank })).rejects.toBeInstanceOf(
				PolicyAdministrationError,
			);
			const dated = Buffer.from(
				JSON.stringify({
					v: 1,
					kind: "audit",
					payload: { occurredAt: "not-a-date", id: "labeled" },
				}),
				"utf8",
			).toString("base64url");
			await expect(store.listAudit({ limit: 1, cursor: dated })).rejects.toBeInstanceOf(
				PolicyAdministrationError,
			);
			await expect(
				store.writeTenantRole({
					role: {
						tenantId: "tenant_a",
						resourceType: "project",
						name: "nope" as never,
						template: "viewer",
						rules: "[]",
						createdAt: now,
						createdBy: actor,
						updatedAt: now,
						updatedBy: actor,
					},
					expectedRevision: "0",
					expectedGeneration: "0",
					audit: { id: "bad-name", action: "custom_role.defined", actor, occurredAt: now },
				}),
			).rejects.toMatchObject({ name: "PolicyStoreRowError" });
			const at = now.getTime();
			for (let index = 0; index < 257; index += 1)
				await database.query(
					`INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES ('tenant_z', 'project', ?, 'viewer', '[]', 1, ?, 'user', 'owner', ?, 'user', 'owner')`,
					[`custom:r${index}`, at, at],
				);
			await expect(store.readTenantRoles({ tenantId: "tenant_z" })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			const overlongTenant = "z".repeat(154);
			await sqlRun(
				database,
				`INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES (?, 'project', 'custom:long', 'viewer', '[]', 1, ?, 'user', 'owner', ?, 'user', 'owner')`,
				[overlongTenant, at, at],
			);
			await expect(store.listTenantsWithCustomRoles({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await expect(store.readTenantRoles({ tenantId: overlongTenant })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await sqlRun(database, "PRAGMA ignore_check_constraints = ON");
			await sqlRun(
				database,
				`INSERT INTO rolebook_policy_version (digest, document, created_at, created_by_type, created_by_id)
VALUES ('bad', '{}', ?, 'user', 'owner')`,
				[at],
			);
			await expect(store.readVersion({ digest: "bad" })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await sqlRun(
				database,
				`INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at, digest)
VALUES ('bad-digest', 'policy.version_saved', 'user', 'owner', ?, 'not-a-digest')`,
				[at],
			);
			await expect(store.listAudit({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await sqlRun(database, "DELETE FROM rolebook_policy_audit WHERE event_id = 'bad-digest'");
			await sqlRun(
				database,
				`INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at)
VALUES ('bad-action', 'nope', 'user', 'owner', ?)`,
				[at],
			);
			await expect(store.listAudit({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await sqlRun(database, "DELETE FROM rolebook_policy_audit WHERE event_id = 'bad-action'");
		} finally {
			await database.close();
		}

		const loose = createBunSqliteExecutor(":memory:");
		try {
			await sqlRun(
				loose,
				`CREATE TABLE rolebook_policy_version (
  digest TEXT PRIMARY KEY NOT NULL,
  document TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL
)`,
			);
			await expect(applyPolicyStoreMigrations(loose)).rejects.toThrow(/ordinary STRICT table/);
		} finally {
			await loose.close();
		}
	});
});
