/**
 * Enrolled grant while the adapter owns a graph option and no Gg row exists yet.
 * Hierarchy control requires the checked `pg` executor, so this skips unless
 * ROLEBOOK_POSTGRES_TEST_URL is set. PGlite cannot enter that constructor.
 */
import { expect, test } from "bun:test";
import {
	canonicalPolicyJson,
	definePolicy,
	trustedResource,
	type ResourceRef,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyControl,
	postgresHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { quoteIdentifier } from "../src/schema.js";
import { postgresTestUrl } from "./postgres-gate.js";

const native = postgresTestUrl ? test : test.skip;
const TENANT = "tenrolled";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const BEA: ResourceRef = { type: "user", id: "bea" };
const ADMIN: ResourceRef = { type: "tenant_admin", id: "admin" };
const HIERARCHY_ACTIONS = [
	"root_create",
	"root_place",
	"enroll",
	"activate",
	"release",
	"repair",
] as const;

const policy = definePolicy({
	resources: {
		tenant_admin: { actions: [...HIERARCHY_ACTIONS] },
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: HIERARCHY_ACTIONS.map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_member: {
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
	},
});

const hierarchyCommands = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: { project: { delete: "project:delete", move: "project:move" } },
} as const;

function schemaName(): string {
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const name = `rb_gg_${suffix}`;
	if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("unsafe schema");
	return name;
}

native(
	"an enrolled grant applies through an absent graph, and a quarantined graph stays unavailable",
	async () => {
		if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
		const schema = schemaName();
		const quotedSchema = quoteIdentifier(schema);
		const profile = { schema, prefix: "rolebook_control" } as const;
		const policyStore = { schema, tablePrefix: "rolebook" } as const;
		const tables = hierarchyControlTables(profile);
		const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 });
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 2,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog`,
		});
		const run = (sql: string, values?: readonly unknown[]) =>
			values === undefined ? admin.unsafe(sql) : admin.unsafe(sql, values as never[]);
		try {
			await run(`CREATE SCHEMA ${quotedSchema}`);
			await run(`SET search_path TO ${quotedSchema}, pg_catalog`);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "project"])} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			const resource = {
				resourceType: "project",
				table: [schema, "project"] as const,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				hierarchyControl: profile,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {}),
			} as const;
			for (const migration of createResourceSharingMigrations(resource)) await run(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await run(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore,
				profiles: [profile],
			}))
				await run(migration.sql);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "tenant_admin"])} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "tenant_admin"])} (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
				[TENANT],
			);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "identity_projection"])} (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
			const assignments = JSON.stringify([
				{ subject: ACTOR, role: "control", scope: { resource: ADMIN, appliesTo: "self" } },
			]);
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "identity_projection"])}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES
  ($1, 'user', 'ada', true, 1, $ada$${assignments}$ada$::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
  ($1, 'user', 'bea', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[TENANT],
			);
			const executor = createPgExecutor(pool);
			const store = createPostgresPolicyStore({ executor, ...policyStore });
			const digest = policyDigest(policy);
			const at = new Date("2026-01-01T00:00:00.000Z");
			await store.saveVersion({
				version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: ACTOR },
				audit: {
					id: "00000000-0000-4000-8000-000000000021",
					action: "policy.version_saved",
					digest,
					actor: ACTOR,
					occurredAt: at,
				},
			});
			const pointer = await store.readActivePointer();
			expect(
				await store.activate({
					digest,
					expectedGeneration: pointer.generation,
					activatedAt: at,
					activatedBy: ACTOR,
					audit: {
						id: "00000000-0000-4000-8000-000000000022",
						action: "policy.activated",
						digest,
						actor: ACTOR,
						occurredAt: at,
					},
				}),
			).toMatchObject({ status: "activated" });
			const integrity = createPostgresBootstrapIntegrity({
				profile,
				policyStore,
				descriptor: {
					resourceType: "tenant_admin",
					schema,
					table: "tenant_admin",
					tenantColumn: "workspace_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			});
			const projection = createPostgresLocalIdentityProjection({
				table: [schema, "identity_projection"],
			});
			const directory = {
				async readDirectTeams() {
					return [];
				},
				async readEndpoint() {
					return { present: false as const };
				},
			};
			const adapter = createPostgresSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				fencePolicy: createPostgresPolicyFence(policyStore),
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity,
					directory,
				},
			});
			const bound = bindHierarchyCommandConfiguration(
				policy,
				{ project: { management: { members: "project:manage" } } },
				hierarchyCommands,
			);
			const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
			configurePostgresAdapterHierarchyReads(adapter, {
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: integrity,
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter,
							ownershipRole: "project_owner",
							memberRoles: { member: "project_member" },
							actions: { read: "project:read", delete: "project:delete", move: "project:move" },
							management: {
								members: "project:manage",
								invitations: "project:manage",
								ownership: "project:manage",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						throw new Error("External identity forbidden");
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
				seed: "require-active",
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const control = createPostgresHierarchyControl({
				sharing,
				policy,
				commands: hierarchyCommands,
				bootstrap: integrity,
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
			});
			const operations = postgresHierarchyControlOperations(control);
			if (!operations) throw new Error("missing hierarchy operations");
			const actorControl = control.forTenant({ tenantId: TENANT, actor: ACTOR });
			expect(await actorControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
				status: "enrolled",
			});
			expect(await operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
			expect(await actorControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
				status: "activated",
			});
			expect(
				await actorControl.structure.create({
					resource: { type: "project", id: "project-1" },
					parent: null,
					occurredAt: at,
					createResource: async (tx) => {
						await tx.query(
							`INSERT INTO ${quoteIdentifier([schema, "project"])} (workspace_id, id, version) VALUES ($1, 'project-1', 'v1')`,
							[TENANT],
						);
						return "applied";
					},
				}),
			).toMatchObject({ status: "applied" });
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "project-1" },
					subject: BEA,
					role: "member",
					idempotencyKey: "grant-under-absent-graph",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			const members = await run(
				`SELECT subject_id FROM ${quoteIdentifier([schema, "project_rolebook_member"])} WHERE tenant_id = $1 AND resource_id = $2`,
				[TENANT, "project-1"],
			);
			expect(members).toEqual([{ subject_id: "bea" }]);
			const graph = await run(
				`SELECT tenant_id FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(graph).toEqual([]);
			const configuration = `sha256:${"ab".repeat(32)}`;
			await run(
				`INSERT INTO ${quoteIdentifier(tables.groupGraph)} (
  tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability
) VALUES ($1, $2, 'team', 'quarantined', 0, 1, 0, $3, 'tenant_admin', 'admin', '1', $4, 'control-binding', 'graph-binding', $5, 'registry_incarnation')`,
				[
					TENANT,
					tables.profileId,
					integrity.descriptorDigest,
					integrity.policyStoreId,
					configuration,
				],
			);
			await expect(
				sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "project-1" },
					subject: { type: "user", id: "cy" },
					role: "member",
					idempotencyKey: "grant-under-quarantine",
				}),
			).rejects.toMatchObject({ reason: "graph_quarantined" });
			expect(
				await run(
					`SELECT subject_id FROM ${quoteIdentifier([schema, "project_rolebook_member"])} WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_id`,
					[TENANT, "project-1"],
				),
			).toEqual([{ subject_id: "bea" }]);
		} finally {
			await pool.end();
			await run(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
			await admin.close();
		}
	},
);
