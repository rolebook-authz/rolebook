/**
 * Hierarchy activation on real SQLite files (bun:sqlite and libSQL), parity with the PostgreSQL
 * suite, through the owning store and its real qualified policy provider (v3 catalog registered
 * before enrollment): enrollment persists the issuer; another issuer refuses; the inventory
 * includes expired reaching grants, is
 * resumable in bounded batches, requires the persisted registry with its exact resource types,
 * binds the actual runtime policy/configuration and the qualified store identity, and the fenced
 * switch refuses a changed pair, a wrong epoch and a second activation.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import { policyDigest } from "@rolebook/sharing";
import {
	type ActivationInput,
	hierarchyTypeGraph,
	type InheritedReadInput,
	captureLocalIdentity,
	projectInheritedResource,
	runtimeTenantIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import corpus from "../../sharing-testkit/fixtures/hierarchy-readmission-v1.json";
import {
	readmissionPolicies,
	legacyReceiptDigest,
} from "../../sharing-testkit/runner/readmission-policies.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	bindSqliteBootstrapRelations,
	createSqliteBootstrapIntegrity,
	lockSqliteBootstrapRow,
	proveSqliteBootstrapRelation,
} from "../src/hierarchy-bootstrap.js";
import { createSqliteHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import {
	createSqliteLocalIdentityProjection,
	sqliteLocalProjectionRelation,
} from "../src/local-identity-projection.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { withImmediateRetry } from "../src/sql.js";
import { APPLICATION_SCHEMA, hierarchyFamily } from "./support.js";

const tables = hierarchyControlTables();
const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["enroll"] },
		folder: { actions: ["read", "share"], recursive: true },
		document: { parent: "folder", actions: ["read"] },
	},
	roles: {
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_sharer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:share" }] },
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});
const graph = hierarchyTypeGraph(policy.resources);
const configurations = (type: string) =>
	type === "folder"
		? {
				memberRoles: { viewer: "folder_viewer", sharer: "folder_sharer" },
				ownershipRole: "folder_owner",
			}
		: type === "document"
			? { memberRoles: { viewer: "document_viewer" }, ownershipRole: "document_owner" }
			: undefined;
const relations = [
	{ resourceType: "document", sharingTablePrefix: "document" },
	{ resourceType: "folder", sharingTablePrefix: "folder" },
];

function input(tenantId: string, overrides: Partial<ActivationInput> = {}): ActivationInput {
	return {
		tenantId,
		authorityEpoch: "epoch-1",
		policy,
		graph,
		inheritingTypes: ["document", "folder"],
		configurations,
		relations,
		configurationGeneration: "config-1",
		expectedPolicy: { generation: "0", tenantRolesRevision: "0" },
		...overrides,
	};
}

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A WAL file with the folder and document families registered in the default profile. */
function databaseFile() {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-activation-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	for (const type of ["folder", "document"]) {
		const family = hierarchyFamily(type);
		admin.run(family.schema);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			admin.run(migration.sql);
	}
	for (const migration of createPolicyStoreMigrations()) admin.run(migration.sql);
	return { path, admin };
}

function open(driver: "bun" | "libsql", path: string) {
	if (driver === "bun") {
		const database = new Database(path);
		database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
		return { executor: createBunSqliteExecutor(database), close: async () => database.close() };
	}
	const client = createClient({ url: `file:${path}` });
	return { executor: createLibsqlExecutor(client), close: async () => client.close() };
}

function member(
	admin: Database,
	family: "folder" | "document",
	tenant: string,
	resource: string,
	subject: string,
	role: string,
	expiresAt: number | null = null,
) {
	admin.run(
		`INSERT OR IGNORE INTO ${family} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
		[tenant, resource],
	);
	admin.run(
		`INSERT INTO ${family}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, 'user', ?, ?, 0, 'user', 'admin', ?)`,
		[tenant, resource, subject, role, expiresAt],
	);
}

const descriptor = (overrides: Record<string, unknown> = {}) => ({
	resourceType: "tenant_admin",
	table: "tenant_admin",
	tenantColumn: "workspace_id",
	idColumn: "id",
	versionColumn: "version",
	incarnationColumn: "incarnation",
	...overrides,
});
/** The profile's REAL first-party bootstrap provider for a policy store prefix (supplement §1). */
const provider = (tablePrefix = "rolebook", overrides: Record<string, unknown> = {}) =>
	createSqliteBootstrapIntegrity({
		controlPrefix: tables.prefix,
		policyStore: { tablePrefix },
		descriptor: descriptor(overrides),
	});
const PROVIDER = provider();

function engine(
	executor: ParameterizedSqliteExecutor,
	tablePrefix = "rolebook",
	bootstrap = tablePrefix === "rolebook" ? PROVIDER : provider(tablePrefix),
) {
	return createSqliteHierarchyStore({
		resources: ["folder", "document"].map((t) => hierarchyFamily(t).descriptor),
		executor,
		policyStore: { tablePrefix },
		bootstrap,
	});
}

/** The application-owned bootstrap authority row (and its ordinary table on first use). */
async function seedBootstrap(executor: ParameterizedSqliteExecutor, tenantId: string) {
	await executor.query(`CREATE TABLE IF NOT EXISTS tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, label TEXT, PRIMARY KEY (workspace_id, id))`);
	await executor.query(
		"INSERT OR REPLACE INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
		[tenantId],
	);
}

const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
});

/**
 * C0-3 (store-proof classification): save and activate the COMPATIBLE baseline `policy`
 * (the graph every store call below passes) in the qualified `rolebook` store, so the store
 * helpers' pre-walk proof finds a current policy whose graph and identity match the admission.
 */
async function activateBaseline(executor: ParameterizedSqliteExecutor) {
	const store = createSqlitePolicyStore({ executor });
	const digest = policyDigest(policy);
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: actor },
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	expect(
		await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: actor,
			audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
		}),
	).toMatchObject({ status: "activated" });
	const active = await store.readActivePointer();
	expect(active).toMatchObject({ generation: "1", digest });
	return active;
}

async function enroll(executor: ParameterizedSqliteExecutor, tenantId: string) {
	await seedBootstrap(executor, tenantId);
	await engine(executor).enroll(graph, enrollment(tenantId));
}

describe.each(["bun", "libsql"] as const)("hierarchy activation on SQLite (%s)", (driver) => {
	async function withDatabase(
		work: (ctx: ReturnType<typeof databaseFile> & ReturnType<typeof open>) => Promise<void>,
	) {
		const file = databaseFile();
		const connection = open(driver, file.path);
		try {
			// v3: both families are registered in the policy catalog before any enrollment.
			await applyPolicyCatalogRegistration(connection.executor, {
				policyStore: { tablePrefix: "rolebook" },
				controlPrefixes: [tables.prefix],
			});
			await work({ ...file, ...connection });
		} finally {
			await connection.close();
			file.admin.close();
		}
	}

	// Epoch rotation requires a deployed control facade. Its corpus case exercises both
	// store and control activation in the control integration suite.
	for (const vector of corpus.cases.filter(({ change }) => change !== "rotate-epoch"))
		test(`receipt-bound admission: ${vector.change}`, () =>
			withDatabase(async ({ admin, executor }) => {
				const store = engine(executor);
				const run = (statement: string) => executor.query(statement);
				const prepare = (tenant: string) => enroll(executor, tenant);
				const options = (tenant: string, overrides: Partial<ActivationInput>) =>
					input(tenant, overrides);
				const { change, admitted } = vector;
				const { before, after } = readmissionPolicies(policy, change);
				const prior = options("prior", before);
				const candidate = options("prior", after);
				const activateBaseline = async (tenant: string, settings: Partial<ActivationInput>) => {
					await prepare(tenant);
					const args = options(tenant, settings);
					expect(await store.inventoryBatch(args)).toMatchObject({ status: "complete" });
					expect(await store.activate(args)).toMatchObject({ status: "activated" });
				};
				if (change === "legacy-baseline") {
					await prepare("prior");
					const [header] = (await run(`SELECT * FROM ${tables.admission} WHERE tenant_id='prior'`))
						.rows;
					if (!header) throw new Error("Missing enrolled header");
					const digest = legacyReceiptDigest(header, prior, PROVIDER.descriptorDigest);
					await run(`UPDATE ${tables.barrier} SET revision=revision+1 WHERE tenant_id='prior'`);
					await run(`UPDATE ${tables.admission} SET state='active',receipt_digest='${digest}',inheriting_types=enrolled_types,
						lifecycle_generation=lifecycle_generation+1 WHERE tenant_id='prior'`);
					await run(
						`UPDATE ${tables.admissionBootstrap} SET receipt_bootstrap_digest=bootstrap_descriptor_digest WHERE tenant_id='prior'`,
					);
					expect(
						(await run(`SELECT * FROM ${tables.authoritySemantics} WHERE tenant_id='prior'`)).rows,
					).toHaveLength(0);
				} else await activateBaseline("prior", before);
				await run(
					`UPDATE ${tables.admission} SET state='building',receipt_digest=NULL WHERE tenant_id='prior'`,
				);
				await run(
					`UPDATE ${tables.admissionBootstrap} SET receipt_bootstrap_digest=NULL WHERE tenant_id='prior'`,
				);
				member(
					admin,
					"folder",
					"prior",
					"root",
					"reader",
					"viewer",
					change === "expired-reaching-grant" ? 1 : null,
				);
				admin.run(
					`INSERT INTO ${tables.link}(tenant_id,resource_type,resource_id,parent_type,parent_id,subtree_height,link_revision) VALUES ('prior','folder','root',NULL,NULL,0,1)`,
				);
				if (
					change === "management-after-inventory" ||
					change === "swap-receipt-semantics" ||
					change === "stale-writer"
				) {
					expect(await store.inventoryBatch(prior)).toMatchObject({ status: "complete" });
				}
				if (change === "swap-receipt-semantics") {
					await activateBaseline("other", after);
					await run(
						`UPDATE ${tables.authoritySemantics} SET (semantics_json,semantics_digest)=(SELECT semantics_json,semantics_digest FROM ${tables.authoritySemantics} WHERE tenant_id='other') WHERE tenant_id='prior'`,
					);
				}
				if (change === "stale-writer")
					await run(
						`UPDATE ${tables.admission} SET membership_revision=membership_revision+1 WHERE tenant_id='prior'`,
					);
				const link = () =>
					run(
						`SELECT last_admitted_lifecycle_generation,last_admitted_receipt_digest FROM ${tables.admission} WHERE tenant_id='prior'`,
					);
				const previous = await link();
				if (change === "restored-counter") {
					const records = () =>
						run(`SELECT * FROM ${tables.authoritySemantics} WHERE tenant_id='prior'`);
					const original = await records();
					// Complete a second generation, then restore the building header and counter
					// from the first generation while retaining the second persisted receipt.
					expect(await store.inventoryBatch(candidate)).toMatchObject({ status: "complete" });
					const second = await store.activate(candidate);
					if (second.status !== "activated") throw new Error("Missing second receipt");
					const persisted = await records();
					const first = original.rows[0];
					if (!first) throw new Error("Missing first activation");
					await run(`UPDATE ${tables.admission} SET state='building',receipt_digest=NULL,
						lifecycle_generation=${Number(first.lifecycle_generation)},last_admitted_lifecycle_generation=${Number(first.lifecycle_generation)},
						last_admitted_receipt_digest='${first.receipt_digest}' WHERE tenant_id='prior'`);
					expect(await store.inventoryBatch(candidate)).toMatchObject({ status: "complete" });
					await run(
						`UPDATE ${tables.barrier} SET revision=${Number(second.lifecycleGeneration) - 1} WHERE tenant_id='prior'`,
					);
					await expect(store.activate(candidate)).rejects.toMatchObject({
						reason: "lifecycle_mismatch",
					});
					expect(await link()).toEqual(previous);
					expect(await records()).toEqual(persisted);
					return;
				}
				if (change !== "management-after-inventory" && change !== "stale-writer") {
					expect(await store.inventoryBatch(candidate)).toMatchObject({
						status: admitted ? "complete" : "blocked",
					});
				}
				expect(await store.activate(candidate)).toMatchObject({
					status: admitted ? "activated" : "inventory_incomplete",
				});
				if (admitted) expect(await link()).not.toEqual(previous);
				else expect(await link()).toEqual(previous);
			}));

	test("enrollment persists the issuer; another issuer with equal numbers refuses and leaves no A", () =>
		withDatabase(async ({ admin, executor }) => {
			await enroll(executor, "t1");
			expect(
				admin
					.query(
						`SELECT policy_store_id, policy_control_profile_id, policy_active_digest, CAST(policy_catalog_generation AS TEXT) AS g FROM ${tables.admission}`,
					)
					.all(),
			).toEqual([
				{
					policy_store_id: '["main","rolebook"]',
					policy_control_profile_id: tables.profileId,
					policy_active_digest: "none",
					g: "1",
				},
			]);
			expect(() =>
				admin.run(`UPDATE ${tables.admission} SET policy_store_id = '["main","other"]'`),
			).toThrow("immutable");
			// A second, fully migrated store in main with the same numbers: another issuer.
			for (const migration of createPolicyStoreMigrations({ tablePrefix: "other" }))
				admin.run(migration.sql);
			const foreign = engine(executor, "other");
			// t2's bootstrap row exists: the R slot passes and the issuer is refused at G/T.
			await seedBootstrap(executor, "t2");
			// A provider bound to another issuer can never serve this store.
			expect(() => engine(executor, "other", PROVIDER)).toThrow("first-party provider");
			for (const call of [
				() => foreign.inventoryBatch(input("t1")),
				() => foreign.activate(input("t1")),
				() => foreign.enroll(graph, enrollment("t2")),
			])
				await expect(call()).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "policy_profile_mismatch",
				});
			expect(admin.query(`SELECT tenant_id FROM ${tables.admission}`).all()).toEqual([
				{ tenant_id: "t1" },
			]);
			expect(admin.query(`SELECT count(*) AS n FROM ${tables.inventory}`).get()).toEqual({ n: 0 });
		}));

	test("an expired reaching grant on a would-be inheriting scope blocks activation", () =>
		withDatabase(async ({ admin, executor }) => {
			member(admin, "folder", "t1", "f1", "alice", "viewer", 946_684_800_000);
			await enroll(executor, "t1");
			const store = engine(executor);
			expect(await store.inventoryBatch(input("t1"))).toEqual({
				status: "blocked",
				scope: { type: "folder", id: "f1" },
				subject: { type: "user", id: "alice" },
				role: "viewer",
			});
			expect(await store.activate(input("t1"))).toEqual({ status: "inventory_incomplete" });
		}));

	test("a clean inventory is resumable, registry-complete and switches once under the fence", () =>
		withDatabase(async ({ admin, executor }) => {
			for (const [resource, subject] of [
				["f1", "a"],
				["f1", "b"],
				["f2", "c"],
			] as const)
				member(admin, "folder", "t1", resource, subject, "sharer");
			member(admin, "document", "t1", "d1", "d", "viewer");
			member(admin, "folder", "t2", "f9", "x", "viewer");
			await enroll(executor, "t1");
			const store = engine(executor);
			const documentsOnly = { inheritingTypes: ["document"] };
			expect(await store.inventoryBatch(input("t1"))).toMatchObject({
				status: "blocked",
				role: "sharer",
			});
			await expect(
				store.inventoryBatch(input("t1", { relations: relations.slice(0, 1) })),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
			// Mislabeling the folder family as documents is refused against the persisted registry.
			await expect(
				store.inventoryBatch(
					input("t1", {
						relations: relations.map((relation) => ({ ...relation, resourceType: "document" })),
					}),
				),
			).rejects.toMatchObject({ reason: "policy_incompatible" });
			const results: string[] = [];
			for (let step = 0; step < 10; step += 1) {
				const result = await store.inventoryBatch(input("t1", documentsOnly), 1);
				results.push(`${result.status}:${"rowsScanned" in result ? result.rowsScanned : ""}`);
				if (result.status !== "progress") break;
			}
			expect(results.at(-1)).toBe("complete:4");
			expect(results.length).toBeGreaterThanOrEqual(4);
			await expect(
				store.activate(input("t1", { ...documentsOnly, authorityEpoch: "epoch-2" })),
			).rejects.toMatchObject({ reason: "epoch_mismatch" });
			expect(await store.activate(input("t1"))).toEqual({ status: "inventory_incomplete" });
			expect(await store.activate(input("t1", documentsOnly))).toMatchObject({
				status: "unlinked_resources",
			});
			await expect(
				createSqliteHierarchyStore({
					executor,
					bootstrap: PROVIDER,
					policyStore: { tablePrefix: "rolebook" },
				}).activate(input("t1", documentsOnly)),
			).rejects.toMatchObject({ reason: "profile_mismatch" });
			admin.run(
				`INSERT INTO ${tables.link}(tenant_id,resource_type,resource_id,parent_type,parent_id,subtree_height,link_revision) VALUES ('t1','folder','f1',NULL,NULL,1,1),('t1','folder','f2',NULL,NULL,0,1),('t1','document','d1','folder','f1',0,1)`,
			);
			const activated = await store.activate(input("t1", documentsOnly));
			expect(activated).toMatchObject({ status: "activated" });
			expect(
				admin
					.query(
						`SELECT state, inheriting_types, receipt_digest, CAST(lifecycle_generation AS TEXT) AS lifecycle FROM ${tables.admission} WHERE tenant_id = 't1'`,
					)
					.all(),
			).toEqual([
				{
					state: "active",
					inheriting_types: '["document"]',
					receipt_digest: activated.status === "activated" ? activated.receiptDigest : "",
					lifecycle: activated.status === "activated" ? activated.lifecycleGeneration : "",
				},
			]);
			await expect(store.activate(input("t1", documentsOnly))).rejects.toMatchObject({
				reason: "lifecycle_mismatch",
			});
		}));

	test("a policy pair or runtime configuration change between inventory and switch refuses", () =>
		withDatabase(async ({ admin, executor }) => {
			await enroll(executor, "t1");
			const store = engine(executor);
			expect(await store.inventoryBatch(input("t1"))).toMatchObject({ status: "complete" });
			const changed = input("t1", {
				configurations: (type: string) =>
					type === "folder"
						? {
								memberRoles: { viewer: "folder_viewer", sharer: "folder_viewer" },
								ownershipRole: "folder_owner",
							}
						: configurations(type),
			});
			expect(await store.activate(changed)).toEqual({ status: "inventory_incomplete" });
			admin.run("INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('t1', 1)");
			await expect(store.activate(input("t1"))).rejects.toMatchObject({
				reason: "policy_incompatible",
			});
			const next = input("t1", { expectedPolicy: { generation: "0", tenantRolesRevision: "1" } });
			expect(await store.activate(next)).toEqual({ status: "inventory_incomplete" });
			expect(await store.inventoryBatch(next)).toMatchObject({ status: "complete" });
			expect(await store.activate(next)).toMatchObject({ status: "activated" });
		}));
	test("inherited read at one read point: stored chain, chain-scope memberships, runtime issuer binding", () =>
		withDatabase(async ({ admin, executor }) => {
			// The compatible baseline is ACTIVE before enrollment and before the first structure call;
			// enrollment and activation bind the persisted pointer's generation.
			const pointer = await activateBaseline(executor);
			await seedBootstrap(executor, "t1");
			const store = engine(executor);
			await store.enroll(graph, { ...enrollment("t1"), policyGeneration: pointer.generation });
			const current = input("t1", {
				expectedPolicy: { generation: pointer.generation, tenantRolesRevision: "0" },
			});
			expect(await store.inventoryBatch(current)).toMatchObject({ status: "complete" });
			expect(await store.activate(current)).toMatchObject({ status: "activated" });
			const active = { authorityEpoch: "epoch-1", states: ["active"] as const };
			for (const [target, parent] of [
				[{ type: "folder", id: "f0" }, null],
				[
					{ type: "folder", id: "f1" },
					{ type: "folder", id: "f0" },
				],
				[
					{ type: "document", id: "d1" },
					{ type: "folder", id: "f1" },
				],
			] as const)
				await store.structure(graph, "t1", active, { kind: "create", target, parent });
			// TEST SETUP: every ancestor's resource exists (application row and Sharing owner row), as
			// the public structure commands guarantee; the inherited read proves it per link.
			for (const id of ["f0", "f1"]) {
				admin.run(
					"INSERT OR IGNORE INTO folder (workspace_id, id, version, visibility) VALUES ('t1', ?, 'v1', 'private')",
					[id],
				);
				admin.run(
					`INSERT INTO folder_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ('t1', ?, 'user', 'owner', 0, 'user', 'owner', ?)`,
					[id, `inc-${id}`],
				);
			}
			// TEST SETUP (C1 direct SQL; the enrolled membership writer is not built yet).
			member(admin, "folder", "t1", "f0", "alice", "viewer");
			member(admin, "folder", "t1", "f1", "bob", "viewer", 946_684_800_000);
			member(admin, "folder", "t1", "f9", "carol", "viewer");
			const runtimeIdentity = runtimeTenantIdentity({
				policyStoreId: '["main","rolebook"]',
				generation: pointer.generation,
				digest: pointer.digest ?? null,
				tenantRolesRevision: "0",
				controlProfileId: tables.profileId,
				catalogGeneration: "1",
			});
			const read = (overrides: Partial<InheritedReadInput> = {}) =>
				store.readInherited({
					tenantId: "t1",
					authorityEpoch: "epoch-1",
					target: { type: "document", id: "d1" },
					graph,
					configurationGeneration: "config-1",
					// TEST DOUBLE (engine-level internal read): a fixed complete-local answer for alice. The
					// owning public path resolves the real local projection (hierarchy-public-reads suite).
					identity: async (evaluatedAt: string) =>
						captureLocalIdentity(
							{
								principal: {
									eligible: true,
									subject: { type: "user", id: "alice" },
									tenantScope: { type: "tenant", id: "t1" },
									assignments: [],
									authorizationFacts: [
										{
											type: "test-local-projection",
											tenantId: "t1",
											subject: { type: "user", id: "alice" },
											values: { revision: "1" },
										},
									],
								},
								authority: "complete-local-projection",
								expiryDependencies: [],
								revisions: [{ domain: "identityProjection", scope: "test", revision: "1" }],
							},
							"t1",
							{ type: "user", id: "alice" },
							evaluatedAt,
						),
					runtime: {
						policyIssuer: runtimeIdentity.policyStoreId,
						activeGeneration: runtimeIdentity.activeGeneration,
						activeDigest: runtimeIdentity.activeDigest,
						tenantRolesRevision: runtimeIdentity.tenantRolesRevision,
					},
					...overrides,
				});
			const result = await read();
			expect(result.snapshot.chain.map((link) => link.ref.id)).toEqual(["d1", "f1", "f0"]);
			expect(
				result.snapshot.memberships.map((m) => `${m.scope.id}:${m.subject.id}`).sort(),
				// Only the ACTOR's exact principal rows are selected (bob is another principal).
			).toEqual(["f0:alice"]);
			const projected = projectInheritedResource({
				readPoint: result.readPoint,
				snapshot: result.snapshot,
				configurations,
				principals: [{ type: "user", id: "alice" }],
				subject: { type: "user", id: "alice" },
				identityAssignments: [],
			});
			expect(projected).toMatchObject({ status: "ok" });
			await expect(
				read({
					runtime: {
						policyIssuer: '["main","other"]',
						activeGeneration: "0",
						activeDigest: "none",
						tenantRolesRevision: "0",
					},
				}),
			).rejects.toMatchObject({ reason: "policy_profile_mismatch" });
			// Closure F7: derived from the PERSISTED identity of the successful read above; ONLY
			// `activeGeneration` differs (to another valid decimal), so this negative proves that single
			// comparison (the issuer, digest and roles revision stay the persisted ones).
			const persisted = {
				policyIssuer: runtimeIdentity.policyStoreId,
				activeGeneration: runtimeIdentity.activeGeneration,
				activeDigest: runtimeIdentity.activeDigest,
				tenantRolesRevision: runtimeIdentity.tenantRolesRevision,
			};
			const otherDecimal = (value: string) => (value === "0" ? "1" : "0");
			await expect(
				read({
					runtime: { ...persisted, activeGeneration: otherDecimal(persisted.activeGeneration) },
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
			await expect(read({ target: { type: "document", id: "missing" } })).rejects.toMatchObject({
				reason: "not_enrolled",
			});
			expect(result.metadata.hierarchy.bootstrap).toEqual({
				type: "tenant_admin",
				id: "admin",
				incarnation: "1",
				version: "v1",
				descriptorDigest: PROVIDER.descriptorDigest,
			});
			expect(result.metadata.hierarchy.membershipRevision).toBe("0");
			// Supplement §1 row proof in the read's own snapshot: replaced incarnation, deleted row.
			admin.run("UPDATE tenant_admin SET incarnation = '2' WHERE workspace_id = 't1'");
			await expect(read()).rejects.toMatchObject({ reason: "corrupt" });
			admin.run("DELETE FROM tenant_admin WHERE workspace_id = 't1'");
			await expect(read()).rejects.toMatchObject({ reason: "corrupt" });
			await seedBootstrap(executor, "t1");
			expect((await read()).snapshot.chain.length).toBe(3);
			expect(
				admin.query(`SELECT state FROM ${tables.admission} WHERE tenant_id = 't1'`).get(),
			).toEqual({ state: "active" });
		}));

	test("supplement §1: NULL and nullability-mismatched digests never activate", () =>
		withDatabase(async ({ admin, executor }) => {
			// An admission enrolled without a provider persists no binding and never activates.
			await seedBootstrap(executor, "t-null");
			await createSqliteHierarchyStore({
				executor,
				policyStore: { tablePrefix: "rolebook" },
			}).enroll(graph, enrollment("t-null"));
			expect(admin.query(`SELECT count(*) AS n FROM ${tables.admissionBootstrap}`).get()).toEqual({
				n: 0,
			});
			const store = engine(executor);
			expect(await store.inventoryBatch(input("t-null"))).toMatchObject({ status: "complete" });
			await expect(store.activate(input("t-null"))).rejects.toMatchObject({
				reason: "profile_mismatch",
			});
			// Nullability-only difference: distinct digests; omitted nullable == false.
			const strict = provider("rolebook", {
				fields: [{ field: "label", column: "label", codec: "text", nullable: false }],
			});
			const lenient = provider("rolebook", {
				fields: [{ field: "label", column: "label", codec: "text", nullable: true }],
			});
			expect(strict.descriptorDigest).not.toBe(lenient.descriptorDigest);
			expect(
				provider("rolebook", { fields: [{ field: "label", column: "label", codec: "text" }] })
					.descriptorDigest,
			).toBe(strict.descriptorDigest);
			await seedBootstrap(executor, "t-nul");
			// A non-NULL label: the row decodes under BOTH descriptors, so only the digest differs.
			admin.run("UPDATE tenant_admin SET label = 'x' WHERE workspace_id = 't-nul'");
			await engine(executor, "rolebook", lenient).enroll(graph, enrollment("t-nul"));
			expect(
				await engine(executor, "rolebook", strict).inventoryBatch(input("t-nul")),
			).toMatchObject({ status: "complete" });
			await expect(
				engine(executor, "rolebook", strict).activate(input("t-nul")),
			).rejects.toMatchObject({ reason: "profile_mismatch" });
			expect(() =>
				admin.run(
					`UPDATE ${tables.admissionBootstrap} SET bootstrap_descriptor_digest = ? WHERE tenant_id = 't-nul'`,
					[strict.descriptorDigest],
				),
			).toThrow("immutable");
			expect(await engine(executor, "rolebook", lenient).activate(input("t-nul"))).toMatchObject({
				status: "activated",
			});
			expect(
				admin
					.query(
						`SELECT bootstrap_descriptor_digest AS a, receipt_bootstrap_digest AS r FROM ${tables.admissionBootstrap} WHERE tenant_id = 't-nul'`,
					)
					.get(),
			).toEqual({ a: lenient.descriptorDigest, r: lenient.descriptorDigest });
		}));

	test("supplement §1 / W4: a view, a registered resource or Sharing table is refused", () =>
		withDatabase(async ({ admin, executor }) => {
			await seedBootstrap(executor, "seed");
			admin.run("CREATE VIEW admin_view AS SELECT * FROM tenant_admin");
			const enrollWith = (table: string, tenantId: string) =>
				engine(executor, "rolebook", provider("rolebook", { table })).enroll(
					graph,
					enrollment(tenantId),
				);
			for (const [table, tenant] of [
				["admin_view", "tv"],
				["folder", "tf"],
				["document", "td"],
				["folder_rolebook_owner", "ts"],
				["folder_rolebook_member", "tm"],
				["document_rolebook_invitation", "ti"],
				["document_rolebook_idempotency", "tq"],
				["document_rolebook_audit", "ta2"],
				["document_rolebook_lifecycle", "tl"],
				["rolebook_sharing_descriptor_binding", "tb"],
				["rolebook_policy_header", "th"],
				["rolebook_policy_catalog", "tc"],
				["rolebook_policy_active", "tp2"],
			] as const)
				await expect(enrollWith(table, tenant)).rejects.toMatchObject({
					reason: "profile_mismatch",
				});
			expect(admin.query(`SELECT count(*) AS n FROM ${tables.admission}`).get()).toEqual({ n: 0 });
		}));

	test("supplement items 4/5: activation proves the row; a missing side table is typed", () =>
		withDatabase(async ({ admin, executor }) => {
			await enroll(executor, "t1");
			const store = engine(executor);
			expect(await store.inventoryBatch(input("t1"))).toMatchObject({ status: "complete" });
			admin.run("DELETE FROM tenant_admin WHERE workspace_id = 't1'");
			await expect(store.activate(input("t1"))).rejects.toMatchObject({ reason: "corrupt" });
			admin.run(
				"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES ('t1', 'admin', 'v1', '2')",
			);
			await expect(store.activate(input("t1"))).rejects.toMatchObject({ reason: "corrupt" });
			expect(
				admin
					.query(`SELECT state, receipt_digest FROM ${tables.admission} WHERE tenant_id = 't1'`)
					.get(),
			).toEqual({ state: "building", receipt_digest: null });
			admin.run("UPDATE tenant_admin SET incarnation = '1' WHERE workspace_id = 't1'");
			expect(await store.activate(input("t1"))).toMatchObject({ status: "activated" });
			// An unmigrated (dropped) bootstrap side table: typed, never a raw driver error.
			admin.run(`DROP TABLE main."${tables.admissionBootstrap}"`);
			await expect(store.inventoryBatch(input("t1"))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
		}));

	test("supplement item 1: the local identity projection relation can never be the bootstrap", () =>
		withDatabase(async ({ admin, executor }) => {
			admin.run(`CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL,
  id TEXT NOT NULL, revision TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (tenant_id, subject_type, id))`);
			const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
			const relation = sqliteLocalProjectionRelation(projection.identity);
			expect(relation).toBeDefined();
			const aliasing = provider("rolebook", {
				table: "identity_projection",
				tenantColumn: "tenant_id",
				versionColumn: "revision",
			});
			expect(() =>
				bindSqliteBootstrapRelations(aliasing, tables.profileId, [relation as string]),
			).toThrow("distinct, non-Sharing table");
			// SQLite names are the relation identity (case-folded): another spelling is the same name.
			const other = provider("rolebook", {
				table: "IDENTITY_PROJECTION",
				tenantColumn: "tenant_id",
				versionColumn: "revision",
			});
			expect(() =>
				bindSqliteBootstrapRelations(other, tables.profileId, ['"main"."Identity_Projection"']),
			).toThrow("distinct, non-Sharing table");
			// The transaction proof still accepts the ordinary distinct table.
			await seedBootstrap(executor, "seed");
			await withImmediateRetry(executor, (tx) => proveSqliteBootstrapRelation(PROVIDER, tx));
		}));

	test("supplement §1: a malformed bootstrap descriptor is refused at provider construction", () => {
		for (const overrides of [
			{ resourceType: "" },
			{ table: "1table" },
			{ table: "sqlite_master" },
			{ incarnationColumn: "version" },
			{ fields: "label" },
			{ fields: [null] },
			{ fields: [{ field: "label", column: "label", codec: "date" }] },
		])
			expect(() => provider("rolebook", overrides)).toThrow(
				"Invalid hierarchy bootstrap descriptor",
			);
		expect(() =>
			createSqliteBootstrapIntegrity({
				controlPrefix: tables.prefix,
				policyStore: { tablePrefix: "" },
				descriptor: descriptor(),
			}),
		).toThrow("Invalid hierarchy bootstrap descriptor");
		expect(() => createSqliteBootstrapIntegrity(null as never)).toThrow(
			"Invalid hierarchy bootstrap descriptor",
		);
	});

	test("supplement §1: a descriptor column the table lacks is the typed profile_mismatch; nothing is enrolled", () =>
		withDatabase(async ({ admin, executor }) => {
			await seedBootstrap(executor, "t1");
			const counts = () => ({
				b: admin.query(`SELECT count(*) AS n FROM ${tables.barrier}`).get(),
				a: admin.query(`SELECT count(*) AS n FROM ${tables.admission}`).get(),
				rows: admin.query("SELECT * FROM tenant_admin ORDER BY workspace_id").all(),
			});
			const before = counts();
			// Syntactically valid absent columns (SQLite would read a quoted missing name as a string
			// literal): the incarnation column, then a declared attribute field.
			for (const overrides of [
				{ incarnationColumn: "generation" },
				{ fields: [{ field: "seats", column: "seats", codec: "safe-integer" }] },
			]) {
				await expect(
					engine(executor, "rolebook", provider("rolebook", overrides)).enroll(
						graph,
						enrollment("t1"),
					),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
				expect(counts()).toEqual(before);
			}
			// The same table with the valid descriptor enrolls (case-insensitive column names).
			expect(
				await engine(
					executor,
					"rolebook",
					provider("rolebook", { versionColumn: "VERSION" }),
				).enroll(graph, enrollment("t1")),
			).toMatchObject({ status: "enrolled" });
		}));

	test("supplement §1: declared attribute fields decode exactly; an undecodable value is no row", () =>
		withDatabase(async ({ admin, executor }) => {
			await seedBootstrap(executor, "t1");
			admin.run("ALTER TABLE tenant_admin ADD COLUMN active INTEGER");
			admin.run("ALTER TABLE tenant_admin ADD COLUMN seats INTEGER");
			const withFields = provider("rolebook", {
				fields: [
					{ field: "label", column: "label", codec: "text", nullable: true },
					{ field: "active", column: "active", codec: "boolean" },
					{ field: "seats", column: "seats", codec: "safe-integer" },
				],
			});
			const authority = { type: "tenant_admin", id: "admin", incarnation: "1" };
			const read = () =>
				withImmediateRetry(executor, (tx) =>
					lockSqliteBootstrapRow(withFields, tx, "t1", authority),
				);
			admin.run(
				"UPDATE tenant_admin SET label = NULL, active = 1, seats = 7 WHERE workspace_id = 't1'",
			);
			const row = await read();
			expect(row).toMatchObject({ version: "v1", incarnation: "1" });
			expect(row?.resource.ref).toEqual({ type: "tenant_admin", id: "admin" });
			expect(row?.resource.attributes).toEqual({ label: null, active: true, seats: 7 });
			admin.run("UPDATE tenant_admin SET label = 'Ops', active = 0 WHERE workspace_id = 't1'");
			expect((await read())?.resource.attributes).toEqual({
				label: "Ops",
				active: false,
				seats: 7,
			});
			// Not a boolean, a non-nullable NULL, and a fractional integer: never a decoded row.
			for (const change of [
				"UPDATE tenant_admin SET active = 2",
				"UPDATE tenant_admin SET active = 1, seats = NULL",
				"UPDATE tenant_admin SET seats = 1.5",
			]) {
				admin.run(`${change} WHERE workspace_id = 't1'`);
				expect(await read()).toBeUndefined();
			}
		}));

	test("bootstrap provider: controlPrefix is captured once (getter flip)", () => {
		let reads = 0;
		const options = {
			get controlPrefix() {
				reads += 1;
				return reads === 1 ? tables.prefix : "other_prefix";
			},
			policyStore: { tablePrefix: "rolebook" },
			descriptor: descriptor(),
		};
		const flipped = createSqliteBootstrapIntegrity(options as never);
		expect(reads).toBe(1);
		expect(flipped.profileId).toBe(tables.profileId);
		expect(flipped.descriptorDigest).toBe(PROVIDER.descriptorDigest);
	});

	test("bootstrap provider: nested options are captured once (getter flip)", () => {
		let reads = 0;
		const flipping = {
			controlPrefix: tables.prefix,
			get policyStore() {
				reads += 1;
				return reads === 1 ? { tablePrefix: "rolebook" } : { tablePrefix: "other" };
			},
			descriptor: descriptor(),
		};
		const flipped = createSqliteBootstrapIntegrity(flipping as never);
		expect(reads).toBe(1);
		expect(flipped.policyStoreId).toBe('["main","rolebook"]');
		expect(flipped.descriptorDigest).toBe(PROVIDER.descriptorDigest);
	});
});
