import { describe, expect, test } from "bun:test";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createOwnerInventory,
	createSharing,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	HierarchyUnavailableError,
	hierarchyConfigurationGeneration,
	type PolicyStore,
	policyDigest,
	type SharingResourceConfigurations,
	type TenantPrincipal,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	sharingInheritanceContract,
	sharingInheritanceContractCommands,
	sharingInheritanceContractIdentityAssignments,
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
	type SharingInheritanceContractFixture,
} from "@rolebook/sharing-testkit";
import { hierarchyReadEntry } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import {
	safeGovernedPolicy,
	governedInheritanceContract,
	legacyTransferRow,
} from "../../sharing-testkit/runner/governed-inheritance.js";
/**
 * The `@rolebook/sharing-testkit` inherited-access contract on PostgreSQL, set up through the
 * package's public entry points: `enablePostgresInheritedReads`, `createPostgresHierarchyControl`,
 * `runPostgresHierarchyInventory`, `createPostgresBootstrapIntegrity` (via the shared harness) and
 * the existing public migrations, policy store and local identity projection. Raw SQL is used for
 * fixture tables, the identity projection rows, and the contract's one storage-corruption seam.
 */
import { exerciseReadmissionRecovery } from "../../sharing-testkit/runner/readmission-recovery.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import { openPostgresGovernanceStoreSession } from "../src/governance-store.js";
import {
	createPgExecutor,
	createPostgresAuthorizedKeyReader,
	createPostgresAuthorizedQueries,
	createPostgresGovernanceAttachment,
	createPostgresHierarchyControl,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	enablePostgresInheritedReads,
	type PostgresSharingAdapter,
	runPostgresHierarchyInventory,
} from "../src/index.js";
import { applyPostgresMigrations } from "../src/migrate.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { withSerializableRetry } from "../src/sql.js";
import { governanceRequestIds } from "./governance-request-fixture.js";
import { createHierarchyFixture } from "./hierarchy-pg-harness.js";
import { postgresTestUrl } from "./postgres-gate.js";

const policy = definePolicy(sharingInheritanceContractPolicy as never);
const TENANTS = Object.values(sharingInheritanceContractTenants);
const user = (id: string) => ({ type: "user", id });
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

/** The contract policy with `folder` not recursive: what a deployment enabled before recursion. */
const flatPolicy = definePolicy({
	...sharingInheritanceContractPolicy,
	version: "inheritance-contract-flat",
	resources: {
		...sharingInheritanceContractPolicy.resources,
		folder: { actions: sharingInheritanceContractPolicy.resources.folder.actions },
	},
} as never);

async function publish(store: PolicyStore, published = policy) {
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
const flatIdentity = {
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
const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("the generic identity adapter must not be reached");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const rawAccess = new WeakMap<
	object,
	{
		readonly pool: Pool;
		readonly schema: string;
		readonly adapters: Record<string, PostgresSharingAdapter | undefined>;
		readonly operator: { readonly type: string; readonly id: string };
		/** Publishes and activates `policy` in the fixture's policy store. */
		readonly publish: (policy: ReturnType<typeof definePolicy>) => Promise<void>;
		/** A named query over documents' `version` column, run through `sharing`. */
		readonly query: (
			sharing: unknown,
			tenantId: string,
			actor: { readonly type: string; readonly id: string },
			version: string,
		) => Promise<unknown>;
	}
>();

async function createFixture(
	options: {
		/** The definition's (and first published) policy; the contract policy by default. */
		readonly policy?: typeof policy;
		/** Enroll and activate tenant_a and tenant_b (default true). */
		readonly enroll?: boolean;
		readonly uuidDocuments?: boolean;
		/**
		 * Serve flat tenants: a generic identity that resolves every subject (no assignments) and an
		 * enabled inspection, so a flat route that is NOT refused answers instead of throwing.
		 */
		readonly flatServing?: boolean;
		readonly appendInspection?: () => Promise<void>;
		readonly clock?: { now(): Date };
	} = {},
): Promise<SharingInheritanceContractFixture> {
	const initialPolicy = options.policy ?? policy;
	const fixture = await createHierarchyFixture(2, {
		unqualifiedTables: true,
		uuidDocuments: options.uuidDocuments === true,
	});
	const [sql] = fixture.connections;
	if (!sql) throw new Error("connection");
	// Commands and Sharing writes hold one transaction while their fences read on others: a small
	// pool on the production executor, as the owning hierarchy-command suites use.
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${fixture.schema},pg_catalog`,
	});
	const executor = createPgExecutor(pool);
	await sql.unsafe(`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	for (const tenantId of TENANTS) {
		await fixture.seedBootstrap(tenantId);
		for (const subject of Object.values(sharingInheritanceContractSubjects)) {
			await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [
				tenantId,
				subject.id,
			]);
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $4::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[
					tenantId,
					subject.type,
					subject.id,
					JSON.stringify(sharingInheritanceContractIdentityAssignments(subject)),
				],
			);
		}
	}
	const store = createPostgresPolicyStore({ executor, schema: fixture.schema });
	await publish(store, initialPolicy);
	const projection = createPostgresLocalIdentityProjection({
		table: [fixture.schema, "identity_projection"],
	});
	const adapterFor = (resource: typeof fixture.resource | typeof fixture.folderResource) =>
		createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			fencePolicy: createPostgresPolicyFence({ schema: fixture.schema }),
			pageIdentity: { source: remote, resolver: projection.identity },
		});
	const definition = defineSharing({
		policy: initialPolicy,
		resources: {
			folder: {
				...sharingInheritanceContractResources.folder,
				adapter: adapterFor(fixture.folderResource),
			},
			document: {
				...sharingInheritanceContractResources.document,
				adapter: adapterFor(fixture.resource),
			},
		} as never,
	});
	const commands = sharingInheritanceContractCommands as never;
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "contract",
		definition,
		commands,
	});
	enablePostgresInheritedReads({
		definition,
		commands,
		configurationGeneration,
		authorityEpoch: "epoch-1",
		identity: projection,
		bootstrap: fixture.bootstrap,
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
	const control = createPostgresHierarchyControl({
		sharing: sharing as never,
		policy: initialPolicy,
		commands,
		bootstrap: fixture.bootstrap,
		authorityEpoch: "epoch-1",
		configurationGeneration,
	});
	const operator = sharingInheritanceContractSubjects.operator;
	const as = (tenantId: string, actor: { type: string; id: string } = operator) =>
		control.forTenant({ tenantId, actor });
	const inventory = async (tenantId: string) => {
		let result: { readonly status: string } = { status: "progress" };
		for (let batch = 0; batch < 20 && result.status === "progress"; batch += 1)
			result = await runPostgresHierarchyInventory(control, tenantId);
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
	const table = (type: string) => (type === "document" ? "project" : "folder");
	const prefix = (type: string) =>
		type === "document"
			? fixture.resource.sharingTablePrefix
			: fixture.folderResource.sharingTablePrefix;
	/** Raw corruption: drop every foreign key on or into `relation` (the schema is dropped on close). */
	const unconstrain = async (tx: typeof sql, relation: string) => {
		const constraints = (await tx.unsafe(
			`SELECT conrelid::regclass::text AS relation, conname FROM pg_constraint
WHERE contype = 'f' AND (conrelid = $1::regclass OR confrelid = $1::regclass)`,
			[relation],
		)) as { relation: string; conname: string }[];
		for (const constraint of constraints)
			await tx.unsafe(
				`ALTER TABLE ${constraint.relation} DROP CONSTRAINT "${constraint.conname.replaceAll('"', '""')}"`,
			);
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
					`INSERT INTO ${fixture.schema}.${table(resource.type)} (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
					[tenantId, resource.id],
				);
				return "applied";
			},
		});
	const versions = async (tenantId: string, ref: { type: string; id: string }) => {
		const rows = (await sql.unsafe(
			`SELECT version, rolebook_sharing_revision::text AS revision FROM ${table(ref.type)} WHERE workspace_id = $1 AND id = $2`,
			[tenantId, ref.id],
		)) as { version: string; revision: string }[];
		const row = rows[0];
		if (!row) throw new Error(`no row ${ref.id}`);
		return row;
	};
	const applied = (label: string, result: unknown) => {
		if ((result as { status?: string }).status !== "applied")
			throw new Error(`${label}: ${JSON.stringify(result)}`);
	};
	const value: SharingInheritanceContractFixture = {
		sharing: sharing as never,
		createAs,
		async create(tenantId, resource, parent) {
			applied(`create ${resource.id}`, await createAs(operator, tenantId, resource, parent));
		},
		async delete(tenantId, resource) {
			const current = await versions(tenantId, resource);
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
						await tx.query(
							`DELETE FROM ${fixture.schema}.${table(resource.type)} WHERE workspace_id = $1 AND id = $2`,
							[tenantId, resource.id],
						);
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
			await sql.begin(async (tx) => {
				await unconstrain(tx, fixture.tables.link);
				await tx.unsafe(`ALTER TABLE ${fixture.tables.link} DISABLE TRIGGER USER`);
				await tx.unsafe(
					`UPDATE ${fixture.tables.link} SET subtree_height = $1 WHERE tenant_id = $2 AND resource_type = $3 AND resource_id = $4`,
					[height, tenantId, resource.type, resource.id],
				);
				await tx.unsafe(`ALTER TABLE ${fixture.tables.link} ENABLE TRIGGER USER`);
			});
		},
		async removeOwnerRow(tenantId, resource) {
			const owner = `${fixture.schema}.${prefix(resource.type)}_rolebook_owner`;
			// No constraint is dropped here: the registry validates the Sharing tables' shape, so only
			// the row goes (nothing references an owner row).
			await sql.begin(async (tx) => {
				await tx.unsafe(`ALTER TABLE ${owner} DISABLE TRIGGER USER`);
				await tx.unsafe(`DELETE FROM ${owner} WHERE tenant_id = $1 AND resource_id = $2`, [
					tenantId,
					resource.id,
				]);
				await tx.unsafe(`ALTER TABLE ${owner} ENABLE TRIGGER USER`);
			});
		},
		async insertRawMembership(tenantId, scope, subject, role) {
			await sql.unsafe(
				`INSERT INTO ${fixture.schema}.${prefix(scope.type)}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, $5, now(), 'user', 'operator', NULL)`,
				[tenantId, scope.id, subject.type, subject.id, role],
			);
		},
		async insertUnplacedResource(tenantId, resource) {
			await sql.unsafe(
				`INSERT INTO ${fixture.schema}.${table(resource.type)} (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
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
			const current = await versions(tenantId, resource);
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
			// Corruption bypasses the link table's own foreign keys and user triggers, as an
			// out-of-band write or a damaged restore would; the reads must still refuse it. The
			// fixture's role owns its schema (no superuser needed, as in CI); the schema is dropped on
			// close, so the dropped constraints never outlive the case.
			await sql.begin(async (tx) => {
				await unconstrain(tx, fixture.tables.link);
				await tx.unsafe(`ALTER TABLE ${fixture.tables.link} DISABLE TRIGGER USER`);
				await tx.unsafe(
					`UPDATE ${fixture.tables.link} SET parent_type = $1, parent_id = $2 WHERE tenant_id = $3 AND resource_type = $4 AND resource_id = $5`,
					[parent.type, parent.id, tenantId, resource.type, resource.id],
				);
				await tx.unsafe(`ALTER TABLE ${fixture.tables.link} ENABLE TRIGGER USER`);
			});
		},
		async close() {
			await pool.end();
			await fixture.close();
		},
	};
	// PostgreSQL-only test access (not part of the contract fixture).
	const cursorKey = generateListingCursorKey();
	const query = (
		sharingFor: unknown,
		tenantId: string,
		actor: { readonly type: string; readonly id: string },
		version: string,
	) =>
		createPostgresAuthorizedQueries({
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
					table: "project",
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
			});
	rawAccess.set(value, {
		pool,
		schema: fixture.schema,
		adapters,
		operator,
		query,
		publish: (next) => publish(store, next),
	});
	return value;
}

test.skipIf(!postgresTestUrl)(
	"strict UUID document hydration checks the native target before applying inherited access",
	async () => {
		const fixture = await createFixture({ uuidDocuments: true });
		const { primary: tenantId } = sharingInheritanceContractTenants;
		const { operator, alice } = sharingInheritanceContractSubjects;
		const folder = { type: "folder", id: "r1" };
		const document = { type: "document", id: "a0b1c2d3-0123-4567-89ab-cdef12345678" } as const;
		try {
			await fixture.create(tenantId, folder, null);
			await fixture.create(tenantId, document, folder);
			const reader = fixture.sharing.forTenant({ tenantId, actor: alice });
			const list = () => reader.listAccessible({ type: "document", action: "read", limit: 1 });
			expect((await list()).resources).toEqual([]);
			expect(
				await fixture.sharing.forTenant({ tenantId, actor: operator }).execute({
					kind: "grantRole",
					resource: folder,
					subject: alice,
					role: "editor",
					idempotencyKey: "grant-folder",
				}),
			).toMatchObject({ ok: true });
			expect((await list()).resources.map((item) => item.resource)).toEqual([document]);
			expect(
				(await reader.listAccess({ type: "document", limit: 1 })).resources.map(
					(item) => item.resource,
				),
			).toEqual([document]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

describe.skipIf(!postgresTestUrl)("inherited-access contract on PostgreSQL", () => {
	for (const contractCase of sharingInheritanceContract({ create: createFixture }))
		test(contractCase.name, () => contractCase.run(), 60_000);

	test("direct membership filters authorized document keys while inherited grants and denies still apply", async () => {
		const fixture = await createFixture();
		const { primary: tenantId } = sharingInheritanceContractTenants;
		const { operator, alice } = sharingInheritanceContractSubjects;
		const root = { type: "folder", id: "r1" };
		const blocked = { type: "folder", id: "r2" };
		try {
			await fixture.create(tenantId, root, null);
			await fixture.create(tenantId, blocked, null);
			const admin = fixture.sharing.forTenant({ tenantId, actor: operator });
			const grant = async (resource: { type: string; id: string }, role: string) => {
				expect(
					await admin.execute({
						kind: "grantRole",
						resource,
						subject: alice,
						role,
						idempotencyKey: `grant-${resource.id}`,
					}),
				).toMatchObject({ ok: true });
			};
			await grant(root, "editor");
			await grant(blocked, "read_blocked");
			for (const id of ["direct", "inherited", "denied", "unselected"]) {
				const document = { type: "document", id };
				await fixture.create(tenantId, document, id === "denied" ? blocked : root);
				if (id !== "inherited") await grant(document, "viewer");
			}

			const adapter = rawAccess.get(fixture)?.adapters.document;
			if (!adapter) throw new Error("Missing document adapter");
			const reader = createPostgresAuthorizedKeyReader({
				sharing: fixture.sharing,
				adapter,
			});
			const input = {
				context: { tenantId, actor: alice },
				type: "document",
				action: "read",
				resourceIds: ["inherited", "missing", "denied", "direct", "inherited"],
			} as const;
			expect(await reader.read(input, async (tx) => tx.resourceIds)).toEqual([
				"inherited",
				"direct",
			]);
			expect(
				await reader.read({ ...input, directMembershipOnly: true }, async (tx) => tx.resourceIds),
			).toEqual(["direct"]);
			// The direct viewer memberships qualify the documents. Only the folder grants edit.
			expect(
				await reader.read(
					{ context: input.context, type: "document", action: "edit", directMembershipOnly: true },
					async (tx) => tx.resourceIds,
				),
			).toEqual(["direct", "unselected"]);
		} finally {
			await fixture.close();
		}
	}, 60_000);
});

/** Waits until some other backend of this database is blocked on a lock. */
async function waitForLockWait(pool: Pool): Promise<void> {
	for (let attempt = 0; attempt < 300; attempt += 1) {
		const waiting = await pool.query(
			"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid() LIMIT 1",
		);
		if (waiting.rows.length > 0) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("no backend waited for a lock");
}

/**
 * Enrollment against a resource created concurrently by the supported, atomic pattern: the
 * application row and Sharing initialization in one lifecycle transaction. Control takes no lock on
 * the application's tables; the tenant barrier orders the two. A writer that already holds the
 * barrier and then writes its own table finishes (control waits for it, observed in
 * `pg_stat_activity`, and answers `unlinked_resources`); a writer that reaches the barrier after
 * enrollment is refused and rolls its row back. Neither order deadlocks or leaves an unplaced row.
 */
describe.skipIf(!postgresTestUrl)("placement races without an application-table lock", () => {
	type Lifecycle = {
		withLifecycleTransaction<T>(operation: (tx: unknown) => Promise<T>): Promise<T>;
		initializeResourceInTransaction(tx: unknown, input: unknown): Promise<unknown>;
	};
	const access = (fixture: SharingInheritanceContractFixture) => {
		const raw = rawAccess.get(fixture);
		if (!raw) throw new Error("raw access");
		const folder = (raw.adapters as Record<string, Lifecycle | undefined>).folder;
		if (!folder) throw new Error("folder adapter");
		return { ...raw, folder };
	};
	const tenant = sharingInheritanceContractTenants.unenrolled;
	const deferred = () => {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	};

	test("a writer holding the barrier finishes its table write; enroll waits and sees it", async () => {
		const fixture = await createFixture();
		const { pool, schema, operator, folder } = access(fixture);
		try {
			const holding = deferred();
			const release = deferred();
			// The application row already exists; the writer's first table write comes after the barrier.
			await pool.query(
				`INSERT INTO ${schema}.folder (workspace_id, id, version) VALUES ($1, 'racing', 'v1')`,
				[tenant],
			);
			let attempts = 0;
			const writer = folder.withLifecycleTransaction(async (tx) => {
				attempts += 1;
				const query = (tx as { query(sql: string, values?: unknown[]): Promise<unknown> }).query;
				const initialized = await folder.initializeResourceInTransaction(tx, {
					tenantId: tenant,
					resourceId: "racing",
					owner: operator,
					actor: operator,
					occurredAt: new Date(),
				});
				holding.resolve();
				await release.promise;
				// The application's own table write AFTER the barrier: with a control-side table lock
				// this waited on control while control waited on the barrier (a deadlock).
				await query.call(
					tx,
					`UPDATE ${schema}.folder SET version = 'v2' WHERE workspace_id = $1 AND id = 'racing'`,
					[tenant],
				);
				return initialized;
			});
			await holding.promise;
			const deciding = fixture.control(tenant, operator).enroll({ idempotencyKey: "race-1" });
			await waitForLockWait(pool);
			const released = Date.now();
			release.resolve();
			expect(await writer).toBe("applied");
			expect(await deciding).toMatchObject({ status: "unlinked_resources", type: "folder" });
			// No deadlock: detection alone takes deadlock_timeout, after which one side is aborted and
			// retried (the writer would count a second attempt).
			const timeout = await pool.query(
				"SELECT setting::int AS ms FROM pg_settings WHERE name = 'deadlock_timeout'",
			);
			expect(attempts).toBe(1);
			expect(Date.now() - released).toBeLessThan(timeout.rows[0].ms);
		} finally {
			await fixture.close();
		}
	}, 60_000);

	test("a writer reaching the barrier after enrollment is refused and leaves no row", async () => {
		const fixture = await createFixture();
		const { pool, schema, operator, folder } = access(fixture);
		try {
			const inserted = deferred();
			const proceed = deferred();
			const writer = folder.withLifecycleTransaction(async (tx) => {
				const query = (tx as { query(sql: string, values?: unknown[]): Promise<unknown> }).query;
				await query.call(
					tx,
					`INSERT INTO ${schema}.folder (workspace_id, id, version) VALUES ($1, 'late', 'v1')`,
					[tenant],
				);
				inserted.resolve();
				await proceed.promise;
				return folder.initializeResourceInTransaction(tx, {
					tenantId: tenant,
					resourceId: "late",
					owner: operator,
					actor: operator,
					occurredAt: new Date(),
				});
			});
			const refused = writer.then(
				() => undefined,
				(error: unknown) => error,
			);
			await inserted.promise;
			expect(
				await fixture.control(tenant, operator).enroll({ idempotencyKey: "race-2" }),
			).toMatchObject({ status: "enrolled" });
			proceed.resolve();
			expect(await refused).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			const rows = await pool.query(
				`SELECT 1 FROM ${schema}.folder WHERE workspace_id = $1 AND id = 'late'`,
				[tenant],
			);
			expect(rows.rowCount).toBe(0);
			expect(await fixture.inventory(tenant)).toMatchObject({ status: "complete" });
			expect(
				await fixture.control(tenant, operator).activate({ idempotencyKey: "race-2-activate" }),
			).toMatchObject({ status: "activated" });
		} finally {
			await fixture.close();
		}
	}, 60_000);
});

/**
 * A named query on an enrolled tenant whose admission does not hold (mismatched definition,
 * `building`, `quarantined`) answers the same whether its filter matches a private document or
 * nothing: the admission is checked before any candidate is scanned.
 */
describe.skipIf(!postgresTestUrl)("named queries on an enrolled tenant (PostgreSQL)", () => {
	test("an empty and a matching page answer alike when the admission does not hold", async () => {
		const fixture = await createFixture();
		const raw = rawAccess.get(fixture);
		if (!raw) throw new Error("raw access");
		const { operator, query } = raw;
		const bob = sharingInheritanceContractSubjects.bob;
		const { primary: A, secondary: B } = sharingInheritanceContractTenants;
		const parity = async (label: string, sharing: unknown, tenantId: string) => {
			const matching = await query(sharing, tenantId, bob, "v1");
			const empty = await query(sharing, tenantId, bob, "absent");
			expect({ label, result: matching }).toEqual({ label, result: empty });
			expect({ label, result: matching }).toEqual({
				label,
				result: { ok: false, code: "QUERY_UNAVAILABLE" },
			});
		};
		try {
			for (const tenantId of [A, B]) {
				await fixture.create(tenantId, { type: "folder", id: "r1" }, null);
				await fixture.create(
					tenantId,
					{ type: "document", id: "private" },
					{
						type: "folder",
						id: "r1",
					},
				);
			}
			// Active and admitted: bob sees nothing either way, as an ordinary empty page.
			expect(await query(fixture.sharing, A, bob, "v1")).toMatchObject({
				ok: true,
				page: { items: [] },
			});
			// The filter does match the document: its owner is served it.
			expect(await query(fixture.sharing, A, operator, "v1")).toMatchObject({
				ok: true,
				page: { items: [{ id: "private" }] },
			});
			// A definition that does not match the enabled one.
			const other = await fixture.sharingWith((resources) => ({
				...resources,
				document: {
					...resources.document,
					actions: { ...resources.document.actions, edit: "document:read" },
				},
			}));
			await parity("mismatched definition", other, A);
			// building: a custom-role change invalidates the activation; one activate re-enters it.
			const roles = (
				fixture.sharing as unknown as {
					readonly customRoles: {
						list(input: unknown): Promise<{ ok: boolean; revision: unknown }>;
						define(input: unknown): Promise<{ ok: boolean }>;
					};
				}
			).customRoles;
			const listed = await roles.list({ tenantId: A });
			expect(
				(
					await roles.define({
						tenantId: A,
						resourceType: "folder",
						name: "custom:reader",
						template: "viewer",
						rules: [{ effect: "allow", permission: "folder:read" }],
						expectedRevision: listed.revision,
						actor: operator,
					})
				).ok,
			).toBe(true);
			const reactivated = await fixture
				.control(A, operator)
				.activate({ idempotencyKey: "nq-activate" });
			expect(reactivated.status).not.toBe("activated");
			await parity("building", fixture.sharing, A);
			// quarantined: a confirmed cycle quarantines tenant B.
			await fixture.corruptParent(
				B,
				{ type: "folder", id: "r1" },
				{ type: "document", id: "private" },
			);
			for (let read = 0; read < 2; read += 1)
				await fixture.sharing
					.forTenant({ tenantId: B, actor: operator })
					.authorize({ resource: { type: "document", id: "private" }, action: "read" } as never)
					.catch(() => undefined);
			let reason: unknown;
			await fixture.sharing
				.forTenant({ tenantId: B, actor: operator })
				.authorize({ resource: { type: "folder", id: "r1" }, action: "read" } as never)
				.catch((error: { reason?: unknown }) => {
					reason = error.reason;
				});
			expect(reason).toBe("quarantined");
			await parity("quarantined", fixture.sharing, B);
		} finally {
			await fixture.close();
		}
	}, 60_000);
});

/**
 * A policy published after enable that makes `folder` recursive: the flat route of the same
 * adapter instances refuses by type from the evaluating policy, before any lookup or replay, so a
 * present and a missing folder answer alike on a flat tenant (`explain`, `execute`, `authorize`).
 */
describe.skipIf(!postgresTestUrl)(
	"flat-route refusal follows the evaluating policy (PostgreSQL)",
	() => {
		test("a policy publish that adds recursion refuses the flat route by type", async () => {
			const fixture = await createFixture({ policy: flatPolicy, enroll: false, flatServing: true });
			const raw = rawAccess.get(fixture);
			if (!raw) throw new Error("raw access");
			const tenantId = sharingInheritanceContractTenants.unenrolled;
			const bob = sharingInheritanceContractSubjects.bob;
			try {
				await fixture.insertUnplacedResource(tenantId, { type: "folder", id: "present" });
				await raw.publish(policy);
				// The same Sharing instance and adapters now evaluate the recursive policy.
				await (fixture.sharing as unknown as { refresh(): Promise<unknown> }).refresh();
				const tenant = fixture.sharing.forTenant({ tenantId, actor: bob });
				const outcome = async (run: () => Promise<unknown>) => {
					try {
						return { answered: await run() };
					} catch (error) {
						return { reason: (error as { readonly reason?: unknown }).reason };
					}
				};
				for (const [label, run] of [
					[
						"explain",
						(id: string) =>
							tenant.explain({ resource: { type: "folder", id }, action: "read" } as never),
					],
					[
						"execute",
						(id: string) =>
							tenant.execute({
								kind: "grantRole",
								resource: { type: "folder", id },
								subject: sharingInheritanceContractSubjects.alice,
								role: "viewer",
								idempotencyKey: `flat-grant-${id}`,
							} as never),
					],
					[
						"authorize",
						(id: string) =>
							tenant.authorize({ resource: { type: "folder", id }, action: "read" } as never),
					],
				] as const) {
					const present = await outcome(() => run("present"));
					const missing = await outcome(() => run("absent"));
					expect({ label, present }).toEqual({ label, present: missing });
					expect({ label, present }).toEqual({
						label,
						present:
							label === "explain"
								? { answered: { ok: false, code: "INSPECTION_UNAVAILABLE" } }
								: { reason: "not_enrolled" },
					});
				}
			} finally {
				await fixture.close();
			}
		}, 60_000);
	},
);

/**
 * The documented recovery sequence (`sharing/inheritance.mdx`, reconfiguration): a tenant holding a
 * grant whose custom role reaches below its scope cannot be re-activated after a configuration
 * change, and its membership writes are refused meanwhile. Editing the role so it no longer
 * reaches, re-activating (activate, inventory to completion, activate), revoking, editing the role
 * back, re-activating and granting again restores the intended state.
 */
describe.skipIf(!postgresTestUrl)(
	"the documented reconfiguration recovery sequence (PostgreSQL)",
	() => {
		test("edit, re-activate, revoke, edit back, re-activate, grant again", async () => {
			const fixture = await createFixture();
			const { primary: A } = sharingInheritanceContractTenants;
			const { operator, alice, bob } = sharingInheritanceContractSubjects;
			const folderRef = (id: string) => ({ type: "folder", id });
			const documentRef = { type: "document", id: "d1" };
			const roles = (
				fixture.sharing as unknown as {
					readonly customRoles: {
						list(input: unknown): Promise<{ readonly ok: boolean; readonly revision: string }>;
						define(input: unknown): Promise<{ readonly ok: boolean; readonly code: string }>;
					};
				}
			).customRoles;
			let keys = 0;
			const key = (label: string) => {
				keys += 1;
				return `recovery-${label}-${keys}`;
			};
			const define = async (
				name: string,
				rules: readonly { effect: string; permission: string }[],
			) => {
				const listed = await roles.list({ tenantId: A });
				const defined = await roles.define({
					tenantId: A,
					resourceType: "folder",
					name,
					template: "viewer",
					rules,
					expectedRevision: listed.revision,
					actor: operator,
				});
				expect({ name, code: defined.code }).toEqual({ name, code: "DEFINED" });
			};
			/** activate, then inventory to completion and activate again, until activated (or not). */
			const reactivate = async () => {
				let status = (
					await fixture.control(A, operator).activate({ idempotencyKey: key("activate") })
				).status;
				for (let round = 0; status !== "activated" && round < 3; round += 1) {
					await fixture.inventory(A);
					status = (
						await fixture.control(A, operator).activate({ idempotencyKey: key("activate") })
					).status;
				}
				return status;
			};
			const member = (
				kind: "grantRole" | "revokeMember",
				subject: { readonly type: string; readonly id: string } = alice,
			) =>
				fixture.sharing.forTenant({ tenantId: A, actor: operator }).execute({
					kind,
					resource: folderRef("f1"),
					subject,
					...(kind === "grantRole" ? { role: "custom:reader" } : {}),
					idempotencyKey: key(kind),
				} as never);
			const reads = async () =>
				(
					await fixture.sharing
						.forTenant({ tenantId: A, actor: alice })
						.authorize({ resource: documentRef, action: "read" } as never)
				).allowed;
			const reaching = [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			] as const;
			try {
				await fixture.create(A, folderRef("r1"), null);
				await fixture.create(A, folderRef("f1"), folderRef("r1"));
				await fixture.create(A, documentRef, folderRef("f1"));
				await define("custom:reader", reaching);
				expect(await reactivate()).toBe("activated");
				// Two subjects hold the reaching role on the same folder.
				expect(await member("grantRole")).toMatchObject({ ok: true });
				expect(await member("grantRole", bob)).toMatchObject({ ok: true });
				expect(await reads()).toBe(true);
				// A configuration change (another tenant role) with the reaching grant stored: blocked.
				await define("custom:other", [{ effect: "allow", permission: "folder:read" }]);
				expect(await reactivate()).not.toBe("activated");
				let refused: unknown;
				try {
					await member("revokeMember");
				} catch (error) {
					refused = error;
				}
				expect(refused).toBeInstanceOf(HierarchyUnavailableError);
				// (1) edit the role so the stored grant no longer reaches: it may allow nothing on an
				// inheriting type (`folder` is recursive, so even `folder:read` reaches child folders);
				// (2) re-activate.
				await define("custom:reader", [{ effect: "deny", permission: "folder:read" }]);
				expect(await reactivate()).toBe("activated");
				// (3) revoke every grant that will reach under the intended role, whoever holds it.
				expect(await member("revokeMember")).toMatchObject({ ok: true });
				expect(await member("revokeMember", bob)).toMatchObject({ ok: true });
				// (4) edit the role back; (5) re-activate; (6) grant again.
				await define("custom:reader", reaching);
				expect(await reactivate()).toBe("activated");
				expect(await member("grantRole")).toMatchObject({ ok: true });
				expect(await member("grantRole", bob)).toMatchObject({ ok: true });
				expect(await reads()).toBe(true);
			} finally {
				await fixture.close();
			}
		}, 60_000);
	},
);

/** The states of the flat-route table: how the opted-in definition and the evaluating policy meet. */
const FLAT_STATES = [
	"recursive at enable",
	"recursion published after enable",
	"recursion published off after enable",
	"opted in, never enabled",
	"plain createSharing",
] as const;
type FlatState = (typeof FLAT_STATES)[number];

/**
 * A never-enrolled storage with every public entry point wired: inspection, a governance
 * attachment on `folder`, a protected-write adapter and a named query on `document`. Tenant
 * `tenant_c` holds an initialized folder and document (`present`); `tenant_b` holds nothing.
 */
async function flatRouteFixture(
	state: FlatState,
	options: {
		readonly enrollPrimary?: boolean;
		readonly governedResources?: boolean;
		readonly mixed?: boolean;
		readonly legacyTransfers?: boolean;
		readonly safePolicy?: boolean;
		readonly defaultGuard?: boolean;
		readonly directFolderInvites?: boolean;
		readonly projectedGroup?: boolean;
	} = {},
) {
	const fixture = await createHierarchyFixture(2, { unqualifiedTables: true });
	const [sql] = fixture.connections;
	if (!sql) throw new Error("connection");
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${fixture.schema},pg_catalog`,
	});
	const executor = createPgExecutor(pool);
	await sql.unsafe(`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	for (const tenantId of TENANTS) {
		await fixture.seedBootstrap(tenantId);
		for (const subject of Object.values(sharingInheritanceContractSubjects)) {
			await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [
				tenantId,
				subject.id,
			]);
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $4::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[
					tenantId,
					subject.type,
					subject.id,
					JSON.stringify(sharingInheritanceContractIdentityAssignments(subject)),
				],
			);
		}
	}
	await withSerializableRetry(executor, (tx) =>
		applyPostgresGovernanceMigrations(tx, { schema: fixture.schema, tablePrefix: "gov" }),
	);
	await applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: "pw" }));
	const initial = options.defaultGuard
		? definePolicy(safeGovernedPolicy(options.mixed) as never)
		: options.safePolicy
			? definePolicy({
					...sharingInheritanceContractPolicy,
					roles: {
						...sharingInheritanceContractPolicy.roles,
						folder_owner: {
							scope: "folder",
							rules: [{ effect: "allow", permission: "folder:read" }],
						},
						structure_admin: {
							scope: "folder",
							rules: [{ effect: "allow", permission: "folder:read" }],
						},
					},
				} as never)
			: state === "recursion published after enable" || options.mixed
				? flatPolicy
				: options.governedResources
					? definePolicy({
							...sharingInheritanceContractPolicy,
							roles: {
								...sharingInheritanceContractPolicy.roles,
								folder_manage_blocked: {
									scope: "folder",
									rules: [
										{ effect: "deny", permission: "folder:manage" },
										{ effect: "deny", permission: "document:manage" },
									],
								},
							},
						} as never)
					: policy;
	const store = createPostgresPolicyStore({ executor, schema: fixture.schema });
	await publish(store, initial);
	const projection = createPostgresLocalIdentityProjection({
		...(options.projectedGroup && { groupSubjectTypes: ["team", "service"] }),
		table: [fixture.schema, "identity_projection"],
	});
	const policyFence = createPostgresPolicyFence({ schema: fixture.schema });
	const binding = {
		executor,
		policyFence,
		identity: flatIdentity,
		...(options.defaultGuard ? {} : { allowInheritedUngovernedInvitations: true }),
	};
	const documentConfig = options.defaultGuard
		? {
				...sharingInheritanceContractResources.document,
				memberRoles: {
					...sharingInheritanceContractResources.document.memberRoles,
					editor: "document_viewer",
				},
				management: {
					...sharingInheritanceContractResources.document.management,
					invitations: "document:delete",
				},
			}
		: sharingInheritanceContractResources.document;
	const folderConfig = {
		...sharingInheritanceContractResources.folder,
		...(options.mixed ? { inheritance: undefined } : {}),
		...(options.defaultGuard
			? {
					management: {
						...sharingInheritanceContractResources.folder.management,
						invitations: options.directFolderInvites ? "folder:manage" : "folder:edit",
					},
				}
			: {}),
		memberRoles: {
			...sharingInheritanceContractResources.folder.memberRoles,
			manager: "structure_admin",
		},
	};
	const govern = (type: "folder" | "document", bindingOptions = binding) => {
		const configuration = (type === "folder" ? folderConfig : documentConfig) as unknown as {
			readonly memberRoles: Record<string, string>;
			readonly ownershipRole: string;
			readonly management: { readonly members: string; readonly ownership: string };
		};
		return createPostgresGovernanceAttachment({
			evidenceSources: { identity: "none", groups: "none" },
			executor,
			schema: fixture.schema,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => ({
				policyRevision: "1",
				tenantRoleRevision: "0",
				governanceRuleId: "rule-1",
				governanceRuleRevision: "rev-1",
				threshold: 1,
			}),
			binding: bindingOptions,
			eligibility: projection.lockEligibleSubjects,
			policyFence,
			policyStore: store,
			policy: initial,
			sharing: {
				resourceType: type,
				memberRoles: configuration.memberRoles,
				ownershipRole: configuration.ownershipRole,
				management: {
					members: configuration.management.members,
					ownership: configuration.management.ownership,
				},
			},
		} as never);
	};
	const governed = govern("folder");
	const governedDocument = govern("document");
	const adapterFor = (
		resource: typeof fixture.resource | typeof fixture.folderResource,
		extra: object = {},
	) =>
		createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: policyFence,
			pageIdentity: { source: flatIdentity, resolver: projection.identity },
			...extra,
		} as never);
	const folderAdapter = adapterFor(fixture.folderResource, governed.adapterOptions);
	const documentAdapter = adapterFor(fixture.resource, governedDocument.adapterOptions);
	const { unenrolled: present, secondary: empty, primary } = sharingInheritanceContractTenants;
	const operator = sharingInheritanceContractSubjects.operator;

	const legacyIds = governanceRequestIds(primary, sharingInheritanceContractSubjects.bob);
	if (options.legacyTransfers) {
		for (const type of ["folder", "document"]) {
			for (const name of ["open", "committed", "expired"]) {
				const requestId = legacyIds(`${type}-${name}`);
				await withSerializableRetry(executor, async (tx) => {
					const session = await openPostgresGovernanceStoreSession(tx, {
						schema: fixture.schema,
						tablePrefix: "gov",
					});
					await session.insertRequest(legacyTransferRow(primary, type, requestId));
				});
				if (name === "expired")
					await executor.query(
						"UPDATE gov_governance_request SET created_at=1,updated_at=1,deadline=2 WHERE request_id=$1",
						[requestId],
					);
				if (name === "committed") {
					await executor.query(
						"UPDATE gov_governance_request SET status='sealed', cas_revision=1 WHERE request_id=$1",
						[requestId],
					);
					const attempt = type === "document" ? 1 : 0;
					if (attempt === 1) {
						await executor.query(
							"INSERT INTO gov_governance_outcome (tenant_id, execution_key, attempt, kind, request_id, payload_digest) SELECT tenant_id,execution_key,0,'void',request_id,payload_digest FROM gov_governance_request WHERE request_id=$1",
							[requestId],
						);
					}
					await executor.query(
						`INSERT INTO gov_governance_outcome (tenant_id, execution_key, attempt, kind, request_id, payload_digest) SELECT tenant_id,execution_key,${attempt},'receipt',request_id,payload_digest FROM gov_governance_request WHERE request_id=$1`,
						[requestId],
					);
				}
			}
		}
	}
	const definition = defineSharing({
		policy: initial,
		resources: {
			folder: { ...folderConfig, adapter: folderAdapter },
			document: { ...documentConfig, adapter: documentAdapter },
		} as never,
	});
	const commands = sharingInheritanceContractCommands as never;
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "flat-route",
		definition,
		commands,
	});
	if (state !== "opted in, never enabled")
		enablePostgresInheritedReads({
			definition,
			commands,
			configurationGeneration,
			authorityEpoch: "epoch-1",
			identity: projection,
			bootstrap: fixture.bootstrap,
		});
	const common = {
		definition,
		identity: flatIdentity,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		inspection: {
			audit: { append: async () => {} },
			limiter: { acquire: async () => ({ allowed: true, release: () => {} }) },
		},
		governance: governed.attachment,
	};
	const sharing =
		state === "plain createSharing"
			? createSharing(common as never)
			: await createVersionedSharing({ ...common, policyStore: store } as never);
	const refresh = async (next: ReturnType<typeof definePolicy>) => {
		await publish(store, next);
		await (sharing as unknown as { refresh(): Promise<unknown> }).refresh();
	};
	if (state === "recursion published after enable") await refresh(policy);
	if (state === "recursion published off after enable") await refresh(flatPolicy);
	if (options.enrollPrimary) {
		const facade = createPostgresHierarchyControl({
			sharing: sharing as never,
			policy: initial,
			commands,
			bootstrap: fixture.bootstrap,
			authorityEpoch: "epoch-1",
			configurationGeneration,
		});
		const control = facade.forTenant({ tenantId: primary, actor: operator });
		expect(await control.enroll({ idempotencyKey: "flat-enroll" })).toMatchObject({
			status: "enrolled",
		});
		let inventory: { readonly status: string } = { status: "progress" };
		for (let batch = 0; batch < 20 && inventory.status === "progress"; batch += 1)
			inventory = await runPostgresHierarchyInventory(facade, primary);
		expect(await control.activate({ idempotencyKey: "flat-activate" })).toMatchObject({
			status: "activated",
		});
		if (options.governedResources)
			for (const [id, parent] of [
				["r1", null],
				["child", "r1"],
			] as const) {
				if (options.directFolderInvites && parent) continue;
				const type = options.mixed && parent ? "document" : "folder";
				expect(
					await control.structure.create({
						resource: { type, id },
						parent: parent ? { type: "folder", id: parent } : null,
						occurredAt: new Date(),
						async createResource(tx) {
							await tx.query(
								`INSERT INTO ${type === "document" ? "project" : "folder"} (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
								[primary, id],
							);
							return "applied";
						},
					}),
				).toMatchObject({ status: "applied" });
			}
	}
	for (const [table, adapter] of [
		["folder", folderAdapter],
		["project", documentAdapter],
	] as const) {
		await pool.query(
			`INSERT INTO ${table} (workspace_id, id, version) VALUES ($1, 'present', 'v1')`,
			[present],
		);
		expect(
			await (
				adapter as unknown as { initializeResource(input: unknown): Promise<unknown> }
			).initializeResource({
				tenantId: present,
				resourceId: "present",
				owner: operator,
				actor: operator,
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	const incarnation = async (prefix: string, tenantId: string, id: string) =>
		String(
			(
				await pool.query(
					`SELECT incarnation_id FROM ${prefix}_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2`,
					[tenantId, id],
				)
			).rows[0]?.incarnation_id ?? "missing-incarnation",
		);
	const versioned = state !== "plain createSharing";
	/** A second instance over the same definition and store, with another identity adapter. */
	const mismatched = () =>
		createVersionedSharing({
			definition,
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore: store,
		} as never) as unknown as Promise<VersionedResourceSharing<SharingResourceConfigurations>>;
	const protectedWrites = versioned
		? createPostgresProtectedWriteAdapter({
				adapter: documentAdapter as never,
				sharing: sharing as never,
				identity: projection.identity as never,
				environmentId: "flat-route",
				authorityEpoch: "epoch-1",
				journalPrefix: "pw",
			})
		: undefined;
	const queries = versioned
		? createPostgresAuthorizedQueries({
				adapter: documentAdapter as never,
				sharing: sharing as never,
				identity: projection.identity as never,
				queries: [
					{
						name: "documents_by_version",
						version: "v1",
						resourceType: "document",
						action: "read",
						schemaVersion: "s1",
						table: "project",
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
				listingCursorKey: generateListingCursorKey(),
				environmentId: "flat-route",
			})
		: undefined;
	return {
		sharing: sharing as unknown as VersionedResourceSharing<SharingResourceConfigurations>,
		present,
		empty,
		mismatched,
		/**
		 * A governed adapter on the document attachment's binding whose descriptor spells the same
		 * physical table schema-qualified (the fixture's adapters use the unqualified spelling).
		 */
		governedQualifiedDocumentAdapter: () =>
			adapterFor(
				{ ...fixture.resource, table: [fixture.schema, "project"] } as never,
				governedDocument.adapterOptions,
			),
		/** The definition's document adapter, for its direct entry points. */
		documentAdapter: documentAdapter as unknown as {
			readMutationIdempotency(input: unknown): Promise<unknown>;
			applyMutation(input: unknown): Promise<unknown>;
		},
		/** A second adapter object over the document storage, outside every definition. */
		secondDocumentAdapter: () => adapterFor(fixture.resource, {}),
		/** Builds the protected writer for `adapter` against this fixture's Sharing instance. */
		protectedWriterFor: (adapter: unknown) =>
			createPostgresProtectedWriteAdapter({
				adapter: adapter as never,
				sharing: sharing as never,
				identity: projection.identity as never,
				environmentId: "flat-route-second",
				authorityEpoch: "epoch-1",
				journalPrefix: "pw",
			}),
		/** A flat Sharing instance (folder not recursive) over `adapter`'s storage. */
		flatSharingOver: (adapter: unknown) =>
			createSharing({
				definition: defineSharing({
					policy: flatPolicy,
					resources: {
						document: {
							...documentConfig,
							inheritance: undefined,
							adapter,
						},
					},
				} as never),
				identity: flatIdentity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
			} as never),
		versioned,
		protectedWrites,
		queries,
		incarnation: (type: string, tenantId: string, id: string) =>
			incarnation(
				type === "folder"
					? fixture.folderResource.sharingTablePrefix
					: fixture.resource.sharingTablePrefix,
				tenantId,
				id,
			),
		async receipts() {
			return (await pool.query("SELECT count(*)::int AS n FROM pw_receipt_v1")).rows[0]
				?.n as number;
		},
		async restricted(optIn = false) {
			const restrictedBinding = { ...binding, allowInheritedUngovernedInvitations: optIn };
			const folders = govern("folder", restrictedBinding);
			const documents = govern("document", restrictedBinding);
			const restrictedDefinition = defineSharing({
				policy: initial,
				resources: {
					folder: {
						...folderConfig,
						adapter: adapterFor(fixture.folderResource, folders.adapterOptions),
					},
					document: {
						...documentConfig,
						adapter: adapterFor(fixture.resource, documents.adapterOptions),
					},
				},
			} as never);
			enablePostgresInheritedReads({
				definition: restrictedDefinition,
				commands,
				configurationGeneration,
				authorityEpoch: "epoch-1",
				identity: projection,
				bootstrap: fixture.bootstrap,
			});
			const runtime = await createVersionedSharing({
				...common,
				definition: restrictedDefinition,
				governance: folders.attachment,
				policyStore: store,
			} as never);
			const control = createPostgresHierarchyControl({
				sharing: runtime,
				policy: initial,
				commands,
				bootstrap: fixture.bootstrap,
				configurationGeneration,
				authorityEpoch: "epoch-1",
			});
			restrictedBinding.allowInheritedUngovernedInvitations = !optIn;
			return {
				runtime,
				control,
				async readmit(tenantId: string) {
					const tenant = control.forTenant({ tenantId, actor: operator });
					expect(await tenant.activate({ idempotencyKey: crypto.randomUUID() })).toMatchObject({
						status: "inventory_incomplete",
					});
					let batch;
					do {
						batch = await runPostgresHierarchyInventory(control, tenantId);
					} while (batch.status === "progress");
					expect(batch).toMatchObject({ status: "complete" });
					expect(await tenant.activate({ idempotencyKey: crypto.randomUUID() })).toMatchObject({
						status: "activated",
					});
				},
			};
		},
		legacyIds,
		// Restore a legacy active pointer directly in the disposable fixture. Current publishers reject this topology.
		async restorePointer(digest: string) {
			await executor.query("UPDATE rolebook_policy_active SET digest=$1,generation=generation+1", [
				digest,
			]);
		},
		flatAncestor: () =>
			createSharing({
				...common,
				governance: undefined,
				definition: defineSharing({
					policy: initial,
					resources: {
						folder: { ...folderConfig, inheritance: undefined, adapter: folderAdapter },
					},
				} as never),
			} as never),
		async retireOwner() {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, eligible=false WHERE tenant_id=$1 AND id='operator'",
				[primary],
			);
		},
		async refusalCode(id: string) {
			return (
				await pool.query("SELECT refusal_code FROM gov_governance_request WHERE request_id=$1", [
					id,
				])
			).rows[0]?.refusal_code as string | null;
		},
		async setAssignments(assignments: unknown, subject = "carol") {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1, assignments=$1::text::jsonb WHERE tenant_id=$2 AND id=$3",
				[JSON.stringify(assignments), primary, subject],
			);
		},
		async seedProjectedGroup() {
			await executor.query(
				"INSERT INTO identity_projection (tenant_id,subject_type,id,eligible,revision,assignments,groups,attributes) VALUES ($1,'service','group',true,1,'[]','[]','{}')",
				[primary],
			);
		},
		async bindOwnerTeam() {
			await executor.query(
				`INSERT INTO identity_projection (tenant_id, subject_type,id,eligible,revision,assignments,groups,attributes) VALUES ($1,'team','staff',true,1,'[]','[]','{}')`,
				[primary],
			);
			await executor.query(
				`UPDATE identity_projection SET revision=revision+1,groups='[{"type":"team","id":"staff"}]' WHERE tenant_id=$1 AND id='operator'`,
				[primary],
			);
		},
		async seedMember(scope: string, subject: string, role: string) {
			await executor.query(
				`INSERT INTO ${fixture.folderResource.sharingTablePrefix}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id,expires_at) VALUES ($1,$2,$5,$3,$4,now(),'user','operator',NULL)`,
				[primary, scope, subject, role, subject === "staff" ? "team" : "user"],
			);
		},
		async lifecycle(state: "building" | "quarantined") {
			const fields =
				state === "building"
					? "state='building'"
					: "state='quarantined',resumes_state='active',quarantine_reason='corrupt'";
			await executor.query(`UPDATE ${fixture.tables.admission} SET ${fields} WHERE tenant_id=$1`, [
				primary,
			]);
		},
		async definitionMismatch() {
			const changed = defineSharing({
				policy: initial,
				resources: {
					document: { ...documentConfig, adapter: documentAdapter },
					folder: { ...folderConfig, actions: { read: "folder:edit" }, adapter: folderAdapter },
				},
			} as never);
			return await createVersionedSharing({
				...common,
				definition: changed,
				policyStore: store,
			} as never);
		},
		documentGovernance: async (
			actor: { type: string; id: string } = sharingInheritanceContractSubjects.bob,
		) =>
			(
				await createVersionedSharing({
					...common,
					governance: governedDocument.attachment,
					policyStore: store,
				} as never)
			).forTenant({ tenantId: primary, actor }).governance,
		async governancePartyRows() {
			return Number(
				(
					await pool.query(
						"SELECT (SELECT count(*) FROM gov_governance_approval) + (SELECT count(*) FROM gov_governance_owner_consent) AS n",
					)
				).rows[0]?.n,
			);
		},
		async governanceRows() {
			return (await pool.query("SELECT count(*)::int AS n FROM gov_governance_request")).rows[0]
				?.n as number;
		},
		async close() {
			await pool.end();
			await fixture.close();
		},
	};
}

/**
 * One refusal for every flat route: on a never-enrolled tenant an opted-in type answers the same
 * whether the resource exists or not, on every public entry point, in every state of the policy
 * relative to `enable…` (recursion at enable, published after it, published off after it, never
 * enabled, and plain `createSharing`).
 */
describe.skipIf(!postgresTestUrl)(
	"the flat route refuses opted-in types alike (PostgreSQL)",
	() => {
		for (const state of FLAT_STATES)
			test(
				state,
				async () => {
					const f = await flatRouteFixture(state);
					const { operator, alice } = sharingInheritanceContractSubjects;
					const outcome = async (run: () => Promise<unknown>) => {
						try {
							return { answered: await run() };
						} catch (error) {
							return {
								threw: (error as { readonly name?: unknown }).name,
								reason: (error as { readonly reason?: unknown }).reason,
							};
						}
					};
					// [entry, run for the "present" side, run for the "missing" side]
					const folderAt = (tenantId: string, id: string) => ({
						tenantId,
						ref: { type: "folder", id },
					});
					const single = (id: string) => folderAt(f.present, id);
					const sides = (
						fn: (side: { tenantId: string; ref: { type: string; id: string } }) => Promise<unknown>,
					) => [() => fn(single("present")), () => fn(single("absent"))] as const;
					const tenants = (fn: (tenantId: string) => Promise<unknown>) =>
						[() => fn(f.present), () => fn(f.empty)] as const;
					let keys = 0;
					const key = () => {
						keys += 1;
						return `flat-${keys}`;
					};
					const entries: [string, readonly [() => Promise<unknown>, () => Promise<unknown>]][] = [
						[
							"authorize",
							sides(({ tenantId, ref }) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.authorize({ resource: ref, action: "read" } as never),
							),
						],
						[
							"permissions",
							sides(({ tenantId, ref }) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.permissions({ resource: ref } as never),
							),
						],
						[
							"describeAccess",
							sides(({ tenantId, ref }) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.describeAccess({ resource: ref } as never),
							),
						],
						[
							"explain",
							sides(({ tenantId, ref }) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.explain({ resource: ref, action: "read" } as never),
							),
						],
						[
							"auditHistory",
							sides(({ tenantId, ref }) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.auditHistory({ resource: ref, limit: 10 } as never),
							),
						],
						[
							"execute",
							sides(({ tenantId, ref }) =>
								f.sharing.forTenant({ tenantId, actor: operator }).execute({
									kind: "grantRole",
									resource: ref,
									subject: alice,
									role: "viewer",
									idempotencyKey: key(),
								} as never),
							),
						],
						[
							"governance request",
							sides(async ({ tenantId, ref }) => {
								const governance = (
									f.sharing.forTenant({ tenantId, actor: operator }) as unknown as {
										governance?: { request(input: unknown): Promise<unknown> };
									}
								).governance;
								if (!governance) throw new Error("governance was not attached");
								return governance.request({
									requestId: governanceRequestIds(tenantId, operator)(key()),
									resource: {
										...ref,
										incarnation: await f.incarnation("folder", tenantId, ref.id),
									},
									target: alice,
									kind: "grantRole",
									role: "viewer",
									expiresAt: null,
									prior: { kind: "absent" },
								});
							}),
						],
						[
							"listAccessible",
							tenants((tenantId) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.listAccessible({ type: "folder", action: "read", limit: 10 } as never),
							),
						],
						[
							"listAccess",
							tenants((tenantId) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.listAccess({ type: "folder", limit: 10 } as never),
							),
						],
						[
							"listAccessible documents (all-tenant plan)",
							tenants((tenantId) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.listAccessible({ type: "document", action: "read", limit: 10 } as never),
							),
						],
						[
							"listAccess documents",
							tenants((tenantId) =>
								f.sharing
									.forTenant({ tenantId, actor: operator })
									.listAccess({ type: "document", limit: 10 } as never),
							),
						],
					];
					if (f.queries) {
						const policies = (
							f.sharing as unknown as {
								readonly policies: { previewImpact(input: unknown): Promise<unknown> };
							}
						).policies;
						entries.push([
							"previewImpact (sample)",
							tenants((tenantId) =>
								policies.previewImpact({
									candidate: policyDigest(policy),
									tenantId,
									sample: { subjects: [operator], resourceType: "folder", perSubjectLimit: 10 },
								}),
							),
						]);
					}
					if (f.queries) {
						const queries = f.queries;
						entries.push([
							"named query",
							tenants((tenantId) =>
								queries.forTenant({ tenantId, actor: operator, sessionBinding: "s" }).query({
									name: "documents_by_version",
									filters: [{ field: "version", op: "eq", value: "v1" }],
									limit: 10,
								}),
							),
						]);
					}
					if (f.protectedWrites) {
						const writes = f.protectedWrites;
						entries.push([
							"protected write",
							[
								async () =>
									writes
										.forScope({ tenantId: f.present, actor: operator })
										.withAuthorizedTransaction(
											{
												resource: { type: "document", id: "present" },
												action: "edit",
												incarnationId: await f.incarnation("document", f.present, "present"),
												idempotencyKey: key(),
												payload: {},
												postVersion: "v2",
											} as never,
											async () => "applied" as never,
										),
								async () =>
									writes
										.forScope({ tenantId: f.present, actor: operator })
										.withAuthorizedTransaction(
											{
												resource: { type: "document", id: "absent" },
												action: "edit",
												incarnationId: "missing-incarnation",
												idempotencyKey: key(),
												payload: {},
												postVersion: "v2",
											} as never,
											async () => "applied" as never,
										),
							],
						]);
					}
					const expected = (_state: FlatState, entry: string) => {
						if (entry === "explain")
							return { answered: { ok: false, code: "INSPECTION_UNAVAILABLE" } };
						if (entry === "governance request") return { answered: { status: "UNAVAILABLE" } };
						if (entry === "named query")
							return { answered: { ok: false, code: "QUERY_UNAVAILABLE" } };
						return { threw: "HierarchyUnavailableError", reason: "not_enrolled" };
					};
					try {
						for (const [entry, [present, missing]] of entries) {
							const a = await outcome(present);
							const b = await outcome(missing);
							expect({ state, entry, outcome: a }).toEqual({ state, entry, outcome: b });
							// Refused, with the row's expected outcome (the owner acts, so a served answer would differ).
							expect({ state, entry, outcome: a }).toEqual({
								state,
								entry,
								outcome: expected(state, entry),
							});
						}
						// Nothing was written: no governance request and no protected-write receipt.
						expect({
							state,
							governance: await f.governanceRows(),
							receipts: await f.receipts(),
						}).toEqual({
							state,
							governance: 0,
							receipts: 0,
						});
					} finally {
						await f.close();
					}
				},
				120_000,
			);
	},
);

describe.skipIf(!postgresTestUrl)("governance on an active inherited hierarchy (postgres)", () =>
	governedInheritanceContract(
		(options) => flatRouteFixture("recursive at enable", options),
		policy,
		governanceRequestIds,
	),
);

/**
 * An enrolled page is served only to the instance whose identity adapter is the adapters'
 * `pageIdentity.source`: a second instance over the same definition and store, with another
 * identity adapter, is refused `identity_evidence_missing` (the local projection alone would serve
 * it).
 */
describe.skipIf(!postgresTestUrl)(
	"an enrolled strict page needs the matching identity adapter (PostgreSQL)",
	() => {
		test("the matching instance pages; another identity adapter is refused", async () => {
			const f = await flatRouteFixture("recursive at enable", { enrollPrimary: true });
			const { primary } = sharingInheritanceContractTenants;
			const { operator } = sharingInheritanceContractSubjects;
			try {
				expect(
					await f.sharing
						.forTenant({ tenantId: primary, actor: operator })
						.listAccessible({ type: "folder", action: "read", limit: 10 } as never),
				).toMatchObject({ resources: [] });
				const other = await f.mismatched();
				let refused: unknown;
				try {
					await other
						.forTenant({ tenantId: primary, actor: operator })
						.listAccessible({ type: "folder", action: "read", limit: 10 } as never);
				} catch (error) {
					refused = error;
				}
				expect(refused).toMatchObject({ reason: "identity_evidence_missing" });
			} finally {
				await f.close();
			}
		}, 120_000);
	},
);

/**
 * The storage claim belongs to the tables, not the adapter object: a second adapter object over an
 * inheriting type's storage cannot serve its flat route, cannot back a protected writer (it is not
 * the evaluating definition's adapter), and cannot be claimed by a flat Sharing instance.
 */
describe.skipIf(!postgresTestUrl)(
	"a second adapter object over inheriting storage (PostgreSQL)",
	() => {
		test("refused on the flat route, by the protected writer, and by a flat instance", async () => {
			const f = await flatRouteFixture("recursive at enable");
			const { operator } = sharingInheritanceContractSubjects;
			try {
				const second = f.secondDocumentAdapter();
				const inventory = createOwnerInventory({ resources: { document: { adapter: second } } });
				await expect(
					inventory.list({ tenantId: f.present, type: "document", owner: operator, limit: 1 }),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "not_enrolled" });
				const entry = hierarchyReadEntry(second);
				if (!entry) throw new Error("no read entry");
				let routed: unknown;
				try {
					await entry.read({
						tenantId: f.present,
						actor: operator,
						resourceId: "present",
						hierarchy: undefined,
					});
				} catch (error) {
					routed = error;
				}
				expect(routed).toMatchObject({ reason: "not_enrolled" });
				expect(() => f.protectedWriterFor(second)).toThrow();
				expect(() => f.flatSharingOver(second)).toThrow("not both");
				// The adapter-level claim refuses the conflicting kind directly too.
				expect(() => entry.claimStorage("flat")).toThrow("not both");
				expect(entry.storageClaimable("inheriting")).toBe(true);
			} finally {
				await f.close();
			}
		}, 120_000);
	},
);

/**
 * Quarantine recovery after a generation change: the corruption is repaired, the tenant's roles
 * change meanwhile, and `releaseQuarantine` answers `released` with state `building`. Inventory
 * alone does not advance under the stale tuple; `activate` (binding the current tuple), inventory
 * to completion, then `activate` again restores the tenant.
 */
describe.skipIf(!postgresTestUrl)(
	"quarantine release after a generation change (PostgreSQL)",
	() => {
		test("released/building: activate, inventory, activate", async () => {
			const fixture = await createFixture();
			const { primary: A } = sharingInheritanceContractTenants;
			const { operator } = sharingInheritanceContractSubjects;
			const folder = (id: string) => ({ type: "folder", id });
			let keys = 0;
			const key = (label: string) => {
				keys += 1;
				return `qrel-${label}-${keys}`;
			};
			const control = () => fixture.control(A, operator);
			try {
				await fixture.create(A, folder("r1"), null);
				await fixture.create(A, folder("f1"), folder("r1"));
				await fixture.create(A, folder("f2"), folder("f1"));
				// A cycle, confirmed by reads: the tenant is quarantined.
				await fixture.corruptParent(A, folder("f1"), folder("f2"));
				let reason: unknown;
				for (let read = 0; read < 3 && reason !== "quarantined"; read += 1)
					await fixture.sharing
						.forTenant({ tenantId: A, actor: operator })
						.authorize({ resource: folder("f2"), action: "read" } as never)
						.catch((error: { reason?: unknown }) => {
							reason = error.reason;
						});
				expect(reason).toBe("quarantined");
				// Repair the stored parent, and change the tenant's roles meanwhile (a new generation).
				await fixture.corruptParent(A, folder("f1"), folder("r1"));
				const roles = (
					fixture.sharing as unknown as {
						readonly customRoles: {
							list(input: unknown): Promise<{ readonly revision: string }>;
							define(input: unknown): Promise<{ readonly code: string }>;
						};
					}
				).customRoles;
				expect(
					(
						await roles.define({
							tenantId: A,
							resourceType: "folder",
							name: "custom:other",
							template: "viewer",
							rules: [{ effect: "deny", permission: "folder:read" }],
							expectedRevision: (await roles.list({ tenantId: A })).revision,
							actor: operator,
						})
					).code,
				).toBe("DEFINED");
				const raw = rawAccess.get(fixture);
				if (!raw) throw new Error("Missing raw fixture");
				const { pool, schema } = raw;
				await pool.query(
					`INSERT INTO ${schema}.folder (workspace_id, id, version) VALUES ($1, 'orphan', 'v1')`,
					[A],
				);
				expect(await control().releaseQuarantine({ idempotencyKey: key("blocked") })).toMatchObject(
					{
						status: "unlinked_resources",
						type: "folder",
					},
				);
				await pool.query(`DELETE FROM ${schema}.folder WHERE workspace_id = $1 AND id = 'orphan'`, [
					A,
				]);
				// Converse: a hierarchy link whose physical resource row is missing also blocks release.
				const savedLeaf = (
					await pool.query<{ version: string }>(
						`SELECT version FROM ${schema}.folder WHERE workspace_id = $1 AND id = 'f2'`,
						[A],
					)
				).rows[0];
				if (!savedLeaf) throw new Error("expected f2 row");
				await pool.query(`DELETE FROM ${schema}.folder WHERE workspace_id = $1 AND id = 'f2'`, [A]);
				expect(
					await control().releaseQuarantine({ idempotencyKey: key("blocked-dangling-link") }),
				).toMatchObject({
					status: "unlinked_resources",
					type: "folder",
				});
				await pool.query(
					`INSERT INTO ${schema}.folder (workspace_id, id, version) VALUES ($1, 'f2', $2)`,
					[A, savedLeaf.version],
				);
				let released: { readonly status: string; readonly state?: string } = {
					status: "verifying",
				};
				for (let round = 0; released.status === "verifying" && round < 20; round += 1)
					released = (await control().releaseQuarantine({
						idempotencyKey: key("release"),
					})) as never;
				expect(released).toMatchObject({ status: "released", state: "building" });
				// Inventory alone does not advance under the stale tuple.
				expect(await fixture.inventory(A)).toMatchObject({ status: "inventory_incomplete" });
				// The documented sequence: activate (binds the current tuple), inventory, activate.
				expect(await control().activate({ idempotencyKey: key("activate") })).toMatchObject({
					status: "inventory_incomplete",
				});
				expect(await fixture.inventory(A)).toMatchObject({ status: "complete" });
				expect(await control().activate({ idempotencyKey: key("activate") })).toMatchObject({
					status: "activated",
				});
			} finally {
				await fixture.close();
			}
		}, 120_000);
	},
);

/**
 * A governance attachment classifies on the adapter it was bound to: another governed adapter over
 * the same physical table under a different spelling cannot take its place (it is refused at
 * construction instead of being treated as the same storage).
 */
describe.skipIf(!postgresTestUrl)("governance binds the evaluating adapter (PostgreSQL)", () => {
	test("a differently spelled governed adapter over the same table is refused", async () => {
		const f = await flatRouteFixture("recursive at enable");
		try {
			expect(() => f.governedQualifiedDocumentAdapter()).toThrow(
				"already bound to a different adapter",
			);
		} finally {
			await f.close();
		}
	}, 120_000);
});

describe.skipIf(!postgresTestUrl)("previewImpact on an enrolled tenant (PostgreSQL)", () => {
	test("sampled and explicit previews evaluate enrolled resources; scan cursors bind the tenant", async () => {
		let failAudit = false;
		let clockOffset = 0;
		const expiresAt = new Date(Date.now() + 60_000);
		let auditCount = 0;
		const fixture = await createFixture({
			flatServing: true,
			clock: { now: () => new Date(Date.now() + clockOffset) },
			appendInspection: async () => {
				auditCount++;
				if (failAudit) throw new Error("audit unavailable");
			},
		});
		const { primary: A, secondary: B } = sharingInheritanceContractTenants;
		const { operator, alice } = sharingInheritanceContractSubjects;
		const root = { type: "folder", id: "r1" };
		const child = { type: "document", id: "d1" };
		try {
			await fixture.create(A, root, null);
			await fixture.create(A, child, root);
			const handle = fixture.sharing.forTenant({ tenantId: A, actor: operator });
			expect(
				await handle.execute({
					kind: "grantRole",
					resource: root,
					role: "viewer",
					subject: alice,
					idempotencyKey: "preview-grant",
					expiresAt,
				} as never),
			).toMatchObject({ ok: true });
			const options = { candidatePolicy: policy, limit: 1 };
			const page = await fixture.control(A, operator).previewPublishReadmission(options);
			expect(page.status).toBe("progress");
			if (!("nextCursor" in page) || !page.nextCursor) throw new Error("Missing continuation");
			const foreign = await fixture
				.control(B, operator)
				.previewPublishReadmission({ ...options, cursor: page.nextCursor })
				.catch((error: unknown) => error);
			expect(foreign).toMatchObject({ code: "INVALID_CURSOR" });
			expect(
				await fixture
					.control(A, operator)
					.previewPublishReadmission({ ...options, cursor: page.nextCursor }),
			).toMatchObject({ status: "readmit_eligible" });
			expect(await fixture.control(A, alice).previewPublishReadmission(options)).toMatchObject({
				status: "denied",
			});
			clockOffset = 120_000;
			expect(
				await handle.explain({ subject: alice, resource: child, action: "read" } as never),
			).toMatchObject({ ok: true, explanation: { decision: { allowed: true } } });
			clockOffset = 0;
			expect(await handle.auditHistory({ resource: root, limit: 10 })).toMatchObject({
				ok: true,
				page: {
					events: expect.arrayContaining([expect.objectContaining({ action: "member.granted" })]),
				},
			});
			const explain = (
				actor: { type: string; id: string },
				subject: { type: string; id: string } = alice,
			) =>
				fixture.sharing
					.forTenant({ tenantId: A, actor })
					.explain({ subject, resource: child, action: "read" } as never);
			const count = auditCount;
			expect(await explain(alice)).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			expect(auditCount).toBe(count);
			const raw = rawAccess.get(fixture);
			if (!raw) throw new Error("Missing database fixture");
			await raw.pool.query(
				"UPDATE identity_projection SET eligible=false WHERE tenant_id=$1 AND id='bob'",
				[A],
			);
			expect(await explain(operator, { ...alice, id: "bob" })).toMatchObject({
				ok: false,
				code: "TARGET_UNAVAILABLE",
			});
			expect(auditCount).toBe(count + 1);
			failAudit = true;
			expect(await explain(operator)).toMatchObject({ ok: false, code: "INSPECTION_UNAVAILABLE" });
			failAudit = false;
			const history = (tenantId: string, actor: { type: string; id: string }) =>
				fixture.sharing.forTenant({ tenantId, actor }).auditHistory({ resource: root, limit: 1 });
			expect(await history("", operator)).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			expect(await history(A, { ...alice, id: "" })).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			const firstAuditPage = await history(A, operator);
			if (!firstAuditPage.ok || !firstAuditPage.page.nextCursor)
				throw new Error("Missing audit continuation");
			const secondAuditPage = await handle.auditHistory({
				resource: root,
				limit: 1,
				cursor: firstAuditPage.page.nextCursor,
			});
			expect(secondAuditPage).toMatchObject({
				ok: true,
				page: { events: [{ resourceId: root.id }] },
			});
			if (secondAuditPage.ok)
				expect(secondAuditPage.page.events[0]?.id).not.toBe(firstAuditPage.page.events[0]?.id);
			const policies = fixture.sharing.policies;
			for (const tenantId of [A, B]) {
				expect(
					await policies.previewImpact({
						candidate: policyDigest(policy),
						tenantId,
						sample: { subjects: [alice], resourceType: "folder", perSubjectLimit: 10 },
					}),
				).toMatchObject({
					ok: true,
					changes: [],
					summary: { pairsEvaluated: tenantId === A ? 1 : 0 },
				});
			}
			expect(
				await policies.previewImpact({
					candidate: policyDigest(policy),
					tenantId: A,
					pairs: [{ subject: alice, resource: child }],
				}),
			).toMatchObject({ ok: true, changes: [], summary: { pairsEvaluated: 1 } });
			const sample = (tenantId: string) =>
				policies.previewImpact({
					candidate: policyDigest(policy),
					tenantId,
					sample: { subjects: [alice], resourceType: "folder", perSubjectLimit: 1 },
				});
			const reused = { type: "folder", id: "r2" };
			await fixture.create(B, reused, null);
			const other = fixture.sharing.forTenant({ tenantId: B, actor: operator });
			expect(
				await other.execute({
					kind: "grantRole",
					resource: reused,
					subject: alice,
					role: "viewer",
					idempotencyKey: "previous-incarnation",
				} as never),
			).toMatchObject({ ok: true });
			const previous = await other.auditHistory({ resource: reused, limit: 1 });
			if (!previous.ok || !previous.page.nextCursor)
				throw new Error("Missing prior-incarnation cursor");
			await fixture.delete(B, reused);
			await fixture.create(B, reused, null);
			expect(
				await other
					.auditHistory({ resource: reused, limit: 1, cursor: previous.page.nextCursor })
					.catch((e: unknown) => e),
			).toMatchObject({ code: "INVALID_CURSOR" });
			expect(await other.auditHistory({ resource: reused, limit: 10 })).toMatchObject({
				ok: true,
				page: { exhausted: true, events: [{ action: "resource.initialized" }] },
			});
			const flat = sharingInheritanceContractTenants.unenrolled;
			expect(await sample(flat).catch((error: unknown) => error)).toMatchObject({
				reason: "not_enrolled",
			});
			await fixture.insertUnplacedResource(flat, root);
			expect(await sample(flat).catch((error: unknown) => error)).toMatchObject({
				reason: "not_enrolled",
			});
			const nested = { type: "folder", id: "nested" };
			await fixture.create(A, nested, root);
			await fixture.corruptParent(A, root, nested);
			for (let i = 0; i < 2; i++)
				await handle.authorize({ resource: child, action: "read" } as never).catch(() => undefined);
			expect(await history(A, operator).catch((error: unknown) => error)).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "quarantined",
			});
			expect(await sample(A).catch((error: unknown) => error)).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "quarantined",
			});
			expect(await explain(operator)).toMatchObject({ code: "INSPECTION_UNAVAILABLE" });
			await raw.publish(
				definePolicy({
					...policy,
					roles: { ...policy.roles, new_observer: { scope: "folder", rules: [] } },
				} as never),
			);
			expect(await history(B, operator).catch((error: unknown) => error)).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
			});
			expect(await sample(B).catch((error: unknown) => error)).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
			});
			expect(
				await fixture.sharing
					.forTenant({ tenantId: B, actor: operator })
					.explain({ subject: alice, resource: child, action: "read" } as never),
			).toMatchObject({ code: "INSPECTION_UNAVAILABLE" });
		} finally {
			await fixture.close();
		}
	}, 120_000);
});

/**
 * The writer barrier refuses a flat tenant of storage claimed as inheriting, so the adapter's
 * direct entry points (here `readMutationIdempotency`) answer by type, before the idempotency row.
 */
describe.skipIf(!postgresTestUrl)(
	"direct adapter entry points on inheriting storage (PostgreSQL)",
	() => {
		test("readMutationIdempotency refuses not_enrolled for a present and an absent resource", async () => {
			const f = await flatRouteFixture("recursive at enable");
			const { operator } = sharingInheritanceContractSubjects;
			try {
				for (const resourceId of ["present", "absent"]) {
					let refused: unknown;
					try {
						await f.documentAdapter.readMutationIdempotency({
							tenantId: f.present,
							resourceId,
							actor: operator,
							idempotencyKey: "direct-key",
						});
					} catch (error) {
						refused = error;
					}
					expect({ resourceId, reason: (refused as { reason?: unknown })?.reason }).toEqual({
						resourceId,
						reason: "not_enrolled",
					});
				}
				// A key the text column cannot hold (NUL) is classified first too, on every direct entry.
				const impossible = "bad\u0000id";
				const entry = hierarchyReadEntry(f.documentAdapter);
				if (!entry) throw new Error("no read entry");
				for (const [label, run] of [
					[
						"readMutationIdempotency",
						() =>
							f.documentAdapter.readMutationIdempotency({
								tenantId: f.present,
								resourceId: impossible,
								actor: operator,
								idempotencyKey: "direct-key",
							}),
					],
					[
						"applyMutation",
						() =>
							f.documentAdapter.applyMutation({
								tenantId: f.present,
								resourceId: impossible,
								idempotencyKey: "direct-key",
								mutation: {
									kind: "grantRole",
									subject: { type: "user", id: "member" },
									role: "viewer",
								},
								audit: { id: "audit-direct", occurredAt: new Date(0) },
							}),
					],
					[
						"decision read",
						() =>
							entry.read({
								tenantId: f.present,
								actor: operator,
								resourceId: impossible,
								hierarchy: undefined,
							}),
					],
				] as const) {
					let refused: unknown;
					try {
						await run();
					} catch (error) {
						refused = error;
					}
					expect({ label, reason: (refused as { reason?: unknown })?.reason }).toEqual({
						label,
						reason: "not_enrolled",
					});
				}
			} finally {
				await f.close();
			}
		}, 120_000);
	},
);

test.skipIf(!postgresTestUrl)(
	"a matching bridge permits preventive revocation, target activation and re-grant",
	async () => {
		const fixture = await createFixture();
		try {
			const publishCandidate = rawAccess.get(fixture)?.publish;
			if (!publishCandidate) throw new Error("Missing fixture publisher");
			await exerciseReadmissionRecovery(fixture, policy, publishCandidate);
		} finally {
			await fixture.close();
		}
	},
	120_000,
);
