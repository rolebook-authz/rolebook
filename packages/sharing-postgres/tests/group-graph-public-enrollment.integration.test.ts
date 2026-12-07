/**
 * Public graph-first hierarchy enrollment (contract v4 §3) on PostgreSQL 18.
 *
 * `createPostgresGroupGraphControl` is published from the PostgreSQL package index.
 * `createPostgresHierarchyControl` lives in the production source module and is not
 * exported by that index. These tests call the actor-facing repository facade
 * (`forTenant(...).enroll`) and stay inside that distribution boundary. The low-level
 * hierarchy store is not the subject. The only cross-domain check is the persisted
 * bootstrap descriptor. Skips unless ROLEBOOK_POSTGRES_TEST_URL is set; the native runner injects it.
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
	HierarchyUnavailableError,
	type PolicyStore,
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
import { HIERARCHY_CONTROL_PREFIX, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	createPolicyCatalogRegistrationMigrations,
	createPolicyStoreMigrations,
	createPostgresGroupGraphControl,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPostgresPolicyFence } from "../src/policy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import { postgresTestUrl } from "./postgres-gate.js";

const native = postgresTestUrl ? test : test.skip;
const TENANT = "t1";
const EPOCH = "epoch-1";
const alice: ResourceRef = { type: "user", id: "alice" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const graphActions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: {
			actions: [
				"root_create",
				"root_place",
				"enroll",
				"activate",
				"release",
				"repair",
				"graph_activate",
				"graph_link",
				"graph_unlink",
				"graph_repair_unlink",
				"graph_height_repair",
				"graph_release",
			],
		},
		workspace: { actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		operator: {
			scope: "tenant_admin",
			rules: [
				{ effect: "allow", permission: "tenant_admin:enroll" },
				{ effect: "allow", permission: "tenant_admin:activate" },
				...Object.values(graphActions).map((permission) => ({
					effect: "allow" as const,
					permission,
				})),
			],
		},
		workspace_owner: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "workspace:manage" },
			],
		},
		workspace_viewer: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
	},
} as never);

const commandMap = {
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
	types: {
		workspace: { delete: "workspace:delete", move: "workspace:move" },
	},
} as const;

const sharingConfig = (adapter: unknown) => ({
	adapter,
	memberRoles: { viewer: "workspace_viewer" },
	ownershipRole: "workspace_owner",
	actions: { read: "workspace:read" },
	management: {
		members: "workspace:manage",
		invitations: "workspace:manage",
		ownership: "workspace:manage",
	},
});

async function publish(store: PolicyStore) {
	const digest = policyDigest(policy);
	const at = new Date();
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(policy),
			createdAt: at,
			createdBy: alice,
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: alice,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: alice,
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: alice,
			occurredAt: at,
		},
	});
}

type GraphRow = {
	readonly state: string;
	readonly lifecycle: string;
	readonly descriptor: string;
	readonly lock: string;
	readonly allocator: string;
};

type Evidence = {
	readonly admissions: number;
	readonly receipts: number;
	readonly edges: number;
	readonly barrier: { readonly revision: string; readonly mark: string | null } | null;
	readonly graph: GraphRow | null;
};

async function open() {
	if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
	const schema = `rb_enr_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
	const tables = hierarchyControlTables(profile);
	const sql = new Bun.SQL({ url: postgresTestUrl, max: 2 });
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const executor = createPgExecutor(pool);
	const close = async () => {
		await pool.end();
		await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		await sql.close();
	};
	try {
		await sql.unsafe(`CREATE SCHEMA "${schema}"`);
		await sql.unsafe(`SET search_path TO "${schema}", pg_catalog`);
		await sql.unsafe(`CREATE TABLE "${schema}".workspace (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await sql.unsafe(`CREATE TABLE "${schema}".tenant_admin (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await sql.unsafe(`CREATE TABLE "${schema}".tenant_root (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await sql.unsafe(`CREATE TABLE "${schema}".team (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
		await sql.unsafe(`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
		const descriptor = {
			resourceType: "workspace",
			table: [schema, "workspace"] as const,
			sharingTablePrefix: "workspace",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			hierarchyControl: profile,
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: "workspace", id: String(row.id) }, [], {
					visibility: String(row.visibility),
				}),
		};
		for (const migration of createResourceSharingMigrations(descriptor))
			await sql.unsafe(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
		for (const migration of createPolicyCatalogRegistrationMigrations({
			policyStore: { schema, tablePrefix: "rolebook" },
			profiles: [profile],
		}))
			await sql.unsafe(migration.sql);
		const store = createPostgresPolicyStore({ executor, schema });
		expect(await publish(store)).toMatchObject({ status: "activated", generation: "1" });
		await sql.unsafe(
			`INSERT INTO "${schema}".identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'alice', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[
				TENANT,
				JSON.stringify([
					{
						subject: alice,
						role: "operator",
						scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
					},
				]),
			],
		);
		for (const table of ["tenant_admin", "tenant_root"])
			await sql.unsafe(
				`INSERT INTO "${schema}"."${table}" (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
				[TENANT],
			);
		for (const id of ["child", "parent", "leaf", "blocker"])
			await sql.unsafe(
				`INSERT INTO "${schema}".team (tenant_id, id, incarnation) VALUES ($1, $2, '1')`,
				[TENANT, id],
			);
		const bound = bindHierarchyCommandConfiguration(
			policy,
			{ workspace: sharingConfig({}) } as never,
			commandMap as never,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		const policyStore = { schema, tablePrefix: "rolebook" } as const;
		const hierarchy = async (table: "tenant_admin" | "tenant_root") => {
			const bootstrap = createPostgresBootstrapIntegrity({
				profile,
				policyStore,
				descriptor: {
					resourceType: "tenant_admin",
					schema,
					table,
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
				resource: descriptor,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				fencePolicy: createPostgresPolicyFence({ schema }),
			});
			configurePostgresAdapterHierarchyReads(adapter, {
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap,
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: { workspace: sharingConfig(adapter) },
				} as never),
				identity: {
					async resolvePrincipal() {
						throw new Error("remote directory unavailable");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const control = createPostgresHierarchyControl({
				sharing,
				policy,
				commands: commandMap as never,
				bootstrap,
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
			});
			const operations = postgresHierarchyControlOperations(control);
			if (!operations) throw new Error("missing hierarchy operations");
			return { bootstrap, projection, sharing, control, operations };
		};
		const matched = await hierarchy("tenant_admin");
		const mismatched = await hierarchy("tenant_root");
		const graph = createPostgresGroupGraphControl({
			executor,
			teamType: "team",
			identityStability: "registry_incarnation",
			actor: alice,
			policy,
			bootstrapType: "tenant_admin",
			actions: graphActions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			profile,
			policyStore: store,
			sharing: matched.sharing,
			identity: matched.projection,
			bootstrap: {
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
			},
			registry(tx: ParameterizedSqlExecutor, tenantId: string) {
				return {
					async readEndpoint(group: ResourceRef) {
						const result = await tx.query<{ incarnation: string }>(
							`SELECT incarnation FROM ${quoteIdentifier([schema, "team"])} WHERE tenant_id = $1 AND id = $2`,
							[tenantId, group.id],
						);
						const row = result.rows[0];
						return row
							? { present: true as const, incarnation: row.incarnation }
							: { present: false as const };
					},
				};
			},
		});
		expect(graph.integrity.descriptorDigest).toBe(matched.bootstrap.descriptorDigest);
		expect(graph.integrity.descriptorDigest).not.toBe(mismatched.bootstrap.descriptorDigest);
		const one = async <T extends Record<string, unknown>>(sql: string) =>
			(await executor.query<T>(sql, [TENANT])).rows[0];
		const evidence = async (): Promise<Evidence> => {
			const admission = await one<{ n: number | string }>(
				`SELECT count(*) AS n FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
			);
			const receipts = await one<{ n: number | string }>(
				`SELECT count(*) AS n FROM ${quoteIdentifier(tables.controlReceipt)} WHERE tenant_id = $1`,
			);
			const edges = await one<{ n: number | string }>(
				`SELECT count(*) AS n FROM ${quoteIdentifier(tables.groupEdge)} WHERE tenant_id = $1`,
			);
			const barrier = await one<{ revision: string; mark: string | null }>(
				`SELECT revision::text AS revision, enrollment_lifecycle::text AS mark
FROM ${quoteIdentifier(tables.barrier)} WHERE tenant_id = $1`,
			);
			const graphRow = await one<{
				state: string;
				lifecycle: string;
				descriptor: string;
				lock: string;
				allocator: string;
			}>(
				`SELECT state, lifecycle_generation::text AS lifecycle, bootstrap_descriptor AS descriptor,
  lock_token::text AS lock, structural_allocator::text AS allocator
FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
			);
			return {
				admissions: Number(admission?.n ?? 0),
				receipts: Number(receipts?.n ?? 0),
				edges: Number(edges?.n ?? 0),
				barrier: barrier ?? null,
				graph: graphRow ?? null,
			};
		};
		const floor = async () =>
			(
				await one<{ floor: string | null }>(
					`SELECT protocol_floor::text AS floor FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
				)
			)?.floor ?? null;
		const digest = async () =>
			(
				await one<{ digest: string }>(
					`SELECT bootstrap_descriptor_digest AS digest FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
				)
			)?.digest;
		return { close, matched, mismatched, graph, evidence, floor, digest };
	} catch (error) {
		await close();
		throw error;
	}
}

native(
	"absent graph enrollment keeps protocol floor 1",
	async () => {
		const world = await open();
		try {
			const enrolled = await world.matched.control
				.forTenant({ tenantId: TENANT, actor: alice })
				.enroll({ idempotencyKey: "enroll-absent" });
			expect(enrolled).toMatchObject({ status: "enrolled" });
			expect(await world.floor()).toBe("1");
			expect(await world.digest()).toBe(world.matched.bootstrap.descriptorDigest);
			expect(await world.evidence()).toMatchObject({ graph: null });
			expect(await world.matched.operations.runInventoryBatch(TENANT)).toEqual({
				status: "complete",
			});
			expect(
				await world.matched.control
					.forTenant({ tenantId: TENANT, actor: alice })
					.activate({ idempotencyKey: "activate-absent" }),
			).toMatchObject({ status: "activated" });
			expect(await world.floor()).toBe("1");
		} finally {
			await world.close();
		}
	},
	60_000,
);

native(
	"graph-first enrollment with the same bootstrap descriptor commits floor 2 and continues admission",
	async () => {
		const world = await open();
		try {
			expect(await world.graph.facade.activate(TENANT)).toMatchObject({
				status: "applied",
				effect: "activated",
			});
			const before = await world.evidence();
			expect(before.graph).toMatchObject({
				state: "active",
				descriptor: world.graph.integrity.descriptorDigest,
			});
			const enrolled = await world.matched.control
				.forTenant({ tenantId: TENANT, actor: alice })
				.enroll({ idempotencyKey: "enroll-graph" });
			expect(enrolled).toMatchObject({ status: "enrolled" });
			expect(await world.floor()).toBe("2");
			expect(await world.digest()).toBe(world.graph.integrity.descriptorDigest);
			expect(await world.matched.operations.runInventoryBatch(TENANT)).toEqual({
				status: "complete",
			});
			expect(
				await world.matched.control
					.forTenant({ tenantId: TENANT, actor: alice })
					.activate({ idempotencyKey: "activate-graph" }),
			).toMatchObject({ status: "activated" });
			expect(await world.evidence()).toMatchObject({
				graph: {
					state: "active",
					descriptor: before.graph?.descriptor,
					lifecycle: before.graph?.lifecycle,
				},
			});
		} finally {
			await world.close();
		}
	},
	60_000,
);

native(
	"first graph activation overlaps hierarchy enrollment on the barrier",
	async () => {
		const world = await open();
		const pending: Promise<unknown>[] = [];
		try {
			// Same B X. Handlers are attached before either call is awaited. Whichever
			// commits first, the other observes that commit: enroll then sees the graph and
			// stores floor 2, or activation sees A still building and refuses without a Gg row.
			const activating = world.graph.facade.activate(TENANT).then(
				(result) => ({ ok: true as const, result }),
				(error: unknown) => ({ ok: false as const, error }),
			);
			pending.push(activating);
			const enrolling = world.matched.control
				.forTenant({ tenantId: TENANT, actor: alice })
				.enroll({ idempotencyKey: "enroll-overlap" })
				.then(
					(result) => ({ ok: true as const, result }),
					(error: unknown) => ({ ok: false as const, error }),
				);
			pending.push(enrolling);
			const activated = await activating;
			const enrolled = await enrolling;
			if (!enrolled.ok) throw enrolled.error;
			expect(enrolled.result).toMatchObject({ status: "enrolled" });
			if (!activated.ok) {
				if (!(activated.error instanceof HierarchyUnavailableError)) throw activated.error;
				expect(activated.error).toMatchObject({ reason: "building" });
			}
			expect(await world.digest()).toBe(world.graph.integrity.descriptorDigest);
			const evidence = await world.evidence();
			expect(evidence.admissions).toBe(1);
			expect(evidence.edges).toBe(0);
			expect(evidence.barrier?.mark ?? null).not.toBeNull();
			if (activated.ok) {
				expect(activated.result).toMatchObject({ status: "applied", effect: "activated" });
				expect(await world.floor()).toBe("2");
				expect(evidence.graph).toMatchObject({
					state: "active",
					descriptor: world.graph.integrity.descriptorDigest,
				});
			} else {
				expect(await world.floor()).toBe("1");
				expect(evidence.graph).toBeNull();
			}
			// Hierarchy admission, not a second graph activation. The graph row is unchanged.
			expect(await world.matched.operations.runInventoryBatch(TENANT)).toEqual({
				status: "complete",
			});
			expect(
				await world.matched.control
					.forTenant({ tenantId: TENANT, actor: alice })
					.activate({ idempotencyKey: "activate-overlap" }),
			).toMatchObject({ status: "activated" });
			const after = await world.evidence();
			expect(after.admissions).toBe(1);
			expect(after.edges).toBe(0);
			expect(after.graph?.state ?? null).toBe(evidence.graph?.state ?? null);
			expect(after.graph?.descriptor ?? null).toBe(evidence.graph?.descriptor ?? null);
			expect(after.graph?.lifecycle ?? null).toBe(evidence.graph?.lifecycle ?? null);
			expect(await world.floor()).toBe(activated.ok ? "2" : "1");
		} finally {
			await Promise.allSettled(pending);
			await world.close();
		}
	},
	60_000,
);

native(
	"a mismatched graph bootstrap descriptor refuses enrollment without partial authority",
	async () => {
		const world = await open();
		try {
			expect(await world.graph.facade.activate(TENANT)).toMatchObject({
				status: "applied",
				effect: "activated",
			});
			expect(
				await world.graph.facade.link(
					TENANT,
					{ type: "team", id: "child" },
					{ type: "team", id: "parent" },
				),
			).toMatchObject({ status: "applied", effect: "change" });
			const before = await world.evidence();
			expect(before.admissions).toBe(0);
			expect(before.receipts).toBe(0);
			expect(before.edges).toBe(1);
			expect(before.barrier?.mark ?? null).toBeNull();
			const error = await world.mismatched.control
				.forTenant({ tenantId: TENANT, actor: alice })
				.enroll({ idempotencyKey: "enroll-mismatch" })
				.then(
					(value) => ({ resolved: value }),
					(caught: unknown) => caught,
				);
			expect(error).toBeInstanceOf(HierarchyUnavailableError);
			expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			expect(await world.evidence()).toEqual(before);
			expect(
				await world.graph.facade.link(
					TENANT,
					{ type: "team", id: "leaf" },
					{ type: "team", id: "blocker" },
				),
			).toMatchObject({ status: "applied", effect: "change" });
			expect((await world.evidence()).edges).toBe(2);
			expect((await world.evidence()).graph).toMatchObject({
				state: "active",
				descriptor: before.graph?.descriptor,
			});
		} finally {
			await world.close();
		}
	},
	60_000,
);
