/**
 * The `@rolebook/sharing-testkit` inherited-access contract on SQLite, set up only through the
 * package's public entry points: `enableSqliteInheritedReads`, `createSqliteHierarchyControl`,
 * `runSqliteHierarchyInventory`, `createSqliteBootstrapIntegrity` and the existing public
 * migrations, policy store and local identity projection. Raw SQL is used for fixture tables, the
 * identity projection rows, and the contract's one storage-corruption seam.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	hierarchyConfigurationGeneration,
	type PolicyStore,
	policyDigest,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	sharingInheritanceContractCommands,
	sharingInheritanceContractIdentityAssignments,
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
	type SharingInheritanceContractFixture,
} from "@rolebook/sharing-testkit";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import {
	applyPolicyCatalogRegistration,
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteAuthorizedQueries,
	createSqliteBootstrapIntegrity,
	createSqliteHierarchyControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	enableSqliteInheritedReads,
	hierarchyControlTables,
	runSqliteHierarchyInventory,
} from "../src/index.js";
import { hierarchyFamily } from "./support.js";

export const tables = hierarchyControlTables();
export const policy = definePolicy(sharingInheritanceContractPolicy as never);
export const TENANTS = Object.values(sharingInheritanceContractTenants);
const user = (id: string) => ({ type: "user", id });
export const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

export const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

export async function publish(store: PolicyStore, published = policy) {
	const policy = published;
	const digest = policyDigest(policy);
	const at = new Date();
	const audit = (action: string) => ({
		id: crypto.randomUUID(),
		action,
		digest,
		actor: user("op"),
		occurredAt: at,
	});
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(policy),
			createdAt: at,
			createdBy: user("op"),
		},
		audit: audit("policy.version_saved"),
	} as never);
	const pointer = await store.readActivePointer();
	await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: user("op"),
		audit: audit("policy.activated"),
	} as never);
}

/** A generic identity that resolves every subject of a flat tenant, without assignments. */
export const flatIdentity = {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): Promise<TenantPrincipal> {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		} as never;
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

/** The generic identity callback is never consulted for an enrolled tenant. */
export const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("the generic identity adapter must not be reached");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

export async function createFixture(
	options: {
		/** The definition's (and first published) policy; the contract policy by default. */
		readonly policy?: typeof policy;
		/** Enroll and activate tenant_a and tenant_b (default true). */
		readonly enroll?: boolean;
		/**
		 * Serve flat tenants: a generic identity that resolves every subject (no assignments) and an
		 * enabled inspection, so a flat route that is NOT refused answers instead of throwing.
		 */
		readonly flatServing?: boolean;
		readonly appendInspection?: () => Promise<void>;
		readonly clock?: { now(): Date };
	} = {},
): Promise<SharingInheritanceContractFixture & { db: Database }> {
	const initialPolicy = options.policy ?? policy;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-inheritance-contract-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	for (const type of ["folder", "document"]) {
		const family = hierarchyFamily(type);
		db.run(family.schema);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			db.run(migration.sql);
	}
	db.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	db.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	for (const tenantId of TENANTS) {
		db.run(
			"INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')",
			[tenantId],
		);
		for (const subject of Object.values(sharingInheritanceContractSubjects))
			db.run(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, ?, '[]', '{}', NULL)`,
				[
					tenantId,
					subject.type,
					subject.id,
					JSON.stringify(sharingInheritanceContractIdentityAssignments(subject)),
				],
			);
	}
	// The public worker executor: strict listing pages need it.
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
	await publish(store, initialPolicy);
	const bootstrap = createSqliteBootstrapIntegrity({
		controlPrefix: tables.prefix,
		policyStore: { tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapterFor = (type: string) =>
		createSqliteSharingAdapter({
			executor,
			resource: hierarchyFamily(type).descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			fencePolicy: createSqlitePolicyFence(),
			pageIdentity: { source: remote, resolver: projection.identity },
		});
	const definition = defineSharing({
		policy: initialPolicy,
		resources: {
			folder: { ...sharingInheritanceContractResources.folder, adapter: adapterFor("folder") },
			document: {
				...sharingInheritanceContractResources.document,
				adapter: adapterFor("document"),
			},
		} as never,
	});
	const commands = sharingInheritanceContractCommands as never;
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "contract",
		definition,
		commands,
	});
	enableSqliteInheritedReads({
		definition,
		commands,
		configurationGeneration,
		authorityEpoch: "epoch-1",
		identity: projection,
		bootstrap,
	});
	const sharing = await createVersionedSharing({
		definition,
		...(options.clock ? { clock: options.clock } : {}),
		identity: options.flatServing ? flatIdentity : remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
		...(options.flatServing
			? {
					inspection: {
						audit: { append: options.appendInspection ?? (async () => {}) },
						limiter: { acquire: async () => ({ allowed: true, release: () => {} }) },
					},
				}
			: {}),
	} as never);
	const control = createSqliteHierarchyControl({
		sharing: sharing as never,
		policy: initialPolicy,
		commands,
		bootstrap,
		authorityEpoch: "epoch-1",
		configurationGeneration,
	});
	const operator = sharingInheritanceContractSubjects.operator;
	const as = (tenantId: string, actor: { type: string; id: string } = operator) =>
		control.forTenant({ tenantId, actor });
	const inventory = async (tenantId: string) => {
		let result: { readonly status: string } = { status: "progress" };
		for (let batch = 0; batch < 20 && result.status === "progress"; batch += 1)
			result = await runSqliteHierarchyInventory(control, tenantId);
		return result;
	};
	const definedResources = definition.resources as unknown as Record<
		string,
		{ readonly adapter: ReturnType<typeof adapterFor> }
	>;
	const adapters: Record<string, ReturnType<typeof adapterFor> | undefined> = {
		folder: definedResources.folder?.adapter,
		document: definedResources.document?.adapter,
	};
	for (const tenantId of TENANTS.filter(
		(id) => options.enroll !== false && id !== sharingInheritanceContractTenants.unenrolled,
	)) {
		expect(await as(tenantId).enroll({ idempotencyKey: `enroll-${tenantId}` })).toMatchObject({
			status: "enrolled",
		});
		expect(await inventory(tenantId)).toMatchObject({ status: "complete" });
		expect(await as(tenantId).activate({ idempotencyKey: `activate-${tenantId}` })).toMatchObject({
			status: "activated",
		});
	}
	const versions = (tenantId: string, ref: { type: string; id: string }) =>
		db
			.query(
				`SELECT version, CAST(rolebook_sharing_revision AS TEXT) AS revision FROM ${ref.type} WHERE workspace_id = ? AND id = ?`,
			)
			.get(tenantId, ref.id) as { version: string; revision: string };
	const applied = (label: string, result: unknown) => {
		if ((result as { status?: string }).status !== "applied")
			throw new Error(`${label}: ${JSON.stringify(result)}`);
	};
	const createAs: SharingInheritanceContractFixture["createAs"] = (
		actor,
		tenantId,
		resource,
		parent,
	) =>
		as(tenantId, actor).structure.create({
			resource,
			parent,
			occurredAt: new Date(),
			async createResource(tx) {
				await tx.query(
					`INSERT INTO ${resource.type} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
					[tenantId, resource.id],
				);
				return "applied";
			},
		});
	const value: SharingInheritanceContractFixture = {
		sharing: sharing as never,
		createAs,
		async create(tenantId, resource, parent) {
			applied(`create ${resource.id}`, await createAs(operator, tenantId, resource, parent));
		},
		async delete(tenantId, resource) {
			const current = versions(tenantId, resource);
			applied(
				`delete ${resource.id}`,
				await as(tenantId).structure.delete({
					resource,
					expectedResourceVersion: current.version,
					expectedSharingRevision: current.revision,
					idempotencyKey: `delete-${resource.id}`,
					idempotencyFingerprint: resource.id,
					occurredAt: new Date(),
					async deleteResource(tx) {
						await tx.query(`DELETE FROM ${resource.type} WHERE workspace_id = ? AND id = ?`, [
							tenantId,
							resource.id,
						]);
						return "applied";
					},
				}),
			);
		},
		control: (tenantId, actor) => as(tenantId, actor),
		inventory,
		async sharingWith(change) {
			const changed = change(sharingInheritanceContractResources) as Record<string, object>;
			return (await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: Object.fromEntries(
						Object.entries(changed).map(([type, configuration]) => [
							type,
							{ ...configuration, adapter: adapters[type] },
						]),
					) as never,
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			})) as never;
		},
		async corruptHeight(tenantId, resource, height) {
			db.run(
				`UPDATE "${tables.link}" SET subtree_height = ? WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[height, tenantId, resource.type, resource.id],
			);
		},
		async removeOwnerRow(tenantId, resource) {
			db.exec("PRAGMA foreign_keys=OFF");
			db.run(
				`DELETE FROM ${resource.type}_rolebook_owner WHERE tenant_id = ? AND resource_id = ?`,
				[tenantId, resource.id],
			);
			db.exec("PRAGMA foreign_keys=ON");
		},
		async insertRawMembership(tenantId, scope, subject, role) {
			db.run(
				`INSERT INTO ${scope.type}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, ?, ?, ?, 0, 'user', 'operator', NULL)`,
				[tenantId, scope.id, subject.type, subject.id, role],
			);
		},
		async insertUnplacedResource(tenantId, resource) {
			db.run(
				`INSERT INTO ${resource.type} (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')`,
				[tenantId, resource.id],
			);
			const adapter = adapters[resource.type];
			if (!adapter) throw new Error(`no adapter for ${resource.type}`);
			expect(
				await adapter.initializeResource({
					tenantId,
					resourceId: resource.id,
					owner: operator,
					actor: operator,
					occurredAt: new Date(),
				}),
			).toBe("applied");
		},
		async move(tenantId, resource, parent) {
			const current = versions(tenantId, resource);
			applied(
				`move ${resource.id}`,
				await as(tenantId).structure.move({
					resource,
					parent,
					expectedResourceVersion: current.version,
					expectedSharingRevision: current.revision,
				} as never),
			);
		},
		async corruptParent(tenantId, resource, parent) {
			// Corruption bypasses the link table's own (tenant, parent) foreign key, as an out-of-band
			// write or a damaged restore would; the reads must still refuse it.
			db.exec("PRAGMA foreign_keys=OFF");
			db.run(
				`UPDATE "${tables.link}" SET parent_type = ?, parent_id = ? WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[parent.type, parent.id, tenantId, resource.type, resource.id],
			);
			db.exec("PRAGMA foreign_keys=ON");
		},
		async close() {
			await executor.close();
			db.close();
		},
	};
	const cursorKey = generateListingCursorKey();
	publishAccess.set(value, (next) => publish(store, next));
	queryAccess.set(value, (sharingFor, tenantId, actor, version) =>
		createSqliteAuthorizedQueries({
			adapter: adapters.document as never,
			sharing: sharingFor as never,
			identity: projection.identity as never,
			queries: [
				{
					name: "documents_by_version",
					version: "v1",
					resourceType: "document",
					action: "read",
					schemaVersion: "s1",
					table: "document",
					tenantColumn: "workspace_id",
					idColumn: "id",
					filters: {
						version: { column: "version", type: "string", operators: ["eq"], disclosable: true },
					},
					sort: {
						column: "id",
						type: "string",
						direction: "asc",
						nulls: "last",
						disclosable: true,
					},
				},
			],
			listingCursorKey: cursorKey,
			environmentId: "contract",
		})
			.forTenant({ tenantId, actor, sessionBinding: "s" })
			.query({
				name: "documents_by_version",
				filters: [{ field: "version", op: "eq", value: version }],
				limit: 10,
			}),
	);
	return Object.assign(value, { db });
}

/** SQLite-only test access: publish and activate a policy in the fixture's store. */
export const publishAccess = new WeakMap<
	object,
	(policy: ReturnType<typeof definePolicy>) => Promise<void>
>();

/** SQLite-only test access: a named query over documents' `version` column, through `sharing`. */
export const queryAccess = new WeakMap<
	object,
	(
		sharing: unknown,
		tenantId: string,
		actor: { readonly type: string; readonly id: string },
		version: string,
	) => Promise<unknown>
>();
