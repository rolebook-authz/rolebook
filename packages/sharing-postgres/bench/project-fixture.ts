import { trustedResource } from "@rolebook/core";
import type { TenantIdentityAdapter } from "@rolebook/sharing";
import type { Pool } from "pg";
import {
	ACTOR_ASSIGNMENTS,
	PROTOTYPE_TENANT,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	createPgExecutor,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "../src/index.js";

export async function setupProjects(pool: Pool, schema: string, count: number) {
	const executor = createPgExecutor(pool);
	await pool.query(`CREATE SCHEMA ${schema}`);
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "project", id: String(row.id) },
				[{ type: "workspace", id: String(row.workspace_id) }],
				{ public: row.visibility === "public" },
			),
	};
	await pool.query(
		`CREATE TABLE "${schema}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL DEFAULT 'private', PRIMARY KEY (workspace_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(resource))
		await pool.query(migration.sql);
	await pool.query(
		`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	await pool.query(
		`INSERT INTO "${schema}".identity_projection VALUES ($1, 'user', 'alice', true, 1, $2::jsonb, '[]', '{}', NULL), ($1, 'user', 'owner', true, 1, '[]', '[]', '{}', NULL)`,
		[PROTOTYPE_TENANT, JSON.stringify(ACTOR_ASSIGNMENTS)],
	);
	// Initialized resources, written in bulk (owner rows directly, as initialization would).
	await pool.query(
		`INSERT INTO "${schema}".project SELECT $1, 'r' || lpad(n::text, $3, '0'), '1', 'private' FROM generate_series(1, $2) AS n`,
		[PROTOTYPE_TENANT, count, String(count).length],
	);
	await pool.query(
		`INSERT INTO "${schema}".project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT $1, id, 'user', 'owner', clock_timestamp(), 'user', 'owner' FROM "${schema}".project`,
		[PROTOTYPE_TENANT],
	);
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapter = createPostgresSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		pageIdentity: { source: identity, resolver: projection.identity },
	});
	return { adapter, identity };
}
