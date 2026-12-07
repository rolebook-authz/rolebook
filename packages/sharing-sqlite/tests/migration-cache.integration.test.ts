import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	applyResourceSharingMigrations,
	applyResourceSharingRollbackMigrations,
	createHierarchyControlMigrations,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	bunExecutor,
	memoryDatabase,
	resource,
} from "./support.js";

const databases: Database[] = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

function fixture() {
	const database = memoryDatabase();
	databases.push(database);
	applyStatements(database, APPLICATION_SCHEMA);
	const base = bunExecutor(database);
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
function sharingDefinitions(database: Database): readonly string[] {
	return SHARING_TABLES.map(
		(table) =>
			database
				.query<{ sql: string }, [string]>(
					"SELECT sql FROM main.sqlite_master WHERE name = ? AND type = 'table'",
				)
				.get(table)?.sql ?? "",
	);
}

function definition(database: Database): string {
	return (
		database
			.query<{ sql: string }, []>(
				"SELECT sql FROM main.sqlite_master WHERE name = 'project' AND type = 'table'",
			)
			.get()?.sql ?? ""
	);
}

function cached(database: Database): string | null {
	return (
		database
			.query<{ collation_validation: string | null }, []>(
				"SELECT collation_validation FROM main.rolebook_sharing_descriptor_binding WHERE sharing_table_prefix = 'project'",
			)
			.get()?.collation_validation ?? null
	);
}

function setCache(database: Database, value: string | null) {
	database
		.query(
			"UPDATE main.rolebook_sharing_descriptor_binding SET collation_validation = ? WHERE sharing_table_prefix = 'project'",
		)
		.run(value);
}

describe("SQLite declared-collation validation cache", () => {
	test("caches the final definition and skips probe DDL on populated unchanged reruns", async () => {
		const f = fixture();
		const before = definition(f.database);
		await f.migrate();
		// A fresh install probes the application key only: the sharing tables it creates carry no
		// COLLATE clause, so there is nothing to ask SQLite about.
		expect(f.probes()).toEqual(["project"]);
		expect(definition(f.database)).not.toBe(before);
		expect(JSON.parse(cached(f.database) ?? "null")).toEqual([
			2,
			"project|project|workspace_id|id|version|rolebook_sharing_revision",
			definition(f.database),
			sharingDefinitions(f.database),
		]);
		expect(sharingDefinitions(f.database).every((sql) => sql.startsWith("CREATE TABLE"))).toBe(
			true,
		);
		f.database.run(
			"WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 10000) INSERT INTO project(workspace_id,id,version,visibility) SELECT 'tenant',CAST(n AS TEXT),'v1','private' FROM ids",
		);
		const schemaVersion = f.database.query("PRAGMA main.schema_version").get();
		const validation = cached(f.database);
		f.statements.length = 0;
		await f.migrate();
		await f.migrate();
		expect(f.probes()).toEqual([]);
		expect(f.statements.some((sql) => sql.startsWith("DROP INDEX"))).toBe(false);
		expect(f.database.query("PRAGMA main.schema_version").get()).toEqual(schemaVersion);
		expect(cached(f.database)).toBe(validation);
		expect(f.database.query("SELECT count(*) AS count FROM project").get()).toEqual({
			count: 10000,
		});
	});

	test("revalidates a changed definition once, then caches it", async () => {
		const f = fixture();
		await f.migrate();
		const before = cached(f.database);
		f.database.run("ALTER TABLE project ADD COLUMN title TEXT");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
		expect(cached(f.database)).not.toBe(before);
		expect(JSON.parse(cached(f.database) ?? "null")[2]).toBe(definition(f.database));
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test("treats absent, malformed, old-version, and mismatched cache values as misses", async () => {
		const f = fixture();
		await f.migrate();
		const valid = cached(f.database);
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
			setCache(f.database, value);
			f.statements.length = 0;
			await f.migrate();
			expect(f.probes()).toEqual(["project", ...SHARING_TABLES]);
			expect(cached(f.database)).toBe(valid);
		}
		// A mismatch is a miss for the table it belongs to and nothing else.
		setCache(f.database, JSON.stringify([version, binding, "another definition", sharing]));
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual(["project"]);
		expect(cached(f.database)).toBe(valid);
		setCache(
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
		expect(cached(f.database)).toBe(valid);
	});

	test("probes a rebuilt sharing table once, then caches its definition", async () => {
		const f = fixture();
		await f.migrate();
		const valid = cached(f.database);
		const member = sharingDefinitions(f.database)[
			SHARING_TABLES.indexOf("project_rolebook_member")
		];
		if (!member) throw new Error("missing member table");
		// The documented repair: drop and recreate the table from a copy of its definition. The
		// copy is spelled differently from the stored text, so it is a miss for this table alone.
		f.database.run("PRAGMA foreign_keys = OFF");
		f.database.run("DROP TABLE project_rolebook_member");
		f.database.run(member.replace(/\s+/g, " "));
		f.database.run("PRAGMA foreign_keys = ON");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual(["project_rolebook_member"]);
		expect(cached(f.database)).not.toBe(valid);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test("upgrades a legacy registry and revalidates before saving its first cache", async () => {
		const f = fixture();
		f.database.run(
			"CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL) STRICT",
		);
		f.database.run(
			"INSERT INTO rolebook_sharing_descriptor_binding VALUES ('project','project|project|workspace_id|id|version|rolebook_sharing_revision')",
		);
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
		expect(cached(f.database)).toBeString();
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
	});

	test.each(["workspace_id", "id"])(
		"rejects drifted %s collation even with an explicit BINARY unique index",
		async (column) => {
			const f = fixture();
			await f.migrate();
			const validation = cached(f.database);
			const original = definition(f.database);
			// Anchor on a column boundary: "id TEXT" also occurs inside "workspace_id TEXT".
			const drifted = original.replace(
				new RegExp(`(^|[\\s(,"])${column} TEXT`),
				`$1${column} TEXT COLLATE NOCASE`,
			);
			const other = column === "id" ? "workspace_id" : "id";
			expect(drifted).toMatch(new RegExp(`(^|[\\s(,"])${column} TEXT COLLATE NOCASE`));
			expect(drifted).not.toMatch(new RegExp(`(^|[\\s(,"])${other} TEXT COLLATE NOCASE`));
			f.database.run("PRAGMA foreign_keys = OFF");
			f.database.run("DROP TABLE project");
			f.database.run(drifted);
			f.database.run(
				"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY,id COLLATE BINARY)",
			);
			f.database.run("PRAGMA foreign_keys = ON");
			f.statements.length = 0;
			await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
			expect(f.probes()).toHaveLength(1);
			expect(cached(f.database)).toBe(validation);
			expect(
				f.database
					.query("SELECT name FROM sqlite_master WHERE name = 'project_rolebook_collation_probe'")
					.all(),
			).toEqual([]);
		},
	);

	test("refuses a pre-planted collation_validation column whose default forges a cache entry", async () => {
		const database = memoryDatabase();
		databases.push(database);
		database.run(
			"CREATE TABLE project (workspace_id TEXT NOT NULL COLLATE NOCASE, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		database.run(
			"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		// A forged entry for the NOCASE table: the first migration's registry insert would take it
		// from the column default and skip the probe that rejects the NOCASE tenant column.
		const forged = JSON.stringify([
			2,
			"project|project|workspace_id|id|version|rolebook_sharing_revision",
			definition(database),
			sharingDefinitions(database),
		]).replaceAll("'", "''");
		database.run(
			`CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL, collation_validation TEXT DEFAULT '${forged}') STRICT`,
		);
		await expect(applyResourceSharingMigrations(bunExecutor(database), resource)).rejects.toThrow(
			"rolebook sharing collation_validation column must be nullable TEXT without a default",
		);
		expect(
			database.query("SELECT count(*) AS count FROM rolebook_sharing_descriptor_binding").get(),
		).toEqual({ count: 0 });
	});

	test("refuses a collation_validation column that is not nullable TEXT", async () => {
		for (const column of [
			"collation_validation INTEGER",
			"collation_validation TEXT NOT NULL DEFAULT ''",
		]) {
			const f = fixture();
			f.database.run(
				`CREATE TABLE rolebook_sharing_descriptor_binding (sharing_table_prefix TEXT NOT NULL PRIMARY KEY, descriptor_binding TEXT NOT NULL, ${column}) STRICT`,
			);
			await expect(f.migrate()).rejects.toThrow(
				"rolebook sharing collation_validation column must be nullable TEXT",
			);
		}
	});

	test("renaming a column re-triggers the probe", async () => {
		const f = fixture();
		await f.migrate();
		f.database.run("ALTER TABLE project RENAME COLUMN visibility TO audience");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("renaming the table away and back re-triggers the probe", async () => {
		const f = fixture();
		await f.migrate();
		f.database.run("ALTER TABLE project RENAME TO project_parked");
		f.database.run("ALTER TABLE project_parked RENAME TO project");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("a NOCASE copy renamed into the table's place is probed and rejected", async () => {
		const f = fixture();
		await f.migrate();
		const validation = cached(f.database);
		const copy = definition(f.database)
			.replace(/^CREATE TABLE "?project"?/, "CREATE TABLE project_copy")
			.replace("workspace_id TEXT", "workspace_id TEXT COLLATE NOCASE");
		f.database.run(copy);
		f.database.run(
			"CREATE UNIQUE INDEX copy_binary ON project_copy(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		f.database.run("PRAGMA foreign_keys = OFF");
		f.database.run("PRAGMA legacy_alter_table = ON");
		f.database.run("ALTER TABLE project RENAME TO project_original");
		f.database.run("ALTER TABLE project_copy RENAME TO project");
		f.database.run("PRAGMA legacy_alter_table = OFF");
		f.database.run("PRAGMA foreign_keys = ON");
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
		expect(f.probes()).toHaveLength(1);
		expect(cached(f.database)).toBe(validation);
	});

	test("a rerun after rollback reuses an unchanged cache and probes a NOCASE change", async () => {
		const f = fixture();
		await f.migrate();
		await applyResourceSharingRollbackMigrations(f.executor, resource);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);

		await applyResourceSharingRollbackMigrations(f.executor, resource);
		const drifted = definition(f.database).replace(
			"workspace_id TEXT",
			"workspace_id TEXT COLLATE NOCASE",
		);
		f.database.run("DROP TABLE project");
		f.database.run(drifted);
		f.database.run(
			"CREATE UNIQUE INDEX explicit_binary ON project(workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("both columns must be declared BINARY");
		expect(f.probes()).toHaveLength(1);
	});

	test("a cache hit still rejects index drift and recreates missing indexes", async () => {
		const f = fixture();
		await f.migrate();
		f.database.run("DROP INDEX project_rolebook_owner_subject_idx");
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toEqual([]);
		expect(
			f.database
				.query("SELECT name FROM sqlite_master WHERE name = 'project_rolebook_owner_subject_idx'")
				.all(),
		).toHaveLength(1);
		f.database.run("DROP INDEX project_rolebook_owner_subject_idx");
		f.database.run(
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner(subject_id)",
		);
		await expect(f.migrate()).rejects.toThrow("incompatible required index");
		expect(f.probes()).toEqual([]);
	});

	test("a cache hit still checks sharing table constraints", async () => {
		const f = fixture();
		await f.migrate();
		const sql = f.database
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_master WHERE name = 'project_rolebook_owner'",
			)
			.get()?.sql;
		if (!sql) throw new Error("missing owner table");
		f.database.run("DROP TABLE project_rolebook_owner");
		f.database.run(sql.replace("subject_type TEXT NOT NULL", "subject_type TEXT"));
		f.statements.length = 0;
		await expect(f.migrate()).rejects.toThrow("incompatible required column subject_type");
		expect(f.probes()).toEqual([]);
	});

	test("a cached descriptor cannot be reused by another descriptor with the same prefix", async () => {
		const f = fixture();
		await f.migrate();
		const before = cached(f.database);
		await expect(
			applyResourceSharingMigrations(f.executor, { ...resource, resourceType: "document" }),
		).rejects.toThrow("already bound to another concrete descriptor");
		expect(cached(f.database)).toBe(before);
	});

	test("rolls back an attempted cache write and schema changes when the transaction fails", async () => {
		const f = fixture();
		await f.migrate();
		const before = cached(f.database);
		f.database.run("ALTER TABLE project ADD COLUMN title TEXT");
		const failure = new Error("fail after saving validation");
		const failing: ParameterizedSqliteExecutor = {
			...f.executor,
			transaction: (options, operation) =>
				f.executor.transaction(options, async (transaction) => {
					await operation(transaction);
					// The write was attempted inside this transaction; it must not survive its failure.
					expect(cached(f.database)).not.toBe(before);
					throw failure;
				}),
		};
		await expect(applyResourceSharingMigrations(failing, resource)).rejects.toBe(failure);
		expect(cached(f.database)).toBe(before);
		f.statements.length = 0;
		await f.migrate();
		expect(f.probes()).toHaveLength(1);
	});

	test("failed first migration leaves neither registry nor successful validation", async () => {
		const f = fixture();
		// Failure after the collation probe, during creation of a sharing lookup index.
		f.database.run("CREATE VIEW project_rolebook_owner_subject_idx AS SELECT 1 AS sentinel");
		await expect(f.migrate()).rejects.toThrow();
		expect(f.probes()).toHaveLength(1);
		expect(
			f.database
				.query("SELECT name FROM sqlite_master WHERE name = 'rolebook_sharing_descriptor_binding'")
				.all(),
		).toEqual([]);
		expect(definition(f.database)).not.toContain("rolebook_sharing_revision");
	});
});

test("a drifted receipt-bound semantics table refuses migration", async () => {
	const f = fixture();
	await f.migrate();
	f.database.exec(
		"ALTER TABLE rolebook_control_hierarchy_authority_semantics_v1 ADD COLUMN extra TEXT",
	);
	await expect(f.migrate()).rejects.toThrow("Incompatible hierarchy authority semantics table");
	expect(() => {
		for (const migration of createHierarchyControlMigrations()) f.database.run(migration.sql);
	}).toThrow("Incompatible hierarchy authority semantics table");
});
