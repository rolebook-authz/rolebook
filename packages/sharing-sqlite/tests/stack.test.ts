import { Database } from "bun:sqlite";
import { definePolicy } from "@rolebook/core";
import {
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractCommands,
} from "@rolebook/sharing-testkit";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { createSqliteBootstrapIntegrity, planSqliteSharingStackMigrations } from "../src/index.js";

import { expect, test } from "bun:test";
import {
	createSharing,
	createVersionedSharing,
	defineShareableResource,
	generateListingCursorKey,
	RolebookConfigurationError,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import {
	createSqliteSharingStack,
	createSqliteSharingAdapter,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	type CreateSqliteSharingAdapterOptions,
} from "../src/index.js";
import { rejectionOf, walFile } from "./bun-query-support.js";
const source: TenantIdentityAdapter = {
	async resolvePrincipal() {
		throw new Error("unexpected lookup");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};
const listingCursorKey = generateListingCursorKey();
const invitationTokens = {
	issue() {
		throw new Error();
	},
	digest() {
		throw new Error();
	},
};
const projection = createSqliteLocalIdentityProjection({ table: "subjects" });
const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow() {
		throw new Error();
	},
};
const config = {
	resource: "project",
	ownershipRole: "owner",
	memberRoles: [{ label: "viewer", rules: [{ effect: "allow", permission: "project:read" }] }],
	actions: { read: "project:read" },
	management: {
		members: "project:manage",
		invitations: "project:invite",
		ownership: "project:transfer",
	},
} as const;
test("construction evidence follows the actual page, fence and policy bindings", async () => {
	const file = walFile();
	const executor = createBunSqliteQueryExecutor({ filename: file.filename });
	try {
		const base = {
			executor,
			resource,
			pageIdentity: { source, resolver: projection.identity },
			lockEligibleSubjects: projection.lockEligibleSubjects,
		};
		const build = (overrides: Partial<CreateSqliteSharingAdapterOptions> = {}) => ({
			...options,
			definition: defineShareableResource({
				...config,
				adapter: createSqliteSharingAdapter({ ...base, ...overrides }),
			}),
		});
		const options = {
			identity: source,
			listingCursorKey,
			invitationTokens,
			requireCapabilities: ["listing"] as const,
		};
		expect(createSharing(build())).toBeDefined();
		for (const override of [
			{ executor: new Proxy(executor, {}) },
			{ resource: { ...resource, tenantColumn: resource.idColumn.toUpperCase() } },
			{ lockEligibleSubjects: undefined as never },
			{ lockEligibleSubjects: async () => true },
			{ pageIdentity: { source: { ...source }, resolver: projection.identity } },
		])
			expect(() => createSharing(build(override))).toThrow(RolebookConfigurationError);
		expect(
			createSharing(
				build({
					lockEligibleSubjects: async () => true,
					readEligibleSubjects: projection.readEligibleSubjects,
				}),
			),
		).toBeDefined();
		expect(() => createSharing({ ...build(), requireCapabilities: ["emailInvitations"] })).toThrow(
			RolebookConfigurationError,
		);
		expect(
			createSharing({
				...build({ lockInvitationRecipient: async () => true }),
				requireCapabilities: ["emailInvitations"],
			}),
		).toBeDefined();
		const fencePolicy = createSqlitePolicyFence();
		for (const policyStore of [
			{} as never,
			createSqlitePolicyStore({ executor: new Proxy(executor, {}) }),
		]) {
			await expect(
				createVersionedSharing({ ...build({ fencePolicy }), policyStore }),
			).rejects.toThrow(RolebookConfigurationError);
		}
		await expect(
			createVersionedSharing({
				...build(),
				policyStore: createSqlitePolicyStore({ executor }),
				requireCapabilities: ["versioned"],
			}),
		).rejects.toThrow(RolebookConfigurationError);
		const definition = build().definition;
		const stackOptions = {
			definition,
			storage: { executor },
			identity: { source, projection: { table: "subjects" } },
			descriptors: { project: resource },
			listingCursorKey,
			features: { listing: true },
		};
		const ormHandle = new Database(":memory:");
		try {
			drizzle(ormHandle).transaction((tx) => {
				expect(() =>
					planSqliteSharingStackMigrations({ ...stackOptions, storage: { executor: tx as never } }),
				).toThrow(RolebookConfigurationError);
			});
		} finally {
			ormHandle.close();
		}
		const identity = { source, fences: { lockEligibleSubjects: projection.lockEligibleSubjects } };
		expect(
			(await createSqliteSharingStack({ ...stackOptions, features: {}, identity })).sharing,
		).toBeDefined();
		await expect(createSqliteSharingStack({ ...stackOptions, identity })).rejects.toThrow(
			"pageIdentity",
		);
		await expect(
			createSqliteSharingStack({ ...stackOptions, identity, features: { protectedWrites: {} } }),
		).rejects.toThrow("identity.projection");
		const stack = await createSqliteSharingStack(stackOptions);
		expect(stack.migrations.compile()).toContain("CREATE TABLE");
		expect(stack.migrations.rollback({ dropAudit: true }).length).toBeGreaterThan(0);
		await expect(
			createSqliteSharingStack({ ...stackOptions, storage: { executor: new Proxy(executor, {}) } }),
		).rejects.toThrow(RolebookConfigurationError);
		for (const capability of ["emailInvitations", "protectedWrites", "hierarchy"] as const)
			await expect(
				createSqliteSharingStack({ ...stackOptions, requireCapabilities: [capability] }),
			).rejects.toThrow(RolebookConfigurationError);
	} finally {
		await executor.close();
		file.dispose();
	}
});
test("a migrated versioned stack opens protected writes and matching hierarchy control", async () => {
	const file = walFile();
	const executor = createBunSqliteQueryExecutor({ filename: file.filename });
	try {
		const policyStore = { tablePrefix: "rolebook" };
		const bootstrap = createSqliteBootstrapIntegrity({
			policyStore,
			descriptor: {
				resourceType: "tenant_admin",
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		});
		const hierarchy = {
			commands: sharingInheritanceContractCommands,
			label: "live",
			authorityEpoch: "v1",
			bootstrap,
		};
		const descriptors = Object.fromEntries(
			["folder", "document"].map((type) => [
				type,
				{ ...resource, resourceType: type, sharingTablePrefix: type, table: type },
			]),
		);
		const definition = {
			policy: definePolicy(sharingInheritanceContractPolicy as never),
			resources: sharingInheritanceContractResources,
		};
		const managed = {
			target: {
				table: "document",
				userColumns: ["workspace_id", "id", "version", "title", "rolebook_sharing_revision"],
			},
			fields: [{ field: "title", column: "title", codec: "text" as const }],
		};
		const options = {
			storage: { executor, policyStore },
			identity: { source, projection: { table: "subjects" } },
			definition,
			descriptors,
			features: {
				hierarchy,
				protectedWrites: {
					document: {
						managed,
						authorityEpoch: "v1",
						environmentId: "test",
						journalPrefix: "journal",
					},
				},
			},
			requireCapabilities: ["protectedWrites", "hierarchy", "versioned"] as const,
		};
		for (const type of ["folder", "document"])
			await executor.query(
				`CREATE TABLE ${
					type
				} (workspace_id text NOT NULL,id text NOT NULL,version text NOT NULL,title text NOT NULL,PRIMARY KEY(workspace_id,id))`,
			);
		const migrations = planSqliteSharingStackMigrations(options);
		await migrations.apply();
		const stack = await createSqliteSharingStack(options);
		expect(stack.policyStore).toBeDefined();
		expect(stack.migrations.rollback().some((step) => step.name.startsWith("policy-store:"))).toBe(
			false,
		);
		expect(
			stack.migrations
				.rollback({ dropAudit: true })
				.some((step) => step.name.startsWith("policy-store:")),
		).toBe(true);
		expect(stack.hierarchy).toBeDefined();
		expect(stack.protectedWrites?.document).toBeDefined();
		expect(stack.migrations.compile()).toBe(migrations.compile());
		for (const invalidWriter of [
			{ ...options.features.protectedWrites.document, authorityEpoch: "different-epoch" },
			{
				...options.features.protectedWrites.document,
				managed: { ...managed, target: { ...managed.target, table: "wrong_target" } },
			},
		])
			expect(
				await rejectionOf(
					createSqliteSharingStack({
						...options,
						features: { hierarchy, protectedWrites: { document: invalidWriter } },
					}),
				),
			).toBeInstanceOf(Error);
		expect(
			await rejectionOf(
				createSqliteSharingStack({
					...options,
					features: {
						...options.features,
						hierarchy: {
							commands: hierarchy.commands,
							bootstrap,
							authorityEpoch: hierarchy.authorityEpoch,
							configurationGeneration: "wrong",
						},
					},
				}),
			),
		).toBeInstanceOf(Error);
	} finally {
		await executor.close();
		file.dispose();
	}
}, 30000);
