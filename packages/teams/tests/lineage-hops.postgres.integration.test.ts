/**
 * Host PostgreSQL evidence for the frozen four-hop and five-hop cases.
 *
 * Skips unless ROLEBOOK_POSTGRES_TEST_URL is set. The coordinator runs it after
 * `bun run build` in `@rolebook/sharing`, `@rolebook/sharing-postgres`, and `@rolebook/teams`:
 * `bun test packages/teams/tests/lineage-hops.postgres.integration.test.ts --timeout 60000`
 * from the repository root. This file does not print the connection string.
 *
 * The graph profile is the explicit fixture schema and `rolebook_control` prefix. The pool
 * search path only places this package's unqualified sharing-family tables in that schema.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	createHierarchyControlMigrations,
	createPgExecutor,
	createPolicyCatalogRegistrationMigrations,
	createPolicyStoreMigrations,
	createPostgresGroupGraphControl,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	hierarchyControlTables,
	quoteIdentifier,
	type ParameterizedSqlExecutor,
} from "@rolebook/sharing-postgres";
import { Client, Pool } from "pg";
import { capabilityStatus } from "../../sharing-testkit/prototypes/relationship-acceptance/capabilities.js";
import {
	frozenLineageHopCases,
	type FrozenRef,
} from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import { resolveTeamLineage, withTeamLineage } from "../src/index.js";
import { createPostgresTeamLineageDirectory } from "../src/sql.js";
import { proveFrozenLineageHops } from "./lineage-hop-proof.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (!url && required)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");
if (!url)
	console.warn(
		"\n! SKIPPING Teams four/five-hop PostgreSQL evidence: ROLEBOOK_POSTGRES_TEST_URL is not set.\n" +
			"  Build @rolebook/sharing, @rolebook/sharing-postgres, and @rolebook/teams, then run\n" +
			"  bun test packages/teams/tests/lineage-hops.postgres.integration.test.ts --timeout 60000\n",
	);

const postgresDescribe = url ? describe : describe.skip;
const hops = frozenLineageHopCases();
const { four, five } = hops;
const tenant = "a71";
const owner: ResourceRef = { type: "user", id: "owner" };
const control: ResourceRef = { type: "user", id: "ada" };
const admin: ResourceRef = { type: "tenant_admin", id: "admin" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;
const controlPolicy = definePolicy({
	resources: { tenant_admin: { actions: [...graphActions] } },
	roles: {
		control: {
			scope: "tenant_admin",
			rules: graphActions.map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		bootstrap_owner: {
			scope: "tenant_admin",
			rules: [{ effect: "allow" as const, permission: "tenant_admin:graph_activate" }],
		},
	},
});
const graphActionNames = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;
function decimal(value: unknown, label: string): string {
	if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)) return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
	if (typeof value === "bigint" && value >= 0n) return value.toString();
	throw new Error(`${label} is not a decimal`);
}

function chain(entry: typeof four): FrozenRef[] {
	const first = entry.lineage.parents[0];
	if (!first) throw new Error(`${entry.id} has no links`);
	return [first.child, ...entry.lineage.parents.map((link) => link.parent)];
}

postgresDescribe("host PostgreSQL", () => {
	test("four parent links reach the subject and the fifth link and read do not truncate", async () => {
		expect(capabilityStatus("sharing.group-lineage/1")).toBe("delegated");
		const subject = four.subject;
		const resource = four.resource;
		if (resource.type !== "document") throw new Error("fixture resource");
		const ancestors = four.ancestors.map((ancestor) => ({ type: ancestor.type, id: ancestor.id }));
		const teamIds = [...new Set(chain(five).map((group) => group.id))];
		const schema = `rb_hops_${randomBytes(8).toString("hex")}`;
		const profile = { schema, prefix: "rolebook_control" } as const;
		const names = hierarchyControlTables(profile);
		const node = quoteIdentifier([schema, names.names.groupNode]);
		const edge = quoteIdentifier([schema, names.names.groupEdge]);
		const graph = quoteIdentifier([schema, names.names.groupGraph]);
		const adminClient = new Client({
			connectionString: url,
			application_name: `rolebook-teams-hops:${schema}`,
		});
		adminClient.on("error", () => undefined);
		await adminClient.connect();
		const pool = new Pool({
			connectionString: url,
			max: 4,
			application_name: `rolebook-teams-hops:${schema}`,
			options: `-c search_path="${schema}",pg_catalog`,
		});
		try {
			await adminClient.query(`CREATE SCHEMA "${schema}"`);
			await adminClient.query(`SET search_path TO "${schema}", pg_catalog`);
			await adminClient.query(`CREATE TABLE "${schema}".document (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			await adminClient.query(`CREATE TABLE "${schema}".tenant_admin (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			await adminClient.query(`CREATE TABLE "${schema}".team (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
			await adminClient.query(`CREATE TABLE "${schema}".team_member (
  tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
			await adminClient.query(`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
			const descriptor = {
				resourceType: resource.type,
				table: [schema, "document"] as const,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "document",
				hierarchyControl: profile,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) => {
					const id = String(row.id);
					if (id !== resource.id) throw new Error(`unexpected document ${id}`);
					return trustedResource({ type: resource.type, id }, ancestors, {});
				},
			};
			for (const migration of createResourceSharingMigrations(descriptor))
				await adminClient.query(migration.sql);
			for (const migration of createHierarchyControlMigrations(profile))
				await adminClient.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await adminClient.query(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore: { schema, tablePrefix: "rolebook" },
				profiles: [profile],
			}))
				await adminClient.query(migration.sql);
			await adminClient.query(
				`INSERT INTO "${schema}".document (workspace_id, id, version) VALUES ($1, $2, '1')`,
				[tenant, resource.id],
			);
			await adminClient.query(
				`INSERT INTO "${schema}".tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, $2, 'v1', '1')`,
				[tenant, admin.id],
			);
			for (const id of teamIds) {
				await adminClient.query(
					`INSERT INTO "${schema}".team (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
					[tenant, id],
				);
			}
			for (const group of four.lineage.direct) {
				await adminClient.query(
					`INSERT INTO "${schema}".team_member (tenant_id, team_id, user_id) VALUES ($1, $2, $3)`,
					[tenant, group.id, subject.id],
				);
			}
			await adminClient.query(
				`INSERT INTO "${schema}".identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, true, 1, $3::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($4, 'user', $5, true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[
					tenant,
					control.id,
					JSON.stringify([
						{
							subject: control,
							role: "control",
							scope: { resource: admin, appliesTo: "self" },
						},
					]),
					tenant,
					subject.id,
				],
			);
			const executor = createPgExecutor(pool);
			const store = createPostgresPolicyStore({
				executor,
				schema,
				tablePrefix: "rolebook",
			});
			const listed = createPostgresLocalIdentityProjection({
				table: [schema, "identity_projection"],
			});
			const teamDirectory = createPostgresTeamLineageDirectory(
				{
					team: { table: [schema, "team"], idColumn: "id", tenantColumn: "tenant_id" },
					member: {
						table: [schema, "team_member"],
						teamIdColumn: "team_id",
						subjectIdColumn: "user_id",
						tenantColumn: "tenant_id",
					},
				},
				{ identityStability: "registry_incarnation", incarnationColumn: "incarnation" },
			);
			const registry = (tx: ParameterizedSqlExecutor, tenantId: string) => ({
				async readEndpoint(group: ResourceRef) {
					return teamDirectory.readEndpoint({ executor: tx, tenantId, group });
				},
			});
			const versioned = await createVersionedSharing({
				definition: defineSharing({
					policy: controlPolicy,
					resources: {
						tenant_admin: {
							adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
							ownershipRole: "bootstrap_owner",
							memberRoles: { control: "control" },
							actions: {
								graph_activate: "tenant_admin:graph_activate",
								graph_link: "tenant_admin:graph_link",
								graph_unlink: "tenant_admin:graph_unlink",
								graph_repair_unlink: "tenant_admin:graph_repair_unlink",
								graph_height_repair: "tenant_admin:graph_height_repair",
								graph_release: "tenant_admin:graph_release",
							},
							management: {
								members: "tenant_admin:graph_link",
								invitations: "tenant_admin:graph_link",
								ownership: "tenant_admin:graph_activate",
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
				invitationTokens: createHmacInvitationTokens(invitationKey),
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const controlOptions = {
				executor,
				profile,
				teamType: "team" as const,
				identityStability: "registry_incarnation" as const,
				policy: controlPolicy,
				bootstrapType: "tenant_admin",
				actions: graphActionNames,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				policyStore: store,
				sharing: versioned,
				identity: listed,
				bootstrap: {
					policyStore: { schema, tablePrefix: "rolebook" },
					descriptor: {
						resourceType: "tenant_admin",
						schema,
						table: "tenant_admin",
						tenantColumn: "workspace_id",
						idColumn: "id",
						versionColumn: "version",
						incarnationColumn: "incarnation",
					},
				} as const,
				registry,
			};
			const opened = createPostgresGroupGraphControl({ ...controlOptions, actor: control });
			const reader = {
				async readNode(group: ResourceRef) {
					const result = await executor.query<{
						down: number;
						parent_set_revision: string;
						registry_incarnation: string | null;
					}>(
						`SELECT down, parent_set_revision::text AS parent_set_revision, registry_incarnation
FROM ${node} WHERE tenant_id = $1 AND group_type = $2 AND group_id = $3`,
						[tenant, group.type, group.id],
					);
					const row = result.rows[0];
					if (!row) return null;
					return {
						tenantId: tenant,
						profileId: names.profileId,
						groupType: group.type,
						groupId: group.id,
						down: Number(row.down),
						parentSetRevision: decimal(row.parent_set_revision, "parent_set_revision"),
						registryIncarnation: row.registry_incarnation,
					};
				},
				async readParentEdges(child: ResourceRef, limit: number) {
					const result = await executor.query<{
						parent_type: string;
						parent_id: string;
						child_down: number;
					}>(
						`SELECT parent_type, parent_id, child_down FROM ${edge}
WHERE tenant_id = $1 AND child_type = $2 AND child_id = $3
ORDER BY parent_type, parent_id LIMIT $4`,
						[tenant, child.type, child.id, limit],
					);
					return result.rows.map((row) => ({
						tenantId: tenant,
						profileId: names.profileId,
						childType: child.type,
						childId: child.id,
						parentType: row.parent_type,
						parentId: row.parent_id,
						childDown: Number(row.child_down),
					}));
				},
			};
			const generation = async (): Promise<string> => {
				const result = await executor.query<{ lifecycle_generation: string }>(
					`SELECT lifecycle_generation::text AS lifecycle_generation FROM ${graph} WHERE tenant_id = $1`,
					[tenant],
				);
				const row = result.rows[0];
				return row ? decimal(row.lifecycle_generation, "lifecycle") : "absent";
			};
			const graphState = async (): Promise<string | undefined> => {
				const result = await executor.query<{ state: string }>(
					`SELECT state FROM ${graph} WHERE tenant_id = $1`,
					[tenant],
				);
				return result.rows[0]?.state;
			};
			const source = {
				profileId: names.profileId,
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				async teamExists(input: { readonly team: ResourceRef }) {
					const endpoint = await teamDirectory.readEndpoint({
						executor,
						tenantId: tenant,
						group: input.team,
					});
					return endpoint.present;
				},
				async readGraphToken() {
					return generation();
				},
				resolve(input: { readonly subject: ResourceRef }) {
					return teamDirectory
						.readDirectTeams({ executor, tenantId: tenant, subject: input.subject })
						.then(async (direct) => {
							const token = await generation();
							return resolveTeamLineage({
								profile: {
									tenantId: tenant,
									profileId: names.profileId,
									groupType: "team",
									identityStability: "registry_incarnation",
								},
								graph:
									token === "absent"
										? "absent"
										: (await graphState()) === "quarantined"
											? "quarantined"
											: "active",
								directGroups: direct,
								reader,
								registry: {
									async readEndpoint(group: ResourceRef) {
										return teamDirectory.readEndpoint({ executor, tenantId: tenant, group });
									},
								},
							});
						});
				},
			};
			const identity = withTeamLineage(
				{
					async resolvePrincipal(input): Promise<TenantPrincipal> {
						const known =
							input.tenantId === tenant &&
							input.subject.type === "user" &&
							(input.subject.id === subject.id || input.subject.id === owner.id);
						return {
							eligible: known,
							subject: { type: input.subject.type, id: input.subject.id },
							tenantScope: { type: "workspace", id: input.tenantId },
							assignments: [],
							authorizationFacts: [],
						};
					},
					async matchesInvitationRecipient() {
						return false;
					},
				} satisfies TenantIdentityAdapter,
				source,
			);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: opened.integrity,
					directory: teamDirectory,
				},
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy: definePolicy(hops.policy as never),
					resources: {
						document: {
							adapter,
							ownershipRole: "document_owner",
							memberRoles: { document_viewer: "document_viewer" },
							actions: { read: "document:read" },
							management: {
								members: "document:manage_members",
								invitations: "document:manage_members",
								ownership: "document:manage_members",
							},
						},
					},
				}),
				identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				mutationBackoffMs: () => 0,
			});
			expect(
				await adapter.initializeResource({
					tenantId: tenant,
					resourceId: resource.id,
					owner,
					actor: owner,
					occurredAt: new Date("2026-11-16T00:00:00.000Z"),
				}),
			).toBe("applied");
			await proveFrozenLineageHops({
				profileId: names.profileId,
				sharing,
				activate: () => opened.facade.activate(tenant),
				link: (_tenantId, child, parent) => opened.facade.link(tenant, child, parent),
				linkAs: (actor, _tenantId, child, parent) =>
					createPostgresGroupGraphControl({ ...controlOptions, actor }).facade.link(
						tenant,
						child,
						parent,
					),
				resolve: (_tenantId, actor) => source.resolve({ subject: actor }),
				identity: (_tenantId, actor) =>
					identity.resolvePrincipal({ tenantId: tenant, subject: actor }),
				graphState: () => graphState(),
				async edgeCount() {
					const result = await executor.query<{ count: number | bigint | string }>(
						`SELECT count(*) AS count FROM ${edge} WHERE tenant_id = $1`,
						[tenant],
					);
					return Number(result.rows[0]?.count ?? 0);
				},
				generation: () => generation(),
				async plantEdge(_tenantId, child, parent) {
					const height = await executor.query<{ down: number }>(
						`SELECT down FROM ${node} WHERE tenant_id = $1 AND group_type = $2 AND group_id = $3`,
						[tenant, child.type, child.id],
					);
					await executor.query(
						`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES ($1, $2, $3, 0, 1, '1')`,
						[tenant, parent.type, parent.id],
					);
					await executor.query(
						`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES ($1, $2, $3, $4, $5, $6)`,
						[tenant, child.type, child.id, parent.type, parent.id, Number(height.rows[0]?.down)],
					);
				},
				listCandidates: () =>
					adapter.listCandidates({
						tenantId: tenant,
						principals: [subject],
						includeAllTenantResources: false,
						resourceIds: [],
						limit: 10,
					}),
				readAccess: (_tenantId, resourceId, actor) =>
					adapter.readAccess({
						tenantId: tenant,
						resourceId,
						requiredEligibleSubjects: [actor],
						requestingPrincipals: [actor],
					}),
			});
		} finally {
			await pool.end();
			await adminClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
			await adminClient.end();
		}
	});
});
