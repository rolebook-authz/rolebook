import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import { createResourceSharingMigrations } from "../src/index.js";
import { RECIPIENT_CHECK_RENDERING } from "../src/schema.js";

const database = new PGlite();
const migrations = createResourceSharingMigrations({
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
});

async function migrate() {
	for (const migration of migrations) await database.exec(migration.sql);
}

async function withRollback(operation: () => Promise<void>) {
	await database.exec("BEGIN");
	try {
		await operation();
	} finally {
		await database.exec("ROLLBACK");
	}
}

/**
 * How many times a DDL command ended while a NOT VALID recipient-check probe existed, per probe
 * name. Sequence advances are never rolled back, so a probe created by a migration statement
 * that later fails is still counted.
 */
async function observedProbes(): Promise<{ base: number; suffixed: number }> {
	const { rows } = await database.query<{ base: number; suffixed: number }>(
		`SELECT (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM probe_observed)::integer AS base,
        (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM probe_suffixed_observed)::integer AS suffixed`,
	);
	return rows[0] ?? { base: 0, suffixed: 0 };
}

beforeAll(async () => {
	await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE SEQUENCE probe_observed;
CREATE SEQUENCE probe_suffixed_observed;
CREATE FUNCTION observe_recipient_probe() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM nextval('probe_observed') FROM pg_constraint
  WHERE conname = 'rolebook_recipient_check_probe' AND NOT convalidated;
  PERFORM nextval('probe_suffixed_observed') FROM pg_constraint
  WHERE conname LIKE 'rolebook_recipient_check_probe_%' AND NOT convalidated;
END $$;
CREATE EVENT TRIGGER observe_recipient_probe ON ddl_command_end EXECUTE FUNCTION observe_recipient_probe();`);
	await migrate();
});

afterAll(() => database.close());

describe("complete migration sequence regressions", () => {
	test("recreates missing owner, member, and audit lookup indexes on legacy reruns", async () => {
		await withRollback(async () => {
			await database.exec(`DROP INDEX project_rolebook_owner_subject_idx;
DROP INDEX project_rolebook_member_subject_idx;
DROP INDEX project_rolebook_audit_resource_idx;`);
			await migrate();
			await migrate();
			const result = await database.query<{ name: string }>(`
SELECT c.relname AS name FROM pg_class c
WHERE c.relname IN ('project_rolebook_owner_subject_idx', 'project_rolebook_member_subject_idx', 'project_rolebook_audit_resource_idx')
ORDER BY c.relname`);
			expect(result.rows.map((row) => row.name)).toEqual([
				"project_rolebook_audit_resource_idx",
				"project_rolebook_member_subject_idx",
				"project_rolebook_owner_subject_idx",
			]);
		});
	});

	test.each([
		[
			"an unexpected unique audit index",
			`DROP INDEX project_rolebook_audit_resource_idx;
CREATE UNIQUE INDEX project_rolebook_audit_resource_idx ON project_rolebook_audit (tenant_id, resource_id, occurred_at DESC)`,
			"incompatible required index project_rolebook_audit_resource_idx",
		],
		[
			"audit index ascending order",
			`DROP INDEX project_rolebook_audit_resource_idx;
CREATE INDEX project_rolebook_audit_resource_idx ON project_rolebook_audit (tenant_id, resource_id, occurred_at)`,
			"incompatible required index project_rolebook_audit_resource_idx",
		],
		[
			"a nondefault index operator class",
			`DROP INDEX project_rolebook_member_subject_idx;
CREATE INDEX project_rolebook_member_subject_idx ON project_rolebook_member (tenant_id text_pattern_ops, subject_type, subject_id, resource_id)`,
			"incompatible required index project_rolebook_member_subject_idx",
		],
		[
			"a different index access method",
			`DROP INDEX project_rolebook_audit_resource_idx;
CREATE INDEX project_rolebook_audit_resource_idx ON project_rolebook_audit USING brin (tenant_id, resource_id, occurred_at)`,
			"incompatible required index project_rolebook_audit_resource_idx",
		],
		[
			"a lookup index name owned by another table",
			`DROP INDEX project_rolebook_owner_subject_idx;
CREATE INDEX project_rolebook_owner_subject_idx ON project_rolebook_member (tenant_id, subject_type, subject_id, resource_id)`,
			"incompatible required index project_rolebook_owner_subject_idx",
		],
		[
			"an incompatible lifecycle fingerprint before its backfill",
			"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN idempotency_fingerprint TYPE bigint USING 1",
			"project_rolebook_lifecycle has incompatible required column idempotency_fingerprint",
		],
		[
			"an incompatible lifecycle expected revision before its upgrade",
			"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN expected_sharing_revision TYPE text USING expected_sharing_revision::text",
			"project_rolebook_lifecycle has incompatible required column expected_sharing_revision",
		],
		[
			"a lifecycle expected revision that refuses the NULL legacy records keep",
			"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN expected_sharing_revision SET NOT NULL",
			"project_rolebook_lifecycle has incompatible required column expected_sharing_revision",
		],
		[
			"a missing revision default",
			"ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision DROP DEFAULT",
			"revision column must have DEFAULT 0",
		],
		[
			"an incorrect revision default",
			"ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision SET DEFAULT 1",
			"revision column must have DEFAULT 0",
		],
		[
			"a computed revision default, even one that evaluates to zero",
			"ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision SET DEFAULT (0 + 0)",
			"revision column must have DEFAULT 0",
		],
		[
			"a permissive recipient constraint mentioning all recipient columns",
			`ALTER TABLE project_rolebook_invitation DROP CONSTRAINT project_rolebook_invitation_check;
ALTER TABLE project_rolebook_invitation ADD CONSTRAINT permissive_recipient CHECK (
  (recipient_email IS NULL OR recipient_email IS NOT NULL)
  AND (recipient_subject_type IS NULL OR recipient_subject_type IS NOT NULL)
  AND (recipient_subject_id IS NULL OR recipient_subject_id IS NOT NULL)
)`,
			"project_rolebook_invitation is missing its required recipient check constraint",
		],
	])("rejects %s during the complete rerun", async (_name, alteration, message) => {
		await withRollback(async () => {
			await database.exec(alteration);
			await expect(migrate()).rejects.toThrow(message);
		});
	});

	test.each(["missing", "nullable"])(
		"upgrades a %s legacy lifecycle fingerprint and preserves its replay history",
		async (shape) => {
			await withRollback(async () => {
				await database.exec(`INSERT INTO project_rolebook_lifecycle
(tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, occurred_at)
VALUES ('tenant', 'project', 'delete', 'old-operation', 'old-fingerprint', now())`);
				await database.exec(
					shape === "missing"
						? "ALTER TABLE project_rolebook_lifecycle DROP COLUMN idempotency_fingerprint"
						: `ALTER TABLE project_rolebook_lifecycle ALTER COLUMN idempotency_fingerprint DROP NOT NULL;
UPDATE project_rolebook_lifecycle SET idempotency_fingerprint = NULL`,
				);
				await migrate();
				await migrate();
				expect(
					await database.query("SELECT idempotency_fingerprint FROM project_rolebook_lifecycle"),
				).toMatchObject({ rows: [{ idempotency_fingerprint: "legacy:old-operation" }] });
				expect(
					await database.query(`SELECT attnotnull FROM pg_attribute
WHERE attrelid = 'project_rolebook_lifecycle'::regclass AND attname = 'idempotency_fingerprint'`),
				).toMatchObject({ rows: [{ attnotnull: true }] });
			});
		},
	);

	test("adds the lifecycle expected revision to a legacy install and keeps its records replayable", async () => {
		await withRollback(async () => {
			// An install from before the column existed, with a record written then.
			await database.exec(`ALTER TABLE project_rolebook_lifecycle DROP COLUMN expected_sharing_revision;
INSERT INTO project_rolebook_lifecycle
(tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, occurred_at)
VALUES ('tenant', 'gone', 'delete', 'old-operation', 'old-fingerprint', now())`);
			await migrate();
			await migrate();
			expect(
				await database.query(
					"SELECT idempotency_key, expected_sharing_revision FROM project_rolebook_lifecycle",
				),
			).toMatchObject({
				rows: [{ idempotency_key: "old-operation", expected_sharing_revision: null }],
			});
			expect(
				await database.query(`SELECT format_type(atttypid, atttypmod) AS type, attnotnull FROM pg_attribute
WHERE attrelid = 'project_rolebook_lifecycle'::regclass AND attname = 'expected_sharing_revision' AND NOT attisdropped`),
			).toMatchObject({ rows: [{ type: "bigint", attnotnull: false }] });
		});
	});

	test("adds the membership expiry columns to a legacy install and keeps its rows permanent", async () => {
		await withRollback(async () => {
			// An install from before expiry existed, with a membership and an invitation written then.
			await database.exec(`ALTER TABLE project_rolebook_member DROP COLUMN expires_at;
ALTER TABLE project_rolebook_invitation DROP COLUMN membership_expires_at;
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'legacy', '1');
INSERT INTO project_rolebook_member
(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'legacy', 'user', 'member', 'viewer', now(), 'user', 'owner');
INSERT INTO project_rolebook_invitation
(tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'legacy', 'invitation', 'invitee@example.test', 'viewer', 'digest', now() + interval '1 day', now(), 'user', 'owner')`);
			await migrate();
			await migrate();
			expect(
				await database.query("SELECT subject_id, expires_at FROM project_rolebook_member"),
			).toMatchObject({ rows: [{ subject_id: "member", expires_at: null }] });
			expect(
				await database.query(
					"SELECT invitation_id, membership_expires_at FROM project_rolebook_invitation",
				),
			).toMatchObject({ rows: [{ invitation_id: "invitation", membership_expires_at: null }] });
			expect(
				await database.query(`SELECT attrelid::regclass::text AS relation, attname, format_type(atttypid, atttypmod) AS type, attnotnull
FROM pg_attribute
WHERE attrelid IN ('project_rolebook_member'::regclass, 'project_rolebook_invitation'::regclass)
  AND attname IN ('expires_at', 'membership_expires_at') AND NOT attisdropped
ORDER BY relation, attname`),
			).toMatchObject({
				rows: [
					{
						relation: "project_rolebook_invitation",
						attname: "expires_at",
						type: "timestamp with time zone",
						attnotnull: true,
					},
					{
						relation: "project_rolebook_invitation",
						attname: "membership_expires_at",
						type: "timestamp with time zone",
						attnotnull: false,
					},
					{
						relation: "project_rolebook_member",
						attname: "expires_at",
						type: "timestamp with time zone",
						attnotnull: false,
					},
				],
			});
		});
	});

	test.each([
		[
			"a member expiry of another type",
			"ALTER TABLE project_rolebook_member ALTER COLUMN expires_at TYPE text USING expires_at::text",
			"existing-member-expiry-validation",
			"project_rolebook_member has incompatible required column expires_at",
		],
		[
			"a member expiry that refuses the NULL permanent memberships need",
			"UPDATE project_rolebook_member SET expires_at = now(); ALTER TABLE project_rolebook_member ALTER COLUMN expires_at SET NOT NULL",
			"existing-member-expiry-validation",
			"project_rolebook_member has incompatible required column expires_at",
		],
		[
			"an invitation membership expiry of another type",
			"ALTER TABLE project_rolebook_invitation ALTER COLUMN membership_expires_at TYPE timestamp without time zone",
			"existing-invitation-membership-expiry-validation",
			"project_rolebook_invitation has incompatible required column membership_expires_at",
		],
		[
			"an invitation membership expiry that refuses NULL",
			"ALTER TABLE project_rolebook_invitation ALTER COLUMN membership_expires_at SET NOT NULL",
			"existing-invitation-membership-expiry-validation",
			"project_rolebook_invitation has incompatible required column membership_expires_at",
		],
	])("rejects %s before any DDL", async (_name, alteration, step, message) => {
		await withRollback(async () => {
			await database.exec(alteration);
			let failedStep: string | undefined;
			await database.exec("SAVEPOINT expiry");
			try {
				for (const migration of migrations) {
					failedStep = migration.name;
					await database.exec(migration.sql);
				}
				failedStep = undefined;
			} catch (error) {
				expect(String(error)).toContain(message);
			}
			await database.exec("ROLLBACK TO SAVEPOINT expiry");
			expect(failedStep).toBe(`project_rolebook_owner:${step}`);
			const names = migrations.map((migration) => migration.name);
			expect(names.indexOf(`project_rolebook_owner:${step}`)).toBeLessThan(
				names.indexOf("project_rolebook_owner:revision"),
			);
		});
	});

	test("the final validation requires the membership expiry columns", async () => {
		await withRollback(async () => {
			// Skip the upgrade step, as an install that stopped part way would: the last check fails.
			await database.exec("ALTER TABLE project_rolebook_member DROP COLUMN expires_at");
			await database.exec("SAVEPOINT expiry");
			await expect(
				(async () => {
					for (const migration of migrations) {
						if (migration.name === "project_rolebook_owner:membership-expiry-columns") continue;
						await database.exec(migration.sql);
					}
				})(),
			).rejects.toThrow("project_rolebook_member has incompatible required column expires_at");
			await database.exec("ROLLBACK TO SAVEPOINT expiry");
		});
	});

	test("adds incarnation identifiers to a legacy install, attributing history to the live owner only", async () => {
		await withRollback(async () => {
			// An install from before incarnations existed: a live resource with history, and the
			// history of a key whose resource is gone.
			await database.exec(`DROP INDEX IF EXISTS project_rolebook_audit_incarnation_idx;
ALTER TABLE project_rolebook_owner DROP COLUMN incarnation_id;
ALTER TABLE project_rolebook_audit DROP COLUMN incarnation_id;
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'live-a', '1'), ('tenant', 'live-b', '1');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'live-a', 'user', 'owner', now(), 'user', 'owner'), ('tenant', 'live-b', 'user', 'owner', now(), 'user', 'owner');
INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
VALUES ('a-1', 'tenant', 'live-a', 'user', 'owner', 'resource.initialized', now(), 'a-1'),
  ('a-2', 'tenant', 'live-a', 'user', 'owner', 'member.granted', now(), 'a-2'),
  ('b-1', 'tenant', 'live-b', 'user', 'owner', 'resource.initialized', now(), 'b-1'),
  ('dead-1', 'tenant', 'dead', 'user', 'owner', 'resource.deleted', now(), 'dead-1')`);
			await migrate();
			const owners = await database.query<{ resource_id: string; incarnation_id: string }>(
				"SELECT resource_id, incarnation_id FROM project_rolebook_owner WHERE resource_id LIKE 'live-%' ORDER BY resource_id",
			);
			const [a, b] = owners.rows.map((row) => row.incarnation_id);
			expect(a).toMatch(/^[0-9a-f-]{36}$/);
			expect(b).toMatch(/^[0-9a-f-]{36}$/);
			expect(a).not.toBe(b);
			const audit = async () =>
				(
					await database.query<{ event_id: string; incarnation_id: string | null }>(
						"SELECT event_id, incarnation_id FROM project_rolebook_audit WHERE event_id IN ('a-1', 'a-2', 'b-1', 'dead-1', 'a-late') ORDER BY event_id",
					)
				).rows;
			expect(await audit()).toEqual([
				{ event_id: "a-1", incarnation_id: a as string },
				{ event_id: "a-2", incarnation_id: a as string },
				{ event_id: "b-1", incarnation_id: b as string },
				{ event_id: "dead-1", incarnation_id: null },
			]);
			// A rerun keeps every identifier and never attributes an unstamped row afterwards: not a
			// late unstamped row of a live key, and not the old history of a dead key re-created since.
			await database.exec(`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
VALUES ('a-late', 'tenant', 'live-a', 'user', 'owner', 'member.granted', now(), 'a-late');
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'dead', '1');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'dead', 'user', 'owner', now(), 'user', 'owner')`);
			await migrate();
			expect(await audit()).toEqual([
				{ event_id: "a-1", incarnation_id: a as string },
				{ event_id: "a-2", incarnation_id: a as string },
				{ event_id: "a-late", incarnation_id: null },
				{ event_id: "b-1", incarnation_id: b as string },
				{ event_id: "dead-1", incarnation_id: null },
			]);
			expect(
				await database.query(`SELECT attrelid::regclass::text AS relation, format_type(atttypid, atttypmod) AS type, attnotnull,
  pg_get_expr(d.adbin, d.adrelid) AS column_default
FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE attrelid IN ('project_rolebook_owner'::regclass, 'project_rolebook_audit'::regclass)
  AND attname = 'incarnation_id' AND NOT attisdropped
ORDER BY relation`),
			).toMatchObject({
				rows: [
					{
						relation: "project_rolebook_audit",
						type: "text",
						attnotnull: false,
						column_default: null,
					},
					{
						relation: "project_rolebook_owner",
						type: "text",
						attnotnull: true,
						column_default: "(gen_random_uuid())::text",
					},
				],
			});
			expect(
				await database.query(
					"SELECT pg_get_indexdef('project_rolebook_audit_incarnation_idx'::regclass) AS definition",
				),
			).toMatchObject({
				rows: [
					{
						definition: expect.stringContaining(
							"(tenant_id, resource_id, incarnation_id, occurred_at DESC)",
						),
					},
				],
			});
			// An owner row written by a release that does not know the column still gets one.
			await database.exec(`INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'older-writer', '1');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'older-writer', 'user', 'owner', now(), 'user', 'owner')`);
			expect(
				await database.query(
					"SELECT incarnation_id IS NOT NULL AS stamped FROM project_rolebook_owner WHERE resource_id = 'older-writer'",
				),
			).toMatchObject({ rows: [{ stamped: true }] });
		});
	});

	test.each(["legacy", "partial"])(
		"attributes only the live incarnation's history when upgrading a %s install",
		async (shape) => {
			await withRollback(async () => {
				// A partial install already has the owner column (with identifiers) but no audit column.
				await database.exec(`DROP INDEX IF EXISTS project_rolebook_audit_incarnation_idx;
ALTER TABLE project_rolebook_audit DROP COLUMN incarnation_id;
${shape === "legacy" ? "ALTER TABLE project_rolebook_owner DROP COLUMN incarnation_id;" : ""}
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'reborn', '1'), ('tenant', 'returned', '1'), ('tenant', 'unmarked', '1');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'reborn', 'user', 'owner', now(), 'user', 'owner'),
  ('tenant', 'returned', 'user', 'owner', now(), 'user', 'owner'),
  ('tenant', 'unmarked', 'user', 'owner', now(), 'user', 'owner');
INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key) VALUES
  -- Deleted and re-created before the upgrade.
  ('reborn-1-init', 'tenant', 'reborn', 'user', 'owner', 'resource.initialized', '2026-01-01T00:00:00Z', 'k1'),
  ('reborn-1-grant', 'tenant', 'reborn', 'user', 'owner', 'member.granted', '2026-01-02T00:00:00Z', 'k2'),
  ('reborn-1-delete', 'tenant', 'reborn', 'user', 'owner', 'resource.deleted', '2026-01-03T00:00:00Z', 'k3'),
  ('reborn-2-init', 'tenant', 'reborn', 'user', 'owner', 'resource.initialized', '2026-01-04T00:00:00Z', 'k4'),
  ('reborn-2-grant', 'tenant', 'reborn', 'user', 'owner', 'member.granted', '2026-01-05T00:00:00Z', 'k5'),
  -- Moved away and re-created before the upgrade: the re-creation's initialization bounds it.
  ('returned-1-init', 'tenant', 'returned', 'user', 'owner', 'resource.initialized', '2026-01-01T00:00:00Z', 'k6'),
  ('returned-1-move', 'tenant', 'returned', 'user', 'owner', 'resource.moved', '2026-01-02T00:00:00Z', 'k7'),
  ('returned-2-init', 'tenant', 'returned', 'user', 'owner', 'resource.initialized', '2026-01-03T00:00:00Z', 'k8'),
  ('returned-2-grant', 'tenant', 'returned', 'user', 'owner', 'member.granted', '2026-01-04T00:00:00Z', 'k9'),
  -- History from before lifecycle events were written: no bound applies.
  ('unmarked-grant', 'tenant', 'unmarked', 'user', 'owner', 'member.granted', '2026-01-01T00:00:00Z', 'k10')`);
				await migrate();
				await migrate();
				const rows = (
					await database.query<{ event_id: string; stamped: boolean }>(
						`SELECT audit.event_id, audit.incarnation_id IS NOT DISTINCT FROM ownership.incarnation_id AS stamped
FROM project_rolebook_audit AS audit
JOIN project_rolebook_owner AS ownership USING (tenant_id, resource_id)
WHERE audit.resource_id IN ('reborn', 'returned', 'unmarked') ORDER BY audit.event_id`,
					)
				).rows;
				const nulls = (
					await database.query<{ event_id: string }>(
						"SELECT event_id FROM project_rolebook_audit WHERE resource_id IN ('reborn', 'returned', 'unmarked') AND incarnation_id IS NULL ORDER BY event_id",
					)
				).rows.map((row) => row.event_id);
				expect(rows.filter((row) => row.stamped).map((row) => row.event_id)).toEqual([
					"reborn-2-grant",
					"reborn-2-init",
					"returned-2-grant",
					"returned-2-init",
					"unmarked-grant",
				]);
				expect(nulls).toEqual([
					"reborn-1-delete",
					"reborn-1-grant",
					"reborn-1-init",
					"returned-1-init",
					"returned-1-move",
				]);
			});
		},
	);

	test("fills a nullable legacy owner incarnation column and requires it", async () => {
		await withRollback(async () => {
			await database.exec(`ALTER TABLE project_rolebook_owner ALTER COLUMN incarnation_id DROP NOT NULL;
ALTER TABLE project_rolebook_owner ALTER COLUMN incarnation_id DROP DEFAULT;
INSERT INTO app.project (workspace_id, id, version) VALUES ('tenant', 'unstamped', '1');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ('tenant', 'unstamped', 'user', 'owner', now(), 'user', 'owner')`);
			await migrate();
			expect(
				await database.query(
					"SELECT incarnation_id IS NOT NULL AS stamped FROM project_rolebook_owner WHERE resource_id = 'unstamped'",
				),
			).toMatchObject({ rows: [{ stamped: true }] });
		});
	});

	test.each([
		[
			"an owner incarnation of another type",
			"ALTER TABLE project_rolebook_owner ALTER COLUMN incarnation_id DROP DEFAULT; ALTER TABLE project_rolebook_owner ALTER COLUMN incarnation_id TYPE uuid USING incarnation_id::uuid",
			"project_rolebook_owner has incompatible required column incarnation_id",
		],
		[
			"an audit incarnation of another type",
			"ALTER TABLE project_rolebook_audit ALTER COLUMN incarnation_id TYPE uuid USING incarnation_id::uuid",
			"project_rolebook_audit has incompatible required column incarnation_id",
		],
		[
			"an audit incarnation that refuses the NULL unattributed legacy rows need",
			"UPDATE project_rolebook_audit SET incarnation_id = 'x'; ALTER TABLE project_rolebook_audit ALTER COLUMN incarnation_id SET NOT NULL",
			"project_rolebook_audit has incompatible required column incarnation_id",
		],
	])("rejects %s before any DDL", async (_name, alteration, message) => {
		await withRollback(async () => {
			await database.exec(alteration);
			let failedStep: string | undefined;
			await database.exec("SAVEPOINT incarnation");
			try {
				for (const migration of migrations) {
					failedStep = migration.name;
					await database.exec(migration.sql);
				}
				failedStep = undefined;
			} catch (error) {
				expect(String(error)).toContain(message);
			}
			await database.exec("ROLLBACK TO SAVEPOINT incarnation");
			expect(failedStep).toBe("project_rolebook_owner:existing-incarnation-validation");
			const names = migrations.map((migration) => migration.name);
			expect(names.indexOf("project_rolebook_owner:existing-incarnation-validation")).toBeLessThan(
				names.indexOf("project_rolebook_owner:revision"),
			);
		});
	});

	test("the final validation requires the incarnation columns and index", async () => {
		for (const [alteration, message] of [
			[
				"ALTER TABLE project_rolebook_owner DROP COLUMN incarnation_id",
				"project_rolebook_owner has incompatible required column incarnation_id",
			],
			[
				"DROP INDEX project_rolebook_audit_incarnation_idx",
				"incompatible required index project_rolebook_audit_incarnation_idx",
			],
		] as const) {
			await withRollback(async () => {
				// Skip the upgrade step, as an install that stopped part way would: the last check fails.
				await database.exec(alteration);
				await database.exec("SAVEPOINT incarnation");
				await expect(
					(async () => {
						for (const migration of migrations) {
							if (migration.name === "project_rolebook_owner:incarnation-columns") continue;
							await database.exec(migration.sql);
						}
					})(),
				).rejects.toThrow(message);
				await database.exec("ROLLBACK TO SAVEPOINT incarnation");
			});
		}
	});

	test("keeps generated revision defaults and permits distinct audit events at the same time", async () => {
		await withRollback(async () => {
			await migrate();
			expect(
				await database.query(`INSERT INTO app.project (workspace_id, id, version)
VALUES ('tenant', 'project', '1') RETURNING rolebook_sharing_revision::text AS revision`),
			).toMatchObject({ rows: [{ revision: "0" }] });
			await database.exec(`INSERT INTO project_rolebook_audit
(event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
SELECT event_id, 'tenant', 'project', 'user', 'actor', 'member.granted', '2026-01-01T00:00:00Z', event_id
FROM (VALUES ('first'), ('second')) AS events(event_id)`);
			expect(
				await database.query("SELECT count(*)::integer AS total FROM project_rolebook_audit"),
			).toMatchObject({ rows: [{ total: 2 }] });
		});
	});

	test.each(["0::bigint", "'0'::bigint", "(0)", "CAST(0 AS bigint)", "0::integer"])(
		"accepts an application-created revision column whose default is spelled %s",
		async (spelling) => {
			await withRollback(async () => {
				await database.exec(
					`ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision SET DEFAULT ${spelling}`,
				);
				await migrate();
				await migrate();
				expect(
					await database.query(`INSERT INTO app.project (workspace_id, id, version)
VALUES ('tenant', 'spelled', '1') RETURNING rolebook_sharing_revision::text AS revision`),
				).toMatchObject({ rows: [{ revision: "0" }] });
			});
		},
	);

	test("does not evaluate an existing revision default while checking it", async () => {
		// A retained sequence proves that no invocation was hidden by rollback.
		await database.exec("CREATE SEQUENCE retained_revision_default_side_effect");
		await withRollback(async () => {
			await database.exec(`ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision
SET DEFAULT nextval('retained_revision_default_side_effect')`);
			await expect(migrate()).rejects.toThrow("revision column must have DEFAULT 0");
		});
		expect(
			await database.query("SELECT is_called FROM retained_revision_default_side_effect"),
		).toMatchObject({ rows: [{ is_called: false }] });
		await database.exec("DROP SEQUENCE retained_revision_default_side_effect");
	});

	test("knows how this server deparses the generated recipient check", async () => {
		expect(
			await database.query(`SELECT pg_get_expr(conbin, conrelid) AS rendering FROM pg_constraint
WHERE conrelid = 'project_rolebook_invitation'::regclass AND contype = 'c'`),
		).toMatchObject({ rows: [{ rendering: RECIPIENT_CHECK_RENDERING }] });
	});

	test("verifies a matching recipient check from the catalog without locking the table", async () => {
		await withRollback(async () => {
			// A renamed constraint still matches by expression, so no probe is needed.
			await database.exec(
				"ALTER TABLE project_rolebook_invitation RENAME CONSTRAINT project_rolebook_invitation_check TO existing_recipient_check",
			);
			const before = await observedProbes();
			await migrate();
			await migrate();
			expect(await observedProbes()).toEqual(before);
			expect(
				await database.query(`SELECT conname FROM pg_constraint
WHERE conrelid = 'project_rolebook_invitation'::regclass AND contype = 'c'`),
			).toMatchObject({ rows: [{ conname: "existing_recipient_check" }] });
		});
	});

	test("restores the caller's lock timeout and removes probes after a successful fallback rerun", async () => {
		await withRollback(async () => {
			await database.exec("SET LOCAL lock_timeout = '17min'");
			const before = await observedProbes();
			const knownRendering = `'${RECIPIENT_CHECK_RENDERING}'`;
			let fallbackChecks = 0;
			for (const migration of migrations) {
				// Simulate a server whose rendering is not known by the catalog-only fast path.
				// Keep the probe expression unchanged so this server can verify the valid check.
				const sql = migration.sql.replaceAll(knownRendering, "'unrecognized recipient rendering'");
				if (sql !== migration.sql) fallbackChecks += 1;
				await database.exec(sql);
				// This is still the caller's transaction: rollback must not mask missing restoration.
				expect(await database.query("SHOW lock_timeout")).toMatchObject({
					rows: [{ lock_timeout: "17min" }],
				});
			}
			expect(fallbackChecks).toBe(2);
			expect(await observedProbes()).toEqual({ ...before, base: before.base + fallbackChecks });
			expect(
				await database.query(`SELECT conname FROM pg_constraint
WHERE conrelid = 'project_rolebook_invitation'::regclass AND contype = 'c'`),
			).toMatchObject({ rows: [{ conname: "project_rolebook_invitation_check" }] });
		});
	});

	test("falls back to a server-parsed probe only when no constraint matches the known rendering", async () => {
		await withRollback(async () => {
			// Equivalent, but deparses differently, so the fast path misses and the probe decides.
			// Text cannot prove equivalence, so the probe rejects it like any other mismatch.
			await database.exec(`ALTER TABLE project_rolebook_invitation DROP CONSTRAINT project_rolebook_invitation_check;
ALTER TABLE project_rolebook_invitation ADD CONSTRAINT reordered_recipient_check CHECK (
  (recipient_subject_id IS NULL AND recipient_subject_type IS NULL AND recipient_email IS NOT NULL)
  OR (recipient_subject_id IS NOT NULL AND recipient_subject_type IS NOT NULL AND recipient_email IS NULL)
)`);
			const before = await observedProbes();
			await database.exec("SAVEPOINT probe");
			await expect(migrate()).rejects.toThrow(
				"project_rolebook_invitation is missing its required recipient check constraint",
			);
			await database.exec("ROLLBACK TO SAVEPOINT probe");
			expect(await observedProbes()).toEqual({ ...before, base: before.base + 1 });
		});
	});

	test("names the probe past an existing constraint with the probe's name", async () => {
		await withRollback(async () => {
			await database.exec(`ALTER TABLE project_rolebook_invitation DROP CONSTRAINT project_rolebook_invitation_check;
ALTER TABLE project_rolebook_invitation ADD CONSTRAINT rolebook_recipient_check_probe CHECK (true)`);
			const before = await observedProbes();
			await database.exec("SAVEPOINT probe");
			await expect(migrate()).rejects.toThrow(
				"project_rolebook_invitation is missing its required recipient check constraint",
			);
			await database.exec("ROLLBACK TO SAVEPOINT probe");
			expect(await observedProbes()).toEqual({ ...before, suffixed: before.suffixed + 1 });
			// The failed statement left neither probe behind and kept the colliding constraint.
			expect(
				await database.query(`SELECT conname FROM pg_constraint
WHERE conrelid = 'project_rolebook_invitation'::regclass AND contype = 'c' ORDER BY conname`),
			).toMatchObject({ rows: [{ conname: "rolebook_recipient_check_probe" }] });
		});
	});
});
