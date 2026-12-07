/**
 * Public graph-first hierarchy enrollment (contract v4 §3).
 *
 * `createSqliteGroupGraphControl` is published from the SQLite package index.
 * `createSqliteHierarchyControl` lives in the production source module and is not
 * exported by that index. These tests call the actor-facing repository facade
 * (`forTenant(...).enroll`) on the default SQLite worker and stay inside that
 * distribution boundary. The low-level hierarchy store is not the subject.
 * The only cross-domain check is the persisted bootstrap descriptor. Graph control
 * configuration and hierarchy configuration generation are separate domains.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPolicyJson, definePolicy, type ResourceRef } from "@rolebook/core";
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
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createSqliteHierarchyControl,
	sqliteHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyCatalogRegistration,
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteGroupGraphControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import { createSqlitePolicyFence } from "../src/policy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import { hierarchyFamily } from "./support.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const tables = hierarchyControlTables();
const alice: ResourceRef = { type: "user", id: "alice" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const directories: string[] = [];

afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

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

const named = (table: string) => quoteIdentifier(["main", table]);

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
	const directory = mkdtempSync(join(tmpdir(), "rolebook-graph-enroll-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const file = new Database(path);
	file.exec("PRAGMA journal_mode=WAL");
	file.close();
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
	const close = async () => {
		await executor.close();
	};
	try {
		const family = hierarchyFamily("workspace");
		await executor.query(family.schema);
		await executor.query(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await executor.query(`CREATE TABLE tenant_root (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
		await executor.query(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
		await executor.query(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			await executor.query(migration.sql);
		await applyPolicyStoreMigrations(executor);
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store)).toMatchObject({ status: "activated", generation: "1" });
		await executor.query(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'alice', 1, 1, ?, '[]', '{}', NULL)`,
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
			await executor.query(
				`INSERT INTO ${table} (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
				[TENANT],
			);
		for (const id of ["child", "parent", "leaf", "blocker"])
			await executor.query(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [
				TENANT,
				id,
			]);
		const bound = bindHierarchyCommandConfiguration(
			policy,
			{ workspace: sharingConfig({}) } as never,
			commandMap as never,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		const hierarchy = async (table: "tenant_admin" | "tenant_root") => {
			const bootstrap = createSqliteBootstrapIntegrity({
				controlPrefix: tables.prefix,
				policyStore: { tablePrefix: "rolebook" },
				descriptor: {
					resourceType: "tenant_admin",
					table,
					tenantColumn: "workspace_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			});
			const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: family.descriptor,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				fencePolicy: createSqlitePolicyFence(),
			});
			configureSqliteAdapterHierarchyReads(adapter, {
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
			const control = createSqliteHierarchyControl({
				sharing,
				policy,
				commands: commandMap as never,
				bootstrap,
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
			});
			const operations = sqliteHierarchyControlOperations(control);
			if (!operations) throw new Error("missing hierarchy operations");
			return { bootstrap, projection, sharing, control, operations };
		};
		const matched = await hierarchy("tenant_admin");
		const mismatched = await hierarchy("tenant_root");
		const graph = createSqliteGroupGraphControl({
			executor,
			teamType: "team",
			identityStability: "registry_incarnation",
			actor: alice,
			policy,
			bootstrapType: "tenant_admin",
			actions: graphActions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			controlPrefix: tables.prefix,
			policyStore: store,
			sharing: matched.sharing,
			identity: matched.projection,
			bootstrap: {
				policyStore: { tablePrefix: "rolebook" },
				descriptor: {
					resourceType: "tenant_admin",
					table: "tenant_admin",
					tenantColumn: "workspace_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			},
			registry(tx: ParameterizedSqliteExecutor, tenantId: string) {
				return {
					async readEndpoint(group: ResourceRef) {
						const result = await tx.query<{ incarnation: string }>(
							`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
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
		const one = async <T extends Record<string, unknown>>(
			sql: string,
			values: readonly string[] = [],
		) => (await executor.query<T>(sql, values)).rows[0];
		const evidence = async (): Promise<Evidence> => {
			const admission = await one<{ n: number | bigint }>(
				`SELECT count(*) AS n FROM ${named(tables.admission)} WHERE tenant_id = ?`,
				[TENANT],
			);
			const receipts = await one<{ n: number | bigint }>(
				`SELECT count(*) AS n FROM ${named(tables.controlReceipt)} WHERE tenant_id = ?`,
				[TENANT],
			);
			const edges = await one<{ n: number | bigint }>(
				`SELECT count(*) AS n FROM ${named(tables.groupEdge)} WHERE tenant_id = ?`,
				[TENANT],
			);
			const barrier = await one<{ revision: string; mark: string | null }>(
				`SELECT CAST(revision AS TEXT) AS revision, CAST(enrollment_lifecycle AS TEXT) AS mark
FROM ${named(tables.barrier)} WHERE tenant_id = ?`,
				[TENANT],
			);
			const graphRow = await one<{
				state: string;
				lifecycle: string;
				descriptor: string;
				lock: string;
				allocator: string;
			}>(
				`SELECT state, lifecycle_generation AS lifecycle, bootstrap_descriptor AS descriptor,
  lock_token AS lock, structural_allocator AS allocator
FROM ${named(tables.groupGraph)} WHERE tenant_id = ?`,
				[TENANT],
			);
			return {
				admissions: Number(admission?.n ?? 0),
				receipts: Number(receipts?.n ?? 0),
				edges: Number(edges?.n ?? 0),
				barrier: barrier ?? null,
				graph: graphRow ?? null,
			};
		};
		const floor = async () => {
			const row = await one<{ floor: string | null }>(
				`SELECT CAST(protocol_floor AS TEXT) AS floor FROM ${named(tables.admission)} WHERE tenant_id = ?`,
				[TENANT],
			);
			return row?.floor ?? null;
		};
		const digest = async () => {
			const row = await one<{ digest: string }>(
				`SELECT bootstrap_descriptor_digest AS digest FROM ${named(tables.admissionBootstrap)} WHERE tenant_id = ?`,
				[TENANT],
			);
			return row?.digest;
		};
		return { close, matched, mismatched, graph, evidence, floor, digest };
	} catch (error) {
		await close();
		throw error;
	}
}

test("absent graph enrollment keeps protocol floor 1", async () => {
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
}, 30_000);

test("graph-first enrollment with the same bootstrap descriptor commits floor 2 and continues admission", async () => {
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
}, 30_000);

test("first graph activation overlaps hierarchy enrollment on the barrier", async () => {
	const world = await open();
	const pending: Promise<unknown>[] = [];
	try {
		// Same write lock. Handlers are attached before either call is awaited. Whichever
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
}, 30_000);

test("a mismatched graph bootstrap descriptor refuses enrollment without partial authority", async () => {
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
}, 30_000);
