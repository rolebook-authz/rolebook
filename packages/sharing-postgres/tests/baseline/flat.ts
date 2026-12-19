/**
 * TEST-ONLY. The flat legacy strict Sharing baseline fixture: 13,000 projects in one tenant, an
 * expired membership prefix, owned and shared ranges and one team. Never imported by production
 * code and not exported from any package root.
 *
 * The expected grants are written here by hand from the fixture layout, never read from the
 * database or produced by the code under test:
 *
 * | rows          | owner         | alice member               | team eng member |
 * | ------------- | ------------- | -------------------------- | --------------- |
 * | 00001 - 03000 | owner_other   | viewer, expired 2020-02-01 | -               |
 * | 03001 - 05000 | alice         | -                          | viewer          |
 * | 05001 - 08000 | owner_other   | viewer                     | viewer          |
 * | 08001 - 13000 | owner_other   | viewer                     | -               |
 *
 * So alice may read proj_03001 through proj_13000 (10,000 grants) and nothing before them.
 */
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import type { Pool } from "pg";
import {
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "../../src/index.js";
import { createPostgresLocalIdentityProjection } from "../../src/local-identity-projection.js";

export interface FlatSeedOptions {
	/** Fresh schema that seedFlat creates. */
	readonly schema: string;
	/** False omits the 3,000 expired memberships. */
	readonly expiredPrefix: boolean;
	/** 0 to 63 groups team:g01 onward without rows, default 0. */
	readonly extraGroups?: number;
}

export interface FlatSeed {
	readonly tenantId: "tenant_1";
	/** user:alice */
	readonly actor: ResourceRef;
	/** team:eng first, then extras. */
	readonly groups: readonly ResourceRef[];
	/** [schema, "project"], text keys. */
	readonly descriptor: PostgresResourceDescriptor;
	readonly projection: ReturnType<typeof createPostgresLocalIdentityProjection>;
	/** proj_03001 to proj_13000, written by hand. */
	readonly expectedGrants: readonly string[];
}

export const FLAT_TENANT = "tenant_1" as const;
export const FLAT_ACTOR: ResourceRef = Object.freeze({ type: "user", id: "alice" });
export const FLAT_TEAM: ResourceRef = Object.freeze({ type: "team", id: "eng" });
export const FLAT_ROWS = 13_000;
/** Expiry of alice's prefix memberships and the creation time of every sharing row. */
export const FLAT_PREFIX_EXPIRY = "2020-02-01T00:00:00.000Z";
export const FLAT_CREATED_AT = "2020-01-01T00:00:00.000Z";

/** The fixture's policy: owner allows project:*, viewer reads, blocked denies reading. */
export const FLAT_POLICY = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
	},
});

/** Sharing labels: viewer and blocked members, project_owner ownership. */
export const FLAT_MEMBER_ROLES = Object.freeze({
	viewer: "project_viewer",
	blocked: "project_blocked",
} as const);
export const FLAT_OWNERSHIP_ROLE = "project_owner" as const;

/** The project ID of a 1-based row number, zero-padded to five digits. */
export function flatId(row: number): string {
	return `proj_${String(row).padStart(5, "0")}`;
}

/**
 * proj_03001 through proj_13000 in numeric order, built from the hand-written interval only. It
 * never reads SQL, rows or the implementation under test.
 */
export function flatExpectedGrants(): readonly string[] {
	return Object.freeze(Array.from({ length: 10_000 }, (_, i) => flatId(3001 + i)));
}

/** Every project row, proj_00001 through proj_13000, in numeric order. */
export function flatAllIds(): readonly string[] {
	return Object.freeze(Array.from({ length: FLAT_ROWS }, (_, i) => flatId(1 + i)));
}

/** team:eng first, then team:g01 onward. */
export function flatGroups(extraGroups = 0): readonly ResourceRef[] {
	return Object.freeze([
		FLAT_TEAM,
		...Array.from({ length: extraGroups }, (_, i) =>
			Object.freeze({ type: "team", id: `g${String(i + 1).padStart(2, "0")}` }),
		),
	]);
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** The descriptor every adapter of the fixture uses: trusted projects, no ancestors, no facts. */
export function flatDescriptor(schema: string): PostgresResourceDescriptor {
	return Object.freeze({
		resourceType: "project",
		table: [schema, "project"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {}),
	});
}

/**
 * Create `options.schema` and seed the fixture into it. Every statement names the schema, and the
 * caller's pool must give each connection that same schema as its search path. The result holds no
 * database client.
 */
export async function seedFlat(client: Pool, options: FlatSeedOptions): Promise<FlatSeed> {
	const { schema, expiredPrefix } = options;
	const extraGroups = options.extraGroups ?? 0;
	if (!SCHEMA_NAME.test(schema)) throw new TypeError("schema must be a plain lowercase identifier");
	if (typeof expiredPrefix !== "boolean") throw new TypeError("expiredPrefix must be a boolean");
	if (!Number.isInteger(extraGroups) || extraGroups < 0 || extraGroups > 63)
		throw new RangeError("extraGroups must be an integer from 0 to 63");
	const groups = flatGroups(extraGroups);
	const descriptor = flatDescriptor(schema);
	const q = (table: string) => `"${schema}"."${table}"`;

	await client.query(`CREATE SCHEMA "${schema}"`);
	await client.query(
		`CREATE TABLE ${q("project")} (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(descriptor))
		await client.query(migration.sql);
	await client.query(
		`CREATE TABLE ${q("identity_projection")} (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`,
	);

	const seeded = await client.connect();
	try {
		await seeded.query("BEGIN");
		await seeded.query(
			`INSERT INTO ${q("project")} (tenant_id, id, version, rolebook_sharing_revision)
SELECT $1, 'proj_' || lpad(n::text, 5, '0'), '1', 1 FROM generate_series(1, $2::int) AS n ORDER BY n`,
			[FLAT_TENANT, FLAT_ROWS],
		);
		await seeded.query(
			`INSERT INTO ${q("project_rolebook_owner")}
  (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
SELECT $1, 'proj_' || lpad(n::text, 5, '0'), 'user',
  CASE WHEN n BETWEEN 3001 AND 5000 THEN 'alice' ELSE 'owner_other' END,
  $3::timestamptz, 'user', 'sys', 'inc_' || n
FROM generate_series(1, $2::int) AS n ORDER BY n`,
			[FLAT_TENANT, FLAT_ROWS, FLAT_CREATED_AT],
		);
		const member = (subject: ResourceRef, from: number, to: number, expiresAt: string | null) =>
			seeded.query(
				`INSERT INTO ${q("project_rolebook_member")}
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT $1, 'proj_' || lpad(n::text, 5, '0'), $2, $3, 'viewer', $6::timestamptz, 'user', 'sys', $7::timestamptz
FROM generate_series($4::int, $5::int) AS n ORDER BY n`,
				[FLAT_TENANT, subject.type, subject.id, from, to, FLAT_CREATED_AT, expiresAt],
			);
		if (expiredPrefix) await member(FLAT_ACTOR, 1, 3000, FLAT_PREFIX_EXPIRY);
		await member(FLAT_ACTOR, 5001, 13_000, null);
		await member(FLAT_TEAM, 3001, 8000, null);
		await seeded.query(
			`INSERT INTO ${q("identity_projection")}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, '[]'::jsonb, $4::jsonb, '{}'::jsonb, NULL)`,
			[FLAT_TENANT, FLAT_ACTOR.type, FLAT_ACTOR.id, JSON.stringify(groups)],
		);
		await seeded.query("COMMIT");
	} catch (error) {
		await seeded.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		seeded.release();
	}
	for (const table of ["project", "project_rolebook_owner", "project_rolebook_member"])
		await client.query(`ANALYZE ${q(table)}`);

	return Object.freeze({
		tenantId: FLAT_TENANT,
		actor: FLAT_ACTOR,
		groups,
		descriptor,
		projection: createPostgresLocalIdentityProjection({
			table: [schema, "identity_projection"],
		}),
		expectedGrants: flatExpectedGrants(),
	});
}
