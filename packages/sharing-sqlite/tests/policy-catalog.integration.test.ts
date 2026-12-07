/**
 * Qualified policy identity and HW-8 catalog (design v3 §7) on SQLite (bun:sqlite and libSQL):
 * `main` qualification and temp-shadow refusal, verified zero-entry flat publication, the
 * legacy-shaped publisher routed through HW-8 once the catalog is non-empty (null-safe stored
 * roots), header/catalog trigger permanence, the atomic rollback guard, the 256 cap (refused before
 * writing 257) and registration refusal after any admission.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { definePolicy } from "@rolebook/core";
import type { PolicyStore } from "@rolebook/sharing";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { applyPolicyCatalogRegistration, captureSqlitePolicyStore } from "../src/policy-catalog.js";
import { applyPolicyStoreRollbackMigrations } from "../src/policy-store.js";
import { APPLICATION_SCHEMA, hierarchyFamily } from "./support.js";

const actor = { type: "user", id: "admin" };
const at = new Date("2026-11-13T00:00:00.000Z");
const mismatch = { code: "HIERARCHY_UNAVAILABLE", reason: "policy_profile_mismatch" };
const tables = hierarchyControlTables();
const resources = {
	tenant_admin: { actions: ["enroll"] },
	workspace: { actions: ["read"] },
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
} as const;
const role = <S extends "folder" | "document">(scope: S) => ({
	scope,
	rules: [{ effect: "allow" as const, permission: `${scope}:read` as `${S}:read` }],
});
const compatible = definePolicy({
	version: "2",
	resources,
	roles: { folder_viewer: role("folder"), document_viewer: role("document") },
});
const rootsIllegal = definePolicy({
	version: "3",
	resources: { ...resources, folder: { parent: "workspace", actions: ["read"], recursive: true } },
	roles: { folder_viewer: role("folder"), document_viewer: role("document") },
});
const graph = hierarchyTypeGraph(compatible.resources);
const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
});

let ids = 0;
async function publish(store: PolicyStore, policy: ReturnType<typeof definePolicy>) {
	const document = JSON.stringify(policy);
	const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
	await store.saveVersion({
		version: { digest, document, createdAt: at, createdBy: actor },
		audit: { id: `save-${++ids}`, action: "policy.version_saved", digest, actor, occurredAt: at },
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: `activate-${++ids}`, action: "policy.activated", digest, actor, occurredAt: at },
	});
}

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function databaseFile(options: { readonly families?: boolean } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-policy-catalog-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	if (options.families !== false) {
		for (const statement of APPLICATION_SCHEMA) admin.run(statement);
		for (const type of ["folder", "document"]) {
			const family = hierarchyFamily(type);
			admin.run(family.schema);
			for (const migration of createResourceSharingMigrations(family.descriptor))
				admin.run(migration.sql);
		}
	}
	return { path, admin };
}

function open(driver: "bun" | "libsql", path: string) {
	if (driver === "bun") {
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		return {
			executor: createBunSqliteExecutor(database),
			database,
			close: async () => database.close(),
		};
	}
	const client = createClient({ url: `file:${path}` });
	return {
		executor: createLibsqlExecutor(client),
		database: undefined,
		close: async () => client.close(),
	};
}

const register = (executor: ParameterizedSqliteExecutor) =>
	applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});

function attempt(work: () => unknown): string {
	try {
		work();
		return "ok";
	} catch (error) {
		return String((error as Error).message);
	}
}

describe.each(["bun", "libsql"] as const)("policy catalog on SQLite (%s)", (driver) => {
	async function withDatabase(
		work: (ctx: ReturnType<typeof databaseFile> & ReturnType<typeof open>) => Promise<void>,
		options?: { readonly families?: boolean },
	) {
		const file = databaseFile(options);
		const connection = open(driver, file.path);
		try {
			await work({ ...file, ...connection });
		} finally {
			await connection.close();
			file.admin.close();
		}
	}

	test("1/8/9: zero-entry flat publish; triggers keep header/catalog permanent; rollback is atomic and guarded", () =>
		withDatabase(
			async ({ admin, executor }) => {
				await applyPolicyStoreMigrations(executor);
				const store = createSqlitePolicyStore({ executor });
				expect(await publish(store, compatible)).toMatchObject({
					status: "activated",
					generation: "1",
				});
				for (const statement of [
					"DELETE FROM rolebook_policy_header",
					"UPDATE rolebook_policy_header SET protocol_version = 2",
					`UPDATE rolebook_policy_header SET policy_store_id = '["main","other"]'`,
					"UPDATE rolebook_policy_header SET catalog_generation = catalog_generation + 2",
					`INSERT INTO rolebook_policy_catalog VALUES (1, 'p', 'note', 'b', 'main', 'main', '["main","c"]', 'not canonical', 1)`,
				])
					expect(attempt(() => admin.run(statement))).not.toBe("ok");
				// A TEMP shadow of any family name refuses before any outcome.
				if (driver === "bun") {
					const shadowed = open("bun", admin.filename);
					try {
						shadowed.database?.run("CREATE TEMP TABLE rolebook_policy_active (x INTEGER)");
						await expect(
							createSqlitePolicyStore({ executor: shadowed.executor }).readActivePointer(),
						).rejects.toMatchObject(mismatch);
					} finally {
						await shadowed.close();
					}
				}
				// Missing header (unmigrated legacy store): every outcome refuses, nothing published.
				admin.run("DROP TABLE rolebook_policy_header");
				await expect(store.readActivePointer()).rejects.toMatchObject(mismatch);
				await expect(publish(store, rootsIllegal)).rejects.toMatchObject(mismatch);
				await applyPolicyStoreMigrations(executor);
				expect(await store.readActivePointer()).toMatchObject({ generation: "1" });
				// An empty catalog: the guarded rollback drops everything in one transaction.
				await applyPolicyStoreRollbackMigrations(executor);
				expect(
					admin
						.query(
							"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'rolebook_policy_%'",
						)
						.all(),
				).toEqual([]);
			},
			{ families: false },
		));

	test("2/HW-8/7: the legacy-shaped publisher routes through the catalog; registration refuses after admission; rollback guard refuses", () =>
		withDatabase(async ({ admin, executor }) => {
			await applyPolicyStoreMigrations(executor);
			expect(await register(executor)).toEqual({ appended: 2, catalogGeneration: "1" });
			// Identical rerun: idempotent, no generation step.
			expect(await register(executor)).toEqual({ appended: 0, catalogGeneration: "1" });
			const hierarchy = createSqliteHierarchyStore({
				executor,
				policyStore: { tablePrefix: "rolebook" },
			});
			const store = createSqlitePolicyStore({ executor });
			// C0-3 (store-proof classification): the COMPATIBLE baseline is active before
			// enrollment and before the first structure call; enrollment binds its generation.
			expect(await publish(store, compatible)).toMatchObject({ status: "activated" });
			const baseline = await store.readActivePointer();
			expect(baseline).toMatchObject({ generation: "1" });
			await hierarchy.enroll(graph, { ...enrollment("t1"), policyGeneration: baseline.generation });
			await hierarchy.structure(
				graph,
				"t1",
				{ authorityEpoch: "epoch-1", states: ["building"] },
				{
					kind: "create",
					target: { type: "folder", id: "f0" },
					parent: null,
				},
			);
			// A stored ROOT folder becomes illegal: null-safe HW-8 refuses, nothing published; the
			// compatible baseline stays current.
			await expect(publish(store, rootsIllegal)).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "policy_incompatible",
			});
			expect(await store.readActivePointer()).toEqual(baseline);
			// A new profile cannot register once a cataloged profile admitted a tenant.
			const note = hierarchyFamily("note", { prefix: "tenant_b_control" });
			admin.run(note.schema);
			for (const migration of createResourceSharingMigrations(note.descriptor))
				admin.run(migration.sql);
			await expect(
				applyPolicyCatalogRegistration(executor, {
					policyStore: { tablePrefix: "rolebook" },
					controlPrefixes: ["tenant_b_control"],
				}),
			).rejects.toThrow("admitted tenants");
			expect(admin.query("SELECT count(*) AS n FROM rolebook_policy_catalog").get()).toEqual({
				n: 2,
			});
			for (const statement of [
				"UPDATE rolebook_policy_catalog SET resource_type = 'x'",
				"DELETE FROM rolebook_policy_catalog",
			])
				expect(attempt(() => admin.run(statement))).toContain("append-only");
			await expect(applyPolicyStoreRollbackMigrations(executor)).rejects.toThrow("append-only");
			expect(admin.query("SELECT count(*) AS n FROM rolebook_policy_version").get()).toMatchObject({
				n: 2,
			});
		}));

	test("registration of several profiles in one call is canonical: catalog order never depends on caller order", () =>
		withDatabase(async ({ admin, executor }) => {
			await applyPolicyStoreMigrations(executor);
			const note = hierarchyFamily("note", { prefix: "tenant_b_control" });
			admin.run(note.schema);
			for (const migration of createResourceSharingMigrations(note.descriptor))
				admin.run(migration.sql);
			const order = () =>
				(
					admin
						.query(
							"SELECT control_profile_id, sharing_table_prefix FROM rolebook_policy_catalog ORDER BY entry_index",
						)
						.all() as { control_profile_id: string; sharing_table_prefix: string }[]
				).map((row) => row.control_profile_id);
			// The caller lists profile B first; entries are appended in canonical profile-id order.
			expect(
				await applyPolicyCatalogRegistration(executor, {
					policyStore: { tablePrefix: "rolebook" },
					controlPrefixes: ["tenant_b_control", tables.prefix, "tenant_b_control"],
				}),
			).toEqual({ appended: 3, catalogGeneration: "1" });
			const ids = order();
			expect(ids).toEqual([...ids].sort());
			expect(new Set(ids)).toEqual(
				new Set([tables.profileId, hierarchyControlTables("tenant_b_control").profileId]),
			);
			// The reversed call is the same registration: idempotent, no generation step.
			expect(
				await applyPolicyCatalogRegistration(executor, {
					policyStore: { tablePrefix: "rolebook" },
					controlPrefixes: [tables.prefix, "tenant_b_control"],
				}),
			).toEqual({ appended: 0, catalogGeneration: "1" });
			expect(order()).toEqual(ids);
		}));

	test("6: the catalog is capped at 256; registration refuses entry 257 before writing", () =>
		withDatabase(async ({ admin, executor }) => {
			await applyPolicyStoreMigrations(executor);
			admin.run("BEGIN IMMEDIATE");
			for (let index = 1; index <= 255; index += 1) {
				const descriptor = JSON.stringify([
					`p${index}`,
					"note",
					"b",
					"main",
					"main",
					'["main","c"]',
				]);
				admin.run(
					"INSERT INTO rolebook_policy_catalog VALUES (?, ?, 'note', 'b', 'main', 'main', '[\"main\",\"c\"]', ?, 1)",
					[index, `p${index}`, descriptor],
				);
			}
			admin.run("UPDATE rolebook_policy_header SET catalog_generation = 1");
			admin.run("COMMIT");
			await expect(register(executor)).rejects.toMatchObject(mismatch);
			expect(admin.query("SELECT count(*) AS n FROM rolebook_policy_catalog").get()).toEqual({
				n: 255,
			});
			// The capture still validates the full 255-entry catalog.
			expect((await captureSqlitePolicyStore(executor)).catalogGeneration).toBe("1");
		}));
});

describe("policy catalog races on SQLite (real concurrent connections)", () => {
	// Alternating retry pace decides which contender takes the released write lock first.
	const fast = { attempts: 100, backoffMs: () => 1 } as const;
	const slow = { attempts: 100, backoffMs: () => 25 } as const;
	async function race(
		work: (a: ParameterizedSqliteExecutor, b: ParameterizedSqliteExecutor) => Promise<void>,
		withProfileB = false,
	) {
		const file = databaseFile();
		if (withProfileB) {
			const note = hierarchyFamily("note", { prefix: "tenant_b_control" });
			file.admin.run(note.schema);
			for (const migration of createResourceSharingMigrations(note.descriptor))
				file.admin.run(migration.sql);
		}
		const holder = new Database(file.path);
		holder.exec("PRAGMA busy_timeout=0");
		const a = open("bun", file.path);
		const b = open("bun", file.path);
		try {
			await applyPolicyStoreMigrations(a.executor);
			if (withProfileB)
				await applyPolicyCatalogRegistration(a.executor, {
					policyStore: { tablePrefix: "rolebook" },
					controlPrefixes: [tables.prefix],
				});
			// Both contenders start while a third connection holds the write lock, then race for it.
			holder.run("BEGIN IMMEDIATE");
			const released = work(a.executor, b.executor);
			await Bun.sleep(30);
			holder.run("COMMIT");
			await released;
			return file.admin;
		} finally {
			await a.close();
			await b.close();
			holder.close();
		}
	}

	test("registration vs first enrollment of the same profile: BEGIN IMMEDIATE serializes; never an admission without its exact catalog", async () => {
		const orders = new Set<string>();
		for (let round = 0; round < 8; round += 1) {
			let registered: unknown;
			let enrolled: unknown;
			const admin = await race(async (a, b) => {
				const hierarchy = createSqliteHierarchyStore({
					executor: b,
					policyStore: { tablePrefix: "rolebook" },
					immediateRetry: round % 2 === 0 ? slow : fast,
				});
				[registered, enrolled] = await Promise.all([
					applyPolicyCatalogRegistration(a, {
						policyStore: { tablePrefix: "rolebook" },
						controlPrefixes: [tables.prefix],
						retry: round % 2 === 0 ? fast : slow,
					}).catch((error: unknown) => error),
					hierarchy.enroll(graph, enrollment("t1")).catch((error: unknown) => error),
				]);
			});
			expect(registered).toMatchObject({ appended: 2 });
			const admissions = admin
				.query(`SELECT policy_store_id AS id FROM ${tables.admission}`)
				.all() as { id: string }[];
			const catalog = admin.query("SELECT count(*) AS n FROM rolebook_policy_catalog").get();
			expect(catalog).toEqual({ n: 2 });
			if ((enrolled as { status?: string }).status === "enrolled") {
				orders.add("registration-first");
				expect(admissions).toEqual([{ id: '["main","rolebook"]' }]);
			} else {
				orders.add("enrollment-first");
				expect(enrolled).toMatchObject(mismatch);
				// The refused enrollment left no admission, hierarchy row or barrier mark.
				expect(admissions).toEqual([]);
				expect(admin.query(`SELECT count(*) AS n FROM ${tables.hierarchyTenant}`).get()).toEqual({
					n: 0,
				});
				expect(
					admin
						.query(
							`SELECT count(*) AS n FROM ${tables.barrier} WHERE enrollment_lifecycle IS NOT NULL`,
						)
						.get(),
				).toEqual({ n: 0 });
			}
			admin.close();
		}
		expect(orders.size).toBe(2);
		console.log(`[sqlite registration/enrollment race] observed orders: ${[...orders].join(", ")}`);
	}, 60_000);

	test("new-profile registration vs enrollment in a cataloged profile: registration never commits after an admission", async () => {
		const orders = new Set<string>();
		for (let round = 0; round < 8; round += 1) {
			let registered: unknown;
			let enrolled: unknown;
			const admin = await race(async (a, b) => {
				const hierarchy = createSqliteHierarchyStore({
					executor: b,
					policyStore: { tablePrefix: "rolebook" },
					immediateRetry: round % 2 === 0 ? slow : fast,
				});
				[registered, enrolled] = await Promise.all([
					applyPolicyCatalogRegistration(a, {
						policyStore: { tablePrefix: "rolebook" },
						controlPrefixes: ["tenant_b_control"],
						retry: round % 2 === 0 ? fast : slow,
					}).catch((error: unknown) => error),
					hierarchy.enroll(graph, enrollment("t1")).catch((error: unknown) => error),
				]);
			}, true);
			expect(enrolled).toMatchObject({ status: "enrolled" });
			const catalog = admin.query("SELECT count(*) AS n FROM rolebook_policy_catalog").get() as {
				n: number;
			};
			if (registered instanceof Error) {
				orders.add("enrollment-first");
				expect(registered.message).toContain("admitted tenants");
				expect(catalog).toEqual({ n: 2 });
			} else {
				orders.add("registration-first");
				expect(registered).toMatchObject({ appended: 1 });
				expect(catalog).toEqual({ n: 3 });
			}
			admin.close();
		}
		expect(orders.size).toBe(2);
		console.log(
			`[sqlite new-profile registration race] observed orders: ${[...orders].join(", ")}`,
		);
	}, 60_000);
});
