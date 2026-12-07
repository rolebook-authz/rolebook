import { afterAll, describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresHierarchyStore } from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * `countRoleUsage` on PostgreSQL (PGlite, and the real server when ROLEBOOK_POSTGRES_TEST_URL is
 * set): live memberships and open invitations per role label, counted in one tenant only.
 */

interface Database {
	readonly executor: ParameterizedSqlExecutor;
	exec(sql: string): Promise<void>;
	readonly schema: string;
}

function pgliteQueryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

const pglites: PGlite[] = [];

async function openPglite(): Promise<Database> {
	// Retire finished databases so the WASM heaps do not accumulate.
	await Promise.all(pglites.splice(0).map((database) => database.close()));
	const database = new PGlite();
	pglites.push(database);
	const transaction: ParameterizedSqlExecutor["transaction"] = async (_options, operation) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			return operation(
				asSerializablePostgresTransaction(
					pgliteQueryExecutor(current, async () => {
						throw new Error("Nested transactions are not supported by the test executor");
					}),
				),
			);
		});
	await database.exec("CREATE SCHEMA app");
	return {
		executor: pgliteQueryExecutor(database, transaction),
		exec: async (sql) => {
			await database.exec(sql);
		},
		schema: "app",
	};
}

const pools: Pool[] = [];
const schemas: string[] = [];

async function openServer(): Promise<Database> {
	const schema = `rb33_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	pools.push(pool);
	schemas.push(schema);
	const executor = createPgExecutor(pool);
	await executor.query(`CREATE SCHEMA ${schema}`);
	return {
		executor,
		exec: async (sql) => {
			await pool.query(sql);
		},
		schema,
	};
}

afterAll(async () => {
	await Promise.all(pglites.splice(0).map((database) => database.close()));
	try {
		if (schemas.length > 0 && pools[0])
			await pools[0].query(`DROP SCHEMA IF EXISTS ${schemas.join(", ")} CASCADE`);
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

afterAll(async () => {
	await Promise.all(pglites.splice(0).map((database) => database.close()));
	try {
		if (schemas.length > 0 && pools[0])
			await pools[0].query(`DROP SCHEMA IF EXISTS ${schemas.join(", ")} CASCADE`);
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

const NOW = new Date("2025-06-01T00:00:00.000Z");

async function usageFixture(open: () => Promise<Database>) {
	const database = await open();
	const s = `"${database.schema}"`;
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [database.schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }),
	};
	await database.executor.query(
		`CREATE TABLE ${s}.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(resource))
		await database.exec(migration.sql);
	const day = 24 * 60 * 60 * 1_000;
	const at = (offset: number) => new Date(NOW.getTime() + offset).toISOString();
	const rows: [string, string][] = [
		["tenant_a", "p1"],
		["tenant_a", "p2"],
		["tenant_b", "p1"],
	];
	for (const [tenant, id] of rows) {
		await database.executor.query(`INSERT INTO ${s}.project VALUES ($1, $2, '1')`, [tenant, id]);
		await database.executor.query(
			`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ($1, $2, 'user', 'owner', $3, 'user', 'owner')`,
			[tenant, id, at(-day)],
		);
	}
	const member = (tenant: string, id: string, subject: string, role: string, expires?: string) =>
		database.executor.query(
			`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ($1, $2, 'user', $3, $4, $5, 'user', 'owner', $6)`,
			[tenant, id, subject, role, at(-day), expires ?? null],
		);
	await member("tenant_a", "p1", "u1", "custom:reader");
	await member("tenant_a", "p2", "u1", "custom:reader");
	await member("tenant_a", "p2", "u2", "custom:reader", at(-1_000));
	await member("tenant_a", "p1", "u3", "viewer");
	await member("tenant_b", "p1", "u1", "custom:reader");
	const invitation = (
		id: string,
		tenant: string,
		role: string,
		expires: string,
		state: "open" | "consumed" | "revoked" = "open",
	) =>
		database.executor.query(
			`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id, consumed_at, consumed_by_type, consumed_by_id, revoked_at, revoked_by_type, revoked_by_id) VALUES ($1, 'p1', $2, 'user', 'invitee', $3, 'digest', $4, $5, 'user', 'owner', $6, $7, $7, $8, $9, $9)`,
			[
				tenant,
				id,
				role,
				expires,
				at(-day),
				state === "consumed" ? at(-1_000) : null,
				state === "consumed" ? "user" : null,
				state === "revoked" ? at(-1_000) : null,
				state === "revoked" ? "user" : null,
			],
		);
	await invitation("i1", "tenant_a", "custom:reader", at(day));
	await invitation("i2", "tenant_a", "custom:reader", at(-1_000));
	await invitation("i3", "tenant_a", "custom:reader", at(day), "consumed");
	await invitation("i4", "tenant_a", "custom:reader", at(day), "revoked");
	await invitation("i5", "tenant_b", "custom:reader", at(day));
	const adapter = createPostgresSharingAdapter({
		executor: database.executor,
		resource,
		clock: { now: () => new Date(NOW) },
		lockEligibleSubjects: async () => true,
	});
	return { adapter, database };
}

/** Enrolls `tenantId` in the fixture's hierarchy profile (its `project` family). */
async function enroll(database: Database, tenantId: string) {
	const profile = { schema: database.schema, prefix: "rolebook_control" };
	const policyStore = { schema: database.schema, tablePrefix: "rolebook" };
	// The policy store migrations are unqualified: run them in the fixture's schema.
	for (const migration of createPolicyStoreMigrations())
		await database.exec(`SET search_path TO "${database.schema}", public; ${migration.sql}`);
	for (const migration of createPolicyCatalogRegistrationMigrations({
		policyStore,
		profiles: [profile],
	}))
		await database.exec(migration.sql);
	return createPostgresHierarchyStore({
		executor: database.executor,
		profile,
		policyStore,
	}).enroll(
		hierarchyTypeGraph({
			tenant_admin: { actions: ["root_create"] },
			project: { actions: ["read"] },
		}),
		{
			tenantId,
			authorityEpoch: "epoch-1",
			configurationGeneration: "config-1",
			policyGeneration: "0",
			tenantRolesRevision: "0",
			enrolledTypes: ["project"],
			bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
		},
	);
}

const targets: [string, () => Promise<Database>][] = [["PGlite", openPglite]];
if (postgresTestUrl) targets.push(["PostgreSQL", openServer]);

for (const [name, open] of targets) {
	describe(`${name} countRoleUsage`, () => {
		test("counts live memberships and open invitations in the named tenant only", async () => {
			const { adapter } = await usageFixture(open);
			expect(
				await adapter.countRoleUsage?.({
					tenantId: "tenant_a",
					roles: ["custom:reader", "viewer", "custom:none", "custom:reader"],
				}),
			).toEqual([
				{ role: "custom:reader", memberships: 2, invitations: 1 },
				{ role: "viewer", memberships: 1, invitations: 0 },
				{ role: "custom:none", memberships: 0, invitations: 0 },
			]);
			expect(
				await adapter.countRoleUsage?.({ tenantId: "tenant_b", roles: ["custom:reader"] }),
			).toEqual([{ role: "custom:reader", memberships: 1, invitations: 1 }]);
			expect(await adapter.countRoleUsage?.({ tenantId: "tenant_c", roles: [] })).toEqual([]);
			// A tenant ID the column cannot hold has no rows: every label counts zero, no query runs.
			expect(
				await adapter.countRoleUsage?.({
					tenantId: "bad\u0000tenant",
					roles: ["viewer", "viewer"],
				}),
			).toEqual([{ role: "viewer", memberships: 0, invitations: 0 }]);
		}, 60_000);

		test("counts a hierarchy-enrolled tenant the same way as a flat one", async () => {
			const { adapter, database } = await usageFixture(open);
			expect(await enroll(database, "tenant_a")).toEqual({
				status: "enrolled",
				lifecycleGeneration: "1",
			});
			// Refused before the fix with `HIERARCHY_UNAVAILABLE` (`enrolled`).
			expect(
				await adapter.countRoleUsage?.({ tenantId: "tenant_a", roles: ["custom:reader"] }),
			).toEqual([{ role: "custom:reader", memberships: 2, invitations: 1 }]);
		}, 60_000);
	});
}
