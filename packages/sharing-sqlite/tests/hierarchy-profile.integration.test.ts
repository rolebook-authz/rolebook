/**
 * R6 hierarchy control profile binding on real SQLite files (bun:sqlite and libSQL): the resource
 * descriptor's profile is persisted once, in `main`, and every adapter for that resource must
 * present exactly that profile. A different profile, a legacy schema without the binding, or a
 * TEMP object shadowing any guarded name refuses before B with no effect; separate explicitly
 * configured profiles may hold identical tenant IDs independently.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyResourceSharingMigrations,
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	APPLICATION_SCHEMA,
	hierarchyFamily,
	resource,
	registeredHierarchyStore,
} from "./support.js";

test("a sqlite profile id is the full main and prefix pair", () => {
	const prefix = "p".repeat(30);
	const tables = hierarchyControlTables(prefix);
	expect(tables.profileId).toBe(JSON.stringify(["main", prefix]));
	expect(tables.profileId.length).toBeLessThanOrEqual(128);
	expect(() => hierarchyControlTables("p".repeat(31))).toThrow();
});

const actor = { type: "user", id: "admin" } as const;
const occurredAt = new Date("2026-11-13T00:00:00.000Z");
const fence = createSqliteMembershipEligibilityFence({
	table: "member",
	tenantColumn: "organization_id",
	subjectIdColumn: "user_id",
});
const graph = hierarchyTypeGraph({
	tenant_admin: { actions: ["root_create"] },
	folder: { actions: ["read"], recursive: true },
});
const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
});

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

type Driver = "bun" | "libsql";

function databaseFile(): { path: string; admin: Database } {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-profile-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', 'admin')");
	admin.run(
		"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', 'p1', 'v1', 'private')",
	);
	return { path, admin };
}

/** One connection; `setup` runs first on that very connection (TEMP objects are per connection). */
async function open(
	driver: Driver,
	path: string,
	setup: readonly string[] = [],
): Promise<{ executor: ParameterizedSqliteExecutor; close(): Promise<void> }> {
	if (driver === "bun") {
		const executor = createBunSqliteExecutor(path);
		for (const statement of setup) await executor.query(statement);
		return { executor, close: () => executor.close() };
	}
	const client = createClient({ url: `file:${path}` });
	for (const statement of setup) await client.execute(statement);
	// The executor owns the client from here on; nothing else uses it.
	const libsql = createLibsqlExecutor(() => client);
	return { executor: libsql, close: () => libsql.close() };
}

const owners = (admin: Database) =>
	(admin.query("SELECT count(*) AS n FROM project_rolebook_owner").get() as { n: number }).n;

const initialize = (executor: ParameterizedSqliteExecutor, descriptor: SqliteResourceDescriptor) =>
	createSqliteSharingAdapter({ executor, resource: descriptor, lockEligibleSubjects: fence })
		.initializeResource({ tenantId: "w", resourceId: "p1", owner: actor, actor, occurredAt })
		.then(
			(value) => ({ status: "fulfilled" as const, value }),
			(error: unknown) => ({ status: "rejected" as const, error }),
		);

describe.each(["bun", "libsql"] as const)("hierarchy control profile on SQLite (%s)", (driver) => {
	test("persists the descriptor's profile once; the same profile on a fresh connection succeeds", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
		const tables = hierarchyControlTables();
		expect(admin.query(`SELECT * FROM ${tables.descriptorProfile}`).all()).toEqual([
			expect.objectContaining({
				sharing_table_prefix: "project",
				resource_type: "project",
				profile_id: '["main","rolebook_control"]',
			}),
		]);
		expect(admin.query("SELECT * FROM rolebook_descriptor_hierarchy_binding").all()).toEqual([
			{ sharing_table_prefix: "project", profile_id: '["main","rolebook_control"]' },
		]);
		// Bindings are immutable and permanent.
		expect(() =>
			admin.run("UPDATE rolebook_descriptor_hierarchy_binding SET profile_id = 'x'"),
		).toThrow("immutable");
		expect(() => admin.run(`UPDATE ${tables.descriptorProfile} SET resource_type = 'x'`)).toThrow(
			"immutable",
		);
		expect(() => admin.run("DELETE FROM rolebook_descriptor_hierarchy_binding")).toThrow(
			"permanent",
		);
		expect(() => admin.run(`DELETE FROM ${tables.descriptorProfile}`)).toThrow("permanent");
		// An ATTACHed database with forged, same-named control tables changes nothing: `main` is
		// pinned, so the explicitly configured same profile still validates and writes.
		const forged = join(path, "..", "forged.sqlite");
		const connection = await open(driver, path, [`ATTACH DATABASE '${forged}' AS forged`]);
		try {
			expect(await initialize(connection.executor, resource)).toEqual({
				status: "fulfilled",
				value: "applied",
			});
			expect(owners(admin)).toBe(1);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("a second adapter for the same resource cannot choose another profile", async () => {
		const { path, admin } = databaseFile();
		const other = { ...resource, hierarchyControl: { prefix: "other_control" } } as const;
		// Migrating the same family into another profile is refused and rolls back.
		const migrator = await open(driver, path);
		try {
			await applyResourceSharingMigrations(migrator.executor, resource);
			await expect(applyResourceSharingMigrations(migrator.executor, other)).rejects.toThrow(
				"already bound to another hierarchy control profile",
			);
		} finally {
			await migrator.close();
		}
		expect(
			admin
				.query(
					"SELECT name FROM sqlite_master WHERE name LIKE 'other_control_%' AND type = 'table'",
				)
				.all(),
		).toEqual([]);
		// Even with that profile's tables installed out of band, the persisted binding wins.
		for (const migration of createResourceSharingMigrations(other))
			if (migration.name.startsWith("hierarchy-control:other_control")) admin.run(migration.sql);
		const connection = await open(driver, path);
		try {
			const outcome = await initialize(connection.executor, other);
			expect(outcome).toMatchObject({
				status: "rejected",
				error: { code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" },
			});
			expect(owners(admin)).toBe(0);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("a TEMP object shadowing a control or binding table refuses", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
		// Resource and sharing table shadows keep their existing guards and exact refusals.
		for (const shadow of [
			"rolebook_control_tenant_writer_barrier",
			"rolebook_control_hierarchy_admission",
			"rolebook_control_hierarchy_tenant",
			"rolebook_control_hierarchy_link",
			"rolebook_control_hierarchy_inventory",
			"rolebook_control_principal_generation",
			"rolebook_control_descriptor_profile",
			"rolebook_control_control_receipt",
			"rolebook_control_hierarchy_verifier_progress",
			"rolebook_control_group_edge",
			"rolebook_control_group_graph",
			"rolebook_control_group_node",
			"rolebook_control_group_repair",
			"rolebook_descriptor_hierarchy_binding",
		]) {
			const connection = await open(driver, path, [`CREATE TEMP TABLE "${shadow}" (x)`]);
			try {
				const outcome = await initialize(connection.executor, resource);
				expect({ shadow, outcome }).toMatchObject({
					shadow,
					outcome: {
						status: "rejected",
						error: { code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" },
					},
				});
			} finally {
				await connection.close();
			}
		}
		expect(owners(admin)).toBe(0);
		admin.close();
	}, 30_000);

	test("a dropped database-wide binding table is profile_unbound, never a raw driver error", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
		admin.run("DROP TABLE main.rolebook_descriptor_hierarchy_binding");
		const connection = await open(driver, path);
		try {
			expect(await initialize(connection.executor, resource)).toMatchObject({
				status: "rejected",
				error: { code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" },
			});
			expect(owners(admin)).toBe(0);
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("a migration whose own binding proof fails (TEMP shadow on its connection) refuses and binds nothing", async () => {
		const { path, admin } = databaseFile();
		const migrator = await open(driver, path, [
			'CREATE TEMP TABLE "rolebook_descriptor_hierarchy_binding" (x)',
		]);
		try {
			await expect(applyResourceSharingMigrations(migrator.executor, resource)).rejects.toThrow(
				"already bound to another hierarchy control profile",
			);
		} finally {
			await migrator.close();
		}
		// The refusal rolled the migration back: no binding row was written in main.
		const bound = admin
			.query(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rolebook_descriptor_hierarchy_binding'",
			)
			.all() as { name: string }[];
		if (bound.length > 0)
			expect(
				admin.query("SELECT count(*) AS n FROM main.rolebook_descriptor_hierarchy_binding").get(),
			).toEqual({ n: 0 });
		admin.close();
	}, 30_000);

	test("a legacy schema without the profile binding is unbound, and enrollment needs registration", async () => {
		const { path, admin } = databaseFile();
		for (const migration of createResourceSharingMigrations(resource))
			if (!migration.name.includes("hierarchy-control-")) admin.run(migration.sql);
		const connection = await open(driver, path);
		try {
			expect(await initialize(connection.executor, resource)).toMatchObject({
				status: "rejected",
				error: { code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" },
			});
			expect(owners(admin)).toBe(0);
			// `folder` is not a registered family of this profile: enrollment refuses before B.
			await expect(
				createSqliteHierarchyStore({
					executor: connection.executor,
					policyStore: { tablePrefix: "rolebook" },
				}).enroll(graph, enrollment("w")),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			expect(
				admin.query("SELECT count(*) AS n FROM rolebook_control_tenant_writer_barrier").get(),
			).toEqual({ n: 0 });
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("a new family is never adopted into a profile with an admitted tenant; a bound rerun stays idempotent", async () => {
		const { path, admin } = databaseFile();
		const folderFamily = hierarchyFamily("folder");
		const noteFamily = hierarchyFamily("note");
		admin.run(folderFamily.schema);
		admin.run(noteFamily.schema);
		const connection = await open(driver, path);
		const registry = () =>
			admin
				.query(
					"SELECT sharing_table_prefix AS p FROM rolebook_control_descriptor_profile ORDER BY 1",
				)
				.all();
		const bindings = () =>
			admin
				.query(
					"SELECT sharing_table_prefix AS p FROM rolebook_descriptor_hierarchy_binding ORDER BY 1",
				)
				.all();
		try {
			await applyResourceSharingMigrations(connection.executor, resource);
			await applyResourceSharingMigrations(connection.executor, folderFamily.descriptor);
			expect(
				await (
					await registeredHierarchyStore({ executor: connection.executor })
				).enroll(graph, enrollment("w")),
			).toEqual({ status: "enrolled", lifecycleGeneration: "1" });
			// Already-bound, exactly matching reruns remain idempotent behind the admission.
			await applyResourceSharingMigrations(connection.executor, resource);
			await applyResourceSharingMigrations(connection.executor, folderFamily.descriptor);
			// (The raw list's own profile statements are rerunnable; its ADD COLUMN step never was.)
			for (const migration of createResourceSharingMigrations(resource))
				if (/hierarchy-control/.test(migration.name)) admin.run(migration.sql);
			// A genuinely new family is refused (runner: whole run rolled back) …
			await expect(
				applyResourceSharingMigrations(connection.executor, noteFamily.descriptor),
			).rejects.toThrow("already has admitted tenants");
			expect(
				admin.query("SELECT name FROM sqlite_master WHERE name LIKE 'note_rolebook_%'").all(),
			).toEqual([]);
			// … and so is a raw, statement-by-statement run, before any binding row is written.
			expect(() => {
				for (const migration of createResourceSharingMigrations(noteFamily.descriptor))
					admin.run(migration.sql);
			}).toThrow("already has admitted tenants");
			expect(registry()).toEqual([{ p: "folder" }, { p: "project" }]);
			expect(bindings()).toEqual([{ p: "folder" }, { p: "project" }]);
			// The unregistered family's adapter stays unavailable; nothing was written for it.
			admin.run(
				"INSERT INTO note (workspace_id, id, version, visibility) VALUES ('w', 'n1', 'v1', 'private')",
			);
			const outcome = await createSqliteSharingAdapter({
				executor: connection.executor,
				resource: noteFamily.descriptor,
				lockEligibleSubjects: fence,
			})
				.initializeResource({ tenantId: "w", resourceId: "n1", owner: actor, actor, occurredAt })
				.then(
					() => "applied",
					(error: unknown) => error,
				);
			expect(outcome).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			expect(admin.query("SELECT count(*) AS n FROM note_rolebook_owner").get()).toEqual({ n: 0 });
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("adoption refuses over an unproven prior (pre-profile) hierarchy authority", async () => {
		const { path, admin } = databaseFile();
		admin.run("CREATE TABLE rolebook_hierarchy_admission (tenant_id TEXT PRIMARY KEY)");
		const connection = await open(driver, path);
		try {
			// An empty prior table proves no prior admission: not a blocker.
			admin.run("INSERT INTO rolebook_hierarchy_admission VALUES ('w')");
			await expect(applyResourceSharingMigrations(connection.executor, resource)).rejects.toThrow(
				"unproven prior hierarchy authority",
			);
			expect(
				admin
					.query(
						"SELECT name FROM sqlite_master WHERE name = 'rolebook_descriptor_hierarchy_binding'",
					)
					.all(),
			).toEqual([]);
			admin.run("DELETE FROM rolebook_hierarchy_admission");
			await applyResourceSharingMigrations(connection.executor, resource);
			expect(await initialize(connection.executor, resource)).toEqual({
				status: "fulfilled",
				value: "applied",
			});
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);

	test("separate explicitly registered profiles keep identical tenant IDs independent", async () => {
		const { path, admin } = databaseFile();
		const folderFamily = hierarchyFamily("folder", { prefix: "tenant_b_control" });
		admin.run(folderFamily.schema);
		for (const descriptor of [resource, folderFamily.descriptor])
			for (const migration of createResourceSharingMigrations(descriptor)) admin.run(migration.sql);
		const connection = await open(driver, path);
		try {
			// Profile B enrolls tenant `w` for its own `folder` family.
			expect(
				await (
					await registeredHierarchyStore({
						executor: connection.executor,
						tablePrefix: "tenant_b_control",
					})
				).enroll(graph, enrollment("w")),
			).toEqual({ status: "enrolled", lifecycleGeneration: "1" });
			// The default profile never registered `folder`: it cannot enroll it.
			await expect(
				createSqliteHierarchyStore({
					executor: connection.executor,
					policyStore: { tablePrefix: "rolebook" },
				}).enroll(graph, enrollment("w")),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" });
			// `project` (default profile) stays flat for the same tenant ID.
			expect(await initialize(connection.executor, resource)).toEqual({
				status: "fulfilled",
				value: "applied",
			});
			// The enrolled profile's family refuses its flat writer.
			admin.run(
				"INSERT INTO folder (workspace_id, id, version, visibility) VALUES ('w', 'f1', 'v1', 'private')",
			);
			const folders = await createSqliteSharingAdapter({
				executor: connection.executor,
				resource: folderFamily.descriptor,
				lockEligibleSubjects: fence,
			})
				.initializeResource({ tenantId: "w", resourceId: "f1", owner: actor, actor, occurredAt })
				.then(
					() => "applied",
					(error: unknown) => error,
				);
			expect(folders).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			expect(admin.query("SELECT count(*) AS n FROM folder_rolebook_owner").get()).toEqual({
				n: 0,
			});
		} finally {
			await connection.close();
			admin.close();
		}
	}, 30_000);
});
