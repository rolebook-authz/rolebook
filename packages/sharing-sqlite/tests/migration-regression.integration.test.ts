import { describe, expect, test } from "bun:test";
import type { OwnedExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	createResourceSharingMigrations,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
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

/*
 * Reruns must verify every existing object and fail closed on drift instead of silently reusing a
 * table that `CREATE TABLE IF NOT EXISTS` would leave as it is. Each case builds the drift by hand
 * on a real bun:sqlite database and checks both the error and that nothing was changed.
 */

async function migrated(): Promise<{
	readonly database: OwnedExecutor;
	readonly executor: OwnedExecutor;
}> {
	const database = memoryExecutor();
	await applyStatements(database, APPLICATION_SCHEMA);
	return { database, executor: database };
}

async function schema(database: OwnedExecutor): Promise<readonly unknown[]> {
	return await sqlAll(
		database,
		"SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name",
	);
}

/** The generated CREATE TABLE for one sharing table, for building drifted copies. */
function generatedTable(name: string, descriptor: SqliteResourceDescriptor = resource): string {
	const statement = createResourceSharingMigrations(descriptor).find((migration) =>
		migration.sql.startsWith(`CREATE TABLE IF NOT EXISTS "${name}"`),
	);
	if (!statement) throw new Error(`no generated table ${name}`);
	return statement.sql;
}

async function expectRerunRejected(
	database: OwnedExecutor,
	executor: OwnedExecutor,
	message: string | RegExp,
	descriptor: SqliteResourceDescriptor = resource,
): Promise<void> {
	const before = await schema(database);
	await expect(applyResourceSharingMigrations(executor, descriptor)).rejects.toThrow(message);
	expect(await schema(database)).toEqual(before);
}

describe("complete migration sequence regressions", () => {
	test("creates the schema once and reruns without changing it", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		const first = await schema(database);
		expect(first.map((row) => (row as { name: string }).name)).toEqual(
			expect.arrayContaining([
				"project_rolebook_owner",
				"project_rolebook_member",
				"project_rolebook_invitation",
				"project_rolebook_audit",
				"project_rolebook_idempotency",
				"project_rolebook_lifecycle",
				"project_rolebook_revision_floor",
				"project_rolebook_key_guard",
				"project_rolebook_delete_cleanup",
				"rolebook_sharing_descriptor_binding",
				"project_rolebook_owner_subject_idx",
				"project_rolebook_member_subject_idx",
				"project_rolebook_audit_resource_idx",
			]),
		);
		await applyResourceSharingMigrations(executor, resource);
		expect(await schema(database)).toEqual(first);
		expect(
			await sqlAll(
				database,
				"SELECT sharing_table_prefix, descriptor_binding FROM rolebook_sharing_descriptor_binding",
			),
		).toEqual([
			{
				sharing_table_prefix: "project",
				descriptor_binding: "project|project|workspace_id|id|version|rolebook_sharing_revision",
			},
		]);
	});

	test("reuses the application primary key instead of adding a second resource index", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlAll(
				database,
				"SELECT name FROM sqlite_master WHERE name = 'project_rolebook_owner_resource_key'",
			),
		).toEqual([]);
	});

	test("creates the canonical resource key when the application table has no unique key", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		const executor = database;
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlAll(
				database,
				"SELECT * FROM pragma_index_xinfo('project_rolebook_owner_resource_key') WHERE key = 1",
			),
		).toEqual([
			{ seqno: 0, cid: 0, name: "workspace_id", desc: 0, coll: "BINARY", key: 1 },
			{ seqno: 1, cid: 1, name: "id", desc: 0, coll: "BINARY", key: 1 },
		]);
	});

	test("rejects a canonical resource key name with another definition", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		await sqlRun(
			database,
			"CREATE INDEX project_rolebook_owner_resource_key ON project (workspace_id, id)",
		);
		await expectRerunRejected(
			database,
			database,
			"rolebook sharing canonical resource index name has an incompatible definition",
		);
	});

	test("rejects a NOCASE tenant column even when a BINARY unique key exists", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL COLLATE NOCASE, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		// The index is BINARY, but every adapter lookup compares workspace_id with the column's
		// NOCASE collation, so TENANT_A would read tenant_a's rows.
		await sqlRun(
			database,
			"CREATE UNIQUE INDEX project_binary_key ON project (workspace_id COLLATE BINARY, id COLLATE BINARY)",
		);
		await sqlRun(database, "INSERT INTO project VALUES ('tenant_a', 'p1', 'v1', 'private')");
		expect(
			await sqlGet(
				database,
				"SELECT count(*) AS count FROM project WHERE workspace_id = 'TENANT_A'",
			),
		).toEqual({ count: 1 });
		await expectRerunRejected(database, database, "both columns must be declared BINARY");
	});

	test("refuses clearly when the collation probe name is already taken", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		await sqlRun(database, "CREATE INDEX project_rolebook_collation_probe ON project (visibility)");
		await expectRerunRejected(
			database,
			database,
			"rolebook sharing reserves the name project_rolebook_collation_probe for a temporary collation probe, but main already has a index with that name",
		);
	});

	test("probes uncached collations with a partial index without inserting index entries", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		const executor = database;
		const statements: string[] = [];
		await applyResourceSharingMigrations(
			{
				...executor,
				transaction: (options, operation) =>
					executor.transaction(options, (transaction) =>
						operation({
							...transaction,
							query: (sql, values) => {
								statements.push(sql);
								return transaction.query(sql, values);
							},
						}),
					),
			},
			resource,
		);
		const probe = statements.find((sql) => sql.startsWith("CREATE INDEX main."));
		expect(probe).toBe(
			'CREATE INDEX main."project_rolebook_collation_probe" ON "project" ("workspace_id", "id") WHERE 0',
		);
		expect(statements).toContain('DROP INDEX main."project_rolebook_collation_probe"');
	});

	test("rejects resource IDs that do not use BINARY collation", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL COLLATE NOCASE, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		await expectRerunRejected(
			database,
			database,
			"rolebook sharing requires a unique BINARY-collated (workspace_id, id) key on project",
		);
	});

	test.each([
		[
			"a missing application table",
			["CREATE TABLE other (id TEXT)"],
			"must be an ordinary table in main",
		],
		[
			"a view in place of the table",
			[
				"CREATE TABLE base (workspace_id TEXT, id TEXT, version TEXT)",
				"CREATE VIEW project AS SELECT * FROM base",
			],
			"must be an ordinary table in main",
		],
		[
			"an INTEGER resource ID",
			[
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id INTEGER NOT NULL, version TEXT NOT NULL)",
			],
			"rolebook sharing application column id must be declared TEXT",
		],
		[
			"an untyped tenant column",
			["CREATE TABLE project (workspace_id, id TEXT NOT NULL, version TEXT NOT NULL)"],
			"rolebook sharing application column workspace_id must be declared TEXT",
		],
		[
			"a missing version column",
			["CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL)"],
			"has no column version",
		],
		[
			"a nullable revision column",
			[
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, rolebook_sharing_revision INTEGER DEFAULT 0)",
			],
			"rolebook sharing revision column has incompatible type or nullability",
		],
		[
			"a TEXT revision column",
			[
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, rolebook_sharing_revision TEXT NOT NULL DEFAULT '0')",
			],
			"rolebook sharing revision column has incompatible type or nullability",
		],
		[
			"a non-zero revision default",
			[
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, rolebook_sharing_revision INTEGER NOT NULL DEFAULT 1)",
			],
			"rolebook sharing revision column must have DEFAULT 0",
		],
		[
			"a computed revision default",
			[
				"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, rolebook_sharing_revision INTEGER NOT NULL DEFAULT (abs(0)))",
			],
			"rolebook sharing revision column must have DEFAULT 0",
		],
	])("rejects %s", async (_label, statements, message) => {
		const database = memoryExecutor();
		await applyStatements(database, statements);
		await expectRerunRejected(database, database, message);
	});

	test.each([
		["the generated default", "DEFAULT 0"],
		["a quoted default", "DEFAULT '0'"],
		["a parenthesized default", "DEFAULT (0)"],
	])("accepts an existing revision column with %s", async (_label, defaultClause) => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			`CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, rolebook_sharing_revision INTEGER NOT NULL ${defaultClause}, PRIMARY KEY (workspace_id, id))`,
		);
		await applyResourceSharingMigrations(database, resource);
	});

	test("recreates missing owner, member, and audit lookup indexes on reruns", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		for (const index of [
			"project_rolebook_owner_subject_idx",
			"project_rolebook_member_subject_idx",
			"project_rolebook_audit_resource_idx",
			"project_rolebook_audit_incarnation_idx",
			"project_rolebook_audit_delivery_idx",
			"project_rolebook_audit_time_idx",
			"project_rolebook_idempotency_created_idx",
			"project_rolebook_idempotency_tenant_idx",
		]) {
			await sqlRun(database, `DROP INDEX ${index}`);
		}
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlAll(
				database,
				"SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'project_rolebook_%_idx' ORDER BY name",
			),
		).toEqual([
			{ name: "project_rolebook_audit_delivery_idx" },
			{ name: "project_rolebook_audit_incarnation_idx" },
			{ name: "project_rolebook_audit_resource_idx" },
			{ name: "project_rolebook_audit_time_idx" },
			{ name: "project_rolebook_idempotency_created_idx" },
			{ name: "project_rolebook_idempotency_tenant_idx" },
			{ name: "project_rolebook_member_subject_idx" },
			{ name: "project_rolebook_owner_subject_idx" },
		]);
	});

	test.each([
		[
			"different columns",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_id)",
		],
		[
			"a different column order",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_id, subject_type, resource_id)",
		],
		[
			"uniqueness",
			"CREATE UNIQUE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_type, subject_id, resource_id)",
		],
		[
			"a NOCASE collation",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_type COLLATE NOCASE, subject_id, resource_id)",
		],
		[
			"a partial predicate",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_type, subject_id, resource_id) WHERE subject_type = 'user'",
		],
		[
			"an expression",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, lower(subject_type), subject_id, resource_id)",
		],
		[
			"a descending key",
			"CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_owner (tenant_id, subject_type, subject_id, resource_id DESC)",
		],
	])("rejects an existing lookup index with %s", async (_label, index) => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "DROP INDEX project_rolebook_owner_subject_idx");
		await sqlRun(database, index);
		await expectRerunRejected(
			database,
			executor,
			"rolebook sharing table project_rolebook_owner has missing or incompatible required index project_rolebook_owner_subject_idx",
		);
	});

	test("rejects an audit index without its descending timestamp", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "DROP INDEX project_rolebook_audit_resource_idx");
		await sqlRun(
			database,
			"CREATE INDEX project_rolebook_audit_resource_idx ON project_rolebook_audit (tenant_id, resource_id, occurred_at)",
		);
		await expectRerunRejected(database, executor, "project_rolebook_audit_resource_idx");
	});

	/** Replace one generated sharing table with a hand-edited copy before the migration runs. */
	async function rejectsDriftedTable(
		table: string,
		edit: (sql: string) => string,
		message: string,
	): Promise<void> {
		const { database, executor } = await migrated();
		// Bind the descriptor first, so audit and lifecycle tables are not rejected as residue.
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "PRAGMA foreign_keys = OFF");
		await sqlRun(database, `DROP TABLE "${table}"`);
		await sqlRun(database, "PRAGMA foreign_keys = ON");
		await sqlRun(database, edit(generatedTable(table)));
		await expectRerunRejected(database, executor, message);
	}

	test.each([
		[
			"a TEXT timestamp",
			(sql: string) => sql.replace("created_at INTEGER NOT NULL", "created_at TEXT NOT NULL"),
			"incompatible required column created_at",
		],
		[
			"a nullable subject",
			(sql: string) => sql.replace("subject_id TEXT NOT NULL", "subject_id TEXT"),
			"incompatible required column subject_id",
		],
		[
			"a missing column",
			(sql: string) => sql.replace("  created_by_id TEXT NOT NULL,\n", ""),
			"incompatible required column created_by_id",
		],
		[
			"a narrower primary key",
			(sql: string) =>
				sql.replace("PRIMARY KEY (tenant_id, resource_id)", "PRIMARY KEY (resource_id, tenant_id)"),
			"is missing its required primary key",
		],
		[
			"a non-STRICT table",
			(sql: string) => sql.replace(") STRICT", ")"),
			"must be an ordinary STRICT table",
		],
		[
			"no foreign key",
			(sql: string) => sql.replace(/,\n {2}CONSTRAINT[^\n]*/, ""),
			"must have exactly one ON DELETE CASCADE ON UPDATE CASCADE foreign key",
		],
		[
			"a delete-only foreign key",
			(sql: string) => sql.replace(" ON UPDATE CASCADE", ""),
			"must have exactly one ON DELETE CASCADE ON UPDATE CASCADE foreign key",
		],
		[
			"a SET NULL foreign key",
			(sql: string) => sql.replace("ON DELETE CASCADE", "ON DELETE SET NULL"),
			"must have exactly one",
		],
		[
			"a foreign key to another table",
			(sql: string) =>
				sql
					.replace('REFERENCES "project"', 'REFERENCES "member"')
					.replace('("workspace_id", "id")', '("organization_id", "user_id")'),
			"must have exactly one",
		],
		[
			"swapped foreign key columns",
			(sql: string) => sql.replace('("workspace_id", "id")', '("id", "workspace_id")'),
			"must have exactly one",
		],
		[
			"a second foreign key touching the resource",
			(sql: string) =>
				sql.replace(
					") STRICT",
					',\n  FOREIGN KEY (resource_id, tenant_id) REFERENCES "project" ("id", "workspace_id")\n) STRICT',
				),
			"must have exactly one",
		],
	])("rejects an owner table with %s", async (_label, edit, message) => {
		await rejectsDriftedTable("project_rolebook_owner", edit, message);
	});

	test("rejects an invitation table without its recipient check", async () => {
		await rejectsDriftedTable(
			"project_rolebook_invitation",
			(sql) => sql.replace(/,\n {2}CHECK \([\s\S]*?\)\),?/, ","),
			"rolebook sharing table project_rolebook_invitation is missing its required recipient check constraint",
		);
		await rejectsDriftedTable(
			"project_rolebook_invitation",
			(sql) =>
				sql.replace("recipient_subject_id IS NOT NULL)", "recipient_subject_type IS NOT NULL)"),
			"is missing its required recipient check constraint",
		);
	});

	test("accepts a reformatted recipient check read from the stored CREATE TABLE sql", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "DROP TABLE project_rolebook_invitation");
		await sqlRun(
			database,
			generatedTable("project_rolebook_invitation")
				.replace(/\n\s+OR /, "\n  or ")
				.replaceAll("IS NOT NULL", "is   not  null")
				.replace("CHECK (", "check(\n    "),
		);
		await applyResourceSharingMigrations(executor, resource);
	});

	test("rejects audit, idempotency, and lifecycle tables whose key columns drifted", async () => {
		await rejectsDriftedTable(
			"project_rolebook_audit",
			(sql) => sql.replace("occurred_at INTEGER NOT NULL", "occurred_at REAL NOT NULL"),
			"incompatible required column occurred_at",
		);
		await rejectsDriftedTable(
			"project_rolebook_idempotency",
			(sql) =>
				sql.replace(
					"resulting_sharing_revision INTEGER NOT NULL",
					"resulting_sharing_revision TEXT NOT NULL",
				),
			"incompatible required column resulting_sharing_revision",
		);
		await rejectsDriftedTable(
			"project_rolebook_lifecycle",
			(sql) => sql.replace("idempotency_fingerprint TEXT NOT NULL", "idempotency_fingerprint TEXT"),
			"incompatible required column idempotency_fingerprint",
		);
	});

	test("leaves the database unchanged when a check fails after DDL would have started", async () => {
		const database = memoryExecutor();
		await sqlRun(
			database,
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL)",
		);
		// The canonical key and revision column are needed, but the owner table has drifted.
		await sqlRun(database, generatedTable("project_rolebook_owner").replace(") STRICT", ")"));
		await expectRerunRejected(database, database, "must be an ordinary STRICT table");
		expect(
			await sqlAll(database, "SELECT name FROM pragma_table_info('project')"),
		).not.toContainEqual({
			name: "rolebook_sharing_revision",
		});
	});

	test("binds the prefix to one concrete descriptor and rejects another table reusing it", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(
			database,
			"CREATE TABLE invoice (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
		);
		await expectRerunRejected(
			database,
			executor,
			/rolebook sharing (prefix is already bound to another concrete descriptor|table project_rolebook_owner must have exactly one)/,
			{ ...resource, table: "invoice" },
		);
		await expectRerunRejected(
			database,
			executor,
			"rolebook sharing prefix is already bound to another concrete descriptor",
			{ ...resource, resourceVersionColumn: "visibility" },
		);
	});

	test("rejects audit, lifecycle, or revision-floor residue without its exact descriptor binding", async () => {
		for (const residue of [
			"project_rolebook_audit",
			"project_rolebook_lifecycle",
			"project_rolebook_revision_floor",
		]) {
			const { database, executor } = await migrated();
			await sqlRun(database, generatedTable(residue));
			await expectRerunRejected(
				database,
				executor,
				"rolebook sharing audit/lifecycle/revision-floor residue requires its exact descriptor binding",
			);
		}
	});

	test("refuses pre-trigger FK-off delete orphans until repaired", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlExec(
			database,
			`DROP TRIGGER project_rolebook_delete_cleanup;
 INSERT INTO project (workspace_id,id,version,visibility) VALUES ('tenant','shared','v1','private'),('other','shared','v1','private');
 INSERT INTO project_rolebook_owner VALUES ('tenant','shared','user','owner',0,'user','owner','old');
 PRAGMA foreign_keys=OFF;
 DELETE FROM project WHERE workspace_id='tenant';
 PRAGMA foreign_keys=ON;`,
		);
		await expectRerunRejected(database, executor, /Orphaned.*project_rolebook_owner.*repair/);
		expect(await sqlGet(database, "SELECT incarnation_id FROM project_rolebook_owner")).toEqual({
			incarnation_id: "old",
		});
		await sqlRun(database, "DELETE FROM project_rolebook_owner WHERE incarnation_id='old'");
		await applyResourceSharingMigrations(executor, resource);
	});
	test("upgrades an existing install with the key guard and revision floors backfilled once", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility, rolebook_sharing_revision) VALUES ('tenant', 'shared', 'v1', 'private', 3), ('tenant', 'unshared', 'v1', 'private', 0)",
		);
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_owner VALUES ('tenant', 'shared', 'user', 'owner', 0, 'user', 'owner', 'incarnation-shared')",
		);
		// An install from before this release had neither object.
		await sqlRun(database, "DROP TRIGGER project_rolebook_delete_cleanup");
		await sqlRun(database, "DROP TRIGGER IF EXISTS project_rolebook_key_guard");
		await sqlRun(database, "DROP TABLE IF EXISTS project_rolebook_revision_floor");
		await applyResourceSharingMigrations(executor, resource);
		// Only initialized resources hold a revision a snapshot can carry.
		const floors = async () =>
			await sqlAll(
				database,
				"SELECT tenant_id, resource_id, sharing_revision FROM project_rolebook_revision_floor",
			);
		expect(await floors()).toEqual([
			{ tenant_id: "tenant", resource_id: "shared", sharing_revision: 3 },
		]);
		expect(
			async () =>
				await sqlRun(database, "UPDATE project SET workspace_id = 'other' WHERE id = 'shared'"),
		).toThrow("changes only through resourceMovedInTransaction");
		// A rerun finds both and leaves them, without backfilling again.
		await sqlRun(database, "UPDATE project SET rolebook_sharing_revision = 9 WHERE id = 'shared'");
		const upgraded = await schema(database);
		await applyResourceSharingMigrations(executor, resource);
		expect(await schema(database)).toEqual(upgraded);
		expect(await floors()).toEqual([
			{ tenant_id: "tenant", resource_id: "shared", sharing_revision: 3 },
		]);
	});

	test.each([
		[
			"an altered delete cleanup",
			"DROP TRIGGER project_rolebook_delete_cleanup; CREATE TRIGGER project_rolebook_delete_cleanup AFTER DELETE ON project BEGIN SELECT 1; END",
			"delete cleanup trigger project_rolebook_delete_cleanup on project is not the generated definition",
		],
		[
			"a key guard that no longer raises",
			"DROP TRIGGER project_rolebook_key_guard; CREATE TRIGGER project_rolebook_key_guard BEFORE UPDATE OF workspace_id, id ON project BEGIN SELECT 1; END",
			"key guard trigger project_rolebook_key_guard on project is not the generated definition",
		],
		[
			"a key guard on another table",
			"DROP TRIGGER project_rolebook_key_guard; CREATE TRIGGER project_rolebook_key_guard BEFORE UPDATE ON member BEGIN SELECT 1; END",
			"key guard trigger project_rolebook_key_guard on project is not the generated definition",
		],
		[
			"a revision floor table that is not STRICT",
			"DROP TABLE project_rolebook_revision_floor; CREATE TABLE project_rolebook_revision_floor (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, sharing_revision INTEGER NOT NULL, PRIMARY KEY (tenant_id, resource_id))",
			"rolebook sharing table project_rolebook_revision_floor must be an ordinary STRICT table",
		],
		[
			"a revision floor table keyed by resource alone",
			"DROP TABLE project_rolebook_revision_floor; CREATE TABLE project_rolebook_revision_floor (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL PRIMARY KEY, sharing_revision INTEGER NOT NULL) STRICT",
			"rolebook sharing table project_rolebook_revision_floor is missing its required primary key",
		],
	])("rejects %s", async (_label, drift, message) => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, drift);
		await expectRerunRejected(database, executor, message);
	});

	test("binds sharing resource types longer than a SQL identifier", async () => {
		const { database, executor } = await migrated();
		const resourceType = `project_${"x".repeat(120)}`;
		await applyResourceSharingMigrations(executor, { ...resource, resourceType });
		expect(
			await sqlGet(database, "SELECT descriptor_binding FROM rolebook_sharing_descriptor_binding"),
		).toEqual({
			descriptor_binding: `${resourceType}|project|workspace_id|id|version|rolebook_sharing_revision`,
		});
	});

	test("keeps generated revision defaults and permits distinct audit events at the same time", async () => {
		const { database, executor } = await migrated();
		await sqlRun(database, "INSERT INTO project VALUES ('tenant', 'existing', 'v1', 'private')");
		await applyResourceSharingMigrations(executor, resource);
		expect(await sqlGet(database, "SELECT rolebook_sharing_revision FROM project")).toEqual({
			rolebook_sharing_revision: 0,
		});
		for (const event of ["a", "b"]) {
			await sqlRun(
				database,
				`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key) VALUES ('${event}', 'tenant', 'existing', 'user', 'owner', 'member.granted', 0, '${event}')`,
			);
		}
		expect(await sqlGet(database, "SELECT count(*) AS count FROM project_rolebook_audit")).toEqual({
			count: 2,
		});
	});

	test("enforces the recipient check and STRICT types on the generated tables", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "PRAGMA foreign_keys = OFF");
		const insert = async (recipient: string, expiresAt: string) =>
			await sqlRun(
				database,
				`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id) VALUES ('t', 'r', 'i', ${recipient}, 'viewer', 'd', ${expiresAt}, 0, 'user', 'owner')`,
			);
		expect(() => insert("'user', 'u', 'u@example.test'", "0")).toThrow("CHECK constraint failed");
		expect(() => insert("NULL, NULL, NULL", "0")).toThrow("CHECK constraint failed");
		expect(() => insert("NULL, NULL, 'u@example.test'", "'tomorrow'")).toThrow(
			"cannot store TEXT value in INTEGER column",
		);
		await insert("NULL, NULL, 'u@example.test'", "1");
	});

	test("rejects a member table rebuilt with a NOCASE subject behind a BINARY lookup index", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(database, "PRAGMA foreign_keys = OFF");
		await sqlRun(database, 'DROP TABLE "project_rolebook_member"');
		await sqlRun(database, "PRAGMA foreign_keys = ON");
		await sqlRun(
			database,
			generatedTable("project_rolebook_member").replace(
				"subject_id TEXT NOT NULL",
				"subject_id TEXT NOT NULL COLLATE NOCASE",
			),
		);
		// The lookup index is BINARY, so the index check passes, but a comparison the index does
		// not serve uses the column's NOCASE collation: VIEWER reads viewer's membership.
		await sqlRun(
			database,
			"CREATE INDEX project_rolebook_member_subject_idx ON project_rolebook_member (tenant_id, subject_type, subject_id COLLATE BINARY, resource_id)",
		);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'p1', 'v1', 'private')",
		);
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_member VALUES ('tenant', 'p1', 'user', 'viewer', 'viewer', 0, 'user', 'owner', NULL)",
		);
		expect(
			await sqlGet(
				database,
				"SELECT count(*) AS count FROM project_rolebook_member WHERE tenant_id = 'tenant' AND resource_id = 'p1' AND subject_type = 'user' AND subject_id = 'VIEWER'",
			),
		).toEqual({ count: 1 });
		await expectRerunRejected(
			database,
			executor,
			"rolebook sharing table project_rolebook_member column subject_id must use BINARY collation",
		);
	});

	test("rejects an invitation table rebuilt with a NOCASE token digest or recipient", async () => {
		// The invitation table has no lookup index, so only the column probe can see this.
		await rejectsDriftedTable(
			"project_rolebook_invitation",
			(sql) =>
				sql.replace("token_digest TEXT NOT NULL", "token_digest TEXT NOT NULL COLLATE NOCASE"),
			"rolebook sharing table project_rolebook_invitation column token_digest must use BINARY collation",
		);
		await rejectsDriftedTable(
			"project_rolebook_invitation",
			(sql) => sql.replace("recipient_email TEXT,", "recipient_email TEXT COLLATE NOCASE,"),
			"rolebook sharing table project_rolebook_invitation column recipient_email must use BINARY collation",
		);
	});

	test("accepts faithfully rebuilt sharing tables once their collations are probed", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		for (const table of ["project_rolebook_member", "project_rolebook_invitation"]) {
			await sqlRun(database, "PRAGMA foreign_keys = OFF");
			await sqlRun(database, `DROP TABLE "${table}"`);
			await sqlRun(database, "PRAGMA foreign_keys = ON");
			await sqlRun(database, generatedTable(table));
		}
		// The rebuilt definitions match the cached ones exactly; clear the cache so the probe runs.
		await sqlRun(
			database,
			"UPDATE rolebook_sharing_descriptor_binding SET collation_validation = NULL",
		);
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlAll(
				database,
				"SELECT name FROM sqlite_master WHERE name = 'project_rolebook_member_subject_idx'",
			),
		).toHaveLength(1);
		expect(
			await sqlAll(database, "SELECT name FROM sqlite_master WHERE name LIKE '%collation_probe%'"),
		).toEqual([]);
	});

	test("adds the expected sharing revision to a legacy lifecycle table and keeps its records", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		// An install from before the column existed, with a record written then.
		await sqlRun(
			database,
			"ALTER TABLE project_rolebook_lifecycle DROP COLUMN expected_sharing_revision",
		);
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_lifecycle (tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, occurred_at) VALUES ('tenant', 'gone', 'delete', 'old', 'old', 0)",
		);
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlGet(
				database,
				"SELECT type, \"notnull\" AS not_null FROM pragma_table_info('project_rolebook_lifecycle') WHERE name = 'expected_sharing_revision'",
			),
		).toEqual({ type: "INTEGER", not_null: 0 });
		expect(
			await sqlAll(
				database,
				"SELECT idempotency_key, expected_sharing_revision FROM project_rolebook_lifecycle",
			),
		).toEqual([{ idempotency_key: "old", expected_sharing_revision: null }]);
		const upgraded = await schema(database);
		await applyResourceSharingMigrations(executor, resource);
		expect(await schema(database)).toEqual(upgraded);
	});

	test.each([
		[
			"a TEXT expected sharing revision",
			(sql: string) =>
				sql.replace("expected_sharing_revision INTEGER", "expected_sharing_revision TEXT"),
		],
		[
			"a NOT NULL expected sharing revision",
			(sql: string) =>
				sql.replace(
					"expected_sharing_revision INTEGER",
					"expected_sharing_revision INTEGER NOT NULL",
				),
		],
	])("rejects a lifecycle table with %s before any DDL", async (_label, edit) => {
		await rejectsDriftedTable(
			"project_rolebook_lifecycle",
			edit,
			"rolebook sharing table project_rolebook_lifecycle has incompatible required column expected_sharing_revision",
		);
	});
	test.each([
		[
			"member",
			"project_rolebook_member",
			"expires_at",
			"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ('tenant', 'p1', 'user', 'viewer', 'viewer', 0, 'user', 'owner')",
		],
		[
			"invitation",
			"project_rolebook_invitation",
			"membership_expires_at",
			"INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id) VALUES ('tenant', 'p1', 'i1', 'u@example.test', 'viewer', 'digest', 1, 0, 'user', 'owner')",
		],
	])(
		"adds the expiry column to a %s table from before it existed and keeps its rows",
		async (_label, table, column, insert) => {
			const { database, executor } = await migrated();
			await applyResourceSharingMigrations(executor, resource);
			await sqlRun(
				database,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'p1', 'v1', 'private')",
			);
			// An install from before the column existed, with a row written then.
			await sqlRun(database, `ALTER TABLE ${table} DROP COLUMN ${column}`);
			await sqlRun(database, insert);
			await applyResourceSharingMigrations(executor, resource);
			expect(
				await sqlGet(
					database,
					`SELECT type, "notnull" AS not_null FROM pragma_table_info('${table}') WHERE name = '${column}'`,
				),
			).toEqual({ type: "INTEGER", not_null: 0 });
			expect(await sqlAll(database, `SELECT ${column} AS expiry FROM ${table}`)).toEqual([
				{ expiry: null },
			]);
			const upgraded = await schema(database);
			await applyResourceSharingMigrations(executor, resource);
			expect(await schema(database)).toEqual(upgraded);
		},
	);

	test.each([
		["member", "project_rolebook_member", "expires_at", "TEXT"],
		["member", "project_rolebook_member", "expires_at", "INTEGER NOT NULL DEFAULT 0"],
		["invitation", "project_rolebook_invitation", "membership_expires_at", "TEXT"],
		[
			"invitation",
			"project_rolebook_invitation",
			"membership_expires_at",
			"INTEGER NOT NULL DEFAULT 0",
		],
	])(
		"rejects a %s table whose expiry column is %s before any DDL",
		async (_label, table, column, declaration) => {
			await rejectsDriftedTable(
				table,
				(sql: string) => sql.replace(`${column} INTEGER`, `${column} ${declaration}`),
				`rolebook sharing table ${table} has incompatible required column ${column}`,
			);
		},
	);

	test("adds incarnation identifiers to an existing install and attributes its history once", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'live', 'v1', 'private'), ('other', 'live', 'v1', 'private')",
		);
		// An install from before the identifiers existed, with rows written then.
		await sqlRun(database, "DROP INDEX project_rolebook_audit_incarnation_idx");
		await sqlRun(database, "ALTER TABLE project_rolebook_owner DROP COLUMN incarnation_id");
		await sqlRun(database, "ALTER TABLE project_rolebook_audit DROP COLUMN incarnation_id");
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_owner VALUES ('tenant', 'live', 'user', 'owner', 0, 'user', 'owner'), ('other', 'live', 'user', 'owner', 0, 'user', 'owner')",
		);
		for (const [event, tenant, key] of [
			["live-1", "tenant", "live"],
			["live-2", "tenant", "live"],
			["other-1", "other", "live"],
			["dead-1", "tenant", "dead"],
		] as const) {
			await sqlRun(
				database,
				`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key) VALUES ('${event}', '${tenant}', '${key}', 'user', 'owner', 'member.granted', 0, '${event}')`,
			);
		}
		await applyResourceSharingMigrations(executor, resource);
		for (const table of ["project_rolebook_owner", "project_rolebook_audit"]) {
			expect(
				await sqlGet(
					database,
					`SELECT type, "notnull" AS not_null FROM pragma_table_info('${table}') WHERE name = 'incarnation_id'`,
				),
			).toEqual({ type: "TEXT", not_null: 0 });
		}
		const owners = (await sqlAll(
			database,
			"SELECT tenant_id, incarnation_id FROM project_rolebook_owner ORDER BY tenant_id",
		)) as { readonly tenant_id: string; readonly incarnation_id: string }[];
		expect(owners.map((owner) => owner.incarnation_id)).toEqual([
			expect.stringMatching(/^[0-9a-f]{32}$/),
			expect.stringMatching(/^[0-9a-f]{32}$/),
		]);
		expect(owners[0]?.incarnation_id).not.toBe(owners[1]?.incarnation_id);
		const [other, tenant] = owners;
		const attributed = async () =>
			await sqlAll(
				database,
				"SELECT event_id, incarnation_id FROM project_rolebook_audit ORDER BY event_id",
			);
		// Pre-upgrade history goes to the resource live under its key; a dead key's stays NULL.
		expect(await attributed()).toEqual([
			{ event_id: "dead-1", incarnation_id: null },
			{ event_id: "live-1", incarnation_id: tenant?.incarnation_id },
			{ event_id: "live-2", incarnation_id: tenant?.incarnation_id },
			{ event_id: "other-1", incarnation_id: other?.incarnation_id },
		]);
		expect(
			await sqlAll(
				database,
				"SELECT name FROM pragma_index_list('project_rolebook_audit') WHERE name = 'project_rolebook_audit_incarnation_idx'",
			),
		).toHaveLength(1);
		const upgraded = await schema(database);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
		});
		expect(
			(
				await adapter.listAuditEvents({ tenantId: "tenant", resourceId: "live", limit: 10 })
			)?.events.map((event) => event.id),
		).toEqual(["live-2", "live-1"]);
		// The dead key is re-created; a later rerun must not hand it the earlier history.
		await withImmediateTransaction(executor, async (transaction) => {
			await transaction.query(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'dead', 'v1', 'private')",
			);
			await adapter.initializeResourceInTransaction(transaction, {
				tenantId: "tenant",
				resourceId: "dead",
				owner: { type: "user", id: "owner" },
				actor: { type: "user", id: "owner" },
				occurredAt: new Date(1),
			});
		});
		await applyResourceSharingMigrations(executor, resource);
		expect(await schema(database)).toEqual(upgraded);
		expect(
			(
				await adapter.listAuditEvents({ tenantId: "tenant", resourceId: "dead", limit: 10 })
			)?.events.map((event) => event.action),
		).toEqual(["resource.initialized"]);
		expect(
			await sqlGet(
				database,
				"SELECT incarnation_id FROM project_rolebook_audit WHERE event_id = 'dead-1'",
			),
		).toEqual({ incarnation_id: null });
		// An owner row a rolling upgrade's older instance wrote without one gets one on the rerun.
		await sqlRun(
			database,
			"UPDATE project_rolebook_owner SET incarnation_id = NULL WHERE tenant_id = 'other'",
		);
		await applyResourceSharingMigrations(executor, resource);
		expect(
			await sqlGet(
				database,
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'other'",
			),
		).toEqual({ incarnation_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
	});

	test("attributes only the live incarnation's pre-upgrade history, as the lifecycle events of the time delimit it", async () => {
		const { database, executor } = await migrated();
		await applyResourceSharingMigrations(executor, resource);
		await sqlRun(
			database,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'recreated', 'v1', 'private'), ('tenant', 'returned', 'v1', 'private'), ('tenant', 'plain', 'v1', 'private')",
		);
		await sqlRun(database, "DROP INDEX project_rolebook_audit_incarnation_idx");
		await sqlRun(database, "ALTER TABLE project_rolebook_owner DROP COLUMN incarnation_id");
		await sqlRun(database, "ALTER TABLE project_rolebook_audit DROP COLUMN incarnation_id");
		for (const key of ["recreated", "returned", "plain"]) {
			await sqlRun(
				database,
				`INSERT INTO project_rolebook_owner VALUES ('tenant', '${key}', 'user', 'owner', 0, 'user', 'owner')`,
			);
		}
		for (const [event, key, action, at] of [
			// Deleted and re-created before the upgrade.
			["r-init-1", "recreated", "resource.initialized", 0],
			["r-grant-1", "recreated", "member.granted", 1],
			["r-deleted", "recreated", "resource.deleted", 2],
			["r-same-instant", "recreated", "member.granted", 2],
			["r-init-2", "recreated", "resource.initialized", 3],
			["r-grant-2", "recreated", "member.granted", 3],
			["r-grant-3", "recreated", "member.granted", 9],
			// Moved away and re-created: no deletion, a later initialization.
			["m-grant-1", "returned", "member.granted", 4],
			["m-moved", "returned", "resource.moved", 5],
			["m-init-2", "returned", "resource.initialized", 10],
			["m-grant-2", "returned", "member.granted", 11],
			// From before lifecycle events were written: no bound applies.
			["p-grant", "plain", "member.granted", 7],
		] as const) {
			await sqlRun(
				database,
				`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key) VALUES ('${event}', 'tenant', '${key}', 'user', 'owner', '${action}', ${at}, '${event}')`,
			);
		}
		await applyResourceSharingMigrations(executor, resource);
		const stamped = (
			await sqlAll(
				database,
				"SELECT event_id FROM project_rolebook_audit WHERE incarnation_id IS NOT NULL ORDER BY event_id",
			)
		).map((row) => (row as { readonly event_id: string }).event_id);
		expect(stamped).toEqual([
			"m-grant-2",
			"m-init-2",
			"p-grant",
			"r-grant-2",
			"r-grant-3",
			"r-init-2",
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
		});
		for (const [key, events] of [
			["recreated", ["r-grant-3", "r-init-2", "r-grant-2"]],
			["returned", ["m-grant-2", "m-init-2"]],
			["plain", ["p-grant"]],
		] as const) {
			expect(
				(
					await adapter.listAuditEvents({ tenantId: "tenant", resourceId: key, limit: 10 })
				)?.events.map((event) => event.id),
			).toEqual([...events]);
		}
	});

	test.each([
		["owner", "project_rolebook_owner", "INTEGER"],
		["owner", "project_rolebook_owner", "TEXT NOT NULL DEFAULT 'x'"],
		["audit", "project_rolebook_audit", "INTEGER"],
	])(
		"rejects an %s table whose incarnation column is %s before any DDL",
		async (_label, table, declaration) => {
			await rejectsDriftedTable(
				table,
				(sql: string) => sql.replace("incarnation_id TEXT", `incarnation_id ${declaration}`),
				`rolebook sharing table ${table} has incompatible required column incarnation_id`,
			);
		},
	);
});
