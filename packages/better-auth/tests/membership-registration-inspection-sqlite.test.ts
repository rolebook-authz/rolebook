import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/**
 * Registration inspection (internal, increment 1B.2d.1) on real SQLite: the three declared
 * registries after real `@rolebook/sharing-sqlite` migrations of one and two families in both
 * tenancy modes (checked against independently written expectations), and test-only writable
 * copies of the migrated registries (the adapters' own DDL without its guard triggers, or with
 * the key removed where a duplicate must be expressible) for controlled drift: 64 families and a
 * 65th row, duplicates replacing a missing row at an unchanged count, reversed order, each
 * projected field, malformed and over-long values, the collation cache, every known shape
 * refusal, `main` only (temporary and attached namesakes, shadowing table names), UTF-16
 * databases, both integer modes, file-backed observers, statement finalization, transaction
 * order, snapshot coherence against a second connection, exact frozen results that carry no stored
 * value or catalog text, configuration capture and cleanup.
 * Every fixture is an in-memory database or a file in a fresh temporary directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { RolebookConfigurationError } from "../src/errors.js";
import type { InspectionSqliteDatabase } from "../src/membership-inspection.js";
import {
	createMembershipRegistrationInspector,
	type RegistrationInspection,
} from "../src/membership-registration-inspection.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection, temporaryDatabasePath } from "./sqlite-second-connection.js";

const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };

const BINDING = "rolebook_sharing_descriptor_binding";
const PROFILE = "rolebook_control_descriptor_profile";
const HIERARCHY = "rolebook_descriptor_hierarchy_binding";

/** The adapters' registry DDL (`schema.ts`, `hierarchy-store.ts`), as the migrations store it. */
const DDL: Readonly<Record<string, string>> = {
	[BINDING]: `CREATE TABLE "${BINDING}" (
  sharing_table_prefix TEXT NOT NULL PRIMARY KEY,
  descriptor_binding TEXT NOT NULL,
  collation_validation TEXT
) STRICT`,
	[PROFILE]: `CREATE TABLE "${PROFILE}" (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  resource_type TEXT NOT NULL,
  descriptor_binding TEXT NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
	[HIERARCHY]: `CREATE TABLE "${HIERARCHY}" (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
};

const PROFILE_ID = '["main","rolebook_control"]';

const SINGLE = { mode: "single", tenantId: "w1" };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

const callbacks: string[] = [];
function descriptor(type: string, prefix = `rb_${type}`) {
	return {
		resourceType: type,
		table: `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: prefix,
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

/** Family type names: `f00` … in code-unit order, whatever the listing order. */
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

const inspector = (count = 2, tenancy: unknown = SINGLE) =>
	createMembershipRegistrationInspector(options(count, tenancy), sqlite);

/** The expected rows, written independently of the planner. */
const bindingRow = (type: string) => [
	`rb_${type}`,
	`${type}|${type}s|tenant_id|id|version|rolebook_sharing_revision`,
];
const profileRow = (type: string) => [
	`rb_${type}`,
	type,
	`${type}|${type}s|tenant_id|id|version|rolebook_sharing_revision`,
	PROFILE_ID,
];
const hierarchyRow = (type: string) => [`rb_${type}`, PROFILE_ID];

const temporary: string[] = [];
afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});
function fileDatabase(): string {
	const directory = mkdtempSync(join(tmpdir(), "rb-registration-"));
	temporary.push(directory);
	return join(directory, "db.sqlite");
}

interface Open {
	readonly path?: string;
	readonly safeIntegers?: boolean;
	readonly encoding?: "UTF-16le" | "UTF-16be";
}

function open(settings: Open = {}): Database {
	const db = new Database(settings.path ?? ":memory:", {
		safeIntegers: settings.safeIntegers ?? false,
	});
	db.exec("PRAGMA busy_timeout = 0");
	if (settings.encoding !== undefined) db.exec(`PRAGMA encoding = '${settings.encoding}'`);
	return db;
}

/** Real adapter migrations of `count` families (no source or ledger table anywhere). */
async function migrated(count = 2, settings: Open = {}): Promise<Database> {
	// A file, so Rolebook's executor can open its own connection to it.
	const db = open({ ...settings, path: settings.path ?? temporaryDatabasePath() });
	for (const type of types(count))
		db.exec(
			`CREATE TABLE "${type}s" (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))`,
		);
	// The executor puts the file in WAL, which the adapter's migrations require.
	await onRolebookConnection(db, async (executor) => {
		for (const type of types(count))
			await applyResourceSharingMigrations(executor, descriptor(type) as never);
	});
	return db;
}

/** A test-only writable copy: the registries' own DDL (optionally replaced), then exact rows. */
function copy(
	count = 2,
	settings: Open = {},
	replace: Partial<Record<string, string>> = {},
	rows: {
		readonly binding?: readonly (readonly unknown[])[];
		readonly profile?: readonly (readonly unknown[])[];
		readonly hierarchy?: readonly (readonly unknown[])[];
	} = {},
): Database {
	const db = open(settings);
	for (const table of [BINDING, PROFILE, HIERARCHY]) {
		const sql = replace[table] ?? DDL[table];
		if (sql !== "") db.exec(sql as string);
	}
	const insert = (table: string, columns: string, values: readonly (readonly unknown[])[]) => {
		for (const row of values)
			db.prepare(
				`INSERT INTO main."${table}" (${columns}) VALUES (${row.map(() => "?").join(", ")})`,
			).run(...(row as never[]));
	};
	const names = types(count);
	if (replace[BINDING] !== "")
		insert(
			BINDING,
			"sharing_table_prefix, descriptor_binding",
			rows.binding ?? names.map(bindingRow),
		);
	if (replace[PROFILE] !== "")
		insert(
			PROFILE,
			"sharing_table_prefix, resource_type, descriptor_binding, profile_id",
			rows.profile ?? names.map(profileRow),
		);
	if (replace[HIERARCHY] !== "")
		insert(
			HIERARCHY,
			"sharing_table_prefix, profile_id",
			rows.hierarchy ?? names.map(hierarchyRow),
		);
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

const RELATIONS = [
	"sharing_descriptor_binding",
	"control_descriptorProfile",
	"descriptor_hierarchy_binding",
];
const REFUSALS = [
	"relation_missing",
	"relation_incompatible",
	"resolution_mismatch",
	"privilege_missing",
	"registration_mismatch",
];

/** A result is a frozen plain object of exactly its own literal fields, and nothing else. */
function assertExactResult(result: RegistrationInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	if (result.registrationsMatch === true) {
		expect(Reflect.ownKeys(result).sort()).toEqual(["registrationsMatch"]);
		expect(result).toStrictEqual({ registrationsMatch: true });
		return;
	}
	expect(Reflect.ownKeys(result).sort()).toEqual(["reason", "registrationsMatch", "relation"]);
	expect(RELATIONS).toContain(result.relation);
	expect(REFUSALS).toContain(result.reason);
	expect(result).toStrictEqual({
		registrationsMatch: false,
		relation: result.relation,
		reason: result.reason,
	});
}

const label = (result: RegistrationInspection) => {
	assertExactResult(result);
	return result.registrationsMatch ? "match" : `${result.relation}:${result.reason}`;
};

/** The result, after checking that the inspection was rolled back and changed nothing. */
async function outcome(db: Database, inspection = inspector()): Promise<RegistrationInspection> {
	const before = snapshot(db);
	const result = await inspection.inspect(db);
	// Whatever the outcome: exact and frozen, rolled back, nothing left behind, nothing changed.
	assertExactResult(result);
	expect(db.inTransaction).toBe(false);
	expect(snapshot(db)).toEqual(before);
	return result;
}

async function reason(db: Database, inspection = inspector()): Promise<string> {
	return label(await outcome(db, inspection));
}

describe("real adapter migrations", () => {
	test("one and two families in both modes match the independent expectations", async () => {
		for (const count of [1, 2])
			for (const tenancy of [SINGLE, MEMBERSHIP]) {
				const db = await migrated(count);
				const names = types(count);
				const raw = (sql: string) => db.prepare(sql).values();
				expect(
					raw(`SELECT sharing_table_prefix, descriptor_binding FROM ${BINDING} ORDER BY 1`),
				).toEqual(names.map(bindingRow));
				expect(
					raw(
						`SELECT sharing_table_prefix, resource_type, descriptor_binding, profile_id FROM ${PROFILE} ORDER BY 1`,
					),
				).toEqual(names.map(profileRow));
				expect(raw(`SELECT sharing_table_prefix, profile_id FROM ${HIERARCHY} ORDER BY 1`)).toEqual(
					names.map(hierarchyRow),
				);
				const inspection = inspector(count, tenancy);
				expect([inspection.dialect, inspection.mode]).toEqual([
					"sqlite",
					tenancy === SINGLE ? "single" : "membership-table",
				]);
				expect(Object.isFrozen(inspection)).toBe(true);
				const result = await inspection.inspect(db);
				expect(result).toEqual({ registrationsMatch: true });
				expect(Object.isFrozen(result)).toBe(true);
				expect(await reason(db, inspection)).toBe("match");
				db.close();
			}
	});

	test("the listing order and the stored order do not matter", async () => {
		const db = await migrated(2);
		const reversed = createMembershipRegistrationInspector(options(2, SINGLE, true), sqlite);
		expect(await reason(db, reversed)).toBe("match");
		const names = types(2).reverse();
		expect(
			await reason(
				copy(
					2,
					{},
					{},
					{
						binding: names.map(bindingRow),
						profile: names.map(profileRow),
						hierarchy: names.map(hierarchyRow),
					},
				),
			),
		).toBe("match");
	});

	test("a family migrated but not planned, or planned but not migrated, is a mismatch", async () => {
		expect(await reason(await migrated(2), inspector(1))).toBe(
			"sharing_descriptor_binding:registration_mismatch",
		);
		expect(await reason(await migrated(1), inspector(2))).toBe(
			"sharing_descriptor_binding:registration_mismatch",
		);
		// Nothing migrated at all: the registries do not exist.
		expect(await reason(open())).toBe("sharing_descriptor_binding:relation_missing");
	});

	test("both integer modes, and file-backed WAL and DELETE observers", async () => {
		expect(await reason(await migrated(2, { safeIntegers: true }))).toBe("match");
		for (const mode of ["WAL", "DELETE"]) {
			const path = fileDatabase();
			const db = await migrated(2, { path });
			db.close();
			if (mode === "DELETE") {
				const switching = open({ path });
				switching.exec("PRAGMA journal_mode = DELETE");
				switching.close();
			}
			const observer = open({ path, safeIntegers: true });
			expect(await reason(observer)).toBe("match");
			expect(
				String(
					(observer.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
				),
			).toBe(mode.toLowerCase());
			observer.close();
		}
	});

	test("the collation cache is never read: any content still matches", async () => {
		const db = copy(2);
		for (const value of [null, "", "not json", "x".repeat(10_000)]) {
			db.prepare(`UPDATE ${BINDING} SET collation_validation = ?`).run(value);
			expect(await reason(db)).toBe("match");
		}
		db.prepare(`UPDATE ${BINDING} SET collation_validation = CAST(x'ff00fe' AS TEXT)`).run();
		expect(await reason(db)).toBe("match");
	});

	test("prefixes that spell metadata function names are plain values", async () => {
		const names = ["pragma_table_list", "pragma_table_xinfo"];
		const descriptors = Object.fromEntries(names.map((name) => [name, descriptor(name, name)]));
		const inspection = createMembershipRegistrationInspector(
			{
				tenancy: SINGLE,
				deploymentId: "dep",
				ledger: LEDGER,
				catalog: { resourceTypes: names, descriptors },
			},
			sqlite,
		);
		const db = open({ path: temporaryDatabasePath() });
		for (const name of names)
			db.exec(
				`CREATE TABLE "${name}s" (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))`,
			);
		await onRolebookConnection(db, async (executor) => {
			for (const name of names)
				await applyResourceSharingMigrations(executor, descriptors[name] as never);
		});
		expect(await reason(db, inspection)).toBe("match");
	});
});

describe("registration equality", () => {
	test("64 families match; a 65th row in any registry is a mismatch", async () => {
		const many = inspector(64);
		expect(await reason(copy(64), many)).toBe("match");
		const extra = "f64";
		const names = [...types(64), extra];
		expect(await reason(copy(64, {}, {}, { binding: names.map(bindingRow) }), many)).toBe(
			"sharing_descriptor_binding:registration_mismatch",
		);
		expect(await reason(copy(64, {}, {}, { profile: names.map(profileRow) }), many)).toBe(
			"control_descriptorProfile:registration_mismatch",
		);
		expect(await reason(copy(64, {}, {}, { hierarchy: names.map(hierarchyRow) }), many)).toBe(
			"descriptor_hierarchy_binding:registration_mismatch",
		);
		// One missing out of 64.
		expect(await reason(copy(64, {}, {}, { hierarchy: types(63).map(hierarchyRow) }), many)).toBe(
			"descriptor_hierarchy_binding:registration_mismatch",
		);
	});

	test("a duplicate replacing a missing row at an unchanged count is a mismatch", async () => {
		// The keys removed, so a duplicate can be stored: shape checks never certify keys.
		const keyless = {
			[BINDING]: DDL[BINDING]?.replace(" PRIMARY KEY", "") as string,
			[PROFILE]: DDL[PROFILE]?.replace(" PRIMARY KEY", "") as string,
			[HIERARCHY]: DDL[HIERARCHY]?.replace(" PRIMARY KEY", "") as string,
		};
		const [first] = types(2) as [string];
		expect(await reason(copy(2, {}, keyless))).toBe("match");
		expect(
			await reason(copy(2, {}, keyless, { binding: [bindingRow(first), bindingRow(first)] })),
		).toBe("sharing_descriptor_binding:registration_mismatch");
		expect(
			await reason(copy(2, {}, keyless, { profile: [profileRow(first), profileRow(first)] })),
		).toBe("control_descriptorProfile:registration_mismatch");
		expect(
			await reason(copy(2, {}, keyless, { hierarchy: [hierarchyRow(first), hierarchyRow(first)] })),
		).toBe("descriptor_hierarchy_binding:registration_mismatch");
	});

	test("every projected field of every registry is compared exactly", async () => {
		const names = types(2);
		const cases: [string, keyof typeof rowsOf, number][] = [];
		const rowsOf = { binding: bindingRow, profile: profileRow, hierarchy: hierarchyRow };
		for (const [key, width] of [
			["binding", 2],
			["profile", 4],
			["hierarchy", 2],
		] as const)
			for (let field = 0; field < width; field++) cases.push([key, key, field]);
		const role = {
			binding: "sharing_descriptor_binding",
			profile: "control_descriptorProfile",
			hierarchy: "descriptor_hierarchy_binding",
		};
		for (const [, key, field] of cases)
			for (const change of [
				(value: string) => value.toUpperCase(),
				(value: string) => `${value} `,
				(value: string) => value.slice(0, -1),
				() => "",
			]) {
				const rows = names.map((name) => [...rowsOf[key](name)]);
				const row = rows[1] as string[];
				row[field] = change(row[field] as string);
				// A change that only changes the prefix of a whole row is still a mismatch.
				expect(await reason(copy(2, {}, {}, { [key]: rows }))).toBe(
					`${role[key]}:registration_mismatch`,
				);
			}
	});

	test("an embedded NUL or a leading byte order mark is part of the stored value", async () => {
		for (const [table, column, role] of [
			[BINDING, "descriptor_binding", "sharing_descriptor_binding"],
			[PROFILE, "sharing_table_prefix", "control_descriptorProfile"],
			[HIERARCHY, "profile_id", "descriptor_hierarchy_binding"],
		] as const)
			for (const change of [`${column} || char(0)`, `char(65279) || ${column}`]) {
				// Written in SQL: a driver may drop a leading byte order mark from a bound string.
				const db = copy(2);
				db.exec(`UPDATE ${table} SET ${column} = ${change} WHERE rowid = 1`);
				expect(await reason(db)).toBe(`${role}:registration_mismatch`);
			}
	});

	test("an unrelated extra registration, or another profile, is a mismatch", async () => {
		const names = types(2);
		expect(
			await reason(
				copy(
					2,
					{},
					{},
					{
						profile: [
							...names.map(profileRow),
							[
								"rb_other",
								"other",
								"other|others|tenant_id|id|version|rolebook_sharing_revision",
								PROFILE_ID,
							],
						],
					},
				),
			),
		).toBe("control_descriptorProfile:registration_mismatch");
		expect(
			await reason(
				copy(
					2,
					{},
					{},
					{
						hierarchy: names.map((name) => [`rb_${name}`, '["main","other_control"]']),
					},
				),
			),
		).toBe("descriptor_hierarchy_binding:registration_mismatch");
	});

	test("malformed and over-long values fail, never truncate to a match", async () => {
		const db = copy(2);
		const [first] = types(2) as [string];
		const expected = bindingRow(first)[1] as string;
		const set = (sql: string, ...values: string[]) => {
			const fresh = copy(2);
			fresh.prepare(sql).run(...(values as never[]));
			return fresh;
		};
		const where = `WHERE sharing_table_prefix = 'rb_${first}'`;
		// Invalid UTF-8 stored as text.
		expect(
			await reason(set(`UPDATE ${BINDING} SET descriptor_binding = CAST(x'ff' AS TEXT) ${where}`)),
		).toBe("sharing_descriptor_binding:registration_mismatch");
		// The expected value followed by more bytes than any limit.
		expect(
			await reason(
				set(
					`UPDATE ${BINDING} SET descriptor_binding = ? ${where}`,
					`${expected}${"x".repeat(5000)}`,
				),
			),
		).toBe("sharing_descriptor_binding:registration_mismatch");
		expect(
			await reason(
				set(`UPDATE ${PROFILE} SET profile_id = ? ${where}`, `${PROFILE_ID}${"é".repeat(200)}`),
			),
		).toBe("control_descriptorProfile:registration_mismatch");
		// A lone surrogate's bytes (CESU) are not valid UTF-8.
		expect(
			await reason(set(`UPDATE ${HIERARCHY} SET profile_id = CAST(x'eda080' AS TEXT) ${where}`)),
		).toBe("descriptor_hierarchy_binding:registration_mismatch");
		expect(await reason(db)).toBe("match");
	});

	test("UTF-16 databases decode and compare the stored bytes", async () => {
		for (const encoding of ["UTF-16le", "UTF-16be"] as const) {
			expect(await reason(copy(2, { encoding }))).toBe("match");
			expect(await reason(await migrated(1, { encoding }), inspector(1))).toBe("match");
			const drifted = copy(2, { encoding });
			drifted.prepare(`UPDATE ${HIERARCHY} SET profile_id = profile_id || 'x'`).run();
			expect(await reason(drifted)).toBe("descriptor_hierarchy_binding:registration_mismatch");
			const long = copy(2, { encoding });
			long
				.prepare(`UPDATE ${BINDING} SET descriptor_binding = descriptor_binding || ?`)
				.run("y".repeat(500));
			expect(await reason(long)).toBe("sharing_descriptor_binding:registration_mismatch");
		}
	});
});

describe("structure", () => {
	test("each registry missing is relation_missing for its role, in role order", async () => {
		expect(await reason(copy(2, {}, { [BINDING]: "" }))).toBe(
			"sharing_descriptor_binding:relation_missing",
		);
		expect(await reason(copy(2, {}, { [PROFILE]: "" }))).toBe(
			"control_descriptorProfile:relation_missing",
		);
		expect(await reason(copy(2, {}, { [HIERARCHY]: "" }))).toBe(
			"descriptor_hierarchy_binding:relation_missing",
		);
		// Every structural check precedes any row read: a later missing registry wins over drift.
		expect(await reason(copy(2, {}, { [HIERARCHY]: "" }, { binding: [bindingRow("zz")] }))).toBe(
			"descriptor_hierarchy_binding:relation_missing",
		);
	});

	test("known shape refusals", async () => {
		// No rows: every shape is refused before any row is read.
		const empty = { binding: [], profile: [], hierarchy: [] };
		const refused = async (table: string, sql: string) =>
			reason(copy(2, {}, { [table]: sql }, empty));
		const role = (table: string) =>
			table === BINDING
				? "sharing_descriptor_binding"
				: table === PROFILE
					? "control_descriptorProfile"
					: "descriptor_hierarchy_binding";
		for (const table of [BINDING, PROFILE, HIERARCHY]) {
			const base = DDL[table] as string;
			const variants = [
				base.replace(") STRICT", ")"),
				base.replace(") STRICT", ", extra TEXT) STRICT"),
				base.replace("profile_id TEXT NOT NULL", "profile_id INTEGER NOT NULL"),
				base.replace("descriptor_binding TEXT NOT NULL", "descriptor_binding ANY NOT NULL"),
				base.replace("sharing_table_prefix TEXT", "sharing_table_prefix TEXT DEFAULT 'x'"),
				base.replace(
					") STRICT",
					", shadow TEXT GENERATED ALWAYS AS (sharing_table_prefix) VIRTUAL) STRICT",
				),
				base.replace("profile_id TEXT NOT NULL", "profile_id TEXT"),
				base.replace("descriptor_binding TEXT NOT NULL", "descriptor_binding TEXT"),
				base.replace("profile_id TEXT NOT NULL", "profile TEXT NOT NULL"),
			].filter((variant) => variant !== base);
			for (const variant of variants)
				expect([variant, await refused(table, variant)]).toEqual([
					variant,
					`${role(table)}:relation_incompatible`,
				]);
		}
		expect(
			await refused(
				BINDING,
				(DDL[BINDING] as string).replace(
					"collation_validation TEXT",
					"collation_validation TEXT NOT NULL",
				),
			),
		).toBe("sharing_descriptor_binding:relation_incompatible");
		expect(
			await refused(
				BINDING,
				(DDL[BINDING] as string).replace(",\n  collation_validation TEXT", ""),
			),
		).toBe("sharing_descriptor_binding:relation_incompatible");
		// A view of the right shape is no table.
		const viewed = copy(2, {}, { [HIERARCHY]: "" });
		viewed.exec(
			`CREATE TABLE hidden_hierarchy (sharing_table_prefix TEXT NOT NULL, profile_id TEXT NOT NULL) STRICT; CREATE VIEW ${HIERARCHY} AS SELECT * FROM hidden_hierarchy`,
		);
		expect(await reason(viewed)).toBe("descriptor_hierarchy_binding:relation_incompatible");
		// Column names are compared by name, never by position; SQLite folds ASCII case.
		expect(
			await reason(
				copy(
					2,
					{},
					{
						[PROFILE]: `CREATE TABLE "${PROFILE}" (profile_id TEXT NOT NULL, DESCRIPTOR_BINDING TEXT NOT NULL, resource_type TEXT NOT NULL, sharing_table_prefix TEXT PRIMARY KEY NOT NULL) STRICT`,
					},
				),
			),
		).toBe("match");
		// Normal adapter triggers (here, the migration's own) are allowed.
		expect(await reason(await migrated(2))).toBe("match");
	});

	test("temporary and attached namesakes are never read in place of main", async () => {
		const db = copy(2);
		for (const table of [BINDING, PROFILE, HIERARCHY])
			db.exec((DDL[table] as string).replace("CREATE TABLE", "CREATE TEMP TABLE"));
		db.exec("ATTACH ':memory:' AS aux");
		for (const table of [BINDING, PROFILE, HIERARCHY])
			db.exec((DDL[table] as string).replace(`CREATE TABLE "`, `CREATE TABLE aux."`));
		// Empty namesakes shadow unqualified names, never `main`.
		expect(await reason(db)).toBe("match");
		// Main missing: a correct temporary or attached copy never stands in.
		const temp = copy(2, {}, { [PROFILE]: "" });
		temp.exec((DDL[PROFILE] as string).replace("CREATE TABLE", "CREATE TEMP TABLE"));
		temp.exec(
			`INSERT INTO temp."${PROFILE}" SELECT 'rb_' || 'f00', 'f00', 'f00|f00s|tenant_id|id|version|rolebook_sharing_revision', '${PROFILE_ID}'`,
		);
		expect(await reason(temp)).toBe("control_descriptorProfile:relation_missing");
		const attached = copy(2, {}, { [HIERARCHY]: "" });
		attached.exec("ATTACH ':memory:' AS aux");
		attached.exec((DDL[HIERARCHY] as string).replace(`CREATE TABLE "`, `CREATE TABLE aux."`));
		expect(await reason(attached)).toBe("descriptor_hierarchy_binding:relation_missing");
	});

	test("tables named like the metadata functions shadow nothing", async () => {
		const db = copy(2);
		for (const name of ["pragma_table_list", "pragma_table_xinfo"]) {
			db.exec(`CREATE TABLE main.${name} (schema TEXT, name TEXT, type TEXT, strict INTEGER)`);
			db.exec(`CREATE TEMP TABLE ${name} (schema TEXT, name TEXT, type TEXT, strict INTEGER)`);
		}
		expect(await reason(db)).toBe("match");
	});
});

/** A connection wrapper that records statements and finalization, with optional hooks. */
function recorded(
	db: Database,
	hook: (sql: string) => void = () => {},
): { readonly connection: InspectionSqliteDatabase; readonly log: string[]; open(): number } {
	const log: string[] = [];
	let live = 0;
	const connection: InspectionSqliteDatabase = {
		prepare(sql: string) {
			hook(sql);
			const statement = db.prepare(sql);
			live++;
			log.push(sql.split("\n")[0] as string);
			return {
				all: (...values: never[]) => statement.all(...values),
				finalize: () => {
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
	return { connection, log, open: () => live };
}

describe("ownership and cleanup", () => {
	test("statement order, fresh finalized statements, rollback", async () => {
		const db = copy(2);
		const { connection, log, open: unfinalized } = recorded(db);
		const result = await inspector().inspect(connection);
		expect(result).toEqual({ registrationsMatch: true });
		expect(unfinalized()).toBe(0);
		expect(db.inTransaction).toBe(false);
		expect(log.map((sql) => sql.replace(/^SELECT .*/, "SELECT"))).toEqual([
			"BEGIN IMMEDIATE",
			"PRAGMA query_only",
			`PRAGMA main.table_list('${BINDING}')`,
			`PRAGMA main.table_xinfo('${BINDING}')`,
			`PRAGMA main.table_list('${PROFILE}')`,
			`PRAGMA main.table_xinfo('${PROFILE}')`,
			`PRAGMA main.table_list('${HIERARCHY}')`,
			`PRAGMA main.table_xinfo('${HIERARCHY}')`,
			"SELECT",
			"SELECT",
			"SELECT",
			"ROLLBACK",
		]);
		// No row of the collation cache is read, and no filter, join, DISTINCT or order is used.
		const selects = log.filter((sql) => sql.startsWith("SELECT"));
		for (const sql of selects) {
			expect(sql).not.toContain("collation_validation");
			expect(sql).not.toMatch(/DISTINCT|JOIN|WHERE|ORDER/i);
		}
		// A refusal is rolled back the same way.
		const refusal = recorded(copy(2, {}, {}, { binding: [bindingRow("zz")] }));
		expect(label(await inspector().inspect(refusal.connection))).toBe(
			"sharing_descriptor_binding:registration_mismatch",
		);
		expect(refusal.log.at(-1)).toBe("ROLLBACK");
		expect(refusal.open()).toBe(0);
	});

	test("an operational error is thrown after rollback, and the same connection stays usable", async () => {
		const db = copy(2);
		let injected = false;
		const failing = recorded(db, (sql) => {
			if (!injected && sql.includes(`FROM main."${PROFILE}"`)) {
				injected = true;
				throw new Error("injected failure");
			}
		});
		await expect(inspector().inspect(failing.connection)).rejects.toThrow("injected failure");
		expect(injected).toBe(true);
		expect(db.inTransaction).toBe(false);
		expect(failing.log.at(-1)).toBe("ROLLBACK");
		expect(failing.open()).toBe(0);
		// The very connection that failed was not discarded: the retry runs on it and matches.
		expect(label(await inspector().inspect(failing.connection))).toBe("match");
		expect(db.inTransaction).toBe(false);
		expect(failing.log.at(-1)).toBe("ROLLBACK");
		expect(failing.open()).toBe(0);
		expect(await reason(db)).toBe("match");
	});

	test("an open transaction, query_only, a read-only file and a busy writer", async () => {
		const db = copy(2);
		db.exec("BEGIN");
		await expect(inspector().inspect(db)).rejects.toEqual(
			new ConsistencyUnavailableError("unsupported_isolation"),
		);
		db.exec("ROLLBACK");
		db.exec("PRAGMA query_only = 1");
		// BEGIN IMMEDIATE itself is refused there; nothing is left open.
		await expect(inspector().inspect(db)).rejects.toThrow(/readonly/);
		expect(db.inTransaction).toBe(false);
		db.exec("PRAGMA query_only = 0");
		expect(await reason(db)).toBe("match");

		const path = fileDatabase();
		const writer = await migrated(2, { path });
		writer.exec("PRAGMA journal_mode = DELETE");
		const reader = new Database(path, { readonly: true });
		// BEGIN IMMEDIATE on a read-only connection opens no write transaction there: the
		// observation makes no writability claim and still matches.
		expect(label(await inspector().inspect(reader))).toBe("match");
		expect(reader.inTransaction).toBe(false);
		reader.close();
		writer.exec("BEGIN IMMEDIATE");
		const observer = open({ path });
		await expect(inspector().inspect(observer)).rejects.toThrow(/locked|busy/i);
		expect(observer.inTransaction).toBe(false);
		writer.exec("ROLLBACK");
		expect(await reason(observer)).toBe("match");
		observer.close();
		writer.close();
	});

	test("one coherent snapshot: a second connection cannot write while it runs", async () => {
		const path = fileDatabase();
		copy(2, { path }).close();
		const other = open({ path });
		const db = open({ path });
		const attempts: string[] = [];
		const coordinated = recorded(db, (sql) => {
			if (!sql.startsWith("SELECT")) return;
			try {
				other.prepare(`DELETE FROM ${HIERARCHY}`).run();
				attempts.push("written");
			} catch (error) {
				attempts.push(String((error as { code?: unknown }).code));
			}
		});
		expect(label(await inspector().inspect(coordinated.connection))).toBe("match");
		expect(attempts).toEqual(["SQLITE_BUSY", "SQLITE_BUSY", "SQLITE_BUSY"]);
		// Released afterwards: the same write now succeeds and is seen.
		other.prepare(`DELETE FROM ${HIERARCHY}`).run();
		expect(await reason(db)).toBe("descriptor_hierarchy_binding:registration_mismatch");
		other.close();
		db.close();
	});
});

describe("exact results", () => {
	test("frozen inspector and results; no stored value or catalog text in any refusal", async () => {
		const sentinel = `zzsentinel${crypto.randomUUID().slice(0, 8)}`;
		const inspection = inspector();
		expect(Object.isFrozen(inspection)).toBe(true);
		expect(Reflect.ownKeys(inspection).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(await outcome(copy(2), inspection)).toStrictEqual({ registrationsMatch: true });
		const names = types(2);
		const cases: [Database, RegistrationInspection][] = [
			[
				// A stored value that differs.
				copy(
					2,
					{},
					{},
					{ hierarchy: names.map((name, index) => [`rb_${name}`, `${sentinel}${index}`]) },
				),
				{
					registrationsMatch: false,
					relation: "descriptor_hierarchy_binding",
					reason: "registration_mismatch",
				},
			],
			[
				// An extra column with a distinctive name.
				copy(
					2,
					{},
					{
						[PROFILE]: (DDL[PROFILE] as string).replace(") STRICT", `, "${sentinel}" TEXT) STRICT`),
					},
				),
				{
					registrationsMatch: false,
					relation: "control_descriptorProfile",
					reason: "relation_incompatible",
				},
			],
			[
				// No Sharing binding in main; a temporary namesake with distinctive rows and columns.
				(() => {
					const db = copy(2, {}, { [BINDING]: "" });
					db.exec(`CREATE TEMP TABLE "${BINDING}" ("${sentinel}" TEXT)`);
					db.prepare(`INSERT INTO temp."${BINDING}" VALUES (?)`).run(sentinel);
					return db;
				})(),
				{
					registrationsMatch: false,
					relation: "sharing_descriptor_binding",
					reason: "relation_missing",
				},
			],
		];
		for (const [db, expected] of cases) {
			const result = await outcome(db, inspection);
			expect(result).toStrictEqual(expected);
			expect(JSON.stringify(result)).not.toContain(sentinel);
			for (const value of Object.values(result)) expect(String(value)).not.toContain(sentinel);
			db.close();
		}
	});
});

describe("configuration", () => {
	test("captured once: later changes to the options change nothing; callbacks never run", async () => {
		callbacks.length = 0;
		const input = options(2);
		const inspection = createMembershipRegistrationInspector(input, sqlite);
		(input.catalog.resourceTypes as string[]).push("f02");
		(input.catalog.descriptors as Record<string, unknown>).f02 = descriptor("f02");
		(input.catalog.descriptors.f00 as { sharingTablePrefix: string }).sharingTablePrefix = "zz";
		expect(await reason(copy(2), inspection)).toBe("match");
		expect(callbacks).toEqual([]);
	});

	test("bad configuration is a RolebookConfigurationError at construction", () => {
		const bad = [
			{ ...options(), extra: true },
			{ ...options(), catalog: { ...options().catalog, resourceTypes: [] } },
			options(65),
			{ ...options(), tenancy: { mode: "other" } },
		];
		for (const value of bad)
			expect(() => createMembershipRegistrationInspector(value, sqlite)).toThrow(
				RolebookConfigurationError,
			);
		expect(() =>
			createMembershipRegistrationInspector(options(), { ...sqlite, dialect: "mysql" as never }),
		).toThrow(RolebookConfigurationError);
	});

	test("a connection that is not the trusted database is a TypeError before anything runs", async () => {
		for (const value of [null, {}, { prepare: () => [] }, new Proxy(open(), {})])
			await expect(inspector().inspect(value as never)).rejects.toBeInstanceOf(TypeError);
	});
});
