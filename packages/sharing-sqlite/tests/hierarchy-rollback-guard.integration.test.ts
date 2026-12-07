/**
 * C0-4 (rollback guard): the SQLite hierarchy-control rollback refuses BEFORE any DROP while
 * any tenant has hierarchy admission or a sticky enrollment mark. SQLite `DROP TABLE` bypasses the
 * row-permanence triggers, so the guard cannot rely on them. An enrolled rollback keeps every
 * control relation; an empty or flat-only (no sticky mark) profile rolls back completely.
 * The generator is unexported, and no public generator path emits it.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	createHierarchyControlRollbackMigrations,
	HIERARCHY_CONTROL_PREFIX,
	hierarchyControlTables,
} from "../src/hierarchy-store.js";
import { createResourceSharingMigrations, type ParameterizedSqliteExecutor } from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	APPLICATION_SCHEMA,
	hierarchyFamily,
	registeredHierarchyStore,
	resource,
} from "./support.js";

const tables = hierarchyControlTables(HIERARCHY_CONTROL_PREFIX);
const CONTROL = [
	tables.groupEdge,
	tables.groupRepair,
	tables.groupNode,
	tables.groupGraph,
	tables.authoritySemantics,
	tables.controlReceipt,
	tables.verifierProgress,
	tables.policyIssuer,
	tables.admissionBootstrap,
	tables.principalGeneration,
	tables.link,
	tables.inventory,
	tables.hierarchyTenant,
	tables.admission,
	tables.barrier,
];
const graph = hierarchyTypeGraph({
	tenant_admin: { actions: ["root_create"] },
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
});

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function databaseFile() {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-rollback-guard-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	const families = [hierarchyFamily("folder"), hierarchyFamily("document")];
	for (const family of families) admin.run(family.schema);
	for (const descriptor of [resource, ...families.map((family) => family.descriptor)])
		for (const migration of createResourceSharingMigrations(descriptor)) admin.run(migration.sql);
	return { path, admin };
}

function open(driver: "bun" | "libsql" | "worker", path: string) {
	if (driver === "worker") {
		const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
		return {
			executor: executor as ParameterizedSqliteExecutor,
			close: async () => executor.close(),
		};
	}
	if (driver === "bun") {
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		return { executor: createBunSqliteExecutor(database), close: async () => database.close() };
	}
	const client = createClient({ url: `file:${path}` });
	return { executor: createLibsqlExecutor(client), close: async () => client.close() };
}

const controlTables = (admin: Database) =>
	(
		admin
			.query(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (SELECT value FROM json_each(?)) ORDER BY name`,
			)
			.all(JSON.stringify(CONTROL)) as { name: string }[]
	).map((row) => row.name);

/** Run the generated rollback list in order on one connection; the first failure stops it. */
async function rollback(
	executor: ParameterizedSqliteExecutor,
): Promise<{ ran: string[]; error?: unknown }> {
	const ran: string[] = [];
	for (const migration of createHierarchyControlRollbackMigrations({
		tablePrefix: HIERARCHY_CONTROL_PREFIX,
	})) {
		try {
			await executor.query(migration.sql);
		} catch (error) {
			return { ran, error };
		}
		ran.push(migration.name);
	}
	return { ran };
}

const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "admin-1" },
});

describe.each(["bun", "libsql", "worker"] as const)(
	"C0-4 SQLite hierarchy rollback guard (%s)",
	(driver) => {
		test("guard statements precede every DROP", () => {
			const names = createHierarchyControlRollbackMigrations({
				tablePrefix: HIERARCHY_CONTROL_PREFIX,
			}).map((migration) => migration.name);
			const firstDrop = names.findIndex((name) => name.endsWith(":rollback"));
			expect(names.indexOf(`hierarchy-control:${tables.admission}:rollback-guard`)).toBeLessThan(
				firstDrop,
			);
			expect(names.slice(firstDrop, firstDrop + CONTROL.length)).toEqual(
				CONTROL.map((table) => `hierarchy-control:${table}:rollback`),
			);
		});

		test("an enrolled profile refuses at the guard before any DROP; every control relation and row is kept", async () => {
			const { path, admin } = databaseFile();
			const connection = open(driver, path);
			try {
				const store = await registeredHierarchyStore({
					executor: connection.executor,
					tablePrefix: HIERARCHY_CONTROL_PREFIX,
				});
				await store.enroll(graph, enrollment("t1"));
				const rows = () => ({
					a: admin.query(`SELECT tenant_id, state FROM "${tables.admission}"`).all(),
					b: admin.query(`SELECT tenant_id, enrollment_lifecycle FROM "${tables.barrier}"`).all(),
				});
				const before = rows();
				expect(before.a).toEqual([{ tenant_id: "t1", state: "building" }]);
				const outcome = await rollback(connection.executor);
				expect(String(outcome.error)).toContain(
					"rolebook_hierarchy_rollback_refused_tenant_enrolled",
				);
				expect(outcome.ran).toEqual([`hierarchy-control:${tables.admission}:rollback-guard-table`]);
				expect(controlTables(admin)).toEqual([...CONTROL].sort());
				expect(rows()).toEqual(before);
			} finally {
				await connection.close();
				admin.close();
			}
		}, 30_000);

		test("a sticky enrollment mark alone (no admission row) also refuses", async () => {
			const { path, admin } = databaseFile();
			const connection = open(driver, path);
			try {
				// TEST SETUP: a barrier row carrying the sticky enrollment mark, no admission row.
				admin.run(
					`INSERT INTO "${tables.barrier}" (tenant_id, revision, enrollment_lifecycle) VALUES ('t2', 1, 1)`,
				);
				const outcome = await rollback(connection.executor);
				expect(String(outcome.error)).toContain(
					"rolebook_hierarchy_rollback_refused_tenant_enrolled",
				);
				expect(controlTables(admin)).toEqual([...CONTROL].sort());
			} finally {
				await connection.close();
				admin.close();
			}
		}, 30_000);

		test("an empty or flat-only profile rolls back completely, guard table included", async () => {
			for (const flat of [false, true]) {
				const { path, admin } = databaseFile();
				const connection = open(driver, path);
				try {
					// Flat writes leave barrier revisions without a sticky mark: no enrollment to protect.
					if (flat)
						admin.run(`INSERT INTO "${tables.barrier}" (tenant_id, revision) VALUES ('flat', 3)`);
					const outcome = await rollback(connection.executor);
					expect({ flat, error: outcome.error }).toEqual({ flat, error: undefined });
					expect(outcome.ran).toHaveLength(CONTROL.length + 3);
					expect(controlTables(admin)).toEqual([]);
					expect(
						await connection.executor.query(
							"SELECT name FROM temp.sqlite_master WHERE name = 'rolebook_hierarchy_rollback_guard'",
						),
					).toMatchObject({ rows: [] });
				} finally {
					await connection.close();
					admin.close();
				}
			}
		}, 30_000);
	},
);
