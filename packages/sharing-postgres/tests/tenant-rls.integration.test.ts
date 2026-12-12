/**
 * Tenant-only PostgreSQL row-level security on application resource tables, against a real server.
 *
 * The runtime role is NOSUPERUSER NOBYPASSRLS and the application tables use ENABLE + FORCE ROW
 * LEVEL SECURITY with the recommended text (`COLLATE "C"`) and UUID policies. Rolebook tables and
 * the local identity projection stay RLS-free. Every transaction the checked executor opens sets
 * `app.tenant_id` with `SET LOCAL` from an AsyncLocalStorage-backed `getTenantId()`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createOwnerInventory,
	createSharing,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import {
	applyPostgresMigrations,
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresAuthorizedQueries,
	createPostgresLocalIdentityAdapter,
	createPostgresLocalIdentityProjection,
	erasePostgresLocalUser,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	type DeletePostgresResourceInTransactionInput,
	type MovePostgresResourceInTransactionInput,
	type ParameterizedSqlExecutor,
	type PostgresSharingAdapter,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	sharingTables,
} from "../src/index.js";
import { runOutboxClaimTransaction } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

const SETTING = "app.tenant_id";
const TEXT_POLICY = `tenant_id COLLATE "C" = NULLIF(current_setting('${SETTING}', true), '')`;
const UUID_POLICY = `tenant_id = NULLIF(current_setting('${SETTING}', true), '')::uuid`;

const A = "tenant-a";
const B = "tenant-b";
const CASED_A = "Tenant-A";
const UUID_TENANT = "0a1b2c3d-0000-4000-8000-00000000000a";
const UUID_TENANT_ALIAS = "{0A1B2C3D-0000-4000-8000-00000000000A}";
const UUID_OTHER_TENANT = "0a1b2c3d-0000-4000-8000-00000000000b";

type User = { readonly type: string; readonly id: string };
const owner: User = Object.freeze({ type: "user", id: "owner" });
const inviter = Object.freeze({ type: "user", id: "inviter" });
const inspector = Object.freeze({ type: "user", id: "inspector" });
const auditor = Object.freeze({ type: "user", id: "auditor" });
const viewer = Object.freeze({ type: "user", id: "viewer" });
const invitee = Object.freeze({ type: "user", id: "invitee" });
const stranger = Object.freeze({ type: "user", id: "stranger" });
const SUBJECTS = [owner, inviter, inspector, auditor, viewer, invitee, stranger];

const tenantContext = new AsyncLocalStorage<string | undefined>();
/** Run `operation` with `tenant` as the executor's tenant context (`undefined`: none). */
const as = <T>(tenant: string | undefined, operation: () => Promise<T>): Promise<T> =>
	tenantContext.run(tenant, operation);
const tenantRlsContext = { setting: SETTING, getTenantId: () => tenantContext.getStore() };

const policy = definePolicy({
	version: "tenant-rls-v1",
	resources: {
		doc: { actions: ["read", "update", "delete", "manage", "invite", "inspect"] },
		udoc: { actions: ["read", "update", "manage"] },
		qdoc: { actions: ["read", "manage"] },
		folder: { actions: ["remove", "accept"] },
		mdoc: { parent: "folder", actions: ["move"] },
	},
	roles: {
		doc_owner: { scope: "doc", rules: [{ effect: "allow", permission: "doc:*" }] },
		doc_viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
		doc_inviter: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:invite" },
			],
		},
		doc_inspector: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:inspect" },
			],
		},
		doc_auditor: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:inspect" },
				{ effect: "allow", permission: "doc:invite" },
			],
		},
		udoc_owner: { scope: "udoc", rules: [{ effect: "allow", permission: "udoc:*" }] },
		udoc_viewer: { scope: "udoc", rules: [{ effect: "allow", permission: "udoc:read" }] },
		qdoc_owner: { scope: "qdoc", rules: [{ effect: "allow", permission: "qdoc:*" }] },
		qdoc_viewer: { scope: "qdoc", rules: [{ effect: "allow", permission: "qdoc:read" }] },
		mdoc_owner: { scope: "mdoc", rules: [{ effect: "allow", permission: "mdoc:move" }] },
		mdoc_member: { scope: "mdoc", rules: [{ effect: "allow", permission: "mdoc:move" }] },
		parent_admin: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:remove" },
				{ effect: "allow", permission: "folder:accept" },
			],
		},
	},
} as never);

type Raw = { rows: Record<string, unknown>[]; rowCount: number | null };

/** An unregistered executor over one caller-owned pg client (an "external" ORM transaction). */
function clientExecutor(client: PoolClient, statements: string[] = []): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			statements.push(sql);
			const result = (await client.query(sql, [...values])) as Raw;
			return { rows: result.rows as TRow[], rowCount: result.rowCount ?? 0 } as SqlResult<TRow>;
		},
		async transaction(): Promise<never> {
			throw new TypeError("Nested transactions are unsupported");
		},
	};
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

suite("tenant-only PostgreSQL RLS coexistence", () => {
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rbrls_${suffix}`;
	let connectionString = postgresTestUrl as string;
	let bootstrap: Pool | undefined;
	let temporaryRole: string | undefined;
	let database = "";
	let pool: Pool;
	let maintenance: ParameterizedSqlExecutor;
	let executor: ParameterizedSqlExecutor;
	let docAdapter: PostgresSharingAdapter;
	let udocAdapter: PostgresSharingAdapter;
	let qdocAdapter: PostgresSharingAdapter;
	let mdocAdapter: PostgresSharingAdapter;
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	let moveAuthority: ReturnType<typeof createPostgresProtectedWriteAdapter>;
	let schemaCreated = false;
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	const listingCursorKey = generateListingCursorKey();
	const docDescriptor = {
		resourceType: "doc",
		table: [schema, "doc"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "doc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "doc", id: String(row.id) }, [], { title: String(row.title) }),
	};
	/** Unqualified, as named authorized queries require; the control schema is explicit. */
	const qdocDescriptor = {
		resourceType: "qdoc",
		table: "qdoc",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "qdoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "qdoc", id: String(row.id) }, [], { title: String(row.title) }),
	};
	const udocDescriptor = {
		resourceType: "udoc",
		table: [schema, "udoc"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "udoc",
		tenantSqlType: "uuid" as const,
		resourceSqlType: "uuid" as const,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "udoc", id: String(row.id) }, [], { title: String(row.title) }),
	};
	const mdocDescriptor = {
		resourceType: "mdoc",
		table: [schema, "mdoc"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "mdoc",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "mdoc", id: String(row.id) },
				[{ type: "folder", id: String(row.parent_id) }],
				{ title: String(row.title) },
			),
	};
	const docTables = sharingTables(docDescriptor);
	const udocTables = sharingTables(udocDescriptor);

	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient(input) {
			return (
				input.recipient.type === "subject" &&
				input.recipient.subject.type === input.principal.subject.type &&
				input.recipient.subject.id === input.principal.subject.id
			);
		},
	};

	beforeAll(async () => {
		// The runtime role must not bypass RLS. A superuser or BYPASSRLS URL (local development) runs
		// the suite as a temporary NOSUPERUSER NOBYPASSRLS role instead, dropped afterwards.
		bootstrap = new Pool({ connectionString, max: 1 });
		const role = (
			await bootstrap.query(
				"SELECT rolsuper, rolbypassrls, current_database() AS db FROM pg_roles WHERE rolname = current_user",
			)
		).rows[0] as { rolsuper: boolean; rolbypassrls: boolean; db: string };
		database = role.db;
		if (role.rolsuper || role.rolbypassrls) {
			const roleName = `rbrls_role_${suffix}`;
			const password = crypto.randomUUID().replaceAll("-", "");
			await bootstrap.query(
				`CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${password}'`,
			);
			// Recorded only once this suite created it, so cleanup never drops a role it did not own.
			temporaryRole = roleName;
			await bootstrap.query(
				`GRANT CONNECT, CREATE ON DATABASE "${database.replaceAll('"', '""')}" TO ${roleName}`,
			);
			const url = new URL(connectionString);
			url.username = roleName;
			url.password = password;
			connectionString = url.toString();
		} else {
			await bootstrap.end();
			bootstrap = undefined;
		}
		pool = new Pool({
			connectionString,
			max: 6,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema} -c statement_timeout=20000`,
		});
		maintenance = createPgExecutor(pool);
		executor = createPgExecutor(pool, { tenantRlsContext });
		const runtime = (
			await maintenance.query(
				"SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
			)
		).rows[0];
		expect(runtime).toEqual({ rolsuper: false, rolbypassrls: false });

		await maintenance.query(`CREATE SCHEMA ${schema}`);
		schemaCreated = true;
		for (const sql of [
			`CREATE TABLE doc (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			`CREATE TABLE qdoc (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			`CREATE TABLE udoc (tenant_id uuid NOT NULL, id uuid NOT NULL, version text NOT NULL, title text NOT NULL, PRIMARY KEY (tenant_id, id))`,
			`CREATE TABLE folder (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL, label text, enabled boolean NOT NULL, quota bigint NOT NULL, expires_at timestamptz, PRIMARY KEY (tenant_id, id))`,
			`CREATE TABLE mdoc (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, parent_id text NOT NULL, title text NOT NULL, PRIMARY KEY (tenant_id, id), FOREIGN KEY (tenant_id, parent_id) REFERENCES folder (tenant_id, id))`,
			`CREATE TABLE identity_projection (tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`,
		])
			await maintenance.query(sql);
		// The local identity projection is keyed by the tenant text the caller passes.
		for (const tenant of [A, B, CASED_A, UUID_TENANT, UUID_TENANT_ALIAS, UUID_OTHER_TENANT])
			for (const subject of SUBJECTS)
				await maintenance.query(
					"INSERT INTO identity_projection VALUES ($1, 'user', $2, true, 1, '[]', '[]', '{}', NULL)",
					[tenant, subject.id],
				);
		for (const descriptor of [docDescriptor, qdocDescriptor, udocDescriptor, mdocDescriptor])
			for (const migration of createResourceSharingMigrations(descriptor))
				await maintenance.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await maintenance.query(migration.sql);
		await applyPostgresMigrations(
			maintenance,
			createProtectedWriteMigrations({ tablePrefix: "pw" }),
		);
		await applyPostgresMigrations(
			maintenance,
			createProtectedWriteMigrations({ tablePrefix: "mv" }),
		);
		// Application-owned tenant-only policies, applied by the application after Rolebook's
		// migrations. Rolebook never generates these.
		for (const [table, predicate] of [
			["doc", TEXT_POLICY],
			["qdoc", TEXT_POLICY],
			["udoc", UUID_POLICY],
		] as const) {
			await maintenance.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
			await maintenance.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
			await maintenance.query(
				`CREATE POLICY tenant_isolation ON ${table} USING (${predicate}) WITH CHECK (${predicate})`,
			);
		}

		const fencePolicy = createPostgresPolicyFence({ schema });
		const common = {
			executor,
			fencePolicy,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		};
		const listing = {
			...common,
			pageIdentity: { source: identity, resolver: projection.identity },
			readEligibleSubjects: projection.readEligibleSubjects,
		};
		docAdapter = createPostgresSharingAdapter({ ...listing, resource: docDescriptor });
		qdocAdapter = createPostgresSharingAdapter({ ...common, resource: qdocDescriptor });
		udocAdapter = createPostgresSharingAdapter({ ...listing, resource: udocDescriptor });
		mdocAdapter = createPostgresSharingAdapter({ ...common, resource: mdocDescriptor });
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: {
					doc: {
						adapter: docAdapter,
						ownershipRole: "doc_owner",
						memberRoles: {
							viewer: "doc_viewer",
							inviter: "doc_inviter",
							inspector: "doc_inspector",
							auditor: "doc_auditor",
						},
						actions: { read: "doc:read", update: "doc:update", delete: "doc:delete" },
						management: {
							members: "doc:manage",
							invitations: "doc:invite",
							ownership: "doc:manage",
							inspect: "doc:inspect",
						},
					},
					qdoc: {
						adapter: qdocAdapter,
						ownershipRole: "qdoc_owner",
						memberRoles: { viewer: "qdoc_viewer" },
						actions: { read: "qdoc:read" },
						management: {
							members: "qdoc:manage",
							invitations: "qdoc:manage",
							ownership: "qdoc:manage",
						},
					},
					udoc: {
						adapter: udocAdapter,
						ownershipRole: "udoc_owner",
						memberRoles: { viewer: "udoc_viewer" },
						actions: { read: "udoc:read", update: "udoc:update" },
						management: {
							members: "udoc:manage",
							invitations: "udoc:manage",
							ownership: "udoc:manage",
						},
					},
					mdoc: {
						adapter: mdocAdapter,
						ownershipRole: "mdoc_owner",
						memberRoles: { member: "mdoc_member" },
						actions: { move: "mdoc:move" },
						management: {
							members: "mdoc:move",
							invitations: "mdoc:move",
							ownership: "mdoc:move",
						},
					},
				},
			} as never),
			policyStore: createPostgresPolicyStore({ executor, schema }),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		authority = createPostgresProtectedWriteAdapter({
			adapter: docAdapter,
			sharing,
			identity: projection.identity,
			environmentId: "rls",
			authorityEpoch: "v1",
			journalPrefix: "pw",
			managed: {
				target: {
					schema,
					table: "doc",
					userColumns: ["tenant_id", "id", "version", "title", "rolebook_sharing_revision"],
				},
				fields: [{ field: "title", column: "title", codec: "text" }],
			},
		} as never);
		moveAuthority = createPostgresProtectedWriteAdapter({
			adapter: mdocAdapter,
			sharing,
			identity: projection.identity,
			environmentId: "rls-move",
			authorityEpoch: "v1",
			journalPrefix: "mv",
			managed: {
				target: {
					schema,
					table: "mdoc",
					userColumns: [
						"tenant_id",
						"id",
						"version",
						"parent_id",
						"title",
						"rolebook_sharing_revision",
					],
				},
				fields: [{ field: "title", column: "title", codec: "text" }],
			},
			managedMove: {
				parentIdColumn: "parent_id",
				parent: {
					resourceType: "folder",
					schema,
					table: "folder",
					tenantColumn: "tenant_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
					expiresAtColumn: "expires_at",
					userColumns: [
						"tenant_id",
						"id",
						"version",
						"incarnation",
						"label",
						"enabled",
						"quota",
						"expires_at",
					],
					fields: [{ field: "label", column: "label", codec: "text", nullable: true }],
				},
				sourceAction: "remove",
				destinationAction: "accept",
			},
		} as never);
	}, 120_000);

	afterAll(async () => {
		try {
			if (schemaCreated) await maintenance.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool?.end();
			if (bootstrap) {
				try {
					if (temporaryRole) {
						await bootstrap.query(`DROP OWNED BY ${temporaryRole}`);
						await bootstrap.query(`DROP ROLE IF EXISTS ${temporaryRole}`);
					}
				} finally {
					await bootstrap.end();
				}
			}
		}
	}, 120_000);

	/** Insert the application row in `tenant` (through RLS) and initialize its owner. */
	async function seedDoc(tenant: string, id: string, title = "before") {
		await as(tenant, () =>
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				tx.query("INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, $2, '1', $3)", [
					tenant,
					id,
					title,
				]),
			),
		);
		expect(
			await as(tenant, () =>
				docAdapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			),
		).toBe("applied");
	}
	const incarnation = async (tenant: string, id: string) =>
		String(
			(
				await maintenance.query(
					`SELECT incarnation_id FROM ${docTables.owner} WHERE tenant_id = $1 AND resource_id = $2`,
					[tenant, id],
				)
			).rows[0]?.incarnation_id,
		);
	const ownerRows = async (tables: { owner: string }, id: string) =>
		(
			await maintenance.query(
				`SELECT tenant_id::text AS tenant_id FROM ${tables.owner} WHERE resource_id::text = $1`,
				[id],
			)
		).rows;
	/** The application rows `tenant` can see, read through RLS in an executor transaction. */
	const visible = (tenant: string | undefined, table = "doc") =>
		as(tenant, () =>
			executor.transaction({ isolationLevel: "serializable" }, async (tx) =>
				(
					await tx.query(
						`SELECT tenant_id::text AS tenant_id, id::text AS id, version, title FROM ${table} ORDER BY 1, 2`,
					)
				).rows.map((row) => ({ ...row })),
			),
		);
	const facade = (tenantId: string, actor: { type: string; id: string }) =>
		sharing.forTenant({ tenantId, actor });

	test("the runtime role and tables match the documented deployment shape", async () => {
		const rows = (
			await maintenance.query(
				`SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relkind = 'r' AND (c.relrowsecurity OR c.relforcerowsecurity)
ORDER BY 1`,
				[schema],
			)
		).rows;
		expect(rows).toEqual([
			{ name: "doc", rls: true, forced: true },
			{ name: "qdoc", rls: true, forced: true },
			{ name: "udoc", rls: true, forced: true },
		]);
		// Without a tenant context the sentinel hides every application row, even from the owner.
		await seedDoc(A, "shape");
		expect(await visible(undefined)).toEqual([]);
		expect((await maintenance.query("SELECT count(*)::int AS n FROM doc")).rows).toEqual([
			{ n: 0 },
		]);
	});

	test("supported adapter, facade, listing, named-query and protected-write paths under a matching tenant", async () => {
		await seedDoc(A, "s-1", "alpha");
		await seedDoc(A, "s-2", "beta");
		await seedDoc(B, "s-1", "other tenant");
		await as(A, async () => {
			expect(
				await docAdapter.readAccess({
					tenantId: A,
					resourceId: "s-1",
					requiredEligibleSubjects: [owner],
				}),
			).toMatchObject({ tenantId: A, resourceVersion: "1", ownership: { subject: owner } });
			const batch = await docAdapter.readAccessBatch({
				tenantId: A,
				resourceIds: ["s-1", "s-2"],
				requiredEligibleSubjects: [owner],
			});
			expect(batch.map((entry) => entry.resourceId).sort()).toEqual(["s-1", "s-2"]);
			// applyMutation through the facade.
			expect(
				await facade(A, owner).execute({
					kind: "grantRole",
					resource: { type: "doc", id: "s-1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "grant-viewer-s-1",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await facade(A, viewer).authorize({ resource: { type: "doc", id: "s-1" }, action: "read" }),
			).toMatchObject({ allowed: true });
			const page = await facade(A, owner).listAccessible({
				type: "doc",
				action: "read",
				limit: 50,
			});
			const listed = page.resources.map((entry) => entry.resource.id);
			expect(listed).toContain("s-1");
			expect(listed).toContain("s-2");
			const access = await facade(A, viewer).listAccess({ type: "doc", limit: 50 });
			expect(access.resources.map((entry) => entry.resource.id)).toEqual(["s-1"]);
		});

		for (const [tenant, id, title] of [
			[A, "q-1", "alpha"],
			[A, "q-2", "beta"],
			[B, "q-1", "other tenant"],
		] as const) {
			await as(tenant, () =>
				executor.transaction({ isolationLevel: "serializable" }, (tx) =>
					tx.query("INSERT INTO qdoc (tenant_id, id, version, title) VALUES ($1, $2, '1', $3)", [
						tenant,
						id,
						title,
					]),
				),
			);
			await as(tenant, () =>
				qdocAdapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			);
		}
		const queries = createPostgresAuthorizedQueries({
			adapter: qdocAdapter,
			sharing,
			identity: projection.identity,
			queries: [
				{
					name: "byTitle",
					version: "v1",
					resourceType: "qdoc",
					action: "read",
					schemaVersion: "s1",
					table: "qdoc",
					tenantColumn: "tenant_id",
					idColumn: "id",
					filters: {
						title: { column: "title", type: "string", operators: ["eq"], disclosable: true },
					},
					sort: {
						column: "title",
						type: "string",
						direction: "asc",
						nulls: "first",
						disclosable: true,
					},
				},
			],
			listingCursorKey,
			environmentId: "rls",
		} as never);
		const named = await as(A, () =>
			queries
				.forTenant({ tenantId: A, actor: owner, sessionBinding: "s" })
				.query({ name: "byTitle" }),
		);
		expect(named).toMatchObject({
			ok: true,
			page: {
				items: [
					{ type: "qdoc", id: "q-1" },
					{ type: "qdoc", id: "q-2" },
				],
			},
		});
		// Under another tenant's context the same named query discloses nothing of tenant A.
		const hiddenNamed = await as(B, () =>
			queries
				.forTenant({ tenantId: A, actor: owner, sessionBinding: "s" })
				.query({ name: "byTitle" }),
		);
		expect(hiddenNamed).toMatchObject({ ok: true, page: { items: [], exhausted: true } });

		// Lifecycle through the configured executor's registered SERIALIZABLE transaction.
		await as(A, () =>
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				tx.query("INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'life', '1', 'x')", [
					A,
				]),
			),
		);
		expect(
			await as(A, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.initializeResourceInTransaction(tx, {
						tenantId: A,
						resourceId: "life",
						owner,
						actor: owner,
						occurredAt: new Date(),
					}),
				),
			),
		).toBe("applied");
		expect(
			await as(A, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceDeletedInTransaction(tx, deleteInput(A, "life", "delete-life")),
				),
			),
		).toBe("applied");
		expect(await ownerRows(docTables, "life")).toEqual([]);

		// Managed update and callback protected update.
		const scope = authority.forScope({ tenantId: A, actor: owner });
		const managed = await as(A, async () =>
			scope.withManagedUpdate({
				resource: { type: "doc", id: "s-2" },
				action: "update",
				incarnationId: await incarnation(A, "s-2"),
				idempotencyKey: "managed-s-2",
				expectedVersion: "1",
				postVersion: "2",
				patch: { title: "managed" },
			} as never),
		);
		expect(managed.status).toBe("committed");
		let observedSetting: unknown;
		const callback = await as(A, async () =>
			scope.withAuthorizedTransaction(
				{
					resource: { type: "doc", id: "s-1" },
					action: "update",
					incarnationId: await incarnation(A, "s-1"),
					idempotencyKey: "protected-s-1",
					payload: { title: "protected" },
					postVersion: "2",
				} as never,
				async (guard: { executor: ParameterizedSqlExecutor }) => {
					observedSetting = (
						await guard.executor.query(`SELECT current_setting('${SETTING}', true) AS tenant`)
					).rows[0]?.tenant;
					await guard.executor.query(
						"UPDATE doc SET title = 'protected', version = '2' WHERE tenant_id = $1 AND id = 's-1'",
						[A],
					);
					return { version: "2" };
				},
			),
		);
		expect(callback.status).toBe("committed");
		expect(observedSetting).toBe(A);
		expect((await visible(A)).filter((row) => String(row.id).startsWith("s-"))).toEqual([
			{ tenant_id: A, id: "s-1", version: "2", title: "protected" },
			{ tenant_id: A, id: "s-2", version: "2", title: "managed" },
		]);
	});

	function deleteInput(
		tenant: string,
		id: string,
		key: string,
		version = "1",
	): DeletePostgresResourceInTransactionInput {
		return {
			tenantId: tenant,
			resourceId: id,
			expectedResourceVersion: version,
			expectedSharingRevision: "0",
			actor: owner,
			requiredEligibleSubjects: [owner],
			idempotencyKey: key,
			idempotencyFingerprint: `${key}:fingerprint`,
			occurredAt: new Date(),
			deleteResource: async (tx) =>
				(
					await tx.query("DELETE FROM doc WHERE tenant_id = $1 AND id = $2 AND version = $3", [
						tenant,
						id,
						version,
					])
				).rowCount === 1
					? "applied"
					: "conflict",
		};
	}

	function moveInput(
		adapterTable: "doc" | "udoc",
		from: string,
		to: string,
		id: string,
		key: string,
	): MovePostgresResourceInTransactionInput {
		return {
			fromTenantId: from,
			toTenantId: to,
			resourceId: id,
			expectedResourceVersion: "1",
			expectedSharingRevision: "0",
			resultingResourceVersion: "2",
			actor: owner,
			requiredEligibleSubjects: [owner],
			idempotencyKey: key,
			idempotencyFingerprint: `${key}:fingerprint`,
			occurredAt: new Date(),
			moveResource: async (tx) =>
				(
					await tx.query(
						`UPDATE ${adapterTable} SET tenant_id = $3, version = '2' WHERE tenant_id = $1 AND id = $2 AND version = '1'`,
						[from, id, to],
					)
				).rowCount === 1
					? "applied"
					: "conflict",
		};
	}

	test("pooled session settings never leak: undefined issues the empty sentinel and SET LOCAL ends with the transaction", async () => {
		await seedDoc(A, "hygiene");
		const single = new Pool({
			connectionString,
			max: 1,
			options: `-c search_path=${schema}`,
		});
		try {
			const pinned = createPgExecutor(single, { tenantRlsContext });
			const session = await single.connect();
			await session.query(`SET ${SETTING} = '${A}'`);
			session.release();
			const read = (tx: ParameterizedSqlExecutor) =>
				tx.query(
					`SELECT current_setting('${SETTING}', true) AS tenant, (SELECT count(*)::int FROM doc WHERE id = 'hygiene') AS rows`,
				);
			const sessionValue = async () =>
				(await single.query(`SELECT current_setting('${SETTING}', true) AS tenant`)).rows[0]
					?.tenant;
			// The pooled session default is visible to a plain statement on that connection.
			expect(await sessionValue()).toBe(A);
			expect(
				(await as(undefined, () => pinned.transaction({ isolationLevel: "serializable" }, read)))
					.rows,
			).toEqual([{ tenant: "", rows: 0 }]);
			expect(await sessionValue()).toBe(A);
			await expect(
				as(undefined, () =>
					pinned.transaction({ isolationLevel: "serializable" }, async (tx) => {
						expect((await read(tx)).rows).toEqual([{ tenant: "", rows: 0 }]);
						throw new Error("rolled back");
					}),
				),
			).rejects.toThrow("rolled back");
			expect(await sessionValue()).toBe(A);
			expect(
				(await as(B, () => pinned.transaction({ isolationLevel: "serializable" }, read))).rows,
			).toEqual([{ tenant: B, rows: 0 }]);
			expect(
				(await as(A, () => pinned.transaction({ isolationLevel: "serializable" }, read))).rows,
			).toEqual([{ tenant: A, rows: 1 }]);
			// Standalone query never sets anything: it runs on the session value whatever the context.
			expect(
				(await as(B, () => pinned.query(`SELECT current_setting('${SETTING}', true) AS tenant`)))
					.rows,
			).toEqual([{ tenant: A }]);
			expect(await sessionValue()).toBe(A);
			await single.query(`RESET ${SETTING}`);
		} finally {
			await single.end();
		}
	});

	test("a mismatched tenant context fails closed on fresh reads and writes", async () => {
		await seedDoc(A, "mismatch");
		await as(B, async () => {
			expect(
				await docAdapter.readAccess({
					tenantId: A,
					resourceId: "mismatch",
					requiredEligibleSubjects: [owner],
				}),
			).toBeUndefined();
			expect(
				await docAdapter.readAccessBatch({
					tenantId: A,
					resourceIds: ["mismatch"],
					requiredEligibleSubjects: [owner],
				}),
			).toEqual([]);
			expect(
				await facade(A, owner).execute({
					kind: "grantRole",
					resource: { type: "doc", id: "mismatch" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "grant-under-mismatch",
				}),
			).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
			await expect(
				executor.transaction({ isolationLevel: "serializable" }, (tx) =>
					tx.query(
						"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'forged', '1', 'x')",
						[A],
					),
				),
			).rejects.toMatchObject({ code: "42501" });
			const listing = await facade(A, owner)
				.listAccessible({ type: "doc", action: "read", limit: 50 })
				.then(
					(page) => page.resources.map((entry) => entry.resource.id),
					(error: unknown) => error,
				);
			// Owner rows name the resource but its application row is hidden: the strict page refuses.
			expect(listing).toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "snapshot_unavailable",
			});
		});
		expect(await ownerRows(docTables, "mismatch")).toEqual([{ tenant_id: A }]);
		expect((await visible(A)).filter((row) => row.id === "forged")).toEqual([]);
	});

	test("an external SERIALIZABLE transaction with same-transaction SET LOCAL can initialize; delete and move refuse it", async () => {
		const external = async <T>(
			setting: string,
			operation: (
				tx: ReturnType<typeof asSerializablePostgresTransaction>,
				statements: string[],
			) => Promise<T>,
		): Promise<T> => {
			const client = await pool.connect();
			const statements: string[] = [];
			try {
				await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				await client.query(`SET LOCAL ${SETTING} = '${setting}'`);
				const value = await operation(
					asSerializablePostgresTransaction(clientExecutor(client, statements)),
					statements,
				);
				await client.query("COMMIT");
				return value;
			} catch (error) {
				await client.query("ROLLBACK");
				throw error;
			} finally {
				client.release();
			}
		};
		const initialize = (tx: ReturnType<typeof asSerializablePostgresTransaction>, id: string) =>
			docAdapter.initializeResourceInTransaction(tx, {
				tenantId: A,
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: new Date(),
			});

		expect(
			await external(A, async (tx) => {
				await tx.query(
					"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'ext-ok', '1', 'x')",
					[A],
				);
				expect(
					(await tx.query("SELECT current_setting('transaction_isolation') AS iso")).rows,
				).toEqual([{ iso: "serializable" }]);
				return initialize(tx, "ext-ok");
			}),
		).toBe("applied");
		expect(await ownerRows(docTables, "ext-ok")).toEqual([{ tenant_id: A }]);

		// Mismatched SET LOCAL: the application insert itself fails WITH CHECK and nothing commits.
		await expect(
			external(B, async (tx) => {
				await tx.query(
					"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'ext-bad', '1', 'x')",
					[A],
				);
				return initialize(tx, "ext-bad");
			}),
		).rejects.toMatchObject({ code: "42501" });
		// Mismatched SET LOCAL over a committed row: the row is invisible, so nothing initializes.
		await as(A, () =>
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				tx.query(
					"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'ext-hidden', '1', 'x')",
					[A],
				),
			),
		);
		const hidden = await external(B, (tx) => initialize(tx, "ext-hidden")).then(
			(value) => value,
			(error: unknown) => error,
		);
		expect(hidden).toBe("not_found");
		expect(await ownerRows(docTables, "ext-bad")).toEqual([]);
		expect(await ownerRows(docTables, "ext-hidden")).toEqual([]);

		// Delete and move require a registered serializable transaction.
		for (const run of [
			(tx: ReturnType<typeof asSerializablePostgresTransaction>) =>
				docAdapter.resourceDeletedInTransaction(tx, deleteInput(A, "ext-ok", "ext-delete")),
			(tx: ReturnType<typeof asSerializablePostgresTransaction>) =>
				docAdapter.resourceMovedInTransaction(tx, moveInput("doc", A, A, "ext-ok", "ext-move")),
		]) {
			let issued = -1;
			await expect(
				external(A, async (tx, statements) => {
					const before = statements.length;
					try {
						return await run(tx);
					} finally {
						issued = statements.length - before;
					}
				}),
			).rejects.toBeInstanceOf(TypeError);
			expect(issued).toBe(0);
		}
		expect(await ownerRows(docTables, "ext-ok")).toEqual([{ tenant_id: A }]);
	});

	test("revision-bearing lifecycle replay answers before the application row is read", async () => {
		await seedDoc(A, "replay-rev");
		const input = deleteInput(A, "replay-rev", "replay-rev-delete");
		expect(
			await as(A, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceDeletedInTransaction(tx, input),
				),
			),
		).toBe("applied");
		// A later live row under the same key, visible to the matching tenant. The legacy absence
		// path would conflict on it; the stored revision answers before the row is read.
		await as(A, () =>
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				tx.query(
					"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'replay-rev', '1', 'recreated')",
					[A],
				),
			),
		);
		const replay = (
			tenant: string | undefined,
			command: DeletePostgresResourceInTransactionInput = input,
		) =>
			as(tenant, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceDeletedInTransaction(tx, command),
				),
			);
		for (const tenant of [A, B, undefined]) {
			expect(await replay(tenant)).toBe("already_applied");
			expect(
				await replay(tenant, { ...input, idempotencyFingerprint: "replay-rev-delete:other" }),
			).toBe("conflict");
			expect(await replay(tenant, { ...input, expectedSharingRevision: "1" })).toBe("conflict");
		}
		expect((await visible(A)).filter((row) => row.id === "replay-rev")).toEqual([
			{ tenant_id: A, id: "replay-rev", version: "1", title: "recreated" },
		]);
	});

	test("committed mutation and protected-write receipts replay under a mismatched or missing tenant context", async () => {
		await seedDoc(A, "replay-mut");
		await seedDoc(A, "replay-pw");
		await seedDoc(A, "replay-cb");
		const resource = { type: "doc" as const, id: "replay-mut" };
		const grant = (idempotencyKey: string, role: "viewer" | "inspector" = "viewer") =>
			facade(A, owner).execute({
				kind: "grantRole",
				resource,
				subject: viewer,
				role,
				idempotencyKey,
			});
		const first = await as(A, () => grant("replay-grant"));
		expect(first).toMatchObject({ ok: true, code: "APPLIED" });
		if (!first.ok) throw new Error("expected initial grant to succeed");

		const scope = authority.forScope({ tenantId: A, actor: owner });
		const managed = {
			resource: { type: "doc", id: "replay-pw" },
			action: "update",
			incarnationId: await incarnation(A, "replay-pw"),
			idempotencyKey: "replay-managed",
			expectedVersion: "1",
			postVersion: "2",
			patch: { title: "managed" },
		};
		const committedManaged = await as(A, () => scope.withManagedUpdate(managed as never));
		expect(committedManaged.status).toBe("committed");

		const protectedUpdate = {
			resource: { type: "doc", id: "replay-cb" },
			action: "update",
			incarnationId: await incarnation(A, "replay-cb"),
			idempotencyKey: "replay-callback",
			payload: { title: "protected" },
			postVersion: "2",
		};
		let callbacks = 0;
		const callback = async (guard: { executor: ParameterizedSqlExecutor }) => {
			callbacks += 1;
			await guard.executor.query(
				"UPDATE doc SET title = 'protected', version = '2' WHERE tenant_id = $1 AND id = 'replay-cb'",
				[A],
			);
			return { version: "2" };
		};
		const committedCallback = await as(A, () =>
			scope.withAuthorizedTransaction(protectedUpdate as never, callback as never),
		);
		expect(committedCallback.status).toBe("committed");

		for (const tenant of [B, undefined]) {
			// Flat mutation idempotency: the stored (tenant, resource, key) row and fingerprint answer
			// before re-authorization, so the committed success replays though RLS hides the row.
			expect(await as(tenant, () => grant("replay-grant"))).toEqual({
				...first,
				code: "ALREADY_APPLIED",
			});
			// A different command under the same key does not replay; it runs fresh authorization,
			// which fails closed on the hidden row. So does a fresh key.
			expect(await as(tenant, () => grant("replay-grant", "inspector"))).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(await as(tenant, () => grant(`replay-fresh-${String(tenant)}`))).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});

			// Protected receipts: the actor-scoped key, operation and intent digest answer before
			// fresh resource authorization, so the stored receipt replays without the callback.
			expect(await as(tenant, () => scope.withManagedUpdate(managed as never))).toEqual({
				status: "replayed",
				receipt: committedManaged.receipt,
			});
			expect(
				await as(tenant, () =>
					scope.withAuthorizedTransaction(protectedUpdate as never, callback as never),
				),
			).toEqual({ status: "replayed", receipt: committedCallback.receipt });
			// A different intent under the same key conflicts.
			await expect(
				as(tenant, () =>
					scope.withManagedUpdate({ ...managed, patch: { title: "other" } } as never),
				),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
			await expect(
				as(tenant, () =>
					scope.withAuthorizedTransaction(
						{ ...protectedUpdate, payload: { title: "other" } } as never,
						callback as never,
					),
				),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		}
		expect(callbacks).toBe(1);
		expect(
			(await visible(A)).filter((row) =>
				["replay-cb", "replay-mut", "replay-pw"].includes(String(row.id)),
			),
		).toEqual([
			{ tenant_id: A, id: "replay-cb", version: "2", title: "protected" },
			{ tenant_id: A, id: "replay-mut", version: "1", title: "before" },
			{ tenant_id: A, id: "replay-pw", version: "2", title: "managed" },
		]);
		expect(
			await as(
				A,
				async () =>
					(
						await docAdapter.readAccess({
							tenantId: A,
							resourceId: "replay-mut",
							requiredEligibleSubjects: [owner],
						})
					)?.sharingRevision,
			),
		).toBe("1");
	});

	test("legacy absence-based lifecycle replay needs the matching tenant context", async () => {
		await seedDoc(A, "replay-legacy");
		const input = deleteInput(A, "replay-legacy", "replay-legacy-delete");
		expect(
			await as(A, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceDeletedInTransaction(tx, input),
				),
			),
		).toBe("applied");
		// A record written before the revision was stored, and a later live row under the same key.
		await maintenance.query(
			`UPDATE ${docTables.lifecycle} SET expected_sharing_revision = NULL WHERE tenant_id = $1 AND resource_id = $2`,
			[A, "replay-legacy"],
		);
		await as(A, () =>
			executor.transaction({ isolationLevel: "serializable" }, (tx) =>
				tx.query(
					"INSERT INTO doc (tenant_id, id, version, title) VALUES ($1, 'replay-legacy', '1', 'recreated')",
					[A],
				),
			),
		);
		const replay = (tenant: string | undefined) =>
			as(tenant, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceDeletedInTransaction(tx, input),
				),
			);
		expect(await replay(A)).toBe("conflict");
		// The hazard: RLS hides the live row, so absence vouches for a replay it cannot prove.
		expect(await replay(undefined)).toBe("already_applied");
		expect(await replay(B)).toBe("already_applied");
		expect((await visible(A)).filter((row) => row.id === "replay-legacy")).toEqual([
			{ tenant_id: A, id: "replay-legacy", version: "1", title: "recreated" },
		]);
	});

	test("direct Rolebook reads stay tenant-parameterized; the facade fails closed under a mismatch and enforces its own gates under a match", async () => {
		const resource = { type: "doc" as const, id: "inv" };
		await seedDoc(A, "inv");
		await as(A, async () => {
			for (const [subject, role] of [
				[inviter, "inviter"],
				[inspector, "inspector"],
				[auditor, "auditor"],
				[viewer, "viewer"],
			] as const)
				expect(
					await facade(A, owner).execute({
						kind: "grantRole",
						resource,
						subject,
						role,
						idempotencyKey: `grant-${subject.id}`,
					}),
				).toMatchObject({ ok: true });
		});
		const issue = (actor: User, key: string) =>
			as(A, () =>
				facade(A, actor).execute({
					kind: "issueInvitation",
					resource,
					recipient: { type: "subject", subject: invitee },
					role: "viewer",
					expiresAt: new Date(Date.now() + 3_600_000),
					idempotencyKey: key,
				}),
			);
		const fromInviter = await issue(inviter, "invite-by-inviter");
		const fromOwner = await issue(owner, "invite-by-owner");
		if (!fromInviter.ok || !fromInviter.invitation || !fromOwner.ok || !fromOwner.invitation)
			throw new Error(`invitations were not issued: ${JSON.stringify([fromInviter, fromOwner])}`);
		const accept = (tenant: string, actor: User, token: string, key: string) =>
			as(tenant, () =>
				facade(A, actor).execute({
					kind: "acceptInvitation",
					resource,
					token,
					idempotencyKey: key,
				}),
			);

		// Direct reads of RLS-free Rolebook tables, under a mismatched and a missing context.
		for (const tenant of [B, undefined])
			await as(tenant, async () => {
				expect(
					await docAdapter.readInvitation({
						tenantId: A,
						resourceId: "inv",
						invitationId: fromOwner.invitation?.id as string,
					}),
				).toMatchObject({ id: fromOwner.invitation?.id });
				expect(
					(await docAdapter.listPendingInvitations({ tenantId: A, resourceId: "inv" }))?.map(
						(invitation) => invitation.id,
					),
				).toHaveLength(2);
				expect(
					(await docAdapter.listAuditEvents({ tenantId: A, resourceId: "inv", limit: 50 }))?.events
						.length,
				).toBeGreaterThan(0);
				for (const principal of [owner, viewer]) {
					const candidates = await docAdapter.listCandidates({
						tenantId: A,
						principals: [principal],
						includeAllTenantResources: false,
						resourceIds: [],
						limit: 50,
					});
					expect(candidates.candidates.map((candidate) => candidate.resourceId)).toContain("inv");
				}
				// The facade never discloses through those reads: the application row is hidden.
				expect(await facade(A, owner).describeAccess({ resource })).toEqual({
					ok: false,
					code: "NOT_FOUND_OR_DENIED",
				});
				expect(await facade(A, owner).auditHistory({ resource, limit: 10 })).toEqual({
					ok: false,
					code: "NOT_FOUND_OR_DENIED",
				});
				expect(await facade(A, owner).authorize({ resource, action: "read" })).toMatchObject({
					allowed: false,
				});
			});
		const hidden = await accept(B, invitee, fromOwner.invitation.token, "accept-mismatch");
		expect(hidden).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });

		// Matching tenant: describeAccess and auditHistory gates.
		await as(A, async () => {
			expect(await facade(A, viewer).describeAccess({ resource })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			const inspected = await facade(A, inspector).describeAccess({ resource });
			expect(inspected.ok).toBe(true);
			if (inspected.ok) expect(inspected.access.invitations ?? []).toEqual([]);
			const audited = await facade(A, auditor).describeAccess({ resource });
			expect(audited.ok).toBe(true);
			if (audited.ok)
				expect(
					(audited.access.invitations ?? []).map((invitation) => invitation.id).sort(),
				).toEqual([String(fromInviter.invitation?.id), String(fromOwner.invitation?.id)].sort());
			expect(await facade(A, viewer).auditHistory({ resource, limit: 10 })).toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			const history = await facade(A, inspector).auditHistory({ resource, limit: 10 });
			expect(history.ok).toBe(true);
			if (history.ok) expect(history.page.events.length).toBeGreaterThan(0);
		});

		// Matching tenant: acceptance gates.
		const token = fromInviter.invitation.token;
		const forged = `${token.slice(0, -2)}${token.endsWith("xx") ? "yy" : "xx"}`;
		expect(await accept(A, invitee, forged, "accept-forged")).toMatchObject({
			ok: false,
			code: "INVITATION_UNAVAILABLE",
		});
		expect(
			await accept(A, stranger, fromInviter.invitation.token, "accept-wrong-recipient"),
		).toMatchObject({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
		expect(
			await as(A, () =>
				facade(A, owner).execute({
					kind: "revokeMember",
					resource,
					subject: inviter,
					idempotencyKey: "revoke-inviter",
				}),
			),
		).toMatchObject({ ok: true });
		expect(
			await accept(A, invitee, fromInviter.invitation.token, "accept-creator-revoked"),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(
			await accept(A, invitee, fromOwner.invitation.token, "accept-owner-invitation"),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("text tenants compare byte-exactly; same-tenant moves apply and cross-tenant moves roll back", async () => {
		await seedDoc(A, "case", "lower");
		await seedDoc(CASED_A, "case", "upper");
		expect((await visible(A)).filter((row) => row.id === "case")).toEqual([
			{ tenant_id: A, id: "case", version: "1", title: "lower" },
		]);
		expect((await visible(CASED_A)).filter((row) => row.id === "case")).toEqual([
			{ tenant_id: CASED_A, id: "case", version: "1", title: "upper" },
		]);
		expect(
			await as(A, () =>
				docAdapter.readAccess({
					tenantId: CASED_A,
					resourceId: "case",
					requiredEligibleSubjects: [owner],
				}),
			),
		).toBeUndefined();

		await seedDoc(A, "move-same");
		expect(
			await as(A, () =>
				docAdapter.withLifecycleTransaction((tx) =>
					docAdapter.resourceMovedInTransaction(
						tx,
						moveInput("doc", A, A, "move-same", "move-same"),
					),
				),
			),
		).toBe("applied");
		expect((await visible(A)).filter((row) => row.id === "move-same")).toEqual([
			{ tenant_id: A, id: "move-same", version: "2", title: "before" },
		]);

		// Case-distinct text tenants are distinct canonical tenants: the move cannot cross.
		await seedDoc(A, "move-cross");
		const crossed = await as(A, () =>
			docAdapter.withLifecycleTransaction((tx) =>
				docAdapter.resourceMovedInTransaction(
					tx,
					moveInput("doc", A, CASED_A, "move-cross", "move-cross"),
				),
			),
		).then(
			(value) => value,
			(error: unknown) => error,
		);
		// The single tenant setting cannot cover the destination: WITH CHECK refuses the new row.
		expect(crossed).toBeInstanceOf(Error);
		expect(codeOf(crossed)).toBe("42501");
		expect((await visible(A)).filter((row) => row.id === "move-cross")).toEqual([
			{ tenant_id: A, id: "move-cross", version: "1", title: "before" },
		]);
		expect(await ownerRows(docTables, "move-cross")).toEqual([{ tenant_id: A }]);
		expect(
			(
				await maintenance.query(
					`SELECT 1 FROM ${docTables.lifecycle} WHERE resource_id = 'move-cross'`,
				)
			).rows,
		).toEqual([]);
	});

	test("UUID tenants: an equivalent spelling is the same tenant; another tenant rolls back", async () => {
		const seedUuid = async (id: string) => {
			await as(UUID_TENANT, () =>
				executor.transaction({ isolationLevel: "serializable" }, (tx) =>
					tx.query("INSERT INTO udoc (tenant_id, id, version, title) VALUES ($1, $2, '1', 'u')", [
						UUID_TENANT,
						id,
					]),
				),
			);
			expect(
				await as(UUID_TENANT, () =>
					udocAdapter.initializeResource({
						tenantId: UUID_TENANT,
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: new Date(),
					}),
				),
			).toBe("applied");
		};
		const same = crypto.randomUUID();
		const cross = crypto.randomUUID();
		await seedUuid(same);
		await seedUuid(cross);
		const bound = facade(UUID_TENANT, owner);
		const listings = [
			() => bound.listAccessible({ type: "udoc", action: "read", limit: 50 }),
			() => bound.listAccess({ type: "udoc", limit: 50 }),
		];
		// The authority key stays canonical. Only the RLS setting is cast by the UUID policy.
		for (const list of listings) {
			for (const setting of [UUID_TENANT, UUID_TENANT_ALIAS]) {
				const page = await as(setting, async () =>
					(await list()).resources.map((item) => item.resource.id),
				);
				expect(page.sort()).toEqual([same, cross].sort());
			}
			for (const setting of [undefined, UUID_OTHER_TENANT])
				await expect(as(setting, async () => await list())).rejects.toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "snapshot_unavailable",
				});
		}
		// The UUID policy casts the setting, so an equivalent spelling in the context is the same tenant.
		expect(
			await as(UUID_TENANT_ALIAS, () =>
				udocAdapter.readAccess({
					tenantId: UUID_TENANT,
					resourceId: same,
					requiredEligibleSubjects: [owner],
				}),
			),
		).toMatchObject({ resourceVersion: "1" });
		expect(
			await as(UUID_TENANT, () =>
				udocAdapter.withLifecycleTransaction((tx) =>
					udocAdapter.resourceMovedInTransaction(
						tx,
						moveInput("udoc", UUID_TENANT, UUID_TENANT_ALIAS, same, "uuid-same"),
					),
				),
			),
		).toBe("applied");
		expect((await visible(UUID_TENANT, "udoc")).find((row) => row.id === same)).toMatchObject({
			tenant_id: UUID_TENANT,
			version: "2",
		});
		const crossed = await as(UUID_TENANT, () =>
			udocAdapter.withLifecycleTransaction((tx) =>
				udocAdapter.resourceMovedInTransaction(
					tx,
					moveInput("udoc", UUID_TENANT, UUID_OTHER_TENANT, cross, "uuid-cross"),
				),
			),
		).then(
			(value) => value,
			(error: unknown) => error,
		);
		// The single tenant setting cannot cover the destination: WITH CHECK refuses the new row.
		expect(crossed).toBeInstanceOf(Error);
		expect(codeOf(crossed)).toBe("42501");
		expect((await visible(UUID_TENANT, "udoc")).find((row) => row.id === cross)).toMatchObject({
			tenant_id: UUID_TENANT,
			version: "1",
		});
		expect(await ownerRows(udocTables, cross)).toEqual([{ tenant_id: UUID_TENANT }]);
	});

	test("managed deletion and managed moves refuse row-level security on the tables they touch", async () => {
		await seedDoc(A, "managed-delete");
		await expect(
			as(A, async () =>
				authority.forScope({ tenantId: A, actor: owner }).withManagedDelete({
					resource: { type: "doc", id: "managed-delete" },
					action: "delete",
					incarnationId: await incarnation(A, "managed-delete"),
					idempotencyKey: "managed-delete",
					expectedVersion: "1",
				} as never),
			),
		).rejects.toThrow(TypeError);
		expect((await visible(A)).filter((row) => row.id === "managed-delete")).toHaveLength(1);
		expect(await ownerRows(docTables, "managed-delete")).toEqual([{ tenant_id: A }]);

		// Flat managed move: child-only RLS, then parent-only RLS.
		const source = crypto.randomUUID();
		const destination = crypto.randomUUID();
		const child = crypto.randomUUID();
		for (const folder of [source, destination])
			await maintenance.query(
				"INSERT INTO folder (tenant_id, id, version, incarnation, label, enabled, quota, expires_at) VALUES ($1, $2, '1', $2, 'f', true, 1, NULL)",
				[A, folder],
			);
		await maintenance.query(
			"INSERT INTO mdoc (tenant_id, id, version, parent_id, title) VALUES ($1, $2, '1', $3, 'm')",
			[A, child, source],
		);
		expect(
			await mdocAdapter.initializeResource({
				tenantId: A,
				resourceId: child,
				owner,
				actor: owner,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		const mdocIncarnation = String(
			(
				await maintenance.query(
					`SELECT incarnation_id FROM ${sharingTables(mdocDescriptor).owner} WHERE resource_id = $1`,
					[child],
				)
			).rows[0]?.incarnation_id,
		);
		const move = (key: string) =>
			as(A, () =>
				moveAuthority.forScope({ tenantId: A, actor: owner }).withManagedMove({
					resource: { type: "mdoc", id: child },
					action: "move",
					incarnationId: mdocIncarnation,
					idempotencyKey: key,
					expectedVersion: "1",
					postVersion: "2",
					sourceParent: { id: source, incarnationId: source, version: "1" },
					destinationParent: { id: destination, incarnationId: destination, version: "1" },
				} as never),
			);
		for (const table of ["mdoc", "folder"]) {
			await maintenance.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
			await maintenance.query(
				`CREATE POLICY tenant_isolation ON ${table} USING (${TEXT_POLICY}) WITH CHECK (${TEXT_POLICY})`,
			);
			try {
				await expect(move(`managed-move-${table}`)).rejects.toThrow("ordinary permanent");
			} finally {
				await maintenance.query(`DROP POLICY tenant_isolation ON ${table}`);
				await maintenance.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
			}
			expect(
				(await maintenance.query("SELECT parent_id, version FROM mdoc WHERE id = $1", [child]))
					.rows,
			).toEqual([{ parent_id: source, version: "1" }]);
		}
	});

	test("SET TRANSACTION and the outbox claim isolation switch still run after SET LOCAL", async () => {
		const settings = (tx: ParameterizedSqlExecutor) =>
			tx.query(
				`SELECT current_setting('transaction_isolation') AS isolation, current_setting('${SETTING}', true) AS tenant`,
			);
		expect(
			(
				await as(A, () =>
					executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
						await tx.query("SET TRANSACTION NOT DEFERRABLE");
						return settings(tx);
					}),
				)
			).rows,
		).toEqual([{ isolation: "serializable", tenant: A }]);
		expect((await as(A, () => runOutboxClaimTransaction(executor, settings))).rows).toEqual([
			{ isolation: "read committed", tenant: A },
		]);
		expect(
			(
				await as(A, () =>
					executor.transaction({ isolationLevel: "serializable" }, (tx) =>
						runOutboxClaimTransaction(tx, settings),
					),
				)
			).rows,
		).toEqual([{ isolation: "serializable", tenant: A }]);
	});

	test("local user erasure refuses policy-filtered storage even with the correct tenant set", async () => {
		const local = createPostgresLocalIdentityAdapter({
			executor,
			table: "identity_projection",
			tenantId: A,
		});
		const adapter = createPostgresSharingAdapter({
			...local.adapterOptions,
			resource: docDescriptor,
		});
		const fixed = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					doc: {
						adapter,
						ownershipRole: "doc_owner",
						memberRoles: { viewer: "doc_viewer" },
						actions: { read: "doc:read" },
						management: {
							members: "doc:manage",
							invitations: "doc:invite",
							ownership: "doc:manage",
						},
					},
				},
			}),
			identity: local.source,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		await maintenance.query(
			"INSERT INTO identity_projection VALUES ($1,'user','inactive',false,1,'[]','[]','{}',NULL)",
			[A],
		);
		await expect(
			as(A, () => erasePostgresLocalUser({ sharing: fixed, tenantId: A, userId: "inactive" })),
		).rejects.toMatchObject({ code: "42501" });
		expect((await maintenance.query("SHOW row_security")).rows[0]?.row_security).toBe("on");
	});

	test("owner inventory rejects a lookahead hidden by application RLS", async () => {
		await seedDoc(A, "!inventory-a");
		await seedDoc(A, "!inventory-b");
		const inventory = createOwnerInventory({ resources: { doc: { adapter: docAdapter } } });
		const read = () => as(A, () => inventory.list({ tenantId: A, type: "doc", owner, limit: 1 }));
		expect((await read()).items[0]?.resource.id).toBe("!inventory-a");
		await maintenance.query(
			`CREATE POLICY hide_lookahead ON doc AS RESTRICTIVE FOR SELECT USING (id <> '!inventory-b')`,
		);
		try {
			expect(
				(await visible(A))
					.filter((row) => String(row.id).startsWith("!inventory"))
					.map((row) => row.id),
			).toEqual(["!inventory-a"]);
			await expect(read()).rejects.toMatchObject({
				code: "OWNER_INVENTORY_UNAVAILABLE",
				reason: "invalid_page",
			});
		} finally {
			await maintenance.query("DROP POLICY hide_lookahead ON doc");
		}
	});
});
