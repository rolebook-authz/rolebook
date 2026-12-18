import { Database } from "bun:sqlite";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Structure inspection (internal, increment 1B.2d.2) on real SQLite 3.54.0: every planned Sharing
 * catalog relation after real `@rolebook/sharing-sqlite` migrations of 1, 2 and 64 families (594
 * relations) in both tenancy modes and both integer modes, in memory and in a WAL file; then
 * controlled drift, each change made by the test harness on a migrated catalog (a table rebuilt
 * from its own stored DDL with one edit, its indexes and triggers restored): every refusal reason
 * SQLite can produce, each attributed to its relation and family; every planned relation removed
 * in turn; TEMP shadows and TEMP triggers; resource keys (alternate, canonical, reversed, a
 * reserved name held elsewhere, a BINARY index hiding a NOCASE declaration); the one rolled-back
 * collation savepoint; statement inventory and finalization; exact frozen results that carry no
 * catalog text; ownership refusals and cleanup. Round 2: BINARY declared in any ASCII case
 * (`binary`, `BiNaRy`) on resource keys, owned indexes and the probe, in both integer modes;
 * injected empty or altered `table_xinfo` answers; the 65,536 stored-byte DDL budget at the
 * statement boundary in UTF-8, UTF-16LE and UTF-16BE databases (exactly at the budget, one byte
 * over, multibyte text, unrelated large resource triggers, TEMP triggers, and no oversized text
 * crossing the boundary); and `compose.verifySqlite` inside the caller's own `BEGIN IMMEDIATE`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { captureBinding } from "../src/membership-binding-config.js";
import type { InspectionSqliteDatabase } from "../src/membership-inspection.js";
import { planStructureInspection } from "../src/membership-structure-inspection-checks.js";
import {
	createMembershipStructureInspector,
	type StructureInspection,
} from "../src/membership-structure-inspection.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection, temporaryDatabasePath } from "./sqlite-second-connection.js";

setDefaultTimeout(60_000);

const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };
const SINGLE = { mode: "single", tenantId: "w1" };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

const callbacks: string[] = [];
function descriptor(type: string) {
	return {
		resourceType: type,
		table: `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${type}`,
		resourceFromRow() {
			callbacks.push(`resourceFromRow:${type}`);
			throw new Error("never called");
		},
		resourceVersion() {
			callbacks.push(`resourceVersion:${type}`);
			throw new Error("never called");
		},
	};
}

const types = (count: number) =>
	Array.from({ length: count }, (_, index) => `f${String(index).padStart(2, "0")}`);

function options(count = 2, tenancy: unknown = SINGLE, reverse = false) {
	const names = types(count);
	return {
		tenancy,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: {
			resourceTypes: reverse ? [...names].reverse() : names,
			descriptors: Object.fromEntries(names.map((name) => [name, descriptor(name)])),
		},
	};
}

function inspector(count = 2, tenancy: unknown = SINGLE, reverse = false) {
	return createMembershipStructureInspector(options(count, tenancy, reverse), sqlite);
}

const temporary: string[] = [];
afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

interface Open {
	readonly path?: string;
	readonly safeIntegers?: boolean;
	/** `PRAGMA encoding`, set before the first table. */
	readonly encoding?: "UTF-8" | "UTF-16le" | "UTF-16be";
	/** A resource's own DDL, instead of `RESOURCE`. */
	readonly resource?: (type: string) => string;
}

const RESOURCE = (type: string) =>
	`CREATE TABLE "${type}s" (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))`;

/** Real adapter migrations of `count` families (no source or ledger table anywhere). */
async function migrated(count = 2, settings: Open = {}): Promise<Database> {
	// A file, so Rolebook's executor can open its own connection to it.
	const db = new Database(settings.path ?? temporaryDatabasePath(), {
		safeIntegers: settings.safeIntegers ?? false,
	});
	db.exec("PRAGMA busy_timeout = 0");
	if (settings.encoding !== undefined) db.exec(`PRAGMA encoding = '${settings.encoding}'`);
	if (settings.path !== undefined) db.exec("PRAGMA journal_mode = WAL");
	for (const type of types(count)) db.exec((settings.resource ?? RESOURCE)(type));
	await onRolebookConnection(db, async (executor) => {
		for (const type of types(count))
			await applyResourceSharingMigrations(executor, descriptor(type) as never);
	});
	return db;
}

/**
 * Rebuild `table` from its own stored DDL with `change` applied (exactly one occurrence), then
 * restore its stored indexes and triggers. Foreign keys are not enforced on the test connection.
 */
function rebuild(db: Database, table: string, from: string, to: string): void {
	const rows = db
		.query("SELECT type, sql FROM main.sqlite_schema WHERE tbl_name = ?1 AND sql IS NOT NULL")
		.all(table) as { type: string; sql: string }[];
	const ddl = rows.find((row) => row.type === "table")?.sql as string;
	expect(ddl.split(from).length).toBe(2);
	db.exec(`DROP TABLE "${table}"`);
	db.exec(ddl.replace(from, to));
	for (const row of rows) if (row.type !== "table") db.exec(row.sql);
}

/** Everything that would show a surviving change. */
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
		queryOnly: read("PRAGMA query_only"),
		foreignKeys: read("PRAGMA foreign_keys"),
		journal: read("PRAGMA main.journal_mode"),
	};
}

const RELATIONS = [
	"resource",
	"sharing_owner",
	"sharing_member",
	"sharing_invitation",
	"sharing_audit",
	"sharing_idempotency",
	"sharing_lifecycle",
	"sharing_revisionFloor",
	"sharing_importReceipt",
	"sharing_descriptor_binding",
	"descriptor_hierarchy_binding",
	"control_barrier",
	"control_admission",
	"control_hierarchyTenant",
	"control_link",
	"control_authoritySemantics",
	"control_inventory",
	"control_principalGeneration",
	"control_descriptorProfile",
	"control_policyIssuer",
	"control_admissionBootstrap",
	"control_controlReceipt",
	"control_verifierProgress",
	"control_groupGraph",
	"control_groupNode",
	"control_groupEdge",
	"control_groupRepair",
];
const REFUSALS = [
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"column_mismatch",
	"collation_mismatch",
	"default_mismatch",
	"primary_key_mismatch",
	"resource_key_mismatch",
	"index_mismatch",
	"foreign_key_mismatch",
	"check_mismatch",
	"trigger_mismatch",
];

/** A frozen plain object of exactly its own literal fields, and nothing else. */
function assertExactResult(result: StructureInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	if (result.structureMatches) {
		expect(result).toStrictEqual({ structureMatches: true });
		return;
	}
	expect(Reflect.ownKeys(result).sort()).toEqual([
		"familyIndex",
		"reason",
		"relation",
		"structureMatches",
	]);
	expect(RELATIONS).toContain(result.relation);
	expect(REFUSALS).toContain(result.reason);
	expect(result.familyIndex === null || Number.isInteger(result.familyIndex)).toBe(true);
}

const label = (result: StructureInspection) => {
	assertExactResult(result);
	return result.structureMatches
		? "match"
		: `${result.relation}:${result.familyIndex ?? "-"}:${result.reason}`;
};

/** The result, after checking the inspection was rolled back and changed nothing. */
async function outcome(db: Database, inspection = inspector()): Promise<string> {
	const before = snapshot(db);
	const result = await inspection.inspect(db as unknown as InspectionSqliteDatabase);
	expect(db.inTransaction).toBe(false);
	expect(snapshot(db)).toEqual(before);
	return label(result);
}

function recorded(db: Database): {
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
					all: (...parameters: never[]) => statement.all(...parameters),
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
		} as InspectionSqliteDatabase,
	};
}

describe("real migrations", () => {
	test.each([1, 2])("%i families: both modes, both orders, both integer modes", async (count) => {
		for (const safeIntegers of [false, true]) {
			const db = await migrated(count, { safeIntegers });
			for (const tenancy of [SINGLE, MEMBERSHIP])
				for (const reverse of [false, true])
					expect(await outcome(db, inspector(count, tenancy, reverse))).toBe("match");
		}
		expect(callbacks).toEqual([]);
	});

	test("a WAL file database, with populated rows that are never read", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rb-structure-"));
		temporary.push(directory);
		const db = await migrated(2, { path: join(directory, "db.sqlite") });
		db.exec(`INSERT INTO "f00s" (tenant_id, id, version) VALUES ('w1', 'r1', 1)`);
		db.exec(
			`INSERT INTO "rb_f00_rolebook_owner" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES ('w1', 'r1', 'user', 'u1', 1, 'user', 'u1', NULL)`,
		);
		expect(await outcome(db)).toBe("match");
		db.close();
	});

	test("64 families (594 relations): one savepoint, 594 probes, all rolled back", async () => {
		const db = await migrated(64);
		expect(
			(
				db.query("SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'table'").get() as {
					n: number;
				}
			).n,
		).toBe(594);
		expect(
			(
				db.query("SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger'").get() as {
					n: number;
				}
			).n,
		).toBe(143);
		const { connection, statements, open } = recorded(db);
		const before = snapshot(db);
		const started = performance.now();
		expect(label(await inspector(64, SINGLE, true).inspect(connection))).toBe("match");
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(20_000);
		expect(open()).toBe(0);
		expect(snapshot(db)).toEqual(before);
		expect(statements.filter((sql) => sql.startsWith("SAVEPOINT"))).toEqual([
			"SAVEPOINT rb_structure_collation_probe",
		]);
		expect(statements.filter((sql) => sql.startsWith("ROLLBACK TO"))).toEqual([
			"ROLLBACK TO rb_structure_collation_probe",
		]);
		expect(statements.filter((sql) => sql.startsWith("RELEASE"))).toEqual([
			"RELEASE rb_structure_collation_probe",
		]);
		const probes = statements.filter((sql) => sql.startsWith("CREATE INDEX"));
		expect(probes).toHaveLength(594);
		const prefix =
			/^CREATE INDEX main\."(rb_struct_probe_[0-9a-f]{28}_)\d+" ON "[^"]+" \(.+\) WHERE 0$/;
		const prefixes = new Set(probes.map((probe) => prefix.exec(probe)?.[1]));
		expect(prefixes.size).toBe(1);
		expect([...prefixes][0]).toHaveLength(45);
		for (const probe of probes) expect(probe).not.toContain("COLLATE");
		// The probes come after every metadata read, the savepoint around them only.
		const savepoint = statements.indexOf("SAVEPOINT rb_structure_collation_probe");
		expect(
			statements.slice(savepoint + 1).every((sql) => !sql.startsWith("PRAGMA main.table_list")),
		).toBe(true);
		// The defect in the last family is found, after a valid first one.
		db.exec(`DROP TABLE "rb_f63_rolebook_import_receipt"`);
		expect(await outcome(db, inspector(64))).toBe("sharing_importReceipt:63:relation_missing");
	});
});

describe("statements", () => {
	test("one owned transaction, native PRAGMAs, no row read, no write outside the savepoint", async () => {
		const db = await migrated(1);
		const { connection, statements, open } = recorded(db);
		expect(label(await inspector(1).inspect(connection))).toBe("match");
		expect(open()).toBe(0);
		expect(statements.slice(0, 2)).toEqual(["BEGIN IMMEDIATE", "PRAGMA query_only"]);
		expect(statements.at(-1)).toBe("ROLLBACK");
		expect(statements).not.toContain("COMMIT");
		expect(statements.filter((sql) => sql.includes("pragma_"))).toEqual([]);
		for (const sql of statements.filter(
			(sql) =>
				sql.startsWith("PRAGMA ") && sql !== "PRAGMA query_only" && sql !== "PRAGMA database_list",
		))
			expect(sql).toMatch(
				/^PRAGMA main\.(table_list|table_xinfo|index_list|index_xinfo|foreign_key_list)\('[^']*'\)$/,
			);
		// The database encoding, once, first; every other read is of the schema tables, with a bound
		// name, and any stored SQL it reads only within the byte budget. Nothing reads a planned table.
		const encoding = "SELECT hex(CAST('A' AS BLOB)) AS rb_encoding";
		expect(statements[2]).toBe(encoding);
		expect(statements.filter((sql) => sql === encoding)).toHaveLength(1);
		for (const sql of statements.filter((sql) => sql.startsWith("SELECT") && sql !== encoding)) {
			expect(sql).toMatch(/^SELECT .* FROM (main|temp)\.sqlite_schema WHERE /);
			if (/\bsql\b/.test(sql.split(" FROM ")[0] as string))
				expect(sql).toContain(
					"CASE WHEN typeof(sql) = 'text' AND octet_length(sql) <= 65536 THEN sql END AS sql",
				);
		}
		expect(
			statements.some((sql) => /^\s*(DELETE|INSERT|UPDATE|CREATE TABLE|DROP)/i.test(sql)),
		).toBe(false);
		expect(statements.filter((sql) => sql.startsWith("CREATE INDEX"))).toHaveLength(27);
	});

	test("ownership: an open transaction, query_only and a closed handle throw", async () => {
		const db = await migrated(1);
		db.exec("BEGIN");
		await expect(inspector(1).inspect(db as never)).rejects.toThrow();
		db.exec("ROLLBACK");
		db.exec("PRAGMA query_only = 1");
		await expect(inspector(1).inspect(db as never)).rejects.toThrow();
		db.exec("PRAGMA query_only = 0");
		expect(await outcome(db, inspector(1))).toBe("match");
		await expect(inspector(1).inspect({} as never)).rejects.toThrow(TypeError);
	});

	test("a second writer is busy until the inspection rolls back", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rb-structure-"));
		temporary.push(directory);
		const path = join(directory, "db.sqlite");
		const db = await migrated(1, { path });
		const other = new Database(path);
		other.exec("PRAGMA busy_timeout = 0");
		let busy = false;
		const { connection } = recorded(db);
		const spy = {
			...connection,
			prepare(sql: string) {
				if (sql.startsWith("SAVEPOINT")) {
					try {
						other.exec(`CREATE TABLE side (a)`);
					} catch {
						busy = true;
					}
				}
				return connection.prepare(sql);
			},
			get inTransaction() {
				return connection.inTransaction;
			},
		} as InspectionSqliteDatabase;
		expect(label(await inspector(1).inspect(spy))).toBe("match");
		expect(busy).toBe(true);
		other.exec(`CREATE TABLE side (a)`);
		other.close();
		db.close();
	});

	test("malformed PRAGMA answers and savepoint probe failures roll back and keep the handle usable", async () => {
		const db = await migrated(1);
		{
			const { connection, open } = recorded(db);
			const malformed = {
				...connection,
				prepare(sql: string) {
					const inner = connection.prepare(sql);
					if (!sql.startsWith("PRAGMA main.table_list(")) return inner;
					return {
						all: () => [
							{
								schema: "main",
								name: "rolebook_sharing_descriptor_binding",
								type: 123,
								strict: 1,
								wr: 0,
							},
						],
						finalize: () => inner.finalize(),
					};
				},
				get inTransaction() {
					return connection.inTransaction;
				},
			} as InspectionSqliteDatabase;
			let caught: unknown;
			try {
				await inspector(1).inspect(malformed);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(ConsistencyUnavailableError);
			expect((caught as ConsistencyUnavailableError).reason).toBe("dependency_unavailable");
			expect(db.inTransaction).toBe(false);
			expect(open()).toBe(0);
			expect(await outcome(db, inspector(1))).toBe("match");
		}
		{
			const { connection, statements, open } = recorded(db);
			let threw = false;
			const probeFails = {
				...connection,
				prepare(sql: string) {
					const inner = connection.prepare(sql);
					if (!threw && sql.startsWith("CREATE INDEX")) {
						threw = true;
						return {
							all: () => {
								throw new Error("injected probe error");
							},
							finalize: () => inner.finalize(),
						};
					}
					return inner;
				},
				get inTransaction() {
					return connection.inTransaction;
				},
			} as InspectionSqliteDatabase;
			await expect(inspector(1).inspect(probeFails)).rejects.toThrow("injected probe error");
			expect(statements).toContain("ROLLBACK TO rb_structure_collation_probe");
			expect(statements).toContain("RELEASE rb_structure_collation_probe");
			expect(statements.at(-1)).toBe("ROLLBACK");
			expect(db.inTransaction).toBe(false);
			expect(open()).toBe(0);
			expect(await outcome(db, inspector(1))).toBe("match");
		}
		{
			const { connection, statements, open } = recorded(db);
			const releaseFails = {
				...connection,
				prepare(sql: string) {
					const inner = connection.prepare(sql);
					if (sql !== "RELEASE rb_structure_collation_probe") return inner;
					return {
						all: () => {
							throw new Error("injected release error");
						},
						finalize: () => inner.finalize(),
					};
				},
				get inTransaction() {
					return connection.inTransaction;
				},
			} as InspectionSqliteDatabase;
			await expect(inspector(1).inspect(releaseFails)).rejects.toThrow("injected release error");
			expect(statements.at(-1)).toBe("ROLLBACK");
			expect(db.inTransaction).toBe(false);
			expect(open()).toBe(0);
			expect(await outcome(db, inspector(1))).toBe("match");
		}
	});
});

describe("refusals", () => {
	test("every planned relation removed in turn is relation_missing, in total order", async () => {
		const db = await migrated(1);
		const tables = (
			db.query("SELECT name FROM main.sqlite_schema WHERE type = 'table' ORDER BY name").all() as {
				name: string;
			}[]
		).map((row) => row.name);
		expect(tables).toHaveLength(27);
		const seen = new Set<string>();
		for (const table of tables) {
			const copy = await migrated(1);
			copy.exec(`DROP TABLE "${table}"`);
			const result = await outcome(copy, inspector(1));
			expect([table, result.endsWith(":relation_missing")]).toEqual([table, true]);
			seen.add(result);
		}
		expect(seen.size).toBe(27);
	});

	const cases: readonly (readonly [string, (db: Database) => void, string])[] = [
		[
			"a TEMP namesake never masks a missing table",
			(db) => {
				db.exec(`DROP TABLE "rb_f01_rolebook_audit"`);
				db.exec(`CREATE TEMP TABLE "rb_f01_rolebook_audit" (a)`);
			},
			"sharing_audit:1:relation_missing",
		],
		[
			"a view in place of a Sharing table",
			(db) => {
				db.exec(`DROP TABLE "rb_f00_rolebook_member"`);
				db.exec(`CREATE VIEW "rb_f00_rolebook_member" AS SELECT 1 AS a`);
			},
			"sharing_member:0:relation_incompatible",
		],
		[
			"a view in place of a resource",
			(db) => {
				db.exec(`DROP TABLE "f01s"`);
				db.exec(`CREATE VIEW "f01s" AS SELECT 'w1' AS tenant_id`);
			},
			"resource:1:relation_incompatible",
		],
		[
			"an owned table that is not STRICT",
			(db) => rebuild(db, "rolebook_control_tenant_writer_barrier", ") STRICT", ")"),
			"control_barrier:-:relation_incompatible",
		],
		[
			"an owned WITHOUT ROWID table",
			(db) => rebuild(db, "rb_f00_rolebook_owner", ") STRICT", ") STRICT, WITHOUT ROWID"),
			"sharing_owner:0:relation_incompatible",
		],
		[
			"a TEMP table shadowing a control table",
			(db) => db.exec(`CREATE TEMP TABLE "ROLEBOOK_CONTROL_HIERARCHY_LINK" (a)`),
			"control_link:-:resolution_mismatch",
		],
		[
			"a TEMP view shadowing a Sharing table",
			(db) => db.exec(`CREATE TEMP VIEW "rb_f01_rolebook_lifecycle" AS SELECT 1 AS a`),
			"sharing_lifecycle:1:resolution_mismatch",
		],
		[
			"an extra column",
			(db) => db.exec(`ALTER TABLE "rb_f00_rolebook_owner" ADD COLUMN extra TEXT`),
			"sharing_owner:0:column_mismatch",
		],
		[
			"a generated column",
			(db) =>
				db.exec(
					`ALTER TABLE "rb_f01_rolebook_audit" ADD COLUMN g TEXT GENERATED ALWAYS AS ('x') VIRTUAL`,
				),
			"sharing_audit:1:column_mismatch",
		],
		[
			"a retyped column",
			(db) => rebuild(db, "rb_f00_rolebook_member", "role TEXT NOT NULL", "role ANY NOT NULL"),
			"sharing_member:0:column_mismatch",
		],
		[
			"a nullable column made NOT NULL",
			(db) =>
				rebuild(
					db,
					"rb_f00_rolebook_invitation",
					"recipient_email TEXT,",
					"recipient_email TEXT NOT NULL,",
				),
			"sharing_invitation:0:column_mismatch",
		],
		[
			"a resource without its version column",
			(db) => db.exec(`ALTER TABLE "f01s" DROP COLUMN version`),
			"resource:1:column_mismatch",
		],
		[
			"a resource with a nullable revision",
			(db) =>
				rebuild(
					db,
					"f00s",
					'"rolebook_sharing_revision" INTEGER NOT NULL',
					'"rolebook_sharing_revision" INTEGER',
				),
			"resource:0:column_mismatch",
		],
		[
			"a NOCASE owned column",
			(db) =>
				rebuild(
					db,
					"rb_f00_rolebook_member",
					"role TEXT NOT NULL",
					"role TEXT NOT NULL COLLATE NOCASE",
				),
			"sharing_member:0:collation_mismatch",
		],
		[
			"a resource revision default of one",
			(db) => rebuild(db, "f01s", "NOT NULL DEFAULT 0", "NOT NULL DEFAULT 1"),
			"resource:1:default_mismatch",
		],
		[
			"an owned default changed",
			(db) => rebuild(db, "rolebook_control_tenant_writer_barrier", "DEFAULT 0", "DEFAULT 1"),
			"control_barrier:-:default_mismatch",
		],
		[
			"an owned default added",
			(db) =>
				rebuild(
					db,
					"rb_f00_rolebook_member",
					"role TEXT NOT NULL",
					"role TEXT NOT NULL DEFAULT 'viewer'",
				),
			"sharing_member:0:default_mismatch",
		],
		[
			"a reordered primary key",
			(db) =>
				rebuild(
					db,
					"rb_f01_rolebook_invitation",
					"PRIMARY KEY (tenant_id, resource_id, invitation_id)",
					"PRIMARY KEY (tenant_id, invitation_id, resource_id)",
				),
			"sharing_invitation:1:primary_key_mismatch",
		],
		[
			"a resource keyed only in reverse",
			(db) => rebuild(db, "f00s", "PRIMARY KEY (tenant_id, id)", "PRIMARY KEY (id, tenant_id)"),
			"resource:0:resource_key_mismatch",
		],
		[
			"a resource keyed descending",
			(db) =>
				rebuild(db, "f00s", "PRIMARY KEY (tenant_id, id)", "PRIMARY KEY (tenant_id, id DESC)"),
			"resource:0:resource_key_mismatch",
		],
		[
			"the canonical key name held by a table",
			(db) => db.exec(`CREATE TABLE "rb_f01_rolebook_owner_resource_key" (a)`),
			"resource:1:resource_key_mismatch",
		],
		[
			"the canonical key name on another resource",
			(db) =>
				db.exec(
					`CREATE UNIQUE INDEX "rb_f00_rolebook_owner_resource_key" ON "f01s" (tenant_id, id)`,
				),
			"resource:0:resource_key_mismatch",
		],
		[
			"the canonical key name on a non-unique index",
			(db) =>
				db.exec(`CREATE INDEX "rb_f00_rolebook_owner_resource_key" ON "f00s" (tenant_id, id)`),
			"resource:0:resource_key_mismatch",
		],
		[
			"a missing lookup index",
			(db) => db.exec(`DROP INDEX "rb_f00_rolebook_member_subject_idx"`),
			"sharing_member:0:index_mismatch",
		],
		[
			"a lookup index ascending where descending",
			(db) => {
				const sql = (
					db
						.query(
							"SELECT sql FROM main.sqlite_schema WHERE name = 'rb_f01_rolebook_audit_resource_idx'",
						)
						.get() as { sql: string }
				).sql;
				expect(sql).toContain("DESC");
				db.exec(`DROP INDEX "rb_f01_rolebook_audit_resource_idx"`);
				db.exec(sql.replace(" DESC", ""));
			},
			"sharing_audit:1:index_mismatch",
		],
		[
			"an extra unique index",
			(db) =>
				db.exec(
					`CREATE UNIQUE INDEX extra ON "rb_f00_rolebook_lifecycle" (idempotency_fingerprint)`,
				),
			"sharing_lifecycle:0:index_mismatch",
		],
		[
			"an extra partial index",
			(db) =>
				db.exec(
					`CREATE INDEX extra ON "rolebook_control_hierarchy_link" (tenant_id) WHERE tenant_id <> ''`,
				),
			"control_link:-:index_mismatch",
		],
		[
			"an extra expression index",
			(db) => db.exec(`CREATE INDEX extra ON "rb_f00_rolebook_owner" (lower(subject_id))`),
			"sharing_owner:0:index_mismatch",
		],
		[
			"an extra NOCASE index",
			(db) => db.exec(`CREATE INDEX extra ON "rb_f00_rolebook_owner" (subject_id COLLATE NOCASE)`),
			"sharing_owner:0:index_mismatch",
		],
		[
			"a family foreign key that no longer cascades",
			(db) => rebuild(db, "rb_f01_rolebook_invitation", "ON DELETE CASCADE", "ON DELETE SET NULL"),
			"sharing_invitation:1:foreign_key_mismatch",
		],
		[
			"a deferred control foreign key",
			(db) =>
				rebuild(
					db,
					"rolebook_control_admission_bootstrap",
					"ON UPDATE RESTRICT,",
					"ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED,",
				),
			"control_admissionBootstrap:-:foreign_key_mismatch",
		],
		[
			"a family foreign key to another family's resource",
			(db) => rebuild(db, "rb_f00_rolebook_owner", `REFERENCES "f00s"`, `REFERENCES "f01s"`),
			"sharing_owner:0:foreign_key_mismatch",
		],
		[
			"a weakened invitation CHECK",
			(db) =>
				rebuild(
					db,
					"rb_f00_rolebook_invitation",
					"recipient_subject_id IS NOT NULL))",
					"recipient_subject_id IS NOT NULL) OR 1)",
				),
			"sharing_invitation:0:check_mismatch",
		],
		[
			"a CHECK hidden in a comment",
			(db) =>
				rebuild(
					db,
					"rb_f01_rolebook_invitation",
					"  CHECK ((recipient_email",
					"  -- CHECK ((recipient_email\n  CHECK ((1 OR recipient_email",
				),
			"sharing_invitation:1:check_mismatch",
		],
		[
			"a missing control trigger",
			(db) => db.exec(`DROP TRIGGER "rolebook_control_admission_bootstrap_bind"`),
			"control_admissionBootstrap:-:trigger_mismatch",
		],
		[
			"an altered control trigger body",
			(db) => {
				const sql = (
					db
						.query(
							"SELECT sql FROM main.sqlite_schema WHERE name = 'rolebook_control_admission_bootstrap_refuse_delete'",
						)
						.get() as { sql: string }
				).sql;
				db.exec(`DROP TRIGGER "rolebook_control_admission_bootstrap_refuse_delete"`);
				db.exec(
					sql.replace(
						"SELECT RAISE(ABORT, 'rolebook hierarchy barrier, admission and profile rows are permanent');",
						"SELECT 1;",
					),
				);
			},
			"control_admissionBootstrap:-:trigger_mismatch",
		],
		[
			"a trigger on a Sharing table (delivery)",
			(db) =>
				db.exec(`CREATE TRIGGER extra AFTER INSERT ON "rb_f01_rolebook_audit" BEGIN SELECT 1; END`),
			"sharing_audit:1:trigger_mismatch",
		],
		[
			"a missing resource trigger",
			(db) => db.exec(`DROP TRIGGER "rb_f01_rolebook_delete_cleanup"`),
			"resource:1:trigger_mismatch",
		],
		[
			"an unqualified TEMP trigger on a main table",
			(db) =>
				db.exec(
					`CREATE TEMP TRIGGER t AFTER INSERT ON "rb_f00_rolebook_owner" BEGIN SELECT 1; END`,
				),
			"sharing_owner:0:trigger_mismatch",
		],
		[
			"a main-qualified TEMP trigger on a resource",
			(db) => db.exec(`CREATE TEMP TRIGGER t AFTER DELETE ON main."f01s" BEGIN SELECT 1; END`),
			"resource:1:trigger_mismatch",
		],
	];
	test.each(cases)("%s", async (_name, change, expected) => {
		const db = await migrated(2);
		change(db);
		expect(await outcome(db)).toBe(expected);
	});

	test("a BINARY key index never hides a NOCASE resource declaration", async () => {
		// The adapter refuses to migrate such a resource; the declaration is changed afterwards, with
		// an explicitly BINARY key index that PRAGMA metadata alone would accept.
		const db = await migrated(2);
		rebuild(db, "f01s", ", PRIMARY KEY (tenant_id, id)", "");
		rebuild(db, "f01s", "tenant_id TEXT NOT NULL", "tenant_id TEXT NOT NULL COLLATE NOCASE");
		db.exec(`CREATE UNIQUE INDEX app_key ON "f01s" (tenant_id COLLATE BINARY, id)`);
		expect(await outcome(db)).toBe("resource:1:collation_mismatch");
	});

	test("the first refusal in total order wins", async () => {
		const db = await migrated(2);
		db.exec(`DROP TABLE "rb_f01_rolebook_owner"`);
		db.exec(`DROP TABLE "rb_f00_rolebook_import_receipt"`);
		db.exec(`CREATE TEMP TABLE "rolebook_control_group_repair" (a)`);
		expect(await outcome(db)).toBe("control_groupRepair:-:resolution_mismatch");
		db.exec(`DROP TABLE temp."rolebook_control_group_repair"`);
		expect(await outcome(db)).toBe("sharing_importReceipt:0:relation_missing");
	});
});

describe("accepted variations", () => {
	const cases: readonly (readonly [string, (db: Database) => void])[] = [
		[
			"an alternate unique resource key",
			(db) => {
				rebuild(db, "f00s", ", PRIMARY KEY (tenant_id, id)", "");
				db.exec(`CREATE UNIQUE INDEX app_key ON "f00s" (tenant_id, id)`);
			},
		],
		[
			"the canonical resource key",
			(db) => {
				rebuild(db, "f00s", ", PRIMARY KEY (tenant_id, id)", "");
				db.exec(
					`CREATE UNIQUE INDEX "rb_f00_rolebook_owner_resource_key" ON "f00s" (tenant_id, id)`,
				);
			},
		],
		[
			"an unrelated plain index on an owned table",
			(db) => db.exec(`CREATE INDEX extra ON "rb_f00_rolebook_audit" (actor_id)`),
		],
		[
			"unrelated indexes and triggers on a resource",
			(db) => {
				db.exec(`ALTER TABLE "f01s" ADD COLUMN title TEXT COLLATE NOCASE`);
				db.exec(`CREATE UNIQUE INDEX title_key ON "f01s" (title DESC) WHERE title IS NOT NULL`);
				db.exec(`CREATE TRIGGER app_trigger AFTER UPDATE ON "f01s" BEGIN SELECT 1; END`);
			},
		],
		[
			"a TEMP trigger explicitly on a TEMP table",
			(db) => {
				db.exec(`CREATE TEMP TABLE scratch (a)`);
				db.exec(
					`CREATE TEMP TRIGGER "rb_f00_rolebook_owner" AFTER INSERT ON temp.scratch BEGIN SELECT 1; END`,
				);
			},
		],
		[
			"an attached namesake",
			(db) => {
				db.exec(`ATTACH ':memory:' AS aux`);
				db.exec(`CREATE TABLE aux."rb_f00_rolebook_owner" (a)`);
			},
		],
		[
			"a table named like a PRAGMA function",
			(db) => db.exec(`CREATE TABLE pragma_table_list (schema, name, type, ncol, wr, strict)`),
		],
	];
	test.each(cases)("%s", async (_name, change) => {
		const db = await migrated(2);
		change(db);
		expect(await outcome(db)).toBe("match");
	});

	test("results carry no catalog text and are reproducible after a drift is restored", async () => {
		const db = await migrated(1);
		db.exec(`CREATE TEMP TABLE "rb_f00_rolebook_owner" ("sentinel_secret_value" TEXT)`);
		const inspection = inspector(1);
		const refused = await inspection.inspect(db as never);
		expect(JSON.stringify(refused)).not.toContain("sentinel");
		expect(JSON.stringify(refused)).not.toContain("rb_f00");
		expect(refused).toStrictEqual({
			structureMatches: false,
			relation: "sharing_owner",
			familyIndex: 0,
			reason: "resolution_mismatch",
		});
		db.exec(`DROP TABLE temp."rb_f00_rolebook_owner"`);
		expect(await outcome(db, inspection)).toBe("match");
		expect(Object.keys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(Object.isFrozen(inspection)).toBe(true);
	});
});

/** A connection whose answers to the statements `match` selects pass through `transform`. */
function answering(
	db: Database,
	match: (sql: string) => boolean,
	transform: (rows: Record<string, unknown>[]) => unknown[],
) {
	const { connection, statements, open } = recorded(db);
	const answers: unknown[][] = [];
	const calls: {
		readonly sql: string;
		readonly parameters: readonly unknown[];
		readonly rows: readonly unknown[];
	}[] = [];
	const wrapped = {
		...connection,
		prepare(sql: string) {
			const inner = connection.prepare(sql);
			return {
				all: (...parameters: never[]) => {
					const rows = inner.all(...parameters) as Record<string, unknown>[];
					const out = match(sql) ? transform(rows.map((row) => ({ ...row }))) : rows;
					answers.push(out);
					calls.push({ sql, parameters, rows: out });
					return out;
				},
				finalize: () => inner.finalize(),
			};
		},
		get inTransaction() {
			return connection.inTransaction;
		},
	} as InspectionSqliteDatabase;
	return { connection: wrapped, statements, open, answers, calls };
}

/** The inspection's label, or `dependency_unavailable` when it throws that; the handle stays usable. */
async function settled(db: Database, connection: InspectionSqliteDatabase, count = 2) {
	let answer: string;
	try {
		answer = label(await inspector(count).inspect(connection));
	} catch (error) {
		expect(error).toBeInstanceOf(ConsistencyUnavailableError);
		answer = (error as ConsistencyUnavailableError).reason;
	}
	expect(db.inTransaction).toBe(false);
	return answer;
}

describe("BINARY in any ASCII case", () => {
	test.each([false, true])(
		"safeIntegers %p: binary and BiNaRy keys, indexes and probes match",
		async (safeIntegers) => {
			const db = await migrated(2, {
				safeIntegers,
				resource: (type) =>
					type === "f00"
						? `CREATE TABLE "f00s" (tenant_id TEXT NOT NULL COLLATE binary, id TEXT NOT NULL COLLATE BiNaRy, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))`
						: `CREATE TABLE "f01s" (tenant_id TEXT NOT NULL COLLATE binary, id TEXT NOT NULL COLLATE binary, version INTEGER NOT NULL);
CREATE UNIQUE INDEX app_key ON "f01s" (tenant_id COLLATE BINARY, id COLLATE BINARY)`,
			});
			// The migrations accepted both declarations and kept the explicit key: no canonical one.
			expect(
				db
					.query(
						`SELECT count(*) AS n FROM main.sqlite_schema WHERE name = 'rb_f01_rolebook_owner_resource_key'`,
					)
					.get(),
			).toEqual({ n: safeIntegers ? 0n : 0 });
			const coll = (index: string) =>
				(
					db.query(`PRAGMA main.index_xinfo('${index}')`).all() as {
						coll: string;
						key: number | bigint;
					}[]
				)
					.filter((part) => Number(part.key) === 1)
					.map((part) => part.coll);
			expect(coll("sqlite_autoindex_f00s_1")).toEqual(["binary", "BiNaRy"]);
			// An unrelated owned index declared in lower case.
			db.exec(`CREATE INDEX extra ON "rb_f00_rolebook_audit" (actor_id COLLATE binary)`);
			expect(coll("extra")).toEqual(["binary"]);
			expect(await outcome(db)).toBe("match");
			// Every other collation is still refused, in either position.
			db.exec(`DROP INDEX extra`);
			db.exec(`CREATE INDEX extra ON "rb_f00_rolebook_audit" (actor_id COLLATE rtrim)`);
			expect(await outcome(db)).toBe("sharing_audit:0:index_mismatch");
			db.exec(`DROP INDEX extra`);
			// Rebuilt with its explicit BINARY key restored: only the probe sees the declaration.
			rebuild(db, "f01s", ", id TEXT NOT NULL COLLATE binary", ", id TEXT NOT NULL COLLATE RTRIM");
			expect(coll("app_key")).toEqual(["BINARY", "BINARY"]);
			expect(await outcome(db)).toBe("resource:1:collation_mismatch");
			db.close();
		},
	);
});

describe("injected table_xinfo answers", () => {
	const OWNER = "PRAGMA main.table_xinfo('rb_f00_rolebook_owner')";
	const BARRIER = "PRAGMA main.table_xinfo('rolebook_control_tenant_writer_barrier')";
	type Rows = Record<string, unknown>[];
	const edit = (column: string, change: Record<string, unknown>) => (rows: Rows) =>
		rows.map((row) => (row.name === column ? { ...row, ...change } : row));
	const cases: readonly (readonly [string, string, (rows: Rows) => unknown[], string])[] = [
		["empty", OWNER, () => [], "sharing_owner:0:column_mismatch"],
		[
			"a missing column",
			OWNER,
			(rows) => rows.filter((row) => row.name !== "incarnation_id"),
			"sharing_owner:0:column_mismatch",
		],
		[
			"an extra column",
			OWNER,
			(rows) => [...rows, { ...rows[0], cid: 99, name: "extra" }],
			"sharing_owner:0:column_mismatch",
		],
		[
			"a renamed column",
			OWNER,
			edit("subject_id", { name: "subject_key" }),
			"sharing_owner:0:column_mismatch",
		],
		[
			"a retyped column",
			OWNER,
			edit("created_at", { type: "TEXT" }),
			"sharing_owner:0:column_mismatch",
		],
		["a lower-case type is the same type", OWNER, edit("created_at", { type: "integer" }), "match"],
		[
			"NOT NULL dropped",
			OWNER,
			edit("subject_type", { notnull: 0 }),
			"sharing_owner:0:column_mismatch",
		],
		[
			"NOT NULL added",
			OWNER,
			edit("incarnation_id", { notnull: 1 }),
			"sharing_owner:0:column_mismatch",
		],
		[
			"a hidden column",
			OWNER,
			edit("incarnation_id", { hidden: 2 }),
			"sharing_owner:0:column_mismatch",
		],
		[
			"a default added",
			OWNER,
			edit("incarnation_id", { dflt_value: "'x'" }),
			"sharing_owner:0:default_mismatch",
		],
		[
			"a default changed",
			BARRIER,
			edit("revision", { dflt_value: "1" }),
			"control_barrier:-:default_mismatch",
		],
		[
			"a default removed",
			BARRIER,
			edit("revision", { dflt_value: null }),
			"control_barrier:-:default_mismatch",
		],
		[
			"a key column dropped from the key",
			OWNER,
			edit("resource_id", { pk: 0 }),
			"sharing_owner:0:primary_key_mismatch",
		],
		[
			"key positions swapped",
			OWNER,
			(rows) => edit("resource_id", { pk: 1 })(edit("tenant_id", { pk: 2 })(rows)),
			"sharing_owner:0:primary_key_mismatch",
		],
		[
			"a column added to the key",
			OWNER,
			edit("subject_id", { pk: 3 }),
			"sharing_owner:0:primary_key_mismatch",
		],
		["a negative key position", OWNER, edit("subject_id", { pk: -1 }), "dependency_unavailable"],
		[
			"a non-integer key position",
			OWNER,
			edit("subject_id", { pk: "1" }),
			"dependency_unavailable",
		],
		[
			"a duplicate name",
			OWNER,
			(rows) => [...rows, { ...rows[0], cid: 99 }],
			"dependency_unavailable",
		],
	];
	test.each(cases)("%s", async (_name, statement, transform, expected) => {
		const db = await migrated(2);
		const { connection, statements, open } = answering(db, (sql) => sql === statement, transform);
		expect(await settled(db, connection)).toBe(expected);
		expect(open()).toBe(0);
		expect(statements).toContain(statement);
		// A refusal never reaches the probes; a match only after all of them.
		const probes = statements.filter((sql) => sql.startsWith("CREATE INDEX"));
		expect(probes).toHaveLength(expected === "match" ? 36 : 0);
		expect(await outcome(db)).toBe("match");
		db.close();
	});

	test("the probe columns come from the template, never from table_xinfo", async () => {
		const db = await migrated(1);
		const { connection, statements } = answering(
			db,
			(sql) => sql === OWNER,
			(rows) =>
				rows.map((row) => (row.name === "subject_id" ? { ...row, name: "SUBJECT_ID" } : row)),
		);
		expect(await settled(db, connection, 1)).toBe("match");
		const probe = statements.find(
			(sql) => sql.startsWith("CREATE INDEX") && sql.includes(`ON "rb_f00_rolebook_owner"`),
		);
		expect(probe).toContain(`"SUBJECT_ID"`);
		expect(probe).toContain(`"incarnation_id"`);
		expect(probe).not.toContain(`"created_at"`);
		db.close();
	});

	test("an encoding probe answering anything else throws", async () => {
		const db = await migrated(1);
		for (const transform of [() => [], () => [{ rb_encoding: "4142" }], () => [{}, {}]]) {
			const { connection } = answering(db, (sql) => sql.includes("rb_encoding"), transform);
			expect(await settled(db, connection, 1)).toBe("dependency_unavailable");
		}
		db.close();
	});
});

/** Stored bytes of `sql` in a database of `encoding`. */
const stored = (sql: string, encoding: Open["encoding"]) =>
	encoding === "UTF-8" ? Buffer.byteLength(sql, "utf8") : sql.length * 2;

/** `base` with a comment inserted before `before` so that it stores exactly `target` bytes. */
function padded(base: string, before: string, target: number, encoding: Open["encoding"]): string {
	const at = base.lastIndexOf(before);
	const bare = `${base.slice(0, at)}-- \n${base.slice(at)}`;
	const need = target - stored(bare, encoding);
	// Multibyte text in UTF-8 (two bytes per `é`), plain text in UTF-16 (two bytes per unit).
	const fill =
		encoding === "UTF-8"
			? `${"é".repeat(Math.floor(need / 2))}${need % 2 === 1 ? "x" : ""}`
			: "x".repeat(need / 2);
	const sql = `${base.slice(0, at)}-- ${fill}\n${base.slice(at)}`;
	expect(stored(sql, encoding)).toBe(target);
	return sql;
}

const octets = (db: Database, name: string) =>
	Number(
		(
			db
				.query("SELECT octet_length(sql) AS n FROM main.sqlite_schema WHERE name = ?1")
				.get(name) as { n: number | bigint }
		).n,
	);
const storedSql = (db: Database, name: string) =>
	(db.query("SELECT sql FROM main.sqlite_schema WHERE name = ?1").get(name) as { sql: string }).sql;

describe("the stored DDL byte budget", () => {
	const assertWithinByteBudget = (answers: readonly unknown[][], encoding: Open["encoding"]) => {
		for (const row of answers.flat())
			for (const value of Object.values(row as Record<string, unknown>))
				if (typeof value === "string") expect(stored(value, encoding)).toBeLessThanOrEqual(65_536);
	};

	const inspectObserved = async (db: Database, encoding: Open["encoding"]) => {
		const before = snapshot(db);
		const observed = answering(
			db,
			() => false,
			(rows) => rows,
		);
		const result = await settled(db, observed.connection);
		expect(observed.open()).toBe(0);
		expect(snapshot(db)).toEqual(before);
		assertWithinByteBudget(observed.answers, encoding);
		return { result, calls: observed.calls };
	};

	const tableCalls = (calls: ReturnType<typeof answering>["calls"], name: string) =>
		calls.filter(
			(call) =>
				call.sql.includes("FROM main.sqlite_schema WHERE type = 'table' AND name = ?1") &&
				call.parameters[0] === name,
		);

	const triggerCalls = (calls: ReturnType<typeof answering>["calls"], table: string) =>
		calls.filter(
			(call) =>
				call.sql.includes("FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1") &&
				call.parameters[0] === table,
		);

	test.each(["UTF-8", "UTF-16le", "UTF-16be"] as const)(
		"%s: tables and triggers at and over 65,536 stored bytes",
		async (encoding) => {
			const over = encoding === "UTF-8" ? 65_537 : 65_538;
			for (const safeIntegers of [false, true]) {
				const db = await migrated(2, { encoding, safeIntegers });
				expect((db.query("PRAGMA encoding").get() as { encoding: string }).encoding).toBe(encoding);
				expect(await outcome(db)).toBe("match");

				// An owned table's declaration: exactly at the budget matches; over it is incompatible,
				// never missing, and arrives as `{ sql: null }` across the SQL boundary in all encodings.
				const owner = storedSql(db, "rb_f00_rolebook_owner");
				const exact = padded(owner, ") STRICT", 65_536, encoding);
				rebuild(db, "rb_f00_rolebook_owner", owner, exact);
				expect(octets(db, "rb_f00_rolebook_owner")).toBe(65_536);
				if (encoding === "UTF-8") expect(exact.length).toBeLessThan(65_536);
				expect(await outcome(db)).toBe("match");
				const oversized = padded(owner, ") STRICT", over, encoding);
				rebuild(db, "rb_f00_rolebook_owner", exact, oversized);
				expect(octets(db, "rb_f00_rolebook_owner")).toBe(over);
				if (encoding === "UTF-8") expect(oversized.length).toBeLessThan(65_536);
				const tableRun = await inspectObserved(db, encoding);
				expect(tableRun.result).toBe("sharing_owner:0:relation_incompatible");
				const ownerCalls = tableCalls(tableRun.calls, "rb_f00_rolebook_owner");
				expect(ownerCalls).toHaveLength(1);
				expect(ownerCalls[0]?.rows).toEqual([{ sql: null }]);
				rebuild(db, "rb_f00_rolebook_owner", oversized, owner);

				// An expected trigger: exactly at the budget matches; over it is trigger_mismatch, and
				// arrives with `{ name, sql: null }` across the SQL boundary in all encodings.
				const name = "rb_f01_rolebook_delete_cleanup";
				const trigger = storedSql(db, name);
				db.exec(`DROP TRIGGER "${name}"`);
				db.exec(padded(trigger, "END", 65_536, encoding));
				expect(octets(db, name)).toBe(65_536);
				expect(await outcome(db)).toBe("match");
				db.exec(`DROP TRIGGER "${name}"`);
				db.exec(padded(trigger, "END", over, encoding));
				expect(octets(db, name)).toBe(over);
				const triggerRun = await inspectObserved(db, encoding);
				expect(triggerRun.result).toBe("resource:1:trigger_mismatch");
				const f01Calls = triggerCalls(triggerRun.calls, "f01s");
				expect(f01Calls).toHaveLength(1);
				expect(
					f01Calls[0]?.rows.filter((row) => (row as { name?: unknown }).name === name),
				).toEqual([{ name, sql: null }]);
				db.exec(`DROP TRIGGER "${name}"`);
				db.exec(trigger);
				expect(await outcome(db)).toBe("match");
				db.close();
			}
		},
	);

	test.each(["UTF-8", "UTF-16le", "UTF-16be"] as const)(
		"%s: oversized text never crosses the statement boundary; unrelated large resource triggers stay allowed",
		async (encoding) => {
			for (const safeIntegers of [false, true]) {
				const db = await migrated(2, { encoding, safeIntegers });
				expect((db.query("PRAGMA encoding").get() as { encoding: string }).encoding).toBe(encoding);
				const app = `CREATE TRIGGER app AFTER UPDATE ON "f01s" BEGIN SELECT 1; END`;
				db.exec(padded(app, "END", 200_000, encoding));
				expect(octets(db, "app")).toBe(200_000);
				const owner = storedSql(db, "rb_f00_rolebook_owner");

				// The oversized unrelated resource trigger stays allowed while crossing the SQL boundary as `{ name: "app", sql: null }`.
				const first = await inspectObserved(db, encoding);
				expect(first.result).toBe("match");
				const firstTriggers = triggerCalls(first.calls, "f01s");
				expect(firstTriggers).toHaveLength(1);
				expect(
					firstTriggers[0]?.rows.filter((row) => (row as { name?: unknown }).name === "app"),
				).toEqual([{ name: "app", sql: null }]);

				// An oversized owned table declaration stays within the boundary as `{ sql: null }` and yields `relation_incompatible`.
				const oversizedOwner = padded(owner, ") STRICT", 70_000, encoding);
				rebuild(db, "rb_f00_rolebook_owner", owner, oversizedOwner);
				expect(octets(db, "rb_f00_rolebook_owner")).toBe(70_000);
				const second = await inspectObserved(db, encoding);
				expect(second.result).toBe("sharing_owner:0:relation_incompatible");
				const secondOwners = tableCalls(second.calls, "rb_f00_rolebook_owner");
				expect(secondOwners).toHaveLength(1);
				expect(secondOwners[0]?.rows).toEqual([{ sql: null }]);

				// Restore owner; an oversized expected trigger stays within the boundary as `{ name, sql: null }` and yields `trigger_mismatch`.
				rebuild(db, "rb_f00_rolebook_owner", oversizedOwner, owner);
				const name = "rb_f01_rolebook_delete_cleanup";
				const trigger = storedSql(db, name);
				db.exec(`DROP TRIGGER "${name}"`);
				db.exec(padded(trigger, "END", 70_000, encoding));
				expect(octets(db, name)).toBe(70_000);
				const third = await inspectObserved(db, encoding);
				expect(third.result).toBe("resource:1:trigger_mismatch");
				const thirdTriggers = triggerCalls(third.calls, "f01s");
				expect(thirdTriggers).toHaveLength(1);
				expect(
					thirdTriggers[0]?.rows.filter((row) => (row as { name?: unknown }).name === name),
				).toEqual([{ name, sql: null }]);
				db.close();
			}
		},
	);

	test("a TEMP trigger over the budget counts as reaching main", async () => {
		const db = await migrated(2);
		db.exec(`ATTACH ':memory:' AS aux`);
		db.exec(`CREATE TABLE aux."rb_f00_rolebook_owner" (a)`);
		const temp = `CREATE TEMP TRIGGER t AFTER INSERT ON aux."rb_f00_rolebook_owner" BEGIN SELECT 1; END`;
		// SQLite stores a TEMP trigger as `CREATE TRIGGER ...`: five bytes fewer than written.
		const create = (target: number) => {
			db.exec(padded(temp, "END", target + 5, "UTF-8"));
			expect(
				Number(
					(
						db
							.query("SELECT octet_length(sql) AS n FROM temp.sqlite_schema WHERE name = 't'")
							.get() as {
							n: number;
						}
					).n,
				),
			).toBe(target);
		};
		create(65_536);
		expect(await outcome(db)).toBe("match");
		db.exec(`DROP TRIGGER temp.t`);
		create(65_537);
		expect(await outcome(db)).toBe("sharing_owner:0:trigger_mismatch");
		db.close();
	});
});

describe("composition", () => {
	test("compose.verifySqlite runs inside the caller's BEGIN IMMEDIATE and leaves it open", async () => {
		const db = await migrated(2);
		const plan = planStructureInspection(captureBinding(options(2), sqlite));
		const statements: string[] = [];
		const query = async (sql: string, values: readonly string[]) => {
			statements.push(sql);
			const statement = db.prepare(sql);
			try {
				return statement.all(...(values as never[])) as Record<string, unknown>[];
			} finally {
				statement.finalize();
			}
		};
		const before = snapshot(db);
		db.exec("BEGIN IMMEDIATE");
		const result = await plan.compose.verifySqlite(query);
		expect(db.inTransaction).toBe(true);
		expect(statements).not.toContain("BEGIN IMMEDIATE");
		expect(statements).not.toContain("ROLLBACK");
		for (const sql of [
			"SAVEPOINT rb_structure_collation_probe",
			"ROLLBACK TO rb_structure_collation_probe",
			"RELEASE rb_structure_collation_probe",
		])
			expect(statements.filter((statement) => statement === sql)).toEqual([sql]);
		expect(result.structureMatches).toBe(true);
		if (!result.structureMatches) return;
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.verified)).toBe(true);
		expect(result.verified).toHaveLength(9 * 2 + 18);
		for (const entry of result.verified) {
			expect(Object.isFrozen(entry)).toBe(true);
			expect(entry.oid).toBeNull();
			expect(entry.schema).toBe("main");
			expect(entry.sql).toBe(`"${entry.name}"`);
		}
		expect(result.verified.slice(0, 3).map((entry) => entry.relation)).toEqual([
			"sharing_descriptor_binding",
			"control_descriptorProfile",
			"descriptor_hierarchy_binding",
		]);
		// Still the caller's transaction: no probe index survives inside it.
		expect(
			(
				db
					.query("SELECT count(*) AS n FROM main.sqlite_schema WHERE name LIKE 'rb_struct_probe_%'")
					.get() as { n: number }
			).n,
		).toBe(0);
		// A refusal leaves it open too.
		db.exec(`DROP TABLE "rb_f01_rolebook_audit"`);
		expect(await plan.compose.verifySqlite(query)).toStrictEqual({
			structureMatches: false,
			relation: "sharing_audit",
			familyIndex: 1,
			reason: "relation_missing",
		});
		expect(db.inTransaction).toBe(true);
		db.exec("ROLLBACK");
		expect(snapshot(db)).toEqual(before);
		db.close();
	});
});
