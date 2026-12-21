import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/**
 * Schema inspection (internal, increment 1B.2a) on real SQLite 3.54.0: compatible source and
 * ledger fixtures in both tenancy modes, one property varied at a time (relation kind, STRICT
 * ledgers, columns, declared types, nullability from `table_xinfo`, generated and defaulted
 * columns, declared collations behind BINARY indexes, exact keys, triggers including TEMP ones),
 * `main` only (never a temporary or attached copy), `safeIntegers`, renamed relations, schema
 * drift between inspections, configuration errors, transaction ownership (`query_only`, read-only,
 * an open transaction) and cleanup (fresh finalized statements, nothing left behind, a failed probe
 * or rollback), TEMP trigger targets read from their stored headers, writability proven by the
 * rolled-back probe index alone (broken triggers, foreign key mismatches, read-only WAL and DELETE
 * files), native main-qualified PRAGMAs no table name can shadow, and the exact internal module
 * surfaces. Every fixture is an in-memory database or a file in a fresh temporary directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { QueryExecutor } from "../src/directory.js";
import { RolebookConfigurationError } from "../src/errors.js";
import {
	createMembershipBindingVerifier,
	withSqliteBindingWrite,
} from "../src/membership-binding.js";
import { createMembershipEvidenceReader } from "../src/membership-evidence.js";
import {
	createMembershipSchemaInspector,
	type InspectionSqliteDatabase,
	type SchemaInspection,
} from "../src/membership-inspection.js";
import { resolveTables } from "../src/tables.js";

const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };

const USER = `CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, name TEXT, banned INTEGER, incarnation TEXT)`;
/** The membership key in reversed column order, with an unrelated column. */
const MEMBER = `CREATE TABLE workspace_member (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT, note TEXT, UNIQUE (user_id, workspace_id))`;
const DEPLOYMENT = `CREATE TABLE rb_deployment (deployment_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, catalog TEXT NOT NULL) STRICT`;
const FAMILY = `CREATE TABLE rb_family (deployment_id TEXT NOT NULL, family TEXT NOT NULL, storage TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (deployment_id, family)) STRICT`;
const BINDING = `CREATE TABLE rb_binding (deployment_id TEXT NOT NULL, tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, mode TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL, membership_incarnation TEXT, user_incarnation TEXT, PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id)) STRICT`;

type Tables = { user: string; member: string; deployment: string; family: string; binding: string };
const BASE: Tables = {
	user: USER,
	member: MEMBER,
	deployment: DEPLOYMENT,
	family: FAMILY,
	binding: BINDING,
};

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
/** The planner's catalog option: one SQLite family, planned once at construction. */
const CATALOG = {
	resourceTypes: ["project"],
	descriptors: {
		project: {
			resourceType: "project",
			table: "project",
			tenantColumn: "tenant_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "rb_project",
		},
	},
};
const MEMBERSHIP = {
	mode: "membership-table",
	membership: {
		table: "workspace_member",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure",
		eligibility: { column: "status", equals: "active" },
	},
	user: { incarnation: "incarnation", eligibility: { column: "banned", equals: false } },
};
const SINGLE = { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } };

function options(tenancy: unknown = MEMBERSHIP, ledger: Record<string, string> = {}) {
	return { tenancy, deploymentId: "dep", ledger: { ...LEDGER, ...ledger }, catalog: CATALOG };
}

function inspector(tenancy: unknown = MEMBERSHIP, ledger: Record<string, string> = {}) {
	return createMembershipSchemaInspector(options(tenancy, ledger), sqlite);
}

const temporary: string[] = [];
afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});
function fileDatabase(): string {
	const directory = mkdtempSync(join(tmpdir(), "rb-inspect-"));
	temporary.push(directory);
	return join(directory, "db.sqlite");
}

/** A database with the compatible fixture, each table replaceable. */
function world(
	replace: Partial<Tables> = {},
	extra: readonly string[] = [],
	open: { path?: string; safeIntegers?: boolean } = {},
) {
	const db = new Database(open.path ?? ":memory:", { safeIntegers: open.safeIntegers ?? false });
	db.exec("PRAGMA busy_timeout = 0");
	const tables = { ...BASE, ...replace };
	for (const sql of [
		tables.user,
		tables.member,
		tables.deployment,
		tables.family,
		tables.binding,
		...extra,
	])
		if (sql !== "") db.exec(sql);
	return db;
}

/** Everything that would show a surviving change: schema text, schema version and row counts. */
function snapshot(db: Database) {
	const read = (sql: string) =>
		JSON.stringify(db.prepare(sql).all(), (_key, value) =>
			typeof value === "bigint" ? `${value}n` : value,
		);
	return {
		schema: read("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY type, name"),
		temp: read("SELECT type, name, tbl_name, sql FROM temp.sqlite_schema ORDER BY type, name"),
		version: read("PRAGMA main.schema_version"),
		changes: read("SELECT total_changes() AS n"),
	};
}

async function reason(db: Database, inspection = inspector()) {
	const before = snapshot(db);
	const result = await inspection.inspect(db);
	// Whatever the outcome: rolled back, nothing left behind, nothing changed.
	expect(db.inTransaction).toBe(false);
	expect(snapshot(db)).toEqual(before);
	return result.compatible ? "compatible" : `${result.relation}:${result.reason}`;
}

/** A connection that records each fresh statement and can fail one chosen statement. */
function recorded(
	db: Database,
	fail: (sql: string) => Error | undefined = () => undefined,
): {
	readonly connection: InspectionSqliteDatabase;
	readonly statements: string[];
	readonly open: () => number;
} {
	const statements: string[] = [];
	let open = 0;
	return {
		statements,
		open: () => open,
		connection: {
			prepare(sql: string) {
				statements.push(sql);
				const statement = db.prepare(sql);
				open++;
				return {
					all(...parameters: never[]) {
						const error = fail(sql);
						if (error !== undefined) throw error;
						return statement.all(...parameters);
					},
					finalize() {
						open--;
						statement.finalize();
					},
				};
			},
			get inTransaction() {
				return db.inTransaction;
			},
			close: (throwOnError?: boolean) => db.close(throwOnError),
		},
	};
}

describe("compatible fixtures", () => {
	test("both modes, a reversed membership key, unrelated columns and non-STRICT sources", async () => {
		expect(await reason(world())).toBe("compatible");
		expect(await reason(world({ member: "" }), inspector(SINGLE))).toBe("compatible");
		// Without the optional columns.
		expect(await reason(world(), inspector({ mode: "single", tenantId: "acme" }))).toBe(
			"compatible",
		);
	});

	test("the result is frozen data, never a capability; the inspector holds nothing else", async () => {
		const inspection = inspector();
		expect(Object.keys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(Object.isFrozen(inspection)).toBe(true);
		const result = await inspection.inspect(world());
		expect(result).toEqual({ compatible: true });
		expect(Object.keys(result)).toEqual(["compatible"]);
		expect(Object.isFrozen(result)).toBe(true);
		const refused = await inspection.inspect(world({ binding: "" }));
		expect(refused).toEqual({
			compatible: false,
			relation: "bindings",
			reason: "relation_missing",
		});
		expect(Object.isFrozen(refused)).toBe(true);
	});

	test("one owned transaction, always rolled back, fresh statements all finalized", async () => {
		const db = world();
		const { connection, statements, open } = recorded(db);
		expect(await inspector().inspect(connection)).toEqual({ compatible: true });
		expect(open()).toBe(0);
		expect(statements.slice(0, 2)).toEqual(["BEGIN IMMEDIATE", "PRAGMA query_only"]);
		expect(statements.at(-1)).toBe("ROLLBACK");
		expect(statements).not.toContain("COMMIT");
		// No preliminary write: the rolled-back probe indexes alone prove `main` writable.
		expect(statements.some((sql) => /^\s*(DELETE|INSERT|UPDATE|CREATE TABLE)/i.test(sql))).toBe(
			false,
		);
		expect(statements.findIndex((sql) => sql.startsWith("CREATE INDEX"))).toBeGreaterThan(1);
		// Every probe is main-qualified, has no COLLATE, and is scoped by a released savepoint.
		const probes = statements.filter((sql) => sql.startsWith("CREATE INDEX"));
		expect(probes).toHaveLength(5);
		for (const probe of probes) {
			expect(probe).toMatch(/^CREATE INDEX main\."rb_inspection_[0-9a-f]{32}" ON "[a-z_]+" \(/);
			expect(probe).not.toContain("COLLATE");
			expect(probe.endsWith(") WHERE 0")).toBe(true);
		}
		expect(statements.filter((sql) => sql === "SAVEPOINT rb_schema_inspection")).toHaveLength(5);
		expect(statements.filter((sql) => sql === "ROLLBACK TO rb_schema_inspection")).toHaveLength(5);
		expect(statements.filter((sql) => sql === "RELEASE rb_schema_inspection")).toHaveLength(5);
		// The collation probe checks each probe name for a collision first.
		expect(
			statements.filter((sql) => sql.startsWith("SELECT type FROM main.sqlite_schema WHERE name")),
		).toHaveLength(5);
		// Catalog metadata only from native main-qualified PRAGMAs with literal arguments, never a
		// table-valued `pragma_*` function (which a table of that name shadows).
		expect(statements.filter((sql) => sql.includes("pragma_"))).toEqual([]);
		for (const sql of statements.filter((sql) => sql.startsWith("PRAGMA ")))
			expect(sql).toMatch(
				/^PRAGMA (query_only|main\.(table_list|table_xinfo|index_list|index_xinfo)\('[^']*'\))$/,
			);
		// Each relation's kind first, in lock order.
		expect(statements.filter((sql) => sql.startsWith("PRAGMA main.table_list"))).toEqual(
			["rb_deployment", "rb_family", "workspace_member", "user", "rb_binding"].map(
				(name) => `PRAGMA main.table_list('${name}')`,
			),
		);
	});

	test("the compatible fixture works with the binding verifier and the evidence reader", async () => {
		const db = world();
		expect(await reason(db)).toBe("compatible");
		const executor: QueryExecutor = {
			async query(sql, values = []) {
				return { rows: db.query(sql).all(...(values as never[])) } as never;
			},
		};
		const verifier = createMembershipBindingVerifier(options(), sqlite);
		expect(
			await verifier.verify({ executor, tenantId: "w1", subjects: [], purpose: "read" }),
		).toEqual({ verified: false, reason: "deployment_missing" });
		const reader = createMembershipEvidenceReader(MEMBERSHIP, sqlite);
		expect(
			await reader.readEvidence({ executor, tenantId: "w1", userId: "alice", purpose: "read" }),
		).toBeUndefined();
	});

	test("a nullable staged source is compatible; the reader still refuses its incomplete rows", async () => {
		const db = world();
		db.exec(`INSERT INTO "user" VALUES ('alice', NULL, 0, NULL), ('bob', NULL, NULL, 'b1')`);
		db.exec(
			`INSERT INTO workspace_member VALUES ('w1', 'alice', 't1', 'active', NULL), ('w1', 'bob', NULL, NULL, NULL)`,
		);
		expect(await reason(db)).toBe("compatible");
		const executor: QueryExecutor = {
			async query(sql, values = []) {
				return { rows: db.query(sql).all(...(values as never[])) } as never;
			},
		};
		const reader = createMembershipEvidenceReader(MEMBERSHIP, sqlite);
		for (const userId of ["alice", "bob"])
			expect(
				await reader.readEvidence({ executor, tenantId: "w1", userId, purpose: "read" }),
			).toBeUndefined();
		db.exec(`UPDATE "user" SET incarnation = 'a1'`);
		expect(
			await reader.readEvidence({ executor, tenantId: "w1", userId: "alice", purpose: "read" }),
		).toEqual({
			mode: "membership-table",
			tenantId: "w1",
			userId: "alice",
			membershipIncarnation: "t1",
			userIncarnation: "a1",
		});
	});

	test("safeIntegers connections inspect the same", async () => {
		expect(await reason(world({}, [], { safeIntegers: true }))).toBe("compatible");
		expect(
			await reason(
				world(
					{ user: `CREATE TABLE "user" (id TEXT PRIMARY KEY, banned INTEGER, incarnation TEXT)` },
					[],
					{ safeIntegers: true },
				),
			),
		).toBe("user:column_nullability");
		expect(
			await reason(
				world(
					{ member: MEMBER.replace("UNIQUE (user_id, workspace_id)", "UNIQUE (user_id)") },
					[],
					{
						safeIntegers: true,
					},
				),
			),
		).toBe("membership:key_missing");
	});

	test("WITHOUT ROWID ledgers and extra independent indexes are compatible", async () => {
		expect(
			await reason(
				world({ deployment: DEPLOYMENT.replace(") STRICT", ") STRICT, WITHOUT ROWID") }, [
					"CREATE INDEX extra_status ON rb_deployment (status)",
					"CREATE UNIQUE INDEX extra_wide ON rb_binding (deployment_id, tenant_id, subject_type, subject_id, mode)",
					`CREATE UNIQUE INDEX extra_nocase ON "user" (id COLLATE NOCASE)`,
				]),
			),
		).toBe("compatible");
	});
});

describe("relations", () => {
	test("each relation must exist in main", async () => {
		expect(await reason(world({ deployment: "" }))).toBe("deployment:relation_missing");
		expect(await reason(world({ family: "" }))).toBe("families:relation_missing");
		expect(await reason(world({ member: "" }))).toBe("membership:relation_missing");
		expect(await reason(world({ user: "" }))).toBe("user:relation_missing");
		expect(await reason(world({ binding: "" }))).toBe("bindings:relation_missing");
	});

	test("a temporary or attached copy never stands in for main", async () => {
		expect(await reason(world({ user: "" }, [USER.replace("TABLE", "TEMP TABLE")]))).toBe(
			"user:relation_missing",
		);
		const attached = world({ binding: "" });
		attached.exec("ATTACH ':memory:' AS other");
		attached.exec(BINDING.replace("rb_binding", "other.rb_binding"));
		expect(await reason(attached)).toBe("bindings:relation_missing");
		// An incompatible temporary shadow of a compatible main table is never read.
		expect(
			await reason(
				world({}, [`CREATE TEMP TABLE rb_binding (x INTEGER)`, `CREATE TEMP TABLE "user" (x)`]),
			),
		).toBe("compatible");
	});

	test("only ordinary tables; ledgers STRICT", async () => {
		expect(
			await reason(
				world({ user: "" }, [
					`CREATE TABLE app_user (id TEXT NOT NULL PRIMARY KEY, banned INTEGER, incarnation TEXT)`,
					`CREATE VIEW "user" AS SELECT * FROM app_user`,
				]),
			),
		).toBe("user:relation_kind");
		expect(await reason(world({ family: FAMILY.replace(" STRICT", "") }))).toBe(
			"families:relation_kind",
		);
		expect(
			await reason(world({ deployment: "CREATE VIRTUAL TABLE rb_deployment USING fts5(x)" })),
		).toBe("deployment:relation_kind");
	});

	test("renamed relations: inspected by their configured names only", async () => {
		const db = world();
		db.exec("ALTER TABLE rb_binding RENAME TO tenancy_bindings");
		db.exec("ALTER TABLE rb_family RENAME TO tenancy_families");
		expect(await reason(db)).toBe("families:relation_missing");
		expect(
			await reason(
				db,
				inspector(MEMBERSHIP, { families: "tenancy_families", bindings: "tenancy_bindings" }),
			),
		).toBe("compatible");
	});

	test("triggers on ledgers, in main or TEMP, are refused; source triggers are not", async () => {
		expect(
			await reason(
				world({}, [`CREATE TRIGGER rb_touch AFTER INSERT ON rb_family BEGIN SELECT 1; END`]),
			),
		).toBe("families:trigger_present");
		expect(
			await reason(
				world({}, [
					`CREATE TEMP TRIGGER rb_touch AFTER DELETE ON main.rb_binding BEGIN SELECT 1; END`,
				]),
			),
		).toBe("bindings:trigger_present");
		expect(
			await reason(
				world({}, [`CREATE TRIGGER user_touch AFTER INSERT ON "user" BEGIN SELECT 1; END`]),
			),
		).toBe("compatible");
	});
});

describe("columns", () => {
	test("missing, unexpected, generated and defaulted columns", async () => {
		expect(
			await reason(
				world({ user: `CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, banned INTEGER)` }),
			),
		).toBe("user:column_missing");
		expect(await reason(world({ binding: BINDING.replace("user_incarnation TEXT,", "") }))).toBe(
			"bindings:column_missing",
		);
		expect(
			await reason(
				world({
					deployment: DEPLOYMENT.replace(
						"catalog TEXT NOT NULL",
						"catalog TEXT NOT NULL, extra TEXT",
					),
				}),
			),
		).toBe("deployment:column_unexpected");
		expect(
			await reason(
				world({
					user: `CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, banned INTEGER, incarnation TEXT GENERATED ALWAYS AS (id || 'x') VIRTUAL)`,
				}),
			),
		).toBe("user:column_generated");
		expect(
			await reason(
				world({
					binding: BINDING.replace("state TEXT NOT NULL", "state TEXT NOT NULL DEFAULT 'active'"),
				}),
			),
		).toBe("bindings:column_default");
	});

	test("declared types: TEXT for strings, INTEGER for booleans and the generation", async () => {
		expect(
			await reason(
				world({
					user: `CREATE TABLE "user" (id VARCHAR(36) NOT NULL PRIMARY KEY, banned INTEGER, incarnation TEXT)`,
				}),
			),
		).toBe("user:column_type");
		expect(
			await reason(
				world({
					user: `CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, banned BOOLEAN, incarnation TEXT)`,
				}),
			),
		).toBe("user:column_type");
		expect(await reason(world({ member: MEMBER.replace("status TEXT", "status INTEGER") }))).toBe(
			"membership:column_type",
		);
		expect(await reason(world({ member: MEMBER.replace("tenure TEXT", "tenure BLOB") }))).toBe(
			"membership:column_type",
		);
		expect(
			await reason(world({ binding: BINDING.replace("generation INTEGER", "generation INT") })),
		).toBe("bindings:column_type");
		// Lower case is the same declared type.
		expect(await reason(world({ member: MEMBER.replace("tenure TEXT", "tenure text") }))).toBe(
			"compatible",
		);
	});

	test("nullability from table_xinfo, even for a TEXT PRIMARY KEY", async () => {
		expect(
			await reason(
				world({
					user: `CREATE TABLE "user" (id TEXT PRIMARY KEY, banned INTEGER, incarnation TEXT)`,
				}),
			),
		).toBe("user:column_nullability");
		expect(
			await reason(
				world({ member: MEMBER.replace("workspace_id TEXT NOT NULL", "workspace_id TEXT") }),
			),
		).toBe("membership:column_nullability");
		expect(
			await reason(world({ binding: BINDING.replace("state TEXT NOT NULL", "state TEXT") })),
		).toBe("bindings:column_nullability");
		// Both incarnations must accept NULL.
		expect(
			await reason(
				world({
					binding: BINDING.replace(
						"membership_incarnation TEXT",
						"membership_incarnation TEXT NOT NULL",
					),
				}),
			),
		).toBe("bindings:column_nullability");
	});

	test("declared collations: BINARY even behind a BINARY index", async () => {
		expect(
			await reason(
				world(
					{
						member: `CREATE TABLE workspace_member (workspace_id TEXT NOT NULL COLLATE NOCASE, user_id TEXT NOT NULL, tenure TEXT, status TEXT)`,
					},
					[
						"CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id COLLATE BINARY, user_id COLLATE BINARY)",
					],
				),
			),
		).toBe("membership:column_collation");
		expect(
			await reason(
				world({ user: USER.replace("incarnation TEXT", "incarnation TEXT COLLATE RTRIM") }),
			),
		).toBe("user:column_collation");
		expect(
			await reason(
				world({
					family: FAMILY.replace("storage TEXT NOT NULL", "storage TEXT NOT NULL COLLATE NOCASE"),
				}),
			),
		).toBe("families:column_collation");
		// An explicit BINARY is BINARY.
		expect(
			await reason(
				world({ user: USER.replace("incarnation TEXT", "incarnation TEXT COLLATE BINARY") }),
			),
		).toBe("compatible");
	});
});

describe("keys", () => {
	const member = (key: string) =>
		`CREATE TABLE workspace_member (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT${key})`;

	test("only an exact, full, BINARY unique key proves uniqueness", async () => {
		const cases: [string, readonly string[], string][] = [
			["", [], "membership:key_missing"],
			[", UNIQUE (workspace_id, user_id, tenure)", [], "membership:key_missing"],
			[", UNIQUE (workspace_id)", [], "membership:key_missing"],
			[
				"",
				[
					"CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, user_id) WHERE status IS NOT NULL",
				],
				"membership:key_missing",
			],
			[
				"",
				["CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, lower(user_id))"],
				"membership:key_missing",
			],
			[
				"",
				[
					"CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, user_id COLLATE NOCASE)",
				],
				"membership:key_missing",
			],
			[
				"",
				["CREATE INDEX member_key ON workspace_member (workspace_id, user_id)"],
				"membership:key_missing",
			],
			[
				"",
				["CREATE UNIQUE INDEX member_key ON workspace_member (user_id, workspace_id)"],
				"compatible",
			],
			[", PRIMARY KEY (workspace_id, user_id)", [], "compatible"],
		];
		for (const [key, extra, expected] of cases)
			expect([key, extra, await reason(world({ member: member(key) }, extra))]).toEqual([
				key,
				extra,
				expected,
			]);
		// The user ID alone.
		expect(
			await reason(
				world({
					user: `CREATE TABLE "user" (id TEXT NOT NULL, banned INTEGER, incarnation TEXT, UNIQUE (id, incarnation))`,
				}),
			),
		).toBe("user:key_missing");
		expect(
			await reason(
				world({
					binding: BINDING.replace(
						", PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id)",
						", PRIMARY KEY (deployment_id, tenant_id, subject_id)",
					),
				}),
			),
		).toBe("bindings:key_missing");
		expect(
			await reason(
				world({
					deployment: DEPLOYMENT.replace(
						"deployment_id TEXT NOT NULL PRIMARY KEY",
						"deployment_id TEXT NOT NULL",
					),
				}),
			),
		).toBe("deployment:key_missing");
	});

	test("repeat inspection after schema drift sees the current schema", async () => {
		const db = world({ member: member("") }, [
			"CREATE UNIQUE INDEX member_key ON workspace_member (workspace_id, user_id)",
		]);
		const inspection = inspector();
		expect(await reason(db, inspection)).toBe("compatible");
		db.exec("DROP INDEX member_key");
		expect(await reason(db, inspection)).toBe("membership:key_missing");
		db.exec("CREATE UNIQUE INDEX member_key ON workspace_member (user_id, workspace_id)");
		expect(await reason(db, inspection)).toBe("compatible");
		db.exec("ALTER TABLE workspace_member DROP COLUMN status");
		expect(await reason(db, inspection)).toBe("membership:column_missing");
	});
});

describe("configuration", () => {
	test("five distinct relations, as SQLite compares names", () => {
		expect(() =>
			createMembershipSchemaInspector(
				options(MEMBERSHIP, { bindings: "Workspace_Member" }),
				sqlite,
			),
		).toThrow(RolebookConfigurationError);
		expect(() =>
			createMembershipSchemaInspector(options(MEMBERSHIP, { deployment: "USER" }), sqlite),
		).toThrow(RolebookConfigurationError);
		// The verifier's own capture and its errors.
		expect(() =>
			createMembershipSchemaInspector(options(MEMBERSHIP, { schema: "s" }), sqlite),
		).toThrow("binding.ledger.schema is PostgreSQL only");
		expect(() => createMembershipSchemaInspector({ ...options(), extra: true }, sqlite)).toThrow(
			RolebookConfigurationError,
		);
	});

	test("the family catalog is the planner's option, planned once at construction", async () => {
		const { catalog: _, ...rest } = options();
		const legacy = [{ family: "project", tablePrefix: "rb_project", resourceTable: "project" }];
		expect(() => createMembershipSchemaInspector({ ...rest, families: legacy }, sqlite)).toThrow(
			"binding.families is not a known option",
		);
		expect(() =>
			createMembershipSchemaInspector({ ...options(), families: legacy }, sqlite),
		).toThrow("binding.families is not a known option");
		expect(() => createMembershipSchemaInspector(rest, sqlite)).toThrow(
			"catalog must be a plain object",
		);
		const project = CATALOG.descriptors.project;
		const resource = (table: string) => ({
			...options(),
			catalog: { ...CATALOG, descriptors: { project: { ...project, table } } },
		});
		// Caught by the planner, before the inspection's own distinct-relation check.
		expect(() => createMembershipSchemaInspector(resource("RB_BINDING"), sqlite)).toThrow(
			/resource table of project "main"\."RB_BINDING" collides with the ledger_bindings table/,
		);
		expect(() =>
			createMembershipSchemaInspector(
				options(MEMBERSHIP, { bindings: "Workspace_Member" }),
				sqlite,
			),
		).toThrow(
			/ledger_bindings table "main"\."Workspace_Member" collides with the source_membership table/,
		);
		// A callback is never called, and the inspection still reads only the five relations.
		let calls = 0;
		const withCallback = {
			...options(),
			catalog: {
				...CATALOG,
				descriptors: {
					project: {
						...project,
						resourceFromRow: () => {
							calls++;
						},
					},
				},
			},
		};
		const result = await createMembershipSchemaInspector(withCallback, sqlite).inspect(world());
		expect(result).toEqual({ compatible: true });
		expect(calls).toBe(0);
	});
});

describe("transaction ownership and cleanup", () => {
	test("an open transaction or query_only is refused before anything runs", async () => {
		const db = world();
		db.exec("BEGIN");
		await expect(inspector().inspect(db)).rejects.toEqual(
			new ConsistencyUnavailableError("unsupported_isolation"),
		);
		expect(db.inTransaction).toBe(true);
		db.exec("ROLLBACK");
		db.exec("PRAGMA query_only = 1");
		// SQLite itself refuses BEGIN IMMEDIATE here; the owner's own check stands behind it.
		await expect(inspector().inspect(db)).rejects.toThrow(/readonly|unsupported_isolation/);
		expect(db.inTransaction).toBe(false);
		db.exec("PRAGMA query_only = 0");
		expect(await reason(db)).toBe("compatible");
	});

	test("a read-only connection fails the first rolled-back probe index and keeps nothing open", async () => {
		const path = fileDatabase();
		world({}, [], { path }).close();
		const db = new Database(path, { readonly: true });
		await expect(inspector().inspect(db)).rejects.toThrow(/readonly/i);
		expect(db.inTransaction).toBe(false);
		db.close();
	});

	test("not a trusted connection", async () => {
		await expect(inspector().inspect({} as never)).rejects.toThrow(
			"a SQLite schema inspection requires the trusted database connection",
		);
		const db = world();
		await expect(inspector().inspect(new Proxy(db, {}))).rejects.toBeInstanceOf(TypeError);
	});

	test("a failed probe is rolled back: nothing survives, the connection stays usable", async () => {
		const db = world();
		const failure = new Error("injected");
		const { connection, open } = recorded(db, (sql) =>
			sql.startsWith("PRAGMA main.index_xinfo('rb_inspection_") ? failure : undefined,
		);
		const before = snapshot(db);
		await expect(inspector().inspect(connection)).rejects.toBe(failure);
		expect(open()).toBe(0);
		expect(db.inTransaction).toBe(false);
		expect(snapshot(db)).toEqual(before);
		expect(await reason(db)).toBe("compatible");
	});

	test("a failed savepoint cleanup keeps the original error; the outer rollback cleans up", async () => {
		const db = world();
		const failure = new Error("injected");
		const { connection } = recorded(db, (sql) =>
			sql.startsWith("CREATE INDEX") || sql.startsWith("ROLLBACK TO")
				? sql.startsWith("CREATE INDEX")
					? failure
					: new Error("cleanup")
				: undefined,
		);
		const before = snapshot(db);
		await expect(inspector().inspect(connection)).rejects.toBe(failure);
		expect(db.inTransaction).toBe(false);
		expect(snapshot(db)).toEqual(before);
	});

	test("an unconfirmed rollback discards the connection for good, keeping the original error", async () => {
		const path = fileDatabase();
		const db = world({}, [], { path });
		const failure = new Error("injected");
		const { connection } = recorded(db, (sql) =>
			sql.startsWith("CREATE INDEX")
				? failure
				: sql === "ROLLBACK"
					? new Error("rollback")
					: undefined,
		);
		await expect(inspector().inspect(connection)).rejects.toBe(failure);
		// Closed (which rolled the transaction back), and never accepted again.
		expect(() => db.prepare("SELECT 1")).toThrow();
		await expect(inspector().inspect(connection)).rejects.toEqual(
			new ConsistencyUnavailableError("dependency_unavailable"),
		);
		const reopened = new Database(path);
		expect(
			reopened
				.prepare("SELECT count(*) AS n FROM main.sqlite_schema WHERE name LIKE 'rb_inspection_%'")
				.get(),
		).toEqual({ n: 0 });
		reopened.close();
	});

	test("a successful inspection whose final rollback fails is discarded and throws", async () => {
		const db = world();
		const { connection } = recorded(db, (sql) =>
			sql === "ROLLBACK" ? new Error("rollback") : undefined,
		);
		await expect(inspector().inspect(connection)).rejects.toThrow("rollback");
		expect(() => db.prepare("SELECT 1")).toThrow();
	});

	test("a transaction ended behind the inspection is uncertain: discarded", async () => {
		const db = world();
		let ended = false;
		const { connection } = recorded(db, (sql) => {
			if (!ended && sql.startsWith("PRAGMA main.table_xinfo(")) {
				ended = true;
				db.exec("ROLLBACK");
			}
			return undefined;
		});
		await expect(inspector().inspect(connection)).rejects.toEqual(
			new ConsistencyUnavailableError("dependency_unavailable"),
		);
		expect(() => db.prepare("SELECT 1")).toThrow();
	});

	test("a busy database refuses at BEGIN IMMEDIATE and opens nothing", async () => {
		const path = fileDatabase();
		const holder = world({}, [], { path });
		holder.exec("PRAGMA journal_mode = WAL");
		holder.exec("BEGIN IMMEDIATE");
		const db = new Database(path);
		db.exec("PRAGMA busy_timeout = 0");
		await expect(inspector().inspect(db)).rejects.toThrow(/locked|busy/i);
		expect(db.inTransaction).toBe(false);
		holder.exec("ROLLBACK");
		expect(await reason(db)).toBe("compatible");
		holder.close();
		db.close();
	});
});

describe("TEMP triggers: only a proven explicit non-main target is exempt", () => {
	/** The compatible fixture with `temp` and an attached `aux` copy of the bindings ledger. */
	function shadowed(...triggers: string[]) {
		const db = world({}, [BINDING.replace("rb_binding", "temp.rb_binding")]);
		db.exec("ATTACH ':memory:' AS aux");
		db.exec(BINDING.replace("rb_binding", "aux.rb_binding"));
		for (const trigger of triggers) db.exec(trigger);
		return db;
	}
	const on = (target: string, header = "AFTER INSERT", name = "rb_touch") =>
		`CREATE TEMP TRIGGER ${name} ${header} ON ${target} BEGIN SELECT 1; END`;

	test("an explicit temp or attached target of the same name is not a main ledger trigger", async () => {
		for (const target of [
			"temp.rb_binding",
			"aux.rb_binding",
			'"TEMP"."RB_BINDING"',
			"[aux].`rb_binding`",
			"'aux' . 'rb_binding'",
			"aux/* a comment */.rb_binding",
		])
			expect([target, await reason(shadowed(on(target)))]).toEqual([target, "compatible"]);
		// Timings, UPDATE OF lists with quoted keywords, keyword-like trigger names, comments.
		for (const trigger of [
			on("temp.rb_binding", 'BEFORE UPDATE OF "on", `of`, [state]', '"on"'),
			on("aux.rb_binding", "DELETE", "after"),
			`CREATE TEMP TRIGGER -- a comment\n rb_touch AFTER UPDATE OF state ON aux.rb_binding FOR EACH ROW WHEN 1 BEGIN SELECT 1; END`,
		])
			expect([trigger, await reason(shadowed(trigger))]).toEqual([trigger, "compatible"]);
		// A TEMP view of the ledger's name, its INSTEAD OF trigger explicitly on temp, and a view
		// trigger on an unrelated view.
		expect(
			await reason(
				world({}, [
					"CREATE TEMP VIEW rb_binding AS SELECT 1 AS x",
					"CREATE TEMP TRIGGER rb_view INSTEAD OF INSERT ON temp.rb_binding BEGIN SELECT 1; END",
					"CREATE TEMP VIEW app_view AS SELECT 1 AS x",
					"CREATE TEMP TRIGGER app_view_insert INSTEAD OF INSERT ON app_view BEGIN SELECT 1; END",
				]),
			),
		).toBe("compatible");
	});

	test("an explicit main target is refused in every quoting form, with comments and odd names", async () => {
		for (const target of [
			"main.rb_binding",
			'"MAIN".rb_binding',
			"[main].rb_binding",
			"`main`.rb_binding",
			"'main'.rb_binding",
			"main.'RB_BINDING'",
			"main /* x */ . -- y\n rb_binding",
		])
			expect([target, await reason(shadowed(on(target)))]).toEqual([
				target,
				"bindings:trigger_present",
			]);
		expect(await reason(shadowed(on("main.rb_binding", 'UPDATE OF "on", "of"', '"on"')))).toBe(
			"bindings:trigger_present",
		);
		expect(await reason(world({}, [on("main.rb_family", "AFTER DELETE", "before")]))).toBe(
			"families:trigger_present",
		);
	});

	test("every candidate is read: an exempt trigger never hides a main one", async () => {
		expect(
			await reason(
				shadowed(
					on("temp.rb_binding", "AFTER INSERT", "a_first"),
					on("main.rb_binding", "AFTER INSERT", "z_last"),
				),
			),
		).toBe("bindings:trigger_present");
		expect(
			await reason(
				shadowed(
					on("main.rb_binding", "AFTER INSERT", "a_first"),
					on("aux.rb_binding", "AFTER INSERT", "z_last"),
				),
			),
		).toBe("bindings:trigger_present");
	});

	test("an unqualified target is refused, wherever it binds now", async () => {
		// Bound to main now (no temporary table of that name).
		expect(await reason(world({}, [on("rb_binding")]))).toBe("bindings:trigger_present");
		// Bound to temp now; a later schema change may reattach it to main.
		expect(await reason(shadowed(on("rb_binding")))).toBe("bindings:trigger_present");
		expect(await reason(shadowed(on('"rb_binding"', "BEFORE DELETE")))).toBe(
			"bindings:trigger_present",
		);
	});

	test("an unproven schema or an over-long header is refused", async () => {
		// The attached database it names is gone: no proof it is not main.
		const detached = shadowed(on("aux.rb_binding"));
		detached.exec("DETACH aux");
		expect(await reason(detached)).toBe("bindings:trigger_present");
		// A header beyond the scanner's bound, even with an exempt target.
		const long = `/*${"x".repeat(5_000)}*/`;
		expect(await reason(shadowed(on(`${long} temp.rb_binding`)))).toBe("bindings:trigger_present");
		expect(await reason(shadowed(on("temp.rb_binding", `${long} AFTER INSERT`)))).toBe(
			"bindings:trigger_present",
		);
		// A short comment is fine.
		expect(await reason(shadowed(on("/* ok */ temp.rb_binding")))).toBe("compatible");
	});

	test("a byte-order mark is whitespace only where a token starts, as SQLite reads it", async () => {
		const bom = "\uFEFF";
		/** `shadowed`, plus attached copies named `<BOM>main` and `aux<BOM>`. */
		const marked = (trigger: string) => {
			const db = shadowed();
			for (const schema of [`${bom}main`, `aux${bom}`]) {
				db.exec(`ATTACH ':memory:' AS "${schema}"`);
				db.exec(BINDING.replace("rb_binding", `"${schema}".rb_binding`));
			}
			db.exec(trigger);
			return db;
		};
		// SQLite skips the mark and binds these to main, though `<BOM>main` is attached.
		for (const target of [`${bom}main.rb_binding`, `${bom}${bom} MAIN . ${bom}rb_binding`])
			expect([target, await reason(marked(on(target)))]).toEqual([
				target,
				"bindings:trigger_present",
			]);
		// Explicitly non-main once the mark is skipped: after a space, a dot, a quote or a comment.
		for (const target of [
			`${bom}aux.rb_binding`,
			`${bom}temp.rb_binding`,
			`aux.${bom}rb_binding`,
			`"aux"${bom}.rb_binding`,
			`/* x */${bom}aux.rb_binding`,
		])
			expect([target, await reason(marked(on(target)))]).toEqual([target, "compatible"]);
		// Kept inside quotes and after an identifier character: these name the attached copies.
		for (const target of [
			`"${bom}main".rb_binding`,
			`[${bom}main].rb_binding`,
			`aux${bom}.rb_binding`,
		])
			expect([target, await reason(marked(on(target)))]).toEqual([target, "compatible"]);
		// Marks count toward the header bound like any other whitespace.
		expect(await reason(marked(on(`${bom.repeat(5_000)}temp.rb_binding`)))).toBe(
			"bindings:trigger_present",
		);
	});
});

describe("writability comes from the rolled-back probe index alone", () => {
	test("a broken ledger trigger is reported as a trigger, not as a statement failure", async () => {
		expect(
			await reason(
				world({}, [
					"CREATE TABLE audit (x)",
					"CREATE TRIGGER rb_broken AFTER DELETE ON rb_binding BEGIN INSERT INTO audit VALUES (1); END",
					"DROP TABLE audit",
				]),
			),
		).toBe("bindings:trigger_present");
		const temporary = world({}, ["CREATE TABLE audit (x)"]);
		temporary.exec(
			"CREATE TEMP TRIGGER rb_broken AFTER DELETE ON main.rb_binding BEGIN INSERT INTO audit VALUES (1); END",
		);
		temporary.exec("DROP TABLE audit");
		expect(await reason(temporary)).toBe("bindings:trigger_present");
	});

	test("an unrelated child foreign key mismatch does not derail the structural result", async () => {
		const child = world({}, ["CREATE TABLE app_child (s TEXT REFERENCES rb_binding (state))"]);
		child.exec("PRAGMA foreign_keys = ON");
		expect(await reason(child)).toBe("compatible");
		const keyless = world(
			{
				binding: BINDING.replace(
					", PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id)",
					"",
				),
			},
			["CREATE TABLE app_child (d TEXT REFERENCES rb_binding (deployment_id))"],
		);
		keyless.exec("PRAGMA foreign_keys = ON");
		expect(await reason(keyless)).toBe("bindings:key_missing");
	});

	for (const mode of ["WAL", "DELETE"] as const)
		test(`${mode} journal: writable and read-only inspections leave an observer's view unchanged`, async () => {
			const path = fileDatabase();
			const setup = world(
				{},
				[
					"CREATE TABLE app_child (s TEXT REFERENCES rb_binding (state))",
					"CREATE TABLE audit (x)",
					"CREATE TRIGGER app_broken AFTER DELETE ON app_child BEGIN INSERT INTO audit VALUES (1); END",
					"DROP TABLE audit",
				],
				{ path },
			);
			setup.exec(`PRAGMA journal_mode = ${mode}`);
			setup.close();
			const observer = new Database(path);
			const writable = new Database(path);
			writable.exec("PRAGMA foreign_keys = ON");
			const readOnly = new Database(path, { readonly: true });
			const view = () => ({
				data: observer.prepare("PRAGMA data_version").get(),
				schema: observer.prepare("PRAGMA schema_version").get(),
				objects: observer
					.prepare("SELECT type, name, sql FROM main.sqlite_schema ORDER BY name")
					.all(),
				rows: observer.prepare("SELECT count(*) AS n FROM rb_binding").get(),
			});
			const before = view();
			expect(await reason(writable)).toBe("compatible");
			await expect(inspector().inspect(readOnly)).rejects.toThrow(/readonly/i);
			expect(readOnly.inTransaction).toBe(false);
			// An earlier structural refusal on a read-only connection is still only a refusal.
			expect(await reason(readOnly, inspector(MEMBERSHIP, { deployment: "rb_absent" }))).toBe(
				"deployment:relation_missing",
			);
			expect(view()).toEqual(before);
			expect(await reason(writable)).toBe("compatible");
			for (const db of [observer, writable, readOnly]) db.close();
		});
});

describe("native main-qualified PRAGMAs: no table name can shadow the catalog", () => {
	const PRAGMAS = [
		"pragma_table_list",
		"pragma_table_xinfo",
		"pragma_index_list",
		"pragma_index_xinfo",
	];

	test("unrelated tables named like the table-valued PRAGMA functions, in main, temp or aux", async () => {
		for (const name of PRAGMAS)
			for (const schema of ["main", "temp", "aux"]) {
				const db = world();
				if (schema === "aux") db.exec("ATTACH ':memory:' AS aux");
				db.exec(`CREATE TABLE ${schema}.${name} (schema, name, type, "notnull", "unique", key)`);
				expect([name, schema, await reason(db)]).toEqual([name, schema, "compatible"]);
			}
	});

	test("mapped relations named like the table-valued PRAGMA functions", async () => {
		const db = world({ member: "", binding: "" }, [
			MEMBER.replace("workspace_member", "pragma_table_xinfo"),
			BINDING.replace("rb_binding", "pragma_index_list"),
		]);
		const tenancy = {
			...MEMBERSHIP,
			membership: { ...MEMBERSHIP.membership, table: "pragma_table_xinfo" },
		};
		expect(await reason(db, inspector(tenancy, { bindings: "pragma_index_list" }))).toBe(
			"compatible",
		);
	});

	test("existing index names are passed as quoted literals, whatever they hold", async () => {
		for (const name of [`idx"' ; --`, "Select", "on", "123", "-1", "a b\nc", "ünï", `'`, `"`])
			expect([
				name,
				await reason(
					world(
						{ user: `CREATE TABLE "user" (id TEXT NOT NULL, banned INTEGER, incarnation TEXT)` },
						[`CREATE UNIQUE INDEX "${name.replaceAll('"', '""')}" ON "user" (id)`],
					),
				),
			]).toEqual([name, "compatible"]);
		// The same names on an index that proves nothing still prove nothing.
		expect(
			await reason(
				world(
					{ user: `CREATE TABLE "user" (id TEXT NOT NULL, banned INTEGER, incarnation TEXT)` },
					[`CREATE UNIQUE INDEX "idx""' ; --" ON "user" (id, incarnation)`],
				),
			),
		).toBe("user:key_missing");
	});

	test("temp and attached tables and indexes of the same names are never read", async () => {
		const db = world({
			user: `CREATE TABLE "user" (id TEXT NOT NULL, banned INTEGER, incarnation TEXT)`,
		});
		db.exec(
			`CREATE TEMP TABLE "user" (id TEXT NOT NULL PRIMARY KEY, banned INTEGER, incarnation TEXT)`,
		);
		db.exec("ATTACH ':memory:' AS aux");
		db.exec(
			`CREATE TABLE aux."user" (id TEXT NOT NULL PRIMARY KEY, banned INTEGER, incarnation TEXT)`,
		);
		db.exec(`CREATE UNIQUE INDEX aux.user_key ON "user" (id)`);
		expect(await reason(db)).toBe("user:key_missing");
	});
});

describe("internal module surfaces", () => {
	test("each module exports exactly its fixed entry points", async () => {
		const surface = async (name: string) =>
			Object.keys((await import(`../src/${name}.js`)) as Record<string, unknown>).sort();
		expect(await surface("membership-inspection")).toEqual(["createMembershipSchemaInspector"]);
		expect(await surface("membership-binding")).toEqual([
			"BindingWriteLeaseError",
			"MAX_BINDING_FAMILIES",
			"MAX_BINDING_SUBJECTS",
			"createMembershipBindingVerifier",
			"withPostgresBindingWrite",
			"withSqliteBindingWrite",
		]);
		expect(await surface("membership-activation")).toEqual([
			"createMembershipActivator",
			"verifyActivation",
		]);
		expect(await surface("membership-runtime")).toEqual([
			"BindingWriteLeaseError",
			"MAX_BINDING_SUBJECTS",
			"createMembershipActivator",
			"createMembershipBindingVerifier",
			"createMembershipCatalogInspector",
			"createMembershipDeploymentAnchorInspector",
			"createMembershipEnroller",
			"createMembershipLedgerMigrator",
			"createMembershipReconciliationOwner",
			"createMembershipRegistrationInspector",
			"createMembershipSchemaInspector",
			"createMembershipStructureInspector",
			"createSharingBindingRuntime",
			"withPostgresBindingWrite",
			"withSqliteBindingWrite",
		]);
		expect(await surface("membership-registration-inspection")).toEqual([
			"createMembershipRegistrationInspector",
		]);
		expect(await surface("membership-registration-inspection-checks")).toEqual([
			"planRegistrationInspection",
		]);
		expect(await surface("membership-inspection-checks")).toEqual([
			"ledgerTriggered",
			"planSchemaInspection",
		]);
		expect(await surface("membership-inspection-sqlite-metadata")).toEqual([
			"errorCode",
			"fold",
			"integer",
			"keyParts",
			"mainPragma",
			"pragmaArgument",
			"temporaryTriggerTargetsMain",
			"triggerTarget",
		]);
		expect(await surface("membership-inspection-postgres-identity")).toEqual([
			"PG_CURRENT_DATABASE",
			"PG_HELD_RELATION_LOCKS",
			"PG_INITDB_CATALOG",
			"PG_LOCK_TIMEOUT",
			"PG_NON_CATALOG_ACCESS_SHARE_LOCKS",
			"PG_NOT_CATALOG_RELATION_LOCK",
			"PG_OWN_ACCESS_SHARE_LOCKS",
			"distinctLockedOids",
			"isOid",
			"lockedOids",
			"oidArray",
			"parseIntegerArray",
			"parseVector",
			"pgErrorCode",
			"pgLockRefusal",
			"pgLockStatement",
			"requireExactLocks",
			"requireOid",
		]);
		expect(await surface("membership-structure-control")).toEqual([
			"controlSpecs",
			"pgColumn",
			"pgText",
			"sqliteText",
		]);
		expect(await surface("membership-structure-specs")).toEqual(["structureSpecs"]);
		expect(await surface("membership-structure-sqlite-ddl")).toEqual([
			"DDL_LIMITS",
			"declaredColumns",
			"foldAscii",
			"sqliteTemplateColumns",
			"tableDdlDifference",
			"tokenizeSqlite",
			"triggerDdlMatches",
			"withinByteBudget",
		]);
		expect(await surface("membership-structure-postgres")).toEqual([
			"lockPostgresStructure",
			"normalizePgExpression",
			"verifyPostgresStructure",
		]);
		expect(await surface("membership-structure-sqlite")).toEqual(["verifySqliteStructure"]);
		expect(await surface("membership-structure-inspection-checks")).toEqual([
			"planStructureInspection",
		]);
		expect(await surface("membership-structure-inspection")).toEqual([
			"createMembershipStructureInspector",
		]);
		expect(await surface("membership-catalog-inspection")).toEqual([
			"createMembershipCatalogInspector",
		]);
		expect(await surface("membership-catalog-inspection-checks")).toEqual([
			"planCatalogInspection",
		]);
		expect(await surface("membership-inspection-postgres-reads")).toEqual([
			"PgReadGuard",
			"pgFinalResolution",
		]);
		expect(await surface("membership-catalog-seeds")).toEqual([
			"checkPostgresSeeds",
			"checkSqliteCaches",
			"sqliteCacheSpecs",
		]);
		expect(await surface("membership-catalog-state")).toEqual(["observeState", "planState"]);
		expect(await surface("membership-catalog-inventory")).toEqual([
			"INVENTORY_BUDGET",
			"classifyInventory",
			"inventoryPostgres",
			"inventoryScope",
			"inventorySqlite",
			"rolebookOwned",
			"unplannedIncomingPostgres",
			"unplannedIncomingSqlite",
		]);
		expect(await surface("membership-binding-config")).toEqual([
			"MAX_BINDING_FAMILIES",
			"captureBinding",
			"elements",
			"ledgerRelations",
		]);
		expect(await surface("membership-catalog")).toEqual([
			"DEFAULT_CONTROL_PREFIX",
			"DEFAULT_SHARING_REVISION_COLUMN",
			"MAX_BINDING_FAMILIES",
			"MAX_POSTGRES_CONTROL_PREFIX",
			"MAX_SHARING_TABLE_PREFIX",
			"MAX_SQLITE_CONTROL_PREFIX",
			"planMembershipPhysicalCatalog",
		]);
		expect(await surface("membership-ledger-migration")).toEqual([
			"MembershipLedgerMigrationError",
			"createMembershipLedgerMigrator",
		]);
		expect(await surface("membership-ledger-migration-plan")).toEqual([
			"MembershipLedgerMigrationError",
			"planLedgerMigration",
		]);
		// No generic owner module, and the façades re-export the runtime's own values.
		await expect(import(`../src/${"membership-transaction"}.js`)).rejects.toThrow();
		const binding = await import("../src/membership-binding.js");
		const config = await import("../src/membership-binding-config.js");
		const planner = await import("../src/membership-catalog.js");
		const runtime = await import("../src/membership-runtime.js");
		const inspection = await import("../src/membership-inspection.js");
		const migration = await import("../src/membership-ledger-migration.js");
		const migrationPlan = await import("../src/membership-ledger-migration-plan.js");
		const registration = await import("../src/membership-registration-inspection.js");
		const structure = await import("../src/membership-structure-inspection.js");
		const catalogInspection = await import("../src/membership-catalog-inspection.js");
		expect(registration.createMembershipRegistrationInspector).toBe(
			runtime.createMembershipRegistrationInspector,
		);
		expect(structure.createMembershipStructureInspector).toBe(
			runtime.createMembershipStructureInspector,
		);
		expect(catalogInspection.createMembershipCatalogInspector).toBe(
			runtime.createMembershipCatalogInspector,
		);
		expect(migration.createMembershipLedgerMigrator).toBe(runtime.createMembershipLedgerMigrator);
		expect(migration.MembershipLedgerMigrationError).toBe(
			migrationPlan.MembershipLedgerMigrationError,
		);
		expect(binding.BindingWriteLeaseError).toBe(runtime.BindingWriteLeaseError);
		// One family limit, defined by the planner and re-exported unchanged.
		expect(planner.MAX_BINDING_FAMILIES).toBe(64);
		expect(config.MAX_BINDING_FAMILIES).toBe(planner.MAX_BINDING_FAMILIES);
		expect(binding.MAX_BINDING_FAMILIES).toBe(planner.MAX_BINDING_FAMILIES);
		expect(binding.withSqliteBindingWrite).toBe(runtime.withSqliteBindingWrite);
		expect(inspection.createMembershipSchemaInspector).toBe(
			runtime.createMembershipSchemaInspector,
		);
		const result: SchemaInspection = await inspector().inspect(world());
		expect(result.compatible).toBe(true);
	});

	test("no export hands a callback a statement function", async () => {
		const modules: Record<string, unknown>[] = [];
		for (const name of MODULES) modules.push(await import(`../src/${name}.js`));
		const handed: unknown[] = [];
		const callback = async (...values: unknown[]) => {
			handed.push(...values);
		};
		for (const [name, exported] of modules.flatMap((module) => Object.entries(module))) {
			if (typeof exported !== "function" || name.endsWith("Error")) continue;
			const db = world();
			const verifier = createMembershipBindingVerifier(options(), sqlite);
			for (const shape of [
				[db, callback],
				[db, verifier, callback],
				[db, callback, "commit"],
				[db, "what", callback, "rollback"],
				[db, (sql: string) => db.prepare(sql).all(), callback, "commit"],
			])
				try {
					await (exported as (...values: unknown[]) => unknown)(...shape);
				} catch {
					// Refused.
				}
			if (db.inTransaction) db.exec("ROLLBACK");
		}
		// Only write leases (opaque, property-less objects) ever reached a callback.
		for (const value of handed) {
			expect(typeof value).not.toBe("function");
			expect(Reflect.ownKeys(value as object)).toEqual([]);
		}
	});
});

const MODULES = [
	"membership-deployment-anchor",
	"membership-deployment-anchor-plan",
	"membership-deployment-anchor-postgres",
	"membership-deployment-anchor-sqlite",
	"membership-enrollment",
	"membership-enrollment-plan",
	"membership-enrollment-postgres",
	"membership-enrollment-rows",
	"membership-enrollment-source",
	"membership-enrollment-sqlite",
	"membership-inspection",
	"membership-inspection-checks",
	"membership-registration-inspection",
	"membership-registration-inspection-checks",
	"membership-ledger-migration",
	"membership-ledger-migration-plan",
	"membership-runtime",
	"membership-binding",
	"membership-binding-config",
	"membership-catalog",
	"membership-evidence",
	"membership-inspection-sqlite-metadata",
	"membership-inspection-postgres-identity",
	"membership-structure-control",
	"membership-structure-specs",
	"membership-structure-sqlite-ddl",
	"membership-structure-postgres",
	"membership-structure-sqlite",
	"membership-structure-inspection-checks",
	"membership-structure-inspection",
	"membership-inspection-postgres-reads",
	"membership-catalog-seeds",
	"membership-catalog-state",
	"membership-catalog-inventory",
	"membership-catalog-inspection-checks",
	"membership-catalog-inspection",
];

test("no export of the shared modules turns a live write lease into a query method", async () => {
	const modules: Record<string, unknown>[] = [];
	for (const name of MODULES) modules.push(await import(`../src/${name}.js`));
	const db = world();
	const verifier = createMembershipBindingVerifier(options(), sqlite);
	const result = await withSqliteBindingWrite(db, verifier, async (lease) => {
		for (const [name, exported] of modules.flatMap((module) => Object.entries(module))) {
			if (typeof exported !== "function" || name.endsWith("Error")) continue;
			for (const dialect of ["sqlite", "postgres"]) {
				let answer: unknown;
				try {
					answer = await (exported as (...values: unknown[]) => unknown)(lease, dialect);
				} catch {
					answer = undefined;
				}
				const query =
					typeof answer === "object" && answer !== null
						? (answer as { query?: unknown }).query
						: undefined;
				expect([name, typeof query]).not.toEqual([name, "function"]);
			}
		}
		// The lease still verifies, and only through `verify`.
		return verifier.verify({ lease, tenantId: "w1", subjects: [], purpose: "write" });
	});
	expect(result).toEqual({ verified: false, reason: "deployment_missing" });
	expect(db.inTransaction).toBe(false);
});
