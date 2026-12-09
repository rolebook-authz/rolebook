import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import {
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

test.skipIf(!postgresTestUrl)("real PG preview facts evidence classes", async () => {
	const schema = `preview_facts_${Math.floor(Math.random() * 1e9)}`;
	const resource = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {
				visibility: String(row.visibility),
			}),
	} as const;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 2,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const corrupt = { pattern: undefined as string | undefined };
	const base = createPgExecutor(pool);
	const wrap = (inner: ParameterizedSqlExecutor): ParameterizedSqlExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			const r = await inner.query<TRow>(sql, values);
			return corrupt.pattern && sql.includes(corrupt.pattern)
				? { rows: r.rows, rowCount: r.rowCount + 1 }
				: r;
		},
		transaction: (opts, op) =>
			inner.transaction(opts, async (tx) =>
				op(asSerializablePostgresTransaction(wrap(tx as ParameterizedSqlExecutor))),
			),
	});
	const executor = wrap(base);
	try {
		await pool.query(`CREATE SCHEMA ${schema}`);
		await pool.query(`SET search_path TO ${schema},pg_catalog`);
		await pool.query(`
CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
INSERT INTO project VALUES ('workspace','project','1','private')`);
		for (const m of createResourceSharingMigrations(resource)) await pool.query(m.sql);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
		});
		const owner = { type: "user", id: "owner" } as const;
		await adapter.initializeResource({
			tenantId: "workspace",
			resourceId: "project",
			owner,
			actor: owner,
			occurredAt: new Date("2025-01-01T00:00:00.000Z"),
		});
		const facts = () =>
			adapter.readCommandPreviewFacts?.({
				tenantId: "workspace",
				resourceId: "project",
				resourceVersion: "1",
				sharingRevision: "0",
				mutationKind: "changeRole",
				subject: { type: "user", id: "viewer" },
			});
		await expect(facts()).resolves.toMatchObject({
			resourceVersion: "1",
			membership: { stored: null, live: false },
		});
		corrupt.pattern = "project_rolebook_owner";
		await expect(facts()).resolves.toBeUndefined();
		corrupt.pattern = undefined;
		await pool.query(
			`UPDATE project_rolebook_owner SET subject_id='' WHERE tenant_id='workspace' AND resource_id='project'`,
		);
		await expect(facts()).resolves.toBeUndefined();
		await pool.query(`
DELETE FROM project_rolebook_owner WHERE tenant_id='workspace' AND resource_id='project';
DELETE FROM project WHERE workspace_id='workspace' AND id='project';
INSERT INTO project VALUES ('workspace','project','1','private')`);
		await expect(facts()).resolves.toBeNull();
	} finally {
		await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
		await pool.end();
	}
});
