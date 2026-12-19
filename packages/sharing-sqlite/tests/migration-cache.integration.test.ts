import { afterEach, describe, expect, test } from "bun:test";
import type { OwnedExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	applyResourceSharingRollbackMigrations,
	createHierarchyControlMigrations,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	memoryExecutor,
	resource,
	sqlAll,
	sqlExec,
	sqlGet,
	sqlRun,
} from "./support.js";

const databases: OwnedExecutor[] = [];
afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
});

async function fixture() {
	const database = memoryExecutor();
	databases.push(database);
	await applyStatements(database, APPLICATION_SCHEMA);
	const base = database;
	const statements: string[] = [];
	const executor: ParameterizedSqliteExecutor = {
		...base,
		transaction: (options, operation) =>
			base.transaction(options, (transaction) =>
				operation({
					...transaction,
					query: (sql, values) => {
						statements.push(sql);
						return transaction.query(sql, values);
					},
				}),
			),
	};
	const migrate = () => applyResourceSharingMigrations(executor, resource);
	/** The tables probed so far, in order: one probe index is created per probed table. */
	const probes = () =>
		statements.flatMap((sql) => {
			const probe = sql.match(
				/^CREATE INDEX main\."project_rolebook_collation_probe" ON "([^"]+)" \(/,
			);
			return probe?.[1] === undefined ? [] : [probe[1]];
		});
	return { database, executor, statements, migrate, probes };
}

/** Every sharing table, in the order the cache entry lists their definitions. */
const SHARING_TABLES = [
	"project_rolebook_owner",
	"project_rolebook_member",
	"project_rolebook_invitation",
	"project_rolebook_audit",
	"project_rolebook_idempotency",
	"project_rolebook_lifecycle",
	"project_rolebook_import_receipt",
	"project_rolebook_revision_floor",
] as const;

/** The stored definition of every sharing table, in cache order; "" for one that does not exist. */
async function sharingDefinitions(database: OwnedExecutor): Promise<readonly string[]> {
	return await Promise.all(
		SHARING_TABLES.map(
			async (table) =>
				(
					await sqlGet<{ sql: string }>(
						database,
						"SELECT sql FROM main.sqlite_master WHERE name = ? AND type = 'table'",
						table,
					)
				)?.sql ?? "",
		),
	);
}

async function definition(database: OwnedExecutor): Promise<string> {
	return (
		(
			await sqlGet<{ sql: string }>(
				database,
				"SELECT sql FROM main.sqlite_master WHERE name = 'project' AND type = 'table'",
			)
		)?.sql ?? ""
	);
}

async function cached(database: ParameterizedSqliteExecutor): Promise<string | null> {
	return (
		(
			await sqlGet<{ collation_validation: string | null }>(
				database,
				"SELECT collation_validation FROM main.rolebook_sharing_descriptor_binding WHERE sharing_table_prefix = 'project'",
			)
		)?.collation_validation ?? null
	);
}

async function setCache(database: OwnedExecutor, value: string | null) {
	await sqlRun(
		database,
		"UPDATE main.rolebook_sharing_descriptor_binding SET collation_validation = ? WHERE sharing_table_prefix = 'project'",
		value,
	);
}

describe("SQLite declared-collation validation cache", () => {
	test("caches the final definition and skips probe DDL on populated unchanged reruns", async () => {
		const f = await fixture();
		const before = await definition(f.database);
		await f.migrate();
		// A fresh install probes the application key only: the sharing tables it creates carry no
		// COLLATE clause, so there is nothing to ask SQLite about.
		expect(f.probes()).toEqual(["project"]);
		expect(await definition(f.database)).not.toBe(before);
		expect(JSON.parse((await cached(f.database)) ?? "null")).toEqual([
			2,
			"project|project|workspace_id|id|version|rolebook_sharing_revision",
			await definition(f.database),
			await sharingDefinitions(f.database),
		]);
		expect(
			(await sharingDefinitions(f.database)).every((sql) => sql.startsWith("CREATE TABLE")),
		).toBe(true);
		await sqlRun(
			f.database,
			"WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 10000) INSERT INTO project(workspace_id,id,version,visibility) SELECT 'tenant',CAST(n AS TEXT),'v1','private' FROM ids",
		);
		const schemaVersion = await sqlGet(f.database, "PRAGMA main.schema_version");
		const validation = await cached(f.database);
		f.statements.length = 0;
		await f.migrate();
		await f.migrate();
		expect(f.probes()).toEqual([]);
		expect(f.statements.some((sql) => sql.startsWith("DROP INDEX"))).toBe(false);
		expect(await sqlGet(f.database, "PRAGMA main.schema_version")).toEqual(schemaVersion);
		expect(await cached(f.database)).toBe(validation);
		expect(await sqlGet(f.database, "SELECT count(*) AS count FROM project")).toEqual({
			count: 10000,
		});
	});

	test("revalidates a changed definition once, then caches it", async () => {
		const f = await fixture();
		await f.migrate();
		const before = await cached(f.database);
		await sqlRun(f.database, "ALTER TABLE project ADD COLUMN title TEXT");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
		expect(await cached(f.database)).not.toBe(before);
		expect(JSON.parse((await cached(f.database)) ?? "null")[2]).toBe(await definition(f.database));
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test("treats absent, malformed, old-version, and mismatched cache values as misses", async () => {
		const f = await fixture();
		await f.migrate();
		const valid = await cached(f.database);
		const [version, binding, sql, sharing] = JSON.parse(valid ?? "null") as [
			number,
			string,
			string,
			string[],
		];
		// An entry that vouches for nothing probes every table, the application key first.
		for (const value of [
			null,
			"",
			"{",
			"null",
			JSON.stringify([version - 1, binding, sql, sharing]),
			JSON.stringify([version, "another descriptor", sql, sharing]),
			JSON.stringify([version, binding, sql]),
			JSON.stringify([version, binding, sql, "not a list of definitions"]),
			JSON.stringify([version, binding, sql, [...sharing, "an extra definition"]]),
			JSON.stringify([version, binding, sql, [...sharing.slice(0, -1), 7]]),
		]) {
			await setCache(f.database, value);
			f.statements.length = 0;
			await f.migrate();
			expect(f.probes()).toEqual(["project", ...SHARING_TABLES]);
			expect(await cached(f.database)).toBe(valid);
		}
		// A mismatch is a miss for the table it belongs to and nothing else.
		await setCache(f.database, JSON.stringify([version, binding, "another definition", sharing]));
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual(["project"]);
		expect(await cached(f.database)).toBe(valid);
		await setCache(
			f.database,
			JSON.stringify([
				version,
				binding,
				sql,
				sharing.map((definition, index) => (index === 1 ? "another definition" : definition)),
			]),
		);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual(["project_rolebook_member"]);
		expect(await cached(f.database)).toBe(valid);
	});

	test("probes a rebuilt sharing table once, then caches its definition", async () => {
		const f = await fixture();
		await f.migrate();
		const valid = await cached(f.database);
		const member = (await sharingDefinitions(f.database))[
			SHARING_TABLES.indexOf("project_rolebook_member")
		];
		if (!member) throw new Error("missing member table");
		// The documented repair: drop and recreate the table from a copy of its definition. The
		// copy is spelled differently from the stored text, so it is a miss for this table alone.
		await sqlRun(f.database, "PRAGMA foreign_keys = OFF");
		await sqlRun(f.database, "DROP TABLE project_rolebook_member");
		await sqlRun(f.database, member.replace(/\s+/g, " "));
		await sqlRun(f.database, "PRAGMA foreign_keys = ON");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual(["project_rolebook_member"]);
		expect(await cached(f.database)).not.toBe(valid);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test("upgrades a legacy registry and revalidates before saving its first cache", async () => {
		const f = await fixture();
		await sqlRun(
			f.database,
			"CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL) STRICT",
		);
		await sqlRun(
			f.database,
			"INSERT INTO rolebook_sharing_descriptor_binding VALUES ('project','project|project|workspace_id|id|version|rolebook_sharing_revision')",
		);
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
		expect(await cached(f.database)).toBeString();
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test.each(["workspace_id", "id"])(
		"rejects drifted %s collation even with an explicit BINARY unique index",
		async (column) => {
			const f = await fixture();
			await f.migrate();
			const validation = await cached(f.database);
			const original = await definition(f.database);
			// Anchor on a column boundary: "id TEXT" also occurs inside "workspace_id TEXT".
			const drifted = original.replace(
				new RegExp(`(^|[\\s(,"])${column} TEXT`),
				`$1${column} TEXT COLLATE NOCASE`,
			);
			const other = column === "id" ? "workspace_id" : "id";
			expect(drifted).toMatch(new RegExp(`(^|[\\s(,"])${column} TEXT COLLATE NOCASE`));
			expect(drifted).not.toMatch(new RegExp(`(^|[\\s(,"])${other} TEXT COLLATE NOCASE`));
			await sqlRun(f.database, "PRAGMA foreign_keys = OFF");
			await sqlRun(f.database, "DROP TABLE project");
			await sqlRun(f.database, drifted);
			await sqlRun(
				f.database,
				"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY,id COLLATE BINARY)",
			);
			await sqlRun(f.database, "PRAGMA foreign_keys = ON");
			f.statements.length = 0;
			await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
			expect(f.probes()).toHaveLength(1);
			expect(await cached(f.database)).toBe(validation);
			expect(
				await sqlAll(
					f.database,
					"SELECT name FROM sqlite_master WHERE name = 'project_rolebook_collation_probe'",
				),
			).toEqual([]);
		},
	);

	test("refuses a pre-planted collation_validation column whose default forges a cache entry", async () => {
		const database = memoryExecutor();
		databases.push(database);
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL COLLATE NOCASE, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		await sqlRun(
			database,
			"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		// A forged entry for the NOCASE table: the first migration's registry insert would take it
		// from the column default and skip the probe that rejects the NOCASE tenant column.
		const forged = JSON.stringify([
			2,
			"project|project|workspace_id|id|version|rolebook_sharing_revision",
			await definition(database),
			await sharingDefinitions(database),
		]).replaceAll("'", "''");
		await sqlRun(
			database,
			`CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL, collation_validation TEXT DEFAULT '${forged}') STRICT`,
		);
		await expect(applyResourceSharingMigrations(database, resource)).rejects.toThrow(
			"rolebook sharing collation_validation column must be nullable TEXT without a default",
		);
		expect(
			await sqlGet(database, "SELECT count(*) AS count FROM rolebook_sharing_descriptor_binding"),
		).toEqual({ count: 0 });
	});

	test("refuses a collation_validation column that is not nullable TEXT", async () => {
		for (const column of [
			"collation_validation INTEGER",
			"collation_validation TEXT NOT NULL DEFAULT ''",
		]) {
			const f = await fixture();
			await sqlRun(
				f.database,
				`CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL, ${column}) STRICT`,
			);
			await expect(f.migrate()).rejects.toThrow(
				"rolebook sharing collation_validation column must be nullable TEXT",
			);
		}
	});

	test("renaming a column re-triggers the probe", async () => {
		const f = await fixture();
		await f.migrate();
		await sqlRun(f.database, "ALTER TABLE project RENAME COLUMN visibility TO audience");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("renaming the table away and back re-triggers the probe", async () => {
		const f = await fixture();
		await f.migrate();
		await sqlRun(f.database, "ALTER TABLE project RENAME TO project_parked");
		await sqlRun(f.database, "ALTER TABLE project_parked RENAME TO project");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("a NOCASE copy renamed into the table's place is probed and rejected", async () => {
		const f = await fixture();
		await f.migrate();
		const validation = await cached(f.database);
		const copy = (await definition(f.database))
			.replace(/^CREATE TABLE "?project"?/, "CREATE TABLE project_copy")
			.replace("workspace_id TEXT", "workspace_id TEXT COLLATE NOCASE");
		await sqlRun(f.database, copy);
		await sqlRun(
			f.database,
			"CREATE UNIQUE INDEX copy_binary ON project_copy(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		await sqlRun(f.database, "PRAGMA foreign_keys = OFF");
		await sqlRun(f.database, "PRAGMA legacy_alter_table = ON");
		await sqlRun(f.database, "ALTER TABLE project RENAME TO project_original");
		await sqlRun(f.database, "ALTER TABLE project_copy RENAME TO project");
		await sqlRun(f.database, "PRAGMA legacy_alter_table = OFF");
		await sqlRun(f.database, "PRAGMA foreign_keys = ON");
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
		expect(f.probes()).toHaveLength(1);
		expect(await cached(f.database)).toBe(validation);
	});

	test("a rerun after rollback reuses an unchanged cache and probes a NOCASE change", async () => {
		const f = await fixture();
		await f.migrate();
		await applyResourceSharingRollbackMigrations(f.executor, resource);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);

		await applyResourceSharingRollbackMigrations(f.executor, resource);
		const drifted = (await definition(f.database)).replace(
			"workspace_id TEXT",
			"workspace_id TEXT COLLATE NOCASE",
		);
		await sqlRun(f.database, "DROP TABLE project");
		await sqlRun(f.database, drifted);
		await sqlRun(
			f.database,
			"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
		expect(f.probes()).toHaveLength(1);
	});

	test("a cache hit still rejects index drift and recreates missing indexes", async () => {
		const f = await fixture();
		await f.migrate();
		await sqlRun(f.database, "DROP INDEX project_rolebook_owner_subject_idx");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
		expect(
			await sqlAll(
				f.database,
				"SELECT name FROM sqlite_master WHERE name = 'project_rolebook_owner_subject_idx'",
			),
		).toHaveLength(1);
		await sqlRun(f.database, "DROP INDEX project_rolebook_owner_subject_idx");
		await sqlRun(
			f.database,
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner(subject_id)",
		);
		await expect(f.migrate()).rejects.toThrow("incompatible required index");
		expect(f.probes()).toEqual([]);
	});

	test("a cache hit still checks sharing table constraints", async () => {
		const f = await fixture();
		await f.migrate();
		const sql = (
			await sqlGet<{ sql: string }>(
				f.database,
				"SELECT sql FROM sqlite_master WHERE name = 'project_rolebook_owner'",
			)
		)?.sql;
		if (!sql) throw new Error("missing owner table");
		await sqlRun(f.database, "DROP TABLE project_rolebook_owner");
		await sqlRun(f.database, sql.replace("subject_type TEXT NOT NULL", "subject_type TEXT"));
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("incompatible required column subject_type");
		expect(f.probes()).toEqual([]);
	});

	test("a cached descriptor cannot be reused by another descriptor with the same prefix", async () => {
		const f = await fixture();
		await f.migrate();
		const before = await cached(f.database);
		await expect(
			applyResourceSharingMigrations(f.executor, { ...resource, resourceType: "document" }),
		).rejects.toThrow("already bound to another concrete descriptor");
		expect(await cached(f.database)).toBe(before);
	});

	test("rolls back an attempted cache write and schema changes when the transaction fails", async () => {
		const f = await fixture();
		await f.migrate();
		const before = await cached(f.database);
		await sqlRun(f.database, "ALTER TABLE project ADD COLUMN title TEXT");
		const failure = new Error("fail after saving validation");
		const failing: ParameterizedSqliteExecutor = {
			...f.executor,
			transaction: (options, operation) =>
				f.executor.transaction(options, async (transaction) => {
					await operation(transaction);
					// The write was attempted inside this transaction; it must not survive its failure.
					expect(await cached(transaction)).not.toBe(before);
					throw failure;
				}),
		};
		await expect(applyResourceSharingMigrations(failing, resource)).rejects.toBe(failure);
		expect(await cached(f.database)).toBe(before);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("failed first migration leaves neither registry nor successful validation", async () => {
		const f = await fixture();
		// Failure after the collation probe, during creation of a sharing lookup index.
		await sqlRun(
			f.database,
			"CREATE VIEW project_rolebook_owner_subject_idx AS SELECT 1 AS sentinel",
		);
		await expect(f.migrate()).rejects.toThrow();
		expect(f.probes()).toHaveLength(1);
		expect(
			await sqlAll(
				f.database,
				"SELECT name FROM sqlite_master WHERE name = 'rolebook_sharing_descriptor_binding'",
			),
		).toEqual([]);
		expect(await definition(f.database)).not.toContain("rolebook_sharing_revision");
	});
});

test("a drifted receipt-bound semantics table refuses migration", async () => {
	const f = await fixture();
	await f.migrate();
	await sqlExec(
		f.database,
		"ALTER TABLE rolebook_control_hierarchy_authority_semantics_v1 ADD COLUMN extra TEXT",
	);
	await expect(f.migrate()).rejects.toThrow("Incompatible hierarchy authority semantics table");
	expect(async () => {
		for (const migration of createHierarchyControlMigrations())
			await sqlRun(f.database, migration.sql);
	}).toThrow("Incompatible hierarchy authority semantics table");
});
