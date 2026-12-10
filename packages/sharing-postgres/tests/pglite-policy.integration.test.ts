import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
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
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
	createPostgresPolicyStore,
	policyStoreTables,
} from "../src/index.js";
import {
	closePolicyDatabases,
	pgliteExecutor,
	policyStorePostgresFactory,
	policyVersionsPostgresFactory,
} from "./policy-postgres-harness.js";

afterAll(closePolicyDatabases);

/** The one policy contract case that lists: strict pages need the checked createPgExecutor pool. */
const STRICT_LISTING_CASE = "reports the active policy version on a listing result";

const versions = policyVersionsPostgresFactory();
const stores = policyStorePostgresFactory();

describe("PGlite policy contracts", () => {
	for (const contract of [
		...policyVersionsContract(versions),
		...customRolesContract(versions),
		...policyStoreContract(stores),
	]) {
		if (contract.name === STRICT_LISTING_CASE) continue;
		test(contract.name, contract.run, 30_000);
	}

	// This harness's executor is not the checked createPgExecutor pool, so a strict listing page is
	// capability_missing here; the one listing policy case runs strictly on PostgreSQL 18 through
	// the checked pool (access-page-consistency.integration.test.ts, versioned sections).
	test("a versioned listing on this executor is capability_missing, never a weaker page", async () => {
		const fixture = await versions.create();
		await fixture.seed("project_1");
		const tenant = fixture.sharing.forTenant({
			tenantId: "tenant_a",
			actor: { type: "user", id: "owner" },
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
		expect(
			policyVersionsContract(versions).some((entry) => entry.name === STRICT_LISTING_CASE),
		).toBe(true);
	}, 60_000);
});

describe("PostgreSQL policy store schema", () => {
	test("policy store migrations are idempotent and fail closed on drift", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			await database.exec(`ALTER TABLE rolebook_policy_version DROP COLUMN label`);
			let failed = false;
			try {
				for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			} catch (error) {
				failed = String(error).includes("incompatible required column label");
			}
			expect(failed).toBe(true);
		} finally {
			await database.close();
		}
	});

	test("rollback removes every policy table", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			for (const step of createPolicyStoreRollbackMigrations()) {
				expect(step.dataLoss?.length).toBeGreaterThan(0);
				await database.exec(step.sql);
			}
			const tables = policyStoreTables();
			for (const table of Object.values(tables)) {
				const found = await database.query<{ present: string | null }>(
					`SELECT to_regclass($1) AS present`,
					[table],
				);
				expect(found.rows[0]?.present).toBeNull();
			}
		} finally {
			await database.close();
		}
	});

	test("with schema, migrations and rollback create and drop the family in that schema whatever the search_path", async () => {
		const database = new PGlite();
		const relations = async (schema: string) =>
			(
				await database.query<{ name: string }>(
					`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname LIKE 'rbq\\_%'
UNION ALL SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1 AND p.proname LIKE 'rbq\\_%' ORDER BY 1`,
					[schema],
				)
			).rows.map((row) => row.name);
		try {
			await database.exec(
				"CREATE SCHEMA configured; CREATE SCHEMA elsewhere; SET search_path TO elsewhere",
			);
			const migrations = createPolicyStoreMigrations({ tablePrefix: "rbq", schema: "configured" });
			for (const migration of migrations) await database.exec(migration.sql);
			// Rerunnable, like the unqualified steps.
			for (const migration of migrations) await database.exec(migration.sql);
			expect(await relations("elsewhere")).toEqual([]);
			const created = await relations("configured");
			for (const table of Object.values(policyStoreTables("rbq"))) expect(created).toContain(table);
			expect(created).toContain("rbq_policy_header");
			expect(created).toContain("rbq_policy_header_guard");
			// A store built with that schema finds the family (and its header names that schema),
			// though the search_path points elsewhere.
			const store = createPostgresPolicyStore({
				executor: pgliteExecutor(database),
				tablePrefix: "rbq",
				schema: "configured",
			});
			expect((await store.readActivePointer()).generation).toBe("0");
			// A same-named table on the search_path is not the family: rollback leaves it alone.
			await database.exec("CREATE TABLE elsewhere.rbq_policy_version (decoy text)");
			for (const step of createPolicyStoreRollbackMigrations({
				tablePrefix: "rbq",
				schema: "configured",
			}))
				await database.exec(step.sql);
			expect(await relations("configured")).toEqual([]);
			expect(await relations("elsewhere")).toEqual(["rbq_policy_version"]);
			// Without a schema the steps are exactly those of the builders before `schema` existed:
			// SHA-256 of the JSON of every step, taken from those builders (default and "rbq" prefix).
			const digest = (value: unknown) =>
				createHash("sha256").update(JSON.stringify(value)).digest("hex");
			expect(
				[undefined, { tablePrefix: "rbq" }].map((options) => [
					digest(createPolicyStoreMigrations(options)),
					digest(createPolicyStoreRollbackMigrations(options)),
				]),
			).toEqual([
				[
					"5ef2ec929777618baf4dda8c206248e9b1866d12ab1ac1f7eb43ae42ddbdb017",
					"f17b589c6d87cd9c4583b8f125bef5b0fd16d01e3c5dde6341892de3eaa328d6",
				],
				[
					"5485bfb3b3bacf2c03dc26f278adf3447f25beedf4de5a3798196a3b99d4eea1",
					"66458ec5bfe1693182dfa34ad7c53e337b089afba7a16a808714ac251eb704f6",
				],
			]);
			expect(() => createPolicyStoreMigrations({ schema: 'bad"name' })).toThrow();
			expect(() => createPolicyStoreRollbackMigrations({ schema: 'bad"name' })).toThrow();
		} finally {
			await database.close();
		}
	});

	test("corrupt policy rows and cursors fail closed", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			const store = createPostgresPolicyStore({ executor: pgliteExecutor(database) });
			const actor = { type: "user", id: "owner" };
			const now = new Date("2025-01-01T00:00:00.000Z");
			await store.saveVersion({
				version: {
					digest: `sha256:${"ab".repeat(32)}`,
					document: "{}",
					label: "kept",
					createdAt: now,
					createdBy: actor,
				},
				audit: {
					id: "labeled",
					action: "policy.version_saved",
					tenantId: "tenant_a",
					digest: `sha256:${"ab".repeat(32)}`,
					generation: "1",
					actor,
					occurredAt: now,
				},
			});
			const labeled = await store.readVersion({ digest: `sha256:${"ab".repeat(32)}` });
			expect(labeled?.label).toBe("kept");
			const scoped = await store.listAudit({ limit: 10, tenantId: "tenant_a" });
			expect(scoped.events.map((event) => event.id)).toEqual(["labeled"]);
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
			await database.exec(`
INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
)
SELECT 'tenant_z', 'project', 'custom:r' || n, 'viewer', '[]', 1, now(), 'user', 'owner', now(), 'user', 'owner'
FROM generate_series(0, 256) AS n`);
			await expect(store.readTenantRoles({ tenantId: "tenant_z" })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			const overlongTenant = "z".repeat(154);
			await database.exec(`
INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES ('${overlongTenant}', 'project', 'custom:long', 'viewer', '[]', 1, now(), 'user', 'owner', now(), 'user', 'owner')`);
			await expect(store.listTenantsWithCustomRoles({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await expect(store.readTenantRoles({ tenantId: overlongTenant })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await database.exec(
				`ALTER TABLE rolebook_policy_version DROP CONSTRAINT rolebook_policy_version_digest_check`,
			);
			await database.exec(
				`INSERT INTO rolebook_policy_version (digest, document, created_at, created_by_type, created_by_id)
VALUES ('bad', '{}', '2025-01-01T00:00:00Z', 'user', 'owner')`,
			);
			await expect(store.readVersion({ digest: "bad" })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await database.exec(
				`INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at, digest)
VALUES ('bad-digest', 'policy.version_saved', 'user', 'owner', '2025-01-02T00:00:00Z', 'not-a-digest')`,
			);
			await expect(store.listAudit({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await database.exec(`DELETE FROM rolebook_policy_audit WHERE event_id = 'bad-digest'`);
			await database.exec(
				`ALTER TABLE rolebook_policy_audit DROP CONSTRAINT rolebook_policy_audit_action_check`,
			);
			await database.exec(
				`INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at)
VALUES ('bad-action', 'nope', 'user', 'owner', '2025-01-02T00:00:00Z')`,
			);
			await expect(store.listAudit({ limit: 10 })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
		} finally {
			await database.close();
		}
	});

	test("activation history is gap-free and monotonic", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			const store = createPostgresPolicyStore({ executor: pgliteExecutor(database) });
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
			const versions = await store.listVersions({ limit: 1 });
			if (versions.nextCursor === undefined) throw new Error("version page omitted its cursor");
			const older = await store.listVersions({ limit: 10, cursor: versions.nextCursor });
			expect(older.versions).toHaveLength(1);
			await expect(
				store.listActivations({ limit: 1, cursor: "not-a-cursor" }),
			).rejects.toBeInstanceOf(PolicyAdministrationError);
			const rows = await database.query<{ generation: string }>(
				`SELECT generation::text AS generation FROM rolebook_policy_activation ORDER BY generation`,
			);
			expect(rows.rows.map((row) => row.generation)).toEqual(["1", "2"]);
		} finally {
			await database.close();
		}
	});

	test("a role set whose insert of a fresh tenant's revision row inserts nothing answers conflict", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			const inner = pgliteExecutor(database);
			// Another writer's row is there by the time the set inserts, at the same revision 0 the set
			// expects: its insert inserts nothing, and an equal revision must not pass for its own insert.
			const store = createPostgresPolicyStore({
				executor: {
					query: (sql, values) => inner.query(sql, values),
					transaction: (options, operation) =>
						inner.transaction(options, async (transaction) =>
							operation(
								asSerializablePostgresTransaction({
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
						),
				},
			});
			const write = store.writeTenantRoleSet;
			if (!write) throw new Error("the PostgreSQL store implements writeTenantRoleSet");
			const actor = { type: "user", id: "owner" };
			const now = new Date("2025-01-01T00:00:00.000Z");
			expect(
				await write.call(store, {
					tenantId: "tenant_a",
					define: [
						{
							tenantId: "tenant_a",
							resourceType: "project",
							name: "custom:late",
							template: "viewer",
							rules: "[]",
							createdAt: now,
							createdBy: actor,
							updatedAt: now,
							updatedBy: actor,
						},
					],
					remove: [],
					expectedRevision: "0",
					expectedGeneration: "0",
					removedAt: now,
					removedBy: actor,
					audit: [
						{
							id: "late",
							tenantId: "tenant_a",
							action: "custom_role.defined",
							resourceType: "project",
							roleName: "custom:late",
							actor,
							occurredAt: now,
						},
					],
				}),
			).toEqual({ status: "conflict" });
			const roles = await store.readTenantRoles({ tenantId: "tenant_a" });
			expect(roles).toMatchObject({ revision: "0", roles: [] });
			expect((await store.listAudit({ limit: 10, tenantId: "tenant_a" })).events).toEqual([]);
		} finally {
			await database.close();
		}
	});

	test("the store returns decodable rows as records and only undecodable rows as UndecodableCustomRole", async () => {
		const database = new PGlite();
		try {
			for (const migration of createPolicyStoreMigrations()) await database.exec(migration.sql);
			const store = createPostgresPolicyStore({ executor: pgliteExecutor(database) });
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
			await database.exec(
				`ALTER TABLE rolebook_tenant_role DROP CONSTRAINT rolebook_tenant_role_defined_at_revision_check`,
			);
			await database.exec(
				`UPDATE rolebook_tenant_role SET defined_at_revision = 0 WHERE name = 'custom:broken'`,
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
			await database.exec(
				`ALTER TABLE rolebook_tenant_role_revision DROP CONSTRAINT rolebook_tenant_role_revision_revision_check`,
			);
			await database.exec(
				`UPDATE rolebook_tenant_role_revision SET revision = -1 WHERE tenant_id = 'tenant_a'`,
			);
			await expect(store.readTenantRoles({ tenantId: "tenant_a" })).rejects.toMatchObject({
				name: "PolicyStoreRowError",
			});
			await database.exec(
				`INSERT INTO rolebook_tenant_role (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES (
  'tenant_c', 'project', 'custom:other', 'viewer', '[]', 1,
  '2025-01-01T00:00:00Z', 'user', 'owner', '2025-01-01T00:00:00Z', 'user', 'owner'
)`,
			);
			const tenants = await store.listTenantsWithCustomRoles({ limit: 1 });
			expect(tenants.tenantIds).toEqual(["tenant_a"]);
			if (tenants.nextCursor === undefined) throw new Error("tenant page omitted its cursor");
			const rest = await store.listTenantsWithCustomRoles({
				limit: 10,
				cursor: tenants.nextCursor,
			});
			expect(rest.tenantIds).toEqual(["tenant_c"]);
			await database.exec(
				`ALTER TABLE rolebook_policy_active DROP CONSTRAINT rolebook_policy_active_digest_fkey`,
			);
			await database.exec(
				`UPDATE rolebook_policy_active SET generation = 1, digest = 'not-a-digest' WHERE singleton`,
			);
			let corrupt = false;
			try {
				await store.readActivePointer();
			} catch (error) {
				corrupt = isPolicyStoreRowError(error);
			}
			expect(corrupt).toBe(true);
		} finally {
			await database.close();
		}
	});
});
