import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import {
	ACTOR_ASSIGNMENTS,
	createStrictSharing,
	PROTOTYPE_ACTOR,
	PROTOTYPE_OWNER,
	PROTOTYPE_POLICY,
	PROTOTYPE_TENANT,
	strictDefinition,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { postgresGroupGraphProfile, postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { postgresHierarchySession } from "../src/hierarchy-store.js";
import {
	AuthorizedKeyLimitError,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresAuthorizedKeyReader,
	createPostgresLocalIdentityAdapter,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	DetachedPostgresTransactionError,
	type PgPoolConnection,
	type PgPoolSource,
	type PostgresAuthorizedKeyTransaction,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

async function projects(tx: PostgresAuthorizedKeyTransaction) {
	const result = await tx.query(
		`SELECT p.project_id, p.title FROM project p
		 WHERE p.tenant_id = $1 AND p.project_id = ANY($2::text[])`,
		[tx.context.tenantId, tx.resourceIds],
	);
	return result.rows;
}

suite("PostgreSQL authorized key reads", () => {
	const schema = `authorized_keys_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		options: `-c search_path=${schema}`,
		max: 4,
		connectionTimeoutMillis: 10_000,
	});
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "tenant_id",
		idColumn: "project_id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) =>
			trustedResource(
				{ type: "project", id: String(row.project_id) },
				[{ type: "workspace", id: String(row.tenant_id) }],
				{ public: row.is_public === true },
			),
	};

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		await pool.query(`CREATE TABLE project (
			tenant_id text NOT NULL, project_id text NOT NULL, title text NOT NULL,
			version text NOT NULL DEFAULT '1', is_public boolean NOT NULL DEFAULT false,
			PRIMARY KEY (tenant_id, project_id))`);
		await pool.query(`CREATE TABLE identity_projection (
			tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
			eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL,
			groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz,
			PRIMARY KEY (tenant_id, subject_type, id))`);
		for (const migration of createResourceSharingMigrations(resource))
			await pool.query(migration.sql);
	}, 60_000);

	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	async function seedProjects(tenantId: string, first: number, last: number) {
		await pool.query(
			`WITH inserted AS (
				INSERT INTO project (tenant_id, project_id, title)
				SELECT $1, 'p' || lpad(n::text, 4, '0'), 'before' FROM generate_series($2::int, $3::int) n
				RETURNING tenant_id, project_id
			)
			INSERT INTO project_rolebook_owner
				(tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
			SELECT tenant_id, project_id, 'user', 'owner', now(), 'user', 'owner' FROM inserted`,
			[tenantId, first, last],
		);
	}

	async function fixture(tenantId: string, source: PgPoolSource = pool) {
		const identity = createPostgresLocalIdentityAdapter({
			executor: createPgExecutor(source),
			table: [schema, "identity_projection"],
			tenantId,
		});
		const adapter = createPostgresSharingAdapter({ resource, ...identity.adapterOptions });
		const sharing = createStrictSharing({
			adapter,
			identity: identity.source,
			listingCursorKey: generateListingCursorKey(),
		});
		const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });
		const context = { tenantId, actor: PROTOTYPE_ACTOR };
		await pool.query(
			`INSERT INTO identity_projection
				(tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes)
			 VALUES ($1, $2, $3, true, 1, $4, '[]', '{}')`,
			[
				tenantId,
				context.actor.type,
				context.actor.id,
				JSON.stringify(tenantId === PROTOTYPE_TENANT ? ACTOR_ASSIGNMENTS : []),
			],
		);
		await seedProjects(tenantId, 1, 1);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			 VALUES ($1, 'p0001', $2, $3, 'viewer', now(), 'user', 'owner')`,
			[tenantId, context.actor.type, context.actor.id],
		);
		return {
			reader,
			identity,
			sharing,
			adapter,
			input: { context, type: "project", action: "read" } as const,
		};
	}

	test("binds the captured actor and exact adapter and closes the query handle", async () => {
		const { reader, identity, sharing, input } = await fixture("binding");
		const other = createPostgresSharingAdapter({ resource, ...identity.adapterOptions });
		await expect(
			createPostgresAuthorizedKeyReader({ sharing, adapter: other }).read(input, projects),
		).rejects.toThrow(TypeError);
		const context = { ...input.context };
		const reading = reader.read({ ...input, context }, async (tx) => {
			expect(tx.context).toEqual(input.context);
			expect(Object.isFrozen(tx.resourceIds)).toBe(true);
			const { rows } = await tx.query(
				"SELECT transaction_timestamp() AS at, current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS ro",
			);
			expect(rows).toEqual([{ at: new Date(tx.evaluatedAt), isolation: "serializable", ro: "on" }]);
			return tx;
		});
		context.tenantId = "other";
		const retained = await reading;
		await expect(retained.query("SELECT 1")).rejects.toBeInstanceOf(
			DetachedPostgresTransactionError,
		);
	});

	test("the page deadline closes the handle even if the callback has yet to settle", async () => {
		const { reader, input } = await fixture("deadline");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let retained: PostgresAuthorizedKeyTransaction | undefined;
		try {
			const read = reader.read(input, async (tx) => {
				retained = tx;
				await gate;
				return "private";
			});
			await expect(read).rejects.toMatchObject({ reason: "session_expired" });
			if (!retained) throw new Error("Callback did not start");
			await expect(retained.query("SELECT 1")).rejects.toBeInstanceOf(
				DetachedPostgresTransactionError,
			);
		} finally {
			release();
		}
	}, 10_000);

	test("caught SQL errors, transaction control, concurrent and pending queries abort the read", async () => {
		const { reader, input } = await fixture("misuse");
		for (const sql of ["SELECT 1; COMMIT", "ROLLBACK", "SELECT 1 / 0"]) {
			await expect(
				reader.read(input, async (tx) => {
					await tx.query(sql).catch(() => undefined);
					return "unsafe";
				}),
			).rejects.toThrow();
		}
		await expect(
			reader.read(input, async (tx) => {
				await Promise.allSettled([tx.query("SELECT 1"), tx.query("SELECT 2")]);
			}),
		).rejects.toThrow(TypeError);
		await expect(
			reader.read(input, async (tx) => {
				void tx.query("SELECT 1");
			}),
		).rejects.toThrow(TypeError);
	});

	test("an ineligible actor gets no keys, and missing evidence never reaches the callback", async () => {
		const { reader, input } = await fixture("eligibility");
		await pool.query(
			"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = 'eligibility'",
		);
		expect(await reader.read(input, projects)).toEqual([]);
		await pool.query(
			"UPDATE identity_projection SET eligible = true, assignments = '[{}]', revision = 3 WHERE tenant_id = 'eligibility'",
		);
		let called = false;
		await expect(
			reader.read(input, async () => {
				called = true;
			}),
		).rejects.toMatchObject({
			reason: "identity_evidence_missing",
		});
		expect(called).toBe(false);
	});

	test("a changed identity revision after the content query withholds the result", async () => {
		const { adapter, identity, input } = await fixture("bracket");
		let revision = "1";
		const sharing = createStrictSharing({
			adapter,
			listingCursorKey: generateListingCursorKey(),
			identity: {
				...identity.source,
				async resolvePagePrincipal({ tenantId, subject }) {
					return {
						principal: {
							subject,
							eligible: true,
							tenantScope: { type: "workspace", id: tenantId },
							assignments: [],
						},
						epoch: "directory",
						revision,
						expiryDependencies: [],
					};
				},
			},
		});
		const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });
		let calls = 0;
		const read = reader.read(input, async (tx) => {
			calls += 1;
			const rows = await projects(tx);
			expect(rows).toHaveLength(1);
			revision = "2";
			return rows;
		});
		await expect(read).rejects.toMatchObject({ reason: "changed" });
		expect(calls).toBe(1);
	});

	test("bracketed identity uses the snapshot's parent-team deny for keys and both listings", async () => {
		const tenantId = "nested";
		const { identity, input } = await fixture(tenantId);
		const child = { type: "team", id: "child" };
		const parent = { type: "team", id: "parent" };
		const directory = {
			async readEndpoint() {
				return { present: true as const, incarnation: "1" };
			},
			async readDirectTeams() {
				return [child];
			},
		};
		const tables = hierarchyControlTables({ schema, prefix: "rolebook_control" });
		await identity.adapterOptions.executor.transaction(
			{ isolationLevel: "serializable" },
			async (tx) => {
				await postgresHierarchySession(tx, tables).ensureBarrier(tenantId, "exclusive");
				const profile = postgresGroupGraphProfile(tables, tenantId, "team", "registry_incarnation");
				if (!profile) throw new Error("Missing graph profile");
				const store = postgresGroupGraphStore(tx, tables, profile);
				expect(
					await applyGroupGraphActivation(
						{
							store,
							profile,
							held: { barrier: "exclusive", graph: "exclusive", authorizedAction: "activate" },
						},
						{
							bootstrapDescriptor: `sha256:${"ab".repeat(32)}`,
							control: {
								bootstrapType: "tenant_admin",
								bootstrapId: "admin",
								bootstrapIncarnation: "1",
								policyStoreId: "store",
								controlBindingId: "control-binding",
								normalBindingId: "graph-binding",
								configurationId: `sha256:${"cd".repeat(32)}`,
							},
						},
					),
				).toMatchObject({ effect: "activated" });
				expect(
					await applyGroupGraphLink(
						{
							store,
							profile,
							held: { barrier: "shared", graph: "exclusive", authorizedAction: "link" },
							registry: directory,
						},
						child,
						parent,
					),
				).toMatchObject({ effect: "change" });
			},
		);
		const adapter = createPostgresSharingAdapter({
			resource,
			...identity.adapterOptions,
			groupGraph: { teamType: "team", identityStability: "registry_incarnation", directory },
		});
		const sharing = createStrictSharing({
			adapter,
			listingCursorKey: generateListingCursorKey(),
			identity: {
				...identity.source,
				async resolvePagePrincipal({ subject }) {
					return {
						principal: {
							subject,
							eligible: true,
							tenantScope: { type: "workspace", id: tenantId },
							assignments: [],
							groups: [child],
						},
						epoch: "directory",
						revision: "1",
						expiryDependencies: [],
					};
				},
			},
		});
		const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });
		expect(await reader.read(input, projects)).toHaveLength(1);
		await pool.query(
			`INSERT INTO project_rolebook_member
				(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
			 VALUES ($1, 'p0001', 'team', 'parent', 'blocked', now(), 'user', 'owner')`,
			[tenantId],
		);
		expect(await reader.read(input, projects)).toEqual([]);
		const tenant = sharing.forTenant(input.context);
		expect(
			(await tenant.listAccessible({ type: "project", action: "read", limit: 1 })).resources,
		).toEqual([]);
		expect((await tenant.listAccess({ type: "project", limit: 1 })).resources).toEqual([]);
	});

	test("versioned readers use the snapshot policy even when the instance cache is stale", async () => {
		const { identity, input } = await fixture("versioned");
		const { executor } = identity.adapterOptions;
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		const adapter = createPostgresSharingAdapter({
			resource,
			...identity.adapterOptions,
			fencePolicy: createPostgresPolicyFence(),
		});
		const open = () =>
			createVersionedSharing({
				definition: strictDefinition(adapter),
				policyStore: createPostgresPolicyStore({ executor }),
				identity: identity.source,
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				listingCursorKey: generateListingCursorKey(),
			});
		const sharing = await open();
		const publisher = await open();
		const before = sharing.current().generation;
		const reader = createPostgresAuthorizedKeyReader({ sharing, adapter });
		const read = await reader.read(input, async (tx) => {
			const saved = await publisher.policies.saveDraft({
				policy: {
					...PROTOTYPE_POLICY,
					version: "no-viewer-read",
					roles: {
						...PROTOTYPE_POLICY.roles,
						project_viewer: {
							scope: "project",
							rules: [{ effect: "allow", permission: "project:comment" }],
						},
					},
				},
				actor: PROTOTYPE_OWNER,
			});
			if (!saved.ok) throw new Error(saved.code);
			const published = await publisher.policies.publish({
				digest: saved.digest,
				expectedGeneration: before,
				actor: PROTOTYPE_OWNER,
			});
			if (!published.ok) throw new Error(published.code);
			return projects(tx);
		});
		expect(read).toEqual([{ project_id: "p0001", title: "before" }]);
		expect(sharing.current().generation).toBe(before);
		expect(await reader.read(input, projects)).toEqual([]);
	});

	test("a concurrent revocation and edit cannot mix old keys with new content", async () => {
		const { reader, input } = await fixture("snapshot");
		await pool.query(`INSERT INTO project (tenant_id, project_id, title)
			VALUES ('other', 'p0001', 'other tenant'), ('snapshot', 'p0002', 'private')`);

		const rows = await reader.read(input, async (tx) => {
			expect(tx.resourceIds).toEqual(["p0001"]);
			// A second connection commits both changes before the first application SELECT.
			const edit = await pool.query(
				`WITH revoked AS (
					DELETE FROM project_rolebook_member
					WHERE tenant_id = $1 AND resource_id = 'p0001' AND subject_type = $2 AND subject_id = $3
					RETURNING tenant_id, resource_id
				)
				UPDATE project p SET title = 'after', version = '2' FROM revoked r
				WHERE p.tenant_id = r.tenant_id AND p.project_id = r.resource_id RETURNING p.title`,
				[input.context.tenantId, input.context.actor.type, input.context.actor.id],
			);
			expect(edit.rows).toEqual([{ title: "after" }]);
			return projects(tx);
		});
		expect(rows).toEqual([{ project_id: "p0001", title: "before" }]);

		const fresh = await reader.read(input, async (tx) => ({
			ids: tx.resourceIds,
			rows: await projects(tx),
		}));
		expect(fresh).toEqual({ ids: [], rows: [] });
	});

	test("the 2,000 candidate limit counts denied projects and counts each project once", async () => {
		const { reader, input } = await fixture(PROTOTYPE_TENANT);
		await seedProjects(PROTOTYPE_TENANT, 2, 2000);
		// public_reader makes every project a candidate. The first also has a direct grant.
		await pool.query(
			"UPDATE project SET is_public = true WHERE tenant_id = $1 AND project_id IN ('p0001', 'p2000')",
			[PROTOTYPE_TENANT],
		);
		const ids = await reader.read(input, async (tx) => tx.resourceIds);
		expect([...ids].sort()).toEqual(["p0001", "p2000"]);

		await seedProjects(PROTOTYPE_TENANT, 2001, 2001);
		let calls = 0;
		const read = reader.read(input, async () => {
			calls += 1;
		});
		await expect(read).rejects.toBeInstanceOf(AuthorizedKeyLimitError);
		await expect(read).rejects.toMatchObject({ code: "AUTHORIZED_KEY_LIMIT_EXCEEDED" });
		expect(calls).toBe(0);
	}, 15_000);

	test("a grant expiring during the application query withholds the rows without retrying", async () => {
		const { reader, input } = await fixture("expiry");
		await pool.query(`UPDATE project_rolebook_member
			SET expires_at = clock_timestamp() + interval '500 milliseconds' WHERE tenant_id = 'expiry'`);
		let calls = 0;
		const read = reader.read(input, async (tx) => {
			calls += 1;
			const { rows } = await tx.query(
				`SELECT p.title, statement_timestamp() < m.expires_at AS live,
					pg_sleep_until(m.expires_at + interval '1 millisecond')
				 FROM project p JOIN project_rolebook_member m
					ON m.tenant_id = p.tenant_id AND m.resource_id = p.project_id
				 WHERE p.tenant_id = $1 AND p.project_id = ANY($2::text[])
					AND m.subject_type = $3 AND m.subject_id = $4`,
				[tx.context.tenantId, tx.resourceIds, tx.context.actor.type, tx.context.actor.id],
			);
			expect(rows).toMatchObject([{ title: "before", live: true }]);
			return rows;
		});
		await expect(read).rejects.toMatchObject({ reason: "expiry_crossed" });
		expect(calls).toBe(1);
	});

	test("a serialization failure at COMMIT withholds the callback result without retrying", async () => {
		let commits = 0;
		const { reader, input } = await fixture("commit", {
			async connect(): Promise<PgPoolConnection> {
				const client = await pool.connect();
				return {
					on: client.on.bind(client),
					removeListener: client.removeListener.bind(client),
					release: (error) => client.release(error),
					async query(sql, values) {
						if (sql === "COMMIT" && ++commits === 1)
							throw Object.assign(new Error("could not serialize"), { code: "40001" });
						return client.query(sql, values);
					},
				};
			},
		});
		let calls = 0;
		const read = reader.read(input, async (tx) => {
			calls += 1;
			const rows = await projects(tx);
			expect(rows).toEqual([{ project_id: "p0001", title: "before" }]);
			return rows;
		});
		await expect(read).rejects.toMatchObject({ reason: "changed" });
		expect(calls).toBe(1);
		expect(commits).toBe(1);
	});
});
