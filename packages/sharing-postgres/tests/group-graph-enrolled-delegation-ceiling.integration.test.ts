/**
 * ROLEBOOK-111 on the enrolled writer: with a `groupGraph` adapter, an enrolled tenant's
 * `changeRole`/`revokeMember` of a team the manager is not in reads that team's own row (attested
 * on the snapshot's graph decision), runs the delegation ceiling, and never treats the target as
 * one of the manager's groups (no `SELF_PROMOTION`). Hierarchy control requires the checked `pg`
 * executor, so this skips unless ROLEBOOK_POSTGRES_TEST_URL is set (PGlite cannot enter it).
 */
import { describe, expect, test } from "bun:test";
import {
	canonicalPolicyJson,
	definePolicy,
	type ResourceRef,
	trustedResource,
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
const TENANT = "tceiling";
const OWNER: ResourceRef = { type: "user", id: "owner" };
const MANAGER: ResourceRef = { type: "user", id: "manager" };
const ADMIN: ResourceRef = { type: "tenant_admin", id: "admin" };
const contractors: ResourceRef = { type: "team", id: "contractors" };
const writers: ResourceRef = { type: "team", id: "writers" };
const readers: ResourceRef = { type: "team", id: "readers" };
const crew: ResourceRef = { type: "team", id: "crew" };
const project = { type: "project", id: "project-1" } as const;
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
		project: { actions: ["read", "write", "export", "delete", "move", "manage"] },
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
				{ effect: "allow" as const, permission: "project:write" },
				{ effect: "allow" as const, permission: "project:export" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_contractor: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "deny" as const, permission: "project:export" },
			],
		},
		project_writer: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:write" },
			],
		},
		project_viewer: {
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

/** Directory membership: the manager is in `crew` only, never in the teams it tries to manage. */
const directTeams: Readonly<Record<string, readonly ResourceRef[]>> = { manager: [crew] };

function schemaName(): string {
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const name = `rb_ggc_${suffix}`;
	if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("unsafe schema");
	return name;
}

/** Run `body` against a freshly enrolled tenant whose project has the five seeded memberships. */
async function withEnrolledTenant(
	managerHints: readonly ResourceRef[],
	body: (world: {
		readonly as: (
			actor: ResourceRef,
		) => ReturnType<Awaited<ReturnType<typeof createVersionedSharing>>["forTenant"]>;
		readonly memberRole: (subject: ResourceRef) => Promise<string | undefined>;
	}) => Promise<void>,
): Promise<void> {
	if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	const schema = schemaName();
	const quotedSchema = quoteIdentifier(schema);
	const profile = { schema, prefix: "rolebook_control" } as const;
	const policyStore = { schema, tablePrefix: "rolebook" } as const;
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
		const identity = (
			subject: ResourceRef,
			assignments: readonly unknown[] = [],
			groups: readonly ResourceRef[] = [],
		) =>
			run(
				`INSERT INTO ${quoteIdentifier([schema, "identity_projection"])}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $json$${JSON.stringify(assignments)}$json$::jsonb, $json$${JSON.stringify(groups)}$json$::jsonb, '{}'::jsonb, NULL)`,
				[TENANT, subject.type, subject.id],
			);
		await identity(OWNER, [
			{ subject: OWNER, role: "control", scope: { resource: ADMIN, appliesTo: "self" } },
		]);
		// The local projection's team hints for the manager; the directory supersedes them.
		await identity(MANAGER, [], managerHints);
		for (const team of [contractors, writers, readers, crew]) await identity(team);
		const executor = createPgExecutor(pool);
		const store = createPostgresPolicyStore({ executor, ...policyStore });
		const digest = policyDigest(policy);
		const at = new Date("2026-01-01T00:00:00.000Z");
		await store.saveVersion({
			version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: OWNER },
			audit: {
				id: "00000000-0000-4000-8000-000000000031",
				action: "policy.version_saved",
				digest,
				actor: OWNER,
				occurredAt: at,
			},
		});
		const pointer = await store.readActivePointer();
		expect(
			await store.activate({
				digest,
				expectedGeneration: pointer.generation,
				activatedAt: at,
				activatedBy: OWNER,
				audit: {
					id: "00000000-0000-4000-8000-000000000032",
					action: "policy.activated",
					digest,
					actor: OWNER,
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
				directory: {
					async readDirectTeams(input: { readonly subject: ResourceRef }) {
						return directTeams[input.subject.id] ?? [];
					},
					async readEndpoint() {
						return { present: true as const, incarnation: "1" };
					},
				},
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
						memberRoles: {
							manager: "project_manager",
							contractor: "project_contractor",
							writer: "project_writer",
							viewer: "project_viewer",
						},
						actions: {
							read: "project:read",
							write: "project:write",
							export: "project:export",
							delete: "project:delete",
							move: "project:move",
						},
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
		const ownerControl = control.forTenant({ tenantId: TENANT, actor: OWNER });
		expect(await ownerControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
		expect(await ownerControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
		expect(
			await ownerControl.structure.create({
				resource: project,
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
		const as = (actor: ResourceRef) => sharing.forTenant({ tenantId: TENANT, actor });
		for (const [subject, role] of [
			[MANAGER, "manager"],
			[contractors, "contractor"],
			[writers, "writer"],
			[readers, "viewer"],
			[crew, "viewer"],
		] as const) {
			expect(
				await as(OWNER).execute({
					kind: "grantRole",
					resource: project,
					subject,
					role,
					idempotencyKey: `grant-${subject.id}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		}
		const memberRole = async (subject: ResourceRef) => {
			const rows = await run(
				`SELECT role FROM ${quoteIdentifier([schema, "project_rolebook_member"])} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
				[TENANT, project.id, subject.type, subject.id],
			);
			return (rows as { role: string }[])[0]?.role;
		};
		await body({ as, memberRole });
	} finally {
		await pool.end();
		await run(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
		await admin.close();
	}
}

describe("enrolled group graph delegation ceiling (ROLEBOOK-111)", () => {
	for (const variant of [
		{ name: "directory lineage", hints: [] },
		{ name: "stale projection team hints", hints: [contractors, writers] },
	] as const) {
		native(
			`${variant.name}: an outside team's deny or higher role is FORBIDDEN, not SELF_PROMOTION`,
			async () => {
				await withEnrolledTenant(variant.hints, async ({ as, memberRole }) => {
					for (const team of [contractors, writers]) {
						expect(
							await as(MANAGER).execute({
								kind: "changeRole",
								resource: project,
								subject: team,
								role: "viewer",
								idempotencyKey: `change-${team.id}`,
							}),
						).toMatchObject({ ok: false, code: "FORBIDDEN" });
						expect(
							await as(MANAGER).execute({
								kind: "revokeMember",
								resource: project,
								subject: team,
								idempotencyKey: `revoke-${team.id}`,
							}),
						).toMatchObject({ ok: false, code: "FORBIDDEN" });
					}
					expect(await memberRole(contractors)).toBe("contractor");
					expect(await memberRole(writers)).toBe("writer");
					// A role within the manager's ceiling still changes and revokes.
					expect(
						await as(MANAGER).execute({
							kind: "changeRole",
							resource: project,
							subject: readers,
							role: "manager",
							idempotencyKey: "change-readers",
						}),
					).toMatchObject({ ok: true, code: "APPLIED" });
					expect(await memberRole(readers)).toBe("manager");
					expect(
						await as(MANAGER).execute({
							kind: "revokeMember",
							resource: project,
							subject: readers,
							idempotencyKey: "revoke-readers",
						}),
					).toMatchObject({ ok: true, code: "APPLIED" });
					expect(await memberRole(readers)).toBeUndefined();
					// The manager's own directory team is still its group: changing it is self-promotion.
					expect(
						await as(MANAGER).execute({
							kind: "changeRole",
							resource: project,
							subject: crew,
							role: "viewer",
							idempotencyKey: "change-crew",
						}),
					).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
				});
			},
			60_000,
		);
	}
});

native("enrolled upgrades respect the management deadline", async () => {
	await withEnrolledTenant([], async ({ as }) => {
		const end = new Date(Date.now() + 3600000);
		expect(
			await as(OWNER).execute({
				kind: "changeRole",
				resource: project,
				subject: MANAGER,
				role: "manager",
				expiresAt: end,
				idempotencyKey: "bound-manager",
			}),
		).toMatchObject({ code: "APPLIED" });
		const change = {
			kind: "changeRole",
			resource: project,
			subject: readers,
			role: "manager",
		} as const;
		expect(
			await as(MANAGER).execute({ ...change, idempotencyKey: "upgrade-permanent" }),
		).toMatchObject({ code: "FORBIDDEN" });
		expect(
			await as(MANAGER).execute({ ...change, expiresAt: end, idempotencyKey: "upgrade-bounded" }),
		).toMatchObject({ code: "APPLIED" });
	});
});
