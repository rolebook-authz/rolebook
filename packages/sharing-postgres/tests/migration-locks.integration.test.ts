import { afterAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	applyPostgresMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
	type SqlResult,
	type SqlRow,
} from "../src/index.js";

/*
 * Migrations run on every deploy, inside one transaction that holds every lock it takes until it
 * commits. On a schema that is already up to date, no step may take a lock that blocks the
 * application's reads or writes: `ACCESS EXCLUSIVE` (from `ALTER TABLE`) blocks both, and `SHARE`
 * (from `CREATE INDEX`) blocks writes. Row locks (`ROW SHARE`, `ROW EXCLUSIVE`) are ordinary DML.
 */

const BLOCKING = [
	"ShareUpdateExclusiveLock",
	"ShareLock",
	"ShareRowExclusiveLock",
	"ExclusiveLock",
	"AccessExclusiveLock",
];

const descriptor: PostgresResourceDescriptor = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	tenantSqlType: "text",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
};

const databases: PGlite[] = [];

afterAll(async () => {
	await Promise.all(databases.map((database) => database.close()));
});

async function migrated(steps: readonly { readonly name: string; readonly sql: string }[]) {
	const database = new PGlite();
	databases.push(database);
	await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
	for (const step of steps) await database.exec(step.sql);
	return database;
}

/** Each step's blocking locks when it runs again, in its own transaction, on the migrated schema. */
async function blockingLocksOnRerun(
	steps: readonly { readonly name: string; readonly sql: string }[],
) {
	const database = await migrated(steps);
	const found: string[] = [];
	for (const step of steps) {
		await database.exec("BEGIN");
		await database.exec(step.sql);
		const { rows } = await database.query<{ relation: string; mode: string }>(
			`SELECT c.relname AS relation, l.mode FROM pg_locks l
JOIN pg_class c ON c.oid = l.relation
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE l.granted AND l.pid = pg_backend_pid()
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND l.mode = ANY($1)
ORDER BY 1, 2`,
			[BLOCKING],
		);
		await database.exec("ROLLBACK");
		for (const row of rows) found.push(`${step.name}: ${row.relation} ${row.mode}`);
	}
	return found;
}

describe("migrations on an up-to-date schema", () => {
	test("resource sharing steps take no lock that blocks the application", async () => {
		expect(await blockingLocksOnRerun(createResourceSharingMigrations(descriptor))).toEqual([]);
	});

	test("policy store steps take no lock that blocks the application", async () => {
		expect(await blockingLocksOnRerun(createPolicyStoreMigrations())).toEqual([]);
	});

	test("an upgrade still adds what is missing", async () => {
		const steps = createResourceSharingMigrations(descriptor);
		const database = await migrated(steps);
		await database.exec(`ALTER TABLE app.project DROP COLUMN rolebook_sharing_revision;
DROP INDEX project_rolebook_member_subject_idx;
ALTER TABLE project_rolebook_member DROP COLUMN expires_at;
ALTER TABLE project_rolebook_lifecycle ALTER COLUMN idempotency_fingerprint DROP NOT NULL;
ALTER TABLE project_rolebook_owner ALTER COLUMN incarnation_id DROP DEFAULT;`);
		for (const step of steps) await database.exec(step.sql);
		const { rows } = await database.query<{ check: string; ok: boolean }>(
			`SELECT 'revision column' AS check, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'app.project'::regclass AND attname = 'rolebook_sharing_revision' AND NOT attisdropped) AS ok
UNION ALL SELECT 'member index', to_regclass('project_rolebook_member_subject_idx') IS NOT NULL
UNION ALL SELECT 'member expiry', EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'project_rolebook_member'::regclass AND attname = 'expires_at' AND NOT attisdropped)
UNION ALL SELECT 'lifecycle not null', (SELECT attnotnull FROM pg_attribute WHERE attrelid = 'project_rolebook_lifecycle'::regclass AND attname = 'idempotency_fingerprint')
UNION ALL SELECT 'incarnation default', (SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = 'project_rolebook_owner'::regclass AND a.attname = 'incarnation_id') IS NOT NULL`,
		);
		expect(rows).toEqual([
			{ check: "revision column", ok: true },
			{ check: "member index", ok: true },
			{ check: "member expiry", ok: true },
			{ check: "lifecycle not null", ok: true },
			{ check: "incarnation default", ok: true },
		]);
	});
});

describe("applyPostgresMigrations on PGlite", () => {
	test("installs and re-runs both lists step by step, leaving the session's lock_timeout alone", async () => {
		const database = new PGlite();
		databases.push(database);
		await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
		// A parameterless call is a simple query, as node-postgres sends it.
		const executor = {
			async query<TRow extends SqlRow = SqlRow>(sql: string): Promise<SqlResult<TRow>> {
				const results = await database.exec(sql);
				const last = results.at(-1);
				return { rows: (last?.rows ?? []) as TRow[], rowCount: last?.affectedRows ?? 0 };
			},
		};
		const steps = [
			...createPolicyStoreMigrations(),
			...createResourceSharingMigrations(descriptor),
		];
		await applyPostgresMigrations(executor, steps);
		await applyPostgresMigrations(executor, steps);
		const tables = await database.query<{ name: string }>(
			"SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
		);
		expect(tables.rows.map((row) => row.name)).toEqual([
			"project_rolebook_audit",
			"project_rolebook_idempotency",
			"project_rolebook_import_receipt",
			"project_rolebook_invitation",
			"project_rolebook_lifecycle",
			"project_rolebook_member",
			"project_rolebook_owner",
			"project_rolebook_revision_floor",
			"rolebook_access_delivery_origin",
			"rolebook_policy_activation",
			"rolebook_policy_active",
			"rolebook_policy_audit",
			// v3: the policy-owned header and hierarchy catalog beside the six policy relations.
			"rolebook_policy_catalog",
			"rolebook_policy_header",
			"rolebook_policy_version",
			"rolebook_sharing_descriptor_binding",
			"rolebook_tenant_role",
			"rolebook_tenant_role_revision",
		]);
		// R6 hierarchy control profile, installed by the resource migrations in the schema of the
		// descriptor's qualified table (never inferred from search_path).
		const control = await database.query<{ name: string }>(
			"SELECT tablename AS name FROM pg_tables WHERE schemaname = 'app' AND tablename LIKE 'rolebook\\_control\\_%' ORDER BY tablename",
		);
		expect(control.rows.map((row) => row.name)).toEqual([
			"rolebook_control_control_receipt",
			"rolebook_control_descriptor_profile",
			"rolebook_control_group_edge",
			"rolebook_control_group_graph",
			"rolebook_control_group_node",
			"rolebook_control_group_repair",
			"rolebook_control_hierarchy_admission",
			"rolebook_control_hierarchy_authority_semantics_v1",
			"rolebook_control_hierarchy_inventory",
			"rolebook_control_hierarchy_link",
			"rolebook_control_hierarchy_tenant",
			"rolebook_control_hierarchy_verifier_progress",
			"rolebook_control_policy_issuer",
			"rolebook_control_principal_generation",
			"rolebook_control_tenant_key_codec",
			"rolebook_control_tenant_writer_barrier",
		]);
		// Codec v3: a fresh flat profile installs its permanent header `unbound`.
		const header = await database.query<{ state: string; codec: string | null }>(
			"SELECT state, codec FROM app.rolebook_control_tenant_key_codec",
		);
		expect(header.rows).toEqual([{ state: "unbound", codec: null }]);
		const timeout = await database.query<{ timeout: string }>(
			"SELECT current_setting('lock_timeout') AS timeout",
		);
		expect(timeout.rows).toEqual([{ timeout: "0" }]);
	});
});
