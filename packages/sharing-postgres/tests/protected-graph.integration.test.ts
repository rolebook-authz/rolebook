/**
 * Protected #189 once a group graph exists, on real PostgreSQL.
 *
 * Graph-only: A is absent, so the flat route must still take B then Gg before the journal,
 * qualify the nested principal, and refuse unqualified lifecycle before effects.
 * Combined: A and Gg. Floor 2 is accepted only after Gg S. A flat adapter stays unavailable
 * before the journal. Historical receipts are returned after the current admission gate.
 *
 * Skips unless ROLEBOOK_POSTGRES_TEST_URL is set. The native runner injects that URL.
 */
import { expect, spyOn, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import {
	canonicalPolicyJson,
	definePolicy,
	trustedResource,
	type ResourceRef,
} from "@rolebook/core";
import { createDelegatedDispatch, createSharingHandler } from "@rolebook/server";
import {
	createDelegatedAttemptSealer,
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	HierarchyUnavailableError,
	policyDigest,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Client, Pool } from "pg";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyControl,
	postgresHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	applyPostgresMigrations,
	createPolicyCatalogRegistrationMigrations,
	createPolicyStoreMigrations,
	createPostgresGroupGraphControl,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteReceipts,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	hierarchyControlTables,
	quoteIdentifier,
	sharingTables,
	type ParameterizedSqlExecutor,
	type ProtectedUpdateGuard,
	ProtectedWriteDeniedError,
	ProtectedWriteTimeoutError,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { commitWhileWorkWaits } from "./membership-lock-race.js";
import { postgresTestUrl } from "./postgres-gate.js";

const native = postgresTestUrl ? test : test.skip;
const TENANT = "tenant";
const ADA: ResourceRef = { type: "user", id: "ada" };
const BEA: ResourceRef = { type: "user", id: "bea" };
const NED: ResourceRef = { type: "user", id: "ned" };
const OUTSIDER: ResourceRef = { type: "user", id: "outsider" };
const INVITATION_KEY = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const GRAPH_ACTIONS = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;
const HIERARCHY_ACTIONS = [
	"root_create",
	"root_place",
	"enroll",
	"activate",
	"release",
	"repair",
] as const;

function schemaName(): string {
	const name = `rb_pw_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("unsafe schema");
	return name;
}

function deferred() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function refusal(operation: Promise<unknown>): Promise<unknown> {
	try {
		await operation;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the operation to be refused");
}

const GRAPH_ACTION_NAMES = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

function projectPolicy(hierarchy: boolean) {
	const control = hierarchy
		? [...GRAPH_ACTION_NAMES, ...HIERARCHY_ACTIONS]
		: [...GRAPH_ACTION_NAMES];
	return definePolicy({
		resources: {
			tenant_admin: { actions: control },
			project: { actions: ["read", "update", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: control.map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
					{ effect: "allow" as const, permission: "project:manage" },
				],
			},
			project_editor: {
				scope: "project",
				rules: [
					{ effect: "allow" as const, permission: "project:read" },
					{ effect: "allow" as const, permission: "project:update" },
				],
			},
			project_blocked: {
				scope: "project",
				rules: [{ effect: "deny" as const, permission: "project:update" }],
			},
		},
	});
}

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

native(
	"graph-only protected writes admit Gg before lookup and keep unqualified entries unavailable",
	async () => {
		if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
		const schema = schemaName();
		const quotedSchema = quoteIdentifier(schema);
		const profile = { schema, prefix: "rolebook_control" } as const;
		const policyStoreConfig = { schema, tablePrefix: "rolebook" } as const;
		const tables = hierarchyControlTables(profile);
		const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 });
		const pool = new Pool({
			connectionString: postgresTestUrl,
			// The paused flat read, the paused protected write, and activate() each hold a connection.
			max: 4,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog`,
		});
		const run = (statement: string, parameters?: readonly unknown[]) =>
			parameters === undefined
				? admin.unsafe(statement)
				: admin.unsafe(statement, parameters as never[]);
		const project = quoteIdentifier([schema, "project"]);
		const descriptor = {
			resourceType: "tenant_admin",
			schema,
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		} as const;
		try {
			await run(`CREATE SCHEMA ${quotedSchema}`);
			await run(`SET search_path TO ${quotedSchema}, pg_catalog`);
			await run(`CREATE TABLE ${project} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			for (const id of ["project-a", "project-b", "project-c", "project-d", "project-new"])
				await run(
					`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, $2, 'v1', 'private')`,
					[TENANT, id],
				);
			const resource = {
				resourceType: "project",
				table: [schema, "project"] as const,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				hierarchyControl: profile,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {
						visibility: String(row.visibility),
					}),
			} as const;
			const names = sharingTables(resource);
			for (const migration of createResourceSharingMigrations(resource)) await run(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await run(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore: policyStoreConfig,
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
			await run(`CREATE TABLE ${quoteIdentifier([schema, "team"])} (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL, PRIMARY KEY (tenant_id, id))`);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "team_member"])} (
  tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
			for (const id of ["child", "parent", "leaf", "blocker"])
				await run(
					`INSERT INTO ${quoteIdentifier([schema, "team"])} (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
					[TENANT, id],
				);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "identity_projection"])} (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "identity_projection"])}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'bea', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'ned', true, 1, $3::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'outsider', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[
					TENANT,
					JSON.stringify([
						{
							subject: ADA,
							role: "control",
							scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
						},
					]),
					JSON.stringify([
						{
							subject: { type: "team", id: "blocker" },
							role: "project_blocked",
							scope: { resource: { type: "project", id: "project-a" }, appliesTo: "self" },
						},
					]),
				],
			);
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "team_member"])} (tenant_id, team_id, user_id) VALUES ($1, 'child', 'bea'), ($1, 'leaf', 'ned')`,
				[TENANT],
			);
			const executor = createPgExecutor(pool);
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "protected" }),
			);
			const policy = projectPolicy(false);
			const store = createPostgresPolicyStore({ executor, ...policyStoreConfig });
			const digest = policyDigest(policy);
			const at = new Date("2026-01-01T00:00:00.000Z");
			await store.saveVersion({
				version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: ADA },
				audit: {
					id: "00000000-0000-4000-8000-0000000000a1",
					action: "policy.version_saved",
					digest,
					actor: ADA,
					occurredAt: at,
				},
			});
			const pointer = await store.readActivePointer();
			expect(
				await store.activate({
					digest,
					expectedGeneration: pointer.generation,
					activatedAt: at,
					activatedBy: ADA,
					audit: {
						id: "00000000-0000-4000-8000-0000000000a2",
						action: "policy.activated",
						digest,
						actor: ADA,
						occurredAt: at,
					},
				}),
			).toMatchObject({ status: "activated" });
			const projection = createPostgresLocalIdentityProjection({
				table: [schema, "identity_projection"],
			});
			const teamTable = quoteIdentifier([schema, "team"]);
			const memberTable = quoteIdentifier([schema, "team_member"]);
			const directory = {
				async lockMembership(input: { readonly executor: ParameterizedSqlExecutor }) {
					await input.executor.query(`LOCK TABLE ${memberTable} IN SHARE MODE`);
				},
				async readDirectTeams(input: {
					readonly executor: ParameterizedSqlExecutor;
					readonly tenantId: string;
					readonly subject: ResourceRef;
					readonly lock?: "share" | "none";
				}) {
					const share = input.lock === "none" ? "" : " FOR SHARE";
					const result = await input.executor.query<{ team_id: string }>(
						`SELECT team_id FROM ${memberTable} WHERE tenant_id = $1 AND user_id = $2 ORDER BY team_id${share}`,
						[input.tenantId, input.subject.id],
					);
					return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
				},
				async readEndpoint(input: {
					readonly executor: ParameterizedSqlExecutor;
					readonly tenantId: string;
					readonly group: ResourceRef;
					readonly lock?: "share" | "none";
				}) {
					if (input.group.type !== "team") return { present: false as const };
					const share = input.lock === "none" ? "" : " FOR SHARE";
					const result = await input.executor.query<{ incarnation: string }>(
						`SELECT incarnation FROM ${teamTable} WHERE tenant_id = $1 AND id = $2${share}`,
						[input.tenantId, input.group.id],
					);
					const incarnation = result.rows[0]?.incarnation;
					return typeof incarnation === "string" && incarnation.length > 0
						? { present: true as const, incarnation }
						: { present: false as const };
				},
			};
			const integrity = createPostgresBootstrapIntegrity({
				profile,
				policyStore: policyStoreConfig,
				descriptor,
			});
			const adapter = createPostgresSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				fencePolicy: createPostgresPolicyFence(policyStoreConfig),
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity,
					directory,
				},
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter,
							ownershipRole: "project_owner",
							memberRoles: { editor: "project_editor" },
							actions: {
								read: "project:read",
								update: "project:update",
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
				invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
				seed: "require-active",
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const control = createPostgresGroupGraphControl({
				executor,
				teamType: "team",
				identityStability: "registry_incarnation",
				actor: ADA,
				policy,
				bootstrapType: "tenant_admin",
				actions: GRAPH_ACTIONS,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				profile,
				policyStore: store,
				sharing,
				identity: projection,
				bootstrap: { policyStore: policyStoreConfig, descriptor },
				registry(tx, tenantId) {
					return {
						async readEndpoint(group) {
							return directory.readEndpoint({ executor: tx, tenantId, group });
						},
					};
				},
			});
			expect(control.integrity.descriptorDigest).toBe(integrity.descriptorDigest);
			for (const id of ["project-a", "project-b", "project-c", "project-d"])
				expect(
					await adapter.initializeResource({
						tenantId: TENANT,
						resourceId: id,
						owner: ADA,
						actor: ADA,
						occurredAt: at,
					}),
				).toBe("applied");
			const sharingMember = quoteIdentifier([schema, names.member]);
			await executor.query(
				`INSERT INTO ${sharingMember} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'project-a', 'user', 'bea', 'editor', now(), 'user', 'ada')`,
				[TENANT],
			);
			const incarnation = String(
				(
					await executor.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${quoteIdentifier([schema, names.owner])} WHERE tenant_id = $1 AND resource_id = 'project-a'`,
						[TENANT],
					)
				).rows[0]?.incarnation_id,
			);
			const authority = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "protected-graph",
				authorityEpoch: "epoch",
				journalPrefix: "protected",
				maxLifetimeMs: 15_000,
				managed: {
					target: {
						schema,
						table: "project",
						userColumns: [
							"workspace_id",
							"id",
							"version",
							"visibility",
							"rolebook_sharing_revision",
						],
					},
					fields: [{ field: "visibility", column: "visibility", codec: "text" as const }],
				},
			});
			const scope = authority.forScope({ tenantId: TENANT, actor: BEA });
			const absent = {
				resource: { type: "project", id: "project-a" },
				action: "update",
				incarnationId: incarnation,
				idempotencyKey: "absent-direct",
				payload: { visibility: "open" },
				postVersion: "v2",
			};
			// The flat adapter has no groupGraph option and must keep the policy store's executor.
			// The pause is after the eligibility SELECT, which opens this transaction's snapshot,
			// and before the lock-free Gg lookup. The read takes no B or Gg lock. The protected
			// write already holds B S. activate() is the production facade, blocked on that
			// barrier until the write commits. This is the only activation in this test.
			let pauseFlatRead:
				| { readonly held: ReturnType<typeof deferred>; readonly release: Promise<void> }
				| undefined;
			const flat = createPostgresSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: async (input) => {
					const current = await projection.lockEligibleSubjects(input);
					const gate = pauseFlatRead;
					if (gate) {
						pauseFlatRead = undefined;
						gate.held.resolve();
						await gate.release;
					}
					return current;
				},
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				fencePolicy: createPostgresPolicyFence(policyStoreConfig),
			});
			const flatSharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter: flat,
							ownershipRole: "project_owner",
							memberRoles: { editor: "project_editor" },
							actions: {
								read: "project:read",
								update: "project:update",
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
					async resolvePrincipal({
						tenantId,
						subject,
					}: {
						readonly tenantId: string;
						readonly subject: ResourceRef;
					}) {
						if (tenantId !== TENANT || subject.type !== "user" || subject.id !== BEA.id)
							throw new Error("External identity forbidden");
						return {
							eligible: true as const,
							subject,
							tenantScope: { type: "tenant" as const, id: tenantId },
							assignments: [],
						};
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
				seed: "require-active",
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const flatAuthority = createPostgresProtectedWriteAdapter({
				adapter: flat,
				sharing: flatSharing,
				identity: projection.identity,
				environmentId: "protected-graph",
				authorityEpoch: "epoch",
				journalPrefix: "protected",
			});
			const readHeld = deferred();
			const readRelease = deferred();
			pauseFlatRead = { held: readHeld, release: readRelease.promise };
			let readSettled = false;
			const reading = flatSharing
				.forTenant({ tenantId: TENANT, actor: BEA })
				.authorize({ resource: { type: "project", id: "project-a" }, action: "read" })
				.then(
					(result) => {
						readSettled = true;
						return { ok: true as const, result };
					},
					(error: unknown) => {
						readSettled = true;
						return { ok: false as const, error };
					},
				);
			const held = deferred();
			const started = deferred();
			let racing:
				| Promise<{ ok: true; result: unknown } | { ok: false; error: unknown }>
				| undefined;
			let activating:
				| Promise<{ ok: true; result: unknown } | { ok: false; error: unknown }>
				| undefined;
			try {
				const waitFor = async (signal: Promise<void>, label: string) => {
					const deadline = Date.now() + 8_000;
					for (;;) {
						const ready = await Promise.race([
							signal.then(() => true as const),
							Bun.sleep(20).then(() => false as const),
						]);
						if (ready) return;
						if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
					}
				};
				// Reach the serializable snapshot before the protected writer takes B S.
				const readDeadline = Date.now() + 8_000;
				for (;;) {
					if (readSettled) {
						const outcome = await reading;
						if (!outcome.ok) throw outcome.error;
						throw new Error("graph-absent flat read finished before its snapshot pause");
					}
					const ready = await Promise.race([
						readHeld.promise.then(() => true as const),
						Bun.sleep(20).then(() => false as const),
					]);
					if (ready) break;
					if (Date.now() >= readDeadline)
						throw new Error("timed out waiting for graph-absent flat read");
				}
				racing = scope
					.withAuthorizedTransaction(absent, async (guard: ProtectedUpdateGuard) => {
						const present = await guard.executor.query<{ n: string }>(
							`SELECT count(*)::text AS n FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
							[TENANT],
						);
						expect(Number(present.rows[0]?.n ?? 0)).toBe(0);
						started.resolve();
						await held.promise;
						await guard.executor.query(
							`UPDATE ${project} SET version = 'v2' WHERE workspace_id = $1 AND id = $2`,
							[TENANT, guard.resource.ref.id],
						);
						return { version: "v2" };
					})
					.then(
						(result) => ({ ok: true as const, result }),
						(error: unknown) => ({ ok: false as const, error }),
					);
				await waitFor(started.promise, "graph-absent protected write");
				let activationFinished = false;
				activating = control.facade.activate(TENANT).then(
					(result) => {
						activationFinished = true;
						return { ok: true as const, result };
					},
					(error: unknown) => {
						activationFinished = true;
						return { ok: false as const, error };
					},
				);
				const deadline = Date.now() + 8_000;
				let blockedOnBarrier = false;
				for (;;) {
					if (activationFinished) break;
					const waiting = await admin.unsafe(
						`SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query LIKE $1`,
						[`%${schema}%`],
					);
					const present = await admin.unsafe(
						`SELECT count(*)::text AS n FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
						[TENANT],
					);
					if (Array.isArray(waiting) && waiting.length > 0 && Number(present[0]?.n ?? 0) === 0) {
						blockedOnBarrier = true;
						break;
					}
					if (Date.now() >= deadline)
						throw new Error("timed out waiting for graph activation to block on the barrier");
					await Bun.sleep(15);
				}
				expect(activationFinished).toBe(false);
				expect(blockedOnBarrier).toBe(true);
				held.resolve();
				const written = await racing;
				const activated = await activating;
				if (!written.ok) throw written.error;
				if (!activated.ok) throw activated.error;
				expect(written.result).toMatchObject({ status: "committed" });
				expect(activated.result).toMatchObject({ status: "applied", effect: "activated" });
				expect(
					(
						await executor.query<{ state: string; descriptor: string }>(
							`SELECT state, bootstrap_descriptor AS descriptor FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
							[TENANT],
						)
					).rows[0],
				).toEqual({ state: "active", descriptor: control.integrity.descriptorDigest });
				expect(
					(
						await executor.query<{ version: string }>(
							`SELECT version FROM ${project} WHERE workspace_id = $1 AND id = 'project-a'`,
							[TENANT],
						)
					).rows[0]?.version,
				).toBe("v2");
				readRelease.resolve();
				const decision = await reading;
				if (!decision.ok) throw decision.error;
				expect(decision.result).toMatchObject({ allowed: true });
				const later = await refusal(
					flatSharing
						.forTenant({ tenantId: TENANT, actor: BEA })
						.authorize({ resource: { type: "project", id: "project-a" }, action: "read" }),
				);
				expect(later).toBeInstanceOf(HierarchyUnavailableError);
				expect(later).toMatchObject({ reason: "profile_mismatch" });
			} finally {
				held.resolve();
				readRelease.resolve();
				pauseFlatRead = undefined;
				await Promise.allSettled([
					reading,
					...(racing ? [racing] : []),
					...(activating ? [activating] : []),
				]);
			}
			expect(
				await control.facade.link(
					TENANT,
					{ type: "team", id: "child" },
					{ type: "team", id: "parent" },
				),
			).toMatchObject({ effect: "change" });
			expect(
				await control.facade.link(
					TENANT,
					{ type: "team", id: "leaf" },
					{ type: "team", id: "blocker" },
				),
			).toMatchObject({ effect: "change" });
			await executor.query(
				`DELETE FROM ${sharingMember} WHERE tenant_id = $1 AND subject_id = 'bea'`,
				[TENANT],
			);
			for (const id of ["project-a", "project-b", "project-c", "project-d"])
				await executor.query(
					`INSERT INTO ${sharingMember} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'team', 'parent', 'editor', now(), 'user', 'ada')`,
					[TENANT, id],
				);
			await executor.query(
				`INSERT INTO ${sharingMember} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'project-a', 'user', 'ned', 'editor', now(), 'user', 'ada')`,
				[TENANT],
			);
			const nested = { ...absent, idempotencyKey: "ancestor-allow", postVersion: "v3" };
			const allowed = await scope.withAuthorizedTransaction(nested, async (guard) => {
				await guard.executor.query(
					`UPDATE ${project} SET version = 'v3' WHERE workspace_id = $1 AND id = $2`,
					[TENANT, guard.resource.ref.id],
				);
				return { version: "v3" };
			});
			expect(allowed.status).toBe("committed");
			expect(
				await scope.withAuthorizedTransaction(nested, async () => ({ version: "v3" })),
			).toEqual({
				status: "replayed",
				receipt: allowed.receipt,
			});
			const receipts = createPostgresProtectedWriteReceipts({
				receiptRoute: authority.receiptRoute(),
			});
			expect(
				await receipts.forScope({ tenantId: TENANT, actor: BEA }).lookup({
					idempotencyKey: "ancestor-allow",
				}),
			).toBeDefined();
			expect((await scope.lookupReceipt(absent))?.receiptId).toBeDefined();
			expect(
				(
					await executor.query<{ version: string }>(
						`SELECT version FROM ${project} WHERE id = 'project-a'`,
					)
				).rows[0]?.version,
			).toBe("v3");
			const auditsBefore = Number(
				(
					await executor.query<{ n: string }>(
						`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, names.audit])}`,
					)
				).rows[0]?.n ?? 0,
			);
			const denied = await refusal(
				authority
					.forScope({ tenantId: TENANT, actor: NED })
					.withAuthorizedTransaction(
						{ ...absent, idempotencyKey: "ancestor-deny", postVersion: "v4" },
						async () => ({ version: "v4" }),
					),
			);
			expect(denied).toBeInstanceOf(ProtectedWriteDeniedError);
			expect(
				Number(
					(
						await executor.query<{ n: string }>(
							`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, "protected_receipt_v1"])} WHERE idempotency_key = 'ancestor-deny'`,
						)
					).rows[0]?.n ?? 0,
				),
			).toBe(0);
			expect(
				(
					await executor.query<{ version: string }>(
						`SELECT version FROM ${project} WHERE id = 'project-a'`,
					)
				).rows[0]?.version,
			).toBe("v3");
			expect(
				await refusal(
					authority
						.forScope({ tenantId: TENANT, actor: OUTSIDER })
						.withAuthorizedTransaction(
							{ ...absent, idempotencyKey: "outsider", postVersion: "v4" },
							async () => ({ version: "v4" }),
						),
				),
			).toBeInstanceOf(ProtectedWriteDeniedError);
			const managedIncarnation = String(
				(
					await executor.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${quoteIdentifier([schema, names.owner])} WHERE resource_id = 'project-b'`,
					)
				).rows[0]?.incarnation_id,
			);
			expect(
				(
					await scope.withManagedUpdate({
						resource: { type: "project", id: "project-b" },
						action: "update",
						incarnationId: managedIncarnation,
						idempotencyKey: "managed-ancestor",
						postVersion: "v2",
						expectedVersion: "v1",
						patch: { visibility: "team" },
					})
				).status,
			).toBe("committed");
			const batchIncarnation = async (id: string) =>
				String(
					(
						await executor.query<{ incarnation_id: string }>(
							`SELECT incarnation_id FROM ${quoteIdentifier([schema, names.owner])} WHERE resource_id = $1`,
							[id],
						)
					).rows[0]?.incarnation_id,
				);
			const batchIntent = {
				idempotencyKey: "batch-ancestor",
				updates: [
					{
						resource: { type: "project", id: "project-c" },
						action: "update",
						incarnationId: await batchIncarnation("project-c"),
						expectedVersion: "v1",
						postVersion: "v2",
						patch: { visibility: "c" },
					},
					{
						resource: { type: "project", id: "project-d" },
						action: "update",
						incarnationId: await batchIncarnation("project-d"),
						expectedVersion: "v1",
						postVersion: "v2",
						patch: { visibility: "d" },
					},
				],
			};
			const batch = await scope.withManagedUpdates(batchIntent);
			expect(batch.status).toBe("committed");
			expect(await scope.lookupManagedUpdatesReceipt(batchIntent)).toEqual(batch.receipt);
			expect(
				await refusal(
					scope.withManagedDelete({
						resource: { type: "project", id: "project-a" },
						action: "delete",
						incarnationId: incarnation,
						idempotencyKey: "graph-delete",
						expectedVersion: "v3",
					}),
				),
			).toMatchObject({ reason: "lineage_invalid" });
			let deleteCalled = false;
			expect(
				await refusal(
					adapter.withLifecycleTransaction((tx) =>
						adapter.resourceDeletedInTransaction(tx, {
							tenantId: TENANT,
							resourceId: "project-a",
							actor: ADA,
							requiredEligibleSubjects: [],
							idempotencyKey: "life-delete",
							idempotencyFingerprint: "life-delete",
							occurredAt: at,
							expectedResourceVersion: "v3",
							expectedSharingRevision: "0",
							deleteResource: async () => {
								deleteCalled = true;
								return "applied";
							},
						}),
					),
				),
			).toMatchObject({ reason: "lineage_invalid" });
			expect(deleteCalled).toBe(false);
			let moveCalled = false;
			expect(
				await refusal(
					adapter.withLifecycleTransaction((tx) =>
						adapter.resourceMovedInTransaction(tx, {
							fromTenantId: TENANT,
							toTenantId: TENANT,
							resourceId: "project-a",
							actor: ADA,
							requiredEligibleSubjects: [],
							idempotencyKey: "life-move",
							idempotencyFingerprint: "life-move",
							occurredAt: at,
							expectedResourceVersion: "v3",
							resultingResourceVersion: "v4",
							expectedSharingRevision: "0",
							moveResource: async () => {
								moveCalled = true;
								return "applied";
							},
						}),
					),
				),
			).toMatchObject({ reason: "lineage_invalid" });
			expect(moveCalled).toBe(false);
			expect(
				await refusal(
					adapter.initializeResource({
						tenantId: TENANT,
						resourceId: "project-new",
						owner: ADA,
						actor: ADA,
						occurredAt: at,
					}),
				),
			).toMatchObject({ reason: "lineage_invalid" });
			expect(
				Number(
					(
						await executor.query<{ n: string }>(
							`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, names.owner])} WHERE resource_id = 'project-new'`,
						)
					).rows[0]?.n ?? 0,
				),
			).toBe(0);
			expect(
				Number(
					(
						await executor.query<{ n: string }>(
							`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, names.audit])}`,
						)
					).rows[0]?.n ?? 0,
				),
			).toBe(auditsBefore);
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([schema, "protected_receipt_v1"])} RENAME TO protected_receipt_hidden`,
			);
			const flatLookup = await refusal(
				flatAuthority.forScope({ tenantId: TENANT, actor: BEA }).lookupReceipt(absent),
			);
			expect(flatLookup).toBeInstanceOf(HierarchyUnavailableError);
			expect(flatLookup).toMatchObject({ reason: "profile_mismatch" });
			await executor.query(
				`ALTER TABLE ${quoteIdentifier([schema, "protected_receipt_hidden"])} RENAME TO protected_receipt_v1`,
			);
			expect(await scope.lookupReceipt(nested)).toEqual(allowed.receipt);
			await executor.query(
				`UPDATE ${quoteIdentifier(tables.groupGraph)} SET state = 'quarantined' WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(await refusal(scope.lookupReceipt(nested))).toMatchObject({
				reason: "graph_quarantined",
			});
			expect(
				(
					await executor.query<{ version: string }>(
						`SELECT version FROM ${project} WHERE id = 'project-a'`,
					)
				).rows[0]?.version,
			).toBe("v3");
		} finally {
			await pool.end();
			await run(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
			await admin.close();
		}
	},
	120_000,
);

/** An enrolled tenant with an active group graph: Bea may update `project-1` only through team child. */
async function combinedWorld() {
	if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	const schema = schemaName();
	const quotedSchema = quoteIdentifier(schema);
	const profile = { schema, prefix: "rolebook_control" } as const;
	const policyStoreConfig = { schema, tablePrefix: "rolebook" } as const;
	const tables = hierarchyControlTables(profile);
	const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 });
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const run = (statement: string, parameters?: readonly unknown[]) =>
		parameters === undefined
			? admin.unsafe(statement)
			: admin.unsafe(statement, parameters as never[]);
	const project = quoteIdentifier([schema, "project"]);
	const descriptor = {
		resourceType: "tenant_admin",
		schema,
		table: "tenant_admin",
		tenantColumn: "workspace_id",
		idColumn: "id",
		versionColumn: "version",
		incarnationColumn: "incarnation",
	} as const;
	const close = async () => {
		await pool.end();
		await run(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
		await admin.close();
	};
	try {
		await run(`CREATE SCHEMA ${quotedSchema}`);
		await run(`SET search_path TO ${quotedSchema}, pg_catalog`);
		await run(`CREATE TABLE ${project} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		const resource = {
			resourceType: "project",
			table: [schema, "project"] as const,
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			hierarchyControl: profile,
			delegation: { tablePrefix: "delegated", schema },
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: "project", id: String(row.id) }, [], {
					visibility: String(row.visibility),
				}),
		} as const;
		const names = sharingTables(resource);
		for (const migration of createResourceSharingMigrations(resource)) await run(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await run(migration.sql);
		for (const migration of createPolicyCatalogRegistrationMigrations({
			policyStore: policyStoreConfig,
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
		await run(`CREATE TABLE ${quoteIdentifier([schema, "team"])} (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL, PRIMARY KEY (tenant_id, id))`);
		await run(`CREATE TABLE ${quoteIdentifier([schema, "team_member"])} (
  tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
		for (const id of ["child", "parent", "leaf", "blocker"])
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "team"])} (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
				[TENANT, id],
			);
		await run(`CREATE TABLE ${quoteIdentifier([schema, "identity_projection"])} (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
		await run(
			`INSERT INTO ${quoteIdentifier([schema, "identity_projection"])}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'bea', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'ned', true, 1, $3::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[
				TENANT,
				JSON.stringify([
					{
						subject: ADA,
						role: "control",
						scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
					},
				]),
				JSON.stringify([
					{
						subject: { type: "team", id: "blocker" },
						role: "project_blocked",
						scope: { resource: { type: "project", id: "project-1" }, appliesTo: "self" },
					},
				]),
			],
		);
		await run(
			`INSERT INTO ${quoteIdentifier([schema, "team_member"])} (tenant_id, team_id, user_id) VALUES ($1, 'child', 'bea'), ($1, 'leaf', 'ned')`,
			[TENANT],
		);
		const executor = createPgExecutor(pool);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
		const policy = projectPolicy(true);
		const store = createPostgresPolicyStore({ executor, ...policyStoreConfig });
		const digest = policyDigest(policy);
		const at = new Date("2026-01-01T00:00:00.000Z");
		await store.saveVersion({
			version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: ADA },
			audit: {
				id: "00000000-0000-4000-8000-0000000000b1",
				action: "policy.version_saved",
				digest,
				actor: ADA,
				occurredAt: at,
			},
		});
		const pointer = await store.readActivePointer();
		expect(
			await store.activate({
				digest,
				expectedGeneration: pointer.generation,
				activatedAt: at,
				activatedBy: ADA,
				audit: {
					id: "00000000-0000-4000-8000-0000000000b2",
					action: "policy.activated",
					digest,
					actor: ADA,
					occurredAt: at,
				},
			}),
		).toMatchObject({ status: "activated" });
		const projection = createPostgresLocalIdentityProjection({
			table: [schema, "identity_projection"],
		});
		const faults: { lock: unknown } = { lock: undefined };
		const teamTable = quoteIdentifier([schema, "team"]);
		const memberTable = quoteIdentifier([schema, "team_member"]);
		const directory = {
			async lockMembership(input: { readonly executor: ParameterizedSqlExecutor }) {
				if (faults.lock !== undefined) throw faults.lock;
				await input.executor.query(`LOCK TABLE ${memberTable} IN SHARE MODE`);
			},
			async readDirectTeams(input: {
				readonly executor: ParameterizedSqlExecutor;
				readonly tenantId: string;
				readonly subject: ResourceRef;
				readonly lock?: "share" | "none";
			}) {
				const share = input.lock === "none" ? "" : " FOR SHARE";
				const result = await input.executor.query<{ team_id: string }>(
					`SELECT team_id FROM ${memberTable} WHERE tenant_id = $1 AND user_id = $2 ORDER BY team_id${share}`,
					[input.tenantId, input.subject.id],
				);
				return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
			},
			async readEndpoint(input: {
				readonly executor: ParameterizedSqlExecutor;
				readonly tenantId: string;
				readonly group: ResourceRef;
				readonly lock?: "share" | "none";
			}) {
				if (input.group.type !== "team") return { present: false as const };
				const share = input.lock === "none" ? "" : " FOR SHARE";
				const result = await input.executor.query<{ incarnation: string }>(
					`SELECT incarnation FROM ${teamTable} WHERE tenant_id = $1 AND id = $2${share}`,
					[input.tenantId, input.group.id],
				);
				const incarnation = result.rows[0]?.incarnation;
				return typeof incarnation === "string" && incarnation.length > 0
					? { present: true as const, incarnation }
					: { present: false as const };
			},
		};
		const integrity = createPostgresBootstrapIntegrity({
			profile,
			policyStore: policyStoreConfig,
			descriptor,
		});
		const bound = bindHierarchyCommandConfiguration(
			policy,
			{ project: { management: { members: "project:manage" } } },
			hierarchyCommands,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createPostgresPolicyFence(policyStoreConfig),
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity,
				directory,
			},
		});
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
						memberRoles: { editor: "project_editor" },
						actions: {
							read: "project:read",
							update: "project:update",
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
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			seed: "require-active",
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const hierarchy = createPostgresHierarchyControl({
			sharing,
			policy,
			commands: hierarchyCommands,
			bootstrap: integrity,
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
		});
		const operations = postgresHierarchyControlOperations(hierarchy);
		if (!operations) throw new Error("missing hierarchy operations");
		const actorControl = hierarchy.forTenant({ tenantId: TENANT, actor: ADA });
		expect(await actorControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
		expect(await actorControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
		const floorBefore = await executor.query<{ protocol_floor: number }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(Number(floorBefore.rows[0]?.protocol_floor)).toBe(1);
		expect(
			await actorControl.structure.create({
				resource: { type: "project", id: "project-1" },
				parent: null,
				occurredAt: at,
				createResource: async (tx) => {
					await tx.query(
						`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, 'project-1', 'v1', 'private')`,
						[TENANT],
					);
					return "applied";
				},
			}),
		).toMatchObject({ status: "applied" });
		const control = createPostgresGroupGraphControl({
			executor,
			teamType: "team",
			identityStability: "registry_incarnation",
			actor: ADA,
			policy,
			bootstrapType: "tenant_admin",
			actions: GRAPH_ACTIONS,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			profile,
			policyStore: store,
			sharing,
			identity: projection,
			bootstrap: { policyStore: policyStoreConfig, descriptor },
			registry(tx, tenantId) {
				return {
					async readEndpoint(group) {
						return directory.readEndpoint({ executor: tx, tenantId, group });
					},
				};
			},
		});
		expect(await control.facade.activate(TENANT)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const floorAfter = await executor.query<{ protocol_floor: number }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
			[TENANT],
		);
		expect(Number(floorAfter.rows[0]?.protocol_floor)).toBe(2);
		expect(
			await control.facade.link(
				TENANT,
				{ type: "team", id: "child" },
				{ type: "team", id: "parent" },
			),
		).toMatchObject({ effect: "change" });
		expect(
			await control.facade.link(
				TENANT,
				{ type: "team", id: "leaf" },
				{ type: "team", id: "blocker" },
			),
		).toMatchObject({ effect: "change" });
		const sharingMember = quoteIdentifier([schema, names.member]);
		await executor.query(
			`INSERT INTO ${sharingMember} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'project-1', 'team', 'parent', 'editor', now(), 'user', 'ada'),
       ($1, 'project-1', 'user', 'ned', 'editor', now(), 'user', 'ada')`,
			[TENANT],
		);
		const incarnation = String(
			(
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${quoteIdentifier([schema, names.owner])} WHERE resource_id = 'project-1'`,
				)
			).rows[0]?.incarnation_id,
		);
		const delegatedAttempts = {
			source: {
				async admitLease({
					authority: leased,
				}: Parameters<RestoreEpochAuthority["admitLease"]>[0]) {
					return {
						authority: leased,
						epochSequence: "1",
						generation: "1",
						restoreEpoch: "epoch-1",
						observedAtMs: 0,
						expiresAtMs: 253402300799999,
					};
				},
			},
			key: generateListingCursorKey(),
			application: "tests",
			authoritySet: "sharing",
			now: Date.now,
		};
		const delegatedWriteAuthority = {
			service: createDelegationGrantService({
				model: createDelegationGrantModel({
					delegableOperations: [{ profile: "check", permission: "project:update" }],
				}),
				registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
				receivingAudience: "writes",
			}),
			resolveAnchor: async (
				tx: ParameterizedSqlExecutor,
				tenantId: string,
				ref: { readonly id: string },
			) => {
				const row = (
					await tx.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${quoteIdentifier([schema, names.owner])} WHERE tenant_id = $1 AND resource_id = $2`,
						[tenantId, ref.id],
					)
				).rows[0];
				return row && { incarnationId: row.incarnation_id };
			},
		};
		const authorityWithin = (maxLifetimeMs: number) =>
			createPostgresProtectedWriteAdapter({
				delegatedAttempts,
				delegatedWriteAuthority,
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "protected-combined",
				authorityEpoch: "epoch-1",
				journalPrefix: "protected",
				maxLifetimeMs,
				managed: {
					target: {
						schema,
						table: "project",
						userColumns: [
							"workspace_id",
							"id",
							"version",
							"visibility",
							"rolebook_sharing_revision",
						],
					},
					fields: [{ field: "visibility", column: "visibility", codec: "text" as const }],
				},
			});
		return {
			schema,
			project,
			memberTable,
			resource,
			executor,
			policy,
			policyStoreConfig,
			store,
			projection,
			adapter,
			sharing,
			incarnation,
			at,
			faults,
			delegatedAttempts,
			authorityWithin,
			authority: authorityWithin(15_000),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/** Run `scenario` in a combined world, on real PostgreSQL. */
function combined(
	name: string,
	scenario: (world: Awaited<ReturnType<typeof combinedWorld>>) => Promise<void>,
) {
	native(
		name,
		async () => {
			const world = await combinedWorld();
			try {
				await scenario(world);
			} finally {
				await world.close();
			}
		},
		120_000,
	);
}

combined(
	"combined hierarchy and graph protected writes take Gg before effects and still refuse a flat adapter",
	async ({
		schema,
		project,
		memberTable,
		resource,
		executor,
		policy,
		policyStoreConfig,
		store,
		projection,
		adapter,
		incarnation,
		at,
		authority,
	}) => {
		const intent = {
			resource: { type: "project", id: "project-1" },
			action: "update",
			incarnationId: incarnation,
			idempotencyKey: "combined-ancestor",
			payload: {},
			postVersion: "v2",
		};
		const committed = await authority
			.forScope({ tenantId: TENANT, actor: BEA })
			.withAuthorizedTransaction(intent, async (guard) => {
				await guard.executor.query(
					`UPDATE ${project} SET version = 'v2' WHERE workspace_id = $1 AND id = $2`,
					[TENANT, guard.resource.ref.id],
				);
				return { version: "v2" };
			});
		expect(committed.status).toBe("committed");
		expect(committed.receipt.metadata.schemaVersion).toBe(2);
		expect(
			await authority.forScope({ tenantId: TENANT, actor: BEA }).lookupReceipt(intent),
		).toEqual(committed.receipt);
		// Bea may update only through team child: leaving it while the write waits refuses the write.
		const raced = await commitWhileWorkWaits(
			memberTable,
			`DELETE FROM ${memberTable} WHERE team_id = 'child' AND user_id = 'bea'`,
			() =>
				authority
					.forScope({ tenantId: TENANT, actor: BEA })
					.withAuthorizedTransaction(
						{ ...intent, idempotencyKey: "combined-left-team", postVersion: "v3" },
						async () => ({ version: "v3" }),
					),
		);
		if (raced.status === "fulfilled") throw new Error("a former team member wrote");
		expect(raced.reason).toBeInstanceOf(ProtectedWriteDeniedError);
		await executor.query(
			`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, 'child', 'bea')`,
			[TENANT],
		);
		const denied = await refusal(
			authority
				.forScope({ tenantId: TENANT, actor: NED })
				.withAuthorizedTransaction(
					{ ...intent, idempotencyKey: "combined-deny", postVersion: "v3" },
					async () => ({ version: "v3" }),
				),
		);
		expect(denied).toBeInstanceOf(ProtectedWriteDeniedError);
		expect(
			(
				await executor.query<{ version: string }>(
					`SELECT version FROM ${project} WHERE id = 'project-1'`,
				)
			).rows[0]?.version,
		).toBe("v2");
		expect(
			Number(
				(
					await executor.query<{ n: string }>(
						`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, "protected_receipt_v1"])} WHERE idempotency_key = 'combined-deny'`,
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(0);
		expect(
			await refusal(
				authority.forScope({ tenantId: TENANT, actor: BEA }).withManagedDelete({
					resource: intent.resource,
					action: "delete",
					incarnationId: incarnation,
					idempotencyKey: "combined-delete",
					expectedVersion: "v2",
				}),
			),
		).toMatchObject({ reason: "enrolled" });
		expect(
			await refusal(
				adapter.initializeResource({
					tenantId: TENANT,
					resourceId: "project-new",
					owner: ADA,
					actor: ADA,
					occurredAt: at,
				}),
			),
		).toMatchObject({ reason: "enrolled" });
		const flat = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createPostgresPolicyFence(policyStoreConfig),
		});
		const flatSharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: flat,
						ownershipRole: "project_owner",
						memberRoles: { editor: "project_editor" },
						actions: {
							read: "project:read",
							update: "project:update",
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
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			seed: "require-active",
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const flatAuthority = createPostgresProtectedWriteAdapter({
			adapter: flat,
			sharing: flatSharing,
			identity: projection.identity,
			environmentId: "protected-combined",
			authorityEpoch: "epoch-1",
			journalPrefix: "protected",
		});
		await executor.query(
			`ALTER TABLE ${quoteIdentifier([schema, "protected_receipt_v1"])} RENAME TO protected_receipt_hidden`,
		);
		expect(
			await refusal(flatAuthority.forScope({ tenantId: TENANT, actor: BEA }).lookupReceipt(intent)),
		).toMatchObject({ reason: "profile_mismatch" });
		await executor.query(
			`ALTER TABLE ${quoteIdentifier([schema, "protected_receipt_hidden"])} RENAME TO protected_receipt_v1`,
		);
		expect(
			await authority.forScope({ tenantId: TENANT, actor: BEA }).lookupReceipt(intent),
		).toEqual(committed.receipt);
	},
);

const updateOf = (incarnationId: string, idempotencyKey: string) => ({
	resource: { type: "project", id: "project-1" },
	action: "update",
	incarnationId,
	idempotencyKey,
	payload: {},
	postVersion: "v2",
});

combined(
	"outcome resolution decides from a team change that commits while it waits",
	async ({ authority, delegatedAttempts, executor, incarnation, memberTable }) => {
		const { application, authoritySet } = delegatedAttempts;
		const intent = updateOf(incarnation, "outcome");
		const token = await createDelegatedAttemptSealer({
			...delegatedAttempts,
			authority: { application, authoritySet, environment: "protected-combined", tenant: TENANT },
		}).issue(
			{
				tenantId: TENANT,
				actor: BEA,
				representedSubject: ADA,
				idempotencyKey: intent.idempotencyKey,
				profile: "protected.update",
			},
			intent,
		);
		if (!token) throw new Error("Expected an issued attempt");
		const resolve = () =>
			authority.forScope({ tenantId: TENANT, actor: BEA }).resolveOutcomeForIntent(token, intent);
		expect(await resolve()).toEqual({ status: "void" });
		// Bea joins a team that is not registered, so her lineage cannot be established any more.
		expect(
			await commitWhileWorkWaits(
				memberTable,
				`INSERT INTO ${memberTable} VALUES ('${TENANT}', 'unregistered', 'bea')`,
				resolve,
			),
		).toEqual({ status: "fulfilled", value: { status: "unavailable" } });
		await executor.query(`DELETE FROM ${memberTable} WHERE team_id = 'unregistered'`);
		expect(await resolve()).toEqual({ status: "void" });
	},
);

combined(
	"issuing a delegated grant decides from a team change that commits while it waits",
	async ({ authority, executor, incarnation, memberTable, sharing }) => {
		const handler = createSharingHandler({
			sharing,
			getContext: () => ({ tenantId: TENANT, actor: BEA }),
			delegatedDispatch: createDelegatedDispatch(authority.delegatedDispatchOptions()),
		});
		const { delegated } = createSharingClient({
			baseUrl: "http://rolebook.test",
			fetch: (url, init) => handler(new Request(url, init)),
		});
		const issue = (idempotencyKey: string) =>
			delegated.issueRoot({
				delegate: ADA,
				audience: "writes",
				bounds: {
					operations: [
						{ profile: "check", permission: "project:update", fields: { resourceWide: true } },
					],
					modes: ["check"],
					anchors: [
						{
							resource: { type: "project", id: "project-1" },
							incarnationId: incarnation,
							appliesTo: "self",
						},
					],
					notBefore: 0,
					expiresAt: Date.now() + 60_000,
				},
				maxOnwardHops: 0,
				idempotencyKey,
			});
		expect(await issue("before")).toMatchObject({ ok: true, code: "APPLIED" });
		// Bea joins a team that is not registered: she has no authority left to delegate from.
		expect(
			await commitWhileWorkWaits(
				memberTable,
				`INSERT INTO ${memberTable} VALUES ('${TENANT}', 'unregistered', 'bea')`,
				() => issue("while-joining"),
			),
		).toEqual({ status: "fulfilled", value: { ok: false, code: "UNAVAILABLE" } });
		await executor.query(`DELETE FROM ${memberTable} WHERE team_id = 'unregistered'`);
		expect(await issue("after")).toMatchObject({ ok: true, code: "APPLIED" });
	},
);

combined(
	"checking a delegated grant decides from a team change that commits while it waits",
	async ({ authority, executor, incarnation, memberTable, schema, sharing }) => {
		const delegatedFor = (actor: ResourceRef) => {
			const handler = createSharingHandler({
				sharing,
				getContext: () => ({ tenantId: TENANT, actor }),
				delegatedDispatch: createDelegatedDispatch(authority.delegatedDispatchOptions()),
			});
			return createSharingClient({
				baseUrl: "http://rolebook.test",
				fetch: (url, init) => handler(new Request(url, init)),
			}).delegated;
		};
		const issued = await delegatedFor(BEA).issueRoot({
			delegate: ADA,
			audience: "writes",
			bounds: {
				operations: [
					{ profile: "check", permission: "project:update", fields: { resourceWide: true } },
				],
				modes: ["check"],
				anchors: [
					{
						resource: { type: "project", id: "project-1" },
						incarnationId: incarnation,
						appliesTo: "self",
					},
				],
				notBefore: 0,
				expiresAt: Date.now() + 60_000,
			},
			maxOnwardHops: 0,
			idempotencyKey: "check-root",
		});
		if (!issued.ok) throw new Error("Expected an issued grant");
		const ada = delegatedFor(ADA);
		const check = async () =>
			(
				await ada.check({
					dispatch: { grantId: issued.grantId, representedSubject: BEA, audience: "writes" },
					resource: { type: "project", id: "project-1" },
					permission: "project:update",
				})
			).code;
		const lastEvent = async () =>
			(
				await executor.query(
					`SELECT code, outcome FROM ${quoteIdentifier([schema, "delegated_decision_event_v1"])} ORDER BY created_at DESC, evaluated_at DESC LIMIT 1`,
				)
			).rows[0];
		// The deny on team blocker reaches Bea once she is in leaf, which is linked below blocker.
		const projection = quoteIdentifier([schema, "identity_projection"]);
		await executor.query(
			`UPDATE ${projection} SET assignments = (SELECT assignments FROM ${projection} WHERE id = 'ned'), revision = revision + 1 WHERE id = 'bea'`,
		);
		expect(await check()).toBe("ALLOWED");
		expect(
			await commitWhileWorkWaits(
				memberTable,
				`INSERT INTO ${memberTable} VALUES ('${TENANT}', 'leaf', 'bea')`,
				check,
			),
		).toEqual({ status: "fulfilled", value: "REFUSED" });
		expect(await lastEvent()).toEqual({ code: "REFUSED", outcome: "denied" });
		await executor.query(`DELETE FROM ${memberTable} WHERE team_id = 'leaf' AND user_id = 'bea'`);
		expect(await check()).toBe("ALLOWED");
		expect(
			await commitWhileWorkWaits(
				memberTable,
				`DELETE FROM ${memberTable} WHERE team_id = 'child' AND user_id = 'bea'`,
				check,
			),
		).toEqual({ status: "fulfilled", value: "REFUSED" });
		expect(await lastEvent()).toEqual({ code: "REFUSED", outcome: "denied" });
	},
);

combined(
	"the wait for the team membership lock ends in the database within the protected lifetime",
	async ({ authorityWithin, incarnation, memberTable }) => {
		const lifetimeMs = 200;
		const holder = new Client({ connectionString: postgresTestUrl });
		await holder.connect();
		// Hold back the JavaScript deadline, which has the same length: only the transaction's own
		// limits can then end the wait, whichever of the two would have fired first.
		const schedule = globalThis.setTimeout;
		const deadline = spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...values: unknown[]) => void,
			delay?: number,
			...values: unknown[]
		) =>
			schedule(
				callback,
				delay === lifetimeMs ? 5_000 : delay,
				...values,
			)) as typeof globalThis.setTimeout);
		try {
			await holder.query("BEGIN");
			await holder.query(`LOCK TABLE ${memberTable} IN ROW EXCLUSIVE MODE`);
			const write = refusal(
				authorityWithin(lifetimeMs)
					.forScope({ tenantId: TENANT, actor: BEA })
					.withAuthorizedTransaction(updateOf(incarnation, "bounded"), async () => ({
						version: "v2",
					})),
			);
			// The holder keeps its lock well past the lifetime.
			const failure = await Promise.race([write, Bun.sleep(2_000)]);
			expect(failure).toBeInstanceOf(ProtectedWriteTimeoutError);
			expect(["55P03", "57014"]).toContain((failure as { cause: { code: string } }).cause.code);
			const { rows } = await holder.query(
				"SELECT query FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
				[`LOCK TABLE ${memberTable}%`],
			);
			expect(rows).toEqual([]);
		} finally {
			deadline.mockRestore();
			await holder.query("ROLLBACK");
			await holder.end();
		}
	},
);

combined(
	"a timed-out membership lock is a typed timeout, never the raw database error",
	async ({ authority, faults, incarnation }) => {
		for (const code of ["55P03", "57014"]) {
			faults.lock = { code };
			for (const failure of [
				await refusal(
					authority
						.forScope({ tenantId: TENANT, actor: BEA })
						.withAuthorizedTransaction(updateOf(incarnation, `lock-${code}`), async () => ({
							version: "v2",
						})),
				),
				await refusal(authority.delegatedDispatchOptions().transaction(async () => undefined)),
			]) {
				expect(failure).toBeInstanceOf(ProtectedWriteTimeoutError);
				expect((failure as Error).cause).toEqual({ code });
			}
		}
	},
);

combined(
	"locking a dispatch's resource in an enrolled tenant fences its sharing state",
	async ({ authority, incarnation, project }) => {
		const { transaction, lockResource, loadCheck } = authority.delegatedDispatchOptions();
		if (!lockResource) throw new Error("Expected lockResource()");
		const scope = { tenantId: TENANT, actor: BEA };
		const ref = { type: "project", id: "project-1" };
		const other = new Client({ connectionString: postgresTestUrl });
		await other.connect();
		const bump = `UPDATE ${project} SET rolebook_sharing_revision = rolebook_sharing_revision + 1 WHERE id = 'project-1'`;
		try {
			// A change that commits after the snapshot starts the transaction again.
			let attempts = 0;
			await transaction(async (tx) => {
				attempts += 1;
				await tx.query("SELECT 1");
				if (attempts === 1) await other.query(bump);
				await lockResource(tx, scope, ref);
			});
			expect(attempts).toBe(2);
			// A later one waits for the transaction, which can still load its facts.
			await other.query("SET lock_timeout = '50ms'");
			await transaction(async (tx) => {
				await lockResource(tx, scope, ref);
				await expect(other.query(bump)).rejects.toThrow("lock timeout");
				expect(await loadCheck(tx, scope, ref)).toMatchObject({ incarnationId: incarnation });
			});
			await other.query(bump);
			// Neither a missing resource nor one of another type locks a row, and neither is an error.
			await transaction(async (tx) => {
				await lockResource(tx, scope, { type: "project", id: "missing" });
				await lockResource(tx, scope, { type: "workspace", id: "project-1" });
				await other.query(bump);
			});
		} finally {
			await other.end();
		}
	},
);

combined(
	"in an enrolled tenant, locking one resource also fences membership changes of every other",
	async ({ authority, sharing }) => {
		const { transaction, lockResource } = authority.delegatedDispatchOptions();
		if (!lockResource) throw new Error("Expected lockResource()");
		const scope = { tenantId: TENANT, actor: BEA };
		const elsewhere = { type: "project", id: "another-project" };
		const change = (kind: "changeRole" | "revokeMember") => {
			const resource = { type: "project", id: "project-1" } as const;
			const command = { resource, subject: { type: "user", id: "ned" }, idempotencyKey: kind };
			return sharing
				.forTenant({ tenantId: TENANT, actor: ADA })
				.execute(
					kind === "changeRole" ? { ...command, kind, role: "editor" } : { ...command, kind },
				);
		};
		// A change that commits after the snapshot starts the transaction again.
		let attempts = 0;
		await transaction(async (tx) => {
			attempts += 1;
			await tx.query("SELECT 1");
			if (attempts === 1) expect(await change("changeRole")).toMatchObject({ ok: true });
			await lockResource(tx, scope, elsewhere);
		});
		expect(attempts).toBe(2);
		// A later one waits until the transaction ends.
		let settled = false;
		const { revoking } = await transaction(async (tx) => {
			await lockResource(tx, scope, elsewhere);
			const pending = change("revokeMember").finally(() => {
				settled = true;
			});
			await Bun.sleep(300);
			expect(settled).toBe(false);
			return { revoking: pending };
		});
		expect(await revoking).toMatchObject({ ok: true });
	},
);
