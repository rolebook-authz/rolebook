import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { compareBatchResource } from "@rolebook/sharing";
import { managedWritePolicy } from "@rolebook/sharing-testkit";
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
	createPostgresGroupGraphControl,
	createPostgresLocalIdentityProjection,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	type TransactionalTenantIdentityResolver,
} from "../src/index.js";
import { applyPostgresMigrations } from "../src/migrate.js";
import { protectedIntentDigest } from "../src/mutation-journal.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
} from "../src/policy-store.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { quoteIdentifier, sharingTables } from "../src/schema.js";
import { createResourceSharingMigrations } from "../src/schema.js";
import type { SqlValue } from "../src/sql.js";
import { canonicalPostgresId } from "../src/statements.js";
import {
	commandMap,
	EPOCH,
	invitationKey,
	policy,
	publish,
	remote,
	sharingConfig,
	user,
} from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

/** Caller spellings whose UTF-16 order is the reverse of their canonical uuid order. */
const ALIAS_B = "B0000000-0000-4000-8000-000000000001";
const ALIAS_A = "{a0000000-0000-4000-8000-000000000002}";
const CANON_B = "b0000000-0000-4000-8000-000000000001";
const CANON_A = "a0000000-0000-4000-8000-000000000002";
const DUP = "c0000000-0000-4000-8000-000000000003";
const PRELOCK_HIGH = "F0000000-0000-4000-8000-00000000000a";
const PRELOCK_LOW = "{e0000000-0000-4000-8000-00000000000b}";

type LoggedStatement = {
	readonly connection: number;
	readonly sql: string;
	readonly values: readonly unknown[] | undefined;
};

/** First uninterrupted resource-row `SELECT … FOR UPDATE` series, then the effect and journal after it. */
function expectPhysicalPrelock(
	statements: readonly LoggedStatement[],
	tableSql: string,
	canonicalIds: readonly string[],
) {
	const locks: LoggedStatement[] = [];
	for (const statement of statements) {
		const { sql } = statement;
		const lock = sql.includes("SELECT") && sql.includes(tableSql) && sql.includes("FOR UPDATE");
		if (lock) locks.push(statement);
		else if (locks.length > 0) break;
	}
	expect(
		locks.map((statement) => canonicalPostgresId(String(statement.values?.[1]), "uuid")),
	).toEqual([...canonicalIds]);
	expect(new Set(locks.map((statement) => statement.connection)).size).toBe(1);
	const head = locks[0];
	if (head === undefined) throw new Error("missing resource prelock");
	const same = statements.filter((statement) => statement.connection === head.connection);
	const firstLock = same.indexOf(head);
	const effect = same.findIndex(
		(statement) => statement.sql.includes("UPDATE ONLY") && statement.sql.includes(tableSql),
	);
	const journal = same.findIndex(
		(statement) => statement.sql.includes("INSERT INTO") && statement.sql.includes("_receipt_v1"),
	);
	expect(firstLock).toBeGreaterThanOrEqual(0);
	expect(effect).toBeGreaterThan(firstLock);
	expect(journal).toBeGreaterThan(effect);
}

function mappingDigest(input: {
	readonly schema: string;
	readonly table: string;
	readonly userColumns: readonly string[];
	readonly identity: readonly string[];
	readonly ownerTable: string;
	readonly memberTable: string;
}) {
	return protectedIntentDigest({
		mode: "managed.update.v1",
		target: { table: [input.schema, input.table], userColumns: [...input.userColumns] },
		identity: [...input.identity],
		sharingAuthority: {
			ownerTable: input.ownerTable,
			memberTable: input.memberTable,
			incarnationColumn: "incarnation_id",
		},
		fields: [{ field: "title", column: "title", codec: "text", nullable: false }],
	});
}

function historicalIntent(input: {
	readonly id: string;
	readonly incarnationId: string;
	readonly idempotencyKey: string;
	readonly expectedVersion: string;
	readonly postVersion: string;
	readonly title: string;
	readonly mapping: string;
}) {
	return {
		resource: { type: "document", id: input.id },
		action: "update",
		incarnationId: input.incarnationId,
		idempotencyKey: input.idempotencyKey,
		postVersion: input.postVersion,
		payload: {
			mode: "managed.update.v1",
			mappingDigest: input.mapping,
			expectedVersion: input.expectedVersion,
			entries: [["title", "text", input.title]],
		},
	};
}

function historicalDigest(
	authorityEpoch: string,
	intents: readonly ReturnType<typeof historicalIntent>[],
) {
	return protectedIntentDigest({
		authorityEpoch,
		updates: [...intents].sort((left, right) =>
			compareBatchResource(left.resource, right.resource),
		),
	});
}

const suite = postgresTestUrl ? describe : describe.skip;

suite("flat uuid alias batch keeps the historical caller digest and result", () => {
	const schema = `aliasflat${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	let observed = 0;
	let observe = false;
	let record = false;
	let connectionSerial = 0;
	const logged: LoggedStatement[] = [];
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog -c statement_timeout=5000`,
	});
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			const connection = ++connectionSerial;
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql: string, values?: readonly unknown[]) {
					if (observe) observed += 1;
					if (record)
						logged.push({
							connection,
							sql,
							values: values === undefined ? undefined : [...values],
						});
					return client.query(sql, values ? [...values] : undefined);
				},
				release(error?: Error | boolean) {
					client.release(error);
				},
			};
		},
	});
	const actor = { type: "user", id: "actor" } as const;
	const owner = { type: "user", id: "owner" } as const;
	const scope = { tenantId: "tenant", actor } as const;
	const userColumns = ["tenant_id", "id", "version", "title", "rolebook_sharing_revision"] as const;
	const descriptor = {
		resourceType: "document",
		table: [schema, "document"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		resourceSqlType: "uuid" as const,
		sharingTablePrefix: "aliasdoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], { title: row.title }),
	};
	const tables = sharingTables(descriptor);
	const managed = {
		target: { schema, table: "document", userColumns: [...userColumns] },
		fields: [{ field: "title", column: "title", codec: "text" as const }],
	};
	const store = createPostgresPolicyStore({ executor, schema });
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createPostgresPolicyFence({ schema }),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	const digest = mappingDigest({
		schema,
		table: "document",
		userColumns,
		identity: ["tenant_id", "id", "version", "rolebook_sharing_revision"],
		ownerTable: quoteIdentifier(tables.owner),
		memberTable: quoteIdentifier(tables.member),
	});
	let authority: ReturnType<typeof createPostgresProtectedWriteAdapter>;

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(`CREATE TABLE ${schema}.document (
tenant_id text NOT NULL, id uuid NOT NULL, version text NOT NULL, title text NOT NULL,
PRIMARY KEY (tenant_id, id))`);
		await executor.query(`CREATE TABLE ${schema}.identity_projection (
tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL,
assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user',
groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, id))`);
		await executor.query(
			"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ('tenant', 'owner', true, 1, '[]'), ('tenant', 'actor', true, 1, '[]')",
		);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "aliasflat" }),
		);
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					...managedWritePolicy,
					roles: {
						...managedWritePolicy.roles,
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor" },
						actions: { update: "document:update" },
						management: {
							members: "document:update",
							invitations: "document:update",
							ownership: "document:update",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("external identity must not run");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
		authority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "alias-flat",
			authorityEpoch: "alias-epoch",
			journalPrefix: "aliasflat",
			managed,
		});
	}, 60_000);
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	async function own(id: string) {
		await executor.query(
			`INSERT INTO ${schema}.document (tenant_id, id, version, title) VALUES ('tenant', $1, '1', 'before')`,
			[id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		return String(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id = 'tenant' AND resource_id = $1`,
					[id],
				)
			).rows[0]?.incarnation_id,
		);
	}

	test("historical flat alias digest and result, and duplicate aliases of one row", async () => {
		const incarnationB = await own(CANON_B);
		const incarnationA = await own(CANON_A);
		await own(DUP);
		await executor.query(
			"UPDATE identity_projection SET revision = revision + 1, assignments = $1::jsonb WHERE tenant_id = 'tenant' AND id = 'actor'",
			[
				JSON.stringify(
					[CANON_B, CANON_A, DUP].map((id) => ({
						subject: actor,
						role: "editor",
						scope: { resource: { type: "document", id }, appliesTo: "self" },
					})),
				),
			],
		);
		const scoped = authority.forScope(scope);
		observe = true;
		observed = 0;
		expect(() =>
			scoped.withManagedUpdates({
				idempotencyKey: crypto.randomUUID(),
				updates: [
					{
						resource: { type: "document", id: DUP },
						action: "update",
						incarnationId: "1",
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "one" },
					},
					{
						resource: { type: "document", id: DUP.toUpperCase() },
						action: "update",
						incarnationId: "1",
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "two" },
					},
				],
			}),
		).toThrow("Duplicate batch resource");
		expect(observed).toBe(0);
		observe = false;
		expect(
			(await executor.query(`SELECT version FROM ${schema}.document WHERE id = $1`, [DUP])).rows,
		).toEqual([{ version: "1" }]);
		expect((await executor.query("SELECT idempotency_key FROM aliasflat_receipt_v1")).rows).toEqual(
			[],
		);
		const idempotencyKey = crypto.randomUUID();
		const committed = await scoped.withManagedUpdates({
			idempotencyKey,
			updates: [
				{
					resource: { type: "document", id: ALIAS_A },
					action: "update",
					incarnationId: incarnationA,
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: "alpha" },
				},
				{
					resource: { type: "document", id: ALIAS_B },
					action: "update",
					incarnationId: incarnationB,
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: "beta" },
				},
			],
		});
		const expectedDigest = historicalDigest("alias-epoch", [
			historicalIntent({
				id: ALIAS_B,
				incarnationId: incarnationB,
				idempotencyKey,
				expectedVersion: "1",
				postVersion: "2",
				title: "beta",
				mapping: digest,
			}),
			historicalIntent({
				id: ALIAS_A,
				incarnationId: incarnationA,
				idempotencyKey,
				expectedVersion: "1",
				postVersion: "2",
				title: "alpha",
				mapping: digest,
			}),
		]);
		expect(committed.status).toBe("committed");
		expect(committed.receipt.result).toEqual({
			updates: [
				{ resource: { type: "document", id: ALIAS_B }, version: "2" },
				{ resource: { type: "document", id: ALIAS_A }, version: "2" },
			],
		});
		expect(
			(
				await executor.query(
					"SELECT payload_digest, result FROM aliasflat_receipt_v1 WHERE idempotency_key = $1",
					[idempotencyKey],
				)
			).rows,
		).toEqual([
			{
				payload_digest: expectedDigest,
				result: {
					updates: [
						{ resource: { type: "document", id: ALIAS_B }, version: "2" },
						{ resource: { type: "document", id: ALIAS_A }, version: "2" },
					],
				},
			},
		]);
		expect(
			(
				await executor.query(
					`SELECT id::text AS id, version, title FROM ${schema}.document WHERE id = ANY($1::uuid[]) ORDER BY id`,
					[[CANON_A, CANON_B]],
				)
			).rows,
		).toEqual([
			{ id: CANON_A, version: "2", title: "alpha" },
			{ id: CANON_B, version: "2", title: "beta" },
		]);
		expect(
			await scoped.withManagedUpdates({
				idempotencyKey,
				updates: [
					{
						resource: { type: "document", id: ALIAS_B },
						action: "update",
						incarnationId: incarnationB,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "beta" },
					},
					{
						resource: { type: "document", id: ALIAS_A },
						action: "update",
						incarnationId: incarnationA,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "alpha" },
					},
				],
			}),
		).toEqual({ status: "replayed", receipt: committed.receipt });
	}, 60_000);

	test("flat managed batch prelocks alternate uuid spellings in canonical physical order", async () => {
		const canonLow = canonicalPostgresId(PRELOCK_LOW, "uuid");
		const canonHigh = canonicalPostgresId(PRELOCK_HIGH, "uuid");
		const canonical = [canonLow, canonHigh].sort((left, right) =>
			compareBatchResource({ id: left }, { id: right }),
		);
		const caller = [PRELOCK_HIGH, PRELOCK_LOW].sort((left, right) =>
			compareBatchResource({ id: left }, { id: right }),
		);
		expect(canonical).toEqual([canonLow, canonHigh]);
		expect(caller).toEqual([PRELOCK_HIGH, PRELOCK_LOW]);
		const incarnationLow = await own(canonLow);
		const incarnationHigh = await own(canonHigh);
		await executor.query(
			"UPDATE identity_projection SET revision = revision + 1, assignments = $1::jsonb WHERE tenant_id = 'tenant' AND id = 'actor'",
			[
				JSON.stringify(
					canonical.map((id) => ({
						subject: actor,
						role: "editor",
						scope: { resource: { type: "document", id }, appliesTo: "self" },
					})),
				),
			],
		);
		const tableSql = quoteIdentifier([schema, "document"]);
		logged.length = 0;
		record = true;
		try {
			const committed = await authority.forScope(scope).withManagedUpdates({
				idempotencyKey: crypto.randomUUID(),
				updates: [
					{
						resource: { type: "document", id: PRELOCK_LOW },
						action: "update",
						incarnationId: incarnationLow,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "low" },
					},
					{
						resource: { type: "document", id: PRELOCK_HIGH },
						action: "update",
						incarnationId: incarnationHigh,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "high" },
					},
				],
			});
			expect(committed.status).toBe("committed");
			expect(committed.receipt.result).toEqual({
				updates: caller.map((id) => ({ resource: { type: "document", id }, version: "2" })),
			});
			expectPhysicalPrelock(logged, tableSql, canonical);
		} finally {
			record = false;
		}
	}, 60_000);
});

suite("enrolled uuid alias batch", () => {
	function requiredFixture<T>(value: T | undefined): T {
		if (value === undefined) throw new Error("Missing UUID batch test fixture");
		return value;
	}

	test("floor 2 keeps the caller digest and result; floor 3 canonicalizes, replays, and duplicate aliases refuse", async () => {
		if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
		const tenant = "t1";
		const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
		const folder = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
		const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
		const schema = `rbalias${suffix}`;
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 4,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog -c statement_timeout=5000`,
		});
		const executor = createPgExecutor(pool);
		const q = (text: string, values: readonly SqlValue[] = []) => executor.query(text, values);
		try {
			await q(`CREATE SCHEMA ${schema}`);
			for (const table of ["workspace", "folder", "document"])
				await q(`CREATE TABLE ${schema}.${table} (
workspace_id text NOT NULL, id uuid NOT NULL, version text NOT NULL,
incarnation text NOT NULL DEFAULT '1', title text NOT NULL DEFAULT '', parent_id uuid,
PRIMARY KEY (workspace_id, id))`);
			await q(`CREATE TABLE ${schema}.tenant_admin (
workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL,
incarnation text NOT NULL DEFAULT '1', PRIMARY KEY (workspace_id, id))`);
			await q(`CREATE TABLE ${schema}.identity_projection (
tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL,
groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz,
PRIMARY KEY (tenant_id, subject_type, id))`);
			const types = ["workspace", "folder", "document"] as const;
			const ancestors = (type: string, row: Readonly<Record<string, unknown>>) => {
				if (type === "workspace") return [];
				const parent = String(row.parent_id);
				if (type === "folder") return [{ type: "workspace", id: parent }];
				return [
					{ type: "folder", id: parent },
					{ type: "workspace", id: workspace },
				];
			};
			const descriptors = Object.fromEntries(
				types.map((type) => [
					type,
					{
						resourceType: type,
						table: [schema, type] as const,
						sharingTablePrefix: `a${type.slice(0, 2)}${suffix}`,
						tenantColumn: "workspace_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						resourceSqlType: "uuid" as const,
						resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
							trustedResource({ type, id: String(row.id) }, ancestors(type, row), {
								title: row.title,
							}),
					},
				]),
			);
			for (const type of types)
				for (const migration of createResourceSharingMigrations(requiredFixture(descriptors[type])))
					await q(migration.sql);
			const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
			const controlTables = hierarchyControlTables(profile);
			const policyStore = { schema, tablePrefix: "rolebook" } as const;
			const bootstrap = createPostgresBootstrapIntegrity({
				profile,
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
			for (const migration of createPolicyStoreMigrations()) await q(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore,
				profiles: [profile],
			}))
				await q(migration.sql);
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "ualias" }),
			);
			const projection = createPostgresLocalIdentityProjection({
				table: [schema, "identity_projection"],
			});
			await q(
				`INSERT INTO ${schema}.identity_projection
(tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes)
VALUES ($1, 'user', 'alice', true, 1, $2::jsonb, '[]'::jsonb, '{}'::jsonb)`,
				[
					tenant,
					JSON.stringify([
						{
							subject: user("alice"),
							role: "tenant_operator",
							scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
						},
						{
							subject: user("alice"),
							role: "space_admin",
							scope: { resource: { type: "workspace", id: workspace }, appliesTo: "descendants" },
						},
					]),
				],
			);
			await q(
				`INSERT INTO ${schema}.tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
				[tenant],
			);
			const store = createPostgresPolicyStore({ executor, schema });
			expect(await publish(store, policy)).toMatchObject({ status: "activated" });
			const generation = hierarchyCommandConfigurationGeneration(
				"config-1",
				bindHierarchyCommandConfiguration(
					policy,
					Object.fromEntries(types.map((type) => [type, sharingConfig(type, {})])) as never,
					commandMap as never,
				),
			);
			const adapters = Object.fromEntries(
				types.map((type) => {
					const created = createPostgresSharingAdapter({
						executor,
						resource: requiredFixture(descriptors[type]),
						fencePolicy: createPostgresPolicyFence({ schema }),
						lockEligibleSubjects: projection.lockEligibleSubjects,
						revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
					});
					configurePostgresAdapterHierarchyReads(created, {
						authorityEpoch: EPOCH,
						configurationGeneration: generation,
						identity: projection.identity,
						fences: projection,
						bootstrap,
					});
					return [type, created];
				}),
			);
			const config = (type: string, adapter: unknown) => ({
				...sharingConfig(type, adapter),
				actions: { read: `${type}:read`, update: `${type}:manage` },
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: Object.fromEntries(
						types.map((type) => [type, config(type, adapters[type])]),
					) as never,
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			const control = createPostgresHierarchyControl({
				sharing,
				policy,
				commands: commandMap,
				bootstrap,
				authorityEpoch: EPOCH,
				configurationGeneration: generation,
			} as never);
			const operations = postgresHierarchyControlOperations(control);
			if (!operations) throw new Error("missing control operations");
			const as = control.forTenant({ tenantId: tenant, actor: user("alice") });
			expect(await as.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({ status: "enrolled" });
			expect(await operations.runInventoryBatch(tenant)).toEqual({ status: "complete" });
			expect(await as.activate({ idempotencyKey: "activate-1" })).toMatchObject({
				status: "activated",
			});
			// A key the uuid column cannot hold, on the enrolled tenant of these internally configured
			// (not publicly enabled) adapters: the tenant is classified first (enrolled, no refusal),
			// then the closed-key shortcut keeps the earlier generic route, which consults this
			// fixture's unavailable generic identity.
			await expect(
				sharing
					.forTenant({ tenantId: tenant, actor: user("alice") })
					.authorize({ resource: { type: "document", id: "not-a-uuid" }, action: "read" } as never),
			).rejects.toThrow("remote directory unavailable");
			await q(`UPDATE ${controlTables.admission} SET inheriting_types = $1 WHERE tenant_id = $2`, [
				JSON.stringify(["folder", "workspace"]),
				tenant,
			]);
			const create = async (
				type: string,
				id: string,
				parent: { type: string; id: string } | null,
			) =>
				expect(
					await as.structure.create({
						resource: { type, id },
						parent,
						occurredAt: new Date(),
						createResource: async (tx) => {
							await tx.query(
								`INSERT INTO ${schema}.${type} (workspace_id, id, version, title, parent_id) VALUES ($1, $2, 'v1', 'before', $3)`,
								[tenant, id, parent?.id ?? null],
							);
							return "applied";
						},
					}),
				).toMatchObject({ status: "applied" });
			await create("workspace", workspace, null);
			await create("folder", folder, { type: "workspace", id: workspace });
			await create("document", CANON_B, { type: "folder", id: folder });
			await create("document", CANON_A, { type: "folder", id: folder });
			await create("document", DUP, { type: "folder", id: folder });
			// sharing.inheritance/1: a non-canonical uuid spelling is refused before anything is
			// written (it would be stored in the link while every read compares the canonical form).
			const spelled = crypto.randomUUID();
			for (const id of [spelled.toUpperCase(), `{${spelled}}`, spelled.replaceAll("-", "")])
				expect(() =>
					as.structure.create({
						resource: { type: "document", id },
						parent: { type: "folder", id: folder },
						occurredAt: new Date(),
						createResource: async () => "applied" as const,
					}),
				).toThrow("canonical form");
			const documentTables = sharingTables(requiredFixture(descriptors.document));
			const userColumns = [
				"workspace_id",
				"id",
				"version",
				"incarnation",
				"title",
				"parent_id",
				"rolebook_sharing_revision",
			] as const;
			const managed = {
				target: { schema, table: "document", userColumns: [...userColumns] },
				fields: [{ field: "title", column: "title", codec: "text" as const }],
			};
			const mapping = mappingDigest({
				schema,
				table: "document",
				userColumns,
				identity: ["workspace_id", "id", "version", "rolebook_sharing_revision"],
				ownerTable: quoteIdentifier(documentTables.owner),
				memberTable: quoteIdentifier(documentTables.member),
			});
			const hostile: TransactionalTenantIdentityResolver = {
				async resolvePrincipalInTransaction() {
					throw new Error("generic identity must not run");
				},
			};
			const authority = createPostgresProtectedWriteAdapter({
				adapter: requiredFixture(adapters.document),
				sharing,
				identity: hostile,
				environmentId: "alias-enrolled",
				authorityEpoch: EPOCH,
				journalPrefix: "ualias",
				managed,
			});
			const incarnation = async (id: string) =>
				String(
					(
						await q(
							`SELECT incarnation_id FROM ${documentTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
							[tenant, id],
						)
					).rows[0]?.incarnation_id,
				);
			const item = async (id: string, expected: string, post: string, title: string) => ({
				resource: { type: "document", id },
				action: "update",
				incarnationId: await incarnation(canonicalPostgresId(id, "uuid")),
				expectedVersion: expected,
				postVersion: post,
				patch: { title },
			});
			const scoped = authority.forScope({ tenantId: tenant, actor: user("alice") });
			expect(() =>
				scoped.withManagedUpdates({
					idempotencyKey: crypto.randomUUID(),
					updates: [
						{
							resource: { type: "document", id: DUP },
							action: "update",
							incarnationId: "1",
							expectedVersion: "v1",
							postVersion: "v2",
							patch: { title: "one" },
						},
						{
							resource: { type: "document", id: `{${DUP.toUpperCase()}}` },
							action: "update",
							incarnationId: "1",
							expectedVersion: "v1",
							postVersion: "v2",
							patch: { title: "two" },
						},
					],
				}),
			).toThrow("Duplicate batch resource");
			expect((await q("SELECT idempotency_key FROM ualias_receipt_v1")).rows).toEqual([]);
			const floor2Key = crypto.randomUUID();
			const [aliasA, aliasB] = await Promise.all([
				item(ALIAS_A, "v1", "v2", "alpha"),
				item(ALIAS_B, "v1", "v2", "beta"),
			]);
			const legacy = await scoped.withManagedUpdates({
				idempotencyKey: floor2Key,
				updates: [aliasA, aliasB],
			});
			expect(legacy.status).toBe("committed");
			expect(legacy.receipt.metadata.schemaVersion).toBe(2);
			expect(legacy.receipt.result).toEqual({
				updates: [
					{ resource: { type: "document", id: ALIAS_B }, version: "v2" },
					{ resource: { type: "document", id: ALIAS_A }, version: "v2" },
				],
			});
			expect(
				(
					await q("SELECT payload_digest FROM ualias_receipt_v1 WHERE idempotency_key = $1", [
						floor2Key,
					])
				).rows,
			).toEqual([
				{
					payload_digest: historicalDigest(EPOCH, [
						historicalIntent({
							id: ALIAS_B,
							incarnationId: aliasB.incarnationId,
							idempotencyKey: floor2Key,
							expectedVersion: "v1",
							postVersion: "v2",
							title: "beta",
							mapping,
						}),
						historicalIntent({
							id: ALIAS_A,
							incarnationId: aliasA.incarnationId,
							idempotencyKey: floor2Key,
							expectedVersion: "v1",
							postVersion: "v2",
							title: "alpha",
							mapping,
						}),
					]),
				},
			]);
			await q(
				`UPDATE ${controlTables.admission} SET protected_batch_receipt_floor = 3 WHERE tenant_id = $1`,
				[tenant],
			);
			const floor3Key = crypto.randomUUID();
			const committed = await scoped.withManagedUpdates({
				idempotencyKey: floor3Key,
				updates: [
					await item(ALIAS_A, "v2", "v3", "alpha-3"),
					await item(ALIAS_B, "v2", "v3", "beta-3"),
				],
			});
			expect(committed.status).toBe("committed");
			const metadata = committed.receipt.metadata;
			expect(metadata.schemaVersion).toBe(3);
			if (metadata.schemaVersion !== 3) throw new Error("expected metadata version 3");
			const stored = committed.receipt.result as {
				readonly updates: readonly {
					readonly version: string;
					readonly resource: { readonly type: string; readonly id: string };
				}[];
			};
			expect(stored).toEqual({
				updates: [
					{ resource: { type: "document", id: CANON_A }, version: "v3" },
					{ resource: { type: "document", id: CANON_B }, version: "v3" },
				],
			});
			for (const update of stored.updates) expect(Object.isFrozen(update.resource)).toBe(true);
			expect(metadata.targets.map((target) => target.resource)).toEqual([
				{ type: "document", id: CANON_A },
				{ type: "document", id: CANON_B },
			]);
			for (const target of metadata.targets) {
				expect(Object.isFrozen(target.resource)).toBe(true);
				expect(target.hierarchy.links[0]).toMatchObject(target.resource);
			}
			const replayed = await scoped.withManagedUpdates({
				idempotencyKey: floor3Key,
				updates: [
					await item(ALIAS_B, "v2", "v3", "beta-3"),
					await item(ALIAS_A, "v2", "v3", "alpha-3"),
				],
			});
			expect(replayed).toEqual({ status: "replayed", receipt: committed.receipt });
		} finally {
			try {
				await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 60_000);
});

suite("graph-only uuid alias batch prelocks in canonical physical order", () => {
	test("public managed batch locks alternate spellings by canonical row on one connection", async () => {
		const canonLow = canonicalPostgresId(PRELOCK_LOW, "uuid");
		const canonHigh = canonicalPostgresId(PRELOCK_HIGH, "uuid");
		const canonical = [canonLow, canonHigh].sort((left, right) =>
			compareBatchResource({ id: left }, { id: right }),
		);
		const caller = [PRELOCK_HIGH, PRELOCK_LOW].sort((left, right) =>
			compareBatchResource({ id: left }, { id: right }),
		);
		expect(canonical).toEqual([canonLow, canonHigh]);
		expect(caller).toEqual([PRELOCK_HIGH, PRELOCK_LOW]);
		const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
		const schema = `aliasg${suffix}`;
		const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
		const actor = { type: "user", id: "actor" } as const;
		const graphActions = {
			activate: "tenant_admin:graph_activate",
			link: "tenant_admin:graph_link",
			unlink: "tenant_admin:graph_unlink",
			repairUnlink: "tenant_admin:graph_repair_unlink",
			heightRepair: "tenant_admin:graph_height_repair",
			release: "tenant_admin:graph_release",
		} as const;
		const graphPolicy = definePolicy({
			resources: {
				tenant_admin: {
					actions: [
						"graph_activate",
						"graph_link",
						"graph_unlink",
						"graph_repair_unlink",
						"graph_height_repair",
						"graph_release",
					],
				},
				document: { actions: ["update"] },
			},
			roles: {
				control: {
					scope: "tenant_admin",
					rules: (Object.keys(graphActions) as (keyof typeof graphActions)[]).map((name) => ({
						effect: "allow" as const,
						permission: graphActions[name],
					})),
				},
				owner: {
					scope: "document",
					rules: [{ effect: "allow" as const, permission: "document:update" }],
				},
				editor: {
					scope: "document",
					rules: [{ effect: "allow" as const, permission: "document:update" }],
				},
			},
		});
		let connectionSerial = 0;
		const logged: LoggedStatement[] = [];
		let record = false;
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 1,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog -c statement_timeout=5000`,
		});
		const executor = createPgExecutor({
			async connect() {
				const client = await pool.connect();
				const connection = ++connectionSerial;
				return {
					on: client.on.bind(client),
					removeListener: client.removeListener.bind(client),
					async query(sql: string, values?: readonly unknown[]) {
						if (record)
							logged.push({
								connection,
								sql,
								values: values === undefined ? undefined : [...values],
							});
						return client.query(sql, values ? [...values] : undefined);
					},
					release(error?: Error | boolean) {
						client.release(error);
					},
				};
			},
		});
		const q = (text: string, values?: readonly SqlValue[]) => executor.query(text, values);
		try {
			await q(`CREATE SCHEMA ${schema}`);
			await q(`CREATE TABLE ${schema}.document (
tenant_id text NOT NULL, id uuid NOT NULL, version text NOT NULL, title text NOT NULL,
PRIMARY KEY (tenant_id, id))`);
			await q(`CREATE TABLE ${schema}.tenant_admin (
tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
PRIMARY KEY (tenant_id, id))`);
			await q(`CREATE TABLE ${schema}.identity_projection (
tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL,
assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user',
groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}',
PRIMARY KEY (tenant_id, id))`);
			const descriptor = {
				resourceType: "document",
				table: [schema, "document"] as const,
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				resourceSqlType: "uuid" as const,
				sharingTablePrefix: "agdoc",
				hierarchyControl: profile,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "document", id: String(row.id) }, [], { title: row.title }),
			};
			const bootstrap = {
				policyStore: { schema, tablePrefix: "rolebook" },
				descriptor: {
					resourceType: "tenant_admin",
					schema,
					table: "tenant_admin",
					tenantColumn: "tenant_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
				},
			} as const;
			const integrity = createPostgresBootstrapIntegrity({ profile, ...bootstrap });
			for (const migration of createResourceSharingMigrations(descriptor)) await q(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await q(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore: bootstrap.policyStore,
				profiles: [profile],
			}))
				await q(migration.sql);
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "aliasg" }),
			);
			await q(
				`INSERT INTO ${schema}.tenant_admin (tenant_id, id, version, incarnation) VALUES ('tenant', 'admin', 'v1', '1')`,
			);
			await q(
				"INSERT INTO identity_projection (tenant_id, id, eligible, revision, assignments) VALUES ('tenant', 'actor', true, 1, $1::jsonb)",
				[
					JSON.stringify([
						{
							subject: actor,
							role: "control",
							scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
						},
						...canonical.map((id) => ({
							subject: actor,
							role: "editor",
							scope: { resource: { type: "document", id }, appliesTo: "self" },
						})),
					]),
				],
			);
			for (const id of canonical)
				await q(
					`INSERT INTO ${schema}.document (tenant_id, id, version, title) VALUES ('tenant', $1, '1', 'before')`,
					[id],
				);
			const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
			const directory = {
				async readDirectTeams() {
					return [];
				},
				async readEndpoint() {
					return { present: false as const };
				},
			};
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createPostgresPolicyFence({ schema }),
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity,
					directory,
				},
			});
			const store = createPostgresPolicyStore({ executor, schema });
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy: graphPolicy,
					resources: {
						document: {
							adapter,
							ownershipRole: "owner",
							memberRoles: { editor: "editor" },
							actions: { update: "document:update" },
							management: {
								members: "document:update",
								invitations: "document:update",
								ownership: "document:update",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("external identity must not run");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(invitationKey),
			});
			const control = createPostgresGroupGraphControl({
				executor,
				teamType: "team",
				identityStability: "registry_incarnation",
				actor,
				policy: graphPolicy,
				bootstrapType: "tenant_admin",
				actions: graphActions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				profile,
				policyStore: store,
				sharing,
				identity: projection,
				bootstrap,
				registry() {
					return {
						async readEndpoint() {
							return { present: false as const };
						},
					};
				},
			});
			expect(control.integrity.descriptorDigest).toBe(integrity.descriptorDigest);
			for (const id of canonical)
				expect(
					await adapter.initializeResource({
						tenantId: "tenant",
						resourceId: id,
						owner: actor,
						actor,
						occurredAt: new Date(),
					}),
				).toBe("applied");
			expect(await control.facade.activate("tenant")).toMatchObject({
				status: "applied",
				effect: "activated",
			});
			const tables = sharingTables(descriptor);
			const incarnation = async (id: string) =>
				String(
					(
						await q(
							`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id = 'tenant' AND resource_id = $1`,
							[id],
						)
					).rows[0]?.incarnation_id,
				);
			const managed = {
				target: {
					schema,
					table: "document",
					userColumns: ["tenant_id", "id", "version", "title", "rolebook_sharing_revision"],
				},
				fields: [{ field: "title", column: "title", codec: "text" as const }],
			};
			const authority = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "alias-graph",
				authorityEpoch: "alias-graph-epoch",
				journalPrefix: "aliasg",
				managed,
			});
			const [incarnationLow, incarnationHigh] = await Promise.all([
				incarnation(canonLow),
				incarnation(canonHigh),
			]);
			record = true;
			const committed = await authority.forScope({ tenantId: "tenant", actor }).withManagedUpdates({
				idempotencyKey: crypto.randomUUID(),
				updates: [
					{
						resource: { type: "document", id: PRELOCK_LOW },
						action: "update",
						incarnationId: incarnationLow,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "low" },
					},
					{
						resource: { type: "document", id: PRELOCK_HIGH },
						action: "update",
						incarnationId: incarnationHigh,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "high" },
					},
				],
			});
			record = false;
			expect(committed.status).toBe("committed");
			expect(committed.receipt.result).toEqual({
				updates: caller.map((id) => ({ resource: { type: "document", id }, version: "2" })),
			});
			expectPhysicalPrelock(logged, quoteIdentifier([schema, "document"]), canonical);
		} finally {
			record = false;
			try {
				await q(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 60_000);
});
