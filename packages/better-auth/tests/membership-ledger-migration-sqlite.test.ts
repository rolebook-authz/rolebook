import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/**
 * The ledger migration (internal, increment 1B.2b) on real SQLite 3.54.0: frozen capture and
 * deterministic DDL, configuration errors and identifier limits, fresh creation and exact replay
 * (empty and populated), enforcement proven by separate fixture writes, partial and incompatible
 * layouts refused without repair (checks, references, indexes, singleton, triggers including TEMP
 * ones, STRICT and rowid, stored statements, conflicting names), rollback between steps with a
 * clean retry, concurrent installs and busy handling, ownership (`query_only`, `foreign_keys`,
 * read-only files, open transactions), the writability probe (an empty scratch table in a
 * rolled-back savepoint, opening no ledger), WAL and DELETE observers of a populated replay,
 * `safeIntegers`, `main` only, refusals that omit an oversized catalog name rather than truncate
 * it, and that the 1B.2a inspector accepts the result while 1B.1 still reports
 * `deployment_missing`.
 * Every fixture is an in-memory database or a file in a fresh temporary directory.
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
import {
	createMembershipSchemaInspector,
	type InspectionSqliteDatabase,
} from "../src/membership-inspection.js";
import {
	createMembershipLedgerMigrator,
	type LedgerMigrationValidation,
	MembershipLedgerMigrationError,
} from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

function migrator(ledger: Record<string, unknown> = LEDGER, extra: Record<string, unknown> = {}) {
	return createMembershipLedgerMigrator({ dialect: "sqlite", ledger, ...extra });
}

const temporary: string[] = [];
afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});
function fileDatabase(): string {
	const directory = mkdtempSync(join(tmpdir(), "rb-ledger-"));
	temporary.push(directory);
	return join(directory, "db.sqlite");
}

function open(path = ":memory:", options: { safeIntegers?: boolean; fk?: boolean } = {}) {
	const db = new Database(path, { safeIntegers: options.safeIntegers ?? false });
	db.exec("PRAGMA busy_timeout = 0");
	if (options.fk !== false) db.exec("PRAGMA foreign_keys = ON");
	return db;
}

/** A database with the migration's own statements run directly, each one replaceable. */
function layout(replace: (statements: string[]) => string[] = (s) => s, extra: string[] = []) {
	const db = open();
	for (const sql of [...replace([...migrator().statements()]), ...extra]) db.exec(sql);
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

const describeStatus = (result: LedgerMigrationValidation): string =>
	result.status === "incompatible"
		? `incompatible:${result.relation ?? "-"}:${result.reason}${result.object === undefined ? "" : `:${result.object}`}`
		: result.status === "partial"
			? `partial:${result.present.join("+")}`
			: result.status;

/** Validate, then apply: both refuse, nothing changes, nothing is left open. */
async function refused(db: Database, migration = migrator()): Promise<string> {
	const before = snapshot(db);
	const found = await migration.validate(db);
	expect(Object.isFrozen(found)).toBe(true);
	expect(db.inTransaction).toBe(false);
	let error: unknown;
	try {
		await migration.apply(db);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(MembershipLedgerMigrationError);
	expect((error as MembershipLedgerMigrationError).detail).toEqual(found as never);
	expect(db.inTransaction).toBe(false);
	expect(snapshot(db)).toEqual(before);
	return describeStatus(found);
}

/** A connection that records each fresh statement and can fail one chosen statement. */
function recorded(db: Database, fail: (sql: string) => Error | undefined = () => undefined) {
	const statements: string[] = [];
	let live = 0;
	const connection: InspectionSqliteDatabase = {
		prepare(sql: string) {
			statements.push(sql);
			const statement = db.prepare(sql);
			live++;
			return {
				all(...parameters: never[]) {
					const error = fail(sql);
					if (error !== undefined) throw error;
					return statement.all(...parameters);
				},
				finalize() {
					live--;
					statement.finalize();
				},
			};
		},
		get inTransaction() {
			return db.inTransaction;
		},
		close: (throwOnError?: boolean) => db.close(throwOnError),
	};
	return { connection, statements, live: () => live };
}

describe("capture and preview", () => {
	test("the migrator and its statements are frozen and deterministic", () => {
		const migration = migrator();
		expect(Object.keys(migration).sort()).toEqual(["apply", "dialect", "statements", "validate"]);
		expect(Object.isFrozen(migration)).toBe(true);
		expect(migration.dialect).toBe("sqlite");
		const statements = migration.statements();
		expect(Object.isFrozen(statements)).toBe(true);
		expect(migration.statements()).toBe(statements);
		expect(migrator().statements()).toEqual(statements);
		expect(statements).toHaveLength(4);
		expect(statements[0]).toStartWith('CREATE TABLE main."rb_deployment" (');
		expect(statements[1]).toMatch(
			/^CREATE UNIQUE INDEX main\."rblm_one_[0-9a-f]{16}" ON "rb_deployment" \(\(1\)\)$/,
		);
		expect(statements[2]).toStartWith('CREATE TABLE main."rb_family" (');
		expect(statements[3]).toStartWith('CREATE TABLE main."rb_binding" (');
		for (const statement of statements) {
			expect(statement).not.toContain("IF NOT EXISTS");
			expect(statement).not.toContain("  ");
		}
		expect(statements[2]).toContain(
			'FOREIGN KEY ("deployment_id") REFERENCES "rb_deployment" ("deployment_id") ON UPDATE RESTRICT ON DELETE RESTRICT) STRICT',
		);
	});

	test("options are captured once: a later mutation changes nothing", async () => {
		const ledger = { ...LEDGER };
		const options = { dialect: "sqlite", ledger };
		const migration = createMembershipLedgerMigrator(options);
		ledger.deployment = "other";
		(options as { dialect: string }).dialect = "postgres";
		expect(migration.dialect).toBe("sqlite");
		const db = open();
		expect(await migration.apply(db)).toEqual({ status: "created" });
		expect(
			db.prepare("SELECT name FROM main.sqlite_schema WHERE name = 'rb_deployment'").all(),
		).toHaveLength(1);
	});

	test("configuration errors are RolebookConfigurationError", () => {
		const bad: unknown[] = [
			undefined,
			null,
			[],
			{ dialect: "sqlite" },
			{ dialect: "mysql", ledger: LEDGER },
			{ dialect: "sqlite", ledger: LEDGER, extra: 1 },
			{ dialect: "sqlite", ledger: { ...LEDGER, schema: "main" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, schema: undefined } },
			{ dialect: "sqlite", ledger: LEDGER, lockTimeoutMs: 100 },
			{ dialect: "sqlite", ledger: { ...LEDGER, bindings: "RB_DEPLOYMENT" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: undefined } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "has space" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "x".repeat(64) } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "rblm_family" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "RBLM_family" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "sqlite_family" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, families: "pg_family" } },
			{ dialect: "sqlite", ledger: { ...LEDGER, extra: "x" } },
			Object.create({ dialect: "sqlite", ledger: LEDGER }),
			{
				dialect: "sqlite",
				get ledger() {
					return LEDGER;
				},
			},
			{ dialect: "sqlite", ledger: LEDGER, [Symbol("x")]: 1 },
		];
		for (const options of bad)
			expect(() => createMembershipLedgerMigrator(options)).toThrow(RolebookConfigurationError);
	});

	test("63-byte names: derived names stay short and distinct", async () => {
		const ledger = {
			deployment: `d${"x".repeat(62)}`,
			families: `f${"x".repeat(62)}`,
			bindings: `b${"x".repeat(62)}`,
		};
		const migration = migrator(ledger);
		const index = /"(rblm_one_[0-9a-f]{16})"/.exec(migration.statements()[1] as string)?.[1];
		expect(index).toHaveLength(25);
		const db = open();
		expect(await migration.apply(db)).toEqual({ status: "created" });
		expect(await migration.validate(db)).toEqual({ status: "migrated" });
		expect(await migration.apply(db)).toEqual({ status: "already_migrated" });
		// Mixed-case names are kept exactly; the stored statements match them exactly.
		const mixed = migrator({ deployment: "Rb_Deployment", families: "rb_Family", bindings: "B" });
		const other = open();
		expect(await mixed.apply(other)).toEqual({ status: "created" });
		expect(await mixed.validate(other)).toEqual({ status: "migrated" });
		// The same names in another case: SQLite's tables, but not the migration's statements.
		expect(
			await refused(
				other,
				migrator({ deployment: "rb_deployment", families: "rb_family", bindings: "b" }),
			),
		).toBe("incompatible:deployment:definition_mismatch");
	});
});

describe("fresh creation and exact replay", () => {
	test("absent, created, migrated, already migrated; stored statements are the preview", async () => {
		const db = open();
		const migration = migrator();
		expect(await migration.validate(db)).toEqual({ status: "absent" });
		expect(snapshot(db).schema).toBe("[]");
		const created = await migration.apply(db);
		expect(created).toEqual({ status: "created" });
		expect(Object.isFrozen(created)).toBe(true);
		const stored = db
			.prepare("SELECT sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid")
			.all()
			.map((row) => (row as { sql: string }).sql);
		expect(stored).toEqual(
			migration.statements().map((statement) => statement.replace(" main.", " ")),
		);
		for (const table of Object.values(LEDGER))
			expect(db.prepare(`SELECT count(*) AS n FROM main."${table}"`).get()).toEqual({ n: 0 });
		const before = snapshot(db);
		expect(await migration.validate(db)).toEqual({ status: "migrated" });
		const again = await migration.apply(db);
		expect(again).toEqual({ status: "already_migrated" });
		expect(Object.isFrozen(again)).toBe(true);
		expect(snapshot(db)).toEqual(before);
		expect(db.inTransaction).toBe(false);
	});

	test("one owned transaction: BEGIN IMMEDIATE, fresh finalized statements, COMMIT only on create", async () => {
		const db = open();
		const first = recorded(db);
		expect(await migrator().apply(first.connection)).toEqual({ status: "created" });
		expect(first.statements[0]).toBe("BEGIN IMMEDIATE");
		expect(first.statements[1]).toBe("PRAGMA query_only");
		expect(first.statements[2]).toBe("PRAGMA foreign_keys");
		expect(first.statements.at(-1)).toBe("COMMIT");
		expect(first.live()).toBe(0);
		const second = recorded(db);
		expect(await migrator().apply(second.connection)).toEqual({ status: "already_migrated" });
		expect(second.statements.at(-1)).toBe("ROLLBACK");
		expect(second.statements).not.toContain("COMMIT");
		// The writability probe: a rolled-back savepoint, no DELETE, no row scan: an empty scratch
		// table of main under a fresh name checked free first, never an index on a ledger.
		expect(second.statements.some((sql) => sql.startsWith("DELETE"))).toBe(false);
		expect(second.statements.some((sql) => /SELECT .* FROM main\."rb_/.test(sql))).toBe(false);
		expect(second.statements.some((sql) => sql.startsWith("CREATE INDEX"))).toBe(false);
		const probe = second.statements.findIndex((sql) => sql.startsWith("CREATE"));
		expect(second.statements[probe]).toMatch(
			/^CREATE TABLE main\."rblm_probe_[0-9a-f]{32}" \("x" INTEGER\) STRICT$/,
		);
		expect(second.statements.slice(probe - 2, probe + 3)).toEqual([
			"SAVEPOINT rb_ledger_migration",
			"SELECT type FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE",
			second.statements[probe] as string,
			"ROLLBACK TO rb_ledger_migration",
			"RELEASE rb_ledger_migration",
		]);
		expect(second.statements.filter((sql) => sql.startsWith("CREATE"))).toHaveLength(1);
		expect(second.live()).toBe(0);
		const third = recorded(db);
		expect(await migrator().validate(third.connection)).toEqual({ status: "migrated" });
		expect(third.statements.at(-1)).toBe("ROLLBACK");
		expect(third.statements).not.toContain("PRAGMA foreign_keys");
	});

	test("populated ledgers replay exactly and are never read or changed", async () => {
		const db = open();
		await migrator().apply(db);
		db.exec(`INSERT INTO rb_deployment VALUES ('dep', 'enrolled', '{"a":1}', '{}');
			INSERT INTO rb_family VALUES ('dep', 'project', '{}', 'enrolled');
			INSERT INTO rb_binding VALUES ('dep', 't1', 'user', 'u1', 'single', 3, 'active', NULL, 'i1')`);
		const rows = () =>
			JSON.stringify(
				Object.values(LEDGER).map((table) => db.prepare(`SELECT rowid, * FROM "${table}"`).all()),
			);
		const before = { snapshot: snapshot(db), rows: rows() };
		const recorder = recorded(db);
		expect(await migrator().validate(recorder.connection)).toEqual({ status: "migrated" });
		expect(await migrator().apply(db)).toEqual({ status: "already_migrated" });
		expect({ snapshot: snapshot(db), rows: rows() }).toEqual(before);
		for (const sql of recorder.statements)
			expect(sql).not.toMatch(/^(INSERT|UPDATE|DELETE|SELECT \* )/);
	});
});

describe("enforcement, proven by fixture writes outside the migration", () => {
	test("valid rows are accepted; every check, key, reference and the singleton refuses", async () => {
		const db = open(":memory:", { safeIntegers: true });
		expect(await migrator().apply(db)).toEqual({ status: "created" });
		db.exec(`INSERT INTO rb_deployment VALUES ('dep', 'enrolled', '{}', '{"x":[1]}')`);
		db.exec(`INSERT INTO rb_family VALUES ('dep', 'project', '{"t":"p"}', 'enrolled')`);
		const insert = db.prepare("INSERT INTO rb_binding VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
		insert.run(
			"dep",
			"t1",
			"user",
			"a\0b",
			"single",
			9_223_372_036_854_775_807n,
			"active",
			null,
			null,
		);
		insert.run("dep", "t1", "user", "u2", "membership-table", 1n, "s", "m1", "i1");
		expect(
			db.prepare("SELECT generation FROM rb_binding WHERE subject_id = ?").get("a\0b"),
		).toEqual({
			generation: 9_223_372_036_854_775_807n,
		});
		const rejects = (sql: string, ...values: unknown[]) =>
			expect(() => db.prepare(sql).run(...(values as never[]))).toThrow(/constraint failed/i);
		rejects(`INSERT INTO rb_deployment VALUES ('dep2', 'enrolled', '{}', '{}')`); // singleton
		const fresh = open();
		await migrator().apply(fresh);
		const fails = (sql: string) => expect(() => fresh.exec(sql)).toThrow(/constraint failed/i);
		fails(`INSERT INTO rb_deployment VALUES ('', 'enrolled', '{}', '{}')`);
		fails(`INSERT INTO rb_deployment VALUES ('d', '', '{}', '{}')`);
		fails(`INSERT INTO rb_deployment VALUES ('d', 'enrolled', '[]', '{}')`);
		fails(`INSERT INTO rb_deployment VALUES ('d', 'enrolled', '{}', 'not json')`);
		fails(`INSERT INTO rb_deployment VALUES ('d', 'enrolled', '{a:1}', '{}')`);
		fails(`INSERT INTO rb_deployment VALUES ('d', 'enrolled', NULL, '{}')`);
		fails(`INSERT INTO rb_family VALUES ('nobody', 'f', '{}', 'enrolled')`); // reference
		fresh.exec(`INSERT INTO rb_deployment VALUES ('d', 'enrolled', '{}', '{}')`);
		fails(`INSERT INTO rb_family VALUES ('d', 'f', '"s"', 'enrolled')`);
		fails(`INSERT INTO rb_family VALUES ('d', '', '{}', 'enrolled')`);
		fresh.exec(`INSERT INTO rb_family VALUES ('d', 'f', '{}', 'enrolled')`);
		fails(`INSERT INTO rb_family VALUES ('d', 'f', '{}', 'other')`); // primary key
		const row = (values: string) => `INSERT INTO rb_binding VALUES (${values})`;
		fresh.exec(row(`'d', 't', 'user', 's1', 'single', 1, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', 's1', 'single', 2, 'active', NULL, NULL`)); // primary key
		fails(row(`'d', 't', 'group', 's2', 'single', 1, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', 's2', 'single', 0, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', 's2', 'single', 1, 'active', 'm', NULL`));
		fails(row(`'d', 't', 'user', 's2', 'membership-table', 1, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', 's2', 'membership-table', 1, 'active', '', NULL`));
		fails(row(`'d', 't', 'user', 's2', 'other', 1, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', 's2', 'single', 1, 'active', NULL, ''`));
		fails(row(`'d', 't', 'user', 's2', 'single', 1, '', NULL, NULL`));
		fails(row(`'d', '', 'user', 's2', 'single', 1, 'active', NULL, NULL`));
		fails(row(`'d', 't', 'user', '', 'single', 1, 'active', NULL, NULL`));
		fails(row(`'x', 't', 'user', 's2', 'single', 1, 'active', NULL, NULL`)); // reference
		expect(() =>
			fresh.exec(row(`'d', 't', 'user', 's2', 'single', '1', 'active', NULL, NULL`)),
		).not.toThrow();
		expect(() =>
			fresh.exec(row(`'d', 't', 'user', 's3', 'single', 1.5, 'active', NULL, NULL`)),
		).toThrow(/cannot store REAL/i);
		// RESTRICT both ways, even inside one statement.
		fails(`DELETE FROM rb_deployment`);
		fails(`UPDATE rb_deployment SET deployment_id = 'e'`);
		fails(`INSERT INTO rb_deployment VALUES ('d2', 'enrolled', '{}', '{}')`); // singleton
	});

	test("the reference resolves in main, never a TEMP namesake", async () => {
		const db = open();
		db.exec(`CREATE TEMP TABLE rb_deployment (deployment_id TEXT PRIMARY KEY)`);
		db.exec(`INSERT INTO temp.rb_deployment VALUES ('ghost')`);
		expect(await migrator().validate(db)).toEqual({ status: "absent" });
		expect(await migrator().apply(db)).toEqual({ status: "created" });
		expect(await migrator().validate(db)).toEqual({ status: "migrated" });
		expect(() =>
			db.exec(`INSERT INTO main.rb_family VALUES ('ghost', 'f', '{}', 'enrolled')`),
		).toThrow(/FOREIGN KEY constraint failed/);
		expect(db.prepare("SELECT count(*) AS n FROM temp.rb_deployment").get()).toEqual({ n: 1 });
	});
});

describe("partial and incompatible layouts are refused, never repaired", () => {
	const [DEPLOYMENT, SINGLETON, FAMILY, BINDING] = migrator().statements() as [
		string,
		string,
		string,
		string,
	];

	test("partial installations", async () => {
		expect(await refused(layout((s) => [s[0] as string]))).toBe("partial:deployment");
		expect(await refused(layout((s) => [s[0] as string, s[1] as string, s[2] as string]))).toBe(
			"partial:deployment+families",
		);
		expect(await refused(layout((s) => [s[0] as string, s[3] as string]))).toBe(
			"partial:deployment+bindings",
		);
		const db = layout((s) => [s[0] as string]);
		const found = await migrator().validate(db);
		expect(found).toEqual({
			status: "partial",
			present: ["deployment"],
			missing: ["families", "bindings"],
		});
		expect(Object.isFrozen(found)).toBe(true);
		expect(Object.isFrozen((found as { present: unknown }).present)).toBe(true);
	});

	test("conflicting names and kinds", async () => {
		// Absent ledgers, but the singleton's name taken.
		const index = /"(rblm_one_[0-9a-f]{16})"/.exec(SINGLETON)?.[1] as string;
		const conflict = open();
		conflict.exec(`CREATE TABLE "${index}" (x)`);
		expect(await refused(conflict)).toBe(`incompatible:-:name_conflict:${index}`);
		const upper = open();
		upper.exec(`CREATE TABLE "${index.toUpperCase()}" (x)`);
		expect(await refused(upper)).toBe(`incompatible:-:name_conflict:${index.toUpperCase()}`);
		// A view or an index in a ledger's place.
		const view = open();
		view.exec("CREATE VIEW rb_family AS SELECT 1 AS x");
		expect(await refused(view)).toBe("incompatible:families:relation_kind");
		const other = open();
		other.exec("CREATE TABLE t (x)");
		other.exec("CREATE INDEX rb_binding ON t (x)");
		expect(await refused(other)).toBe("incompatible:bindings:relation_kind");
	});

	test("one difference at a time", async () => {
		const ONE = /"(rblm_one_[0-9a-f]{16})"/.exec(SINGLETON)?.[1] as string;
		const swap = (target: string, from: string, to: string) => (s: string[]) =>
			s.map((statement) => {
				if (statement !== target) return statement;
				expect(statement).toContain(from);
				return statement.replace(from, to);
			});
		const cases: [ReturnType<typeof layout>, string][] = [
			[layout(swap(DEPLOYMENT, ") STRICT", ")")), "incompatible:deployment:relation_kind"],
			[
				layout(swap(FAMILY, ") STRICT", ") STRICT, WITHOUT ROWID")),
				"incompatible:families:relation_kind",
			],
			[
				layout(swap(BINDING, `"generation" >= 1`, `"generation" >= 0`)),
				"incompatible:bindings:definition_mismatch",
			],
			[
				layout(
					swap(BINDING, `, CONSTRAINT "rb_ledger_subject" CHECK ("subject_type" = 'user')`, ""),
				),
				"incompatible:bindings:definition_mismatch",
			],
			[
				layout(swap(FAMILY, "ON DELETE RESTRICT", "ON DELETE CASCADE")),
				"incompatible:families:definition_mismatch",
			],
			[
				layout(swap(DEPLOYMENT, '"status" TEXT NOT NULL', '"status" TEXT NOT NULL COLLATE NOCASE')),
				"incompatible:deployment:definition_mismatch",
			],
			[
				layout(swap(DEPLOYMENT, "STRICT", "STRICT ")),
				"incompatible:deployment:definition_mismatch",
			],
			[
				layout((s) => s.filter((statement) => statement !== SINGLETON)),
				`incompatible:deployment:index_missing:${ONE}`,
			],
			[layout(swap(SINGLETON, "((1))", "((2))")), `incompatible:deployment:index_mismatch:${ONE}`],
			[
				layout(swap(SINGLETON, "((1))", '("status")')),
				`incompatible:deployment:index_mismatch:${ONE}`,
			],
			[
				layout(swap(SINGLETON, "CREATE UNIQUE INDEX", "CREATE INDEX")),
				`incompatible:deployment:index_mismatch:${ONE}`,
			],
			[
				layout(undefined, ['CREATE INDEX extra ON rb_binding ("state")']),
				"incompatible:bindings:index_unexpected:extra",
			],
			[
				layout(undefined, ["CREATE TRIGGER t AFTER INSERT ON rb_family BEGIN SELECT 1; END"]),
				"incompatible:families:trigger_present",
			],
			[
				layout(undefined, ["CREATE TEMP TRIGGER t AFTER INSERT ON rb_binding BEGIN SELECT 1; END"]),
				"incompatible:bindings:trigger_present",
			],
			[
				layout(undefined, ["ALTER TABLE rb_binding ADD COLUMN note TEXT"]),
				"incompatible:bindings:definition_mismatch",
			],
		];
		for (const [db, expected] of cases) expect(await refused(db)).toBe(expected);
	});

	test("an independently authored equivalent is refused conservatively", async () => {
		const db = layout((s) => s.map((statement) => statement.replaceAll(", ", ",")));
		expect(await refused(db)).toBe("incompatible:deployment:definition_mismatch");
		// The 1B.2a fixture layout: compatible with the inspector, not the migration's.
		const inspected = open();
		inspected.exec(
			`CREATE TABLE rb_deployment (deployment_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL, source TEXT NOT NULL, catalog TEXT NOT NULL) STRICT;
			 CREATE TABLE rb_family (deployment_id TEXT NOT NULL, family TEXT NOT NULL, storage TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (deployment_id, family)) STRICT;
			 CREATE TABLE rb_binding (deployment_id TEXT NOT NULL, tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, mode TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL, membership_incarnation TEXT, user_incarnation TEXT, PRIMARY KEY (deployment_id, tenant_id, subject_type, subject_id)) STRICT`,
		);
		expect(await refused(inspected)).toBe("incompatible:deployment:definition_mismatch");
	});

	test("a refusal omits a catalog name over 128 UTF-16 code units, never truncating it", async () => {
		const pair = "\u{1F600}"; // two UTF-16 code units
		const cases: [string, boolean][] = [
			["extra", true],
			[`i${"x".repeat(81)}`, true], // as long as an automatic index of a 63-byte table
			[`i${"x".repeat(127)}`, true], // 128
			[`i${"x".repeat(128)}`, false], // 129
			[`idx_${pair.repeat(62)}`, true], // 128, ending on a whole pair
			[`idx_${"x".repeat(123)}${pair}`, false], // 129: a pair across the bound
			[`idx_x${pair.repeat(62)}`, false], // 129
			[`idx_${"a".repeat(4100)}`, false], // 4,104
		];
		for (const [index, kept] of cases) {
			const db = layout(undefined, [`CREATE INDEX "${index}" ON rb_binding ("state")`]);
			const found = await migrator().validate(db);
			const expected = {
				status: "incompatible",
				reason: "index_unexpected",
				relation: "bindings",
				...(kept ? { object: index } : {}),
			} as LedgerMigrationValidation;
			expect([index.length, found]).toEqual([index.length, expected]);
			expect(Object.keys(found)).toEqual(Object.keys(expected));
			expect(await refused(db)).toBe(describeStatus(found));
			let error: unknown;
			try {
				await migrator().apply(db);
			} catch (caught) {
				error = caught;
			}
			expect((error as MembershipLedgerMigrationError).detail).toEqual(found as never);
			expect((error as Error).message).toBe(
				`The membership ledger layout is incompatible: index_unexpected on the bindings relation${kept ? ` (${index})` : ""}`,
			);
			expect((error as Error).message.length).toBeLessThanOrEqual(220);
		}
		// Ordinary names, long ones included, are reported whole on a 63-byte layout too.
		const ledger = {
			deployment: `d${"x".repeat(62)}`,
			families: `f${"x".repeat(62)}`,
			bindings: `b${"x".repeat(62)}`,
		};
		const db = open();
		expect(await migrator(ledger).apply(db)).toEqual({ status: "created" });
		const long = `index_of_${"y".repeat(73)}`;
		db.exec(`CREATE INDEX "${long}" ON "${ledger.families}" ("status")`);
		expect(await refused(db, migrator(ledger))).toBe(
			`incompatible:families:index_unexpected:${long}`,
		);
	});

	test("a TEMP trigger that names an attached database explicitly is not a ledger trigger", async () => {
		const db = layout();
		db.exec("ATTACH ':memory:' AS aux");
		db.exec("CREATE TABLE aux.rb_binding (x)");
		db.exec("CREATE TEMP TRIGGER t AFTER INSERT ON aux.rb_binding BEGIN SELECT 1; END");
		expect(await migrator().validate(db)).toEqual({ status: "migrated" });
		expect(await migrator().apply(db)).toEqual({ status: "already_migrated" });
	});
});

describe("failures, retries and concurrency", () => {
	test("a failure between steps rolls everything back; a clean retry creates", async () => {
		for (const step of [0, 1, 2, 3]) {
			const db = open();
			const statements = migrator().statements();
			const injected = new Error(`injected at ${step}`);
			const run = recorded(db, (sql) => (sql === statements[step] ? injected : undefined));
			const before = snapshot(db);
			await expect(migrator().apply(run.connection)).rejects.toBe(injected);
			expect(db.inTransaction).toBe(false);
			expect(snapshot(db)).toEqual({ ...before, changes: snapshot(db).changes });
			expect(run.live()).toBe(0);
			expect(await migrator().apply(db)).toEqual({ status: "created" });
		}
	});

	test("a failure during the post-creation check rolls back the creation", async () => {
		const db = open();
		const injected = new Error("check failed");
		const run = recorded(db, (sql) =>
			sql.startsWith("PRAGMA main.foreign_key_list") ? injected : undefined,
		);
		await expect(migrator().apply(run.connection)).rejects.toBe(injected);
		expect(snapshot(db).schema).toBe("[]");
		expect(await migrator().apply(db)).toEqual({ status: "created" });
	});

	test("a failed rollback discards the connection; the original error is thrown", async () => {
		const db = open();
		const injected = new Error("create failed");
		const run = recorded(db, (sql) =>
			sql.startsWith('CREATE TABLE main."rb_family"')
				? injected
				: sql === "ROLLBACK"
					? new Error("rollback failed")
					: undefined,
		);
		await expect(migrator().apply(run.connection)).rejects.toBe(injected);
		// Discarded for good: closed, and refused from then on.
		await expect(migrator().apply(run.connection)).rejects.toBeInstanceOf(
			ConsistencyUnavailableError,
		);
		expect(() => db.prepare("SELECT 1")).toThrow();
	});

	test("concurrent installs: one creates, the other is busy (bounded) and then already migrated", async () => {
		const path = fileDatabase();
		const a = open(path);
		const b = open(path);
		a.exec("BEGIN IMMEDIATE");
		await expect(migrator().apply(b)).rejects.toThrow(/locked|busy/i);
		expect(b.inTransaction).toBe(false);
		a.exec("ROLLBACK");
		// Both at once on one thread: the second BEGIN IMMEDIATE is refused while the first holds the
		// write lock, never a false success and never a partial layout.
		b.exec("PRAGMA busy_timeout = 50");
		const results = await Promise.allSettled([migrator().apply(a), migrator().apply(b)]);
		expect(results[0]).toEqual({ status: "fulfilled", value: { status: "created" } });
		expect(results[1]?.status).toBe("rejected");
		expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/locked|busy/i);
		expect(a.inTransaction || b.inTransaction).toBe(false);
		// The whole attempt, rerun: exactly the migration's layout, unchanged.
		expect(await migrator().apply(b)).toEqual({ status: "already_migrated" });
		expect(await migrator().validate(a)).toEqual({ status: "migrated" });
		a.close();
		b.close();
	});
});

describe("ownership", () => {
	test("query_only, foreign_keys off, an open transaction and a read-only file", async () => {
		const quiet = open();
		quiet.exec("PRAGMA query_only = 1");
		// SQLite itself refuses BEGIN IMMEDIATE under query_only; no transaction is left.
		for (const call of [migrator().apply, migrator().validate])
			await expect(call(quiet)).rejects.toThrow(/readonly/i);
		expect(quiet.inTransaction).toBe(false);
		const loose = open(":memory:", { fk: false });
		await expect(migrator().apply(loose)).rejects.toMatchObject({ reason: "unsupported_mode" });
		expect(snapshot(loose).schema).toBe("[]");
		expect(await migrator().validate(loose)).toEqual({ status: "absent" });
		expect(loose.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 0 });
		const busy = open();
		busy.exec("BEGIN");
		await expect(migrator().apply(busy)).rejects.toMatchObject({ reason: "unsupported_isolation" });
		expect(busy.inTransaction).toBe(true);
		busy.exec("ROLLBACK");
		const path = fileDatabase();
		const empty = open(path);
		empty.exec("CREATE TABLE unrelated (x)");
		empty.close();
		const readOnly = new Database(path, { readonly: true });
		readOnly.exec("PRAGMA foreign_keys = ON");
		await expect(migrator().apply(readOnly)).rejects.toThrow(/readonly/i);
		expect(readOnly.inTransaction).toBe(false);
		readOnly.close();
		const writable = open(path);
		await migrator().apply(writable);
		writable.close();
		const migrated = new Database(path, { readonly: true });
		migrated.exec("PRAGMA foreign_keys = ON");
		// A present layout is never reported from a connection that cannot write main.
		await expect(migrator().validate(migrated)).rejects.toThrow(/readonly/i);
		await expect(migrator().apply(migrated)).rejects.toThrow(/readonly/i);
		expect(migrated.inTransaction).toBe(false);
		migrated.close();
	});

	test("wrong connections are refused before any statement", async () => {
		for (const value of [null, {}, { prepare: 1, close() {} }, new Proxy(open(), {})])
			await expect(migrator().validate(value as never)).rejects.toBeInstanceOf(TypeError);
	});

	test("safeIntegers connections", async () => {
		const db = open(":memory:", { safeIntegers: true });
		expect(await migrator().validate(db)).toEqual({ status: "absent" });
		expect(await migrator().apply(db)).toEqual({ status: "created" });
		expect(await migrator().validate(db)).toEqual({ status: "migrated" });
		expect(await migrator().apply(db)).toEqual({ status: "already_migrated" });
		db.exec("CREATE INDEX extra ON rb_family (status)");
		expect(await refused(db)).toBe("incompatible:families:index_unexpected:extra");
	});

	for (const mode of ["WAL", "DELETE"] as const)
		test(`${mode} journal: populated validation and replay open no ledger and change nothing`, async () => {
			const path = fileDatabase();
			const setup = open(path);
			setup.exec(`PRAGMA journal_mode = ${mode}`);
			setup.close();
			const writable = open(path);
			expect(await migrator().apply(writable)).toEqual({ status: "created" });
			writable.exec(`INSERT INTO rb_deployment VALUES ('dep', 'enrolled', '{}', '{}');
				INSERT INTO rb_family VALUES ('dep', 'project', '{}', 'enrolled');
				INSERT INTO rb_binding VALUES ('dep', 't1', 'user', 'u1', 'single', 3, 'active', NULL, NULL)`);
			const observer = new Database(path);
			const view = () => ({
				data: observer.prepare("PRAGMA data_version").get(),
				schema: observer.prepare("PRAGMA schema_version").get(),
				objects: observer
					.prepare("SELECT type, name, sql FROM main.sqlite_schema ORDER BY name")
					.all(),
				rows: Object.values(LEDGER).map((table) =>
					observer.prepare(`SELECT rowid, * FROM "${table}"`).all(),
				),
				pages: observer.prepare("PRAGMA main.page_count").get(),
			});
			const before = view();
			const run = recorded(writable);
			expect(await migrator().validate(run.connection)).toEqual({ status: "migrated" });
			expect(await migrator().apply(run.connection)).toEqual({ status: "already_migrated" });
			expect(run.live()).toBe(0);
			expect(writable.inTransaction).toBe(false);
			expect(view()).toEqual(before);
			// No statement of either call opens a cursor on a ledger table or index of main.
			const roots = new Set(
				writable
					.prepare("SELECT rootpage FROM main.sqlite_schema WHERE tbl_name IN (?1, ?2, ?3)")
					.all(LEDGER.deployment, LEDGER.families, LEDGER.bindings)
					.map((row) => (row as { rootpage: number }).rootpage),
			);
			expect(roots.size).toBe(7);
			const statements = run.statements.filter(
				(sql) => !/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(sql),
			);
			expect(statements.filter((sql) => sql.startsWith("CREATE TABLE main."))).toHaveLength(2);
			for (const sql of statements) {
				const program = writable.prepare(`EXPLAIN ${sql}`).all() as {
					opcode: string;
					p2: number;
					p3: number;
				}[];
				const opened = program.filter(
					(op) =>
						["OpenRead", "OpenWrite", "ReopenIdx"].includes(op.opcode) &&
						op.p3 === 0 &&
						roots.has(op.p2),
				);
				expect([sql, opened]).toEqual([sql, []]);
			}
			observer.close();
			writable.close();
		});

	for (const mode of ["WAL", "DELETE"] as const)
		test(`${mode} journal: validation and replay leave an observer's view unchanged`, async () => {
			const path = fileDatabase();
			const setup = open(path);
			setup.exec(`PRAGMA journal_mode = ${mode}`);
			setup.exec("CREATE TABLE unrelated (x)");
			setup.close();
			const observer = new Database(path);
			const writable = open(path);
			const view = () => ({
				data: observer.prepare("PRAGMA data_version").get(),
				schema: observer.prepare("PRAGMA schema_version").get(),
				objects: observer
					.prepare("SELECT type, name, sql FROM main.sqlite_schema ORDER BY name")
					.all(),
			});
			const empty = view();
			expect(await migrator().validate(writable)).toEqual({ status: "absent" });
			expect(view()).toEqual(empty);
			expect(await migrator().apply(writable)).toEqual({ status: "created" });
			const created = view();
			expect(created.schema).not.toEqual(empty.schema);
			expect(created.data).not.toEqual(empty.data);
			expect(await migrator().validate(writable)).toEqual({ status: "migrated" });
			expect(await migrator().apply(writable)).toEqual({ status: "already_migrated" });
			expect(view()).toEqual(created);
			observer.close();
			writable.close();
		});
});

describe("the generated ledgers with the 1B.2a inspector and the 1B.1 verifier", () => {
	const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };
	/** The planner's catalog option: one family, resource table `project` in main. */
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
	// The version 1 texts, written out independently of the planner.
	const PROJECT =
		'{"descriptorBinding":"project|project|tenant_id|id|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"main\\",\\"rolebook_control\\"]","schema":null},"idColumn":"id","resourceSchema":null,"resourceSqlType":null,"resourceTable":"project","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":null,"sharingTablePrefix":"rb_project","tenantColumn":"tenant_id","tenantSqlType":null}';
	const ENVELOPE = `{"dialect":"sqlite","extensions":{"accessChangeDelivery":null,"approvals":null,"delegation":null,"governance":null,"policyStore":null,"protectedWrites":null,"teams":null},"families":{"project":${PROJECT}},"sharingSchema":null,"version":1}`;
	const SOURCES: Record<string, string> = {
		"membership-table":
			'{"dialect":"sqlite","membership":{"eligibility":null,"schema":null,"subject":"user_id","table":"workspace_member","tenant":"workspace_id","tenure":"tenure"},"mode":"membership-table","tenantId":null,"user":{"eligibility":null,"id":"id","incarnation":"incarnation","schema":null,"table":"user"}}',
		single:
			'{"dialect":"sqlite","membership":null,"mode":"single","tenantId":"acme","user":{"eligibility":null,"id":"id","incarnation":"incarnation","schema":null,"table":"user"}}',
	};
	const MEMBERSHIP = {
		mode: "membership-table",
		membership: {
			table: "workspace_member",
			tenant: "workspace_id",
			subject: "user_id",
			tenure: "tenure",
		},
		user: { incarnation: "incarnation" },
	};
	const SINGLE = { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } };

	for (const tenancy of [MEMBERSHIP, SINGLE])
		test(`${tenancy.mode}: compatible, deployment_missing with no subjects, then fixture version 1 rows verify`, async () => {
			const db = open();
			db.exec(`CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, incarnation TEXT)`);
			db.exec(
				`CREATE TABLE workspace_member (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, UNIQUE (workspace_id, user_id))`,
			);
			expect(await migrator().apply(db)).toEqual({ status: "created" });
			const options = { tenancy, deploymentId: "dep", ledger: LEDGER, catalog: CATALOG };
			expect(await createMembershipSchemaInspector(options, sqlite).inspect(db)).toEqual({
				compatible: true,
			});
			const verifier = createMembershipBindingVerifier(options, sqlite);
			const executor: QueryExecutor = {
				query: async (sql, values) =>
					({ rows: db.prepare(sql).all(...(values as never[])) }) as never,
			};
			const tenantId = tenancy.mode === "single" ? "acme" : "w1";
			expect(await verifier.verify({ purpose: "read", executor, tenantId, subjects: [] })).toEqual({
				verified: false,
				reason: "deployment_missing",
			});
			expect(
				await withSqliteBindingWrite(db, verifier, (lease) =>
					verifier.verify({ purpose: "write", lease, tenantId, subjects: [] }),
				),
			).toEqual({ verified: false, reason: "deployment_missing" });
			expect(await migrator().apply(db)).toEqual({ status: "already_migrated" });
			// Fixture-owned rows (no runtime enrollment exists): the generated ledgers' JSON checks
			// accept the version 1 texts, which verify on a read and through a lease.
			const read = () => verifier.verify({ purpose: "read", executor, tenantId, subjects: [] });
			const leased = () =>
				withSqliteBindingWrite(db, verifier, (lease) =>
					verifier.verify({ purpose: "write", lease, tenantId, subjects: [] }),
				);
			db.prepare(
				'INSERT INTO "rb_deployment" ("deployment_id", "status", "source", "catalog") VALUES (?, ?, ?, ?)',
			).run("dep", "enrolled", SOURCES[tenancy.mode] as string, ENVELOPE);
			db.prepare(
				'INSERT INTO "rb_family" ("deployment_id", "family", "storage", "status") VALUES (?, ?, ?, ?)',
			).run("dep", "project", PROJECT, "enrolled");
			const verified = {
				verified: true as const,
				evidence: {
					deploymentId: "dep",
					mode: tenancy.mode as "single" | "membership-table",
					tenantId,
					subjects: [],
				},
			};
			expect(await read()).toEqual(verified);
			expect(await leased()).toEqual(verified);
			// The earlier unversioned storage is refused under the version 1 envelope.
			db.prepare('UPDATE "rb_family" SET "storage" = ?').run(
				'{"resourceTable":"project","schema":null,"tablePrefix":"rb_project"}',
			);
			expect(await read()).toEqual({ verified: false, reason: "catalog_mismatch" });
			db.prepare('UPDATE "rb_family" SET "storage" = ?').run(PROJECT);
			expect(await createMembershipSchemaInspector(options, sqlite).inspect(db)).toEqual({
				compatible: true,
			});
			// Replay stays a no-op over the populated ledgers.
			expect(await migrator().apply(db)).toEqual({ status: "already_migrated" });
			expect(await leased()).toEqual(verified);
			db.close();
		});
});
