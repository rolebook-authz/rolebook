import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	type PostgresResourceDescriptor,
} from "../src/index.js";

const resource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }),
} as const;

async function initialize(database: PGlite): Promise<void> {
	await database.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE TABLE app.invoice (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
	for (const migration of createResourceSharingMigrations(resource)) {
		await database.exec(migration.sql);
	}
	await database.exec(`
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'resource', '1');
INSERT INTO project_rolebook_owner VALUES ('tenant', 'resource', 'user', 'owner', now(), 'user', 'owner');
INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
VALUES ('event', 'tenant', 'resource', 'user', 'owner', 'resource.initialized', now(), 'initialize');`);
}

async function rollback(
	database: PGlite,
	descriptor: PostgresResourceDescriptor = resource,
	dropAudit = false,
): Promise<void> {
	// Execute each ordered step separately to verify that rejection precedes every DROP.
	for (const migration of createResourceSharingRollbackMigrations(descriptor, { dropAudit })) {
		await database.exec(migration.sql);
	}
}

async function expectSharingPreserved(database: PGlite): Promise<void> {
	expect(await database.query(`SELECT subject_id FROM project_rolebook_owner`)).toMatchObject({
		rows: [{ subject_id: "owner" }],
	});
	expect(await database.query(`SELECT event_id FROM project_rolebook_audit`)).toMatchObject({
		rows: [{ event_id: "event" }],
	});
	expect(
		await database.query(`SELECT to_regclass('project_rolebook_lifecycle') AS lifecycle`),
	).toMatchObject({ rows: [{ lifecycle: "project_rolebook_lifecycle" }] });
}

describe("PostgreSQL rollback descriptor ownership", () => {
	test("rejects a colliding descriptor before dropping another resource's sharing state", async () => {
		const database = new PGlite();
		try {
			await initialize(database);
			for (const mismatched of [
				{ ...resource, table: ["app", "invoice"] },
				{ ...resource, resourceType: "invoice" },
				{ ...resource, resourceVersionColumn: "other_version" },
			]) {
				await expect(rollback(database, mismatched, true)).rejects.toThrow(
					"rollback prefix is bound to another concrete descriptor",
				);
				await expectSharingPreserved(database);
			}
		} finally {
			await database.close();
		}
	});

	for (const missing of ["row", "table"] as const) {
		test(`rejects surviving sharing state when its descriptor ${missing} is missing`, async () => {
			const database = new PGlite();
			try {
				await initialize(database);
				await database.exec(
					missing === "row"
						? "DELETE FROM rolebook_sharing_descriptor_binding"
						: "DROP TABLE rolebook_sharing_descriptor_binding",
				);
				await expect(rollback(database, resource, true)).rejects.toThrow(
					"rollback requires its exact descriptor binding",
				);
				await expectSharingPreserved(database);
			} finally {
				await database.close();
			}
		});
	}

	test("allows exact-descriptor reruns and reapplication while retaining audit history", async () => {
		const database = new PGlite();
		try {
			await initialize(database);
			await rollback(database);
			await rollback(database);
			expect(await database.query("SELECT event_id FROM project_rolebook_audit")).toMatchObject({
				rows: [{ event_id: "event" }],
			});
			for (const migration of createResourceSharingMigrations(resource)) {
				await database.exec(migration.sql);
			}
			await rollback(database, resource, true);
			await rollback(database, resource, true);
			expect(
				await database.query("SELECT to_regclass('project_rolebook_audit') AS audit"),
			).toMatchObject({ rows: [{ audit: null }] });
			expect(
				await database.query(
					"SELECT sharing_table_prefix FROM rolebook_sharing_descriptor_binding",
				),
			).toMatchObject({ rows: [{ sharing_table_prefix: "project" }] });
		} finally {
			await database.close();
		}
	});

	test("upgrades retained audit history on reapplication without attributing it to a new owner", async () => {
		for (const legacy of [false, true]) {
			const database = new PGlite();
			try {
				await initialize(database);
				await database.exec(
					legacy
						? // History retained from a release before incarnations existed.
							`DROP INDEX project_rolebook_audit_incarnation_idx;
ALTER TABLE project_rolebook_audit DROP COLUMN incarnation_id;`
						: "UPDATE project_rolebook_audit SET incarnation_id = (SELECT incarnation_id FROM project_rolebook_owner)",
				);
				const before = await database.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner",
				);
				await rollback(database);
				for (const migration of createResourceSharingMigrations(resource)) {
					await database.exec(migration.sql);
				}
				await database.exec(
					"INSERT INTO project_rolebook_owner VALUES ('tenant', 'resource', 'user', 'owner', now(), 'user', 'owner')",
				);
				const after = await database.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner",
				);
				expect(after.rows[0]?.incarnation_id).not.toBe(before.rows[0]?.incarnation_id);
				// The retained row keeps its own stamp (none for legacy history): it is never listed for
				// the owner written after reapplication.
				expect(
					await database.query("SELECT event_id, incarnation_id FROM project_rolebook_audit"),
				).toMatchObject({
					rows: [
						{
							event_id: "event",
							incarnation_id: legacy ? null : (before.rows[0]?.incarnation_id as string),
						},
					],
				});
				expect(
					await database.query(
						"SELECT to_regclass('project_rolebook_audit_incarnation_idx')::text AS index",
					),
				).toMatchObject({ rows: [{ index: "project_rolebook_audit_incarnation_idx" }] });
			} finally {
				await database.close();
			}
		}
	});

	test("keeps rollback of an absent sharing family idempotent", async () => {
		const database = new PGlite();
		try {
			await rollback(database);
			await rollback(database);
			expect(
				await database.query(
					"SELECT to_regclass('rolebook_sharing_descriptor_binding') AS binding",
				),
			).toMatchObject({ rows: [{ binding: null }] });
		} finally {
			await database.close();
		}
	});
});
