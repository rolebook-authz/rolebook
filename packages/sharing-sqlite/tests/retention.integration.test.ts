import { describe, expect, test } from "bun:test";
import { RetentionSchemaError } from "@rolebook/sharing";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	bunExecutor,
	memoryDatabase,
	resource,
} from "./support.js";

/* The idempotency created_at upgrade and the adapter-specific edges of pruneSettledRecords. */

const DAY = 86_400_000;

async function migrated(clockAt?: number) {
	const database = memoryDatabase();
	applyStatements(database, APPLICATION_SCHEMA);
	const executor = bunExecutor(database);
	await applyResourceSharingMigrations(executor, resource);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
		...(clockAt === undefined ? {} : { clock: { now: () => new Date(clockAt) } }),
	});
	return { database, executor, adapter };
}

function insertIdempotency(
	database: ReturnType<typeof memoryDatabase>,
	key: string,
	createdAt: number | null,
) {
	database.run(
		`INSERT OR IGNORE INTO project (workspace_id, id, version, visibility) VALUES ('workspace-a', 'project-a', '1', 'private')`,
	);
	database.run(
		`INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, created_at)
VALUES ('workspace-a', 'project-a', ?, 'fingerprint', 1, ?)`,
		[key, createdAt],
	);
}

function keys(database: ReturnType<typeof memoryDatabase>) {
	return database
		.query<{ key: string; created_at: number | null }, []>(
			"SELECT idempotency_key AS key, created_at FROM project_rolebook_idempotency ORDER BY idempotency_key",
		)
		.all();
}

describe("idempotency created_at migration", () => {
	test("a fresh install has a nullable INTEGER created_at behind both prune indexes", async () => {
		const { database } = await migrated();
		expect(
			database
				.query(
					"SELECT type, \"notnull\" AS not_null FROM pragma_table_info('project_rolebook_idempotency') WHERE name = 'created_at'",
				)
				.all(),
		).toEqual([{ type: "INTEGER", not_null: 0 }]);
		expect(
			database
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_rolebook_idempotency' AND name LIKE '%_idx' ORDER BY name",
				)
				.all(),
		).toEqual([
			{ name: "project_rolebook_idempotency_created_idx" },
			{ name: "project_rolebook_idempotency_tenant_idx" },
		]);
	});

	test("an upgrade adds the column and stamps existing rows with the migration instant", async () => {
		const { database, executor } = await migrated();
		database.run("DROP INDEX project_rolebook_idempotency_created_idx");
		database.run("DROP INDEX project_rolebook_idempotency_tenant_idx");
		database.run("ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at");
		database.run(
			`INSERT INTO project (workspace_id, id, version, visibility) VALUES ('workspace-a', 'project-a', '1', 'private')`,
		);
		database.run(
			`INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision)
VALUES ('workspace-a', 'project-a', 'legacy', 'fingerprint', 1)`,
		);
		const before = Date.now();
		await applyResourceSharingMigrations(executor, resource);
		const after = Date.now();
		const [legacy] = keys(database);
		expect(legacy?.created_at).toBeGreaterThanOrEqual(before);
		expect(legacy?.created_at).toBeLessThanOrEqual(after);
		// A rerun keeps the stamp and stamps a row an older instance wrote without one.
		insertIdempotency(database, "rolling", null);
		await applyResourceSharingMigrations(executor, resource);
		const rows = keys(database);
		expect(rows.find((row) => row.key === "legacy")?.created_at).toBe(legacy?.created_at ?? -1);
		expect(rows.find((row) => row.key === "rolling")?.created_at).toEqual(expect.any(Number));
	});

	test("a stamped row is safe by the process clock, but not from a test clock set ahead of it", async () => {
		const { database, executor } = await migrated();
		insertIdempotency(database, "stamped", null);
		await applyResourceSharingMigrations(executor, resource);
		const request = {
			scope: { allTenants: true },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 10,
		} as const;
		const real = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
		});
		expect((await real.pruneSettledRecords(request)).deleted.idempotency).toBe(0);
		const ahead = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
			clock: { now: () => new Date(Date.now() + 2 * DAY) },
		});
		expect((await ahead.pruneSettledRecords(request)).deleted.idempotency).toBe(1);
	});
});

describe("SQLite pruneSettledRecords", () => {
	test("never prunes an idempotency row that has no created_at yet", async () => {
		const now = Date.UTC(2030, 0, 1);
		const { database, adapter } = await migrated(now);
		insertIdempotency(database, "old", now - 10 * DAY);
		insertIdempotency(database, "unstamped", null);
		insertIdempotency(database, "young", now - DAY / 2);
		const result = await adapter.pruneSettledRecords({
			scope: { tenantId: "workspace-a" },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 10,
		});
		expect(result).toEqual({
			deleted: { idempotency: 1, invitations: 0 },
			exhausted: true,
			cutoffs: { idempotency: new Date(now - DAY) },
		});
		expect(keys(database).map((row) => row.key)).toEqual(["unstamped", "young"]);
	});

	test("refuses idempotency pruning when created_at is declared TEXT, before deleting a zero-age row", async () => {
		// The clock is the inserted row's own instant, so the row is zero-age and must survive a
		// 24-hour retention. As TEXT its stored '1000000000000' would instead compare
		// lexicographically against the 12-digit integer cutoff TEXT affinity makes of it.
		const now = 1_000_000_000_000;
		const { database, adapter } = await migrated(now);
		database.run("DROP INDEX project_rolebook_idempotency_created_idx");
		database.run("DROP INDEX project_rolebook_idempotency_tenant_idx");
		database.run("ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at");
		database.run("ALTER TABLE project_rolebook_idempotency ADD COLUMN created_at TEXT");
		database.run(
			"CREATE INDEX project_rolebook_idempotency_created_idx ON project_rolebook_idempotency (created_at)",
		);
		database.run(
			"CREATE INDEX project_rolebook_idempotency_tenant_idx ON project_rolebook_idempotency (tenant_id, created_at)",
		);
		expect(
			database
				.query(
					"SELECT type FROM pragma_table_info('project_rolebook_idempotency') WHERE name = 'created_at'",
				)
				.all(),
		).toEqual([{ type: "TEXT" }]);
		insertIdempotency(database, "fresh", now);
		insertIdempotency(database, "unstamped", null);
		const refused = adapter.pruneSettledRecords({
			scope: { allTenants: true },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 10,
		});
		await expect(refused).rejects.toBeInstanceOf(RetentionSchemaError);
		await expect(refused).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
		expect(keys(database).map((row) => row.key)).toEqual(["fresh", "unstamped"]);
	});

	test("deletes oldest first within the limit", async () => {
		const now = Date.UTC(2030, 0, 1);
		const { database, adapter } = await migrated(now);
		// Key order is the reverse of age, so ordering by key instead of created_at fails.
		insertIdempotency(database, "a", now - 3 * DAY);
		insertIdempotency(database, "c", now - 5 * DAY);
		insertIdempotency(database, "b", now - 4 * DAY);
		const request = {
			scope: { allTenants: true },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 2,
		} as const;
		expect(await adapter.pruneSettledRecords(request)).toMatchObject({
			deleted: { idempotency: 2 },
			exhausted: false,
		});
		expect(keys(database).map((row) => row.key)).toEqual(["a"]);
		expect(await adapter.pruneSettledRecords(request)).toMatchObject({
			deleted: { idempotency: 1 },
			exhausted: true,
		});
	});

	test("deletes the oldest invitations first within the limit", async () => {
		const now = Date.UTC(2030, 0, 1);
		const { database, adapter } = await migrated(now);
		database.run(
			`INSERT INTO project (workspace_id, id, version, visibility) VALUES ('workspace-a', 'project-a', '1', 'private')`,
		);
		// All lapsed; key order is the reverse of creation order.
		for (const [id, createdDaysAgo] of [
			["a", 3],
			["c", 5],
			["b", 4],
		] as const) {
			database.run(
				`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('workspace-a', 'project-a', ?, 'invitee@example.test', 'viewer', 'digest', ?, ?, 'user', 'owner')`,
				[id, now - 2 * DAY, now - createdDaysAgo * DAY],
			);
		}
		expect(
			await adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 2,
			}),
		).toMatchObject({ deleted: { idempotency: 0, invitations: 2 }, exhausted: false });
		expect(
			database
				.query<{ id: string }, []>("SELECT invitation_id AS id FROM project_rolebook_invitation")
				.all()
				.map((row) => row.id),
		).toEqual(["a"]);
	});

	test("refuses idempotency pruning on a schema without created_at, before deleting anything", async () => {
		const now = Date.UTC(2030, 0, 1);
		const { database, adapter } = await migrated(now);
		database.run("DROP INDEX project_rolebook_idempotency_created_idx");
		database.run("DROP INDEX project_rolebook_idempotency_tenant_idx");
		database.run("ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at");
		database.run(
			`INSERT INTO project (workspace_id, id, version, visibility) VALUES ('workspace-a', 'project-a', '1', 'private')`,
		);
		database.run(
			`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('workspace-a', 'project-a', 'lapsed', 'invitee@example.test', 'viewer', 'digest', ?, ?, 'user', 'owner')`,
			[now - 10 * DAY, now - 11 * DAY],
		);
		// The default call: both kinds at their defaults, so the idempotency check must run.
		const refused = adapter.pruneSettledRecords({
			scope: { allTenants: true },
			limit: 10,
		});
		await expect(refused).rejects.toBeInstanceOf(RetentionSchemaError);
		await expect(refused).rejects.not.toBeInstanceOf(RangeError);
		await expect(refused).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
		await expect(refused).rejects.toThrow("applyResourceSharingMigrations()");
		const lapsed = () =>
			adapter.readInvitation({
				tenantId: "workspace-a",
				resourceId: "project-a",
				invitationId: "lapsed",
			});
		expect(await lapsed()).toBeDefined();
		// Invitation pruning alone does not need the column.
		expect(
			await adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).toMatchObject({ deleted: { invitations: 1 }, exhausted: true });
		expect(await lapsed()).toBeUndefined();
	});

	test("deletes by primary key, so a column named rowid cannot widen a batch across tenants", async () => {
		const now = Date.UTC(2030, 0, 1);
		const { database, adapter } = await migrated(now);
		// Validation accepts extra columns; one named rowid shadows SQLite's rowid in every query.
		database.run('ALTER TABLE project_rolebook_idempotency ADD COLUMN "rowid" INTEGER');
		database.run('ALTER TABLE project_rolebook_invitation ADD COLUMN "rowid" INTEGER');
		for (const tenant of ["workspace-a", "workspace-b"]) {
			database.run(
				`INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, 'project-a', '1', 'private')`,
				[tenant],
			);
			for (const [key, daysAgo] of [
				["old", 5],
				["older", 6],
				["oldest", 7],
			] as const) {
				database.run(
					`INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, created_at, "rowid")
VALUES (?, 'project-a', ?, 'fingerprint', 1, ?, 1)`,
					[tenant, key, now - daysAgo * DAY],
				);
				database.run(
					`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id, "rowid")
VALUES (?, 'project-a', ?, 'invitee@example.test', 'viewer', 'digest', ?, ?, 'user', 'owner', 1)`,
					[tenant, key, now - 2 * DAY, now - daysAgo * DAY],
				);
			}
		}
		expect(
			await adapter.pruneSettledRecords({
				scope: { tenantId: "workspace-a" },
				kinds: ["idempotency", "invitations"],
				idempotencyRetentionMs: DAY,
				invitationRetentionMs: DAY,
				limit: 2,
			}),
		).toMatchObject({ deleted: { idempotency: 2, invitations: 2 }, exhausted: false });
		const left = (table: string, key: string) =>
			database
				.query<{ row: string }, []>(
					`SELECT tenant_id || '/' || ${key} AS row FROM ${table} ORDER BY tenant_id, ${key}`,
				)
				.all()
				.map((row) => row.row);
		const expected = [
			"workspace-a/old",
			"workspace-b/old",
			"workspace-b/older",
			"workspace-b/oldest",
		];
		expect(left("project_rolebook_idempotency", "idempotency_key")).toEqual(expected);
		expect(left("project_rolebook_invitation", "invitation_id")).toEqual(expected);
	});

	for (const [label, tenantFilter, index] of [
		["an all-tenants", "", "project_rolebook_idempotency_created_idx"],
		[
			"a tenant-scoped",
			" AND tenant_id = 'workspace-a'",
			"project_rolebook_idempotency_tenant_idx",
		],
	] as const) {
		test(`${label} idempotency batch walks its index without sorting`, async () => {
			const { database } = await migrated();
			for (const analyzed of [false, true]) {
				if (analyzed) database.run("ANALYZE");
				const plan = database
					.query<{ detail: string }, []>(
						`EXPLAIN QUERY PLAN SELECT tenant_id, resource_id, idempotency_key FROM project_rolebook_idempotency
WHERE (created_at < 0)${tenantFilter} ORDER BY created_at LIMIT 10`,
					)
					.all()
					.map((row) => row.detail)
					.join("\n");
				expect(plan).toContain(`USING INDEX ${index} `);
				expect(plan).not.toContain("TEMP B-TREE");
			}
		});
	}

	for (const index of [
		"project_rolebook_idempotency_created_idx",
		"project_rolebook_idempotency_tenant_idx",
	]) {
		test(`refuses idempotency pruning while ${index} is missing or misshapen`, async () => {
			const now = Date.UTC(2030, 0, 1);
			const { database, adapter } = await migrated(now);
			insertIdempotency(database, "old", now - 10 * DAY);
			const request = {
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			} as const;
			database.run(`DROP INDEX ${index}`);
			await expect(adapter.pruneSettledRecords(request)).rejects.toBeInstanceOf(
				RetentionSchemaError,
			);
			database.run(`CREATE INDEX ${index} ON project_rolebook_idempotency (idempotency_key)`);
			await expect(adapter.pruneSettledRecords(request)).rejects.toBeInstanceOf(
				RetentionSchemaError,
			);
			expect(keys(database).map((row) => row.key)).toEqual(["old"]);
		});
	}

	test("uses the process clock when none is configured", async () => {
		const { adapter } = await migrated();
		const before = Date.now();
		const result = await adapter.pruneSettledRecords({
			scope: { allTenants: true },
			kinds: ["invitations"],
			invitationRetentionMs: DAY,
			limit: 1,
		});
		const after = Date.now();
		const cutoff = (result.cutoffs.invitations?.getTime() ?? Number.NaN) + DAY;
		expect(cutoff).toBeGreaterThanOrEqual(before);
		expect(cutoff).toBeLessThanOrEqual(after);
	});
});
