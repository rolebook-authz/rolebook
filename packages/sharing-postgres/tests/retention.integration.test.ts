import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import { type ApplyMutationRequest, RetentionSchemaError } from "@rolebook/sharing";
import {
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PostgresResourceDescriptor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createAdapterContext, recordIdempotency, replayActorDigest } from "../src/statements.js";

/* The idempotency created_at upgrade and the adapter-specific edges of pruneSettledRecords. */

const descriptor = (tenantSqlType: "text" | "uuid"): PostgresResourceDescriptor => ({
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	tenantSqlType,
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
});

function executor(database: PGlite): ParameterizedSqlExecutor {
	const run = async <TRow extends SqlRow = SqlRow>(
		sql: string,
		values: readonly SqlValue[] = [],
	): Promise<SqlResult<TRow>> => {
		const result = await database.query<TRow>(sql, [...values]);
		return {
			rows: result.rows,
			rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
		};
	};
	return {
		query: run,
		async transaction(_options, operation) {
			return database.transaction(async (current) => {
				// Honour the executor contract: the adapter verifies the isolation level and fails
				// closed when a wrapper leaves the transaction at READ COMMITTED.
				await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation({
					async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
						const result = await current.query<TRow>(sql, [...values]);
						return {
							rows: result.rows,
							rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
						};
					},
					transaction: async () => {
						throw new Error("Nested transactions are not supported by the test executor");
					},
				} as never);
			});
		},
	};
}

async function setUp(database: PGlite, tenantType: "text" | "uuid") {
	await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id ${tenantType} NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
	const migrations = createResourceSharingMigrations(descriptor(tenantType));
	const migrate = async () => {
		for (const migration of migrations) await database.exec(migration.sql);
	};
	await migrate();
	const adapter = createPostgresSharingAdapter({
		executor: executor(database),
		resource: descriptor(tenantType),
		lockEligibleSubjects: async () => true,
	});
	return { adapter, migrate };
}

const DAY = 86_400_000;
const databases: PGlite[] = [];

/** A fresh database per test, so a test that damages the schema cannot leak into the next. */
async function fresh(tenantType: "text" | "uuid" = "text") {
	const database = new PGlite();
	databases.push(database);
	return { database, ...(await setUp(database, tenantType)) };
}

// Closing each test's database right after the test, not once at the end, keeps this file inside
// the memory of a GitHub-hosted runner: left open, its databases alone pass 6 GB resident.
async function closeDatabases(): Promise<void> {
	await Promise.all(databases.splice(0).map((database) => database.close()));
}

afterEach(closeDatabases);
afterAll(closeDatabases);

async function createdAtColumn(database: PGlite) {
	const { rows } = await database.query<{ type: string; not_null: boolean; default: string }>(
		`SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
  pg_get_expr(d.adbin, d.adrelid) AS default
FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = 'project_rolebook_idempotency'::regclass AND a.attname = 'created_at' AND NOT a.attisdropped`,
	);
	return rows[0];
}

/** One idempotency row written `ageMs` before the database clock. */
async function idempotencyRow(database: PGlite, tenant: string, key: string, ageMs: number) {
	await database.query(
		"INSERT INTO app.project VALUES ($1, 'project-a', '1') ON CONFLICT DO NOTHING",
		[tenant],
	);
	await database.query(
		`INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, created_at)
VALUES ($1, 'project-a', $2, 'fingerprint', 1, now() - make_interval(secs => $3::double precision / 1000))`,
		[tenant, key, ageMs],
	);
}

async function keys(database: PGlite) {
	const { rows } = await database.query<{ key: string }>(
		"SELECT idempotency_key AS key FROM project_rolebook_idempotency ORDER BY idempotency_key",
	);
	return rows.map((row) => row.key);
}

describe("mutation replay attribution", () => {
	test("an upgrade preserves replay without guessing the actor, including during a rolling deploy", async () => {
		const { adapter, database, migrate } = await fresh();
		await database.exec("ALTER TABLE project_rolebook_idempotency DROP COLUMN actor_digest");
		await idempotencyRow(database, "workspace", "legacy", 0);
		await migrate();
		await idempotencyRow(database, "workspace", "old-writer", 0);
		await migrate();
		expect(
			(await database.query("SELECT actor_digest FROM project_rolebook_idempotency")).rows,
		).toEqual([{ actor_digest: null }, { actor_digest: null }]);
		const request = {
			tenantId: "workspace",
			resourceId: "project-a",
			idempotencyKey: "legacy",
			idempotencyFingerprint: "fingerprint",
		};
		expect(await adapter.readMutationIdempotency(request)).toEqual({
			status: "already_applied",
			sharingRevision: "1",
		});
		expect(
			await adapter.readMutationIdempotency({ ...request, idempotencyFingerprint: "other" }),
		).toEqual({ status: "conflict" });
	});

	test("refuses drift that could assign an actor to a legacy write", async () => {
		const { database, migrate } = await fresh();
		for (const definition of [
			"text DEFAULT 'invented'",
			"text NOT NULL",
			"bytea",
			"text GENERATED ALWAYS AS (idempotency_key) STORED",
		]) {
			await database.exec(
				`ALTER TABLE project_rolebook_idempotency DROP COLUMN actor_digest, ADD COLUMN actor_digest ${definition}`,
			);
			await expect(migrate()).rejects.toThrow("actor_digest");
		}
	});

	test("binds the actor type and exact ID to the stored tenant even for a UUID alias and a custom clock", async () => {
		const { database, migrate } = await fresh("uuid");
		const tenant = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
		await database.query("INSERT INTO app.project VALUES ($1, 'project-a', '1')", [tenant]);
		const now = new Date("2026-01-03T00:00:00.000Z");
		const context = createAdapterContext({
			executor: executor(database),
			resource: descriptor("uuid"),
			lockEligibleSubjects: async () => true,
			clock: { now: () => now },
		});
		const actor = { type: "user", id: "Alice" };
		await recordIdempotency(
			context,
			executor(database),
			{
				actor,
				tenantId: tenant.toUpperCase(),
				resourceId: "project-a",
				idempotencyKey: "alias",
				idempotencyFingerprint: "fingerprint",
				policyVersion: "v1",
			} satisfies Partial<ApplyMutationRequest> as ApplyMutationRequest,
			"2",
		);
		const digest = replayActorDigest(tenant, actor);
		expect(digest).not.toBe(replayActorDigest(tenant, { ...actor, type: "service" }));
		expect(digest).not.toBe(replayActorDigest(tenant, { ...actor, id: "alice" }));
		expect(digest).not.toBe(replayActorDigest("other", actor));
		await migrate();
		expect(
			(
				await database.query(
					"SELECT actor_digest, policy_version, created_at FROM project_rolebook_idempotency",
				)
			).rows,
		).toEqual([{ actor_digest: digest, policy_version: "v1", created_at: now }]);
	});
});

describe("idempotency created_at migration", () => {
	test("a fresh install records when each idempotency row was written, behind an index", async () => {
		const { database } = await fresh();
		expect(await createdAtColumn(database)).toEqual({
			type: "timestamp with time zone",
			not_null: true,
			default: "now()",
		});
		const { rows } = await database.query<{ name: string; definition: string }>(
			`SELECT indexname AS name, indexdef AS definition FROM pg_indexes
WHERE tablename = 'project_rolebook_idempotency' AND indexname LIKE '%_idx' ORDER BY indexname`,
		);
		expect(rows.map((row) => [row.name, row.definition.replace(/^.* USING /, "")])).toEqual([
			["project_rolebook_idempotency_created_idx", "btree (created_at)"],
			["project_rolebook_idempotency_tenant_idx", "btree (tenant_id, created_at)"],
		]);
	});

	test("an upgrade stamps existing rows with the migration instant and reruns cleanly", async () => {
		const { database, migrate } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_created_idx;
ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at;
INSERT INTO app.project VALUES ('workspace', 'legacy', '1');
INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision)
VALUES ('workspace', 'legacy', 'legacy-key', 'fingerprint', 1);`);
		await migrate();
		await migrate();
		expect((await createdAtColumn(database))?.not_null).toBe(true);
		const { rows } = await database.query<{ stamped: boolean }>(
			`SELECT created_at IS NOT NULL AND created_at <= now() AS stamped FROM project_rolebook_idempotency WHERE idempotency_key = 'legacy-key'`,
		);
		expect(rows).toEqual([{ stamped: true }]);
	});

	for (const [label, drift] of [
		["dropped", "DROP DEFAULT"],
		["constant", "SET DEFAULT '2000-01-01T00:00:00Z'"],
	] as const) {
		test(`an upgrade restores a ${label} created_at default, so new rows are stamped now`, async () => {
			const { database, migrate } = await fresh();
			await database.exec(
				`ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at ${drift}`,
			);
			await migrate();
			expect((await createdAtColumn(database))?.default).toBe("now()");
			await database.exec(`INSERT INTO app.project VALUES ('workspace', 'project-a', '1');
INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision)
VALUES ('workspace', 'project-a', 'after-upgrade', 'fingerprint', 1);`);
			const { rows } = await database.query<{ recent: boolean }>(
				`SELECT created_at > now() - interval '1 minute' AS recent FROM project_rolebook_idempotency WHERE idempotency_key = 'after-upgrade'`,
			);
			expect(rows).toEqual([{ recent: true }]);
		});
	}

	test("a migrated row is safe by the database clock, but not from a test clock set ahead of it", async () => {
		const { database, adapter, migrate } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_created_idx;
ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at;
INSERT INTO app.project VALUES ('workspace', 'legacy', '1');
INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision)
VALUES ('workspace', 'legacy', 'legacy-key', 'fingerprint', 1);`);
		await migrate();
		const request = {
			scope: { allTenants: true },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 10,
		} as const;
		expect((await adapter.pruneSettledRecords(request)).deleted.idempotency).toBe(0);
		const ahead = createPostgresSharingAdapter({
			executor: executor(database),
			resource: descriptor("text"),
			lockEligibleSubjects: async () => true,
			clock: { now: () => new Date(Date.now() + 2 * DAY) },
		});
		expect((await ahead.pruneSettledRecords(request)).deleted.idempotency).toBe(1);
	});

	test("strict validation refuses a created_at default other than now()", async () => {
		const { database } = await fresh();
		await database.exec(
			"ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at SET DEFAULT '2000-01-01T00:00:00Z'",
		);
		const validation = createResourceSharingMigrations(descriptor("text")).find((migration) =>
			migration.name.endsWith(":schema-validation"),
		);
		if (!validation) throw new Error("schema-validation step missing");
		await expect(database.exec(validation.sql)).rejects.toThrow(
			"column created_at must have DEFAULT now()",
		);
	});

	test("refuses a tenant index of the same name with its columns reversed", async () => {
		const { database, migrate } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_tenant_idx;
CREATE INDEX project_rolebook_idempotency_tenant_idx ON project_rolebook_idempotency (created_at, tenant_id);`);
		await expect(migrate()).rejects.toThrow(
			"missing or incompatible required index project_rolebook_idempotency_tenant_idx",
		);
	});

	test("refuses an index of the same name over another column", async () => {
		const { database, migrate } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_created_idx;
CREATE INDEX project_rolebook_idempotency_created_idx ON project_rolebook_idempotency (idempotency_key);`);
		await expect(migrate()).rejects.toThrow(
			"missing or incompatible required index project_rolebook_idempotency_created_idx",
		);
	});

	test("without a configured clock, an idempotency insert can omit created_at", async () => {
		const { database } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_created_idx;
ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at;
INSERT INTO app.project VALUES ('workspace', 'project-a', '1');`);
		const context = createAdapterContext({
			executor: executor(database),
			resource: descriptor("text"),
			lockEligibleSubjects: async () => true,
		});
		await recordIdempotency(
			context,
			executor(database),
			// recordIdempotency reads only these fields of the mutation request.
			{
				tenantId: "workspace",
				resourceId: "project-a",
				actor: { type: "user", id: "alice" },
				idempotencyKey: "before-migration",
				idempotencyFingerprint: "fingerprint",
			} satisfies Partial<ApplyMutationRequest> as ApplyMutationRequest,
			"1",
		);
		expect(await keys(database)).toEqual(["before-migration"]);
	});
});

describe("PostgreSQL pruneSettledRecords", () => {
	test("reads its cutoff from the database clock when no clock is configured", async () => {
		const { adapter } = await fresh();
		const before = Date.now();
		const result = await adapter.pruneSettledRecords({
			scope: { allTenants: true },
			kinds: ["invitations"],
			invitationRetentionMs: DAY,
			limit: 10,
		});
		const after = Date.now();
		const cutoff = (result.cutoffs.invitations?.getTime() ?? Number.NaN) + DAY;
		expect(cutoff).toBeGreaterThanOrEqual(before - 60_000);
		expect(cutoff).toBeLessThanOrEqual(after + 60_000);
		expect(result).toMatchObject({ deleted: { idempotency: 0, invitations: 0 }, exhausted: true });
	});

	test("deletes the oldest records first within the limit", async () => {
		const { database, adapter } = await fresh();
		// Key order is the reverse of age, so ordering by key instead of created_at fails.
		await idempotencyRow(database, "workspace", "a", 3 * DAY);
		await idempotencyRow(database, "workspace", "c", 5 * DAY);
		await idempotencyRow(database, "workspace", "b", 4 * DAY);
		await idempotencyRow(database, "workspace", "young", DAY / 2);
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
		expect(await keys(database)).toEqual(["a", "young"]);
		expect(await adapter.pruneSettledRecords(request)).toMatchObject({
			deleted: { idempotency: 1 },
			exhausted: true,
		});
		expect(await keys(database)).toEqual(["young"]);
	});

	test("deletes the oldest invitations first within the limit", async () => {
		const { database, adapter } = await fresh();
		await database.exec("INSERT INTO app.project VALUES ('workspace', 'project-a', '1')");
		// All lapsed; key order is the reverse of creation order.
		for (const [id, createdDaysAgo] of [
			["a", 3],
			["c", 5],
			["b", 4],
		] as const) {
			await database.query(
				`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('workspace', 'project-a', $1, 'invitee@example.test', 'viewer', 'digest', now() - interval '2 days', now() - make_interval(days => $2), 'user', 'owner')`,
				[id, createdDaysAgo],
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
		const { rows } = await database.query<{ id: string }>(
			"SELECT invitation_id AS id FROM project_rolebook_invitation",
		);
		expect(rows.map((row) => row.id)).toEqual(["a"]);
	});

	test("refuses idempotency pruning on a schema without created_at, before deleting anything", async () => {
		const { database, adapter } = await fresh();
		await database.exec(`ALTER TABLE project_rolebook_idempotency DROP COLUMN created_at;
INSERT INTO app.project VALUES ('workspace', 'project-a', '1');
INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('workspace', 'project-a', 'lapsed', 'invitee@example.test', 'viewer', 'digest', now() - interval '10 days', now() - interval '11 days', 'user', 'owner');`);
		// The default call: both kinds at their defaults, so the idempotency check must run.
		const refused = adapter.pruneSettledRecords({
			scope: { allTenants: true },
			limit: 10,
		});
		await expect(refused).rejects.toBeInstanceOf(RetentionSchemaError);
		await expect(refused).rejects.not.toBeInstanceOf(RangeError);
		await expect(refused).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
		const lapsed = () =>
			adapter.readInvitation({
				tenantId: "workspace",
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

	test("refuses idempotency pruning while the created_at index is missing", async () => {
		const { database, adapter } = await fresh();
		await database.exec("DROP INDEX project_rolebook_idempotency_created_idx");
		await expect(
			adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
		// Invitation pruning does not use that index.
		expect(
			await adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).toMatchObject({ exhausted: true });
	});

	test("refuses idempotency pruning while the created_at index is invalid", async () => {
		const { database, adapter } = await fresh();
		// The state a failed CREATE INDEX CONCURRENTLY leaves behind.
		await database.exec(
			"UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'project_rolebook_idempotency_created_idx'::regclass",
		);
		await expect(
			adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
	});

	for (const [label, clockRows, message] of [
		["no row", [], "returned no row"],
		["a malformed reading", [{ now_ms: "not-a-number" }], "returned a malformed reading"],
	] as const) {
		test(`reports a clock query that returns ${label} as such, before deleting anything`, async () => {
			const { database } = await fresh();
			await idempotencyRow(database, "workspace", "old", 2 * DAY);
			const real = executor(database);
			const adapter = createPostgresSharingAdapter({
				executor: {
					...real,
					query: (async (sql: string, values?: readonly SqlValue[]) =>
						sql.includes("AS now_ms")
							? { rows: clockRows, rowCount: clockRows.length }
							: real.query(sql, values)) as ParameterizedSqlExecutor["query"],
				},
				resource: descriptor("text"),
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.pruneSettledRecords({ scope: { allTenants: true }, limit: 10 }),
			).rejects.toThrow(`pruneSettledRecords could not read the clock: the database ${message}`);
			expect(await keys(database)).toEqual(["old"]);
		});
	}

	test("refuses idempotency pruning when created_at is timestamp without time zone, before deleting a 23-hour-old row", async () => {
		const { database } = await fresh();
		// Only the type drifts: the now() default and both indexes stay exactly as migrated. Under
		// America/Los_Angeles the absolute instant 2026-11-03T23:00:00Z is stored as the wall time
		// 15:00, which the cutoff comparison would read as older than it is.
		await database.exec(`SET TimeZone TO 'America/Los_Angeles';
ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at DROP DEFAULT;
ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at TYPE timestamp without time zone;
ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at SET DEFAULT now();
INSERT INTO app.project VALUES ('workspace', 'project-a', '1');
INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, created_at)
VALUES ('workspace', 'project-a', 'fresh', 'fingerprint', 1, '2026-11-03T23:00:00Z'::timestamptz);`);
		expect(await createdAtColumn(database)).toEqual({
			type: "timestamp without time zone",
			not_null: true,
			default: "now()",
		});
		const adapter = createPostgresSharingAdapter({
			executor: executor(database),
			resource: descriptor("text"),
			lockEligibleSubjects: async () => true,
			clock: { now: () => new Date("2026-11-04T22:00:00Z") },
		});
		const refused = adapter.pruneSettledRecords({
			scope: { allTenants: true },
			kinds: ["idempotency"],
			idempotencyRetentionMs: DAY,
			limit: 10,
		});
		await expect(refused).rejects.toBeInstanceOf(RetentionSchemaError);
		await expect(refused).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
		expect(await keys(database)).toEqual(["fresh"]);
	});

	test("refuses idempotency pruning when the created_at default drifted after the migration", async () => {
		const { database, adapter } = await fresh();
		await idempotencyRow(database, "workspace", "old", 2 * DAY);
		await database.exec(
			"ALTER TABLE project_rolebook_idempotency ALTER COLUMN created_at SET DEFAULT '2000-01-01T00:00:00Z'",
		);
		await expect(
			adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toBeInstanceOf(RetentionSchemaError);
		expect(await keys(database)).toEqual(["old"]);
	});

	for (const [label, damage] of [
		["missing", "DROP INDEX project_rolebook_idempotency_tenant_idx"],
		[
			"invalid",
			"UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'project_rolebook_idempotency_tenant_idx'::regclass",
		],
		[
			"built over its columns in the wrong order",
			`DROP INDEX project_rolebook_idempotency_tenant_idx;
CREATE INDEX project_rolebook_idempotency_tenant_idx ON project_rolebook_idempotency (created_at, tenant_id)`,
		],
	] as const) {
		test(`refuses idempotency pruning while the tenant index is ${label}`, async () => {
			const { database, adapter } = await fresh();
			await idempotencyRow(database, "workspace", "old", 2 * DAY);
			await database.exec(damage);
			await expect(
				adapter.pruneSettledRecords({
					scope: { tenantId: "workspace" },
					kinds: ["idempotency"],
					idempotencyRetentionMs: DAY,
					limit: 10,
				}),
			).rejects.toBeInstanceOf(RetentionSchemaError);
			expect(await keys(database)).toEqual(["old"]);
		});
	}

	test("a tenant-scoped idempotency batch walks the tenant index without sorting", async () => {
		// A backlog (500 of t1's rows are past the cutoff) larger than the batch, as while draining.
		// When the whole backlog fits one batch the planner may sort those few rows instead.
		const { database } = await fresh();
		await database.exec(`INSERT INTO app.project SELECT 't' || g, 'p', '1' FROM generate_series(1, 20) g;
INSERT INTO project_rolebook_idempotency (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, created_at)
SELECT 't' || (g % 20 + 1), 'p', 'k' || g, 'f', 1, now() - make_interval(days => g % 60)
FROM generate_series(1, 20000) g;
ANALYZE project_rolebook_idempotency;`);
		const { rows } = await database.query<{ "QUERY PLAN": string }>(
			`EXPLAIN SELECT tenant_id, resource_id, idempotency_key FROM project_rolebook_idempotency
WHERE (created_at < now() - interval '30 days') AND tenant_id = 't1' ORDER BY created_at LIMIT 50`,
		);
		const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
		expect(plan).toContain("project_rolebook_idempotency_tenant_idx");
		expect(plan).not.toContain("Sort");
	});

	test("refuses idempotency pruning when the created_at index covers another column", async () => {
		const { database, adapter } = await fresh();
		await database.exec(`DROP INDEX project_rolebook_idempotency_created_idx;
CREATE INDEX project_rolebook_idempotency_created_idx ON project_rolebook_idempotency (idempotency_key);`);
		await expect(
			adapter.pruneSettledRecords({
				scope: { allTenants: true },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "SCHEMA_NOT_UPGRADED" });
	});

	test("prunes a uuid tenant by any spelling and refuses one the column cannot hold", async () => {
		const { database, adapter } = await fresh("uuid");
		const tenant = "0000000a-0000-0000-0000-000000000001";
		const other = "0000000b-0000-0000-0000-000000000002";
		await idempotencyRow(database, tenant, "mine", 5 * DAY);
		await idempotencyRow(database, other, "theirs", 5 * DAY);
		await expect(
			adapter.pruneSettledRecords({
				scope: { tenantId: "not-a-uuid" },
				kinds: ["invitations"],
				invitationRetentionMs: DAY,
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "INVALID_SCOPE" });
		expect(
			await adapter.pruneSettledRecords({
				scope: { tenantId: tenant.toUpperCase() },
				kinds: ["idempotency"],
				idempotencyRetentionMs: DAY,
				limit: 10,
			}),
		).toMatchObject({ deleted: { idempotency: 1 }, exhausted: true });
		expect(await keys(database)).toEqual(["theirs"]);
	});
});
