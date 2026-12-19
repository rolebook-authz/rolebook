import { Database } from "bun:sqlite";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
/**
 * Combined catalog inspection (internal, increment 1B.2d.3) on SQLite 3.54.0: real
 * `@rolebook/sharing-sqlite` migrations of 1, 2 and 64 families plus the Better Auth source
 * tables and the 1B.2b ledgers in both tenancy modes; the narrow empty baseline; then one property
 * varied at a time, each attributed to its phase: schema (source and ledger shape), structure,
 * registration, the v2 collation cache (every field, the swapped last two definitions, a forged
 * cache), the bounded inventory (extra family, extra control, every extension group, an unknown
 * table, TEMP objects, attached databases, the budget) and state (every state role, resources,
 * precedence). Also: UTF-16 encodings, safe integers, file-backed databases, the composed seam
 * driven directly under a test-owned transaction with prior identities, statement shapes (every
 * data read from a re-quoted verified `main` identity), owner cleanup, exact frozen results and
 * nothing left behind.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	createAccessChangeDeliveryMigrations,
	createProtectedWriteMigrations,
	createSqliteDelegationMigrations,
	createPolicyStoreMigrations,
	applyResourceSharingMigrations,
} from "@rolebook/sharing-sqlite";
import { createSqliteApprovalStoreMigrations } from "@rolebook/sharing-sqlite/guardrails";
import { createSqliteGovernanceMigrations } from "../../sharing-sqlite/src/governance-migrations.js";
import { captureBinding } from "../src/membership-binding-config.js";
import { planCatalogInspection } from "../src/membership-catalog-inspection-checks.js";
import {
	type CatalogInspection,
	createMembershipCatalogInspector,
} from "../src/membership-catalog-inspection.js";
import type { Row } from "../src/membership-evidence.js";
import type { InspectionSqliteDatabase } from "../src/membership-inspection.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection, temporaryDatabasePath } from "./sqlite-second-connection.js";

setDefaultTimeout(120_000);

const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
const SINGLE = { mode: "single", tenantId: "w1" };
const MEMBERSHIP = {
	mode: "membership-table",
	membership: { table: "member", tenant: "org_id", subject: "user_id", tenure: "id" },
};
const USER = `CREATE TABLE "user" (id TEXT NOT NULL PRIMARY KEY, name TEXT)`;
const MEMBER = `CREATE TABLE member (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, UNIQUE (org_id, user_id))`;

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
	};
}

const types = (count: number) =>
	Array.from({ length: count }, (_, index) => `f${String(index).padStart(2, "0")}`);

function options(count = 2, tenancy: unknown = MEMBERSHIP, reverse = false) {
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

const inspector = (count = 2, tenancy: unknown = MEMBERSHIP, reverse = false) =>
	createMembershipCatalogInspector(options(count, tenancy, reverse), sqlite);

const temporary: string[] = [];
afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});
function filePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "rb-catalog-"));
	temporary.push(directory);
	return join(directory, "db.sqlite");
}

interface Open {
	readonly path?: string;
	readonly safeIntegers?: boolean;
	readonly encoding?: "UTF-8" | "UTF-16le" | "UTF-16be";
	readonly tenancy?: unknown;
}

const RESOURCE = (type: string) =>
	`CREATE TABLE "${type}s" (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT, PRIMARY KEY (tenant_id, id))`;

/** Sources, real ledgers and real adapter migrations of `count` families. */
async function world(count = 2, settings: Open = {}): Promise<Database> {
	// A file, so Rolebook's executor can open its own connection to it.
	const db = new Database(settings.path ?? temporaryDatabasePath(), {
		safeIntegers: settings.safeIntegers ?? false,
	});
	db.exec("PRAGMA busy_timeout = 0");
	db.exec("PRAGMA foreign_keys = ON");
	if (settings.encoding !== undefined) db.exec(`PRAGMA encoding = '${settings.encoding}'`);
	if (settings.path !== undefined) db.exec("PRAGMA journal_mode = WAL");
	db.exec(USER);
	if ((settings.tenancy ?? MEMBERSHIP) === MEMBERSHIP) db.exec(MEMBER);
	expect(
		await createMembershipLedgerMigrator({ dialect: "sqlite", ledger: LEDGER }).apply(db),
	).toEqual({ status: "created" });
	for (const type of types(count)) db.exec(RESOURCE(type));
	await onRolebookConnection(db, async (executor) => {
		for (const type of types(count))
			await applyResourceSharingMigrations(executor, descriptor(type) as never);
	});
	return db;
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

const PHASES = ["schema", "structure", "registration", "seed", "inventory", "state"];

function assertExact(result: CatalogInspection): void {
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
	expect(Object.getOwnPropertySymbols(result)).toEqual([]);
	if (result.catalogMatches) {
		expect(result).toStrictEqual({ catalogMatches: true, resourceRows: false });
		return;
	}
	expect(PHASES).toContain(result.phase);
	const keys = ["catalogMatches", "familyIndex", "phase", "reason", "relation"];
	if (result.phase === "state") keys.push("resourceRows");
	expect(Reflect.ownKeys(result).sort()).toEqual(keys.sort());
	for (const value of Object.values(result))
		expect(["string", "number", "boolean"].includes(typeof value) || value === null).toBe(true);
}

/** `phase:relation:familyIndex:reason[:rows]`, after checking nothing changed. */
async function label(db: Database, inspection = inspector()): Promise<string> {
	const before = snapshot(db);
	const result = await inspection.inspect(db as unknown as InspectionSqliteDatabase);
	expect(snapshot(db)).toEqual(before);
	expect(db.inTransaction).toBe(false);
	assertExact(result);
	if (result.catalogMatches) return "match";
	const base = `${result.phase}:${result.relation ?? "-"}:${result.familyIndex ?? "-"}:${result.reason}`;
	return result.phase === "state" ? `${base}:${result.resourceRows}` : base;
}

const FAMILY_STATE = [
	["rb_f00_rolebook_owner", "sharing_owner"],
	["rb_f00_rolebook_member", "sharing_member"],
	["rb_f00_rolebook_invitation", "sharing_invitation"],
	["rb_f00_rolebook_audit", "sharing_audit"],
	["rb_f00_rolebook_idempotency", "sharing_idempotency"],
	["rb_f00_rolebook_lifecycle", "sharing_lifecycle"],
	["rb_f00_rolebook_revision_floor", "sharing_revisionFloor"],
	["rb_f00_rolebook_import_receipt", "sharing_importReceipt"],
] as const;

/** Insert one row into `table` bypassing every constraint and trigger (a test-only state seed). */
function forceRow(db: Database, table: string): void {
	const columns = db.prepare(`PRAGMA main.table_xinfo("${table}")`).all() as {
		name: string;
		type: string;
	}[];
	const values = columns.map((column) => {
		const type = column.type.toUpperCase();
		return type === "INTEGER" || type === "REAL" ? "0" : type === "BLOB" ? "X'00'" : `'x'`;
	});
	db.exec("PRAGMA foreign_keys = OFF");
	db.exec("PRAGMA ignore_check_constraints = ON");
	const triggers = db
		.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1")
		.all(table) as { name: string; sql: string }[];
	for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
	db.exec(
		`INSERT INTO "${table}" (${columns.map((column) => `"${column.name}"`).join(", ")}) VALUES (${values.join(", ")})`,
	);
	for (const trigger of triggers) db.exec(trigger.sql);
	db.exec("PRAGMA ignore_check_constraints = OFF");
	db.exec("PRAGMA foreign_keys = ON");
}

describe("the empty baseline", () => {
	test("both modes, 1 and 2 families, reversed order: an exact match, nothing left behind", async () => {
		for (const tenancy of [MEMBERSHIP, SINGLE])
			for (const count of [1, 2]) {
				const db = await world(count, { tenancy });
				expect(await label(db, inspector(count, tenancy))).toBe("match");
				expect(await label(db, inspector(count, tenancy, true))).toBe("match");
			}
		expect(callbacks).toEqual([]);
	});

	test("source rows do not prevent an empty answer", async () => {
		const db = await world();
		db.exec(`INSERT INTO "user" (id, name) VALUES ('u1', 'Ada'), ('u2', 'Bo')`);
		db.exec(`INSERT INTO member (id, org_id, user_id) VALUES ('m1', 'w1', 'u1')`);
		expect(await label(db)).toBe("match");
	});

	test("64 families", async () => {
		const db = await world(64);
		expect(await label(db, inspector(64))).toBe("match");
	});

	for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"] as const)
		for (const safeIntegers of [false, true]) {
			test(`${encoding}, safeIntegers=${safeIntegers}: cache, driver evidence and state`, async () => {
				const db = await world(1, { encoding, safeIntegers });
				const inspect = inspector(1);
				expect(await label(db, inspect)).toBe("match");
				const registry = "rolebook_sharing_descriptor_binding";
				const { cache } = db
					.query(`SELECT collation_validation AS cache FROM ${registry}`)
					.get() as { cache: string };
				const set = db.prepare(`UPDATE ${registry} SET collation_validation=?1`);
				// Binding a leading BOM can consume it. Construct the stored character in SQL.
				db.exec(`UPDATE ${registry} SET collation_validation=char(65279)||collation_validation`);
				expect(await label(db, inspect)).toBe("seed:sharing_descriptor_binding:0:cache_mismatch");
				for (const value of [
					null,
					`${cache.slice(0, 20)}\0${cache.slice(21)}`,
					`${cache}\0`,
					"x".repeat(70000),
					"{}",
				]) {
					set.run(value);
					expect(await label(db, inspect)).toBe(
						`seed:sharing_descriptor_binding:0:${value === null ? "cache_incomplete" : "cache_mismatch"}`,
					);
				}
				set.run(cache);
				set.finalize();
				const plan = planCatalogInspection(captureBinding(options(1), sqlite));
				for (const [marker, fields] of [
					["AS rb_sql", ["rb_sql", "rb_encoding"]],
					["AS rb_cache", ["rb_null", "rb_cache", "rb_encoding"]],
				] as const) {
					for (const field of [...fields, "bad_encoding"]) {
						let hit = false;
						db.exec("BEGIN IMMEDIATE");
						try {
							await expect(
								plan.compose.verifySqlite(async (sql, values) => {
									const stmt = db.prepare(sql);
									try {
										const rows = stmt.all(...values) as Record<string, unknown>[];
										if (sql.includes(marker) && rows[0]) {
											hit = true;
											if (field === "bad_encoding") {
												rows[0].rb_encoding = "FF";
												rows[0].rb_null = 1;
												rows[0].rb_sql = null;
											} else delete rows[0][field];
										}
										return rows;
									} finally {
										stmt.finalize();
									}
								}, []),
							).rejects.toThrow(ConsistencyUnavailableError);
							expect(hit).toBe(true);
						} finally {
							db.exec("ROLLBACK");
						}
					}
				}
				forceRow(db, "rb_f00_rolebook_audit");
				expect(await label(db, inspect)).toBe("state:sharing_audit:0:state_nonempty:false");
				forceRow(db, "rb_family");
				db.exec("INSERT INTO f00s (tenant_id,id,version) VALUES ('t','r',1)");
				db.exec("BEGIN IMMEDIATE");
				try {
					const observation = await plan.compose.verifySqlite(async (sql, values) => {
						const stmt = db.prepare(sql);
						try {
							return stmt.all(...values) as Row[];
						} finally {
							stmt.finalize();
						}
					}, []);
					expect(observation).toMatchObject({
						observed: true,
						deploymentPresent: false,
						familiesPresent: true,
						bindingsPresent: false,
						firstState: { relation: "ledger_families", familyIndex: null },
						firstNonLedgerState: { relation: "sharing_audit", familyIndex: 0 },
						resourceRows: true,
						firstResource: 0,
					});
				} finally {
					db.exec("ROLLBACK");
					db.close();
				}
			});
		}

	test("a file-backed WAL database", async () => {
		const path = filePath();
		const file = await world(1, { path });
		expect(await label(file, inspector(1))).toBe("match");
		file.close();
		const reopened = new Database(path);
		expect(await label(reopened, inspector(1))).toBe("match");
		reopened.close();
	});
});

describe("state and resource rows", () => {
	test("a resource row alone: resource_rows_present on the first populated family", async () => {
		const db = await world();
		db.exec(`INSERT INTO f01s (tenant_id, id, version) VALUES ('w1', 'r1', 1)`);
		expect(await label(db)).toBe("state:resource:1:resource_rows_present:true");
		db.exec(`INSERT INTO f00s (tenant_id, id, version) VALUES ('other', 'r1', -5)`);
		expect(await label(db)).toBe("state:resource:0:resource_rows_present:true");
	});

	test("every family state table, alone or beside a resource", async () => {
		for (const [table, role] of FAMILY_STATE) {
			const db = await world();
			forceRow(db, table);
			expect(await label(db)).toBe(`state:${role}:0:state_nonempty:false`);
			db.exec(`INSERT INTO f01s (tenant_id, id, version) VALUES ('w1', 'r1', 0)`);
			expect(await label(db)).toBe(`state:${role}:0:state_nonempty:true`);
		}
		const db = await world();
		forceRow(db, "rb_f01_rolebook_import_receipt");
		expect(await label(db)).toBe("state:sharing_importReceipt:1:state_nonempty:false");
	});

	test("every ledger and control state table, in the fixed order", async () => {
		const tables = [
			["rb_deployment", "ledger_deployment"],
			["rb_family", "ledger_families"],
			["rb_binding", "ledger_bindings"],
			["rolebook_control_tenant_writer_barrier", "control_barrier"],
			["rolebook_control_hierarchy_admission", "control_admission"],
			["rolebook_control_hierarchy_tenant", "control_hierarchyTenant"],
			["rolebook_control_hierarchy_link", "control_link"],
			["rolebook_control_hierarchy_authority_semantics_v1", "control_authoritySemantics"],
			["rolebook_control_hierarchy_inventory", "control_inventory"],
			["rolebook_control_principal_generation", "control_principalGeneration"],
			["rolebook_control_policy_issuer", "control_policyIssuer"],
			["rolebook_control_admission_bootstrap", "control_admissionBootstrap"],
			["rolebook_control_control_receipt", "control_controlReceipt"],
			["rolebook_control_hierarchy_verifier_progress", "control_verifierProgress"],
			["rolebook_control_group_graph", "control_groupGraph"],
			["rolebook_control_group_node", "control_groupNode"],
			["rolebook_control_group_edge", "control_groupEdge"],
			["rolebook_control_group_repair", "control_groupRepair"],
		];
		for (const [table, role] of tables) {
			const db = await world(1);
			forceRow(db, table as string);
			expect(await label(db, inspector(1))).toBe(`state:${role}:-:state_nonempty:false`);
		}
		// The first state role in order wins; a later family table does not.
		const db = await world(1);
		forceRow(db, "rb_f00_rolebook_owner");
		forceRow(db, "rolebook_control_group_repair");
		forceRow(db, "rb_binding");
		expect(await label(db, inspector(1))).toBe("state:ledger_bindings:-:state_nonempty:false");
	});
});

describe("phase refusals and precedence", () => {
	test("schema: a source or ledger defect, the column name never reported", async () => {
		const db = await world();
		db.exec("DROP TABLE member");
		db.exec(
			`CREATE TABLE member (id TEXT NOT NULL PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, "secret column" TEXT)`,
		);
		expect(await label(db)).toBe("schema:source_membership:-:key_missing");
		const ledger = await world();
		ledger.exec(`ALTER TABLE rb_binding ADD COLUMN "Sensitive Name" TEXT`);
		expect(await label(ledger)).toBe("schema:ledger_bindings:-:column_unexpected");
		const missing = await world();
		missing.exec("DROP TABLE rb_family");
		expect(await label(missing)).toBe("schema:ledger_families:-:relation_missing");
	});

	test("structure, then registration, then the cache", async () => {
		const db = await world();
		db.exec(`DROP TABLE "rb_f01_rolebook_import_receipt"`);
		expect(await label(db)).toBe("structure:sharing_importReceipt:1:relation_missing");
		const registration = await world();
		registration.exec(
			`UPDATE rolebook_control_descriptor_profile SET profile_id = profile_id || ' ' WHERE 0`,
		);
		forceRow(registration, "rolebook_descriptor_hierarchy_binding");
		expect(await label(registration)).toBe(
			"registration:descriptor_hierarchy_binding:-:registration_mismatch",
		);
		// The structure refusal wins over a registration defect.
		registration.exec(`DROP TABLE "rb_f00_rolebook_owner"`);
		expect(await label(registration)).toBe("structure:sharing_owner:0:relation_missing");
	});

	test("the collation cache: every field, missing, NULL, oversized and invalid bytes", async () => {
		const cache = (db: Database, prefix = "rb_f01") =>
			(
				db
					.prepare(
						"SELECT collation_validation AS v FROM rolebook_sharing_descriptor_binding WHERE sharing_table_prefix = ?1",
					)
					.get(prefix) as { v: string }
			).v;
		const set = (db: Database, value: string | null, prefix = "rb_f01") =>
			db
				.prepare(
					"UPDATE rolebook_sharing_descriptor_binding SET collation_validation = ?1 WHERE sharing_table_prefix = ?2",
				)
				.run(value, prefix);
		const variants: [string, (value: string) => string | null][] = [
			["null", () => null],
			["version", (v) => JSON.stringify([1, ...JSON.parse(v).slice(1)])],
			["binding", (v) => JSON.stringify([2, `${JSON.parse(v)[1]}x`, ...JSON.parse(v).slice(2)])],
			["application", (v) => JSON.stringify([...JSON.parse(v).slice(0, 2), "x", JSON.parse(v)[3]])],
			[
				"swapped",
				(v) => {
					const [version, binding, application, sharing] = JSON.parse(v);
					const swapped = [...sharing.slice(0, 6), sharing[7], sharing[6]];
					return JSON.stringify([version, binding, application, swapped]);
				},
			],
			["whitespace", (v) => ` ${v}`],
			["pretty", (v) => JSON.stringify(JSON.parse(v), null, 1)],
			["trailing NUL", (v) => `${v}\0`],
		];
		for (const [name, change] of variants) {
			const db = await world();
			set(db, change(cache(db)));
			expect([name, await label(db)]).toEqual([
				name,
				`seed:sharing_descriptor_binding:1:${name === "null" ? "cache_incomplete" : "cache_mismatch"}`,
			]);
		}
		// A stale application definition and an oversized value.
		const stale = await world();
		stale.exec("ALTER TABLE f00s ADD COLUMN note TEXT");
		expect(await label(stale)).toBe("seed:sharing_descriptor_binding:0:cache_mismatch");
		const huge = await world();
		set(huge, `${cache(huge)}${" ".repeat(70_000)}`, "rb_f00");
		expect(await label(huge)).toBe("seed:sharing_descriptor_binding:0:cache_mismatch");
	});

	test("a cache forged for NOCASE DDL still fails structure", async () => {
		const db = await world(1);
		const ddl = (
			db
				.prepare("SELECT sql FROM main.sqlite_schema WHERE name = 'rb_f00_rolebook_member'")
				.get() as {
				sql: string;
			}
		).sql;
		db.exec(`DROP TABLE "rb_f00_rolebook_member"`);
		db.exec(ddl.replace("role TEXT NOT NULL", "role TEXT NOT NULL COLLATE NOCASE"));
		db.exec(
			`CREATE INDEX "rb_f00_rolebook_member_subject_idx" ON "rb_f00_rolebook_member" (tenant_id, subject_type, subject_id, resource_id)`,
		);
		expect(await label(db, inspector(1))).toBe("structure:sharing_member:0:collation_mismatch");
	});

	test("all six real extension migrations require complete corroboration", async () => {
		const config = { tablePrefix: "ext" };
		const migrations = [
			[
				createAccessChangeDeliveryMigrations({
					...config,
					resources: [descriptor("other") as never],
				}),
				"access_cursor_v1",
				"audit_table",
			],
			[createProtectedWriteMigrations(config), "outbox_v1", "receipt_id"],
			[createSqliteGovernanceMigrations(config), "governance_request", "governance_rule_id"],
			[createSqliteDelegationMigrations(config), "delegation_grant_v1", "root_id"],
			[createPolicyStoreMigrations(config), "policy_version", "document"],
			[createSqliteApprovalStoreMigrations(config), "approval_request", "subject_type"],
		] as const;
		for (const [steps, table, column] of migrations) {
			const db = await world(1);
			// Give the delivery trigger a separate audit target so it never changes the planned family.
			if (table === "access_cursor_v1")
				db.exec(
					"CREATE TABLE rb_other_rolebook_audit(tenant_id TEXT,resource_id TEXT,event_id TEXT,delivery_seq INTEGER)",
				);
			for (const step of steps) db.exec(step.sql);
			const result = await inspector(1).inspect(db);
			expect([table, result]).toStrictEqual([
				table,
				{
					catalogMatches: false,
					phase: "inventory",
					relation: null,
					familyIndex: null,
					reason: "unsupported_extension",
				},
			]);
			// The rest of a group stays a partial group; a lone table without its characteristic
			// column is an ordinary application table.
			const drift = `ALTER TABLE ext_${table} RENAME COLUMN ${column} TO unrelated`;
			db.exec(drift);
			expect([table, await label(db, inspector(1))]).toEqual([
				table,
				table === "approval_request" ? "match" : "inventory:-:-:boundary_unproven",
			]);
			db.close();
		}
	});

	test("inventory: unknown objects, extra families and controls, extensions, TEMP and attached", async () => {
		// Ordinary application tables and views are allowed.
		const unknown = await world(1);
		unknown.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
		expect(await label(unknown, inspector(1))).toBe("match");
		const view = await world(1);
		view.exec("CREATE VIEW v AS SELECT 1 AS one");
		expect(await label(view, inspector(1))).toBe("match");
		// Reserved names of any kind are not.
		for (const ddl of [
			"CREATE VIEW x_rolebook_owner AS SELECT 1 AS one",
			"CREATE TABLE rblm_notes (id TEXT)",
			"CREATE TABLE rb_f00_rolebook_extra (id TEXT)",
			"CREATE TABLE rolebook_control_other (id TEXT)",
		]) {
			const reserved = await world(1);
			reserved.exec(ddl);
			expect([ddl, await label(reserved, inspector(1))]).toEqual([
				ddl,
				"inventory:-:-:boundary_unproven",
			]);
		}
		const temp = await world(1);
		temp.exec("CREATE TEMP TABLE scratch (id TEXT)");
		expect(await label(temp, inspector(1))).toBe("inventory:-:-:boundary_unproven");
		const attached = await world(1);
		attached.exec(`ATTACH DATABASE ':memory:' AS aux`);
		expect(await label(attached, inspector(1))).toBe("inventory:-:-:boundary_unproven");
		// A second registered family the plan does not name.
		const extra = await world(2);
		expect(await label(extra, inspector(1))).toBe(
			"registration:sharing_descriptor_binding:-:registration_mismatch",
		);
		// An unregistered complete family (registries consistent): extra_family.
		const unregistered = await world(2);
		for (const table of [
			"rolebook_sharing_descriptor_binding",
			"rolebook_control_descriptor_profile",
			"rolebook_descriptor_hierarchy_binding",
		]) {
			const triggers = unregistered
				.prepare(
					"SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1",
				)
				.all(table) as { name: string; sql: string }[];
			for (const trigger of triggers) unregistered.exec(`DROP TRIGGER "${trigger.name}"`);
			unregistered.exec(`DELETE FROM ${table} WHERE sharing_table_prefix = 'rb_f01'`);
			for (const trigger of triggers) unregistered.exec(trigger.sql);
		}
		unregistered.exec(
			"UPDATE rolebook_sharing_descriptor_binding SET collation_validation = collation_validation",
		);
		expect(await label(unregistered, inspector(1))).toBe("inventory:-:-:extra_family");
		// Another control profile.
		const control = await world(1);
		control.exec(
			"CREATE TABLE other_descriptor_profile (sharing_table_prefix TEXT, profile_id TEXT); CREATE TABLE other_tenant_writer_barrier (tenant_id TEXT); CREATE TABLE other_hierarchy_admission (tenant_id TEXT)",
		);
		expect(await label(control, inspector(1))).toBe("inventory:-:-:extra_control");
		const legacy = await world(1);
		legacy.exec("CREATE TABLE rolebook_hierarchy_admission (tenant_id TEXT)");
		expect(await label(legacy, inspector(1))).toBe("inventory:-:-:extra_control");
		// A partial group stays unproven once a table carries its characteristic columns; a
		// lookalike name alone is an application table.
		const partial = await world(1);
		partial.exec(
			"CREATE TABLE other_descriptor_profile (sharing_table_prefix TEXT, profile_id TEXT)",
		);
		expect(await label(partial, inspector(1))).toBe("match");
		partial.exec(
			"ALTER TABLE other_descriptor_profile ADD COLUMN resource_type TEXT; ALTER TABLE other_descriptor_profile ADD COLUMN descriptor_binding TEXT",
		);
		expect(await label(partial, inspector(1))).toBe("inventory:-:-:boundary_unproven");
		// An extension group under an arbitrary prefix.
		const approval = await world(1);
		approval.exec(
			"CREATE TABLE app_approval_request (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, tenant TEXT, request_key TEXT, status TEXT, policy_id TEXT, document TEXT); CREATE INDEX app_approval_request_tenant_idx ON app_approval_request (tenant, seq DESC); CREATE INDEX app_approval_request_key_idx ON app_approval_request (request_key)",
		);
		expect(await label(approval, inspector(1))).toBe("match");
		approval.exec(
			"ALTER TABLE app_approval_request ADD COLUMN subject_type TEXT; ALTER TABLE app_approval_request ADD COLUMN subject_id TEXT; ALTER TABLE app_approval_request ADD COLUMN expires_at_ms INTEGER; ALTER TABLE app_approval_request ADD COLUMN grant_expires_at_ms INTEGER",
		);
		expect(await label(approval, inspector(1))).toBe("inventory:-:-:unsupported_extension");
		approval.exec("DROP INDEX app_approval_request_key_idx");
		expect(await label(approval, inspector(1))).toBe("inventory:-:-:boundary_unproven");
	});

	test("standalone: anchor-like names are never allowlisted", async () => {
		for (const ddl of [
			`CREATE TABLE rblm_deployment_anchor (id TEXT)`,
			`CREATE TABLE "rolebook_membership" (id TEXT)`,
		]) {
			const db = await world(1);
			db.exec(ddl);
			expect([ddl, await label(db, inspector(1))]).toEqual([
				ddl,
				"inventory:-:-:boundary_unproven",
			]);
		} // Only table-like objects are inventoried: an index on an accounted source table is not one.
		const db = await world(1);
		db.exec(`CREATE INDEX rblm_deployment_anchor_idx ON "user" (name)`);
		expect(await label(db, inspector(1))).toBe("match");
	});

	test("state comes last: a reserved table wins over a populated resource", async () => {
		const db = await world(1);
		db.exec(`INSERT INTO f00s (tenant_id, id, version) VALUES ('w1', 'r1', 1)`);
		db.exec("CREATE TABLE notes (id TEXT)");
		expect(await label(db, inspector(1))).toBe("state:resource:0:resource_rows_present:true");
		db.exec("CREATE TABLE notes_rolebook_owner (id TEXT)");
		expect(await label(db, inspector(1))).toBe("inventory:-:-:boundary_unproven");
	});
});

describe("ownership, composition and configuration", () => {
	test("each data read names a re-quoted verified main identity; no statement escapes", async () => {
		const db = await world(1);
		const statements: string[] = [];
		const plan = planCatalogInspection(captureBinding(options(1), sqlite));
		db.exec("BEGIN IMMEDIATE");
		const composed = await plan.compose.verifySqlite(async (sql, values) => {
			statements.push(sql);
			const statement = db.prepare(sql);
			try {
				return statement.all(...(values as never[])) as Row[];
			} finally {
				statement.finalize();
			}
		}, []);
		expect(db.inTransaction).toBe(true);
		db.exec("ROLLBACK");
		expect(composed.observed).toBe(true);
		if (!composed.observed) return;
		expect(composed.resourceRows).toBe(false);
		expect(composed.deploymentPresent).toBe(false);
		expect(Object.isFrozen(composed.verified)).toBe(true);
		expect(composed.verified.length).toBe(5 + 9 + 18);
		const reads = statements.filter((sql) => /FROM main\."/.test(sql));
		expect(reads.length).toBeGreaterThan(0);
		for (const sql of statements.filter((text) => text.includes("rb_present")))
			expect(sql).toMatch(/^SELECT 1 AS rb_present FROM main\."[^"]+" LIMIT 1$/);
		expect(statements.filter((sql) => sql.includes("rb_present")).length).toBe(9 + 18);
	});

	test("compose with prior identities: accounted in the census; malformed prior throws", async () => {
		const db = await world(1);
		db.exec("CREATE TABLE rblm_anchor (id TEXT)");
		const plan = planCatalogInspection(captureBinding(options(1), sqlite));
		const query = async (sql: string, values: readonly string[]) => {
			const statement = db.prepare(sql);
			try {
				return statement.all(...(values as never[])) as Row[];
			} finally {
				statement.finalize();
			}
		};
		db.exec("BEGIN IMMEDIATE");
		try {
			const standalone = await plan.compose.verifySqlite(query, []);
			expect(standalone.observed ? "observed" : standalone.refusal.reason).toBe(
				"boundary_unproven",
			);
			const anchored = await plan.compose.verifySqlite(query, [
				{ schema: "main", name: "rblm_anchor", oid: null },
			]);
			expect(anchored.observed).toBe(true);
			await expect(
				plan.compose.verifySqlite(query, [{ schema: "main", name: "x", oid: "1" }]),
			).rejects.toThrow(ConsistencyUnavailableError);
			await expect(
				plan.compose.verifySqlite(query, [{ schema: "temp", name: "x", oid: null }]),
			).rejects.toThrow(ConsistencyUnavailableError);
			await expect(
				plan.compose.verifySqlite(query, [{ schema: "main", name: "f00s", oid: null }]),
			).rejects.toThrow(ConsistencyUnavailableError);
			await expect(plan.compose.verifySqlite(query, "nope" as never)).rejects.toThrow(
				ConsistencyUnavailableError,
			);
			expect(db.inTransaction).toBe(true);
		} finally {
			db.exec("ROLLBACK");
		}
	});

	test("malformed evidence in the cache and state reads throws", async () => {
		const db = await world(1);
		const plan = planCatalogInspection(captureBinding(options(1), sqlite));
		const rewrites: [string, (sql: string, rows: Row[]) => Row[]][] = [
			["present", (sql, rows) => (sql.includes("rb_present") ? [{ rb_present: 2 }] : rows)],
			[
				"two present",
				(sql, rows) => (sql.includes("rb_present") ? [{ rb_present: 1 }, { rb_present: 1 }] : rows),
			],
			[
				"duplicate cache",
				(sql, rows) =>
					sql.includes("collation_validation") && sql.includes("LIMIT 2")
						? [...rows, ...rows]
						: rows,
			],
		];
		for (const [name, rewrite] of rewrites) {
			db.exec("BEGIN IMMEDIATE");
			try {
				const query = async (sql: string, values: readonly string[]) => {
					const statement = db.prepare(sql);
					try {
						return rewrite(sql, statement.all(...(values as never[])) as Row[]);
					} finally {
						statement.finalize();
					}
				};
				await expect([name, plan.compose.verifySqlite(query, [])][1]).rejects.toThrow(
					ConsistencyUnavailableError,
				);
			} finally {
				db.exec("ROLLBACK");
			}
		}
	});

	test("the owner finalizes every statement, discards uncertain rollbacks and preserves the first error", async () => {
		for (const mode of [
			"success",
			"refusal",
			"statement",
			"lost rollback",
			"both",
			"sparse",
			"inherited",
		]) {
			const db = await world(1);
			if (mode === "refusal") db.exec("CREATE TABLE outside_rolebook_owner(id TEXT)");
			let prepared = 0,
				finalized = 0,
				closed = 0,
				rollbacks = 0;
			const first = new Error("state read failed");
			const wrapper: InspectionSqliteDatabase = {
				get inTransaction() {
					return db.inTransaction;
				},
				prepare(sql) {
					const stmt = db.prepare(sql);
					prepared++;
					return {
						all(...values) {
							if (mode === "inherited" && sql.includes("rb_present")) {
								const proto = Object.create(Array.prototype);
								proto[0] = { rb_present: 1 };
								return Object.setPrototypeOf(new Array(1), proto);
							}
							if (mode === "sparse" && sql === "PRAGMA database_list") {
								const sparse: Row[] = [];
								sparse.length = 1;
								return sparse;
							}
							if (sql === "ROLLBACK") {
								rollbacks++;
								if (mode === "lost rollback") return [];
								if (mode === "both") throw new Error("cleanup failed");
							}
							if (sql.includes("rb_present") && (mode === "statement" || mode === "both"))
								throw first;
							return stmt.all(...values);
						},
						finalize() {
							finalized++;
							stmt.finalize();
							if (mode === "both" && sql.includes("rb_present"))
								throw new Error("finalization failed");
						},
					};
				},
				close() {
					closed++;
					db.close(true);
				},
			};
			const run = inspector(1).inspect(wrapper);
			if (mode === "statement" || mode === "both") await expect(run).rejects.toBe(first);
			else if (mode === "lost rollback" || mode === "sparse" || mode === "inherited") {
				await expect(run).rejects.toThrow(ConsistencyUnavailableError);
				await expect(run).rejects.toMatchObject({ reason: "dependency_unavailable" });
			} else expect((await run).catalogMatches).toBe(mode === "success");
			expect(prepared).toBeGreaterThan(0);
			expect(prepared).toBe(finalized);
			expect(rollbacks).toBe(1);
			if (mode === "both" || mode === "lost rollback") {
				expect(closed).toBe(1);
				await expect(inspector(1).inspect(wrapper)).rejects.toThrow(ConsistencyUnavailableError);
			} else {
				expect(closed).toBe(0);
				expect(db.inTransaction).toBe(false);
				db.close();
			}
		}
	});

	test("an open transaction, query_only and a closed statement function", async () => {
		const db = await world(1);
		db.exec("BEGIN");
		await expect(inspector(1).inspect(db as never)).rejects.toThrow(ConsistencyUnavailableError);
		db.exec("ROLLBACK");
		db.exec("PRAGMA query_only = 1");
		// SQLite itself refuses BEGIN IMMEDIATE here; the owner's own check stands behind it.
		await expect(inspector(1).inspect(db as never)).rejects.toThrow(
			/readonly|unsupported_isolation/,
		);
		expect(db.inTransaction).toBe(false);
		db.exec("PRAGMA query_only = 0");
		await expect(inspector(1).inspect({} as never)).rejects.toThrow(TypeError);
		expect(await label(db, inspector(1))).toBe("match");
	});

	test("construction: captured once, frozen, configuration errors before any connection", () => {
		const input = options(1);
		const built = createMembershipCatalogInspector(input, sqlite);
		expect(Object.isFrozen(built)).toBe(true);
		expect(Reflect.ownKeys(built).sort()).toEqual(["dialect", "inspect", "mode"]);
		expect(built.dialect).toBe("sqlite");
		expect(built.mode).toBe("membership-table");
		expect(() => createMembershipCatalogInspector({ ...input, extra: 1 }, sqlite)).toThrow();
		expect(callbacks).toEqual([]);
	});
});
