/**
 * Nested graph on the production `pg` driver (v4 §11). Skips unless ROLEBOOK_POSTGRES_TEST_URL
 * is set. The coordinator runner injects that URL; this file does not read credentials.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
} from "@rolebook/sharing";
import {
	defineGroupGraphCommands,
	resolveStoredLineage,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Client } from "pg";
import {
	confirmPostgresGroupGraphIntegrity,
	createPostgresGroupGraphFacade,
} from "../src/group-graph-commands.js";
import { admitPostgresGroupGraph } from "../src/group-graph-fence.js";
import { postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPostgresPolicyStore } from "../src/policy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import type { ParameterizedSqlExecutor } from "../src/sql.js";
import {
	activateBaselinePolicy,
	backendPid,
	createHierarchyFixture,
	deferred,
	executorFor,
	sqlState,
	waitForLockWait,
	type HierarchyFixture,
} from "./hierarchy-pg-harness.js";
import { postgresLegacyRoleUrl, postgresRequired, postgresTestUrl } from "./postgres-gate.js";

const native = postgresTestUrl ? describe : describe.skip;
const tenant = "t-native";
const otherTenant = "t-other";
const actor: ResourceRef = { type: "user", id: "ada" };
const admin: ResourceRef = { type: "tenant_admin", id: "admin" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };
const left: ResourceRef = { type: "team", id: "left" };
const right: ResourceRef = { type: "team", id: "right" };

const actions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

function graphPolicy() {
	return definePolicy({
		resources: {
			tenant_admin: { actions: [...actions] },
			folder: { actions: ["read", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: actions.map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			folder_owner: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:delete" },
					{ effect: "allow" as const, permission: "folder:move" },
					{ effect: "allow" as const, permission: "folder:manage" },
				],
			},
			folder_member: {
				scope: "folder",
				rules: [{ effect: "allow" as const, permission: "folder:read" }],
			},
		},
	});
}

native("postgres 18 nested graph on the production driver", () => {
	let fixture: HierarchyFixture | undefined;

	afterEach(async () => {
		await fixture?.close();
		fixture = undefined;
	});

	test("activates, races opposite links, fences membership, rejects a stale repair receipt, and denies a legacy role", async () => {
		fixture = await createHierarchyFixture(3);
		const current = fixture;
		await current.seedBootstrap(tenant);
		const connection = (index: number) => {
			const value = current.connections[index];
			if (!value) throw new Error(`missing postgres connection ${index}`);
			return value;
		};
		await connection(0).unsafe(
			`CREATE TABLE team (
  tenant_id text NOT NULL,
  id text NOT NULL,
  incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id)
)`,
		);
		await connection(0).unsafe(
			`CREATE TABLE team_member (
  tenant_id text NOT NULL,
  team_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id)
)`,
		);
		const readEndpoint = async (executor: ParameterizedSqlExecutor, group: ResourceRef) => {
			if (group.type !== "team") return { present: false as const };
			const result = await executor.query<{ team_id?: unknown; incarnation?: unknown }>(
				`SELECT id::text AS team_id, incarnation::text AS incarnation
FROM team WHERE tenant_id = $1 AND id::text = $2 FOR SHARE`,
				[tenant, group.id],
			);
			const incarnation = result.rows.find((row) => row.team_id === group.id)?.incarnation;
			return typeof incarnation === "string" && incarnation.length > 0
				? { present: true as const, incarnation }
				: { present: false as const };
		};
		const policy = graphPolicy();
		const primaryExecutor = executorFor(connection(0));
		await activateBaselinePolicy(primaryExecutor, current.policyStore, policy);
		const policyStore = createPostgresPolicyStore({
			executor: primaryExecutor,
			schema: current.policyStore.schema,
			tablePrefix: current.policyStore.tablePrefix,
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					folder: {
						adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
						ownershipRole: "folder_owner",
						memberRoles: { member: "folder_member" },
						actions: { read: "folder:read", delete: "folder:delete", move: "folder:move" },
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
					},
				},
			}),
			policyStore,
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
		await connection(0).unsafe(
			`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, subject_type, id))`,
		);
		await connection(0).unsafe(
			`INSERT INTO identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[
				tenant,
				JSON.stringify([
					{
						subject: actor,
						role: "control",
						scope: { resource: admin, appliesTo: "self" },
					},
				]),
			],
		);
		const identity = createPostgresLocalIdentityProjection({
			table: [current.schema, "identity_projection"],
		});
		const commands = defineGroupGraphCommands(policy, {
			bootstrapType: "tenant_admin",
			actions: {
				activate: "tenant_admin:graph_activate",
				link: "tenant_admin:graph_link",
				unlink: "tenant_admin:graph_unlink",
				repairUnlink: "tenant_admin:graph_repair_unlink",
				heightRepair: "tenant_admin:graph_height_repair",
				release: "tenant_admin:graph_release",
			},
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [],
		});
		const facadeFor = (index: number) =>
			createPostgresGroupGraphFacade({
				executor: executorFor(connection(index)),
				tables: current.tables,
				teamType: "team",
				identityStability: "registry_incarnation",
				authority: {
					actor,
					commands,
					integrity: current.bootstrap,
					policyStore,
					sharing,
					identity,
					registry: (tx) => ({
						readEndpoint: (group) => readEndpoint(tx, group),
					}),
				},
			});
		const primary = facadeFor(0);
		expect(await primary.activate(tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const teamIds = [
			"child",
			"parent",
			"left",
			"right",
			...Array.from({ length: 32 }, (_, n) => `c${n}`),
		];
		for (const id of teamIds) {
			await connection(0).unsafe(
				`INSERT INTO team (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
				[tenant, id],
			);
		}
		// Hold an endpoint after initial authorization until the control identity expires.
		const graphPid = await backendPid(connection(0));
		await connection(1).unsafe(
			"UPDATE identity_projection SET expires_at = clock_timestamp() + interval '3 seconds' WHERE tenant_id = $1",
			[tenant],
		);
		let pendingLink: Promise<unknown> | undefined;
		await executorFor(connection(1)).transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query("SELECT id FROM team WHERE tenant_id = $1 AND id = 'child' FOR UPDATE", [
				tenant,
			]);
			pendingLink = primary.link(tenant, child, parent).catch((error: unknown) => error);
			await waitForLockWait(current.observer, graphPid);
			await tx.query(
				"SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at - clock_timestamp()))) FROM identity_projection WHERE tenant_id = $1",
				[tenant],
			);
		});
		expect(await pendingLink).toMatchObject({ reason: "identity_unavailable" });
		await connection(1).unsafe(
			"UPDATE identity_projection SET expires_at = NULL WHERE tenant_id = $1",
			[tenant],
		);
		expect(await primary.link(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		const [forward, backward] = await Promise.all([
			facadeFor(1).link(tenant, left, right),
			facadeFor(2).link(tenant, right, left),
		]);
		const effects = [forward, backward].map((result) =>
			result.status === "applied" ? result.effect : result.status,
		);
		expect(effects.filter((effect) => effect === "change")).toHaveLength(1);
		expect(effects).toContain("refused");

		const held = deferred<boolean>();
		const ready = deferred<boolean>();
		const membershipHold = executorFor(connection(1)).transaction(
			{ isolationLevel: "serializable" },
			async (tx) => {
				await tx.query(`LOCK TABLE team_member IN SHARE MODE`);
				ready.resolve(true);
				await held.promise;
			},
		);
		await ready.promise;
		const waiter = await backendPid(connection(2));
		const insert = executorFor(connection(2)).transaction(
			{ isolationLevel: "serializable" },
			async (tx) => {
				await tx.query(
					`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES ($1, 'child', 'ada')`,
					[tenant],
				);
			},
		);
		await waitForLockWait(current.observer, waiter);
		held.resolve(true);
		await membershipHold;
		await insert;

		for (const id of Array.from({ length: 32 }, (_, n) => `c${n}`))
			expect(await primary.link(tenant, { type: "team", id }, parent)).toMatchObject({
				status: "applied",
				effect: "change",
			});
		const profile = {
			tenantId: tenant,
			profileId: current.tables.profileId,
			groupType: "team" as const,
			identityStability: "registry_incarnation" as const,
		};
		let queries = 0;
		await executorFor(connection(0)).transaction({ isolationLevel: "serializable" }, async (tx) => {
			const counting = {
				query: async (sql: string, values?: readonly unknown[]) => {
					queries += 1;
					return tx.query(sql, values as never);
				},
			};
			const store = postgresGroupGraphStore(counting as never, current.tables, profile);
			const resolved = await resolveStoredLineage(
				profile,
				store,
				{ readEndpoint: async () => ({ present: true as const, incarnation: "1" }) },
				"active",
				[{ type: "team", id: "c0" }],
			);
			expect(resolved.ok).toBe(true);
		});
		expect(queries, `lineage queries for one child among 32 = ${queries}`).toBeLessThan(64);

		await connection(0).unsafe(
			`UPDATE ${quoteIdentifier(current.tables.groupNode)} SET down = 9 WHERE tenant_id = $1 AND group_id = 'child'`,
			[tenant],
		);
		await connection(0).unsafe(
			`UPDATE identity_projection SET eligible = false, revision = revision + 1 WHERE tenant_id = $1 AND id = 'ada'`,
			[tenant],
		);
		expect(await primary.link(tenant, child, parent)).toMatchObject({ status: "denied" });
		await connection(0).unsafe(
			`UPDATE identity_projection SET eligible = true, revision = revision + 1 WHERE tenant_id = $1 AND id = 'ada'`,
			[tenant],
		);
		expect(
			await confirmPostgresGroupGraphIntegrity(
				{
					executor: primaryExecutor,
					tables: current.tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: current.bootstrap,
				},
				{ tenantId: tenant, starts: [child] },
			),
		).toMatchObject({
			status: "applied",
			effect: "quarantined",
		});
		expect(await primary.release(tenant)).toMatchObject({ status: "refused" });
		const graphState = async () => {
			const result = await primaryExecutor.query<{ state: string }>(
				`SELECT state FROM ${quoteIdentifier(current.tables.groupGraph)} WHERE tenant_id = $1`,
				[tenant],
			);
			return result.rows[0]?.state;
		};
		expect(await graphState()).toBe("quarantined");
		const finishRepair = async (start: boolean) => {
			let progress: { phase: string; lifecycleGeneration: string } | undefined;
			let resume = start;
			for (let step = 0; step < 48; step += 1) {
				const batch = await primary.repairBatch(tenant, resume, 64);
				resume = false;
				expect(batch.status).toBe("applied");
				if (batch.status !== "applied" || batch.progress === undefined)
					throw new Error("repair batch did not report progress");
				progress = batch.progress;
				if (progress.phase === "complete" || progress.phase === "failed") break;
			}
			expect(progress?.phase).toBe("complete");
			if (progress === undefined) throw new Error("repair progress missing");
			return progress;
		};
		const heldRepair = await finishRepair(true);
		const cached = JSON.parse(JSON.stringify(heldRepair)) as {
			phase: string;
			lifecycleGeneration: string;
		};
		cached.phase = "complete";
		cached.lifecycleGeneration = "999";
		const restarted = await primary.repairBatch(tenant, true, 64);
		expect(restarted.status).toBe("applied");
		if (restarted.status !== "applied" || restarted.progress === undefined)
			throw new Error("restarted repair did not report progress");
		expect(restarted.progress.phase).not.toBe("complete");
		expect(await primary.release(tenant)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		expect(await graphState()).toBe("quarantined");
		expect(cached.phase).toBe("complete");
		expect(cached.lifecycleGeneration).toBe("999");
		expect(heldRepair.phase).toBe("complete");
		const currentRepair = await finishRepair(false);
		expect(currentRepair.lifecycleGeneration).not.toBe(heldRepair.lifecycleGeneration);
		expect(await primary.release(tenant)).toMatchObject({
			status: "applied",
			effect: "released",
		});
		expect(await graphState()).toBe("active");
		await connection(0).unsafe(
			`UPDATE ${quoteIdentifier(current.tables.groupNode)} SET down = 9 WHERE tenant_id = $1 AND group_id = 'child'`,
			[tenant],
		);
		expect(
			await confirmPostgresGroupGraphIntegrity(
				{
					executor: primaryExecutor,
					tables: current.tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: current.bootstrap,
				},
				{ tenantId: tenant, starts: [child] },
			),
		).toMatchObject({ status: "applied", effect: "quarantined" });
		const context = {
			writerBarrier: current.tables,
			groupSubjectTypes: new Set(["team"]),
			options: {
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation" as const,
					directory: {
						readDirectTeams: async () => [],
						readEndpoint: async (input: {
							executor: ParameterizedSqlExecutor;
							group: ResourceRef;
						}) => readEndpoint(input.executor, input.group),
					},
				},
			},
		} as unknown as Parameters<typeof admitPostgresGroupGraph>[0];
		await expect(
			executorFor(connection(0)).transaction({ isolationLevel: "serializable" }, (tx) =>
				admitPostgresGroupGraph(context, tx, tenant),
			),
		).rejects.toBeInstanceOf(HierarchyUnavailableError);
		const other = await executorFor(connection(0)).transaction(
			{ isolationLevel: "serializable" },
			(tx) => admitPostgresGroupGraph(context, tx, otherTenant),
		);
		expect(other.kind).toBe("nested");
		if (other.kind === "nested") expect(other.row).toBeNull();

		if (!postgresLegacyRoleUrl) {
			if (postgresRequired) throw new Error("ROLEBOOK_POSTGRES_LEGACY_ROLE_URL is required");
			console.warn("legacy-role denial was not run: ROLEBOOK_POSTGRES_LEGACY_ROLE_URL is unset");
			return;
		}
		const legacy = new Client({ connectionString: postgresLegacyRoleUrl });
		await legacy.connect();
		try {
			for (const table of [
				current.tables.groupGraph,
				current.tables.groupNode,
				current.tables.groupEdge,
				current.tables.groupRepair,
			]) {
				let failed = false;
				try {
					await legacy.query(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`);
				} catch (error) {
					failed = true;
					expect(sqlState(error)).toBe("42501");
				}
				expect(failed).toBe(true);
			}
		} finally {
			await legacy.end();
		}
	});
});
