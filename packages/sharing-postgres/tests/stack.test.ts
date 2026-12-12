import { definePolicy } from "@rolebook/core";
import {
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractCommands,
} from "@rolebook/sharing-testkit";
import { drizzle } from "drizzle-orm/node-postgres";
import {
	createPostgresBootstrapIntegrity,
	planPostgresSharingStackMigrations,
} from "../src/index.js";

import { expect, test } from "bun:test";
import {
	createSharing,
	createVersionedSharing,
	defineShareableResource,
	generateListingCursorKey,
	RolebookConfigurationError,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createPostgresSharingStack,
	createPostgresSharingAdapter,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	type CreatePostgresSharingAdapterOptions,
} from "../src/index.js";
import { createPgExecutor } from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";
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
const projection = createPostgresLocalIdentityProjection({ table: "subjects" });
const resource = {
	resourceType: "project",
	table: ["public", "project"],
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
	const pool = new Pool();
	expect(() => createPgExecutor(new Proxy(pool, {}))).toThrow(RolebookConfigurationError);
	expect(() => createPgExecutor({ query() {} } as never)).toThrow(RolebookConfigurationError);
	const executor = createPgExecutor(pool);
	try {
		const base = {
			executor,
			resource,
			pageIdentity: { source, resolver: projection.identity },
			lockEligibleSubjects: projection.lockEligibleSubjects,
		};
		const build = (overrides: Partial<CreatePostgresSharingAdapterOptions> = {}) => ({
			...options,
			definition: defineShareableResource({
				...config,
				adapter: createPostgresSharingAdapter({ ...base, ...overrides }),
			}),
		});
		const options = {
			identity: source,
			listingCursorKey,
			invitationTokens,
			requireCapabilities: ["listing"] as const,
		};
		for (const tenantSqlType of ["text", "uuid"] as const) {
			for (const resourceSqlType of ["text", "uuid"] as const) {
				const descriptor = { ...resource, tenantSqlType, resourceSqlType };
				expect(createSharing(build({ resource: descriptor }))).toBeDefined();
				expect(() =>
					createSharing(build({ executor: new Proxy(executor, {}), resource: descriptor })),
				).toThrow(RolebookConfigurationError);
			}
		}
		for (const override of [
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
		const fencePolicy = createPostgresPolicyFence();
		for (const policyStore of [
			{} as never,
			createPostgresPolicyStore({ executor: new Proxy(executor, {}) }),
		]) {
			await expect(
				createVersionedSharing({ ...build({ fencePolicy }), policyStore }),
			).rejects.toThrow(RolebookConfigurationError);
		}
		await expect(
			createVersionedSharing({
				...build(),
				policyStore: createPostgresPolicyStore({ executor }),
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
		const identity = { source, fences: { lockEligibleSubjects: projection.lockEligibleSubjects } };
		expect(
			(await createPostgresSharingStack({ ...stackOptions, features: {}, identity })).sharing,
		).toBeDefined();
		await expect(createPostgresSharingStack({ ...stackOptions, identity })).rejects.toThrow(
			"pageIdentity",
		);
		await expect(
			createPostgresSharingStack({ ...stackOptions, identity, features: { protectedWrites: {} } }),
		).rejects.toThrow("identity.projection");
		const stack = await createPostgresSharingStack(stackOptions);
		expect(stack.migrations.compile()).toContain("CREATE TABLE");
		expect(stack.migrations.rollback({ dropAudit: true }).length).toBeGreaterThan(0);
		await expect(
			createPostgresSharingStack({
				...stackOptions,
				storage: { executor: new Proxy(executor, {}) },
			}),
		).rejects.toThrow(RolebookConfigurationError);
		for (const capability of ["emailInvitations", "protectedWrites", "hierarchy"] as const)
			await expect(
				createPostgresSharingStack({ ...stackOptions, requireCapabilities: [capability] }),
			).rejects.toThrow(RolebookConfigurationError);
	} finally {
		await pool.end();
	}
});
test.skipIf(!postgresTestUrl)(
	"a migrated versioned stack opens protected writes and matching hierarchy control",
	async () => {
		const schema = `rb_stack_${crypto.randomUUID().replaceAll("-", "")}`;
		const pool = new Pool({
			connectionString: postgresTestUrl,
			options: `-c search_path=${schema}`,
		});
		await pool.query(`CREATE SCHEMA ${schema}`);
		const executor = createPgExecutor(pool);
		try {
			await drizzle(pool).transaction(async (tx) => {
				expect(() => createPgExecutor(tx as never)).toThrow(RolebookConfigurationError);
				expect(() =>
					planPostgresSharingStackMigrations({
						storage: { executor: tx as never },
						descriptors: { project: resource },
					}),
				).toThrow(RolebookConfigurationError);
			});
			const policyStore = { tablePrefix: "rolebook", schema };
			const bootstrap = createPostgresBootstrapIntegrity({
				profile: { schema, prefix: "rolebook_control" },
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
			const hierarchy = {
				commands: sharingInheritanceContractCommands,
				label: "live",
				authorityEpoch: "v1",
				bootstrap,
			};
			const descriptors = Object.fromEntries(
				["folder", "document"].map((type) => [
					type,
					{ ...resource, resourceType: type, sharingTablePrefix: type, table: [schema, type] },
				]),
			);
			const definition = {
				policy: definePolicy(sharingInheritanceContractPolicy as never),
				resources: sharingInheritanceContractResources,
			};
			const managed = {
				target: {
					schema,
					table: "document",
					userColumns: ["workspace_id", "id", "version", "title", "rolebook_sharing_revision"],
				},
				fields: [{ field: "title", column: "title", codec: "text" as const }],
			};
			const options = {
				storage: { executor, policyStore },
				identity: { source, projection: { table: [schema, "subjects"] } },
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
			expect(() =>
				planPostgresSharingStackMigrations({ ...options, storage: { executor } }),
			).toThrow("storage.policyStore.schema");
			expect(() =>
				planPostgresSharingStackMigrations({
					...options,
					descriptors: { project: { ...resource, table: "project" } },
				}),
			).toThrow("resource control profile");
			const migrations = planPostgresSharingStackMigrations(options);
			await migrations.apply();
			const stack = await createPostgresSharingStack(options);
			expect(stack.policyStore).toBeDefined();
			expect(
				stack.migrations.rollback().some((step) => step.name.startsWith("policy-store:")),
			).toBe(false);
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
				await expect(
					createPostgresSharingStack({
						...options,
						features: { hierarchy, protectedWrites: { document: invalidWriter } },
					}),
				).rejects.toThrow();
			await expect(
				createPostgresSharingStack({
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
			).rejects.toThrow();
		} finally {
			await pool.query(`DROP SCHEMA ${schema} CASCADE`);
			await pool.end();
		}
	},
	30000,
);
